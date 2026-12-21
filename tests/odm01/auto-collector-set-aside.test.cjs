'use strict';
// TASKNO03: one malformed vendor row must not stop the whole device.
// The bad row is kept in set_aside_rows with its reason; every other row keeps flowing.
// Run: node --test tests/odm01/auto-collector-set-aside.test.cjs
const test=require('node:test'),assert=require('node:assert/strict');
const {createServer}=require('node:http'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {GAP,testConfig,dateText}=require('../../adapters/inspur/http/contract.cjs');
const {AutoCollector}=require('../../adapters/inspur/http/auto-collector.cjs');
const {parseVendorJson,unsafeRowSource}=require('../../adapters/inspur/http/client.cjs');

function gapRow(id,lineId,ms,width=1.8,seat=1){
 const dt=dateText(ms,480);
 return {id,workTableTeam:'甲班',customerNames:'测试电缆厂',lineId,dataDate:dt.slice(0,10),dataTime:dt.slice(11),seat,buildWidth:width,processWidth:3,
  createTime:dt,buildPicPath:'',dataCreateTime:String(ms),coreSpeed:15.2,dataType:'GAP'};
}
const listen=server=>new Promise(r=>server.listen(0,'127.0.0.1',r));
const close=server=>new Promise(r=>{server.close(r);server.closeAllConnections();});

async function harness(t,t0){
 const state={rows:[],ingested:new Map(),binds:[],envelope:null};
 const vendor=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const q=JSON.parse(raw);
  const startMs=Date.parse(q.startTime.replace(' ','T')+'Z')-480*60000,endMs=Date.parse(q.endTime.replace(' ','T')+'Z')-480*60000+999;
  // Like the real source: rows are selected by their create time; a row with a broken sample clock is still returned.
  const matched=state.rows.filter(r=>{const ms=Date.parse(String(r?.createTime).replace(' ','T')+'Z')-480*60000;return ms>=startMs&&ms<=endMs;});
  res.setHeader('Content-Type','application/json');
  // A value written as "RAW:<text>" is sent as that bare number text: numbers with more digits than JSON.parse keeps.
  res.end(JSON.stringify({code:200,success:true,msg:'ok',timestamp:String(Date.now()),count:matched.length,data:matched.slice((q.page-1)*q.limit,q.page*q.limit),...(state.envelope||{})}).replace(/"RAW:(-?[0-9.eE+-]+)"/g,'$1'));
 });
 const platform=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const body=raw?JSON.parse(raw):null,ok=data=>res.end(JSON.stringify({code:'OK',data}));
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/v1/ingestion/profile')return ok({data_environment:'SIMULATED',devices:[{device_id:'HY-JX-01',raw_schema_versions:['inspur-gap-http.v1']}]});
  if(req.url==='/api/v1/device-sessions')return ok({connection_id:'conn-1',device_id:body.device_id,client_session_id:body.client_session_id,active:true,server_time:new Date().toISOString()});
  if(req.url==='/api/v1/device-status:heartbeat')return ok({accepted:true,reason_code:null,server_time:new Date().toISOString(),online_until:new Date(Date.now()+30000).toISOString()});
  if(req.url==='/api/v1/devices/HY-JX-01/odm-auto-bind'){
   // The platform refuses task numbers it cannot store, exactly like M02 does.
   if(typeof body.line_id!=='string'||body.line_id.trim().length<1||body.line_id.trim().length>128||/[\x00-\x1f\x7f]/.test(body.line_id)){
    res.statusCode=400;return res.end(JSON.stringify({code:'INVALID_INPUT',message:'设备订单号（lineId）长度须为1～128字符'}));
   }
   // Like M02: sample times must be plain four-digit-year timestamps (a year beyond 9999 is written "+033658-…").
   const stamp=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
   if(![body.first_sample_time,body.last_sample_time].every(v=>v===undefined||(typeof v==='string'&&stamp.test(v)))){
    res.statusCode=400;return res.end(JSON.stringify({code:'RECORD_INVALID',message:'请求内容不符合契约'}));
   }
   const n=new Set(state.binds).size+(state.binds.includes(body.line_id)?0:1);
   state.binds.push(body.line_id);
   return ok({reused:state.binds.filter(l=>l===body.line_id).length>1,device_id:'HY-JX-01',line_id:body.line_id,data_environment:'SIMULATED',metric_code:GAP,
    task_id:'task-'+body.line_id,task_code:'T'+body.line_id,work_order_id:'wo-'+n,external_code:body.line_id,spool_id:'sp-'+n,spool_code:body.line_id,
    binding_id:'bind-'+body.line_id,binding_version:'1',snapshot_hash:'a'.repeat(64),recipe_version_id:null,method_id:'device-process-width',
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
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hy-taskno03-'));
 const prev=process.env.TASKNO03_TEST_TOKEN;process.env.TASKNO03_TEST_TOKEN='test-device-token';
 t.after(()=>{if(prev===undefined)delete process.env.TASKNO03_TEST_TOKEN;else process.env.TASKNO03_TEST_TOKEN=prev;});
 const collector=new AutoCollector({...testConfig(GAP),baseUrl:'http://127.0.0.1:'+vendor.address().port,platformUrl:'http://127.0.0.1:'+platform.address().port,
  platformTokenEnv:'TASKNO03_TEST_TOKEN',deviceId:'HY-JX-01',queueFile:path.join(dir,'auto.sqlite'),startTime:dateText(t0,480),overlapMs:5000,idleFinishMs:0,syncImages:false});
 t.after(()=>{try{collector.close();}catch{}});
 return {state,collector};
}
const aside=collector=>collector.db.prepare('SELECT source_id,line_id,reason,seen_count FROM set_aside_rows ORDER BY rowid').all().map(r=>({...r}));

test('a row with an over-long record id is set aside; the other rows of the device keep flowing',async t=>{
 const t0=Date.parse('2026-12-20T02:00:00.000Z'),{state,collector}=await harness(t,t0);
 const longId='X'.repeat(129);
 state.rows.push(gapRow('ok-1','T-BAD-001',t0+1000,1.5,1),gapRow(longId,'T-BAD-001',t0+2000,1.6,2),gapRow('ok-2','T-BAD-001',t0+3000,3.6,3));

 const tick1=await collector.pollOnce(t0+4000);
 assert.equal(tick1.fetched,3);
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

 // Once the window has moved past it, the bad row is not even fetched any more.
 state.rows.push(gapRow('ok-4','T-BAD-001',t0+20000,1.9,5));
 const tick3=await collector.pollOnce(t0+21000);
 assert.equal(tick3.enqueued,1);
 assert.equal(aside(collector)[0].seen_count,3);
 state.rows.push(gapRow('ok-5','T-BAD-001',t0+29000,2.0,6));
 const tick4=await collector.pollOnce(t0+30000);
 assert.equal(tick4.fetched,2);
 assert.equal(tick4.enqueued,1);
 assert.equal(tick4.duplicateWindowRows,1);
 assert.equal(aside(collector)[0].seen_count,3);
 assert.equal(state.ingested.size,5);
});

test('a task number the platform cannot store does not block the task numbers that follow',async t=>{
 const t0=Date.parse('2026-12-20T03:00:00.000Z'),{state,collector}=await harness(t,t0);
 const tooLong='M1-LONG-'+'9'.repeat(125);
 state.rows.push(
  gapRow('a-1','T-OK-A',t0+1000,2.5,1),
  gapRow('long-1',tooLong,t0+2000,2.5,1),gapRow('long-2',tooLong,t0+3000,2.6,2),
  gapRow('tab-1','T-TAB\tX',t0+4000,2.5,1),
  gapRow('b-1','T-OK-B',t0+5000,2.5,1),gapRow('b-2','T-OK-B',t0+6000,2.6,2));

 const tick=await collector.pollOnce(t0+7000);
 assert.equal(tick.enqueued,3);
 assert.equal(tick.setAside,3);
 assert.deepEqual(state.binds,['T-OK-A','T-OK-B']);
 assert.equal(state.ingested.size,3);
 assert.deepEqual(aside(collector).map(r=>[r.source_id,r.reason]),[['long-1','VENDOR_LINE_INVALID'],['long-2','VENDOR_LINE_INVALID'],['tab-1','VENDOR_LINE_INVALID']]);
 // The stored task number is cut for the local table only; the full row text is kept.
 assert.equal(aside(collector)[0].line_id.length,256>tooLong.length?tooLong.length:256);
 const kept=JSON.parse(collector.db.prepare("SELECT source_json FROM set_aside_rows WHERE source_id='long-1'").get().source_json);
 assert.equal(kept.lineId,tooLong);
});

test('other row faults are set aside the same way: broken sample clock, missing id, wrong data type, changed source row',async t=>{
 const t0=Date.parse('2026-12-20T04:00:00.000Z'),{state,collector}=await harness(t,t0);
 const badClock={...gapRow('clock-1','T-BAD-002',t0+1000),dataCreateTime:'not-a-number'};
 const noId={...gapRow('gone','T-BAD-002',t0+1500)};delete noId.id;
 const wrongType={...gapRow('type-1','T-BAD-002',t0+1800),dataType:'PITCH'};
 const numericLine={...gapRow('num-1','x',t0+1900),lineId:12345};
 state.rows.push(gapRow('ok-1','T-BAD-002',t0+1000,1.5,1),badClock,noId,wrongType,numericLine,gapRow('ok-2','T-BAD-003',t0+3000,1.2,1));

 const tick1=await collector.pollOnce(t0+4000);
 assert.equal(tick1.enqueued,2);
 assert.equal(tick1.setAside,4);
 assert.deepEqual(state.binds,['T-BAD-002','T-BAD-003']);
 assert.deepEqual(aside(collector).map(r=>r.reason).sort(),['VENDOR_ID_INVALID','VENDOR_LINE_INVALID','VENDOR_TIMESTAMP_INVALID','VENDOR_TYPE_MISMATCH']);

 // The source later changes a row that was already taken over: the first version stays, the new one is set aside.
 state.rows=state.rows.map(r=>r.id==='ok-2'?{...r,buildWidth:9.9}:r);
 const tick2=await collector.pollOnce(t0+5000);
 assert.equal(tick2.enqueued,0);
 assert.equal(tick2.setAside,1);
 assert.equal(state.ingested.size,2);
 assert.equal(aside(collector).filter(r=>r.reason==='VENDOR_SOURCE_CONTENT_CONFLICT').length,1);
 assert.equal([...state.ingested.values()].find(r=>r.task_id==='task-T-BAD-003').values[0].value,'1.2');
 // A task number that only differs by surrounding blanks is the same row, not a changed one.
 state.rows=state.rows.map(r=>r.id==='ok-1'?{...r,lineId:' T-BAD-002 '}:r.id==='ok-2'?{...r,buildWidth:1.2}:r);
 const tick3=await collector.pollOnce(t0+6000);
 assert.equal(tick3.setAside,0);
 assert.equal(aside(collector).length,5);
});

test('a sample clock beyond the year 9999 is set aside; the rest of the task still arrives',async t=>{
 const t0=Date.parse('2026-12-20T06:00:00.000Z'),{state,collector}=await harness(t,t0);
 // Stored by the device just now, but its sample clock says the year 33658. The platform cannot take such a time.
 const farFuture={...gapRow('far-1','T-FAR-001',t0+2000,1.6,2),dataCreateTime:'999999999999999'};
 state.rows.push(gapRow('ok-1','T-FAR-001',t0+1000,1.5,1),farFuture,gapRow('ok-2','T-FAR-001',t0+3000,1.7,3),gapRow('ok-3','T-FAR-002',t0+4000,1.8,1));

 const tick=await collector.pollOnce(t0+5000);
 assert.equal(tick.setAside,1);
 assert.deepEqual(tick.setAsideRows,[{id:'far-1',line_id:'T-FAR-001',reason:'VENDOR_TIMESTAMP_INVALID'}]);
 // The good rows of the same task and the next task are stored.
 assert.equal(tick.enqueued,3);
 assert.deepEqual([...state.ingested.values()].map(r=>r.source_record_id).sort(),['ok-1','ok-2','ok-3']);
 assert.deepEqual(state.binds,['T-FAR-001','T-FAR-002']);

 // The limit is the last moment of the year 9999. Sample times before it, however far in the future, are not this
 // fault: they stay with the collector's own handling of future times.
 const at=iso=>({...gapRow('edge','T-FAR-001',t0),dataCreateTime:String(Date.parse(iso))});
 assert.equal(collector.rowFault(at('9999-12-31T23:59:59.999Z'),{dataType:'GAP'}),null);
 assert.equal(collector.rowFault(at('2099-01-01T00:00:00.000Z'),{dataType:'GAP'}),null);
 assert.equal(collector.rowFault(at('1970-01-01T00:00:00.000Z'),{dataType:'GAP'}),null);
 assert.equal(collector.rowFault({...at('9999-12-31T23:59:59.999Z'),dataCreateTime:'253402300800000'},{dataType:'GAP'}),'VENDOR_TIMESTAMP_INVALID');
});

test('one very large row is set aside instead of blocking the upload queue for good',async t=>{
 const t0=Date.parse('2026-12-20T07:00:00.000Z'),{state,collector}=await harness(t,t0);
 // About 1.2 MB in one text field: more than one upload to the platform may carry (1 MiB).
 const big={...gapRow('big-1','T-BIG-001',t0+2000,1.6,2),customerNames:'大'.repeat(400000)};
 state.rows.push(gapRow('ok-1','T-BIG-001',t0+1000,1.5,1),big,gapRow('ok-2','T-BIG-001',t0+3000,1.7,3));

 const tick1=await collector.pollOnce(t0+4000);
 assert.equal(tick1.setAside,1);
 assert.deepEqual(tick1.setAsideRows,[{id:'big-1',line_id:'T-BIG-001',reason:'VENDOR_RECORD_TOO_LARGE'}]);
 assert.equal(tick1.enqueued,2);
 assert.equal(state.ingested.size,2);
 // Only the first 64 KB of the row text are kept locally.
 assert.equal(collector.db.prepare("SELECT length(source_json) AS n FROM set_aside_rows WHERE source_id='big-1'").get().n,65536);

 // The queue is not blocked: later rows keep arriving.
 state.rows.push(gapRow('ok-3','T-BIG-001',t0+5000,1.8,4));
 const tick2=await collector.pollOnce(t0+6000);
 assert.equal(tick2.enqueued,1);
 assert.equal(state.ingested.size,3);
 assert.deepEqual(tick2.states.map(s=>[s.state,s.count]),[['STORED',3]]);

 // A row that is large but fits into one upload is not set aside; the platform decides about it.
 const fits={...gapRow('fits-1','T-BIG-001',t0+7000,1.9,5),customerNames:'x'.repeat(300000)};
 state.rows.push(fits);
 const tick3=await collector.pollOnce(t0+8000);
 assert.equal(tick3.setAside,0);
 assert.equal(tick3.enqueued,1);
 assert.equal(state.ingested.size,4);
});

test('a row with a number too long to be read exactly is set aside as the source wrote it',async t=>{
 const t0=Date.parse('2026-12-20T08:00:00.000Z'),{state,collector}=await harness(t,t0);
 // 21 significant digits: JSON.parse would silently round this to 2.5.
 const inexact={...gapRow('exact-1','T-NUM-001',t0+2000,1.6,2),buildWidth:'RAW:2.50000000000000000001'};
 state.rows.push(gapRow('ok-1','T-NUM-001',t0+1000,1.5,1),inexact,gapRow('ok-2','T-NUM-001',t0+3000,1.7,3));

 const tick1=await collector.pollOnce(t0+4000);
 assert.equal(tick1.fetched,3);
 assert.equal(tick1.setAside,1);
 assert.deepEqual(tick1.setAsideRows,[{id:'exact-1',line_id:'T-NUM-001',reason:'VENDOR_NUMBER_UNSAFE'}]);
 assert.equal(tick1.enqueued,2);
 // The rounded value never reaches the platform.
 assert.deepEqual([...state.ingested.values()].map(r=>r.values[0].value).sort(),['1.5','1.7']);
 const kept=collector.db.prepare("SELECT source_json FROM set_aside_rows WHERE source_id='exact-1'").get().source_json;
 assert.match(kept,/"buildWidth":2\.50000000000000000001[,}]/);

 // Seen again in the overlap window: only counted, and new rows still arrive.
 state.rows.push(gapRow('ok-3','T-NUM-001',t0+5000,1.8,4));
 const tick2=await collector.pollOnce(t0+6000);
 assert.equal(tick2.setAside,0);
 assert.equal(tick2.enqueued,1);
 assert.equal(aside(collector)[0].seen_count,2);

 // The same kind of number outside the rows makes the whole response unusable: nothing is taken, nothing set aside.
 state.rows.push(gapRow('ok-4','T-NUM-001',t0+7000,1.9,5));
 state.envelope={total:'RAW:1.00000000000000000001'};
 await assert.rejects(collector.pollOnce(t0+8000),/VENDOR_NUMBER_UNSAFE/);
 assert.equal(state.ingested.size,3);
 assert.equal(aside(collector).length,1);
 state.envelope=null;
 const tick4=await collector.pollOnce(t0+9000);
 assert.equal(tick4.enqueued,1);
});

test('reading a response row by row: only rows of "data" may hold inexact numbers',()=>{
 const wrap=data=>'{"code":200,"success":true,"msg":"a } ] \\" , {","timestamp":"1","count":3, "data" : ['+data+'] , "tail":{"data":[1.5]}}';
 const safe='{"id":"a","buildWidth":1.5,"note":"1.00000000000000000001 is only text"}';
 const deep='{"id":"b","nested":{"list":[1,{"x":0.1000000000000000000001}],"s":"]}"},"buildWidth":2.5}';
 const big='{"id":"c","seat":12345678901234567890}';
 const text=wrap([safe,deep,big].join(' ,\n '));

 // Default: as before, any inexact number refuses the whole response.
 assert.throws(()=>parseVendorJson(text),/VENDOR_NUMBER_UNSAFE/);
 assert.throws(()=>parseVendorJson(text,{unsafeRowsByCaller:false}),/VENDOR_NUMBER_UNSAFE/);

 const body=parseVendorJson(text,{unsafeRowsByCaller:true});
 assert.equal(body.data.length,3);
 assert.equal(unsafeRowSource(body.data[0]),undefined);
 assert.equal(unsafeRowSource(body.data[1]),deep);
 assert.equal(unsafeRowSource(body.data[2]),big);
 // The mark does not travel with the row's own content.
 assert.equal(JSON.stringify(body.data[2]),'{"id":"c","seat":12345678901234567000}');
 assert.deepEqual(Object.keys(body.data[1]),['id','nested','buildWidth']);

 // A response without inexact numbers is read exactly as before, with or without the option.
 const plain=wrap(safe);
 assert.deepEqual(parseVendorJson(plain,{unsafeRowsByCaller:true}),JSON.parse(plain));
 assert.equal(unsafeRowSource(parseVendorJson(plain,{unsafeRowsByCaller:true}).data[0]),undefined);

 // Still refused as a whole: inexact numbers outside the rows, in a bare element of "data", with "data" written
 // twice or in escaped form, or when "data" is no list.
 const whole=[
  '{"code":200,"count":1.00000000000000000001,"data":['+safe+']}',
  '{"code":200,"data":['+safe+'],"extra":{"data":[1.00000000000000000001]}}',
  '{"code":200,"data":[1.00000000000000000001]}',
  '{"code":200,"data":[['+big+']]}',
  '{"code":200,"data":['+big+'],"data":['+safe+']}',
  '{"code":200,"d\\u0061ta":['+big+']}',
  '{"code":200,"data":'+big+'}',
  '['+big+']',
  '{"code":200,"data":['+big+']',
 ];
 for(const bad of whole)assert.throws(()=>parseVendorJson(bad,{unsafeRowsByCaller:true}),/VENDOR_NUMBER_UNSAFE/,bad);
 // Exponents beyond what can be compared count as inexact too.
 assert.equal(unsafeRowSource(parseVendorJson('{"data":[{"id":"e","v":1e-500}]}',{unsafeRowsByCaller:true}).data[0]),'{"id":"e","v":1e-500}');
 // Broken JSON without such numbers keeps its own error.
 assert.throws(()=>parseVendorJson('{"data":[',{unsafeRowsByCaller:true}),/VENDOR_JSON_INVALID/);
});

test('several rows without a usable record id do not look like duplicates of each other',async t=>{
 const t0=Date.parse('2026-12-20T08:30:00.000Z'),{state,collector}=await harness(t,t0);
 const long='L'.repeat(200);
 state.rows.push(gapRow('ok-1','T-ID-001',t0+1000,1.5,1),gapRow('','T-ID-001',t0+1500,1.5,2),gapRow('','T-ID-001',t0+2000,1.6,3),
  gapRow(long,'T-ID-001',t0+2500,1.6,4),gapRow(long,'T-ID-001',t0+2600,1.7,5),gapRow('ok-2','T-ID-001',t0+3000,1.7,6));
 const tick=await collector.pollOnce(t0+4000);
 assert.equal(tick.enqueued,2);
 assert.equal(tick.setAside,4);
 assert.deepEqual(aside(collector).map(r=>r.reason),Array(4).fill('VENDOR_ID_INVALID'));
 assert.equal(state.ingested.size,2);
});

test('a response that is wrong as a whole still fails the poll and sets nothing aside',async t=>{
 const t0=Date.parse('2026-12-20T05:00:00.000Z'),{state,collector}=await harness(t,t0);
 state.rows.push(gapRow('ok-1','T-ENV-001',t0+1000,1.5,1),gapRow('ok-2','T-ENV-001',t0+2000,1.6,2));
 state.envelope={count:1};
 await assert.rejects(collector.pollOnce(t0+3000),/VENDOR_COUNT_INVALID/);
 assert.equal(state.ingested.size,0);
 assert.equal(aside(collector).length,0);
 state.envelope=null;
 const tick=await collector.pollOnce(t0+4000);
 assert.equal(tick.enqueued,2);
 assert.equal(tick.setAside,0);
});

test('a held row without a task number that the source changes is set aside; the task numbers that follow keep flowing',async t=>{
 const t0=Date.parse('2026-12-21T02:00:00.000Z'),{state,collector}=await harness(t,t0);
 // A trial reading from before the operator typed the task number: it is held locally, nothing is uploaded.
 state.rows.push(gapRow('trial-1','',t0+1000,2.1,1));
 const tick1=await collector.pollOnce(t0+2000);
 assert.equal(tick1.skippedUnlabeled,1);
 assert.equal(state.ingested.size,0);

 // The source serves that same reading again with another value, and a normal task number follows.
 // Before, this failed every poll from here on, so nothing of T-NEXT-001 ever arrived.
 state.rows[0]={...state.rows[0],buildWidth:5.5};
 state.rows.push(gapRow('n-1','T-NEXT-001',t0+3000,2.5,1),gapRow('n-2','T-NEXT-001',t0+4000,2.6,2));
 const tick2=await collector.pollOnce(t0+5000);
 assert.equal(tick2.enqueued,2);
 assert.equal(tick2.setAside,1);
 assert.deepEqual(tick2.setAsideRows,[{id:'trial-1',line_id:'',reason:'VENDOR_SOURCE_CONTENT_CONFLICT'}]);
 assert.deepEqual(state.binds,['T-NEXT-001']);
 assert.equal(state.ingested.size,2);
 // The version that was held first stays untouched; the changed copy is kept with its reason.
 assert.equal(JSON.parse(collector.db.prepare("SELECT source_json FROM skipped_unlabeled WHERE id='trial-1'").get().source_json).buildWidth,2.1);
 assert.deepEqual(aside(collector),[{source_id:'trial-1',line_id:'',reason:'VENDOR_SOURCE_CONTENT_CONFLICT',seen_count:1}]);
 assert.equal(JSON.parse(collector.db.prepare("SELECT source_json FROM set_aside_rows WHERE source_id='trial-1'").get().source_json).buildWidth,5.5);

 // Still inside the overlap window on the next poll: only counted again, new data keeps arriving.
 state.rows.push(gapRow('n-3','T-NEXT-001',t0+6000,2.7,3));
 const tick3=await collector.pollOnce(t0+7000);
 assert.equal(tick3.enqueued,1);
 assert.equal(tick3.setAside,0);
 assert.equal(aside(collector)[0].seen_count,2);
 assert.equal(state.ingested.size,3);

 // Filling in only the task number of the held reading (same value as first held) is still taken, as before.
 state.rows[0]={...state.rows[0],buildWidth:2.1,lineId:'T-NEXT-001'};
 const tick4=await collector.pollOnce(t0+8000);
 assert.equal(tick4.setAside,0);
 assert.equal(collector.db.prepare("SELECT count(*) n FROM skipped_unlabeled WHERE id='trial-1'").get().n,0);
 assert.equal(state.ingested.size,4);
});
