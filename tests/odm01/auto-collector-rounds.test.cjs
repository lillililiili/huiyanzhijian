'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {AutoCollector}=require('../../adapters/inspur/http/auto-collector.cjs');
const {GAP,dateText,testConfig,stableId}=require('../../adapters/inspur/http/contract.cjs');
const device='HY-JX-01',epoch=Date.parse('2026-12-01T00:00:00Z');
function sample(id,lineId,second){
 const ms=epoch+second*1000;
 return {id,lineId,dataCreateTime:String(ms),createTime:dateText(ms,480),dataType:'GAP',buildWidth:2};
}
function binding(line,round,extra={}){
 return {device_id:device,line_id:line,capture_session_id:'session-'+round,task_id:'task-'+round,task_code:'code-'+round,
  binding_id:'binding-'+round,binding_version:String(round),recipe_version_id:'recipe-1',
  effective_at:new Date(epoch).toISOString(),next_capture_sequence:'1',reused:false,...extra};
}
async function fixture(t,bind){
 const state={rows:[],sent:[],requests:[],events:[],sessions:0,beats:[],windows:[]};
 const vendor=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const {page,limit,startTime}=JSON.parse(body);
  state.windows.push(startTime);
  res.end(JSON.stringify({code:200,success:true,msg:'ok',timestamp:String(epoch),count:state.rows.length,
   data:state.rows.slice((page-1)*limit,page*limit)}));
 });
 await new Promise(done=>vendor.listen(0,'127.0.0.1',done));
 t.after(()=>new Promise(done=>{vendor.close(done);vendor.closeAllConnections();}));
 const c=state.collector=new AutoCollector({...testConfig(GAP),deviceId:device,queueFile:':memory:',syncImages:false,
  baseUrl:'http://127.0.0.1:'+vendor.address().port,platformUrl:'http://127.0.0.1',limit:2});
 t.after(()=>c.close());
 c.platform=async(route,b)=>{
  if(route==='/ingestion/profile')return {data_environment:'SIMULATED',devices:[{device_id:device,raw_schema_versions:['inspur-gap-http.v1']}]};
  if(route==='/device-sessions')return {connection_id:'conn-'+(++state.sessions)};
  if(route==='/device-status:heartbeat'){state.beats.push(b);return {accepted:true};}
  if(route.endsWith('/odm-auto-bind')){
   state.requests.push(b);
   state.events.push('bind '+b.line_id);
   return bind(b,state);
  }
  if(route==='/receipts:query')return {items:state.receipts||[]};
  assert.equal(route,'/measurements:ingest');
  state.events.push('ingest '+b.records.map(r=>r.source_record_id).join(','));
  state.sent.push(...b.records);
  if(state.drop){state.drop=false;throw Error('DROP');}
  return {counts:{total:b.records.length},items:b.records.map((r,i)=>({input_index:i,source_id:r.record_id,
   receipt_status:state.retry?'REJECTED':'STORED',retryable:Boolean(state.retry)}))};
 };
 state.poll=()=>c.pollOnce(epoch+60000);
 return state;
}

test('same-window A B A is ordered by sample time, finishes each upload before switch and restarts sequences',async t=>{
 const s=await fixture(t,(b,state)=>binding(b.line_id,state.requests.length));
 s.rows=[sample('a3','A',4),sample('a2','A',2),sample('b1','B',3),sample('a1','A',1)];
 const result=await s.poll();
 assert.deepEqual(s.events,['bind A','ingest a1,a2','bind B','ingest b1','bind A','ingest a3']);
 assert.equal(result.activeLineId,'A');
 assert.deepEqual(s.sent.map(r=>[r.task_id,r.capture_sequence]),[['task-1','1'],['task-1','2'],['task-2','1'],['task-3','1']]);
 assert.equal(s.requests[2].capture_session_id,undefined);
 assert.equal((await s.poll()).enqueued,0);
 assert.equal(s.requests.length,3);
});

test('an apparently active cached order is always confirmed, and late rows keep their own session and frozen rule',async t=>{
 const old=binding('A',1,{rule_snapshot:{comparison:{operator:'LE',upper:'1'}}});
 const current=binding('A',3,{rule_snapshot:{comparison:{operator:'LE',upper:'3'}}});
 const s=await fixture(t,b=>Date.parse(b.first_sample_time)<epoch+5000?{...old,historical:true,reused:true,next_capture_sequence:'9'}:current);
 const c=s.collector;
 c.db.prepare('INSERT INTO line_binding VALUES(?,?,?,?,?)').run('A',JSON.stringify(old),8,epoch+3000,'old');
 c.setMeta('active_line_id','A');
 s.rows=[sample('new','A',9)];
 await s.poll();
 assert.equal(s.sent[0].task_id,'task-3');
 assert.equal(s.sent[0].capture_sequence,'1');
 c.setMeta('last_activity_ms','123');
 s.rows=[sample('late','A',2)];
 await s.poll();
 assert.equal(s.sent[1].task_id,'task-1');
 assert.equal(s.sent[1].capture_sequence,'9');
 assert.equal(c.getMeta('last_activity_ms'),'123');
 const row=c.db.prepare('SELECT * FROM line_binding WHERE line_id=?').get('A');
 assert.equal(JSON.parse(row.binding_json).task_id,'task-3');
 assert.equal(row.next_sequence,2);
 assert.equal(c.bindingForRecord('A',s.sent[1]).rule_snapshot.comparison.upper,'1');
 assert.equal(c.bindingForRecord('A',s.sent[0]).rule_snapshot.comparison.upper,'3');
 c.config.syncImages=true;c.imageSupported=true;c.config.platformToken='test';
 await c.syncPendingImages();
 const reason=id=>c.db.prepare('SELECT detail FROM evidence_sync WHERE id=?').get(id).detail;
 assert.equal(reason('late'),'EMPTY');
 assert.equal(reason('new'),'PASS_RECORD_SKIPPED');
 await c.sendHeartbeat();
 assert.equal(s.beats.at(-1).observed_task_id,'task-3');
 assert.equal(s.beats.at(-1).last_record_id,s.sent[0].record_id);
});

test('a cross-round 409 splits on samples without resetting the connection, historical rows never take over',async t=>{
 const s=await fixture(t,b=>{
  if(b.line_id==='B')return binding('B',4);
  if(Date.parse(b.first_sample_time)<epoch+5000&&Date.parse(b.last_sample_time)>=epoch+5000)
   throw Object.assign(Error('split'),{status:409,code:'ODM_SPLIT_REQUIRED'});
  const round=Date.parse(b.first_sample_time)<epoch+5000?1:3;
  return binding('A',round,{historical:true,reused:true});
 });
 s.rows=[sample('b1','B',12)];await s.poll();
 s.rows=[sample('a1','A',1),sample('a2','A',7),sample('a3','A',8)];
 const result=await s.poll();
 assert.equal(s.sessions,1);
 assert.equal(result.activeLineId,'B');
 assert.deepEqual(s.sent.map(r=>[r.binding_id,r.capture_sequence]),[['binding-4','1'],['binding-1','1'],['binding-3','1'],['binding-3','2']]);
 assert.equal(result.enqueued,3);
});

test('a pending acknowledgement keeps the next switch waiting and retries the original bytes',async t=>{
 const s=await fixture(t,(b,state)=>binding(b.line_id,state.requests.length));
 s.rows=[sample('a1','A',1),sample('b1','B',2)];
 s.drop=true;
 await assert.rejects(s.poll(),/DROP/);
 assert.equal(s.requests.length,1);
 assert.equal(s.collector.getMeta('watermark_ms'),null);
 s.retry=true;
 await assert.rejects(s.poll(),/PENDING/);
 assert.equal(s.requests.length,1);
 s.retry=false;
 await s.collector.pollOnce(epoch+86400000);
 assert.equal(s.windows[1],s.windows[0],'replay keeps the original window after a prolonged outage');
 assert.deepEqual(s.sent[0],s.sent[1]);
 assert.deepEqual(s.sent[0],s.sent[2]);
 assert.deepEqual(s.sent.map(r=>r.task_id),['task-1','task-1','task-1','task-2']);
});

test('recover a missing local queue by receipt and keep same-session sequence monotonic',async t=>{
 const s=await fixture(t,()=>binding('A',3,{reused:true,next_capture_sequence:'17'}));
 s.rows=[sample('known','A',5),sample('new','A',6)];
 s.receipts=[{lookup_status:'FOUND',source_id:stableId(device,'known'),initial_status:'STORED'}];
 await s.poll();
 s.rows.push(sample('next','A',7));await s.poll();
 assert.deepEqual(s.sent.map(r=>[r.source_record_id,r.capture_sequence]),[['new','17'],['next','18']]);
 assert.equal(s.collector.db.prepare('SELECT count(*) AS n FROM outbox').get().n,3);
});

test('cannot split one timestamp or silently replace a business conflict with a new session',async t=>{
 const s=await fixture(t,()=>{throw Object.assign(Error('split'),{status:409,code:'ODM_SPLIT_REQUIRED'});});
 s.rows=[sample('x','A',1)];await assert.rejects(s.poll(),/split/);
 assert.equal(s.sessions,1);
 assert.equal(s.requests.length,1);
 assert.equal(s.collector.getMeta('watermark_ms'),null);
});

test('HTTP ODM_SPLIT_REQUIRED is handled locally, other failures retain their original status and code',async t=>{
 const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const b=JSON.parse(body);
  if(b.line_id==='B'){res.statusCode=503;res.end('{"code":"DEPENDENCY_UNAVAILABLE"}');return;}
  if(b.first_sample_time!==b.last_sample_time){res.statusCode=409;res.end('{"code":"ODM_SPLIT_REQUIRED"}');return;}
  const old=Date.parse(b.first_sample_time)===epoch+1000;
  res.end(JSON.stringify({code:'OK',data:binding('A',old?1:3,{historical:old,reused:true})}));
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));
 t.after(()=>new Promise(done=>{server.close(done);server.closeAllConnections();}));
 const s=await fixture(t,(b,state)=>AutoCollector.prototype.platform.call(state.collector,'/devices/'+device+'/odm-auto-bind',b));
 Object.assign(s.collector.config,{platformUrl:'http://127.0.0.1:'+server.address().port,platformTokenEnv:'ODM_TEST_LOCAL_CREDENTIAL',platformToken:'test'});
 s.rows=[sample('old','A',1),sample('current','A',9)];
 await s.poll();
 assert.deepEqual(s.sent.map(r=>r.task_id),['task-1','task-3']);
 assert.equal(s.sessions,1);
 s.rows=[sample('unavailable','B',10)];
 await assert.rejects(s.poll(),{status:503,code:'DEPENDENCY_UNAVAILABLE'});
 assert.equal(s.collector.getMeta('active_line_id'),'A');
});

test('unmatched old samples stay in the local queue with their original values and do not block later orders',async t=>{
 const s=await fixture(t,b=>{
  if(Date.parse(b.first_sample_time)<epoch+3000)throw Object.assign(Error('conflict'),{status:409,code:'ODM_TIME_CONFLICT'});
  return binding(b.line_id,b.line_id==='A'?3:4);
 });
 const conflict={...sample('early','A',1),buildWidth:null};
 s.rows=[conflict,sample('valid','A',4),sample('next','B',6)];
 const result=await s.poll();
 assert.equal(result.timeConflicts,1);
 assert.equal(result.activeLineId,'B');
 assert.deepEqual(s.sent.map(r=>r.source_record_id),['valid','next']);
 const local=s.collector.db.prepare('SELECT * FROM outbox WHERE id=?').get(conflict.id);
 assert.equal(local.state,'TIME_CONFLICT');
 assert.equal(local.receipt,null);
 assert.deepEqual(JSON.parse(local.source_json),conflict);
 const marker=JSON.parse(local.payload);
 assert.equal(marker.reason_code,'ODM_TIME_CONFLICT');
 assert.ok(!marker.task_id&&!marker.capture_sequence&&!marker.values);
 assert.equal((await s.poll()).duplicateWindowRows,3);
 assert.equal(s.sent.length,2);
});
