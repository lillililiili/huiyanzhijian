import type {PoolClient} from 'pg';
import {repeatExecutions, type RepeatExecution} from '../m02-tasks/reinspection-api';
import {meterEvidence, type MeterComparison} from '../m04-measurements/reinspection-api';
import {compareAlarmPoints, type ReinspectionResult} from '../m06-quality/reinspection';

type Progress = Pick<RepeatExecution,'task_id'|'round'|'started_at'|'ended_at'> & ReinspectionResult;
interface AlarmReference {
  id:string;
  task_id:string|null;
  device_id:string;
  spool_id:string|null;
  work_order_id:string|null;
  alarm_type:string;
  metric_code:string;
  sample_count:number;
  start_position_m:string|null;
  end_position_m:string|null;
  handling_state:string;
  reinspection_at_close?: Progress[]|null;
}

/** Batch read through the owning modules. The list needs only the latest round;
 * details and the closure snapshot retain every subsequent round separately. */
export async function alarmReinspections(
  db:Pick<PoolClient,'query'>, factory:string, alarms:AlarmReference[], latestOnly=false
) {
  const histories=new Map<string,Progress[]>();
  const byTask=new Map<string,AlarmReference[]>();
  for (const alarm of alarms) {
    if (alarm.handling_state==='REVIEWED') {
      if (alarm.reinspection_at_close?.length) histories.set(alarm.id,alarm.reinspection_at_close);
      continue;
    }
    if (!alarm.task_id || !alarm.spool_id || !alarm.work_order_id || alarm.alarm_type!=='QUALITY') continue;
    const group=byTask.get(alarm.task_id)??[];
    group.push(alarm);
    byTask.set(alarm.task_id,group);
  }
  const executions=await repeatExecutions(db,factory,[...byTask.keys()],latestOnly);
  const links:{alarm:AlarmReference;run:RepeatExecution}[]=[];
  const requests:MeterComparison[]=[];
  for (const run of executions) {
    for (const alarm of byTask.get(run.original_id)??[]) {
      if (alarm.spool_id!==run.spool_id || alarm.work_order_id!==run.work_order_id ||
          alarm.metric_code!==run.metric_code || alarm.device_id!==run.device_id) continue;
      const key=links.push({alarm,run})-1;
      if (run.state==='ENDED' && alarm.start_position_m!=null && alarm.end_position_m!=null) {
        requests.push({key,original:run.original_id,repeat:run.task_id,metric:run.metric_code,
          lo:alarm.start_position_m,hi:alarm.end_position_m});
      }
    }
  }
  const evidence=await meterEvidence(db,factory,requests);
  links.forEach(({alarm,run},key)=>{
    const {task_id,round,started_at,ended_at}=run;
    const history=histories.get(alarm.id)??[];
    history.push({task_id,round,started_at,ended_at,
      ...compareAlarmPoints(run.state,alarm.sample_count,evidence.get(key))});
    histories.set(alarm.id,history);
  });
  return histories;
}
