import type {PoolClient} from 'pg';
const viewQueries={
 'm04.measurement_raw':'SELECT id,task_id,raw_payload FROM m04.measurement_raw LIMIT 0',
 'm07.measurement_outbox':'SELECT id,state,payload FROM m07.measurement_outbox LIMIT 0',
 'm06.quality_report_snapshot':'SELECT id,snapshot_hash FROM m06.quality_report_snapshot LIMIT 0',
 'm06.report_approval':'SELECT id,report_id,approval_state FROM m06.report_approval LIMIT 0',
} as const;
export class DatabaseReadinessError extends Error{
 readonly code='DATABASE_SCHEMA_NOT_READY';
 constructor(readonly object:string,readonly sqlstate?:string){super('Database object unavailable: '+object+'; run approved migrations with the migration role');}
}
export class DatabaseConnectionError extends Error{
 readonly code='DATABASE_UNAVAILABLE';
 constructor(readonly sqlstate?:string){super('Database connection unavailable; verify PostgreSQL service reachability');}
}
const connectivityCodes=new Set(['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EHOSTUNREACH','ENOTFOUND','57P01','57P02','57P03','08000','08001','08003','08004','08006']);
/** Startup is read-only. Missing schema/privileges are deployment errors, never auto-DDL. */
export async function assertDatabaseViews(db:Pick<PoolClient,'query'>,names:readonly (keyof typeof viewQueries)[]=Object.keys(viewQueries) as (keyof typeof viewQueries)[]){
 for(const name of names){
  try{await db.query(viewQueries[name]);}
  catch(e:any){
   const rawCode=typeof e?.code==='string'?e.code:undefined;
   if(rawCode&&(connectivityCodes.has(rawCode)||rawCode.startsWith('08')))throw new DatabaseConnectionError(/^[0-9A-Z]{5}$/.test(rawCode)?rawCode:undefined);
   throw new DatabaseReadinessError(name,/^[0-9A-Z]{5}$/.test(rawCode||'')?rawCode:undefined);
  }
 }
}
