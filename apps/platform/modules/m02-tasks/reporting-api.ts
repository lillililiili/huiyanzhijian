import type {PoolClient} from 'pg';
import {ApiError,requireValue} from '../../infrastructure/errors';
import {currentMetricScope} from '../../infrastructure/metric-scope';
import {effectiveOrderSql as effOdmOrderSql} from './api';

function buildExcludedMeta(allTasks:any[]){
 const excludedTasks=allTasks.filter(t=>t.report_excluded);
 const primaryOf:Record<string,string>={};
 for(const t of excludedTasks)primaryOf[t.id]=t.acquisition_source_task_id||t.id;
 const excluded_primary_task_ids=[...new Set(excludedTasks.map(t=>t.acquisition_source_task_id||t.id))];
 return {
  all_task_scopes:allTasks.map(t=>({id:String(t.id),device_id:String(t.device_id),data_environment:String(t.data_environment),report_excluded:Boolean(t.report_excluded)})),
  excluded_task_ids:excludedTasks.map(t=>t.id as string),
  excluded_primary_task_ids,
  excluded_primary_by_task:primaryOf,
 };
}

/** Public, read-only report context; caller owns the consistent snapshot transaction. */
export async function reportContext(db:PoolClient,factory:string,orderId:string,environment:string,taskIds?:string[]){
 const scope=currentMetricScope();
 // FT01: periodic reports pass the tasks that have samples in the period, so old tasks never count toward the limit.
 if(taskIds)return periodContext(db,factory,orderId,environment,taskIds,scope);
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND ($2=\'\' OR id=$2) ORDER BY external_code',[factory,orderId])).rows;
 if(orderId)requireValue(orders.length,'NOT_FOUND','工单不存在或不可访问',404);
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND ($2=\'\' OR work_order_id=$2) ORDER BY spool_code LIMIT 5001',[factory,orderId])).rows;
 const allTasks=(await db.query(`SELECT t.id,t.task_code,o.line_id AS odm_line_id,${effOdmOrderSql('t','o','wo')} AS effective_task_order_no,t.work_order_id,t.original_work_order_id,t.spool_id,t.device_id,t.metric_code,t.data_environment,t.state,t.report_excluded,t.acquisition_source_task_id,t.rule_snapshot,t.context_snapshot,t.started_at,t.ended_at
  FROM m02.inspection_task t LEFT JOIN m02.odm_order_binding o ON o.factory_id=t.factory_id AND o.task_id=t.id
  LEFT JOIN m02.work_order wo ON wo.id=t.work_order_id AND wo.factory_id=t.factory_id
  WHERE t.factory_id=$1 AND ($2='' OR t.work_order_id=$2) AND ($3='' OR t.data_environment=$3) AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
  ORDER BY t.task_code LIMIT 5001`,[factory,orderId,environment,scope])).rows;
 requireValue(allTasks.length<=5000&&spools.length<=5000,'REPORT_SCOPE_TOO_LARGE','范围超过5000项，请按工单缩小范围',422);
 const tasks=allTasks.filter(t=>!t.report_excluded);
 return {orders,spools,tasks,...buildExcludedMeta(allTasks)};
}

/** TASKNO01: read-only report context for one customer task number (device lineId) across devices. */
export async function taskOrderReportContext(db:PoolClient,factory:string,lineId:string,environment:string){
 const scope=currentMetricScope();
 const allTasks=(await db.query(`SELECT DISTINCT ON (t.task_code,t.id) t.id,t.task_code,o.line_id AS odm_line_id,${effOdmOrderSql('t','o','w')} AS effective_task_order_no,t.work_order_id,t.original_work_order_id,t.spool_id,t.device_id,t.metric_code,t.data_environment,t.state,t.report_excluded,t.acquisition_source_task_id,t.rule_snapshot,t.context_snapshot,t.started_at,t.ended_at
  FROM m02.inspection_task t
  LEFT JOIN m02.odm_order_binding o ON o.task_id=t.id AND o.factory_id=t.factory_id
  LEFT JOIN m02.work_order w ON w.id=t.work_order_id AND w.factory_id=t.factory_id
  WHERE t.factory_id=$1
    AND (
      COALESCE(${effOdmOrderSql('t','o','w')},w.external_code) = $2
      OR (o.line_id=$2 AND t.report_excluded=true)
    )
    AND ($3='' OR t.data_environment=$3)
    AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
  ORDER BY t.task_code,t.id LIMIT 5001`,[factory,lineId,environment,scope])).rows;
 requireValue(allTasks.length,'NOT_FOUND','未找到该任务单号的检测任务',404);
 requireValue(allTasks.length<=5000,'REPORT_SCOPE_TOO_LARGE','范围超过5000项，请缩小范围',422);
 const tasks=allTasks.filter(t=>!t.report_excluded);
 const refTasks=tasks.length?tasks:allTasks;
 const spoolIds=[...new Set(refTasks.map(t=>t.spool_id))],orderIds=[...new Set(refTasks.map(t=>t.work_order_id))];
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY spool_code',[factory,spoolIds])).rows;
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY external_code',[factory,orderIds])).rows;
 const pending=tasks.filter(t=>t.context_snapshot?.specification_pending).map(t=>t.task_code);
 const specifications=[...new Map(refTasks.filter(t=>!t.context_snapshot?.specification_pending&&t.context_snapshot?.specification).map(t=>[t.context_snapshot.specification.id,{id:t.context_snapshot.specification.id,code:t.context_snapshot.specification.code,name:t.context_snapshot.specification.name}])).values()];
 return {orders,spools,tasks,...buildExcludedMeta(allTasks),task_order:{line_id:lineId,specifications,specification_pending_tasks:pending}};
}

/** Public M02 read for legacy M06 spool/task report generation, validating ownership and excluding voided tasks. */
export async function resolveReportScopeTasks(
 db:PoolClient,
 factory:string,
 input:{spool_id?:string;task_id?:string;task_ids?:string[];work_order_id?:string;report_kind?:string}
):Promise<{spoolId:string;workOrderId:string|undefined;taskIds:string[];dataEnvironment:string|null;isFullSpoolScope:boolean;expectedMetrics:Array<{metric_code:string;unit:string|null}>}>{
 let spoolId=input.spool_id;
 let workOrderId=input.work_order_id;
 const explicitIds=[...(input.task_ids||[]),...(input.task_id?[input.task_id]:[])];
 const uniqueExplicit=[...new Set(explicitIds.filter(Boolean))];
 const toExpectedMetrics=(active:any[])=>{
  const seen=new Map<string,{metric_code:string;unit:string|null}>();
  for(const r of active){
   if(r.metric_code&&!seen.has(r.metric_code)){
    seen.set(r.metric_code,{metric_code:r.metric_code,unit:r.rule_snapshot?.parameters?.unit||null});
   }
  }
  return [...seen.values()];
 };

 if(uniqueExplicit.length>0){
  const rows=(await db.query(
   `SELECT t.id,t.spool_id,t.work_order_id,t.metric_code,t.rule_snapshot,t.report_excluded,t.data_environment,COALESCE(s.canonical_spool_id,s.id) AS root_spool_id
    FROM m02.inspection_task t
    JOIN m02.cable_spool s ON s.id=t.spool_id
    WHERE t.factory_id=$1 AND t.id=ANY($2::text[])`,
   [factory,uniqueExplicit]
  )).rows;
  requireValue(rows.length===uniqueExplicit.length,'RESOURCE_NOT_FOUND','指定的检测任务不存在',404);
  let rootSpoolId:string;
  if(spoolId){
   const sp=(await db.query('SELECT id,COALESCE(canonical_spool_id,id) AS root_id FROM m02.cable_spool WHERE factory_id=$1 AND id=$2',[factory,spoolId])).rows[0];
   requireValue(sp,'RESOURCE_NOT_FOUND','线缆盘不存在',404);
   requireValue(rows.every(r=>r.spool_id===spoolId||r.root_spool_id===sp.root_id),'REQUEST_INVALID','指定任务与线缆盘不匹配',422);
   rootSpoolId=sp.root_id;
  }else{
   const roots=new Set(rows.map(r=>r.root_spool_id));
   requireValue(roots.size===1,'REQUEST_INVALID','单份盘报告不能跨多个不同线缆盘合并任务',422);
   spoolId=rows[0].spool_id;
   rootSpoolId=rows[0].root_spool_id;
  }
  const active=rows.filter(r=>!r.report_excluded);
  if(!active.length){
   throw new ApiError(422,'TASK_REPORT_EXCLUDED','所选检测任务已标记作废，不计入质量报告');
  }
  if(!workOrderId)workOrderId=active[0].work_order_id;
  requireValue(active.every(r=>r.work_order_id===workOrderId),'REQUEST_INVALID','同一份质量报告的有效任务不能跨多个不同工单',422);
  const allActiveSpoolTasks=(await db.query(
   `SELECT t.id,t.metric_code,t.rule_snapshot
    FROM m02.inspection_task t
    JOIN m02.cable_spool s ON s.id=t.spool_id
    WHERE t.factory_id=$1 AND COALESCE(s.canonical_spool_id,s.id)=$2 AND NOT t.report_excluded`,
   [factory,rootSpoolId]
  )).rows;
  const activeSet=new Set(active.map(r=>r.id));
  const isFullSpoolScope=allActiveSpoolTasks.length>0&&allActiveSpoolTasks.every(t=>activeSet.has(t.id));
  if(input.report_kind==='SPOOL_SUMMARY'&&!isFullSpoolScope){
   throw new ApiError(422,'REQUEST_INVALID','整盘汇总报告须覆盖该线缆盘全部有效检测任务，不能仅选部分任务出具整盘报告');
  }
  const metricSource=isFullSpoolScope&&allActiveSpoolTasks.length?allActiveSpoolTasks:active;
  return {spoolId:spoolId!,workOrderId,taskIds:active.map(r=>r.id),dataEnvironment:active[0]?.data_environment||null,isFullSpoolScope,expectedMetrics:toExpectedMetrics(metricSource)};
 }

 requireValue(typeof spoolId==='string'&&spoolId.length>0,'REQUEST_INVALID','线缆盘号 spool_id 或 task_id 不能为空');
 const sp=(await db.query('SELECT id,work_order_id,COALESCE(canonical_spool_id,id) AS root_id FROM m02.cable_spool WHERE factory_id=$1 AND id=$2',[factory,spoolId])).rows[0];
 requireValue(sp,'RESOURCE_NOT_FOUND',`线缆盘 ${spoolId} 不存在`,404);
 const allSpoolTasks=(await db.query(
  `SELECT t.id,t.work_order_id,t.metric_code,t.rule_snapshot,t.report_excluded,t.data_environment
   FROM m02.inspection_task t
   JOIN m02.cable_spool s ON s.id=t.spool_id
   WHERE t.factory_id=$1 AND COALESCE(s.canonical_spool_id,s.id)=$2`,
  [factory,sp.root_id]
 )).rows;
 requireValue(allSpoolTasks.length>0,'RESOURCE_NOT_FOUND',`未找到线缆盘 ${spoolId} 相关的检测任务，无法生成报告`,404);
 const active=allSpoolTasks.filter(r=>!r.report_excluded);
 if(!active.length){
  throw new ApiError(422,'TASK_REPORT_EXCLUDED','该线缆盘关联的检测轮次均已标记作废，无法生成报告');
 }
 if(!workOrderId)workOrderId=active[0].work_order_id;
 requireValue(active.every(r=>r.work_order_id===workOrderId),'REQUEST_INVALID','同一份质量报告的有效任务不能跨多个不同工单',422);
 return {spoolId:spoolId!,workOrderId,taskIds:active.map(r=>r.id),dataEnvironment:active[0]?.data_environment||null,isFullSpoolScope:true,expectedMetrics:toExpectedMetrics(active)};
}

/** Public M02 read for M05 alarm aggregation: resolves spool_id and work_order_id for task IDs without cross-module SQL in M05. */
export async function readTaskAttributionsForAlarms(
 db:Pick<PoolClient,'query'>,
 factory:string,
 taskIds:string[]
):Promise<Map<string,{spool_id:string|null;work_order_id:string|null}>>{
 const unique=[...new Set(taskIds.filter(Boolean))];
 const map=new Map<string,{spool_id:string|null;work_order_id:string|null}>();
 if(!unique.length)return map;
 const rows=(await db.query(
  'SELECT id,spool_id,work_order_id FROM m02.inspection_task WHERE factory_id=$1 AND id=ANY($2::text[])',
  [factory,unique]
 )).rows;
 for(const r of rows){
  map.set(String(r.id),{spool_id:r.spool_id??null,work_order_id:r.work_order_id??null});
 }
 return map;
}

async function periodContext(db:PoolClient,factory:string,orderId:string,environment:string,taskIds:string[],scope:string[]|null){
 const allTasks=(await db.query(`SELECT t.id,t.task_code,o.line_id AS odm_line_id,${effOdmOrderSql('t','o','wo')} AS effective_task_order_no,t.work_order_id,t.original_work_order_id,t.spool_id,t.device_id,t.metric_code,t.data_environment,t.state,t.report_excluded,t.acquisition_source_task_id,t.rule_snapshot,t.context_snapshot,t.started_at,t.ended_at
  FROM m02.inspection_task t LEFT JOIN m02.odm_order_binding o ON o.factory_id=t.factory_id AND o.task_id=t.id
  LEFT JOIN m02.work_order wo ON wo.id=t.work_order_id AND wo.factory_id=t.factory_id
  WHERE t.factory_id=$1 AND t.id=ANY($5::text[]) AND ($2='' OR t.work_order_id=$2) AND ($3='' OR t.data_environment=$3) AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
  ORDER BY t.task_code LIMIT 20001`,[factory,orderId,environment,scope,taskIds])).rows;
 requireValue(allTasks.length<=20000,'REPORT_SCOPE_TOO_LARGE','范围超过20000个任务，请缩短时间范围',422);
 const tasks=allTasks.filter(t=>!t.report_excluded);
 if(orderId)requireValue((await db.query('SELECT 1 FROM m02.work_order WHERE factory_id=$1 AND id=$2',[factory,orderId])).rowCount,'NOT_FOUND','工单不存在或不可访问',404);
 const spoolIds=[...new Set(tasks.map(t=>t.spool_id))],orderIds=[...new Set(tasks.map(t=>t.work_order_id))];
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY spool_code',[factory,spoolIds])).rows;
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY external_code',[factory,orderIds])).rows;
 return {orders,spools,tasks,...buildExcludedMeta(allTasks)};
}
