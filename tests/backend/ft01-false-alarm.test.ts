import test from 'node:test';
import assert from 'node:assert/strict';
import {falseAlarmCountByTask} from '../../apps/platform/modules/m05-alarms/reporting-api';

// FT01 (rose 2026-12-21): the task list says how many of a task's over-limit rows were closed as false alarms.
test('FT01 false alarms are counted per task, only for closed alarms, and a stronger conclusion wins',async()=>{
 const rows=[
  {handling_state:'REVIEWED',disposition:'FALSE_ALARM',task_id:'t1',records:['r1','r2']},
  {handling_state:'REVIEWED',disposition:'REWORK',task_id:'t1',records:['r2','r3']},
  {handling_state:'HANDLED',disposition:'FALSE_ALARM',task_id:'t2',records:['r4']},
  {handling_state:'REVIEWED',disposition:'FALSE_ALARM',task_id:'t2',records:['r5']},
 ];
 const db={query:async()=>({rows})} as any;
 const counts=await falseAlarmCountByTask(db,'factory-local',['t1','t2']);
 assert.equal(counts.get('t1'),1,'r2 also sits in a REWORK alarm, so only r1 counts');
 assert.equal(counts.get('t2'),1,'an alarm that is not closed does not count');
 assert.equal((await falseAlarmCountByTask(db,'factory-local',[])).size,0);
});
