import type {PoolClient} from 'pg';

/**
 * M05 public read for M06 reports (ALM02): which over-limit records belong to a closed alarm,
 * and with which handling conclusion. Records that are in no closed alarm count as unhandled.
 */
export async function alarmDispositionByRecord(db:Pick<PoolClient,'query'>,factory:string,taskIds:string[]):Promise<Map<string,string>>{
 const out=new Map<string,string>();
 if(!taskIds.length)return out;
 const rows=(await db.query(
  `SELECT handling_state,disposition,trigger_snapshot->'records' records
   FROM m05.alarm_event WHERE factory_id=$1 AND task_id=ANY($2::text[]) AND handling_state IN('HANDLED','REVIEWED')`,
  [factory,taskIds])).rows;
 for(const row of rows){
  // 旧版报警没有结论：已结案但未选结论的记为“已处理”（OTHER 之外单列）。
  const conclusion=row.disposition||'UNSPECIFIED';
  for(const id of Array.isArray(row.records)?row.records:[])out.set(String(id),conclusion);
 }
 return out;
}
