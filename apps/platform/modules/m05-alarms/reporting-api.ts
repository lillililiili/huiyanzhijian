import type {PoolClient} from 'pg';

const DISPOSITION_PRIORITY:Record<string,number>={
 FALSE_ALARM:0,
 UNSPECIFIED:1,
 OTHER:2,
 CONCESSION:3,
 REWORK:4,
};

/**
 * M05 public read for M06 reports (ALM02 / ALM04):
 * - Only fully closed ('REVIEWED') alarms with disposition='FALSE_ALARM' qualify as confirmed false alarms for report auto-exclusion.
 * - Legacy 'HANDLED' (unclosed pending review) alarms without final closure cannot auto-exclude FAIL points as false alarms.
 * - Deterministic ordering + explicit priority ensures multi-alarm ties never depend on physical row scan order.
 */
export async function alarmDispositionByRecord(db:Pick<PoolClient,'query'>,factory:string,taskIds:string[]):Promise<Map<string,string>>{
 const out=new Map<string,string>();
 if(!taskIds.length)return out;
 const rows=(await db.query(
  `SELECT handling_state,disposition,trigger_snapshot->'records' records
   FROM m05.alarm_event
   WHERE factory_id=$1 AND task_id=ANY($2::text[]) AND handling_state IN('HANDLED','REVIEWED')
   ORDER BY updated_at ASC, id ASC`,
  [factory,taskIds])).rows;
 for(const row of rows){
  const rawDisp=row.disposition||'UNSPECIFIED';
  if(row.handling_state!=='REVIEWED'&&rawDisp==='FALSE_ALARM')continue;
  const conclusion=row.handling_state==='REVIEWED'?rawDisp:(rawDisp==='FALSE_ALARM'?'UNSPECIFIED':rawDisp);
  const rank=DISPOSITION_PRIORITY[conclusion]??1;
  for(const rawId of Array.isArray(row.records)?row.records:[]){
   const id=String(rawId);
   const prev=out.get(id);
   const prevRank=prev!==undefined?(DISPOSITION_PRIORITY[prev]??1):-1;
   if(prev===undefined||rank>=prevRank)out.set(id,conclusion);
  }
 }
 return out;
}
