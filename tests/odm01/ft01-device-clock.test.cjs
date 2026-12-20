'use strict';
// FT01: a device clock that is minutes fast or slow must not lose rows, and sample times are corrected
// once the collector has measured the offset.
const test=require('node:test'),assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {AutoCollector}=require('../../adapters/inspur/http/auto-collector.cjs');
const {GAP,dateText,dateMillis,testConfig}=require('../../adapters/inspur/http/contract.cjs');

const epoch=Date.parse('2026-12-20T02:00:00.000Z');
const device='HY-JX-01';
function fixture(t,skewMs){
 const directory=mkdtempSync(join(tmpdir(),'odm-clock-'));
 const state={sent:[],now:epoch};
 // One row per second from epoch on; the device stamps it with its own (skewed) clock.
 const rows=Array.from({length:600},(_,i)=>{const real=epoch+i*1000,dev=real+skewMs;
  return {real,id:'r'+i,lineId:'HL1',dataType:'GAP',dataCreateTime:String(dev),createTime:dateText(dev,480),buildWidth:2,processWidth:3};});
 t.mock.method(globalThis,'fetch',async(_url,opts)=>{
  const q=JSON.parse(opts.body),{page,limit}=q;
  const from=dateMillis(q.startTime,480),to=dateMillis(q.endTime,480);
  const hit=rows.filter(r=>r.real<=state.now&&+r.dataCreateTime>=from&&+r.dataCreateTime<=to);
  return Response.json({code:200,success:true,msg:'',timestamp:String(state.now),count:hit.length,data:hit.slice((page-1)*limit,page*limit).map(({real,...r})=>r)});
 });
 const collector=new AutoCollector({...testConfig(GAP),deviceId:device,queueFile:join(directory,'q.sqlite'),
  syncImages:false,initialLookbackMs:3600000,overlapMs:10000,limit:200,idleFinishMs:0,baseUrl:'http://127.0.0.1',platformUrl:'http://127.0.0.1'});
 collector.platform=async(route,body)=>{
  if(route==='/ingestion/profile')return {data_environment:'SIMULATED',devices:[{device_id:device,raw_schema_versions:['inspur-gap-http.v1']}]};
  if(route==='/device-sessions')return {connection_id:'c'};
  if(route==='/device-status:heartbeat')return {accepted:true};
  if(route.endsWith('/odm-auto-bind'))return {device_id:device,line_id:'HL1',capture_session_id:'s',task_id:'task',binding_id:'b',binding_version:'1'};
  assert.equal(route,'/measurements:ingest');
  state.sent.push(...body.records.map(r=>({id:r.source_record_id,at:Date.parse(r.sample_time)})));
  return {counts:{total:body.records.length},items:body.records.map((r,input_index)=>({input_index,source_id:r.record_id,receipt_status:'STORED'}))};
 };
 t.after(()=>{collector.close();rmSync(directory,{recursive:true,force:true});});
 return {state,collector,rows};
}

for(const [label,skew] of [['slow',-5*60000],['fast',5*60000],['correct',0]]){
 test(`device clock ${label} by ${skew/60000} minutes: no row is lost and times are corrected`,async t=>{
  const {state,collector}=fixture(t,skew);
  for(let s=10;s<=600;s+=10){state.now=epoch+s*1000;await collector.pollOnce(state.now);}
  // Rows of the last poll interval may still be waiting; everything up to then is sent once.
  const ids=state.sent.map(r=>r.id);
  assert.equal(new Set(ids).size,ids.length,'no duplicates');
  for(let i=0;i<580;i++)assert.ok(ids.includes('r'+i),'row r'+i+' sent');
  assert.equal(collector.clockOffsetMs(),skew);
  // Once measured, sample times are platform time again.
  const late=state.sent.filter(r=>Number(r.id.slice(1))>=120);
  for(const r of late)assert.equal(r.at,epoch+Number(r.id.slice(1))*1000);
 });
}
