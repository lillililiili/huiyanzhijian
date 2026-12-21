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
export async function alarmDispositionByRecord(db:Pick<PoolClient,'query'>,factory:string,taskIds:string[],recordTask?:Map<string,string>):Promise<Map<string,string>>{
 const out=new Map<string,string>();
 if(!taskIds.length)return out;
 const rows=(await db.query(
  `SELECT handling_state,disposition,task_id,trigger_snapshot->'records' records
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
   if(prev===undefined||rank>=prevRank){out.set(id,conclusion);recordTask?.set(id,String(row.task_id));}
  }
 }
 return out;
}

/** FT01: confirmed false-alarm records per task, so the task list can say how many of its over-limit rows the reports leave out. */
export async function falseAlarmCountByTask(db:Pick<PoolClient,'query'>,factory:string,taskIds:string[]):Promise<Map<string,number>>{
 const recordTask=new Map<string,string>(),counts=new Map<string,number>();
 for(const [id,conclusion] of await alarmDispositionByRecord(db,factory,taskIds,recordTask)){
  if(conclusion!=='FALSE_ALARM')continue;
  const task=recordTask.get(id);if(task)counts.set(task,(counts.get(task)||0)+1);
 }
 return counts;
}
