// TASKNO02: confirming the specification of a "specification pending" task, re-evaluating the data
// received before, alarms for separated over-limit points, one cable for one task number on two
// devices, search by task number and the plain reason why a specification was not matched.
//
// Runs the real API (source mode, own database) and drives it like the collector and the pages do.
// Needs the same local files as the other backend suites: runtime/b1/local.env + runtime/b1/access.json.
//   cd apps/platform && npx tsx --test ../../tests/backend/taskno02-spec-confirmation.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawn,execFileSync,type ChildProcess} from 'node:child_process';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

const require=createRequire(resolve('package.json')),{Pool}=require('pg');
const root=resolve('../..');
const {mapRecord,testConfig,GAP,dateText}=require(resolve(root,'adapters/inspur/http/contract.cjs'));
const envFile=resolve(root,'runtime/b1/local.env'),accessFile=resolve(root,'runtime/b1/access.json');
const ready=existsSync(envFile)&&existsSync(accessFile);
const local:Record<string,string>=ready?Object.fromEntries(readFileSync(envFile,'utf8').trim().split(/\r?\n/).map(s=>{const i=s.indexOf('=');return [s.slice(0,i),s.slice(i+1)];})):{};
const access=ready?JSON.parse(readFileSync(accessFile,'utf8')):{users:{}};
const name='hy_taskno02_test_'+Date.now(),port='4223',url='http://127.0.0.1:'+port+'/api/v1';
const swap=(u:string)=>u.replace(/\/[^/?]+(\?|$)/,'/'+name+'$1');
const env:Record<string,string|undefined>=ready?{...process.env,...local,DATABASE_URL:swap(local.DATABASE_URL),MIGRATION_DATABASE_URL:swap(local.MIGRATION_DATABASE_URL),PORT:port}:{};
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));

async function req(path:string,b?:any,h:any={},key=randomUUID()){
 const r=await fetch(url+path,{method:b===undefined?'GET':'POST',headers:{...h,'Content-Type':'application/json','Idempotency-Key':key},body:b===undefined?undefined:JSON.stringify(b)});
 return {status:r.status,body:await r.json() as any,cookies:r.headers.getSetCookie()};
}
const ok=(r:any)=>{assert.equal(r.status,200,JSON.stringify(r.body));return r.body.data;};
async function login(user:string){
 const r=await req('/auth/login',{username:user,password:access.users[user]});assert.equal(r.status,200);
 return {Cookie:r.cookies.map((s:string)=>s.split(';')[0]).join('; '),'X-CSRF-Token':r.body.data.csrf_token};
}

test('TASKNO02 specification confirmation, re-evaluation, alarms and task-number search',{skip:!ready&&'runtime/b1/local.env or access.json not present',timeout:180000},async t=>{
 const bootstrap=new Pool({connectionString:local.MIGRATION_DATABASE_URL});
 await bootstrap.query('CREATE DATABASE '+name);await bootstrap.end();
 for(const script of ['migrate','bootstrap'])execFileSync(process.execPath,['--import','tsx','db/'+script+'.ts'],{env,stdio:'pipe'});
 const owner=new Pool({connectionString:env.MIGRATION_DATABASE_URL});
 let api:ChildProcess|undefined,logs='';
 try{
  api=spawn(process.execPath,['--import','tsx','composition/main.ts'],{env,stdio:['ignore','pipe','pipe']});
  api.stdout!.on('data',s=>logs+=s);api.stderr!.on('data',s=>logs+=s);
  let up=false;
  for(let n=0;n<300&&!up;n++){try{up=(await fetch(url+'/health/ready')).ok;}catch{}if(!up)await pause(100);}
  assert.ok(up,'API must become ready\n'+logs.slice(-2000));

  const admin=await login('admin');
  const deviceAuth={Authorization:'Bearer '+access.device_token};
  const JX='HY-JX-01',DG='HY-DG-01';
  const connections=new Map<string,string>();
  async function connection(device:string){
   if(!connections.has(device))connections.set(device,ok(await req('/device-sessions',{schema_version:'1.0',device_id:device,client_session_id:'taskno02-'+randomUUID(),data_environment:'SIMULATED',producer_version:'ODM04.auto.v1'},deviceAuth)).connection_id);
   return connections.get(device)!;
  }
  const bind=async(device:string,line:string)=>ok(await req(`/devices/${device}/odm-auto-bind`,{connection_id:await connection(device),line_id:line,first_sample_time:new Date(Date.now()-60000).toISOString(),last_sample_time:new Date().toISOString()},deviceAuth));
  const dispatch=(line:string,extra:Record<string,unknown>)=>{const row:Record<string,unknown>={line_id:line,work_order_code:'WO-'+line,...extra},keys=Object.keys(row);return owner.query(`INSERT INTO ext_read.incoming_dispatch_order(${keys.join(',')}) VALUES(${keys.map((_,i)=>'$'+(i+1)).join(',')})`,keys.map(k=>row[k]));};
  const sequences=new Map<string,number>();
  /**
   * Send gap values like the collector does. `binding` is the binding the collector got when it first
   * saw the task number: it keeps using that one, also after a person confirmed the specification.
   */
  async function feed(binding:any,line:string,points:[value:number,positionM:number][]){
   const config=testConfig(GAP),base=Date.now()-points.length*1000;
   const records=points.map(([value,seat],i)=>{
    const seq=(sequences.get(binding.task_id)||0)+1;sequences.set(binding.task_id,seq);
    const ms=base+i*1000,dt=dateText(ms,480);
    const row={id:`${line}-${seq}`,workTableTeam:'甲班',customerNames:'测试客户',lineId:line,dataDate:dt.slice(0,10),dataTime:dt.slice(11),seat,buildWidth:value,createTime:dt,buildPicPath:'',dataCreateTime:String(ms),coreSpeed:15,dataType:'GAP'};
    return mapRecord(row,{lineId:line,metric:GAP,device_id:JX,capture_session_id:binding.capture_session_id,capture_sequence:String(seq),task_id:binding.task_id,binding_id:binding.binding_id,binding_version:binding.binding_version,recipe_version_id:binding.recipe_version_id,method_id:binding.method_id??null,position_segment_id:null},config);
   });
   const receipt=ok(await req('/measurements:ingest',{schema_version:'1.0',batch_id:randomUUID(),sent_at:new Date().toISOString(),records},deviceAuth));
   assert.deepEqual(receipt.items.map((i:any)=>i.receipt_status),records.map(()=>'STORED'),JSON.stringify(receipt.items));
  }
  /** Current verdict of every record of a task, by position. */
  const verdicts=async(taskId:string)=>(await owner.query(
   `SELECT r.position_m::float8 AS pos,e.quality_result AS result,e.version::int AS version
    FROM m04.measurement_record r LEFT JOIN m04.measurement_evaluation_current ec ON ec.record_id=r.id
    JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=COALESCE(ec.version,1)
    WHERE r.task_id=$1 ORDER BY r.position_m`,[taskId])).rows.map((r:any)=>`${r.pos}:${r.result}:v${r.version}`);
  const task=async(id:string)=>ok(await req('/tasks/'+id,undefined,admin));
  const alarmsOf=async(taskId:string)=>ok(await req('/alarms?task_id='+taskId,undefined,admin)).items as any[];
  async function confirm(id:string,specification:string,reason='确认规格'){
   const current=await task(id),ctx=(await owner.query('SELECT s.spool_code,w.external_code FROM m02.inspection_task t JOIN m02.cable_spool s ON s.id=t.spool_id JOIN m02.work_order w ON w.id=t.work_order_id WHERE t.id=$1',[id])).rows[0];
   return req(`/tasks/${id}:production-info`,{work_order_code:ctx.external_code,spool_code:ctx.spool_code,specification_id:specification,reason},{...admin,'If-Match':String(current.version)});
  }
  // The device default of HY-JX-01 is the stand-in every pending task of this device carries.
  let standIn='';

  await t.test('a pending task says in plain facts why no specification was matched',async()=>{
   await owner.query("UPDATE m01.product_specification SET enabled=false WHERE id='SP220-1200'");
   await owner.query("INSERT INTO m01.product_specification(id,factory_id,code,name,voltage_kv,conductor_area_mm2,core_count,shield_structure,source_metadata) SELECT 'SP110-800X',factory_id,'SP110-800X',name||'（另一条）',voltage_kv,conductor_area_mm2,core_count,shield_structure,source_metadata FROM m01.product_specification WHERE id='SP110-800'");
   await owner.query("INSERT INTO m01.specification_applicability SELECT 'SP110-800X',process_id,metric_code FROM m01.specification_applicability WHERE specification_id='SP110-800'");
   await dispatch('T2-UNKNOWN',{specification_code:'NO-SUCH-SPEC'});
   await dispatch('T2-DISABLED',{specification_code:'SP220-1200'});
   await dispatch('T2-NOTAPP',{specification_code:'SP035-300'});
   await dispatch('T2-NOMODEL',{voltage_kv:500,conductor_area_mm2:2500,core_count:1});
   await dispatch('T2-AMBIG',{voltage_kv:110,conductor_area_mm2:800,core_count:1});
   const expected:[string,Record<string,unknown>][]=[
    ['T2-NODISP',{reason_code:'DISPATCH_NOT_FOUND',detail_code:'TASK_ORDER_NOT_FOUND'}],
    ['T2-UNKNOWN',{reason_code:'DISPATCH_SPEC_UNMATCHED',detail_code:'SPEC_CODE_UNKNOWN',specification_code:'NO-SUCH-SPEC'}],
    ['T2-DISABLED',{detail_code:'SPEC_DISABLED',specification_code:'SP220-1200'}],
    ['T2-NOTAPP',{detail_code:'SPEC_NOT_APPLICABLE',specification_code:'SP035-300'}],
    ['T2-NOMODEL',{detail_code:'MODEL_NO_MATCH',voltage_kv:500,conductor_area_mm2:2500,core_count:1}],
    ['T2-AMBIG',{detail_code:'MODEL_AMBIGUOUS',candidates:['SP110-800','SP110-800X']}],
   ];
   for(const [line,facts] of expected){
    const b=await bind(JX,line),row=await task(b.task_id);
    assert.equal(b.recipe_version_id,null,line);
    assert.equal(row.specification_pending,true,line);assert.equal(row.order_line_id,line);assert.equal(row.specification_confirmation,null);
    for(const [k,v] of Object.entries(facts))assert.deepEqual(row.context_snapshot.specification_pending[k],v,`${line} ${k}`);
    standIn=row.specification_id;
   }
   // The specification catalog itself is untouched by matching.
   assert.equal((await owner.query("SELECT enabled FROM m01.product_specification WHERE id='SP220-1200'")).rows[0].enabled,false);
  });

  await t.test('tasks, work orders and cables are found by task number; pending ones are marked and filterable',async()=>{
   const found=ok(await req('/production/tasks?q=T2-NODISP',undefined,admin));
   assert.equal(found.total,1);assert.equal(found.items[0].order_line_id,'T2-NODISP');assert.equal(found.items[0].specification_pending,true);
   const pending=ok(await req('/production/tasks?spec_pending=true&limit=100',undefined,admin));
   assert.equal(pending.total,6);assert.equal(pending.spec_pending,6);
   assert.equal(ok(await req('/production/tasks?spec_pending=false',undefined,admin)).total,0);
   const orders=ok(await req('/production/work-orders?q=T2-NODISP',undefined,admin));
   assert.equal(orders.total,1);assert.equal(orders.items[0].spec_pending_count,1);
   // The stand-in specification is named so that pages do not show it as the order's specification.
   assert.deepEqual(orders.items[0].placeholder_specification_ids,[standIn]);
   const cables=ok(await req('/production/spools?q=T2-NODISP',undefined,admin));
   assert.equal(cables.total,1);assert.equal(cables.items[0].spec_pending_count,1);
   // A wildcard character is searched literally.
   assert.equal(ok(await req('/production/tasks?q='+encodeURIComponent('T2-%'),undefined,admin)).total,0);
  });

  let confirmedTask='';
  await t.test('confirming the specification judges later data; earlier data is re-evaluated on request and raises alarms',async()=>{
   const line='T2-FLOW',binding=await bind(JX,line);confirmedTask=binding.task_id;
   await feed(binding,line,[[1.0,1],[3.0,2],[3.7,3],[2.0,4]]);
   assert.deepEqual(await verdicts(binding.task_id),['1:NOT_EVALUATED:v1','2:NOT_EVALUATED:v1','3:NOT_EVALUATED:v1','4:NOT_EVALUATED:v1']);
   assert.equal((await alarmsOf(binding.task_id)).length,0);
   // Re-evaluation is refused while the specification is still pending.
   const early=await req(`/tasks/${binding.task_id}:reevaluate`,{reason:'太早'},admin);
   assert.equal(early.status,409);assert.equal(early.body.code,'TASK_SPECIFICATION_PENDING');
   assert.equal(ok(await req(`/tasks/${binding.task_id}/reevaluation`,undefined,admin)).reevaluable_count,0);

   const saved=ok(await confirm(binding.task_id,'SP110-800'));
   assert.deepEqual(saved.specification_confirmed,{revision:1,specification_id:'SP110-800',rule_available:true});
   assert.equal(saved.reevaluable_count,4);
   const after=await task(binding.task_id);
   assert.equal(after.specification_pending,false);assert.equal(after.specification_id,'SP110-800');
   assert.equal(after.specification_confirmation.revision,1);assert.equal(String(after.rule_snapshot.comparison.upper),'3');
   // The context frozen at creation is not rewritten.
   assert.equal(after.context_snapshot.specification_pending.detail_code,'TASK_ORDER_NOT_FOUND');
   // The stand-in leaves the work order once nothing uses it.
   const order=ok(await req('/production/work-orders?q='+line,undefined,admin)).items[0];
   assert.deepEqual(order.specification_ids,['SP110-800']);assert.equal(order.spec_pending_count,0);assert.deepEqual(order.placeholder_specification_ids,[]);
   // Earlier records keep their result until a person asks for re-evaluation.
   assert.deepEqual((await verdicts(binding.task_id)).map(v=>v.split(':')[1]),['NOT_EVALUATED','NOT_EVALUATED','NOT_EVALUATED','NOT_EVALUATED']);

   // The collector keeps the binding it got before the confirmation (no method, no recipe).
   await feed(binding,line,[[2.5,5],[3.6,6]]);
   assert.deepEqual((await verdicts(binding.task_id)).slice(4),['5:PASS:v1','6:FAIL:v1']);
   let alarms=await alarmsOf(binding.task_id);
   assert.equal(alarms.length,1,'the over-limit point received after confirmation raises an alarm');
   assert.equal(Number(alarms[0].peak_value),3.6);assert.equal(alarms[0].sample_count,1);

   const again=ok(await req(`/tasks/${binding.task_id}:reevaluate`,{reason:'规格确认后重算'},admin));
   assert.deepEqual({reevaluated:again.reevaluated,passed:again.passed,failed:again.failed},{reevaluated:4,passed:3,failed:1});
   assert.deepEqual(await verdicts(binding.task_id),['1:PASS:v2','2:PASS:v2','3:FAIL:v2','4:PASS:v2','5:PASS:v1','6:FAIL:v1']);
   // The original verdicts stay; the change is logged per record.
   assert.equal(Number((await owner.query("SELECT count(*) n FROM m04.measurement_evaluation e JOIN m04.measurement_record r ON r.id=e.record_id WHERE r.task_id=$1 AND e.version=1 AND e.quality_result='NOT_EVALUATED'",[binding.task_id])).rows[0].n),4);
   assert.equal(Number((await owner.query("SELECT count(*) n FROM m04.measurement_reevaluation WHERE task_id=$1 AND from_result='NOT_EVALUATED'",[binding.task_id])).rows[0].n),4);
   const stats=(await owner.query('SELECT * FROM m04.task_statistics WHERE task_id=$1',[binding.task_id])).rows[0];
   assert.deepEqual([Number(stats.passed),Number(stats.failed),Number(stats.unevaluated)],[4,2,0]);
   // 3.7 at 3 m and 3.6 at 6 m have conforming points between them: two alarms, not one stretch.
   alarms=await alarmsOf(binding.task_id);
   assert.deepEqual(alarms.map(a=>[Number(a.start_position_m),Number(a.end_position_m),a.sample_count]).sort((a,b)=>a[0]-b[0]),[[3,3,1],[6,6,1]]);
   // Asking again changes nothing.
   const repeat=ok(await req(`/tasks/${binding.task_id}:reevaluate`,{reason:'再点一次'},admin));
   assert.equal(repeat.reevaluated,0);assert.equal((await alarmsOf(binding.task_id)).length,2);
   assert.equal(ok(await req(`/tasks/${binding.task_id}/reevaluation`,undefined,admin)).reevaluable_count,0);
   const audit=(await owner.query("SELECT action FROM m00.audit_event WHERE resource_type='TASK' AND resource_id=$1 AND action IN('TASK_SPECIFICATION_CONFIRMED','TASK_RECORDS_REEVALUATED') ORDER BY action",[binding.task_id])).rows.map((r:any)=>r.action);
   assert.deepEqual(audit,['TASK_RECORDS_REEVALUATED','TASK_RECORDS_REEVALUATED','TASK_SPECIFICATION_CONFIRMED']);
  });

  await t.test('keeping the stand-in specification also confirms it; the report names the specification the task uses now',async()=>{
   const b=await bind(JX,'T2-UNKNOWN'),saved=ok(await confirm(b.task_id,standIn,'核对后就是这个规格'));
   assert.equal(saved.specification_confirmed.revision,1);
   assert.equal((await task(b.task_id)).specification_pending,false);
   const preview=(line:string)=>req('/reporting/preview',{kind:'TASK_ORDER',anchor:'',order_id:'',line_id:line,environment:'',presentation:{supplier:'',recipient:'',title:'',trends:true,details:true}},admin);
   const flow=ok(await preview('T2-FLOW')).task_order;
   assert.deepEqual(flow.specifications.map((s:any)=>s.code),['SP110-800']);assert.ok(flow.specifications[0].name);assert.deepEqual(flow.specification_pending_tasks,[]);
   const pending=ok(await preview('T2-NODISP')).task_order;
   assert.deepEqual(pending.specifications,[]);assert.equal(pending.specification_pending_tasks.length,1);
   const missing=await preview('T2-NOT-THERE');
   assert.equal(missing.status,404);assert.equal(missing.body.code,'NOT_FOUND');
   const long=await preview('X'.repeat(129));
   assert.equal(long.status,400);assert.match(long.body.message,/最多 128 个字/);
  });

  await t.test('over-limit points with conforming points between them are separate alarms; a run stays one alarm',async()=>{
   const line='T2-ALARM';
   await dispatch(line,{specification_code:'SP110-800'});
   const binding=await bind(JX,line);
   assert.ok(binding.recipe_version_id,'matched by the dispatched specification');
   // 4 m and 14 m exceed (3 mm limit), everything between conforms; 20–22 m is one continuous stretch.
   const between=Array.from({length:9},(_,i)=>[2.0,5+i] as [number,number]);
   await feed(binding,line,[[3.5,4],...between,[3.01,14],[2.0,15],[2.0,19],[3.2,20],[3.3,21],[3.4,22],[1.0,23]]);
   let alarms=(await alarmsOf(binding.task_id)).map(a=>[Number(a.start_position_m),Number(a.end_position_m),a.sample_count]).sort((a,b)=>a[0]-b[0]);
   assert.deepEqual(alarms,[[4,4,1],[14,14,1],[20,22,3]]);
   const repeat=ok(await req('/alarms:aggregate',{task_id:binding.task_id},admin));
   assert.equal(repeat.created_alarms+repeat.updated_alarms,0);
   // A late point next to the first one joins that alarm instead of opening a third.
   await feed(binding,line,[[3.9,4.5]]);
   alarms=(await alarmsOf(binding.task_id)).map(a=>[Number(a.start_position_m),Number(a.end_position_m),a.sample_count]).sort((a,b)=>a[0]-b[0]);
   assert.deepEqual(alarms,[[4,4.5,2],[14,14,1],[20,22,3]]);
  });

  await t.test('a specification confirmed before its standard exists picks the standard up when saved again',async()=>{
   const line='T02-NORULE-'+Date.now(),b=await bind(JX,line);
   await feed(b,line,[[2.0,1],[3.6,2]]);
   const off=()=>owner.query("UPDATE m03.recipe_state SET enabled=false WHERE recipe_version_id IN (SELECT id FROM m03.recipe_version WHERE metric_code='WIRE_GAP')");
   const on=()=>owner.query("UPDATE m03.recipe_state SET enabled=true WHERE recipe_version_id IN (SELECT id FROM m03.recipe_version WHERE metric_code='WIRE_GAP')");
   const revisions=async()=>(await owner.query('SELECT revision::int AS revision,recipe_version_id FROM m02.task_rule_revision WHERE task_id=$1 ORDER BY revision',[b.task_id])).rows;
   await off();
   try{
    const first=ok(await confirm(b.task_id,'SP110-800'));
    assert.equal(first.specification_confirmed.rule_available,false,'no usable standard yet');
    assert.equal((await task(b.task_id)).specification_pending,false,'the person did choose a specification');
    assert.equal((await task(b.task_id)).specification_confirmation.rule_available,false);
    const refused=await req(`/tasks/${b.task_id}:reevaluate`,{reason:'规格确认后重算'},admin);
    assert.equal(refused.status,422,JSON.stringify(refused.body));assert.equal(refused.body.code,'RULE_REQUIRED');
    // saving the same specification again while there is still no standard records nothing new
    const again=ok(await confirm(b.task_id,'SP110-800'));
    assert.equal(again.specification_confirmed,undefined);
    assert.deepEqual(await revisions(),[{revision:1,recipe_version_id:null}]);
   }finally{await on();}
   // the standard is enabled now: saving the same specification once more freezes it
   const picked=ok(await confirm(b.task_id,'SP110-800'));
   assert.equal(picked.specification_confirmed.revision,2);assert.equal(picked.specification_confirmed.rule_available,true);
   assert.equal(picked.reevaluable_count,2);
   const rows=await revisions();assert.equal(rows.length,2);assert.ok(rows[1].recipe_version_id);
   const done=ok(await req(`/tasks/${b.task_id}:reevaluate`,{reason:'规格确认后重算'},admin));
   assert.deepEqual([done.reevaluated,done.passed,done.failed],[2,1,1]);
   // and once the standard is frozen, saving the same specification again changes nothing
   const same=ok(await confirm(b.task_id,'SP110-800'));
   assert.equal(same.specification_confirmed,undefined);assert.equal((await revisions()).length,2);
  });

  await t.test('the same task number on a second device shares the cable, whichever device comes first',async()=>{
   const spools=async(line:string)=>(await owner.query('SELECT DISTINCT s.id,s.spool_code,s.specification_id FROM m02.odm_order_binding o JOIN m02.inspection_task t ON t.id=o.task_id JOIN m02.cable_spool s ON s.id=t.spool_id WHERE o.line_id=$1',[line])).rows;
   // Matched device first (SP035-300 applies to the overlap device only), then the gap device.
   await dispatch('T2-MULTI-A',{specification_code:'SP035-300',spool_code:'PAN-T2-A'});
   const a1=await bind(DG,'T2-MULTI-A'),a2=await bind(JX,'T2-MULTI-A');
   assert.ok(a1.recipe_version_id);assert.equal(a2.recipe_version_id,null);
   assert.deepEqual((await spools('T2-MULTI-A')).map((s:any)=>[s.spool_code,s.specification_id]),[['PAN-T2-A','SP035-300']]);
   assert.equal(a1.spool_id,a2.spool_id);
   // Pending device first: the cable starts with the stand-in and takes the matched specification later.
   await dispatch('T2-MULTI-B',{specification_code:'SP035-300',spool_code:'PAN-T2-B'});
   const b1=await bind(JX,'T2-MULTI-B'),b2=await bind(DG,'T2-MULTI-B');
   assert.equal(b1.recipe_version_id,null);assert.ok(b2.recipe_version_id);
   assert.deepEqual((await spools('T2-MULTI-B')).map((s:any)=>[s.spool_code,s.specification_id]),[['PAN-T2-B','SP035-300']]);
   const order=ok(await req('/production/work-orders?q=T2-MULTI-B',undefined,admin)).items[0];
   assert.equal(order.physical_spools,1);assert.equal(order.spec_pending_count,1);
   assert.ok(order.specification_ids.includes('SP035-300'));
  });
 }finally{
  if(api&&!api.killed)api.kill();
  await owner.end();
  const cleanup=new Pool({connectionString:local.MIGRATION_DATABASE_URL});
  await cleanup.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(()=>{});
  await cleanup.end();
 }
});
