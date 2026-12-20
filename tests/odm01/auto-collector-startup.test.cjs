'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {AutoCollector}=require('../../adapters/inspur/http/auto-collector.cjs');
const {GAP,dateText,dateMillis,testConfig}=require('../../adapters/inspur/http/contract.cjs');

const epoch=Date.parse('2026-12-16T05:47:46.000Z');
const device='HY-JX-01';
function fixture(t){
 const directory=mkdtempSync(join(tmpdir(),'odm-startup-'));
 const queueFile=join(directory,'queue.sqlite');
 const samples=[9,9,8,8,9].flatMap((count,frame)=>Array.from({length:count},(_,i)=>{
  const time=epoch+frame*2000+300;
  return {id:frame+'-'+i,lineId:'A',dataType:'GAP',dataCreateTime:String(time),createTime:dateText(time,480),buildWidth:2};
 })).reverse();
 const state={windows:[],sent:[],samples,changeTotal:false,profileDown:false};
 state.durableStart=()=>{
  const db=new DatabaseSync(queueFile,{readOnly:true});
  try{return db.prepare("SELECT v FROM meta WHERE k='pending_window_start_ms'").get()?.v??null;}
  finally{db.close();}
 };
 t.mock.method(globalThis,'fetch',async(_url,opts)=>{
  const q=JSON.parse(opts.body),{page,limit}=q;
  if(page===1)state.windows.push(q.startTime);
  const rows=samples.filter(s=>+s.dataCreateTime>=dateMillis(q.startTime,480)&&+s.dataCreateTime<=dateMillis(q.endTime,480));
  return Response.json({code:200,success:true,msg:'',timestamp:String(epoch),
   count:rows.length+Number(state.changeTotal&&page===2),data:rows.slice((page-1)*limit,page*limit)});
 });
 state.restart=()=>{
  state.collector?.close();
  const collector=state.collector=new AutoCollector({...testConfig(GAP),deviceId:device,queueFile,
   syncImages:false,initialLookbackMs:10000,overlapMs:4000,limit:7,
   baseUrl:'http://127.0.0.1',platformUrl:'http://127.0.0.1'});
  collector.platform=async(route,body)=>{
   if(route==='/ingestion/profile'){
    state.startAtProfile=state.durableStart();
    if(state.profileDown)throw Error('PROFILE_UNAVAILABLE');
    return {data_environment:'SIMULATED',devices:[{device_id:device,raw_schema_versions:['inspur-gap-http.v1']}]};
   }
   if(route==='/device-sessions')return {connection_id:'c'};
   if(route==='/device-status:heartbeat')return {accepted:true};
   if(route.endsWith('/odm-auto-bind'))return {device_id:device,line_id:'A',capture_session_id:'session',
    task_id:'task',binding_id:'binding',binding_version:'1'};
   assert.equal(route,'/measurements:ingest');
   state.sent.push(...body.records.map(r=>r.source_record_id));
   return {counts:{total:body.records.length},items:body.records.map((r,input_index)=>({
    input_index,source_id:r.record_id,receipt_status:'STORED'
   }))};
  };
 };
 state.restart();
 t.after(()=>{state.collector.close();rmSync(directory,{recursive:true,force:true})});
 return state;
}

for(const restart of [false,true]){
 test('failed first page sequence retains the entire 43-row window '+(restart?'across SQLite restart':'on retry'),async t=>{
  const s=fixture(t);
  s.changeTotal=true;
  await assert.rejects(s.collector.pollOnce(epoch+10000),/VENDOR_RESULT_CHANGED_RETRY_WINDOW/);
  assert.equal(s.sent.length,0);
  assert.equal(s.collector.getMeta('watermark_ms'),null);
  if(restart)s.restart();
  s.changeTotal=false;
  await s.collector.pollOnce(epoch+15000);
  assert.equal(s.sent.length,43);
  assert.deepEqual(new Set(s.sent),new Set(s.samples.map(r=>r.id)));
  assert.equal(s.windows[1],s.windows[0]);
  assert.equal(s.durableStart(),null);
  assert.equal((await s.collector.pollOnce(epoch+15000)).enqueued,0);
 });
}

test('the initial lower bound is durable before session setup and survives repeated failures',async t=>{
 const s=fixture(t);
 s.profileDown=true;
 await assert.rejects(s.collector.pollOnce(epoch+10000),/PROFILE_UNAVAILABLE/);
 assert.equal(s.startAtProfile,String(epoch));
 s.restart();s.profileDown=false;s.changeTotal=true;
 await assert.rejects(s.collector.pollOnce(epoch+86400000),/VENDOR_RESULT_CHANGED_RETRY_WINDOW/);
 assert.equal(s.durableStart(),String(epoch));
 s.restart();s.changeTotal=false;
 await s.collector.pollOnce(epoch+172800000);
 assert.equal(s.sent.length,43);
 assert.equal(s.durableStart(),null);
});

test('a successful watermark never regresses or reopens an obsolete startup range after restart',async t=>{
 const s=fixture(t);
 await s.collector.pollOnce(epoch+10000);
 const saved=s.collector.getMeta('watermark_ms');
 assert.equal(saved,String(epoch+9000));
 // An interrupted older collector may have committed the watermark before deleting this key.
 s.collector.setMeta('pending_window_start_ms',epoch);
 s.restart();s.changeTotal=true;
 await assert.rejects(s.collector.pollOnce(epoch+12000),/VENDOR_RESULT_CHANGED_RETRY_WINDOW/);
 assert.equal(s.collector.getMeta('watermark_ms'),saved);
 assert.equal(s.windows.at(-1),dateText(Number(saved)-4000,480));
 s.changeTotal=false;
 await s.collector.pollOnce(epoch+7000);
 assert.equal(s.collector.getMeta('watermark_ms'),saved);
 assert.equal(s.sent.length,43);
 assert.equal(s.durableStart(),null);
});
