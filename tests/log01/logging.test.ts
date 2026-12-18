import test from 'node:test';
import assert from 'node:assert/strict';
import {newLogContext,withLogContext,setLogActor,setLogInput,makeLog,requestEvent,requestLevel,safeError,inputSummary,enabled,logEvent,registerLogSink} from '../../apps/platform/infrastructure/structured-log';
import {safeRoute,recordLog,queryLogs,logStoragePool} from '../../apps/platform/infrastructure/runtime-log';
import {pool} from '../../apps/platform/infrastructure/db';
import {IdentityApi} from '../../apps/platform/modules/m00-identity/api';
const actor:any={id:'admin-a',kind:'USER',factory:'factory-a',permissions:['logs:read']};
test('fixed envelope contains stable core keys and UTC timestamp',()=>withLogContext(newLogContext('request-a','POST','/api/v1/admin/users'),()=>{setLogActor(actor);const r=makeLog('HTTP_REQUEST','INFO',{status:200,code:'OK',duration_ms:2});for(const k of ['schema_version','occurred_at','service','instance','module','event','message','request_id','trace_id','span_id','parent_span_id','actor_id','factory_id','method','route','status','code','duration_ms','context','error'])assert.ok(k in r,k);assert.equal(r.actor_id,'admin-a');assert.equal(r.module,'M00');assert.match(r.occurred_at,/Z$/);}));
test('valid traceparent links parent; zero/invalid/injected traces generate fresh trace',()=>{const valid='00-'+'a'.repeat(32)+'-'+'b'.repeat(16)+'-01';const c=newLogContext('r','GET','/',valid);assert.equal(c.trace_id,'a'.repeat(32));assert.equal(c.parent_span_id,'b'.repeat(16));for(const v of ['00-'+'0'.repeat(32)+'-'+'b'.repeat(16)+'-01',valid+'\r\nsecret','bad'])assert.equal(newLogContext('r','GET','/',v).parent_span_id,null);});
test('20 overlapping asynchronous requests retain their own actor/task/trace',async()=>{await Promise.all(Array.from({length:20},(_,i)=>withLogContext(newLogContext('r'+i,'POST','/api/v1/tasks/_'),async()=>{setLogActor({...actor,id:'u'+i,factory:'f'+i});setLogInput({task_id:'t'+i},{},'');await new Promise(r=>setTimeout(r,20-i));const v=makeLog('HTTP_REQUEST','INFO');assert.equal(v.request_id,'r'+i);assert.equal(v.actor_id,'u'+i);assert.equal(v.factory_id,'f'+i);assert.equal(v.context.task_id,'t'+i);})));});
test('input summary excludes password/token/SQL, ignores invalid IDs, bounds multi-record identities',()=>{const r=inputSummary({password:'SECRET',raw:{token:'SECRET'},task_id:'bad\nSECRET',records:Array.from({length:40},(_,i)=>({task_id:'t'+i,device_id:'d'+i,raw_payload:'SECRET'}))},{q:'SECRET',page:'2'},'/api/v1/admin/users/user1:reset');assert.equal(r.target_user_id,'user1');assert.equal((r.task_ids as any[]).length,8);assert.equal(r.task_ids_truncated,true);assert.equal(r.record_count,40);assert.ok(!JSON.stringify(r).includes('SECRET'));});
test('extra event context also has a whitelist',()=>{const r=makeLog('HTTP_REQUEST','INFO',{context:{password:'SECRET',headers:{authorization:'SECRET'},report_id:'report1'}});assert.deepEqual(r.context,{report_id:'report1'});});
test('exception preserves code and file/line, not message, SQL, path or multiline injection',()=>{const e:any=new Error('password=SECRET postgres://user:SECRET@host/db');e.code='23505';e.detail='SQL SECRET';e.stack='Error: SECRET\n    at save (C:/Users/SECRET/source.ts:12:3)\nINJECTED SECRET\n    at /app/main.js:55:6';e.cause={name:'Error',code:'ECONNRESET',message:'SECRET'};const r=safeError(e);assert.deepEqual(r?.frames,['source.ts:12:3','main.js:55:6']);assert.equal(r?.code,'23505');assert.ok(!JSON.stringify(r).includes('SECRET'));});
test('routing removes dynamic IDs while keeping command semantics',()=>{assert.equal(safeRoute('/api/v1/admin/users/user-secret:reset'),'/api/v1/admin/users/_:reset');assert.equal(safeRoute('/api/v1/tasks/task123:end'),'/api/v1/tasks/_:end');});
test('ordinary HTTP traffic is debug-only, including fast device and simulator writes',()=>{
 for(const route of ['/api/v1/measurements:ingest','/api/v1/devices/d1/odm-auto-bind','/api/v1/simulator/measurement-evaluations','/api/v1/device-status:heartbeat']){
  assert.equal(requestEvent(200,'POST',safeRoute(route),999),'HTTP_REQUEST');
  assert.equal(requestLevel(200,'POST',safeRoute(route),999),'DEBUG',route);
 }
 assert.equal(safeRoute('/api/v1/measurements:ingest'),'/api/v1/measurements:ingest');
 assert.equal(requestLevel(200,'GET','/api/v1/admin/logs',1),'DEBUG');
 assert.equal(requestLevel(302,'POST','/api/v1/tasks',1),'DEBUG');
});
test('login, admin changes, failures and slow requests retain their event and level',()=>{
 for(const [status,route,ms,event,level] of [
  [200,'/api/v1/auth/login',1,'LOGIN_SUCCEEDED','INFO'],
  [200,'/api/v1/admin/users',1,'ADMIN_COMMAND_SUCCEEDED','INFO'],
  [200,'/api/v1/measurements:ingest',1000,'HTTP_SLOW','WARN'],
  [403,'/api/v1/measurements:ingest',1,'HTTP_REJECTED','WARN'],
  [503,'/api/v1/measurements:ingest',1,'HTTP_FAILED','ERROR']
 ] as const){
  assert.equal(requestEvent(status,'POST',route,ms),event);
  assert.equal(requestLevel(status,'POST',route,ms),level);
 }
 assert.equal(requestLevel(200,'GET','/',1200),'WARN');
});
test('debug mode emits ordinary calls to stdout only and keeps independent events',async t=>{
 const old=process.env.LOG_LEVEL;
 const output=t.mock.method(console,'log',()=>{});
 const writes=t.mock.fn(async()=>{});
 registerLogSink(writes);
 try{
  await withLogContext(newLogContext('r','POST','/api/v1/measurements:ingest'),async()=>{
   setLogActor(actor);
   process.env.LOG_LEVEL='INFO';
   await logEvent('HTTP_REQUEST','DEBUG',{status:200,duration_ms:2});
   assert.equal(output.mock.callCount(),0);
   process.env.LOG_LEVEL='DEBUG';
   assert.ok(enabled('DEBUG'));
   await logEvent('HTTP_REQUEST','DEBUG',{status:200,duration_ms:2});
   assert.equal(output.mock.callCount(),1);
   assert.equal(writes.mock.callCount(),0);
   await logEvent('AUTO_REPORT_SUCCEEDED','INFO');
   assert.equal(output.mock.callCount(),2);
   assert.equal(writes.mock.callCount(),1);
  });
 }finally{
  if(old===undefined)delete process.env.LOG_LEVEL;else process.env.LOG_LEVEL=old;
  registerLogSink(recordLog);
 }
});
test('anonymous events never acquire a fabricated factory or DB row',async()=>{const original=logStoragePool.query;let queries=0;(logStoragePool as any).query=async()=>{queries++;};try{await recordLog(makeLog('LOGIN_FAILED','WARN'));assert.equal(queries,0);}finally{logStoragePool.query=original;}});
test('log DB failures cannot escape into business flow and fallback is throttled',async()=>{const original=logStoragePool.query,warn=console.error;let fallback=0;(logStoragePool as any).query=async()=>{throw Error('PASSWORD SECRET');};console.error=(s:string)=>{assert.ok(!s.includes('SECRET'));fallback++;};try{await withLogContext(newLogContext('r','GET','/'),async()=>{setLogActor(actor);await recordLog(makeLog('HTTP_FAILED','ERROR'));await recordLog(makeLog('HTTP_FAILED','ERROR'));});assert.equal(fallback,1);}finally{logStoragePool.query=original;console.error=warn;}});
test('log DB pending writes are bounded at 64 during a stall',async()=>{const original=logStoragePool.query;let queries=0;let release!:()=>void;const gate=new Promise<void>(r=>release=r);(logStoragePool as any).query=async()=>{queries++;await gate;return {rows:[]};};try{const writes=Array.from({length:80},(_,i)=>withLogContext(newLogContext('r'+i,'POST','/'),()=>{setLogActor(actor);return recordLog(makeLog('HTTP_REQUEST','INFO'));}));await new Promise(r=>setTimeout(r,5));assert.equal(queries,64);release();await Promise.all(writes);}finally{logStoragePool.query=original;}});
test('runtime log query rejects unauthorized users before accessing DB',async()=>{await assert.rejects(()=>queryLogs({...actor,permissions:[]},{}),/权限/);await assert.rejects(()=>queryLogs({...actor,kind:'DEVICE'},{}),/权限/);});
test('historical successful requests are excluded before counting, paging and computing availability',async t=>{
 const selects:{sql:string;args:unknown[]}[]=[];
 const connect=t.mock.method(pool,'connect',async()=>({
  async query(sql:string,args:unknown[]){
   if(sql.includes('FROM ops.runtime_log'))selects.push({sql,args});
   return {rows:[{n:0}]};
  },
  release(){}
 }));
 await queryLogs(actor,{page:'2',limit:'20',event:'HTTP_REQUEST'});
 assert.equal(connect.mock.callCount(),1);
 assert.equal(selects.length,3);
 for(const {sql,args} of selects){
  const where=sql.split('WHERE ')[1].split(' ORDER BY')[0].replace(/\s+/g,' ');
  assert.equal(args[0],actor.factory);
  assert.match(where,/factory_id=\$1 AND occurred_at>=now\(\)-interval '7 days'/);
  assert.ok(where.includes("NOT (event='HTTP_REQUEST' AND level IN ('DEBUG','INFO') AND status BETWEEN 200 AND 399 AND duration_ms<1000)"),where);
 }
 const page=selects.find(s=>s.sql.includes(' LIMIT '))!;
 assert.deepEqual(page.args.slice(-2),[20,20]);
 assert.ok(page.args.includes('HTTP_REQUEST'));
});
test('audit persistence redacts nested secret fields before writing',async()=>{let saved='';const db:any={query:async(_s:string,args:any[])=>{saved=args[9];}};await new IdentityApi().audit({actor,requestId:'r'},'TEST','USER','u',{before:{password:'SECRET',token:'SECRET'},reason:'test'},db);assert.ok(!saved.includes('SECRET'));assert.ok(saved.includes('[REDACTED]'));});
test.after(async()=>{await pool.end();await logStoragePool.end();});
