import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {digest} from '../../infrastructure/canonical';

/**
 * Authoritative isolated store for simulated customer dispatch orders inside m02.command_receipt.
 * External ERP table ext_read.incoming_dispatch_order is NEVER written or deleted by simulator APIs,
 * making ERP takeover / overwrite / physical deletion mathematically impossible without any DDL migration.
 * Also provides strict digest-verified legacy recognition & single-line lazy promotion for pre-upgrade rows.
 */
export const SIM_DISPATCH_STORE_ACTOR='SIMULATED_DISPATCH_STORE';
export const LEGACY_SIM_DISPATCH_ACTORS=['SIMULATED_DISPATCH_OWNERSHIP','SIMULATED_DISPATCH'] as const;

export interface SimDispatchRecord {
 line_id:string;
 work_order_code:string;
 spool_code:string|null;
 specification_code:string|null;
 voltage_kv:string|null;
 conductor_area_mm2:string|null;
 core_count:number|null;
 cable_model:string|null;
 planned_length_m:string|null;
 op:'CREATE'|'UPDATE'|'SEED'|'DELETE';
 updated_at:string;
}

export function escapeSimLike(s:string):string{
 return s.replace(/[\\%_]/g,'\\$&');
}

function normDec(v:unknown):string|null{
 if(v===null||v===undefined||v==='')return null;
 const s=String(v).trim();
 if(!/^[+-]?\d+(\.\d+)?$/.test(s))return s;
 return s.replace(/(\.\d*?[1-9])0+$/,'$1').replace(/\.0+$/,'');
}

export function computeExtDispatchRowDigest(row:any,updatedAtIso:string):string{
 return digest({
  line_id:String(row.line_id||''),
  work_order_code:row.work_order_code===null||row.work_order_code===undefined?null:String(row.work_order_code),
  spool_code:row.spool_code===null||row.spool_code===undefined?null:String(row.spool_code),
  specification_code:row.specification_code===null||row.specification_code===undefined?null:String(row.specification_code),
  voltage_kv:normDec(row.voltage_kv),
  conductor_area_mm2:normDec(row.conductor_area_mm2),
  core_count:row.core_count===null||row.core_count===undefined?null:Number(row.core_count),
  cable_model:row.cable_model===null||row.cable_model===undefined?null:String(row.cable_model),
  planned_length_m:normDec(row.planned_length_m),
  updated_at:updatedAtIso,
 });
}

function expectedDigestFromLegacyReceipt(resp:any):string|null{
 if(!resp||typeof resp!=='object')return null;
 if(typeof resp.row_digest==='string'&&resp.row_digest.length===64)return resp.row_digest;
 const fullFields=['line_id','work_order_code','spool_code','specification_code','voltage_kv','conductor_area_mm2','core_count','cable_model','planned_length_m','updated_at'];
 if(fullFields.every(k=>k in resp)&&typeof resp.updated_at==='string'){
  return computeExtDispatchRowDigest(resp,resp.updated_at);
 }
 return null;
}

export async function appendSimDispatchStoreEvent(
 factoryId:string,
 record:SimDispatchRecord,
 db:PoolClient,
):Promise<SimDispatchRecord>{
 const ts=(await db.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS iso")).rows[0].iso as string;
 const finalRec:SimDispatchRecord={...record,updated_at:ts};
 const commandKey=`${record.line_id}:${ts}:${randomUUID().slice(0,8)}`;
 const hash=digest({factory_id:factoryId,actor_id:SIM_DISPATCH_STORE_ACTOR,command_key:commandKey,...finalRec});
 await db.query(
  'INSERT INTO m02.command_receipt(factory_id,actor_id,command_key,payload_hash,response,created_at) VALUES($1,$2,$3,$4,$5,clock_timestamp())',
  [factoryId,SIM_DISPATCH_STORE_ACTOR,commandKey,hash,JSON.stringify(finalRec)]
 );
 return finalRec;
}

export async function readSimDispatchOrderState(
 factoryId:string,
 lineId:string,
 db:PoolClient,
):Promise<{state:'ACTIVE';record:SimDispatchRecord}|{state:'DELETED';record:SimDispatchRecord}|{state:'NONE';record:null}>{
 const prefixPattern=escapeSimLike(lineId)+':%';
 const row=(await db.query(
  `SELECT response
   FROM m02.command_receipt
   WHERE factory_id=$1
     AND actor_id=$2
     AND command_key LIKE $3 ESCAPE '\\'
     AND response->>'line_id'=$4
   ORDER BY created_at DESC,command_key DESC
   LIMIT 1`,
  [factoryId,SIM_DISPATCH_STORE_ACTOR,prefixPattern,lineId]
 )).rows[0];
 if(!row?.response)return {state:'NONE',record:null};
 const rec=row.response as SimDispatchRecord;
 if(rec.op==='DELETE')return {state:'DELETED',record:rec};
 return {state:'ACTIVE',record:rec};
}

export async function readSimDispatchOrder(
 factoryId:string,
 lineId:string,
 db:PoolClient,
):Promise<SimDispatchRecord|null>{
 const st=await readSimDispatchOrderState(factoryId,lineId,db);
 return st.state==='ACTIVE'?st.record:null;
}

/**
 * Inspects ext_read.incoming_dispatch_order for lineId:
 * - isVerifiedSimOwned: true ONLY when a legacy receipt has a verifiable full-row digest matching extRow (safe for SIMULATED read/edit/delete).
 * - excludeFromRealErp: true when verified simulator-owned OR backed by an un-expired digestless legacy SIMULATED_DISPATCH receipt (so REAL never consumes legacy simulator rows).
 */
export async function inspectLegacyExtDispatchRow(
 lineId:string,
 db:PoolClient,
):Promise<{
 exists:boolean;
 extRow:any|null;
 updatedAtIso:string|null;
 isVerifiedSimOwned:boolean;
 excludeFromRealErp:boolean;
 ownerFactoryId:string|null;
 legacyOp:string|null;
}>{
 const hasExt=Boolean((await db.query("SELECT to_regclass('ext_read.incoming_dispatch_order') AS reg")).rows[0]?.reg);
 if(!hasExt)return {exists:false,extRow:null,updatedAtIso:null,isVerifiedSimOwned:false,excludeFromRealErp:false,ownerFactoryId:null,legacyOp:null};
 const ext=(await db.query(
  `SELECT *,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso
   FROM ext_read.incoming_dispatch_order WHERE line_id=$1 LIMIT 1`,
  [lineId]
 )).rows[0];
 if(!ext)return {exists:false,extRow:null,updatedAtIso:null,isVerifiedSimOwned:false,excludeFromRealErp:false,ownerFactoryId:null,legacyOp:null};

 const prefixPattern=escapeSimLike(lineId)+':%';
 const ownRows=(await db.query(
  `SELECT DISTINCT ON (factory_id) factory_id,actor_id,response,created_at
   FROM m02.command_receipt
   WHERE actor_id=ANY($1::text[]) AND command_key LIKE $2 ESCAPE '\\' AND response->>'line_id'=$3
   ORDER BY factory_id,created_at DESC,command_key DESC`,
  [[...LEGACY_SIM_DISPATCH_ACTORS],prefixPattern,lineId]
 )).rows;

 const curDigest=computeExtDispatchRowDigest(ext,ext.updated_at_iso);
 let digestlessTimestampMatch=false;
 for(const r of ownRows){
  const resp=r.response;
  if(!resp||resp.op==='DELETE')continue;
  if(resp.updated_at!==ext.updated_at_iso)continue;
  const expectedDigest=expectedDigestFromLegacyReceipt(resp);
  if(expectedDigest!==null){
   if(expectedDigest===curDigest){
    return {
     exists:true,
     extRow:ext,
     updatedAtIso:ext.updated_at_iso,
     isVerifiedSimOwned:true,
     excludeFromRealErp:true,
     ownerFactoryId:String(r.factory_id),
     legacyOp:String(resp.op||'CREATE'),
    };
   }
   continue;
  }
  digestlessTimestampMatch=true;
 }
 return {
  exists:true,
  extRow:ext,
  updatedAtIso:ext.updated_at_iso,
  isVerifiedSimOwned:false,
  excludeFromRealErp:digestlessTimestampMatch,
  ownerFactoryId:null,
  legacyOp:null,
 };
}

/**
 * Read-only query returning all digest-verified un-overwritten pre-upgrade simulator rows in ext_read.incoming_dispatch_order
 * owned by factoryId, safe inside READ ONLY transactions. Rows without a verifiable digest fail closed.
 */
export async function listLegacyOwnedExtDispatches(factoryId:string,db:PoolClient):Promise<Array<SimDispatchRecord&{raw_created_at:string}>>{
 const hasExt=Boolean((await db.query("SELECT to_regclass('ext_read.incoming_dispatch_order') AS reg")).rows[0]?.reg);
 if(!hasExt)return [];
 const rows=(await db.query(
  `WITH latest_legacy AS (
     SELECT DISTINCT ON (response->>'line_id')
       response->>'line_id' AS line_id,
       response,
       created_at AS receipt_created_at
     FROM m02.command_receipt
     WHERE factory_id=$1 AND actor_id=ANY($2::text[])
     ORDER BY response->>'line_id',created_at DESC,command_key DESC
   )
   SELECT ext.*,to_char(ext.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso,
          to_char(l.receipt_created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS raw_created_iso,
          l.response AS legacy_resp
   FROM latest_legacy l
   JOIN ext_read.incoming_dispatch_order ext ON ext.line_id=l.line_id
   WHERE COALESCE(l.response->>'op','')<>'DELETE'
     AND (l.response->>'updated_at')=to_char(ext.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  [factoryId,[...LEGACY_SIM_DISPATCH_ACTORS]]
 )).rows;

 const owned:Array<SimDispatchRecord&{raw_created_at:string}>=[];
 for(const ext of rows){
  const expectedDigest=expectedDigestFromLegacyReceipt(ext.legacy_resp);
  if(!expectedDigest)continue;
  const curDigest=computeExtDispatchRowDigest(ext,ext.updated_at_iso);
  if(expectedDigest!==curDigest)continue;
  owned.push({
   line_id:String(ext.line_id),
   work_order_code:String(ext.work_order_code||ext.line_id),
   spool_code:ext.spool_code===null||ext.spool_code===undefined?null:String(ext.spool_code),
   specification_code:ext.specification_code===null||ext.specification_code===undefined?null:String(ext.specification_code),
   voltage_kv:normDec(ext.voltage_kv),
   conductor_area_mm2:normDec(ext.conductor_area_mm2),
   core_count:ext.core_count===null||ext.core_count===undefined?1:Number(ext.core_count),
   cable_model:ext.cable_model===null||ext.cable_model===undefined?null:String(ext.cable_model),
   planned_length_m:normDec(ext.planned_length_m),
   op:ext.legacy_resp?.op==='SEED'?'SEED':'CREATE',
   updated_at:String(ext.updated_at_iso),
   raw_created_at:String(ext.raw_created_iso),
  });
 }
 return owned;
}

/**
 * Promotes ONLY the single locked lineId (never touching unlocked sibling lines!) from a digest-verified
 * pre-upgrade ext_read row into SIMULATED_DISPATCH_STORE if no store event exists yet for (factoryId, lineId).
 */
export async function promoteLegacyOwnedExtDispatchForLine(factoryId:string,lineId:string,db:PoolClient):Promise<void>{
 const storeState=await readSimDispatchOrderState(factoryId,lineId,db);
 if(storeState.state!=='NONE')return;
 const legacy=await inspectLegacyExtDispatchRow(lineId,db);
 if(!legacy.exists||!legacy.isVerifiedSimOwned||legacy.ownerFactoryId!==factoryId||!legacy.extRow)return;
 const ext=legacy.extRow;
 await appendSimDispatchStoreEvent(factoryId,{
  line_id:String(ext.line_id),
  work_order_code:String(ext.work_order_code||ext.line_id),
  spool_code:ext.spool_code===null||ext.spool_code===undefined?null:String(ext.spool_code),
  specification_code:ext.specification_code===null||ext.specification_code===undefined?null:String(ext.specification_code),
  voltage_kv:normDec(ext.voltage_kv),
  conductor_area_mm2:normDec(ext.conductor_area_mm2),
  core_count:ext.core_count===null||ext.core_count===undefined?1:Number(ext.core_count),
  cable_model:ext.cable_model===null||ext.cable_model===undefined?null:String(ext.cable_model),
  planned_length_m:normDec(ext.planned_length_m),
  op:legacy.legacyOp==='SEED'?'SEED':'CREATE',
  updated_at:'',
 },db);
}
