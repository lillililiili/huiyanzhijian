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
 if(scope.from!==null&&scope.to!==null){
  await db.query(`SELECT set_config('jit','off',true), set_config('statement_timeout','30000',true)`);
  return reportMeasurementsByMinute(db,factory,taskIds,{from:scope.from,to:scope.to,bucket:scope.bucket},excludedRecordIds);
 }
 await db.query(`SELECT set_config('jit','off',true), set_config('statement_timeout','30000',true)`);
 const baseArgs=[factory,taskIds,scope.from,scope.to,excludedRecordIds];
 const base=`WITH base AS MATERIALIZED(SELECT r.id,r.task_id,r.sample_time,r.ingest_order,r.receipt_status,r.data_environment,
 v.metric_code,v.unit,coalesce(v.method_id,'') method_id,v.data_status,e.quality_result,
 p.numeric_value value,(v.data_status='VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status='STORED') usable,
 CASE WHEN (e.rule_snapshot #>> '{comparison,upper}') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (e.rule_snapshot #>> '{comparison,upper}')::numeric END AS limit_upper
 FROM m04.measurement_record r JOIN m04.measurement_value v ON v.record_id=r.id
 JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
 LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
 WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND ($3::timestamptz IS NULL OR r.sample_time >= $3) AND ($4::timestamptz IS NULL OR r.sample_time < $4) AND NOT (r.id = ANY($5::text[])))`;
 const grouped=(await db.query(base+` SELECT GROUPING(task_id) per_metric,task_id,metric_code,unit,method_id,${aggregate},
  min(sample_time)::text AS min_ts,max(sample_time)::text AS max_ts,
  extract(epoch from (max(sample_time)-min(sample_time)))::float8 AS span_secs
  FROM base GROUP BY GROUPING SETS ((task_id,metric_code,unit,method_id),(metric_code,unit,method_id))
  ORDER BY per_metric,task_id,metric_code,unit,method_id`,baseArgs)).rows;
 const stripGrouped=({per_metric,min_ts,max_ts,span_secs,...row}:any)=>row;
 const taskStats=grouped.filter(r=>!r.per_metric).map(stripGrouped);
 const metricRows=grouped.filter(r=>r.per_metric);
 const metrics=metricRows.map(({task_id,...row}:any)=>stripGrouped(row));
 let timeline:any[]=[];
 if(metrics.length>0){
  const order=scope.from===null;
  if(order){
   let originTs:string=metricRows[0].min_ts;
   let minMs=Date.parse(metricRows[0].min_ts);
   let maxMs=Date.parse(metricRows[0].max_ts);
   for(let i=1;i<metricRows.length;i++){
    const curMin=Date.parse(metricRows[i].min_ts);
    const curMax=Date.parse(metricRows[i].max_ts);
    if(curMin<minMs){minMs=curMin;originTs=metricRows[i].min_ts;}
    if(curMax>maxMs)maxMs=curMax;
   }
   const spanSecs=metricRows.length===1?Number(metricRows[0].span_secs||0):Math.max(0,(maxMs-minMs)/1000);
   const seconds=Math.max(1,Math.ceil(spanSecs/60));
   timeline=(await db.query(base+` SELECT metric_code,unit,method_id,to_char(date_bin(make_interval(secs=>$7::double precision),sample_time,$6::timestamptz) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') bucket,${aggregate} FROM base GROUP BY metric_code,unit,method_id,bucket ORDER BY bucket,metric_code LIMIT 10001`,[...baseArgs,originTs,seconds])).rows;
  }else{
   timeline=(await db.query(base+` SELECT metric_code,unit,method_id,to_char(date_trunc($6,sample_time AT TIME ZONE 'Asia/Shanghai'),'YYYY-MM-DD HH24:MI:SS') bucket,${aggregate} FROM base GROUP BY metric_code,unit,method_id,bucket ORDER BY bucket,metric_code LIMIT 10001`,[...baseArgs,scope.bucket])).rows;
  }
  requireValue(timeline.length<=10000,'REPORT_SCOPE_TOO_LARGE','时间分组超过10000项，请缩小范围',422);
 }
 const exceptions=(await db.query(`WITH candidate AS (
  SELECT e.record_id id FROM m04.measurement_evaluation e WHERE e.version=1 AND e.quality_result<>'PASS'
  UNION SELECT v.record_id FROM m04.measurement_value v WHERE v.data_status<>'VALID'
  UNION SELECT p.record_id FROM m04.measurement_projection p WHERE p.numeric_value IS NULL
  UNION SELECT r.id FROM m04.measurement_record r WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND r.receipt_status<>'STORED'),
  ex_base AS MATERIALIZED(SELECT r.id,r.task_id,r.sample_time,r.receipt_status,
   v.metric_code,v.unit,coalesce(v.method_id,'') method_id,v.data_status,e.quality_result,e.reason_code,e.rule_snapshot,
   p.numeric_value value,(v.data_status='VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status='STORED') usable
   FROM candidate c JOIN m04.measurement_record r ON r.id=c.id JOIN m04.measurement_value v ON v.record_id=r.id
   JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
   LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
   WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND ($3::timestamptz IS NULL OR r.sample_time >= $3) AND ($4::timestamptz IS NULL OR r.sample_time < $4) AND NOT (r.id = ANY($5::text[]))),
  ranked AS (SELECT *,row_number() OVER(PARTITION BY task_id,quality_result ORDER BY sample_time DESC,id) sequence FROM ex_base WHERE NOT usable OR quality_result<>'PASS')
  SELECT id,task_id,to_char(sample_time AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS.US') sample_time,metric_code,unit,method_id,value::float8,quality_result,reason_code,data_status,receipt_status,rule_snapshot FROM ranked ORDER BY sequence,(quality_result='FAIL') DESC,sample_time DESC,id LIMIT 24`,baseArgs)).rows;
 const totalFromMetrics=metrics.reduce((n:number,m:any)=>n+Number(m.total||0),0);
 let stationary_repeat_count=0;
 let moving_only_totals={valid:0,passed:0,failed:0};
 let trace:{high_watermark:string|null;last_sample:any}={high_watermark:null,last_sample:null};
 const meter_reset_count=Number((await db.query(`SELECT count(DISTINCT COALESCE(COALESCE(r.raw_payload->'raw'->'data'->>'frame_key',r.raw_payload->'data'->>'frame_key'),r.id::text))::int n
  FROM m04.measurement_record r WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[])
  AND ($3::timestamptz IS NULL OR r.sample_time >= $3) AND ($4::timestamptz IS NULL OR r.sample_time < $4)
  AND NOT (r.id = ANY($5::text[]))
  AND COALESCE(r.raw_payload->'raw'->'data'->>'position_event',r.raw_payload->'data'->>'position_event') IN ('METER_RESET','METER_ROLLBACK')`,baseArgs)).rows[0]?.n||0);
 let rollupMatched=false;
 if(excludedRecordIds.length===0&&scope.from===null&&scope.to===null){
  const rollupRow=(await db.query(`SELECT coalesce(sum(total),0)::bigint total,
   coalesce(sum(stationary_count),0)::int stationary_repeat_count,
   coalesce(sum(moving_valid),0)::int moving_valid,
   coalesce(sum(moving_passed),0)::int moving_passed,
   coalesce(sum(moving_failed),0)::int moving_failed,
   max(max_ingest_order)::text high_watermark,
   max(last_at) last_sample
   FROM m04.measurement_minute_rollup
   WHERE factory_id=$1 AND task_id=ANY($2::text[])`,[factory,taskIds])).rows[0];
  if(Number(rollupRow?.total||0)===totalFromMetrics){
   rollupMatched=true;
   stationary_repeat_count=Number(rollupRow?.stationary_repeat_count||0);
   moving_only_totals={
    valid:Number(rollupRow?.moving_valid||0),
    passed:Number(rollupRow?.moving_passed||0),
    failed:Number(rollupRow?.moving_failed||0),
   };
   trace={
    high_watermark:rollupRow?.high_watermark??null,
    last_sample:rollupRow?.last_sample??null,
   };
  }
 }
 if(!rollupMatched){
  const traceRow=(await db.query(base+` SELECT max(b.ingest_order)::text high_watermark,max(b.sample_time) last_sample,
   count(*) FILTER(WHERE COALESCE(r.raw_payload->'raw'->'data'->>'motion_state',r.raw_payload->'data'->>'motion_state')='STATIONARY_REPEAT')::int stationary_repeat_count,
   count(*) FILTER(WHERE b.usable AND COALESCE(COALESCE(r.raw_payload->'raw'->'data'->>'motion_state',r.raw_payload->'data'->>'motion_state'),'')<>'STATIONARY_REPEAT')::int moving_valid,
   count(*) FILTER(WHERE b.usable AND b.quality_result='PASS' AND COALESCE(COALESCE(r.raw_payload->'raw'->'data'->>'motion_state',r.raw_payload->'data'->>'motion_state'),'')<>'STATIONARY_REPEAT')::int moving_passed,
   count(*) FILTER(WHERE b.usable AND b.quality_result='FAIL' AND COALESCE(COALESCE(r.raw_payload->'raw'->'data'->>'motion_state',r.raw_payload->'data'->>'motion_state'),'')<>'STATIONARY_REPEAT')::int moving_failed
   FROM base b JOIN m04.measurement_record r ON r.id=b.id`,baseArgs)).rows[0];
  const rawWatermarkRow=(await db.query(
   `SELECT max(r.ingest_order)::text AS raw_hw, max(r.sample_time) AS raw_last_sample
    FROM m04.measurement_record r
    WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[])
      AND ($3::timestamptz IS NULL OR r.sample_time >= $3)
      AND ($4::timestamptz IS NULL OR r.sample_time < $4)`,
   [factory,taskIds,scope.from,scope.to]
  )).rows[0];
  trace={
   high_watermark:rawWatermarkRow?.raw_hw??traceRow?.high_watermark??null,
   last_sample:traceRow?.last_sample??rawWatermarkRow?.raw_last_sample??null,
  };
  stationary_repeat_count=Number(traceRow?.stationary_repeat_count||0);
  moving_only_totals={
   valid:Number(traceRow?.moving_valid||0),
   passed:Number(traceRow?.moving_passed||0),
   failed:Number(traceRow?.moving_failed||0),
  };
 }
 // Preserve real endpoints and extrema per task/time bucket, not an averaged global curve.
 // Total extrema selections are bounded by an adaptive shared point budget.
 const series=new Map<string,any>();
 if(taskStats.length>0){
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
  for(const point of sampled){let group=series.get(point.task_id);if(!group){group={task_id:point.task_id,metric_code:point.metric_code,unit:point.unit,method_id:point.method_id,points:[]};series.set(point.task_id,group);}group.points.push({id:point.id,at:point.at,value:point.value,result:point.result,...(point.upper!=null?{upper:point.upper}:{})});}
 }
 return {taskStats,metrics,timeline,exceptions,trace,stationary_repeat_count,meter_reset_count,moving_only_totals,taskSeries:[...series.values()],series_method:'TIME_BUCKET_FIRST_MIN_MAX_LAST_V1'};
}

/** ALM02 / ALM04: usable over-limit records (id + task_id) in the report scope, for matching against alarm conclusions. */
export async function reportFailedRecords(db:Pick<PoolClient,'query'>,factory:string,taskIds:string[],scope:{from:string|null;to:string|null}):Promise<Array<{id:string;task_id:string}>>{
 if(!taskIds.length)return [];
 if(scope.from&&scope.to)return (await db.query(exceptionBase()+` SELECT id,task_id FROM base WHERE usable AND quality_result='FAIL'`,[factory,taskIds,scope.from,scope.to,[]])).rows.map(r=>({id:String(r.id),task_id:String(r.task_id)}));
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
 // FT01: a periodic window reads the per-minute summaries; a task counts when it has a sample that is not left out.
 if(scope.from&&scope.to){
  const rows=(await db.query(`WITH ex AS (SELECT task_id,count(*) n FROM m04.measurement_record WHERE factory_id=$1 AND id=ANY($5::text[]) AND task_id=ANY($2::text[])
    AND sample_time>=$3::timestamptz AND sample_time<$4::timestamptz GROUP BY task_id)
   SELECT s.task_id FROM m04.measurement_minute_rollup s LEFT JOIN ex USING(task_id)
   WHERE s.factory_id=$1 AND s.task_id=ANY($2::text[]) AND s.minute>=$3::timestamptz AND s.minute<$4::timestamptz
   GROUP BY s.task_id,ex.n HAVING sum(s.total)>coalesce(ex.n,0)`,[factory,taskIds,scope.from,scope.to,excludedRecordIds])).rows;
  return rows.map(r=>String(r.task_id));
 }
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
 // FT01: for a periodic window the totals come from the per-minute summaries and only rows ingested after
 // the report are read one by one, so opening a month report does not scan the month.
 if(scope?.from&&scope?.to&&hw){
  const sums=(await db.query(`SELECT coalesce(sum(total),0)::int total FROM m04.measurement_minute_rollup
   WHERE factory_id=$1 AND task_id=ANY($2::text[]) AND minute>=$3::timestamptz AND minute<$4::timestamptz`,[factory,uniqueTasks,scope.from,scope.to])).rows[0];
  const fails=(await db.query(exceptionBase()+` SELECT count(*)::int n FROM base b JOIN m04.measurement_record r ON r.id=b.id
   WHERE b.quality_result='FAIL' AND r.data_status='VALID' AND r.receipt_status='STORED'`,[factory,uniqueTasks,scope.from,scope.to,[]])).rows[0];
  const after=(await db.query(`SELECT count(*)::int after_records,
    count(*) FILTER(WHERE e.quality_result='FAIL' AND r.data_status='VALID' AND r.receipt_status='STORED')::int after_fail_records
   FROM m04.measurement_record r LEFT JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
   WHERE r.factory_id=$1 AND r.ingest_order>$5::bigint AND r.task_id=ANY($2::text[]) AND r.sample_time>=$3::timestamptz AND r.sample_time<$4::timestamptz`,
   [factory,uniqueTasks,scope.from,scope.to,hw])).rows[0];
  const deltaTotal=typeof snapshotCounts?.total==='number'?Math.max(0,Number(sums.total)-snapshotCounts.total):0;
  const deltaFail=typeof snapshotCounts?.failed==='number'?Math.max(0,Number(fails.n)-snapshotCounts.failed):0;
  const added_records=Math.max(Number(after.after_records),deltaTotal),added_fail_records=Math.max(Number(after.after_fail_records),deltaFail);
  return {check_failed:false,has_updates:added_records>0,added_records,added_fail_records,needs_recheck:added_fail_records>0};
 }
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

/** FT01: tasks that have samples in a periodic report window, read from the per-minute summaries. */
export async function reportTaskIds(db:Pick<PoolClient,'query'>,factory:string,scope:{from:string;to:string}):Promise<string[]>{
 return (await db.query('SELECT DISTINCT task_id FROM m04.measurement_minute_rollup WHERE factory_id=$1 AND minute>=$2::timestamptz AND minute<$3::timestamptz',[factory,scope.from,scope.to])).rows.map(r=>String(r.task_id));
}
const minuteAggregate=`sum(total)::int total,sum(valid)::int valid,sum(passed)::int passed,sum(failed)::int failed,
 sum(invalid)::int invalid,sum(unevaluated)::int unevaluated,sum(quarantined)::int quarantined,
 min(minimum)::float8 minimum,max(maximum)::float8 maximum,
 CASE WHEN sum(valid)>0 THEN round(sum(value_sum)/sum(valid),10)::float8 END average,
 CASE WHEN sum(valid)>0 THEN round(sum(value_sum),10)::float8 END sum,
 min(first_at) first_at,max(last_at) last_at,min(first_failed_at) first_failed_at,max(last_failed_at) last_failed_at,
 min(min_limit_upper)::float8 min_limit_upper,max(max_limit_upper)::float8 max_limit_upper,
 min(min_failed_value)::float8 min_failed_value,max(max_failed_value)::float8 max_failed_value,
 COALESCE(min(minimum)=min(min_failed_value),false) min_is_failed,
 COALESCE(max(maximum)=max(max_failed_value),false) max_is_failed`;
/** Rows that are not plain usable passes, found through partial indexes instead of a scan of the period ($5: ids left out). */
function exceptionBase(){
 return `WITH candidate AS (
 SELECT e.record_id id FROM m04.measurement_evaluation e WHERE e.version=1 AND e.quality_result<>'PASS'
 UNION SELECT v.record_id FROM m04.measurement_value v WHERE v.data_status<>'VALID'
 UNION SELECT p.record_id FROM m04.measurement_projection p WHERE p.numeric_value IS NULL
 UNION SELECT r.id FROM m04.measurement_record r WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND r.receipt_status<>'STORED'),
 base AS MATERIALIZED(SELECT r.id,r.task_id,r.sample_time,r.ingest_order,r.receipt_status,r.data_environment,
 v.metric_code,v.unit,coalesce(v.method_id,'') method_id,v.data_status,e.quality_result,e.reason_code,e.rule_snapshot,
 p.numeric_value value,(v.data_status='VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status='STORED') usable
 FROM candidate c JOIN m04.measurement_record r ON r.id=c.id JOIN m04.measurement_value v ON v.record_id=r.id
 JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
 LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
 WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND r.sample_time >= $3::timestamptz AND r.sample_time < $4::timestamptz
  AND NOT (r.id = ANY($5::text[])))`;
}
let rollupRowsSql:string|null=null;
/** Minute rows for a report window ($1 factory, $2 tasks, $3 from, $4 to, $5 ids left out). Minutes that hold a left-out
 * record are recomputed from their raw rows with the same aggregate the summary table was filled with. */
async function minuteBase(db:Pick<PoolClient,'query'>){
 rollupRowsSql??=(await db.query(`SELECT m04.rollup_rows_sql('(SELECT i.* FROM ex CROSS JOIN LATERAL (SELECT * FROM m04.measurement_rollup_input i WHERE i.factory_id=$1 AND i.task_id=ex.task_id AND i.ts>=ex.minute AND i.ts<ex.minute+interval ''1 minute'' AND NOT (i.id = ANY($5::text[])) OFFSET 0) i) x') q`)).rows[0].q as string;
 return `WITH ex AS MATERIALIZED(SELECT DISTINCT task_id,date_trunc('minute',sample_time) AS minute FROM m04.measurement_record
  WHERE factory_id=$1 AND id=ANY($5::text[]) AND task_id=ANY($2::text[]) AND sample_time>=$3::timestamptz AND sample_time<$4::timestamptz),
 base AS MATERIALIZED(
  SELECT s.* FROM m04.measurement_minute_rollup s WHERE s.factory_id=$1 AND s.task_id=ANY($2::text[]) AND s.minute>=$3::timestamptz AND s.minute<$4::timestamptz
   AND NOT EXISTS (SELECT 1 FROM ex WHERE ex.task_id=s.task_id AND ex.minute=s.minute)
  UNION ALL ${rollupRowsSql})`;
}
/** FT01: periodic reports read per-minute summaries; a month of samples stays within a few seconds of database work. */
const SERIES_TASK_LIMIT=2000;
async function reportMeasurementsByMinute(db:PoolClient,factory:string,taskIds:string[],scope:{from:string;to:string;bucket:string},excludedRecordIds:string[]){
 const args=[factory,taskIds,scope.from,scope.to,excludedRecordIds];
 // The planner over-estimates the chart query on large windows and then spends seconds compiling it; these queries
 // read at most a few hundred thousand summary rows, so compiling never pays off. Local to the report transaction.
 await db.query(`SELECT set_config('jit','off',true)`);
 const base=await minuteBase(db);
 // One pass gives per-task rows, per-metric rows and the moving-only totals; the grouping flag tells them apart.
 const grouped=(await db.query(base+` SELECT GROUPING(task_id) per_metric,task_id,metric_code,unit,method_id,${minuteAggregate},
  sum(stationary_count)::int stationary,sum(moving_valid)::int moving_valid,sum(moving_passed)::int moving_passed,sum(moving_failed)::int moving_failed
  FROM base GROUP BY GROUPING SETS ((task_id,metric_code,unit,method_id),(metric_code,unit,method_id)) ORDER BY per_metric,task_id,metric_code,unit,method_id`,args)).rows;
 const strip=({per_metric,stationary,moving_valid,moving_passed,moving_failed,...row}:any)=>row;
 const taskStats=grouped.filter(r=>!r.per_metric).map(strip);
 const marks=grouped.filter(r=>r.per_metric);
 const metrics=marks.map(({task_id,...row}:any)=>strip(row));
 const timeline=(await db.query(base+` SELECT metric_code,unit,method_id,to_char(date_trunc($6,minute AT TIME ZONE 'Asia/Shanghai'),'YYYY-MM-DD HH24:MI:SS') bucket,${minuteAggregate} FROM base GROUP BY metric_code,unit,method_id,bucket ORDER BY bucket,metric_code LIMIT 10001`,[...args,scope.bucket])).rows;
 requireValue(timeline.length<=10000,'REPORT_SCOPE_TOO_LARGE','时间分组超过10000项，请缩小范围',422);
 const exceptions=(await db.query(exceptionBase()+`, ranked AS (SELECT *,row_number() OVER(PARTITION BY task_id,quality_result ORDER BY sample_time DESC,id) sequence FROM base WHERE NOT usable OR quality_result<>'PASS') SELECT id,task_id,to_char(sample_time AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS.US') sample_time,metric_code,unit,method_id,value::float8,quality_result,reason_code,data_status,receipt_status,rule_snapshot FROM ranked ORDER BY sequence,(quality_result='FAIL') DESC,sample_time DESC,id LIMIT 24`,args)).rows;
 // The watermark counts every received row, also those the report leaves out.
 const raw=(await db.query(`SELECT max(max_ingest_order)::text raw_hw,max(last_at) raw_last FROM m04.measurement_minute_rollup
  WHERE factory_id=$1 AND task_id=ANY($2::text[]) AND minute>=$3::timestamptz AND minute<$4::timestamptz`,args.slice(0,4))).rows[0];
 const lastSample=marks.reduce((m:any,r:any)=>m===null||r.last_at>m?r.last_at:m,null);
 const trace={high_watermark:raw?.raw_hw??null,last_sample:lastSample??raw?.raw_last??null};
 const stationary_repeat_count=marks.reduce((n:number,r:any)=>n+Number(r.stationary||0),0);
 const moving_only_totals={valid:marks.reduce((n:number,r:any)=>n+Number(r.moving_valid||0),0),
  passed:marks.reduce((n:number,r:any)=>n+Number(r.moving_passed||0),0),failed:marks.reduce((n:number,r:any)=>n+Number(r.moving_failed||0),0)};
 const meter_reset_count=Number((await db.query(`SELECT count(DISTINCT COALESCE(COALESCE(r.raw_payload->'raw'->'data'->>'frame_key',r.raw_payload->'data'->>'frame_key'),r.id::text))::int n
  FROM m04.measurement_record r WHERE r.factory_id=$1 AND r.task_id=ANY($2::text[]) AND r.sample_time>=$3::timestamptz AND r.sample_time<$4::timestamptz
  AND NOT (r.id = ANY($5::text[]))
  AND COALESCE(r.raw_payload->'raw'->'data'->>'position_event',r.raw_payload->'data'->>'position_event') IN ('METER_RESET','METER_ROLLBACK')`,args)).rows[0]?.n||0);
 // Charts per task stop being readable past a few thousand tasks; such reports keep the tables only.
 if(taskStats.length>SERIES_TASK_LIMIT)return {taskStats,metrics,timeline,exceptions,trace,stationary_repeat_count,meter_reset_count,moving_only_totals,taskSeries:[],series_method:'NONE_TOO_MANY_TASKS'};
 const bins=Math.max(1,Math.min(160,Math.floor(20000/Math.max(taskStats.length,1))));
 // Each minute row joins the chart slot of its first sample; per slot the first, last, lowest, highest and
 // highest over-limit samples are kept, plus the samples on both sides of every change of the limit.
 const pick=(cols:string,where:string,order:string)=>`(SELECT DISTINCT ON (task_id,metric_code,unit,method_id,slot) task_id,metric_code,unit,method_id,${cols}
   FROM slotted ${where} ORDER BY task_id,metric_code,unit,method_id,slot,${order})`;
 const sampled=(await db.query(base+`, ordered AS (SELECT *,lag(last_upper) OVER w prev_upper,lead(first_upper) OVER w next_upper
  FROM base WINDOW w AS (PARTITION BY task_id ORDER BY first_at,first_id)),
 bounds AS (SELECT task_id,min(first_at) origin,max(last_at) finish FROM base GROUP BY task_id),
 slotted AS (SELECT b.*,floor(extract(epoch from(b.first_at-o.origin))/greatest(.001,extract(epoch from(o.finish-o.origin)))*$6)::int slot
  FROM ordered b JOIN bounds o USING(task_id)),
 inside AS (SELECT i.id,i.task_id,i.metric_code,i.unit,i.method_id,i.ts,i.res,i.upper,CASE WHEN i.usable THEN i.val END val,
   CASE WHEN row_number() OVER m=1 THEN o.prev_upper ELSE lag(i.upper) OVER m END before_upper,
   CASE WHEN row_number() OVER (PARTITION BY i.task_id,i.minute ORDER BY i.ts DESC,i.id DESC)=1 THEN o.next_upper ELSE lead(i.upper) OVER m END after_upper
  FROM ordered o CROSS JOIN LATERAL (SELECT * FROM m04.measurement_rollup_input x WHERE x.factory_id=$1 AND x.task_id=o.task_id
   AND x.ts>=o.minute AND x.ts<o.minute+interval '1 minute' AND NOT (x.id = ANY($5::text[])) OFFSET 0) i
  WHERE (o.upper_nulls>0 AND o.upper_nulls<o.total) OR o.upper_min_any<>o.upper_max_any
  WINDOW m AS (PARTITION BY i.task_id,i.minute ORDER BY i.ts,i.id)),
 picked AS (
  ${pick('first_at at,first_id id,first_value value,first_result result,first_upper upper','','first_at,first_id')}
  UNION ALL ${pick('last_at,last_id,last_value,last_result,last_upper','','last_at DESC,last_id DESC')}
  UNION ALL ${pick('low_at,low_id,low_value,low_result,low_upper','WHERE low_id IS NOT NULL','low_value,low_at,low_id')}
  UNION ALL ${pick('high_at,high_id,high_value,high_result,high_upper','WHERE high_id IS NOT NULL','high_value DESC,high_at,high_id')}
  UNION ALL ${pick('fail_high_at,fail_high_id,fail_high_value,\'FAIL\',fail_high_upper','WHERE fail_high_id IS NOT NULL','fail_high_value DESC,fail_high_at,fail_high_id')}
  UNION ALL SELECT task_id,metric_code,unit,method_id,first_at,first_id,first_value,first_result,first_upper FROM ordered
   WHERE first_upper IS DISTINCT FROM prev_upper AND NOT ((upper_nulls>0 AND upper_nulls<total) OR upper_min_any<>upper_max_any)
  UNION ALL SELECT task_id,metric_code,unit,method_id,last_at,last_id,last_value,last_result,last_upper FROM ordered
   WHERE last_upper IS DISTINCT FROM next_upper AND NOT ((upper_nulls>0 AND upper_nulls<total) OR upper_min_any<>upper_max_any)
  UNION ALL SELECT task_id,metric_code,unit,method_id,ts,id,val,res,upper FROM inside
   WHERE upper IS DISTINCT FROM before_upper OR upper IS DISTINCT FROM after_upper),
 point AS (SELECT DISTINCT ON (id) * FROM picked)
 SELECT id,task_id,metric_code,unit,method_id,to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') at,
 value::float8 value,result,upper::float8 upper FROM point ORDER BY task_id,at,id`,[...args,bins])).rows;
 const series=new Map<string,any>();for(const point of sampled){let group=series.get(point.task_id);if(!group){group={task_id:point.task_id,metric_code:point.metric_code,unit:point.unit,method_id:point.method_id,points:[]};series.set(point.task_id,group);}group.points.push({id:point.id,at:point.at,value:point.value,result:point.result,...(point.upper!=null?{upper:point.upper}:{})});}
 return {taskStats,metrics,timeline,exceptions,trace,stationary_repeat_count,meter_reset_count,moving_only_totals,taskSeries:[...series.values()],series_method:'MINUTE_FIRST_MIN_MAX_LAST_V2'};
}
