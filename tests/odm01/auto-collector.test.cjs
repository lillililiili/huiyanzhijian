'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createServer}=require('node:http'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
process.env.INSPUR_ADAPTER_ROOT=path.resolve(__dirname,'../../adapters/inspur/http');
const {GAP,OVERLAP,testConfig,validateQuery,dateText}=require('../../adapters/inspur/http/contract.cjs');
const {queryAll}=require('../../adapters/inspur/http/client.cjs');
const {AutoCollector}=require('../../adapters/inspur/http/collector.cjs');
const {initVendorStore,prepareVendorSample,vendorQuery}=require('../../tools/simulator/dist/vendor-http');
const {record}=require('../../tools/simulator/dist/scenarios');

function vendorGapRow(id,lineId,ms,widthMm=1.8,seat=12.5){
 const dt=dateText(ms,480);
 return {
  id,
  workTableTeam:'甲班',
  customerNames:'测试电缆厂',
  lineId,
  voltageLevel:'110kV',
  processStandard:'GB/T 11017',
  dataDate:dt.slice(0,10),
  dataTime:dt.slice(11),
  seat,
  buildWidth:widthMm,
  createTime:dt,
  buildPicPath:'http://192.168.10.102/pic/'+id+'.jpg',
  dataCreateTime:String(ms),
  coreSpeed:15.2,
  dataType:'GAP',
  horspace:null,
  toleranceTop:3,
  toleranceBottom:0,
 };
}

test('wildcard lineId is rejected by default and accepted only when allowWildcardLine is enabled',()=>{
 const base={startTime:'2026-12-02 08:00:00',endTime:'2026-12-02 08:05:00',page:1,limit:100,dataType:'GAP'};
 assert.throws(()=>validateQuery({...base,lineId:''},GAP),/VENDOR_LINE_REQUIRED/);
 assert.throws(()=>validateQuery(base,GAP),/VENDOR_QUERY_FIELDS/);
 assert.doesNotThrow(()=>validateQuery({...base,lineId:''},GAP,480,{allowWildcardLine:true}));
 assert.doesNotThrow(()=>validateQuery(base,GAP,480,{allowWildcardLine:true}));
 assert.throws(()=>validateQuery({...base,lineId:'x'.repeat(129)},GAP,480,{allowWildcardLine:true}),/VENDOR_LINE_REQUIRED/);
});

test('simulator vendorQuery supports empty lineId across multiple orders while keeping device isolation',()=>{
 const db=new DatabaseSync(':memory:');
 initVendorStore(db);
 try{
  const make=(device,line,task,seq,iso)=>record({
   id:device+'-'+line,
   device_id:device,
   capture_session:line,
   scenario:'normal',
   seed:0,
   assignment:JSON.stringify({metric_code:GAP,task_id:task,binding_id:'b-'+task,binding_version:'1',recipe_version_id:'JX-V1.0'}),
  },seq,iso);
  prepareVendorSample(db,make('HY-JX-01','ORDER-A','task-a',1,'2026-12-02T01:00:01.000Z'));
  prepareVendorSample(db,make('HY-JX-01','ORDER-B','task-b',1,'2026-12-02T01:00:05.000Z'));
  prepareVendorSample(db,make('HY-JX-02','ORDER-C','task-c',1,'2026-12-02T01:00:03.000Z'));

  const qAll={lineId:'',startTime:'2026-12-02 09:00:00',endTime:'2026-12-02 09:00:10',limit:10,page:1,dataType:'GAP'};
  const resAll=vendorQuery(db,GAP,'HY-JX-01',qAll);
  assert.equal(resAll.count,2);
  assert.deepEqual(resAll.data.map(r=>r.lineId),['ORDER-A','ORDER-B']);

  const resSingle=vendorQuery(db,GAP,'HY-JX-01',{...qAll,lineId:'ORDER-B'});
  assert.equal(resSingle.count,1);
  assert.equal(resSingle.data[0].lineId,'ORDER-B');
 }finally{
  db.close();
 }
});

test('AutoCollector polls without lineId, skips unlabeled warm-up rows, auto-binds order switches, deduplicates overlap, and recovers from ingest drop',async t=>{
 const t0=Date.parse('2026-12-02T02:00:00.000Z');
 let vendorRows=[
  vendorGapRow('v-warmup','',t0+1000,1.2,0.5),
  vendorGapRow('v-a1','GD-AUTO-01',t0+2000,1.6,5.0),
  vendorGapRow('v-a2','GD-AUTO-01',t0+3000,3.4,10.0),
 ];
 const vendorQueries=[];
 const vendorServer=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const q=JSON.parse(raw);
  vendorQueries.push(q);
  const startMs=Date.parse(q.startTime.replace(' ','T')+'Z')-480*60000;
  const endMs=Date.parse(q.endTime.replace(' ','T')+'Z')-480*60000+999;
  const matched=vendorRows.filter(r=>{
   const ms=Number(r.dataCreateTime);
   return ms>=startMs&&ms<=endMs&&(!q.lineId||r.lineId===q.lineId)&&r.dataType===q.dataType;
  });
  const slice=matched.slice((q.page-1)*q.limit,q.page*q.limit);
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({code:200,success:true,msg:'ok',timestamp:String(Date.now()),count:matched.length,data:slice}));
 });
 await new Promise(r=>vendorServer.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>{vendorServer.close(r);vendorServer.closeAllConnections();}));

 const bindings=new Map();
 const ingested=new Map();
 const autoBindCalls=[];
 const autoFinishCalls=[];
 let heartbeats=0;
 let dropNextIngest=false;
 let bindingCounter=0;

 const platformServer=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const body=raw?JSON.parse(raw):null;
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/v1/ingestion/profile'){
   res.end(JSON.stringify({code:'OK',data:{data_environment:'SIMULATED',devices:[{device_id:'HY-JX-01',raw_schema_versions:['inspur-gap-http.v1']}]}}));
   return;
  }
  if(req.url==='/api/v1/device-sessions'){
   res.end(JSON.stringify({code:'OK',data:{connection_id:'conn-1',device_id:body.device_id,client_session_id:body.client_session_id,active:true,server_time:new Date().toISOString()}}));
   return;
  }
  if(req.url==='/api/v1/device-status:heartbeat'){
   heartbeats++;
   res.end(JSON.stringify({code:'OK',data:{accepted:true,reason_code:null,server_time:new Date().toISOString(),online_until:new Date(Date.now()+30000).toISOString()}}));
   return;
  }
  if(req.url==='/api/v1/devices/HY-JX-01/odm-auto-bind'){
   autoBindCalls.push(body);
   let b=bindings.get(body.line_id);
   if(!b){
    const n=++bindingCounter;
    b={
     reused:false,
     device_id:'HY-JX-01',
     line_id:body.line_id,
     data_environment:'SIMULATED',
     metric_code:GAP,
     task_id:'task-'+n,
     task_code:'20261202000'+n,
     work_order_id:'wo-'+n,
     external_code:body.line_id,
     spool_id:'spool-'+n,
     spool_code:body.line_id,
     binding_id:'bind-'+n,
     binding_version:String(n),
     snapshot_hash:'a'.repeat(64),
     recipe_version_id:'JX-V1.0',
     method_id:'test-jx',
     capture_session_id:'odm-auto-sess-'+n,
     effective_at:body.first_sample_time,
     next_capture_sequence:'1',
     ended_task_id:n>1?'task-'+(n-1):null,
    };
    bindings.set(body.line_id,b);
   }else{
    b={...b,reused:true,ended_task_id:null};
   }
   res.end(JSON.stringify({code:'OK',data:b}));
   return;
  }
  if(req.url==='/api/v1/devices/HY-JX-01/odm-auto-finish'){
   autoFinishCalls.push(body);
   res.end(JSON.stringify({code:'OK',data:{ended:true,task_id:body.expected_task_id,state:'ENDED',ended_task_id:body.expected_task_id}}));
   return;
  }
  if(req.url==='/api/v1/measurements:ingest'){
   if(dropNextIngest){
    dropNextIngest=false;
    res.destroy();
    return;
   }
   const items=body.records.map((r,i)=>{
    const prev=ingested.get(r.record_id);
    if(prev)assert.equal(prev,JSON.stringify(r));
    else ingested.set(r.record_id,JSON.stringify(r));
    return {input_index:i,source_id:r.record_id,receipt_status:prev?'DUPLICATE':'STORED',initial_status:'STORED'};
   });
   res.end(JSON.stringify({code:'OK',data:{counts:{total:items.length},items}}));
   return;
  }
  res.statusCode=404;res.end(JSON.stringify({code:'NOT_FOUND'}));
 });
 await new Promise(r=>platformServer.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>{platformServer.close(r);platformServer.closeAllConnections();}));

 const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'hy-odm04-'));
 const prevToken=process.env.ODM04_TEST_TOKEN;
 process.env.ODM04_TEST_TOKEN='test-device-token';
 t.after(()=>{if(prevToken===undefined)delete process.env.ODM04_TEST_TOKEN;else process.env.ODM04_TEST_TOKEN=prevToken;});

 const cfg={
  ...testConfig(GAP),
  baseUrl:'http://127.0.0.1:'+vendorServer.address().port,
  platformUrl:'http://127.0.0.1:'+platformServer.address().port,
  platformTokenEnv:'ODM04_TEST_TOKEN',
  deviceId:'HY-JX-01',
  queueFile:path.join(tmpDir,'auto.sqlite'),
  startTime:dateText(t0,480),
  overlapMs:5000,
  idleFinishMs:60000,
 };

 let collector=new AutoCollector(cfg);
 t.after(()=>{try{collector.close();}catch{}});

 // Poll 1: warm-up row skipped, GD-AUTO-01 bound & 2 valid rows stored.
 const tick1=await collector.pollOnce(t0+4000);
 assert.equal(vendorQueries[0].lineId,'');
 assert.equal(tick1.skippedUnlabeled,1);
 assert.equal(tick1.enqueued,2);
 assert.equal(ingested.size,2);
 assert.equal(autoBindCalls.length,1);
 assert.equal(autoBindCalls[0].line_id,'GD-AUTO-01');
 assert(heartbeats>=1);

 // Poll 2: overlapping window sees v-a2 again + new order GD-AUTO-02 with ingest drop, then restart replay.
 vendorRows.push(
  vendorGapRow('v-b1','GD-AUTO-02',t0+6000,2.1,1.0),
  vendorGapRow('v-b2','GD-AUTO-02',t0+7000,3.8,6.0)
 );
 dropNextIngest=true;
 await assert.rejects(()=>collector.pollOnce(t0+8000));
 assert.equal(collector.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='PENDING'").get().n,2);

 collector.close();
 collector=new AutoCollector(cfg);
 const tick2Replay=await collector.pollOnce(t0+9000);
 assert.equal(ingested.size,4);
 assert.equal(autoBindCalls.some(c=>c.line_id==='GD-AUTO-02'),true);
 assert.deepEqual(tick2Replay.states.map(s=>[s.state,s.count]),[['STORED',4]]);

 // Poll 3: idle timeout triggers odm-auto-finish cleanly.
 const tick3=await collector.pollOnce(Date.now()+120000);
 assert.equal(tick3.idleFinishedTaskId,'task-2');
 assert.equal(autoFinishCalls.length,1);
});
