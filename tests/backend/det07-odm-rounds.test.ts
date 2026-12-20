import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Use an isolated, migrated, bootstrapped database. This test intentionally switches the device.
const url=process.env.DET07_DATABASE_URL;
test('ODM: A → B → A creates a new round, retries and delayed samples retain their own intervals',
 {skip:!url&&'DET07_DATABASE_URL not set'},async()=>{
  assert.match(new URL(url!).pathname,/^\/hy_det07_(lab|test)\w*$/);
  process.env.DATABASE_URL=url;
  const {pool}=await import('../../apps/platform/infrastructure/db');
  const {IdentityApi}=await import('../../apps/platform/modules/m00-identity/api');
  const {CatalogApi}=await import('../../apps/platform/modules/m01-catalog/api');
  const {RuleApi}=await import('../../apps/platform/modules/m03-rules/api');
  const {TaskApi}=await import('../../apps/platform/modules/m02-tasks/api');
  const {OdmAutoBinding}=await import('../../apps/platform/modules/m02-tasks/odm-auto');
  const {taskOrderReportContext}=await import('../../apps/platform/modules/m02-tasks/reporting-api');
  const identity=new IdentityApi(),catalog=new CatalogApi(),rules=new RuleApi();
  const tasks=new TaskApi(identity,catalog,rules),odm=new OdmAutoBinding(tasks,identity,catalog,rules);
  const device='HY-JX-01',factory='factory-local',connection_id=randomUUID();
  const actor={id:'det07-test',kind:'DEVICE' as const,factory,permissions:['device:ingest'],devices:[device],environment:'SIMULATED'};
  const start=Date.now()-12000,at=(offset:number)=>new Date(start+offset).toISOString();
  const bind=(line_id:string,first:number,last=first,session?:string)=>odm.bind({actor,requestId:randomUUID()},device,{
   line_id,connection_id,first_sample_time:at(first),last_sample_time:at(last),...(session?{capture_session_id:session}:{})
  });
  const a='SIM-DET07-A-'+start,b='SIM-DET07-B-'+start;
  const state=async(id:string)=>(await pool.query('SELECT state,started_at,ended_at,rule_snapshot,version FROM m02.inspection_task WHERE id=$1',[id])).rows[0];
  try{
   const first=await bind(a,0,1000);
   assert.equal((await bind(a,1000)).task_id,first.task_id);
   const second=await bind(b,3000,4000);
   assert.equal(second.ended_task_id,first.task_id);
   const closed=await state(first.task_id);
   const again=await bind(a,6000,7000,first.capture_session_id);
   assert.notEqual(again.task_id,first.task_id,'ended A must never be reused for new production');
   assert.equal(again.ended_task_id,second.task_id);
   assert.notEqual(again.binding_id,first.binding_id);
   assert.notEqual(again.capture_session_id,first.capture_session_id);
   assert.equal(again.next_capture_sequence,'1');
   assert.equal((await state(second.task_id)).state,'ENDED');
   assert.equal((await state(again.task_id)).state,'RUNNING');
   assert.equal((await bind(a,6000,7000)).task_id,again.task_id);
   const retries=await Promise.all(Array.from({length:10},()=>bind(a,7000)));
   assert.ok(retries.every(r=>r.task_id===again.task_id&&r.reused));
   const old=await bind(a,500,900);
   assert.equal(old.task_id,first.task_id);
   assert.equal(old.binding_id,first.binding_id);
   assert.equal(old.capture_session_id,first.capture_session_id);
   assert.equal((old as any).historical,true);
   assert.equal((await bind(b,3500)).task_id,second.task_id);
   await assert.rejects(bind('SIM-UNKNOWN-'+start,3500),{code:'ODM_TIME_CONFLICT'});
   await assert.rejects(bind('SIM-UNKNOWN-'+start,3500,8000),{code:'ODM_SPLIT_REQUIRED'});
   await assert.rejects(bind(a,500,8000),{code:'ODM_SPLIT_REQUIRED'});
   assert.deepEqual(await state(first.task_id),closed);
   assert.equal((await state(again.task_id)).state,'RUNNING');
   const db=await pool.connect();
   try{
    const report=await taskOrderReportContext(db,factory,a,'SIMULATED');
    assert.deepEqual(report.tasks.map(t=>t.id),[first.task_id,again.task_id]);
    assert.equal(report.tasks[1].context_snapshot.scan_execution.round,2);
    assert.equal(report.tasks[1].context_snapshot.scan_execution.previous_task_id,first.task_id);
    assert.equal(report.tasks[1].spool_id,report.tasks[0].spool_id);
   }finally{db.release();}
   const makeRecord=(x:typeof first,time:number)=>({binding_id:x.binding_id,task_id:x.task_id,device_id:device,
    capture_session_id:x.capture_session_id,capture_sequence:'1',binding_version:x.binding_version,
    sample_time:at(time),raw:{data:{vendor_record_json:JSON.stringify({lineId:a})}},
    recipe_version_id:x.recipe_version_id,values:[{metric_code:'WIRE_GAP'}]});
   assert.ok(await tasks.verifyRecord(factory,makeRecord(first,500)));
   assert.equal(await tasks.verifyRecord(factory,makeRecord(first,6000)),null);
   assert.ok(await tasks.verifyRecord(factory,makeRecord(again,6000)));
   assert.equal(await tasks.verifyRecord(factory,makeRecord(again,500)),null);
   const arrivals=await Promise.all(Array.from({length:10},()=>bind(b,9000)));
   assert.equal(new Set(arrivals.map(r=>r.task_id)).size,1);
   assert.equal(arrivals.filter(r=>r.ended_task_id===again.task_id).length,1);
   const running=await pool.query("SELECT id FROM m02.inspection_task WHERE factory_id=$1 AND device_id=$2 AND state='RUNNING'",[factory,device]);
   assert.deepEqual(running.rows,[{id:arrivals[0].task_id}]);
   const fine=(fraction:string)=>at(10000).replace('Z',fraction+'Z');
   const precise=(from:string,to:string)=>odm.bind({actor,requestId:randomUUID()},device,{
    line_id:a,connection_id,first_sample_time:from,last_sample_time:to
   });
   await assert.rejects(precise(fine('499'),fine('498')),{code:'INVALID_INPUT'});
   await assert.rejects(precise(at(65000),at(65000)),{code:'ODM_TIME_CONFLICT'});
   const third=await precise(fine('499'),fine('499'));
   const window=await pool.query(`SELECT t.started_at=$1::timestamptz AND t.started_at>b.ended_at AS precise
    FROM m02.inspection_task t CROSS JOIN m02.inspection_task b WHERE t.id=$2 AND b.id=$3`,[fine('499'),third.task_id,running.rows[0].id]);
   assert.ok(window.rows[0].precise);
   await odm.finishIdle({actor,requestId:randomUUID()},device,{connection_id,expected_task_id:third.task_id});
   await assert.rejects(bind(b,11000),{code:'ODM_TIME_CONFLICT'});
   assert.equal((await bind(b,9000)).task_id,running.rows[0].id);
  }finally{await pool.end();}
 });
