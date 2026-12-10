'use strict';
// TASKNO02 (item 10): one malformed vendor row must not stop the whole device.
// The bad row is kept in set_aside_rows with its reason; every other row keeps flowing.
const test=require('node:test'),assert=require('node:assert/strict');
const {createServer}=require('node:http'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {GAP,testConfig,dateText}=require('../../adapters/inspur/http/contract.cjs');
const {AutoCollector}=require('../../adapters/inspur/http/auto-collector.cjs');

function gapRow(id,lineId,ms,width=1.8,seat=1){
 const dt=dateText(ms,480);
 return {id,workTableTeam:'甲班',customerNames:'测试电缆厂',lineId,dataDate:dt.slice(0,10),dataTime:dt.slice(11),seat,buildWidth:width,
  createTime:dt,buildPicPath:'',dataCreateTime:String(ms),coreSpeed:15.2,dataType:'GAP'};
}
const listen=server=>new Promise(r=>server.listen(0,'127.0.0.1',r));
const close=server=>new Promise(r=>{server.close(r);server.closeAllConnections();});

async function harness(t,t0){
 const state={rows:[],ingested:new Map(),binds:[]};
 const vendor=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const q=JSON.parse(raw);
  const startMs=Date.parse(q.startTime.replace(' ','T')+'Z')-480*60000,endMs=Date.parse(q.endTime.replace(' ','T')+'Z')-480*60000+999;
  // Like the real source: rows are selected by their create time; a row with a broken sample clock is still returned.
  const matched=state.rows.filter(r=>{const ms=Date.parse(String(r.createTime).replace(' ','T')+'Z')-480*60000;return ms>=startMs&&ms<=endMs;});
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({code:200,success:true,msg:'ok',timestamp:String(Date.now()),count:matched.length,data:matched.slice((q.page-1)*q.limit,q.page*q.limit)}));
 });
 const platform=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const body=raw?JSON.parse(raw):null,ok=data=>res.end(JSON.stringify({code:'OK',data}));
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/v1/ingestion/profile')return ok({data_environment:'SIMULATED',devices:[{device_id:'HY-JX-01',raw_schema_versions:['inspur-gap-http.v1']}]});
  if(req.url==='/api/v1/device-sessions')return ok({connection_id:'conn-1',device_id:body.device_id,client_session_id:body.client_session_id,active:true,server_time:new Date().toISOString()});
  if(req.url==='/api/v1/device-status:heartbeat')return ok({accepted:true,reason_code:null,server_time:new Date().toISOString(),online_until:new Date(Date.now()+30000).toISOString()});
  if(req.url==='/api/v1/devices/HY-JX-01/odm-auto-bind'){
   state.binds.push(body.line_id);
   return ok({reused:state.binds.filter(l=>l===body.line_id).length>1,device_id:'HY-JX-01',line_id:body.line_id,data_environment:'SIMULATED',metric_code:GAP,
    task_id:'task-'+body.line_id,task_code:'T'+body.line_id,work_order_id:'wo',external_code:body.line_id,spool_id:'sp',spool_code:body.line_id,
    binding_id:'bind-'+body.line_id,binding_version:'1',snapshot_hash:'a'.repeat(64),recipe_version_id:'JX-V1.0',method_id:'test-jx',
    capture_session_id:'sess-'+body.line_id,effective_at:body.first_sample_time,next_capture_sequence:'1',ended_task_id:null});
  }
  if(req.url==='/api/v1/measurements:ingest'){
   const items=body.records.map((r,i)=>{const prev=state.ingested.has(r.record_id);state.ingested.set(r.record_id,r);return {input_index:i,source_id:r.record_id,receipt_status:prev?'DUPLICATE':'STORED',initial_status:'STORED'};});
   return ok({counts:{total:items.length},items});
  }
  res.statusCode=404;res.end(JSON.stringify({code:'NOT_FOUND'}));
 });
 await listen(vendor);await listen(platform);
 t.after(()=>close(vendor));t.after(()=>close(platform));
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hy-taskno02-'));
 const prev=process.env.TASKNO02_TEST_TOKEN;process.env.TASKNO02_TEST_TOKEN='test-device-token';
 t.after(()=>{if(prev===undefined)delete process.env.TASKNO02_TEST_TOKEN;else process.env.TASKNO02_TEST_TOKEN=prev;});
 const collector=new AutoCollector({...testConfig(GAP),baseUrl:'http://127.0.0.1:'+vendor.address().port,platformUrl:'http://127.0.0.1:'+platform.address().port,
  platformTokenEnv:'TASKNO02_TEST_TOKEN',deviceId:'HY-JX-01',queueFile:path.join(dir,'auto.sqlite'),startTime:dateText(t0,480),overlapMs:5000,syncImages:false});
 t.after(()=>{try{collector.close();}catch{}});
 return {state,collector};
}
const aside=collector=>collector.db.prepare('SELECT source_id,line_id,reason,seen_count FROM set_aside_rows ORDER BY first_seen_at,reason').all().map(r=>({...r}));

test('a row with an over-long record id is set aside; the other rows of the device keep flowing',async t=>{
 const t0=Date.parse('2026-12-10T02:00:00.000Z'),{state,collector}=await harness(t,t0);
 const longId='X'.repeat(129);
 state.rows.push(gapRow('ok-1','T-BAD-001',t0+1000,1.5,1),gapRow(longId,'T-BAD-001',t0+2000,1.6,2),gapRow('ok-2','T-BAD-001',t0+3000,3.6,3));

 const tick1=await collector.pollOnce(t0+4000);
 assert.equal(tick1.enqueued,2);
 assert.equal(tick1.setAside,1);
 assert.deepEqual(tick1.setAsideRows,[{id:'X'.repeat(64),line_id:'T-BAD-001',reason:'VENDOR_ID_INVALID'}]);
 assert.equal(state.ingested.size,2);
 // Sequence numbers stay gap-free: the bad row does not use one up.
 assert.deepEqual([...state.ingested.values()].map(r=>r.capture_sequence).sort(),['1','2']);
 assert.deepEqual(aside(collector),[{source_id:longId,line_id:'T-BAD-001',reason:'VENDOR_ID_INVALID',seen_count:1}]);

 // Next poll: the bad row is still inside the overlap window. It is only counted again, new data still arrives.
 state.rows.push(gapRow('ok-3','T-BAD-001',t0+5000,1.7,4));
 const tick2=await collector.pollOnce(t0+6000);
 assert.equal(tick2.enqueued,1);
 assert.equal(tick2.setAside,0);
 assert.equal(state.ingested.size,3);
 assert.equal(aside(collector)[0].seen_count,2);
 assert.deepEqual(tick2.states.map(s=>[s.state,s.count]),[['STORED',3]]);
});

test('other row faults are set aside the same way: broken sample clock, changed source row, over-long task number, missing id',async t=>{
 const t0=Date.parse('2026-12-10T03:00:00.000Z'),{state,collector}=await harness(t,t0);
 const badClock={...gapRow('clock-1','T-BAD-002',t0+1000),dataCreateTime:'not-a-number'};
 const noId={...gapRow('gone','T-BAD-002',t0+1500)};delete noId.id;
 state.rows.push(gapRow('ok-1','T-BAD-002',t0+1000,1.5,1),badClock,noId,gapRow('long-line','L'.repeat(129),t0+2000),gapRow('ok-2','T-BAD-003',t0+3000,1.2,1));

 const tick1=await collector.pollOnce(t0+4000);
 assert.equal(tick1.enqueued,2);
 assert.equal(tick1.setAside,3);
 assert.deepEqual(state.binds,['T-BAD-002','T-BAD-003']);
 assert.deepEqual(aside(collector).map(r=>r.reason).sort(),['VENDOR_ID_INVALID','VENDOR_LINE_INVALID','VENDOR_TIMESTAMP_INVALID']);

 // The source later changes a row that was already taken over: the first version stays, the new one is set aside.
 state.rows=state.rows.map(r=>r.id==='ok-2'?{...r,buildWidth:9.9}:r);
 const tick2=await collector.pollOnce(t0+5000);
 assert.equal(tick2.enqueued,0);
 assert.equal(tick2.setAside,1);
 assert.equal(state.ingested.size,2);
 assert.equal(aside(collector).filter(r=>r.reason==='VENDOR_SOURCE_CONTENT_CONFLICT').length,1);
 assert.equal([...state.ingested.values()].find(r=>r.task_id==='task-T-BAD-003').values[0].value,'1.2');
});
