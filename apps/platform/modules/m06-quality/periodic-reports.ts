import {randomUUID} from 'node:crypto';
import {pool,transaction} from '../../infrastructure/db';
import {sha} from '../../infrastructure/canonical';
import {ApiError,requireValue} from '../../infrastructure/errors';
import {allow,IdentityApi,type Actor} from '../m00-identity/api';
import {reportContext,taskOrderReportContext} from '../m02-tasks/reporting-api';
import {reportMeasurements,reportFailedRecords,tasksWithSamplesInScope,countPostCaptureMeasurements,reportTaskIds} from '../m04-measurements/reporting-api';
import {alarmDispositionByRecord} from '../m05-alarms/reporting-api';
import {reportScope,reportPresentation} from './report-scope';
import {currentMetricScope} from '../../infrastructure/metric-scope';
import type {PoolClient} from 'pg';
/** Report payloads contain display timestamps as well as source snapshots; preserve every value. */
export function reportDigest(value:any):string{const canonical=(v:any):string=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';return sha(canonical(value));}
export class PeriodicReports {
 private assertSimActorDeviceScope(actor:Actor,tasks:any[]){
  if(actor.environment==='SIMULATED'&&Array.isArray(actor.devices)&&actor.devices.length>0){
   requireValue(
    tasks.every((t:any)=>t.data_environment==='SIMULATED'&&actor.devices.includes(t.device_id)),
    'SOURCE_NOT_ALLOWED',
    '报告包含超出当前模拟设备范围的任务',
    403
   );
  }
 }
 private async collect(db:PoolClient,actor:Actor,input:any){
  const scope=reportScope(input),presentation=reportPresentation(input.presentation);
  const whole=scope.kind==='WORK_ORDER'||scope.kind==='TASK_ORDER';
  // FT01: a periodic report reads its task list from the per-minute summary instead of scanning every task.
  const periodTasks=!whole&&scope.from&&scope.to?await reportTaskIds(db,actor.factory,{from:scope.from,to:scope.to}):undefined;
  const context:any=scope.kind==='TASK_ORDER'?await taskOrderReportContext(db,actor.factory,(scope as any).line_id,scope.environment):await reportContext(db,actor.factory,scope.order_id,scope.environment,periodTasks);
  if(whole){
   this.assertSimActorDeviceScope(actor,Array.isArray(context.all_task_scopes)?context.all_task_scopes:context.tasks);
  }
  if(scope.kind==='WORK_ORDER')scope.label=`${context.orders[0].external_code} · 全周期`;
  const simRestricted=!whole&&actor.environment==='SIMULATED'&&Array.isArray(actor.devices)&&actor.devices.length>0;
  const scopedContextTasks=simRestricted
   ?context.tasks.filter((t:any)=>t.data_environment==='SIMULATED'&&actor.devices.includes(t.device_id))
   :context.tasks;
  const contextTaskIds=scopedContextTasks.map((t:any)=>t.id);
  const conclusions=await alarmDispositionByRecord(db,actor.factory,contextTaskIds);
  const allFailed=await reportFailedRecords(db,actor.factory,contextTaskIds,scope);
  const falseAlarmRows=allFailed.filter(r=>conclusions.get(r.id)==='FALSE_ALARM');
  const falseAlarmIds=falseAlarmRows.map(r=>r.id);
  const false_alarm_by_task:Record<string,number>={};
  for(const r of falseAlarmRows)false_alarm_by_task[r.task_id]=(false_alarm_by_task[r.task_id]||0)+1;
  const values=await reportMeasurements(db,actor.factory,contextTaskIds,scope,falseAlarmIds);
  const found=new Set(values.taskStats.map(t=>t.task_id));
  const tasks=whole?scopedContextTasks:scopedContextTasks.filter((t:any)=>found.has(t.id));
  this.assertSimActorDeviceScope(actor,tasks);
  const spools=whole?context.spools:context.spools.filter((s:any)=>tasks.some((t:any)=>t.spool_id===s.id));
  const orders=context.orders.filter((o:any)=>spools.some((s:any)=>s.work_order_id===o.id));
  const totals={total:0,valid:0,passed:0,failed:0,invalid:0,unevaluated:0,quarantined:0};
  for(const m of values.metrics)for(const k of Object.keys(totals) as (keyof typeof totals)[])totals[k]+=Number(m[k]);
  // ALM04: 已确认误报自动剔除不扣减符合率；其余真实超限按报警处理结论分类，未结案算“待处理”。
  const remainingFailed=allFailed.filter(r=>conclusions.get(r.id)!=='FALSE_ALARM');
  const alarm_review:{failed:number;pending:number;by:Record<string,number>;false_alarm_excluded:number;false_alarm_by_task:Record<string,number>}={
   failed:remainingFailed.length,
   pending:0,
   by:{},
   false_alarm_excluded:falseAlarmIds.length,
   false_alarm_by_task,
  };
  for(const r of remainingFailed){const c=conclusions.get(r.id);if(c)alarm_review.by[c]=(alarm_review.by[c]||0)+1;else alarm_review.pending++;}
  let excluded_task_count=0;
  if(whole){
   excluded_task_count=(context.excluded_primary_task_ids||[]).length;
  }else if(Array.isArray(context.excluded_task_ids)&&context.excluded_task_ids.length>0){
   const allowedExclIds=simRestricted
    ?(context.all_task_scopes||[]).filter((t:any)=>t.report_excluded&&t.data_environment==='SIMULATED'&&actor.devices.includes(t.device_id)).map((t:any)=>t.id)
    :context.excluded_task_ids;
   const activeExcluded=await tasksWithSamplesInScope(db,actor.factory,allowedExclIds,scope);
   const primaryMap=context.excluded_primary_by_task||{};
   excluded_task_count=new Set(activeExcluded.map(id=>primaryMap[id]||id)).size;
  }
  const captured=(await db.query('SELECT transaction_timestamp() captured')).rows[0].captured;
  const profile=await new IdentityApi().profile(actor,db).catch(()=>null);
  const generatedBy=profile?`${profile.name}（${profile.username}）`:actor.id;
  return {schema:'REP04.2',scope,presentation,captured_at:captured,generated_by:generatedBy,factory_id:actor.factory,orders,spools,tasks,totals,alarm_review,excluded_task_count,...(context.task_order?{task_order:context.task_order}:{}),...values};
 }
 async preview(actor:Actor,input:any){allow(actor,'reports:read','USER');return transaction(async db=>{await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');return this.collect(db,actor,input);});}
 async generate(actor:Actor,input:any,key:string){
  allow(actor,'reports:write','USER');requireValue(typeof key==='string'&&key.length>=8&&key.length<=128,'REQUEST_INVALID','缺少有效生成请求键');
  reportScope(input);const metricScope=currentMetricScope();const hash=reportDigest(metricScope?{...input,enabled_metrics:metricScope}:input);
  // Serialize repeated generation before beginning the data snapshot to avoid stale duplicate reads.
  const client=await pool.connect();const lockKey=`rep03:${actor.factory}:${actor.id}:${key}`;
  try{await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))',[lockKey]);await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
   const prior=(await client.query('SELECT id,request_hash FROM m06.periodic_report WHERE factory_id=$1 AND generated_by=$2 AND command_key=$3',[actor.factory,actor.id,key])).rows[0];
   if(prior){requireValue(prior.request_hash===hash,'IDEMPOTENCY_CONFLICT','该请求键对应不同内容',409);await client.query('COMMIT');return {id:prior.id};}
   const snapshot=await this.collect(client,actor,input);
   if(snapshot.totals.total<=0){
    const emptyMsg=snapshot.alarm_review?.false_alarm_excluded>0
     ?'所选范围的超限记录均已确认为误报剔除，无其余可计入记录，无法生成报告'
     :(snapshot.excluded_task_count>0&&snapshot.tasks.length===0
      ?'所选范围的检测轮次均已标记作废，无法生成报告'
      :'所选范围没有有效检测记录，无法生成报告');
    throw new ApiError(422,'REPORT_EMPTY',emptyMsg);
   }
   const id=randomUUID(),code=`HY-${snapshot.scope.kind==='WORK_ORDER'?'WO':snapshot.scope.kind==='TASK_ORDER'?'TO':snapshot.scope.kind[0]}-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${id.slice(0,8).toUpperCase()}`;
   const content=JSON.parse(JSON.stringify({...snapshot,id,report_code:code}));
   await client.query('INSERT INTO m06.periodic_report(id,factory_id,report_code,kind,scope,snapshot,snapshot_hash,generated_by,command_key,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,actor.factory,code,snapshot.scope.kind,JSON.stringify(snapshot.scope),JSON.stringify(content),reportDigest(content),actor.id,key,hash]);
   await new IdentityApi().audit({actor,requestId:id},'QUALITY_REPORT_GENERATE','PERIODIC_REPORT',id,{report_code:code,kind:snapshot.scope.kind,record_count:snapshot.totals.total},client);
   await client.query('COMMIT');return {id};
  }catch(e){await client.query('ROLLBACK');throw e;}finally{try{await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[lockKey]);}finally{client.release();}}
 }
 async list(actor:Actor,q:any){allow(actor,'reports:read','USER');const page=Math.max(1,Number(q.page||1));requireValue(Number.isInteger(page)&&page<=100000);const kind=String(q.kind||''),metricScope=currentMetricScope();
  const metricClause="AND ($3::text[] IS NULL OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(snapshot->'metrics','[]'::jsonb)) m WHERE NOT ((m->>'metric_code')=ANY($3::text[]))))";
  return transaction(async db=>{await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');const total=(await db.query(`SELECT count(*)::int total FROM m06.periodic_report WHERE factory_id=$1 AND ($2='' OR kind=$2) ${metricClause}`,[actor.factory,kind,metricScope])).rows[0].total;
   const items=(await db.query(`SELECT id,report_code,kind,scope,snapshot_hash,created_at,snapshot->'totals' totals,snapshot->'presentation' presentation FROM m06.periodic_report WHERE factory_id=$1 AND ($2='' OR kind=$2) ${metricClause} ORDER BY created_at DESC,id LIMIT 20 OFFSET $4`,[actor.factory,kind,metricScope,(page-1)*20])).rows;return {items,total,page};});
 }
 async detail(actor:Actor,id:string){
  allow(actor,'reports:read','USER');
  requireValue(/^[0-9a-f-]{36}$/i.test(id),'NOT_FOUND','报告不存在',404);
  const metricScope=currentMetricScope();
  const r=(await pool.query('SELECT snapshot,snapshot_hash FROM m06.periodic_report WHERE factory_id=$1 AND id=$2',[actor.factory,id])).rows[0];
  requireValue(r&&(!metricScope||!(r.snapshot?.metrics||[]).some((m:any)=>!metricScope.includes(m.metric_code))),'NOT_FOUND','报告不存在或不可访问',404);
  this.assertSimActorDeviceScope(actor,Array.isArray(r.snapshot?.tasks)?r.snapshot.tasks:[]);
  const gen=r.snapshot?.generated_by;
  const actorMap=gen?await new IdentityApi().resolveActors([gen]).catch(()=>({} as Record<string,string>)):{};
  const snapTaskIds=Array.isArray(r.snapshot?.tasks)?r.snapshot.tasks.map((t:any)=>t?.id).filter((x:any)=>typeof x==='string'&&x):[];
  let post_report_updates:{check_failed:boolean;has_updates:boolean;added_records:number;added_fail_records:number;needs_recheck:boolean;added_task_count?:number;removed_task_count?:number;false_alarm_changed?:boolean;error_code?:string};
  try{
   const sc=r.snapshot?.scope;
   const whole=sc?.kind==='WORK_ORDER'||sc?.kind==='TASK_ORDER';
   post_report_updates=await transaction(async db=>{
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    let ctxNow:any=null;
    if(sc?.kind==='TASK_ORDER'&&typeof sc.line_id==='string'&&sc.line_id){
     try{ctxNow=await taskOrderReportContext(db,actor.factory,sc.line_id,sc.environment||'');}
     catch(err:any){if(err?.status!==404)throw err;}
    }else if(sc&&typeof sc.order_id==='string'){
     const detailPeriodTasks=!whole&&sc.from&&sc.to?await reportTaskIds(db,actor.factory,{from:sc.from,to:sc.to}):undefined;
     try{ctxNow=await reportContext(db,actor.factory,sc.order_id,sc.environment||'',detailPeriodTasks);}
     catch(err:any){if(err?.status!==404)throw err;}
    }
    const rawCtxTasks=Array.isArray(ctxNow?.tasks)?ctxNow.tasks:[];
    const scopedCtxTasks=(actor.environment==='SIMULATED'&&Array.isArray(actor.devices)&&actor.devices.length>0)
     ?rawCtxTasks.filter((t:any)=>t.data_environment==='SIMULATED'&&actor.devices.includes(t.device_id))
     :rawCtxTasks;
    const candidateTaskIds=scopedCtxTasks.map((t:any)=>String(t.id));
    const snapFalseExcl=Number(r.snapshot?.alarm_review?.false_alarm_excluded||0);
    let falseAlarmIds:string[]=[];
    let falseAlarmTaskIds:string[]=[];
    let currentFalseExcl=snapFalseExcl;
    if(candidateTaskIds.length>0){
     const conclusions=await alarmDispositionByRecord(db,actor.factory,candidateTaskIds);
     const curFailed=await reportFailedRecords(db,actor.factory,candidateTaskIds,{from:sc?.from??null,to:sc?.to??null});
     const falseRows=curFailed.filter(fr=>conclusions.get(fr.id)==='FALSE_ALARM');
     falseAlarmIds=falseRows.map(fr=>fr.id);
     falseAlarmTaskIds=[...new Set(falseRows.map(fr=>fr.task_id))];
     currentFalseExcl=falseAlarmIds.length;
    }else if(snapTaskIds.length>0||snapFalseExcl>0){
     currentFalseExcl=0;
    }
    const currentScopeTaskIds=whole
     ?candidateTaskIds
     :await tasksWithSamplesInScope(db,actor.factory,candidateTaskIds,{from:sc?.from??null,to:sc?.to??null},falseAlarmIds);
    const snapSet=new Set<string>(snapTaskIds);
    const curSet=new Set<string>(currentScopeTaskIds);
    const addedTaskCount=currentScopeTaskIds.filter((tid:string)=>!snapSet.has(tid)).length;
    const removedTaskCount=snapTaskIds.filter((tid:string)=>!curSet.has(tid)).length;
    const falseAlarmChanged=currentFalseExcl!==snapFalseExcl;
    const snapRawTotal=Number(r.snapshot?.totals?.total||0)+snapFalseExcl;
    const snapRawFailed=Number(r.snapshot?.totals?.failed||0)+snapFalseExcl;
    const rawCountTaskIds=whole
     ?(currentScopeTaskIds.length?currentScopeTaskIds:snapTaskIds)
     :([...new Set([...currentScopeTaskIds,...falseAlarmTaskIds])]);
    const check=await countPostCaptureMeasurements(
     db,
     actor.factory,
     rawCountTaskIds.length?rawCountTaskIds:snapTaskIds,
     r.snapshot?.captured_at,
     sc,
     r.snapshot?.trace?.high_watermark??null,
     removedTaskCount===0?{total:snapRawTotal,failed:snapRawFailed}:undefined
    );
    return {
     ...check,
     added_task_count:addedTaskCount,
     removed_task_count:removedTaskCount,
     false_alarm_changed:falseAlarmChanged,
     has_updates:check.has_updates||addedTaskCount>0||removedTaskCount>0||falseAlarmChanged,
     needs_recheck:check.needs_recheck||removedTaskCount>0||falseAlarmChanged,
    };
   });
  }catch{
   post_report_updates={
    check_failed:true,
    has_updates:false,
    added_records:0,
    added_fail_records:0,
    needs_recheck:true,
    error_code:'POST_CAPTURE_CHECK_FAILED',
   };
  }
  return {...r.snapshot,generated_by_name:gen?(actorMap[gen]||gen):gen,snapshot_hash:r.snapshot_hash,post_report_updates};
 }
}
