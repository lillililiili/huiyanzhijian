import type {PoolClient} from 'pg';
import {transaction,timestamp} from '../../infrastructure/db';
import {allow,type Actor} from '../m00-identity/api';
import {pageQuery} from '../../infrastructure/admin-query';
import {requireValue} from '../../infrastructure/errors';
import {currentDeviceMetricScope} from '../../infrastructure/metric-scope';

export async function diagnostics(actor:Actor,q:Record<string,string>,tx?:Pick<PoolClient,'query'>){
 allow(actor,'logs:read','USER');
 const {page,limit}=pageQuery(q,['from','to','request_id','state','id','task_id','device_id','has_anomalies']);
 if(q.state)requireValue(['PROCESSING','COMPLETED'].includes(q.state));
 if(q.has_anomalies)requireValue(['true','false'].includes(q.has_anomalies));
 const metrics=currentDeviceMetricScope();
 const scoped=Boolean(metrics||q.task_id||q.device_id);
 const args:unknown[]=[actor.factory],where=['b.factory_id=$1'];
 for(const key of ['request_id','state','id']){
  if(q[key])where.push(`b.${key}::text=$${args.push(q[key])}`);
 }
 for(const key of ['from','to']){
  if(q[key])where.push(`b.received_at${key==='from'?'>=':'<'}$${args.push(q[key])}::timestamptz`);
 }

 // A rejected write has no stored_id. Resolve conflicts from ingestion_conflict,
 // retry-recovered STORED records arriving at/after batch received_at on the same device,
 // and unstored rejections from persisted _meta envelope without marking i.stored_id non-null.
 // Split into indexed direct lookup + gated LATERAL fallbacks so PostgreSQL never hashes
 // the entire measurement_record table per batch.
 const metaObj=`(CASE WHEN jsonb_typeof(i.field_errors)='array' AND jsonb_array_length(i.field_errors)>0 AND (i.field_errors->-1->>'_meta')='true' THEN i.field_errors->-1 END)`;
 const cleanFieldErrors=`(CASE WHEN jsonb_typeof(i.field_errors)='array' THEN COALESCE((SELECT jsonb_agg(elem) FROM jsonb_array_elements(i.field_errors) elem WHERE COALESCE(elem->>'_meta','')<>'true'),'[]'::jsonb) ELSE i.field_errors END)`;
 const resolvedId=`COALESCE(r_direct.id,r_conf.id,r_retry.id)`;
 const resolvedDevice=`COALESCE(r_direct.device_id,r_conf.device_id,r_retry.device_id)`;
 const resolvedTask=`COALESCE(r_direct.task_id,r_conf.task_id,r_retry.task_id)`;
 const resolvedStatus=`COALESCE(r_direct.receipt_status,r_conf.receipt_status,r_retry.receipt_status)`;
 const join=`FROM m04.ingestion_item i
   LEFT JOIN m04.measurement_record r_direct ON r_direct.id=i.stored_id AND r_direct.factory_id=b.factory_id
   LEFT JOIN LATERAL (
    SELECT r_c.id,r_c.device_id,r_c.task_id,r_c.receipt_status
    FROM m04.ingestion_conflict c
    JOIN m04.measurement_record r_c ON r_c.id=c.original_record_id AND r_c.factory_id=b.factory_id
    WHERE i.stored_id IS NULL AND i.error_code='RECORD_PAYLOAD_CONFLICT'
      AND c.factory_id=b.factory_id AND c.request_id=b.request_id AND c.source_id=i.source_id
      AND c.conflicting_hash=i.payload_hash AND c.reason_code=i.error_code
    LIMIT 1
   ) r_conf ON true
   LEFT JOIN LATERAL (
    SELECT r2.id,r2.device_id,r2.task_id,r2.receipt_status
    FROM m04.measurement_record r2
    WHERE i.stored_id IS NULL AND COALESCE(i.error_code,'')<>'RECORD_PAYLOAD_CONFLICT'
      AND i.receipt_status='REJECTED' AND i.payload_hash IS NOT NULL
      AND r2.factory_id=b.factory_id AND r2.source_record_key=i.source_id AND r2.payload_hash=i.payload_hash
      AND r2.receipt_status='STORED' AND r2.received_at>=b.received_at
      AND (${metaObj}->>'device_id' IS NULL OR r2.device_id=${metaObj}->>'device_id')
    ORDER BY r2.received_at ASC LIMIT 1
   ) r_retry ON true
   ${metrics?`LEFT JOIN m04.measurement_value v ON v.record_id=${resolvedId}`:''}
   WHERE i.batch_id=b.id`;
 const match=[join];
 if(metrics)match.push(`AND COALESCE(v.metric_code,${metaObj}->>'metric_code')=ANY($${args.push(metrics)}::text[])`);
 if(q.device_id)match.push(`AND COALESCE(${resolvedDevice},${metaObj}->>'device_id')=$${args.push(q.device_id)}`);
 if(q.task_id)match.push(`AND COALESCE(${resolvedTask},${metaObj}->>'task_id')=$${args.push(q.task_id)}`);
 const receipts=match.join('\n');
 if(scoped)where.push(`EXISTS(SELECT 1 ${receipts})`);
 const basePredicate=where.join(' AND ');
 const anomalyFilterClause=q.has_anomalies==='true'
  ?(scoped?`(b.quarantined>0 OR b.rejected>0) AND EXISTS(SELECT 1 ${receipts} AND i.receipt_status IN ('QUARANTINED','REJECTED'))`:'(b.quarantined>0 OR b.rejected>0)')
  :q.has_anomalies==='false'
   ?(scoped?`NOT EXISTS(SELECT 1 ${receipts} AND i.receipt_status IN ('QUARANTINED','REJECTED'))`:'(b.quarantined=0 AND b.rejected=0)')
   :'';
 const predicate=anomalyFilterClause?`${basePredicate} AND ${anomalyFilterClause}`:basePredicate;
 const read=async(db:Pick<PoolClient,'query'>)=>{
  await db.query(`SELECT set_config('jit','off',true), set_config('statement_timeout','30000',true)`);
  const total=(await db.query(`SELECT count(*)::int AS n FROM m04.ingestion_batch b WHERE ${predicate}`,args)).rows[0].n;
  const rows=await db.query(`SELECT id,request_id,source_batch_id,state,total,stored,duplicate,quarantined,rejected,
    ${timestamp('received_at')} AS received_at FROM m04.ingestion_batch b WHERE ${predicate}
    ORDER BY b.received_at DESC,b.id DESC LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,limit,(page-1)*limit]);
  let items=rows.rows;
  // Limit the filtered breakdown to this page. Mixed batches must not expose
  // counts for hidden metrics, even in the batch header.
  if(items.length){
   const counts=await db.query(`SELECT b.id, s.* FROM m04.ingestion_batch b CROSS JOIN LATERAL (
     SELECT count(*)::int total,
      count(*) FILTER(WHERE i.receipt_status='STORED')::int stored,
      count(*) FILTER(WHERE i.receipt_status='DUPLICATE')::int duplicate,
      count(*) FILTER(WHERE i.receipt_status='QUARANTINED')::int quarantined,
      count(*) FILTER(WHERE i.receipt_status='REJECTED')::int rejected,
      count(*) FILTER(WHERE i.receipt_status='REJECTED' AND i.stored_id IS NULL AND ${resolvedId} IS NOT NULL AND ${resolvedStatus}='STORED' AND COALESCE(i.error_code,'')<>'RECORD_PAYLOAD_CONFLICT')::int recovered_rejected,
      count(*) FILTER(WHERE i.receipt_status='REJECTED' AND ${resolvedId} IS NULL AND COALESCE((${metaObj}->>'retryable')::boolean,false))::int pending_retry_rejected
      ${receipts}
    ) s WHERE ${predicate} AND b.id=ANY($${args.length+1}::uuid[])`,[...args,items.map(r=>r.id)]);
   const byId=new Map(counts.rows.map(row=>[row.id,row]));
   items=items.map(row=>({...row,...byId.get(row.id)}));
  }
  const summaryRes=await db.query(
   `SELECT
     count(DISTINCT b.id) FILTER(WHERE it.receipt_status IN ('QUARANTINED','REJECTED'))::int AS anomaly_batches,
     count(*) FILTER(WHERE it.receipt_status='QUARANTINED')::int AS quarantined_total,
     count(*) FILTER(WHERE it.receipt_status='REJECTED')::int AS rejected_total,
     count(*) FILTER(WHERE it.receipt_status='REJECTED' AND it.stored_id IS NULL AND it.resolved_record_id IS NOT NULL AND it.resolved_status='STORED' AND COALESCE(it.error_code,'')<>'RECORD_PAYLOAD_CONFLICT')::int AS recovered_total,
     count(*) FILTER(WHERE it.receipt_status='REJECTED' AND it.resolved_record_id IS NULL AND it.is_retryable)::int AS pending_retry_total
    FROM m04.ingestion_batch b
    CROSS JOIN LATERAL (
     SELECT i.receipt_status,i.stored_id,i.error_code,${resolvedId} AS resolved_record_id,${resolvedStatus} AS resolved_status,
      COALESCE((${metaObj}->>'retryable')::boolean,false) AS is_retryable
     ${receipts} AND i.receipt_status IN ('QUARANTINED','REJECTED')
    ) it
    WHERE ${basePredicate} AND (b.quarantined>0 OR b.rejected>0)`,
   args
  );
  const anomaly_summary=summaryRes.rows[0]||{anomaly_batches:0,quarantined_total:0,rejected_total:0,recovered_total:0,pending_retry_total:0};
  const details=q.id&&items.length?(await db.query(`SELECT s.* FROM m04.ingestion_batch b CROSS JOIN LATERAL (
    SELECT i.input_index,i.source_id,i.receipt_status,i.error_code,
     ${cleanFieldErrors} AS field_errors,
     i.stored_id,
     COALESCE(${resolvedTask},${metaObj}->>'task_id') AS task_id,
     COALESCE(${resolvedDevice},${metaObj}->>'device_id') AS device_id,
     (i.receipt_status='REJECTED' AND i.stored_id IS NULL AND ${resolvedId} IS NOT NULL AND ${resolvedStatus}='STORED' AND COALESCE(i.error_code,'')<>'RECORD_PAYLOAD_CONFLICT') AS recovered_later,
     CASE WHEN i.receipt_status='REJECTED' AND i.stored_id IS NULL AND ${resolvedStatus}='STORED' AND COALESCE(i.error_code,'')<>'RECORD_PAYLOAD_CONFLICT' THEN ${resolvedId} ELSE NULL END AS recovered_stored_id,
     COALESCE((${metaObj}->>'retryable')::boolean,false) AS retryable
    ${receipts}) s WHERE ${predicate} ORDER BY s.input_index`,args)).rows:[];
  return {items,total,page,limit,receipts:details,anomaly_summary};
 };
 if(tx)return read(tx);
 return transaction(async db=>{
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  return read(db);
 });
}

