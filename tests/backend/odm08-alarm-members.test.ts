import test from 'node:test';
import assert from 'node:assert/strict';
import {alarmMeasurementScope} from '../../apps/platform/modules/m05-alarms/measurement-scope';
import {withMetricScope} from '../../apps/platform/infrastructure/metric-scope';

const actor = {id:'u', kind:'USER' as const, factory:'f', permissions:['alarms:read'], devices:[], environment:null};
const records = Array.from({length:15}, (_, i) => 'point-' + i);
const event = {task_id:'task', metric_code:'WIRE_GAP', records};

function database(rows:unknown[]) {
  return {query: async (sql:string, args:string[]) => {
    assert.match(sql, /factory_id\s*=\s*\$1\s+AND\s+id\s*=\s*\$2/i);
    assert.deepEqual(args, [actor.factory,'ALR-event']);
    return {rows};
  }} as unknown as Parameters<typeof alarmMeasurementScope>[0];
}

test('a closed alarm exposes only its 15 event members, never later task failures', async () => {
  const scope = await alarmMeasurementScope(database([event]), actor, 'ALR-event');
  assert.deepEqual(scope, {task_id:'task', record_ids:records});
  const empty = await alarmMeasurementScope(database([{...event, records:null}]), actor, 'ALR-event');
  assert.deepEqual(empty.record_ids, []);
});

test('alarm scope requires permission, factory membership and the active metric', async () => {
  const get = () => alarmMeasurementScope(database([event]), actor, 'ALR-event');
  await assert.rejects(alarmMeasurementScope(database([event]), {...actor, permissions:[]}, 'ALR-event'), {status:403});
  await assert.rejects(alarmMeasurementScope(database([]), actor, 'ALR-event'), {status:404});
  await assert.rejects(withMetricScope(['OVALITY'], get), {status:404});
  assert.deepEqual((await withMetricScope(['WIRE_GAP'], get)).record_ids, records);
});
