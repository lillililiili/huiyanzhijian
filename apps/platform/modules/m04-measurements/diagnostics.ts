import type {PoolClient} from 'pg';
import {transaction,timestamp} from '../../infrastructure/db';
import {allow,type Actor} from '../m00-identity/api';
import {pageQuery} from '../../infrastructure/admin-query';
import {requireValue} from '../../infrastructure/errors';
import {currentDeviceMetricScope} from '../../infrastructure/metric-scope';

export async function diagnostics(actor:Actor,q:Record<string,string>,tx?:Pick<PoolClient,'query'>){
 allow(actor,'logs:read','USER');
 const {page,limit}=pageQuery(q,['from','to','request_id','state','id','task_id','device_id']);
 if(q.state)requireValue(['PROCESSING','COMPLETED'].includes(q.state));
 const metrics=currentDeviceMetricScope();
 const scoped=Boolean(metrics||q.task_id||q.device_id);
 const args:unknown[]=[actor.factory],where=['b.factory_id=$1'];
 for(const key of ['request_id','state','id']){
  if(q[key])where.push(`b.${key}::text=$${args.push(q[key])}`);
 }
 for(const key of ['from','to']){
  if(q[key])where.push(`b.received_at${key==='from'?'>=':'<'}$${args.push(q[key])}::timestamptz`);
 }

 // A rejected write has no stored_id. Only its exact conflict may identify
 // the original record. Never mark the rejected attempt as stored.
 const join=`FROM m04.ingestion_item i
   LEFT JOIN m04.measurement_record r ON r.factory_id=b.factory_id AND r.id=COALESCE(i.stored_id,
    CASE WHEN i.error_code='RECORD_PAYLOAD_CONFLICT' THEN (
     SELECT c.original_record_id FROM m04.ingestion_conflict c
     WHERE c.factory_id=b.factory_id AND c.request_id=b.request_id AND c.source_id=i.source_id
       AND c.conflicting_hash=i.payload_hash AND c.reason_code=i.error_code LIMIT 1
    ) END)
   ${metrics?'JOIN m04.measurement_value v ON v.record_id=r.id':''}
   WHERE i.batch_id=b.id`;
 const match=[join];
 if(metrics)match.push(`AND v.metric_code=ANY($${args.push(metrics)}::text[])`);
 if(q.device_id)match.push(`AND r.device_id=$${args.push(q.device_id)}`);
 if(q.task_id)match.push(`AND r.task_id=$${args.push(q.task_id)}`);
 const receipts=match.join('\n');
 if(scoped)where.push(`EXISTS(SELECT 1 ${receipts})`);
 const predicate=where.join(' AND ');
 const read=async(db:Pick<PoolClient,'query'>)=>{
  const total=(await db.query(`SELECT count(*)::int AS n FROM m04.ingestion_batch b WHERE ${predicate}`,args)).rows[0].n;
  const rows=await db.query(`SELECT id,request_id,source_batch_id,state,total,stored,duplicate,quarantined,rejected,
    ${timestamp('received_at')} AS received_at FROM m04.ingestion_batch b WHERE ${predicate}
    ORDER BY b.received_at DESC,b.id DESC LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,limit,(page-1)*limit]);
  let items=rows.rows;
  // Limit the filtered breakdown to this page. Mixed batches must not expose
  // counts for hidden metrics, even in the batch header.
  if(scoped&&items.length){
   const counts=await db.query(`SELECT b.id, s.* FROM m04.ingestion_batch b CROSS JOIN LATERAL (
     SELECT count(*)::int total,
      count(*) FILTER(WHERE i.receipt_status='STORED')::int stored,
      count(*) FILTER(WHERE i.receipt_status='DUPLICATE')::int duplicate,
      count(*) FILTER(WHERE i.receipt_status='QUARANTINED')::int quarantined,
      count(*) FILTER(WHERE i.receipt_status='REJECTED')::int rejected ${receipts}
    ) s WHERE ${predicate} AND b.id=ANY($${args.length+1}::uuid[])`,[...args,items.map(r=>r.id)]);
   const byId=new Map(counts.rows.map(row=>[row.id,row]));
   items=items.map(row=>({...row,...byId.get(row.id)}));
  }
  const details=q.id&&items.length?(await db.query(`SELECT s.* FROM m04.ingestion_batch b CROSS JOIN LATERAL (
    SELECT i.input_index,i.source_id,i.receipt_status,i.error_code,i.field_errors,i.stored_id,r.task_id,r.device_id
    ${receipts}) s WHERE ${predicate} ORDER BY s.input_index`,args)).rows:[];
  return {items,total,page,limit,receipts:details};
 };
 if(tx)return read(tx);
 return transaction(async db=>{
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  return read(db);
 });
}

