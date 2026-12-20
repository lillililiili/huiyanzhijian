import type {PoolClient} from 'pg';
import {requireValue} from '../../infrastructure/errors';
import {currentMetricScope} from '../../infrastructure/metric-scope';
/** Public, read-only report context; caller owns the consistent snapshot transaction. */
export async function reportContext(db:PoolClient,factory:string,orderId:string,environment:string,taskIds?:string[]){
 const scope=currentMetricScope();
 // FT01: periodic reports pass the tasks that have samples in the period, so old tasks never count toward the limit.
 if(taskIds)return periodContext(db,factory,orderId,environment,taskIds,scope);
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND ($2=\'\' OR id=$2) ORDER BY external_code',[factory,orderId])).rows;
 if(orderId)requireValue(orders.length,'NOT_FOUND','工单不存在或不可访问',404);
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND ($2=\'\' OR work_order_id=$2) ORDER BY spool_code LIMIT 5001',[factory,orderId])).rows;
 const tasks=(await db.query(`SELECT t.id,t.task_code,o.line_id AS odm_line_id,t.work_order_id,t.spool_id,t.device_id,t.metric_code,t.data_environment,t.state,t.rule_snapshot,t.context_snapshot,t.started_at,t.ended_at
  FROM m02.inspection_task t LEFT JOIN m02.odm_order_binding o ON o.factory_id=t.factory_id AND o.task_id=t.id
  WHERE t.factory_id=$1 AND ($2='' OR t.work_order_id=$2) AND ($3='' OR t.data_environment=$3) AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
  ORDER BY t.task_code LIMIT 5001`,[factory,orderId,environment,scope])).rows;
 requireValue(tasks.length<=5000&&spools.length<=5000,'REPORT_SCOPE_TOO_LARGE','范围超过5000项，请按工单缩小范围',422);
 return {orders,spools,tasks};
}
/** TASKNO01: read-only report context for one customer task number (device lineId) across devices. */
export async function taskOrderReportContext(db:PoolClient,factory:string,lineId:string,environment:string){
 const scope=currentMetricScope();
 const tasks=(await db.query(`SELECT t.id,t.task_code,o.line_id AS odm_line_id,t.work_order_id,t.spool_id,t.device_id,t.metric_code,t.data_environment,t.state,t.rule_snapshot,t.context_snapshot,t.started_at,t.ended_at
  FROM m02.odm_order_binding o JOIN m02.inspection_task t ON t.id=o.task_id AND t.factory_id=o.factory_id
  WHERE o.factory_id=$1 AND o.line_id=$2 AND ($3='' OR t.data_environment=$3) AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
  ORDER BY t.task_code LIMIT 5001`,[factory,lineId,environment,scope])).rows;
 requireValue(tasks.length,'NOT_FOUND','未找到该任务单号的检测任务',404);
 requireValue(tasks.length<=5000,'REPORT_SCOPE_TOO_LARGE','范围超过5000项，请缩小范围',422);
 const spoolIds=[...new Set(tasks.map(t=>t.spool_id))],orderIds=[...new Set(tasks.map(t=>t.work_order_id))];
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY spool_code',[factory,spoolIds])).rows;
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY external_code',[factory,orderIds])).rows;
 const pending=tasks.filter(t=>t.context_snapshot?.specification_pending).map(t=>t.task_code);
 const specifications=[...new Map(tasks.filter(t=>!t.context_snapshot?.specification_pending&&t.context_snapshot?.specification).map(t=>[t.context_snapshot.specification.id,{id:t.context_snapshot.specification.id,code:t.context_snapshot.specification.code,name:t.context_snapshot.specification.name}])).values()];
 return {orders,spools,tasks,task_order:{line_id:lineId,specifications,specification_pending_tasks:pending}};
}

async function periodContext(db:PoolClient,factory:string,orderId:string,environment:string,taskIds:string[],scope:string[]|null){
 const tasks=(await db.query(`SELECT t.id,t.task_code,o.line_id AS odm_line_id,t.work_order_id,t.spool_id,t.device_id,t.metric_code,t.data_environment,t.state,t.rule_snapshot,t.context_snapshot,t.started_at,t.ended_at
  FROM m02.inspection_task t LEFT JOIN m02.odm_order_binding o ON o.factory_id=t.factory_id AND o.task_id=t.id
  WHERE t.factory_id=$1 AND t.id=ANY($5::text[]) AND ($2='' OR t.work_order_id=$2) AND ($3='' OR t.data_environment=$3) AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
  ORDER BY t.task_code LIMIT 20001`,[factory,orderId,environment,scope,taskIds])).rows;
 requireValue(tasks.length<=20000,'REPORT_SCOPE_TOO_LARGE','范围超过20000个任务，请缩短时间范围',422);
 if(orderId)requireValue((await db.query('SELECT 1 FROM m02.work_order WHERE factory_id=$1 AND id=$2',[factory,orderId])).rowCount,'NOT_FOUND','工单不存在或不可访问',404);
 const spoolIds=[...new Set(tasks.map(t=>t.spool_id))],orderIds=[...new Set(tasks.map(t=>t.work_order_id))];
 const spools=(await db.query('SELECT id,work_order_id,spool_code,specification_id FROM m02.cable_spool WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY spool_code',[factory,spoolIds])).rows;
 const orders=(await db.query('SELECT id,external_code,specification_ids FROM m02.work_order WHERE factory_id=$1 AND id=ANY($2::text[]) ORDER BY external_code',[factory,orderIds])).rows;
 return {orders,spools,tasks};
}
