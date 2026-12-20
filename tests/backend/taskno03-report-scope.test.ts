// TASKNO03: a task number that is too long for a task-order report is refused with a message that says so.
// Pure function, no database. Run: cd apps/platform && npx tsx --test ../../tests/backend/taskno03-report-scope.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import {reportScope} from '../../apps/platform/modules/m06-quality/report-scope';

const scope=(line_id:unknown)=>reportScope({kind:'TASK_ORDER',line_id});

test('a task number of up to 128 characters is accepted as typed (blanks around it are dropped)',()=>{
 assert.equal((scope('  M1-A-001 ') as any).line_id,'M1-A-001');
 assert.equal((scope('9'.repeat(128)) as any).line_id.length,128);
 assert.equal(scope('M1-A-001').label,'任务单 M1-A-001 · 全周期');
});

test('129 characters are refused with the limit in the message, not cut and not reported as "not filled in"',()=>{
 assert.throws(()=>scope('9'.repeat(129)),(e:any)=>e.status===400&&e.code==='REQUEST_INVALID'&&e.message==='任务单号最多 128 个字');
});

test('an empty task number or one with control characters still asks to fill it in',()=>{
 for(const bad of ['','   ',undefined,'M1\u0007A'])assert.throws(()=>scope(bad),(e:any)=>e.status===400&&e.message==='请填写任务单号');
});
