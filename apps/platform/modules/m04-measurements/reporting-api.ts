import type {PoolClient} from 'pg';
import {requireValue} from '../../infrastructure/errors';
const aggregate=`count(*)::int total,
 count(*) FILTER(WHERE usable)::int valid,
 count(*) FILTER(WHERE usable AND quality_result='PASS')::int passed,
 count(*) FILTER(WHERE usable AND quality_result='FAIL')::int failed,
 count(*) FILTER(WHERE NOT usable)::int invalid,
 count(*) FILTER(WHERE usable AND quality_result NOT IN ('PASS','FAIL'))::int unevaluated,
 count(*) FILTER(WHERE receipt_status='QUARANTINED')::int quarantined,
 min(value) FILTER(WHERE usable)::float8 minimum,max(value) FILTER(WHERE usable)::float8 maximum,
 round(avg(value) FILTER(WHERE usable),10)::float8 average,round(sum(value) FILTER(WHERE usable),10)::float8 sum,
 min(sample_time) first_at,max(sample_time) last_at,
 min(sample_time) FILTER(WHERE usable AND quality_result='FAIL') first_failed_at,
 max(sample_time) FILTER(WHERE usable AND quality_result='FAIL') last_failed_at,
 min(limit_upper) FILTER(WHERE usable AND limit_upper IS NOT NULL)::float8 min_limit_upper,
 max(limit_upper) FILTER(WHERE usable AND limit_upper IS NOT NULL)::float8 max_limit_upper,
 min(value) FILTER(WHERE usable AND quality_result='FAIL')::float8 min_failed_value,
 max(value) FILTER(WHERE usable AND quality_result='FAIL')::float8 max_failed_value,
 COALESCE(min(value) FILTER(WHERE usable) = min(value) FILTER(WHERE usable AND quality_result='FAIL'), false) min_is_failed,
 COALESCE(max(value) FILTER(WHERE usable) = max(value) FILTER(WHERE usable AND quality_result='FAIL'), false) max_is_failed`;
/** Only persisted projections are aggregated; external raw-series hydration is unnecessary. */
export async function reportMeasurements(db:PoolClient,factory:string,taskIds:string[],scope:{from:string|null;to:string|null;bucket:string},excludedRecordIds:string[]=[]){
 if(!taskIds.length){
  return {taskStats:[],metrics:[],timeline:[],exceptions:[],trace:{high_watermark:null,last_sample:null},stationary_repeat_count:0,meter_reset_count:0,moving_only_totals:{valid:0,passed:0,failed:0},taskSeries:[],series_method:'TIME_BUCKET_FIRST_MIN_MAX_LAST_V1'};
 }
 const baseArgs=[factory,taskIds,scope.from,scope.to,excludedRecordIds];
 const base=`WITH base AS MATERIALIZED(SELECT r.id,r.task_id,r.sample_time,r.ingest_order,r.receipt_status,r.data_environment,
 v.metric_code,v.unit,coalesce(v.method_id,'') method_id,v.data_status,e.quality_result,e.reason_code,e.rule_snapshot,
 p.numeric_value value,(v.data_status='VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status='STORED') usable,
 CASE WHEN (e.rule_snapshot #>> '{comparison,upper}') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.rule_snapshot #>> '{comparison,upper}')::numeric END AS limit_upper,
 COALESCE(r.raw_payload->'raw'->'data'->>'frame_key',r.raw_payload->'data'->>'frame_key') AS frame_key,
 COALESCE(r.raw_payload->'raw'->'data'->>'motion_state',r.raw_payload->'data'->>'motion_state') AS motion_state,
 COALESCE(r.raw_payload->'raw'->'data'->>'position_event',r.raw_payload->'data'->>'position_event') AS position_event
 FROM m04.measurement_record r JOIN m04.measurement_value v ON v.record_id=r.id
 JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
 LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
 WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND ($3::timestamptz IS NULL OR r.sample_time >= $3) AND ($4::timestamptz IS NULL OR r.sample_time < $4) AND NOT (r.id = ANY($5::text[])))`;
 const taskStats=(await db.query(base+` SELECT task_id,metric_code,unit,method_id,${aggregate} FROM base GROUP BY task_id,metric_code,unit,method_id ORDER BY task_id`,baseArgs)).rows;
 const metrics=(await db.query(base+` SELECT metric_code,unit,method_id,${aggregate} FROM base GROUP BY metric_code,unit,method_id ORDER BY metric_code,unit,method_id`,baseArgs)).rows;
 const order=scope.from===null;
 const buckets=order?`, bounds AS (SELECT min(sample_time) origin,greatest(1,ceil(extract(epoch from(max(sample_time)-min(sample_time)))/60))::double precision seconds FROM base)`:'';
 const bucket=order?`date_bin(make_interval(secs=>bounds.seconds),sample_time,bounds.origin) AT TIME ZONE 'Asia/Shanghai'`:`date_trunc($6,sample_time AT TIME ZONE 'Asia/Shanghai')`;
 const timeline=(await db.query(base+buckets+` SELECT metric_code,unit,method_id,to_char(${bucket},'YYYY-MM-DD HH24:MI:SS') bucket,${aggregate} FROM base ${order?'CROSS JOIN bounds':''} GROUP BY metric_code,unit,method_id,bucket ORDER BY bucket,metric_code LIMIT 10001`,order?baseArgs:[...baseArgs,scope.bucket])).rows;
 requireValue(timeline.length<=10000,'REPORT_SCOPE_TOO_LARGE','时间分组超过10000项，请缩小范围',422);
 const exceptions=(await db.query(base+`, ranked AS (SELECT *,row_number() OVER(PARTITION BY task_id,quality_result ORDER BY sample_time DESC,id) sequence FROM base WHERE NOT usable OR quality_result<>'PASS') SELECT id,task_id,to_char(sample_time AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS.US') sample_time,metric_code,unit,method_id,value::float8,quality_result,reason_code,data_status,receipt_status,rule_snapshot FROM ranked ORDER BY sequence,(quality_result='FAIL') DESC,sample_time DESC,id LIMIT 24`,baseArgs)).rows;
 const traceRow=(await db.query(base+` SELECT max(ingest_order)::text high_watermark,max(sample_time) last_sample,
  count(*) FILTER(WHERE motion_state='STATIONARY_REPEAT')::int stationary_repeat_count,
  count(DISTINCT COALESCE(frame_key,id::text)) FILTER(WHERE position_event IN ('METER_RESET','METER_ROLLBACK'))::int meter_reset_count,
  count(*) FILTER(WHERE usable AND COALESCE(motion_state,'')<>'STATIONARY_REPEAT')::int moving_valid,
  count(*) FILTER(WHERE usable AND quality_result='PASS' AND COALESCE(motion_state,'')<>'STATIONARY_REPEAT')::int moving_passed,
  count(*) FILTER(WHERE usable AND quality_result='FAIL' AND COALESCE(motion_state,'')<>'STATIONARY_REPEAT')::int moving_failed
  FROM base`,baseArgs)).rows[0];
 const rawWatermarkRow=(await db.query(
  `SELECT max(r.ingest_order)::text AS raw_hw, max(r.sample_time) AS raw_last_sample
   FROM m04.measurement_record r
   WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[])
     AND ($3::timestamptz IS NULL OR r.sample_time >= $3)
     AND ($4::timestamptz IS NULL OR r.sample_time < $4)`,
  [factory,taskIds,scope.from,scope.to]
 )).rows[0];
 const trace={
  high_watermark:rawWatermarkRow?.raw_hw??traceRow?.high_watermark??null,
  last_sample:traceRow?.last_sample??rawWatermarkRow?.raw_last_sample??null,
 };
 const stationary_repeat_count=Number(traceRow?.stationary_repeat_count||0);
 const meter_reset_count=Number(traceRow?.meter_reset_count||0);
 const moving_only_totals={
  valid:Number(traceRow?.moving_valid||0),
  passed:Number(traceRow?.moving_passed||0),
  failed:Number(traceRow?.moving_failed||0),
 };
 // Preserve real endpoints and extrema per task/time bucket, not an averaged global curve.
 // Total extrema selections are bounded by an adaptive shared point budget.
 const bins=Math.max(1,Math.min(160,Math.floor(20000/Math.max(taskStats.length,1))));
 const sampled=(await db.query(base+`, timed AS (
 SELECT *,min(sample_time) OVER(PARTITION BY task_id) origin,
 max(sample_time) OVER(PARTITION BY task_id) finish,
 lag(limit_upper) OVER(PARTITION BY task_id ORDER BY sample_time,id) prev_upper,
 lead(limit_upper) OVER(PARTITION BY task_id ORDER BY sample_time,id) next_upper FROM base), bucketed AS (
 SELECT *,floor(extract(epoch from(sample_time-origin))/greatest(.001,extract(epoch from(finish-origin)))*$6)::int slot FROM timed),
 ranked AS (SELECT *,row_number() OVER(PARTITION BY task_id,slot ORDER BY sample_time,id) first_rank,
 row_number() OVER(PARTITION BY task_id,slot ORDER BY sample_time DESC,id DESC) last_rank,
 row_number() OVER(PARTITION BY task_id,slot ORDER BY CASE WHEN usable THEN value END ASC NULLS LAST,sample_time,id) low_rank,
 row_number() OVER(PARTITION BY task_id,slot ORDER BY CASE WHEN usable THEN value END DESC NULLS LAST,sample_time,id) high_rank,
 row_number() OVER(PARTITION BY task_id,slot ORDER BY CASE WHEN usable AND quality_result='FAIL' THEN value END DESC NULLS LAST,sample_time,id) fail_high_rank FROM bucketed)
 SELECT id,task_id,metric_code,unit,method_id,to_char(sample_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') at,
 CASE WHEN usable THEN value::float8 END value,quality_result result,limit_upper::float8 upper FROM ranked
 WHERE first_rank=1 OR last_rank=1 OR low_rank=1 OR high_rank=1
    OR (quality_result='FAIL' AND fail_high_rank=1)
    OR (limit_upper IS DISTINCT FROM prev_upper)
    OR (limit_upper IS DISTINCT FROM next_upper)
 ORDER BY task_id,sample_time,id`,[...baseArgs,bins])).rows;
 const series=new Map<string,any>();for(const point of sampled){let group=series.get(point.task_id);if(!group){group={task_id:point.task_id,metric_code:point.metric_code,unit:point.unit,method_id:point.method_id,points:[]};series.set(point.task_id,group);}group.points.push({id:point.id,at:point.at,value:point.value,result:point.result,...(point.upper!=null?{upper:point.upper}:{})});}
 return {taskStats,metrics,timeline,exceptions,trace,stationary_repeat_count,meter_reset_count,moving_only_totals,taskSeries:[...series.values()],series_method:'TIME_BUCKET_FIRST_MIN_MAX_LAST_V1'};
}

/** ALM02 / ALM04: usable over-limit records (id + task_id) in the report scope, for matching against alarm conclusions. */
export async function reportFailedRecords(db:Pick<PoolClient,'query'>,factory:string,taskIds:string[],scope:{from:string|null;to:string|null}):Promise<Array<{id:string;task_id:string}>>{
 if(!taskIds.length)return [];
 const rows=(await db.query(`SELECT r.id,r.task_id FROM m04.measurement_record r JOIN m04.measurement_value v ON v.record_id=r.id
 JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1 LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
 WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND ($3::timestamptz IS NULL OR r.sample_time >= $3) AND ($4::timestamptz IS NULL OR r.sample_time < $4)
 AND v.data_status='VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status='STORED' AND e.quality_result='FAIL'`,[factory,taskIds,scope.from,scope.to])).rows;
 return rows.map(r=>({id:String(r.id),task_id:String(r.task_id)}));
}

export async function reportFailedRecordIds(db:PoolClient,factory:string,taskIds:string[],scope:{from:string|null;to:string|null}):Promise<string[]>{
 return (await reportFailedRecords(db,factory,taskIds,scope)).map(r=>r.id);
}

/** Returns which candidate taskIds actually have stored or received measurement samples inside [from, to). */
export async function tasksWithSamplesInScope(
 db:Pick<PoolClient,'query'>,
 factory:string,
 taskIds:string[],
 scope:{from:string|null;to:string|null},
 excludedRecordIds:string[]=[]
):Promise<string[]>{
 if(!taskIds.length)return [];
 if(scope.from===null&&scope.to===null&&excludedRecordIds.length===0)return taskIds;
 const rows=(await db.query(
  `SELECT DISTINCT task_id FROM m04.measurement_record
   WHERE factory_id=$1 AND task_id=ANY($2::text[])
     AND ($3::timestamptz IS NULL OR sample_time >= $3)
     AND ($4::timestamptz IS NULL OR sample_time < $4)
     AND NOT (id = ANY($5::text[]))`,
  [factory,taskIds,scope.from,scope.to,excludedRecordIds]
 )).rows;
 return rows.map(r=>String(r.task_id));
}

/** Public M04 read for M06 archived reports: checks whether late/backfilled samples arrived after report capture without mutating snapshot. */
export async function countPostCaptureMeasurements(
 db:Pick<PoolClient,'query'>,
 factory:string,
 taskIds:string[],
 capturedAt:string|Date|null|undefined,
 scope:{from?:string|null;to?:string|null}={from:null,to:null},
 highWatermark?:string|null,
 snapshotCounts?:{total?:number;failed?:number}
){
 const uniqueTasks=[...new Set(taskIds.filter(Boolean))];
 if(!uniqueTasks.length||(!capturedAt&&!highWatermark&&snapshotCounts===undefined)){
  return {check_failed:false,has_updates:false,added_records:0,added_fail_records:0,needs_recheck:false};
 }
 const hw=/^\d+$/.test(String(highWatermark||''))?String(highWatermark):null;
 const row=(await db.query(
  `SELECT
    count(*)::int AS total_in_scope,
    count(*) FILTER(WHERE e.quality_result='FAIL' AND r.data_status='VALID' AND r.receipt_status='STORED')::int AS total_fail_in_scope,
    count(*) FILTER(WHERE ($3::timestamptz IS NOT NULL AND r.received_at>$3::timestamptz) OR ($6::bigint IS NOT NULL AND r.ingest_order>$6::bigint))::int AS after_records,
    count(*) FILTER(WHERE (($3::timestamptz IS NOT NULL AND r.received_at>$3::timestamptz) OR ($6::bigint IS NOT NULL AND r.ingest_order>$6::bigint)) AND e.quality_result='FAIL' AND r.data_status='VALID' AND r.receipt_status='STORED')::int AS after_fail_records
   FROM m04.measurement_record r
   LEFT JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
   WHERE r.factory_id=$1
     AND r.task_id=ANY($2::text[])
     AND ($4::timestamptz IS NULL OR r.sample_time>=$4)
     AND ($5::timestamptz IS NULL OR r.sample_time<$5)`,
  [factory,uniqueTasks,capturedAt??null,scope?.from??null,scope?.to??null,hw]
 )).rows[0];
 const deltaTotal=typeof snapshotCounts?.total==='number'?Math.max(0,Number(row?.total_in_scope||0)-snapshotCounts.total):0;
 const deltaFail=typeof snapshotCounts?.failed==='number'?Math.max(0,Number(row?.total_fail_in_scope||0)-snapshotCounts.failed):0;
 const added_records=Math.max(Number(row?.after_records||0),deltaTotal);
 const added_fail_records=Math.max(Number(row?.after_fail_records||0),deltaFail);
 return {
  check_failed:false,
  has_updates:added_records>0,
  added_records,
  added_fail_records,
  needs_recheck:added_fail_records>0,
 };
}
