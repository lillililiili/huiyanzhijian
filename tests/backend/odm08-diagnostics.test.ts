import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {pool} from '../../apps/platform/infrastructure/db';
import {withMetricScope} from '../../apps/platform/infrastructure/metric-scope';
import {diagnostics} from '../../apps/platform/modules/m04-measurements/diagnostics';

test('ODM08 diagnostics restrict both counts and receipts, resolve a rejected conflict from its original measurement',
 {skip:process.env.ODM08_TEST!=='yes'},async()=>{
 const db=await pool.connect(),factory='QA-'+randomUUID(),batch=randomUUID(),req=randomUUID();
 const actor:any={kind:'USER',factory,permissions:['logs:read']};
 try{
  await db.query('BEGIN');
  await db.query("INSERT INTO m04.ingestion_batch(id,request_id,source_batch_id,factory_id,credential_id,total,stored,rejected,state) VALUES($1,$2,$3,$4,'qa',2,1,1,'COMPLETED')",[batch,req,randomUUID(),factory]);
  for(const [index,metric] of ['WIRE_GAP','SHIELD_OVERLAP_RATE'].entries()){
   const id=randomUUID();
   await db.query('INSERT INTO m04.measurement_record (id,factory_id,device_id,source_record_key,capture_session_id,capture_sequence,task_id,sample_kind,sample_time,time_source,position_quality,source_type,data_environment,data_status,receipt_status,raw_payload,payload_hash,schema_version) '+
    "VALUES($1,$2,$3,$1,$1,1,$4,'NEW_SAMPLE',now(),'SIMULATOR','UNKNOWN','SIMULATOR','SIMULATED','VALID','STORED','{}',repeat('a',64),'1.0')",[id,factory,'device-'+index,'task-'+index]);
   await db.query("INSERT INTO m04.measurement_value(record_id,metric_code,value,unit,data_status,source_quality_result,method_id,window_definition) VALUES($1,$2,3,$3,'VALID','NOT_EVALUATED','QA','{}')",[id,metric,index?'%':'mm']);
   await db.query("INSERT INTO m04.ingestion_item(batch_id,input_index,source_id,stored_id,receipt_status,error_code,payload_hash) VALUES($1,$2,$3,$4,$5,$6,repeat('b',64))",
    [batch,index,id,index?id:null,index?'STORED':'REJECTED',index?null:'RECORD_PAYLOAD_CONFLICT']);
   if(!index)await db.query("INSERT INTO m04.ingestion_conflict(id,factory_id,device_id,source_id,original_record_id,conflicting_hash,request_id,reason_code) VALUES($1,$2,'device-0',$3,$3,repeat('b',64),$4,'RECORD_PAYLOAD_CONFLICT')",[randomUUID(),factory,id,req]);
  }
  const read=(scope:string[]|null,query:Record<string,string>={})=>withMetricScope(scope,()=>diagnostics(actor,{id:batch,...query},db));
  const visible=await read(['WIRE_GAP']);
  assert.equal(visible.total,1);assert.equal(visible.items[0].total,1);assert.equal(visible.items[0].stored,0);
  assert.equal(visible.items[0].rejected,1);assert.equal(visible.receipts.length,1);
  assert.equal(visible.receipts[0].device_id,'device-0');assert.equal(visible.receipts[0].task_id,'task-0');
  assert.equal(visible.receipts[0].stored_id,null);
  assert.equal((await read(['WIRE_GAP'],{device_id:'device-1'})).total,0);
  assert.equal((await read(['OVALITY'])).total,0);
  assert.equal((await read(null)).receipts.length,2);
  assert.equal((await read(null,{task_id:'task-0'})).receipts.length,1);
 }finally{await db.query('ROLLBACK');db.release();await pool.end();}
});
