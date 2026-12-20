import type {PoolClient} from 'pg';
import {ApiError, idField} from '../../infrastructure/errors';
import {currentMetricScope} from '../../infrastructure/metric-scope';
import {allow, type Actor} from '../m00-identity/api';

/** M04 查询只接收该事件实际收录的测点，不能用整项任务的超限记录代替。 */
export async function alarmMeasurementScope(
  db: Pick<PoolClient,'query'>,
  actor: Actor,
  alarmId: string,
): Promise<{task_id: string, record_ids: string[]}> {
  allow(actor, 'alarms:read', 'USER');
  idField(alarmId);
  const {rows} = await db.query(
    "SELECT task_id, metric_code, trigger_snapshot->'records' AS records FROM m05.alarm_event WHERE factory_id = $1 AND id = $2",
    [actor.factory, alarmId],
  );
  const event = rows[0];
  const metrics = currentMetricScope();
  if (!event?.task_id || (metrics && !metrics.includes(event.metric_code))) {
    throw new ApiError(404, 'RESOURCE_NOT_FOUND', '报警事件不存在');
  }
  const records: unknown[] = Array.isArray(event.records) ? event.records : [];
  const ids = records.filter((id): id is string => typeof id === 'string' && !!id.trim());
  return {task_id: event.task_id, record_ids: [...new Set(ids)]};
}
