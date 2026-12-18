// TASKNO01: task number (device lineId) drives specification matching and task-order reports.
// Pure scope checks always run. Database checks need a migrated + bootstrapped PostgreSQL:
//   TASKNO01_DATABASE_URL=postgresql://... (migration/owner role; seeds via db/bootstrap.ts)
// Each run uses unique task numbers; nothing existing is modified except added test rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {reportScope} from '../../apps/platform/modules/m06-quality/report-scope';

const url=process.env.TASKNO01_DATABASE_URL;
if(url)process.env.DATABASE_URL=url;

test('TASKNO01 report scope accepts a task number and rejects empty/control input',()=>{
 const s:any=reportScope({kind:'TASK_ORDER',line_id:'  RW-2026-0001 '});
 assert.equal(s.kind,'TASK_ORDER');assert.equal(s.line_id,'RW-2026-0001');assert.equal(s.from,null);assert.match(s.label,/任务单 RW-2026-0001/);
 assert.throws(()=>reportScope({kind:'TASK_ORDER',line_id:''}));
 assert.throws(()=>reportScope({kind:'TASK_ORDER',line_id:'a\u0001b'}));
 assert.throws(()=>reportScope({kind:'TASK_ORDER',line_id:'x'.repeat(129)}));
 assert.equal(reportScope({kind:'WORK_ORDER',order_id:'o1'}).kind,'WORK_ORDER');
});

test('TASKNO01 auto-bind: WIRE_GAP uses device processWidth without spec pending; SHIELD_OVERLAP_RATE preserves dispatch spec matching; report by task number',{skip:!url&&'TASKNO01_DATABASE_URL not set'},async()=>{
 const {pool}=await import('../../apps/platform/infrastructure/db');
 const {IdentityApi}=await import('../../apps/platform/modules/m00-identity/api');
 const {CatalogApi}=await import('../../apps/platform/modules/m01-catalog/api');
 const {RuleApi}=await import('../../apps/platform/modules/m03-rules/api');
 const {TaskApi}=await import('../../apps/platform/modules/m02-tasks/api');
 const {OdmAutoBinding}=await import('../../apps/platform/modules/m02-tasks/odm-auto');
 const {taskOrderReportContext}=await import('../../apps/platform/modules/m02-tasks/reporting-api');
 const identity=new IdentityApi(),catalog=new CatalogApi(),rules=new RuleApi(),tasks=new TaskApi(identity,catalog,rules);
 const odm=new OdmAutoBinding(tasks,identity,catalog,rules);
 const gapDevice='HY-JX-01',overlapDevice='HY-DG-01',factory='factory-local';
 const ctx={actor:{id:'taskno01-device',kind:'DEVICE' as const,factory,permissions:['device:ingest'],devices:[gapDevice,overlapDevice],environment:'SIMULATED'},requestId:randomUUID()};
 const run=Date.now().toString(36).toUpperCase();
 try{
  // 1a. WIRE_GAP without dispatch row: zero specification_pending, freezes device-process-width directly, and backfills upper on first reported process_width_mm.
  const gapDirect='TN-GAP-DIRECT-'+run;
  const g1=await odm.bind(ctx,gapDevice,{connection_id:randomUUID(),line_id:gapDirect});
  assert.equal(g1.rule_snapshot.method_id,'device-process-width');
  assert.equal(g1.rule_snapshot.approval_state,'TEST_ONLY');
  assert.equal(g1.rule_snapshot.comparison,null);
  assert.equal(g1.recipe_version_id,null);
  const g1Backfilled=await odm.bind(ctx,gapDevice,{connection_id:randomUUID(),line_id:gapDirect,process_width_mm:'4.0'});
  assert.equal(g1Backfilled.reused,true);
  assert.deepEqual(g1Backfilled.rule_snapshot.comparison,{operator:'LE',lower:null,upper:'4'});
  const tg1=(await pool.query('SELECT context_snapshot,creation_source FROM m02.inspection_task WHERE id=$1',[g1.task_id])).rows[0];
  assert.equal(tg1.context_snapshot.specification_pending,null);
  assert.equal(tg1.creation_source,'AUTO');

  // 1b. Multi-metric SHIELD_OVERLAP_RATE without dispatch row: specification pending, UNAPPROVED rule.
  const unknown='TN-NODISP-'+run;
  const a=await odm.bind(ctx,overlapDevice,{connection_id:randomUUID(),line_id:unknown});
  assert.equal(a.rule_snapshot.approval_state,'UNAPPROVED');assert.equal(a.recipe_version_id,null);
  const ta=(await pool.query('SELECT context_snapshot,creation_source FROM m02.inspection_task WHERE id=$1',[a.task_id])).rows[0];
  assert.equal(ta.context_snapshot.specification_pending.reason_code,'DISPATCH_NOT_FOUND');assert.equal(ta.creation_source,'AUTO');
  assert.equal(a.external_code,unknown,'work order falls back to the task number');

  // 2. SHIELD_OVERLAP_RATE dispatch row with unmatched cable model: still pending, no spec side effect.
  const specCount=async()=>Number((await pool.query('SELECT count(*) n FROM m01.product_specification')).rows[0].n);
  const before=await specCount();
  const odd='TN-ODD-'+run;
  await pool.query("INSERT INTO ext_read.incoming_dispatch_order(line_id,work_order_code,cable_model) VALUES($1,$2,'YJLW03-127/220kV-1*2500')",[odd,'WO-'+odd]);
  const b=await odm.bind(ctx,overlapDevice,{connection_id:randomUUID(),line_id:odd});
  assert.equal(b.rule_snapshot.approval_state,'UNAPPROVED');assert.equal(await specCount(),before);
  const tb=(await pool.query('SELECT context_snapshot FROM m02.inspection_task WHERE id=$1',[b.task_id])).rows[0];
  assert.equal(tb.context_snapshot.specification_pending.reason_code,'DISPATCH_SPEC_UNMATCHED');

  // 3. SHIELD_OVERLAP_RATE dispatch row with explicit spec code: spec + applicable recipe frozen, not pending.
  const good='TN-OK-'+run;
  await pool.query("INSERT INTO ext_read.incoming_dispatch_order(line_id,work_order_code,spool_code,specification_code,planned_length_m) VALUES($1,$2,$3,'SP110-1000',1200)",[good,'WO-'+good,'SPOOL-'+good]);
  const c=await odm.bind(ctx,overlapDevice,{connection_id:randomUUID(),line_id:good});
  assert.notEqual(c.rule_snapshot.approval_state,'UNAPPROVED');assert.ok(c.recipe_version_id);
  const tc=(await pool.query('SELECT specification_id,context_snapshot FROM m02.inspection_task WHERE id=$1',[c.task_id])).rows[0];
  assert.equal(tc.specification_id,'SP110-1000');assert.equal(tc.context_snapshot.specification_pending,null);
  assert.equal(c.external_code,'WO-'+good);assert.equal(c.spool_code,'SPOOL-'+good);

  // 4. Report context by task number returns exact tasks and zero pending for WIRE_GAP.
  const db=await pool.connect();
  try{
   const rg=await taskOrderReportContext(db,factory,gapDirect,'');
   assert.deepEqual(rg.tasks.map((t:any)=>t.id),[g1.task_id]);
   assert.deepEqual(rg.task_order.specification_pending_tasks,[]);
   const r=await taskOrderReportContext(db,factory,good,'');
   assert.deepEqual(r.tasks.map((t:any)=>t.id),[c.task_id]);assert.equal(r.orders[0].external_code,'WO-'+good);
   assert.equal(r.task_order.specifications[0].id,'SP110-1000');assert.deepEqual(r.task_order.specification_pending_tasks,[]);
   const p=await taskOrderReportContext(db,factory,unknown,'');
   assert.equal(p.task_order.specification_pending_tasks.length,1);
   await assert.rejects(taskOrderReportContext(db,factory,'TN-MISSING-'+run,''),/未找到该任务单号/);
  }finally{db.release();}
 }finally{await pool.end();}
});
