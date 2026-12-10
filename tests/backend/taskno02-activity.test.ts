// TASKNO02 item 15: "late data" is about when a sample arrived, not about when somebody looks at it.
// Pure function, no database. Run: cd apps/platform && npx tsx --test ../../tests/backend/taskno02-activity.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import {taskActivity} from '../../apps/platform/composition/activity';

const at='2026-12-10T08:01:00Z',task={state:'RUNNING'};
const sampling=(received:string,sampled:string)=>taskActivity(task,{online:true},{received_at:received,sample_time:sampled,data_status:'VALID'},at).sampling;

test('data that arrives on time stays "recent" for the whole 30 s window',()=>{
 // collector polls every 10 s: the newest row is up to 10 s old when it arrives
 assert.equal(sampling('2026-12-10T08:00:59Z','2026-12-10T08:00:49Z'),'RECENT_DATA');
 // same row looked at 29 s after it arrived (sample is 39 s old): still on time, not late
 assert.equal(sampling('2026-12-10T08:00:31Z','2026-12-10T08:00:21Z'),'RECENT_DATA');
 // lag of exactly the window is still on time
 assert.equal(sampling('2026-12-10T08:00:59Z','2026-12-10T08:00:29Z'),'RECENT_DATA');
});

test('a sample taken long before it arrived is late data',()=>{
 assert.equal(sampling('2026-12-10T08:00:59Z','2026-12-10T08:00:28Z'),'DELAYED_DATA');
 assert.equal(sampling('2026-12-10T08:00:59Z','2026-12-10T07:30:00Z'),'DELAYED_DATA');
});

test('nothing received for more than 30 s is "no recent data", late or not',()=>{
 assert.equal(sampling('2026-12-10T08:00:29Z','2026-12-10T08:00:28Z'),'NO_RECENT_DATA');
 assert.equal(sampling('2026-12-10T08:00:29Z','2026-12-10T07:00:00Z'),'NO_RECENT_DATA');
});

test('no data and broken clocks keep their own states',()=>{
 assert.equal(taskActivity(task,null,null,at).sampling,'NO_DATA');
 assert.equal(sampling('2026-12-10T08:00:59Z','2026-12-10T08:02:00Z'),'CLOCK_UNVERIFIED');
 assert.equal(sampling('invalid','invalid'),'CLOCK_UNVERIFIED');
});
