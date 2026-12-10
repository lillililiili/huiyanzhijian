import type {PoolClient} from 'pg';
import {requireValue} from '../../infrastructure/errors';
import {currentMetricScope} from '../../infrastructure/metric-scope';
import {pendingSpecSql} from './spec-rule';
/** Public, read-only report context; caller owns the consistent snapshot transaction. */
export async function reportContext(db:PoolClient,factory:string,orderId:string,environment:string){
 const scope=currentMetricScope();
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND ($2=\'\' OR id=$2) ORDER BY external_code',[factory,orderId])).rows;
 if(orderId)requireValue(orders.length,'NOT_FOUND','工单不存在或不可访问',404);
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND ($2=\'\' OR work_order_id=$2) ORDER BY spool_code LIMIT 5001',[factory,orderId])).rows;
 const tasks=(await db.query(`SELECT id,task_code,work_order_id,spool_id,device_id,metric_code,data_environment,state,rule_snapshot,context_snapshot,started_at,ended_at FROM m02.inspection_task WHERE factory_id=$1 AND ($2='' OR work_order_id=$2) AND ($3='' OR data_environment=$3) AND ($4::text[] IS NULL OR metric_code=ANY($4::text[])) ORDER BY task_code LIMIT 5001`,[factory,orderId,environment,scope])).rows;
 requireValue(tasks.length<=5000&&spools.length<=5000,'REPORT_SCOPE_TOO_LARGE','范围超过5000项，请按工单缩小范围',422);
 return {orders,spools,tasks};
}
/** TASKNO01: read-only report context for one customer task number (device lineId) across devices. */
export async function taskOrderReportContext(db:PoolClient,factory:string,lineId:string,environment:string){
 const scope=currentMetricScope();
 const tasks=(await db.query(`SELECT t.id,t.task_code,t.work_order_id,t.spool_id,t.device_id,t.metric_code,t.data_environment,t.state,t.rule_snapshot,t.context_snapshot,t.started_at,t.ended_at,t.specification_id,${pendingSpecSql('t')} AS specification_pending
  FROM m02.odm_order_binding o JOIN m02.inspection_task t ON t.id=o.task_id AND t.factory_id=o.factory_id
  WHERE o.factory_id=$1 AND o.line_id=$2 AND ($3='' OR t.data_environment=$3) AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
  ORDER BY t.task_code LIMIT 5001`,[factory,lineId,environment,scope])).rows;
 requireValue(tasks.length,'NOT_FOUND','未找到该任务单号的检测任务',404);
 requireValue(tasks.length<=5000,'REPORT_SCOPE_TOO_LARGE','范围超过5000项，请缩小范围',422);
 const spoolIds=[...new Set(tasks.map(t=>t.spool_id))],orderIds=[...new Set(tasks.map(t=>t.work_order_id))];
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY spool_code',[factory,spoolIds])).rows;
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY external_code',[factory,orderIds])).rows;
 // TASKNO02: the frozen context keeps the specification the task was created with; a person may have
 // confirmed another one since. Report the specification each task carries now. Code and name of a
 // specification other than the frozen one are filled in by the caller through the catalog (M01).
 const pending=tasks.filter(t=>t.specification_pending).map(t=>t.task_code);
 const specifications=[...new Map(tasks.filter(t=>!t.specification_pending).map(t=>{const frozen=t.context_snapshot?.specification;return [t.specification_id,frozen?.id===t.specification_id?{id:frozen.id,code:frozen.code,name:frozen.name}:{id:t.specification_id,code:null,name:null}];})).values()];
 return {orders,spools,tasks,task_order:{line_id:lineId,specifications,specification_pending_tasks:pending}};
}
