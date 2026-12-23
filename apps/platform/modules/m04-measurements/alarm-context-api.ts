import type { PoolClient } from 'pg';
import { hydrateMeasurementRows } from './storage-api';

export interface AlarmFollowUpSample {
  sample_time: string;
  gap_seconds: number;
  position_m: string | null;
  value: string | null;
  unit: string;
  data_status: string;
  quality_result: string;
}

export interface AlarmSampleWindowContext {
  first_sample_time: string | null;
  last_sample_time: string | null;
  next_sample: AlarmFollowUpSample | null;
  no_task?: boolean;
  error?: boolean;
}

/**
 * M04 public read for M05 alarm detail: returns the alarm's sample time span and
 * the immediate next stored sample in the same task (without skipping invalid/unevaluated rows).
 */
export async function alarmFollowUpSample(
  db: Pick<PoolClient, 'query'>,
  factory: string,
  taskId: string | null | undefined,
  metricCode: string,
  recordIds: string[],
  fallbackTriggeredAt?: string | null
): Promise<AlarmSampleWindowContext> {
  if (!taskId || taskId === 'UNKNOWN') {
    return { first_sample_time: null, last_sample_time: null, next_sample: null, no_task: true };
  }

  let firstSampleTime: string | null = null;
  let lastSampleTime: string | null = null;

  if (recordIds.length > 0) {
    const spanRes = await db.query(
      `SELECT to_char(min(sample_time) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS first_at,
              to_char(max(sample_time) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_at
       FROM m04.measurement_record
       WHERE factory_id = $1 AND id = ANY($2::text[])`,
      [factory, recordIds]
    );
    firstSampleTime = spanRes.rows[0]?.first_at || null;
    lastSampleTime = spanRes.rows[0]?.last_at || null;
  }

  const anchorTime = lastSampleTime || fallbackTriggeredAt || null;
  if (!anchorTime) {
    return { first_sample_time: firstSampleTime, last_sample_time: lastSampleTime, next_sample: null };
  }

  const nextRes = await db.query(
    `SELECT to_char(r.sample_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sample_time,
            FLOOR(GREATEST(0, EXTRACT(EPOCH FROM (r.sample_time - $4::timestamptz))))::int AS gap_seconds,
            CASE WHEN r.position_m IS NOT NULL THEN r.position_m::text ELSE NULL END AS position_m,
            COALESCE(v.value::text, p.numeric_value::text) AS value,
            v.unit,
            v.data_status,
            e.quality_result
     FROM m04.measurement_record r
     JOIN m04.measurement_value v ON v.record_id = r.id
     JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = 1
     LEFT JOIN m04.measurement_projection p ON p.record_id = r.id
     WHERE r.factory_id = $1
       AND r.task_id = $2
       AND v.metric_code = $3
       AND r.receipt_status = 'STORED'
       AND r.sample_time > $4::timestamptz
       AND NOT (r.id = ANY($5::text[]))
     ORDER BY r.sample_time ASC, r.ingest_order ASC
     LIMIT 1`,
    [factory, taskId, metricCode, anchorTime, recordIds]
  );

  const row = nextRes.rows[0];
  return {
    first_sample_time: firstSampleTime || anchorTime,
    last_sample_time: lastSampleTime || anchorTime,
    next_sample: row
      ? {
          sample_time: row.sample_time,
          gap_seconds: Number(row.gap_seconds) || 0,
          position_m: row.position_m,
          value: row.value,
          unit: row.unit,
          data_status: row.data_status,
          quality_result: row.quality_result,
        }
      : null,
  };
}

/**
 * M04 public read for M05 alarm aggregation: returns hydrated FAIL measurement rows without exposing m04.* tables to M05.
 */
export async function readFailPointsForAlarmAggregation(
  db: Pick<PoolClient, 'query'>,
  factory: string,
  taskId?: string
): Promise<any[]> {
  const sql = `
    SELECT r.id, r.factory_id, r.device_id, r.task_id, r.position_m, r.position_segment_id,
           r.capture_sequence, r.sample_time, r.raw_payload,
           v.metric_code, v.value, p.frame_avg_value::text AS frame_avg_value, v.unit
    FROM m04.measurement_record r
    JOIN m04.measurement_value v ON v.record_id = r.id
    JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = 1
    LEFT JOIN m04.measurement_projection p ON p.record_id = r.id
    WHERE r.factory_id = $1
      AND e.quality_result = 'FAIL'
      ${taskId ? 'AND r.task_id = $2' : ''}
    ORDER BY r.device_id, r.task_id, v.metric_code, r.sample_time ASC, r.capture_sequence ASC NULLS LAST, r.id ASC
  `;
  const values = taskId ? [factory, taskId] : [factory];
  const rows = (await db.query(sql, values)).rows;
  await hydrateMeasurementRows(factory, rows, db as any);
  return rows;
}

/**
 * M04 public read for M05 alarm aggregation: returns the chronological frame/evaluation timeline for one (device_id, task_id, metric_code) group.
 */
export async function readGroupTimelineForAlarmAggregation(
  db: Pick<PoolClient, 'query'>,
  factory: string,
  deviceId: string,
  taskId: string | null,
  metricCode: string
): Promise<any[]> {
  return (
    await db.query(
      `SELECT r.id, r.position_m, r.position_segment_id, r.capture_sequence, r.sample_time,
              COALESCE(r.raw_payload->'raw'->'data'->>'frame_key', r.raw_payload->'data'->>'frame_key') AS frame_key,
              e.quality_result
       FROM m04.measurement_record r
       JOIN m04.measurement_value v ON v.record_id = r.id
       JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = 1
       WHERE r.factory_id = $1
         AND r.device_id = $2
         AND (($3::text IS NULL AND r.task_id IS NULL) OR r.task_id = $3)
         AND v.metric_code = $4
       ORDER BY r.sample_time ASC, r.capture_sequence ASC NULLS LAST, r.id ASC`,
      [factory, deviceId, taskId, metricCode]
    )
  ).rows;
}

export async function readGroupFailPointsForAlarmAggregation(
  db: Pick<PoolClient, 'query'>,
  factory: string,
  deviceId: string,
  taskId: string | null,
  metricCode: string
): Promise<any[]> {
  const rows = (
    await db.query(
      `SELECT r.id, r.factory_id, r.device_id, r.task_id, r.position_m, r.position_segment_id,
              r.capture_sequence, r.sample_time, r.raw_payload,
              v.metric_code, v.value, p.frame_avg_value::text AS frame_avg_value, v.unit
       FROM m04.measurement_record r
       JOIN m04.measurement_value v ON v.record_id = r.id
       JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = 1
       LEFT JOIN m04.measurement_projection p ON p.record_id = r.id
       WHERE r.factory_id = $1
         AND r.device_id = $2
         AND (($3::text IS NULL AND r.task_id IS NULL) OR r.task_id = $3)
         AND v.metric_code = $4
         AND e.quality_result = 'FAIL'
       ORDER BY r.sample_time ASC, r.capture_sequence ASC NULLS LAST, r.id ASC`,
      [factory, deviceId, taskId, metricCode]
    )
  ).rows;
  await hydrateMeasurementRows(factory, rows, db as any);
  return rows;
}
