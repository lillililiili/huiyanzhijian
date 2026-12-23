import type { PoolClient } from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { pool, transaction } from '../../infrastructure/db';
import { ApiError, requireValue } from '../../infrastructure/errors';
import type { Actor } from '../m00-identity/api';
import { allow, IdentityApi } from '../m00-identity/api';
import { currentMetricScope } from '../../infrastructure/metric-scope';
import { readTaskAttributionsForAlarms } from '../m02-tasks/reporting-api';
import { alarmReinspections } from './reinspection';
import {
  alarmFollowUpSample,
  readFailPointsForAlarmAggregation,
  readGroupFailPointsForAlarmAggregation,
  readGroupTimelineForAlarmAggregation,
} from '../m04-measurements/alarm-context-api';

export type AlarmBusinessStatus = 'TRIGGERED' | 'ACKNOWLEDGED' | 'HANDLED' | 'VERIFIED_CLOSED';
export type AlarmDbHandlingState = 'PENDING' | 'PROCESSING' | 'HANDLED' | 'REVIEWED';

export function mapDbToBusinessStatus(dbState: AlarmDbHandlingState): AlarmBusinessStatus {
  switch (dbState) {
    case 'PENDING':
      return 'TRIGGERED';
    case 'PROCESSING':
      return 'ACKNOWLEDGED';
    case 'HANDLED':
      return 'HANDLED';
    case 'REVIEWED':
      return 'VERIFIED_CLOSED';
    default:
      return 'TRIGGERED';
  }
}

export function mapBusinessToDbStatus(status?: string): AlarmDbHandlingState | undefined {
  if (!status) return undefined;
  const s = status.toUpperCase();
  if (s === 'TRIGGERED' || s === 'PENDING') return 'PENDING';
  if (s === 'ACKNOWLEDGED' || s === 'PROCESSING') return 'PROCESSING';
  if (s === 'HANDLED') return 'HANDLED';
  if (s === 'VERIFIED_CLOSED' || s === 'REVIEWED' || s === 'CLOSED') return 'REVIEWED';
  return undefined;
}

export interface AlarmFilter {
  status?: string;
  handling_state?: AlarmDbHandlingState;
  lifecycle?: 'ACTIVE' | 'RECOVERED';
  metric?: string;
  metric_code?: string;
  device_id?: string;
  task_id?: string;
  severity?: string;
  limit?: number;
  after_id?: string;
}

export const ALARM_DISPOSITIONS = ['FALSE_ALARM', 'REWORK', 'CONCESSION', 'OTHER'] as const;
export type AlarmDisposition = typeof ALARM_DISPOSITIONS[number];

export interface HandleAlarmDto {
  disposition: AlarmDisposition;
  opinion?: string;
  action_plan?: string;
  evidence_refs?: Array<{ name: string; url: string }>;
}

export interface CloseAlarmDto {
  approved?: boolean;
  opinion: string;
  evidence_refs?: Array<{ name: string; url: string }>;
}

export interface ReviewAlarmDto {
  approved: boolean;
  opinion: string;
}

export const DISPOSITION_LABELS: Record<string, string> = {
  FALSE_ALARM: '误报',
  REWORK: '现场已处理',
  CONCESSION: '让步接收',
  OTHER: '其他',
};

type Cluster = {
  deviceId: string;
  taskId: string;
  spoolId: string;
  workOrderId: string;
  metricCode: string;
  unit: string;
  startPos: Decimal | null;
  endPos: Decimal | null;
  peakValue: Decimal;
  peakRecordId: string | null;
  firstSampleTime: Date;
  lastSampleTime: Date;
  sampleCount: number;
  records: string[];
};

/** 下限型指标（搭盖率、护套厚度）峰值取最小实测值，其余取最大值。 */
function isLowerBoundMetric(metricCode: string): boolean {
  return metricCode === 'SHIELD_OVERLAP_RATE' || metricCode === 'SHEATH_THICKNESS';
}

/** 已处理完（含旧版“待主管复核”）的报警视为结案，不再并入新的超限点。 */
export function isClosedAlarm(row: { handling_state?: string }): boolean {
  return row.handling_state === 'HANDLED' || row.handling_state === 'REVIEWED';
}

function snapshotRecords(row: any): string[] {
  const snap = row?.trigger_snapshot && typeof row.trigger_snapshot === 'object' ? row.trigger_snapshot : {};
  return Array.isArray(snap.records) ? snap.records.map(String) : [];
}

function alarmPointValue(metricCode: string, pt: any) {
  return metricCode === 'WIRE_GAP' && pt?.frame_avg_value != null ? pt.frame_avg_value : pt?.value;
}

/** 用一组超限点重新计算区段、峰值与时间（用于结案后新开的报警）。 */
function clusterFromPoints(base: Cluster, points: any[]): Cluster {
  let startPos: Decimal | null = null;
  let endPos: Decimal | null = null;
  let peak: Decimal | null = null;
  let peakRecordId: string | null = null;
  let first: Date | null = null;
  let last: Date | null = null;
  for (const pt of points) {
    const rawMetricVal = alarmPointValue(base.metricCode, pt);
    const value = new Decimal(String(rawMetricVal));
    const pos = pt.position_m !== null && pt.position_m !== undefined ? new Decimal(String(pt.position_m)) : null;
    const at = new Date(pt.sample_time);
    if (pos !== null) {
      if (startPos === null || pos.lt(startPos)) startPos = pos;
      if (endPos === null || pos.gt(endPos)) endPos = pos;
    }
    if (peak === null || (isLowerBoundMetric(base.metricCode) ? value.lt(peak) : value.gt(peak))) {
      peak = value;
      peakRecordId = String(pt.id);
    }
    if (first === null || at < first) first = at;
    if (last === null || at > last) last = at;
  }
  return {
    ...base,
    startPos,
    endPos,
    peakValue: peak as Decimal,
    peakRecordId,
    firstSampleTime: first as Date,
    lastSampleTime: last as Date,
    sampleCount: points.length,
    records: points.map((pt) => String(pt.id)),
  };
}

export class AlarmService {
  constructor(private readonly identity?: IdentityApi) {}

  private async resolveActorName(actor: Actor): Promise<string> {
    if (typeof (actor as any).name === 'string' && (actor as any).name.trim().length > 0) {
      return (actor as any).name.trim();
    }
    if (this.identity && actor.kind === 'USER' && actor.id !== 'SYSTEM') {
      const profile = await this.identity.profile(actor).catch(() => null);
      if (profile?.name) {
        return profile.username ? `${profile.name}（${profile.username}）` : profile.name;
      }
    }
    return actor.id;
  }

  /**
   * 列表查询（分页与筛选），同时支持 status 与 handling_state，metric 与 metric_code
   */
  async list(actor: Actor, filter: AlarmFilter, db: Pick<PoolClient, 'query'> = pool) {
    allow(actor, 'alarms:read', 'USER');

    const conditions: string[] = ['factory_id = $1'];
    const values: any[] = [actor.factory];
    let idx = 2;

    const targetDbState = mapBusinessToDbStatus(filter.status || filter.handling_state);
    if (targetDbState) {
      if (targetDbState === 'PROCESSING') {
        conditions.push(`handling_state IN ('PROCESSING', 'HANDLED')`);
      } else {
        conditions.push(`handling_state = $${idx++}`);
        values.push(targetDbState);
      }
    }
    if (filter.lifecycle) {
      conditions.push(`lifecycle = $${idx++}`);
      values.push(filter.lifecycle);
    }
    const scope = currentMetricScope();
    if (scope) {
      conditions.push(`metric_code = ANY($${idx++}::text[])`);
      values.push(scope);
    }
    const metric = filter.metric_code || filter.metric;
    if (metric) {
      conditions.push(`metric_code = $${idx++}`);
      values.push(metric);
    }
    if (filter.device_id) {
      conditions.push(`device_id = $${idx++}`);
      values.push(filter.device_id);
    }
    if (filter.task_id) {
      conditions.push(`task_id = $${idx++}`);
      values.push(filter.task_id);
    }
    if (filter.severity) {
      conditions.push(`severity = $${idx++}`);
      values.push(filter.severity);
    }
    const baseConditions = [...conditions];
    const baseValues = [...values];

    if (filter.after_id) {
      const anchorRes = await db.query(
        'SELECT 1 FROM m05.alarm_event WHERE factory_id = $1 AND id = $2',
        [actor.factory, filter.after_id]
      );
      if (!anchorRes.rowCount) {
        throw new ApiError(422, 'CURSOR_INVALID', '分页锚点已失效，请重新查询');
      }
      conditions.push(`(triggered_at, id) < (SELECT triggered_at, id FROM m05.alarm_event WHERE factory_id = $1 AND id = $${idx++})`);
      values.push(filter.after_id);
    }

    const limit = Math.min(Math.max(filter.limit || 50, 1), 100);
    values.push(limit + 1);

    const sql = `
      SELECT id, factory_id, device_id, task_id, spool_id, work_order_id,
             source_alarm_key, alarm_type, metric_code, severity, lifecycle, handling_state, disposition,
             sample_count, start_position_m::text, end_position_m::text, peak_value::text, unit,
             to_char(acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS acknowledged_at,
             acknowledged_by,
             to_char(triggered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS triggered_at,
             to_char(recovered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recovered_at,
             version, created_at, reinspection_at_close
      FROM m05.alarm_event
      WHERE ${conditions.join(' AND ')}
      ORDER BY triggered_at DESC, id DESC
      LIMIT $${idx}
    `;

    const summaryValues: any[] = [actor.factory];
    const summaryWhere = ['factory_id = $1'];
    if (scope) {
      summaryValues.push(scope);
      summaryWhere.push(`metric_code = ANY($${summaryValues.length}::text[])`);
    }

    const rows = (await db.query(sql, values)).rows;
    const countRes = await db.query(
      `SELECT count(*)::int AS total FROM m05.alarm_event WHERE ${baseConditions.join(' AND ')}`,
      baseValues
    );
    const summaryRes = await db.query(
      `SELECT count(*) FILTER (WHERE handling_state = 'PENDING')::int AS pending,
              count(*) FILTER (WHERE handling_state IN ('PROCESSING', 'HANDLED'))::int AS processing,
              count(*) FILTER (WHERE handling_state = 'REVIEWED')::int AS reviewed,
              count(*)::int AS total
       FROM m05.alarm_event
       WHERE ${summaryWhere.join(' AND ')}`,
      summaryValues
    );
    const more = rows.length > limit;
    const sliced = rows.slice(0, limit);
    const progress = await alarmReinspections(db, actor.factory, sliced, true);
    const closedIds = sliced.filter((r) => isClosedAlarm(r)).map((r) => r.id);
    const closerByAlarm = new Map<string, { actor_id: string | null; actor_name: string | null }>();
    if (closedIds.length > 0) {
      const closerRes = await db.query(
        `SELECT DISTINCT ON (alarm_id) alarm_id, actor_id, actor_name
         FROM m05.alarm_action
         WHERE alarm_id = ANY($1::text[]) AND action IN ('HANDLE', 'REVIEW')
         ORDER BY alarm_id, occurred_at DESC, id DESC`,
        [closedIds]
      );
      for (const row of closerRes.rows) {
        closerByAlarm.set(row.alarm_id, { actor_id: row.actor_id, actor_name: row.actor_name });
      }
    }
    const actorCandidates = [
      ...sliced.map((r) => r.acknowledged_by),
      ...[...closerByAlarm.values()].flatMap((c) => [c.actor_id, c.actor_name]),
    ];
    const actorNames = this.identity
      ? await this.identity.resolveActors(actorCandidates, db).catch(() => ({} as Record<string, string>))
      : {};
    const items = sliced.map(({reinspection_at_close, ...r}) => {
      const ackName = r.acknowledged_by ? (actorNames[r.acknowledged_by] || r.acknowledged_by) : null;
      const closer = closerByAlarm.get(r.id);
      const closedName = closer
        ? (actorNames[closer.actor_name || ''] || actorNames[closer.actor_id || ''] || closer.actor_name || closer.actor_id || ackName)
        : (isClosedAlarm(r) ? ackName : null);
      return {
        ...r,
        reinspection: progress.get(r.id)?.at(-1),
        acknowledged_by: ackName,
        closed_by: closedName,
        status: mapDbToBusinessStatus(r.handling_state),
      };
    });
    const sumRow = summaryRes.rows[0] || { pending: 0, processing: 0, reviewed: 0, total: 0 };

    return {
      items,
      total: Number(countRes.rows[0]?.total ?? items.length),
      summary: {
        pending: Number(sumRow.pending) || 0,
        processing: Number(sumRow.processing) || 0,
        reviewed: Number(sumRow.reviewed) || 0,
        open: (Number(sumRow.pending) || 0) + (Number(sumRow.processing) || 0),
        total: Number(sumRow.total) || 0,
      },
      has_more: more,
      next_cursor: more ? items.at(-1)?.id : null,
    };
  }

  /**
   * 报警详情查询（含关联行动审计历史与业务状态）
   */
  async detail(actor: Actor, id: string, db: Pick<PoolClient, 'query'> = pool) {
    allow(actor, 'alarms:read', 'USER');
    requireValue(typeof id === 'string' && id.length > 0, 'REQUEST_INVALID', '报警ID不能为空');

    const eventRes = await db.query(
      `SELECT *,
              start_position_m::text, end_position_m::text, peak_value::text,
              to_char(acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS acknowledged_at,
              to_char(triggered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS triggered_at,
              to_char(recovered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recovered_at
       FROM m05.alarm_event
       WHERE factory_id = $1 AND id = $2`,
      [actor.factory, id]
    );

    if (eventRes.rowCount === 0) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '报警事件不存在');
    }

    const alarm = eventRes.rows[0];
    const scope = currentMetricScope();
    if (scope && !scope.includes(alarm.metric_code)) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', '报警事件不存在');
    }
    const actionsRes = await db.query(
      `SELECT id, action, actor_id, actor_name, from_state, to_state, opinion, evidence_refs,
              to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at
       FROM m05.alarm_action
       WHERE alarm_id = $1
       ORDER BY occurred_at ASC`,
      [id]
    );
    const actorNames = this.identity
      ? await this.identity.resolveActors(
          [alarm.acknowledged_by, ...actionsRes.rows.flatMap((a) => [a.actor_id, a.actor_name])],
          db
        ).catch(() => ({} as Record<string, string>))
      : {};

    const historyMap = await alarmReinspections(db, actor.factory, [alarm]);
    let followUpError = false;
    const followUp = await alarmFollowUpSample(
      db,
      actor.factory,
      alarm.task_id,
      alarm.metric_code,
      snapshotRecords(alarm),
      alarm.triggered_at
    ).catch(() => {
      followUpError = true;
      return {
        first_sample_time: null,
        last_sample_time: null,
        next_sample: null,
      };
    });
    const history = historyMap.get(id) ?? [];
    const {reinspection_at_close, ...detail} = alarm;
    const mappedActions = actionsRes.rows.map((a) => ({
      ...a,
      actor_name: a.action === 'TRIGGER'
        ? (a.actor_name || '质量检测引擎')
        : (actorNames[a.actor_name] || actorNames[a.actor_id] || a.actor_name || a.actor_id),
    }));
    const ackName = alarm.acknowledged_by ? (actorNames[alarm.acknowledged_by] || alarm.acknowledged_by) : null;
    const latestCloseAction = [...mappedActions].reverse().find((a) => a.action === 'HANDLE' || a.action === 'REVIEW');
    const peakRecordId = alarm?.trigger_snapshot && typeof alarm.trigger_snapshot === 'object' && typeof alarm.trigger_snapshot.peak_record_id === 'string'
      ? alarm.trigger_snapshot.peak_record_id
      : null;
    return {
      ...detail,
      record_ids: snapshotRecords(alarm),
      peak_record_id: peakRecordId,
      follow_up: { ...followUp, error: followUpError },
      reinspection: history.at(-1),
      reinspection_history: history,
      acknowledged_by: ackName,
      closed_by: latestCloseAction?.actor_name || (isClosedAlarm(alarm) ? ackName : null),
      status: mapDbToBusinessStatus(alarm.handling_state),
      actions: mappedActions,
    };
  }

  /**
   * 确认报警（Acknowledge）：TRIGGERED (PENDING) -> ACKNOWLEDGED (PROCESSING)
   */
  async acknowledge(
    actor: Actor,
    id: string,
    commandKey: string,
    db: Pick<PoolClient, 'query'> = pool
  ) {
    allow(actor, 'alarms:write', 'USER');
    const actorName = await this.resolveActorName(actor);

    return transaction(async (tx) => {
      const hash = createHash('sha256').update(JSON.stringify({ id, action: 'ACK' })).digest('hex');
      // 幂等检查（加事务级按键锁，校验载荷哈希）
      if (commandKey) {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext('m05.cmd'), hashtext($1))", [`${actor.factory}:${actor.id}:${commandKey}`]);
        const receipt = await tx.query(
          'SELECT payload_hash, response FROM m05.alarm_command_receipt WHERE factory_id = $1 AND actor_id = $2 AND command_key = $3',
          [actor.factory, actor.id, commandKey]
        );
        if (receipt.rowCount && receipt.rowCount > 0) {
          if (receipt.rows[0].payload_hash && receipt.rows[0].payload_hash !== hash) {
            throw new ApiError(409, 'IDEMPOTENCY_PAYLOAD_CONFLICT', '幂等请求键已用于其他报警操作');
          }
          return receipt.rows[0].response;
        }
      }

      const alarmRes = await tx.query(
        'SELECT * FROM m05.alarm_event WHERE factory_id = $1 AND id = $2 FOR UPDATE',
        [actor.factory, id]
      );
      if (alarmRes.rowCount === 0) {
        throw new ApiError(404, 'RESOURCE_NOT_FOUND', '报警事件不存在');
      }

      const alarm = alarmRes.rows[0];
      if (alarm.handling_state !== 'PENDING') {
        throw new ApiError(409, 'ALARM_STATE_INVALID', '这条报警已确认过，无需重复确认');
      }

      const now = new Date();
      await tx.query(
        `UPDATE m05.alarm_event
         SET handling_state = 'PROCESSING',
             acknowledged_at = $1,
             acknowledged_by = $2,
             version = version + 1,
             updated_at = $1
         WHERE id = $3`,
        [now, actorName, id]
      );

      await tx.query(
        `INSERT INTO m05.alarm_action(id, alarm_id, action, actor_id, actor_name, from_state, to_state, opinion, occurred_at, command_key)
         VALUES($1, $2, 'ACKNOWLEDGE', $3, $4, 'PENDING', 'PROCESSING', '操作员已确认看到报警', $5, $6)`,
        [randomUUID(), id, actor.id, actorName, now, commandKey]
      );

      const result = {
        id,
        status: 'ACKNOWLEDGED',
        handling_state: 'PROCESSING',
        acknowledged_at: now.toISOString(),
        acknowledged_by: actorName,
      };

      if (commandKey) {
        await tx.query(
          'INSERT INTO m05.alarm_command_receipt(factory_id, actor_id, command_key, payload_hash, response) VALUES($1, $2, $3, $4, $5)',
          [actor.factory, actor.id, commandKey, hash, JSON.stringify(result)]
        );
      }

      return result;
    });
  }

  /**
   * 处理并结案（Handle）：待确认 / 处理中 / 旧版待复核 -> 已结案。
   * 必须选择处理结论；处理人即结案人，不再经主管复核。
   */
  async handle(
    actor: Actor,
    id: string,
    dto: HandleAlarmDto,
    commandKey: string,
    expectedVersion?: string,
    db: Pick<PoolClient, 'query'> = pool
  ) {
    allow(actor, 'alarms:write', 'USER');
    requireValue(ALARM_DISPOSITIONS.includes(dto?.disposition as AlarmDisposition), 'REQUEST_INVALID', '请选择处理结论');
    requireValue(dto.opinion === undefined || typeof dto.opinion === 'string', 'REQUEST_INVALID', '处理说明格式不正确');
    const disposition = dto.disposition;
    const actorName = await this.resolveActorName(actor);
    const planText = typeof dto.action_plan === 'string' && dto.action_plan.trim().length > 0
      ? `\n【纠正预防方案】${dto.action_plan.trim()}`
      : '';
    const note = typeof dto.opinion === 'string' ? dto.opinion.trim() : '';
    const fullOpinion = `【${DISPOSITION_LABELS[disposition]}】${note}${planText}`;
    const hash = createHash('sha256')
      .update(JSON.stringify({ action: 'HANDLE', id, disposition, note, planText, evidence_refs: dto.evidence_refs || [] }))
      .digest('hex');

    return transaction(async (tx) => {
      if (commandKey) {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext('m05.cmd'), hashtext($1))", [`${actor.factory}:${actor.id}:${commandKey}`]);
        const receipt = await tx.query(
          'SELECT payload_hash, response FROM m05.alarm_command_receipt WHERE factory_id = $1 AND actor_id = $2 AND command_key = $3',
          [actor.factory, actor.id, commandKey]
        );
        if (receipt.rowCount && receipt.rowCount > 0) {
          if (receipt.rows[0].payload_hash && receipt.rows[0].payload_hash !== hash) {
            throw new ApiError(409, 'IDEMPOTENCY_PAYLOAD_CONFLICT', '幂等请求键已用于其他处理结论');
          }
          return receipt.rows[0].response;
        }
      }

      const cleanExpected = typeof expectedVersion === 'string' ? expectedVersion.replaceAll('"', '').trim() : '';
      if (!cleanExpected) {
        throw new ApiError(428, 'RESOURCE_VERSION_REQUIRED', '需要提供报警当前版本号（If-Match）后再结案');
      }

      const alarmRes = await tx.query(
        'SELECT * FROM m05.alarm_event WHERE factory_id = $1 AND id = $2 FOR UPDATE',
        [actor.factory, id]
      );
      if (alarmRes.rowCount === 0) {
        throw new ApiError(404, 'RESOURCE_NOT_FOUND', '报警事件不存在');
      }

      const alarm = alarmRes.rows[0];
      if (alarm.handling_state === 'REVIEWED') {
        throw new ApiError(409, 'ALARM_STATE_INVALID', '这条报警已结案');
      }
      if (String(alarm.version) !== cleanExpected) {
        throw new ApiError(
          412,
          'ALARM_VERSION_MISMATCH',
          '报警在查看期间新增了超限测点或状态已变化，已刷新最新数据，请重新核对抓拍后再结案'
        );
      }

      const fromState = alarm.handling_state;
      const history = (await alarmReinspections(tx, actor.factory, [alarm])).get(id) ?? [];
      const now = new Date();

      await tx.query(
        `UPDATE m05.alarm_event
         SET handling_state = 'REVIEWED',
             lifecycle = 'RECOVERED',
             recovered_at = COALESCE(recovered_at, $1),
             disposition = $4,
             reinspection_at_close = $5::jsonb,
             acknowledged_at = COALESCE(acknowledged_at, $1),
             acknowledged_by = COALESCE(acknowledged_by, $2),
             version = version + 1,
             updated_at = $1
         WHERE id = $3`,
        [now, actorName, id, disposition, JSON.stringify(history)]
      );

      await tx.query(
        `INSERT INTO m05.alarm_action(id, alarm_id, action, actor_id, actor_name, from_state, to_state, opinion, evidence_refs, occurred_at, command_key)
         VALUES($1, $2, 'HANDLE', $3, $4, $5, 'REVIEWED', $6, $7, $8, $9)`,
        [
          randomUUID(),
          id,
          actor.id,
          actorName,
          fromState,
          fullOpinion,
          JSON.stringify(dto.evidence_refs || []),
          now,
          commandKey,
        ]
      );

      if (this.identity) {
        await this.identity.audit(
          { actor, requestId: randomUUID() },
          'ALARM_VERIFIED_CLOSED',
          'ALARM',
          id,
          { previous_state: fromState, target_state: 'REVIEWED', disposition, opinion: note },
          tx as any
        );
      }

      const result = {
        id,
        status: 'VERIFIED_CLOSED',
        handling_state: 'REVIEWED',
        lifecycle: 'RECOVERED',
        disposition,
        version: Number(alarm.version) + 1,
        handled_by: actorName,
        handled_at: now.toISOString(),
      };

      if (commandKey) {
        await tx.query(
          'INSERT INTO m05.alarm_command_receipt(factory_id, actor_id, command_key, payload_hash, response) VALUES($1, $2, $3, $4, $5)',
          [actor.factory, actor.id, commandKey, hash, JSON.stringify(result)]
        );
      }

      return result;
    });
  }

  /**
   * 主管复核关闭报警（Close）：HANDLED -> VERIFIED_CLOSED (REVIEWED)，并写入 audit 记录
   */
  async close(
    actor: Actor,
    id: string,
    dto: CloseAlarmDto,
    commandKey: string,
    requestId: string = randomUUID(),
    db: Pick<PoolClient, 'query'> = pool
  ) {
    allow(actor, 'alarms:write', 'USER');
    const actorName = await this.resolveActorName(actor);
    const opinion = typeof dto?.opinion === 'string' && dto.opinion.trim().length > 0
      ? dto.opinion.trim()
      : '主管复核通过并确认结案归档';

    return transaction(async (tx) => {
      const hash = createHash('sha256')
        .update(JSON.stringify({ action: 'CLOSE', id, approved: dto?.approved !== false, opinion, evidence_refs: dto?.evidence_refs || [] }))
        .digest('hex');
      if (commandKey) {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext('m05.cmd'), hashtext($1))", [`${actor.factory}:${actor.id}:${commandKey}`]);
        const receipt = await tx.query(
          'SELECT payload_hash, response FROM m05.alarm_command_receipt WHERE factory_id = $1 AND actor_id = $2 AND command_key = $3',
          [actor.factory, actor.id, commandKey]
        );
        if (receipt.rowCount && receipt.rowCount > 0) {
          if (receipt.rows[0].payload_hash && receipt.rows[0].payload_hash !== hash) {
            throw new ApiError(409, 'IDEMPOTENCY_PAYLOAD_CONFLICT', '幂等请求键已用于其他复核操作');
          }
          return receipt.rows[0].response;
        }
      }

      const alarmRes = await tx.query(
        'SELECT * FROM m05.alarm_event WHERE factory_id = $1 AND id = $2 FOR UPDATE',
        [actor.factory, id]
      );
      if (alarmRes.rowCount === 0) {
        throw new ApiError(404, 'RESOURCE_NOT_FOUND', '报警事件不存在');
      }

      const alarm = alarmRes.rows[0];
      if (alarm.handling_state !== 'HANDLED') {
        throw new ApiError(409, 'ALARM_STATE_INVALID', '这条报警不需要复核，请直接处理并结案');
      }

      const isApproved = dto.approved !== false;
      const targetState = isApproved ? 'REVIEWED' : 'PROCESSING';
      const lifecycle = isApproved ? 'RECOVERED' : alarm.lifecycle;
      const history = isApproved ? (await alarmReinspections(tx, actor.factory, [alarm])).get(id) ?? [] : null;
      const now = new Date();

      await tx.query(
        `UPDATE m05.alarm_event
         SET handling_state = $1,
             lifecycle = $2,
             recovered_at = CASE WHEN $2 = 'RECOVERED' THEN $3 ELSE recovered_at END,
             reinspection_at_close = $5::jsonb,
             version = version + 1,
             updated_at = $3
         WHERE id = $4`,
        [targetState, lifecycle, now, id, JSON.stringify(history)]
      );

      await tx.query(
        `INSERT INTO m05.alarm_action(id, alarm_id, action, actor_id, actor_name, from_state, to_state, opinion, evidence_refs, occurred_at, command_key)
         VALUES($1, $2, 'REVIEW', $3, $4, 'HANDLED', $5, $6, $7, $8, $9)`,
        [
          randomUUID(),
          id,
          actor.id,
          actorName,
          targetState,
          `【主管复核${isApproved ? '结案关闭' : '驳回重办'}】${opinion}`,
          JSON.stringify(dto.evidence_refs || []),
          now,
          commandKey,
        ]
      );

      // 写入审计轨迹 (Audit Event) — 统一通过 M00 公开审计接口，不跨 schema 直写 m00 表
      await (this.identity ?? new IdentityApi()).audit(
        { actor, requestId },
        isApproved ? 'ALARM_VERIFIED_CLOSED' : 'ALARM_REVIEW_REJECTED',
        'ALARM',
        id,
        {
          previous_state: 'HANDLED',
          target_state: targetState,
          opinion,
          approved: isApproved,
        },
        tx as any
      );

      const result = {
        id,
        status: isApproved ? 'VERIFIED_CLOSED' : 'ACKNOWLEDGED',
        handling_state: targetState,
        lifecycle,
        reviewed_by: actorName,
        reviewed_at: now.toISOString(),
        approved: isApproved,
      };

      if (commandKey) {
        await tx.query(
          'INSERT INTO m05.alarm_command_receipt(factory_id, actor_id, command_key, payload_hash, response) VALUES($1, $2, $3, $4, $5)',
          [actor.factory, actor.id, commandKey, hash, JSON.stringify(result)]
        );
      }

      return result;
    });
  }

  /**
   * 复核审批（兼容原 review 接口）：HANDLED -> REVIEWED (通过) 或回退至 PROCESSING
   */
  async review(
    actor: Actor,
    id: string,
    dto: ReviewAlarmDto,
    commandKey: string,
    requestId: string = randomUUID(),
    db: Pick<PoolClient, 'query'> = pool
  ) {
    return this.close(actor, id, dto, commandKey, requestId, db);
  }

  /**
   * 工业级报警生命周期引擎：基于滑动窗口（Sliding Window Debounce）聚合超限测点
   * 采样毛刺连续超限时，在时间窗口（如30秒）或连续米数（如5.0米）内合并为一个报警事件，
   * 动态更新 end_position_m、peak_value 与 sample_count，不得为每个超限点产生独立事件。
   */
  async aggregateFailMeasurements(
    actor: Actor,
    taskId?: string,
    options?: { windowSeconds?: number; windowMeters?: number }
  ) {
    allow(actor, 'alarms:write', 'USER');

    const windowSeconds = options?.windowSeconds ?? 30;
    const windowMeters = options?.windowMeters ?? 5.0;

    return transaction(async (tx) => {
      const failPoints = await readFailPointsForAlarmAggregation(tx, actor.factory, taskId);
      const taskAttrMap = await readTaskAttributionsForAlarms(
        tx,
        actor.factory,
        failPoints.map((pt: any) => (typeof pt.task_id === 'string' ? pt.task_id : '')).filter(Boolean)
      );
      for (const pt of failPoints) {
        const attr = pt.task_id ? taskAttrMap.get(String(pt.task_id)) : undefined;
        pt.spool_id = attr?.spool_id ?? null;
        pt.work_order_id = attr?.work_order_id ?? null;
      }

      let createdCount = 0;
      let updatedCount = 0;
      let clustersFormed = 0;

      // 按 (device_id, task_id, metric_code) 分组加锁并跨全部分段/续开家族去重，确保每个超限测点终身唯一归属一条报警
      const pointsByGroup = new Map<string, any[]>();
      for (const pt of failPoints) {
        const gKey = `${pt.device_id}:${pt.task_id || 'UNKNOWN'}:${pt.metric_code}`;
        const list = pointsByGroup.get(gKey) ?? [];
        list.push(pt);
        pointsByGroup.set(gKey, list);
      }

      const buildClusterFromPoints = (pts: any[]): Cluster => {
        const p0 = pts[0];
        let startPos: Decimal | null = null;
        let endPos: Decimal | null = null;
        let peakValue = new Decimal(String(alarmPointValue(p0.metric_code, p0)));
        let peakRecordId: string | null = String(p0.id);
        let firstSampleTime = new Date(p0.sample_time);
        let lastSampleTime = firstSampleTime;
        const records: string[] = [];

        for (const pt of pts) {
          const rid = String(pt.id);
          records.push(rid);
          const valDec = new Decimal(String(alarmPointValue(pt.metric_code, pt)));
          const posDec = pt.position_m !== null && pt.position_m !== undefined ? new Decimal(String(pt.position_m)) : null;
          const ptTime = new Date(pt.sample_time);
          if (ptTime < firstSampleTime) firstSampleTime = ptTime;
          if (ptTime > lastSampleTime) lastSampleTime = ptTime;
          if (posDec !== null) {
            if (startPos === null || posDec.lt(startPos)) startPos = posDec;
            if (endPos === null || posDec.gt(endPos)) endPos = posDec;
          }
          const beatsPeak = isLowerBoundMetric(pt.metric_code) ? valDec.lt(peakValue) : valDec.gt(peakValue);
          if (beatsPeak) {
            peakValue = valDec;
            peakRecordId = rid;
          }
        }

        return {
          deviceId: p0.device_id,
          taskId: p0.task_id || 'UNKNOWN',
          spoolId: p0.spool_id,
          workOrderId: p0.work_order_id,
          metricCode: p0.metric_code,
          unit: p0.unit,
          startPos,
          endPos,
          peakValue,
          peakRecordId,
          firstSampleTime,
          lastSampleTime,
          sampleCount: records.length,
          records,
        };
      };

      for (const [groupKey, initialGroupPoints] of pointsByGroup.entries()) {
        const sample0 = initialGroupPoints[0];
        const rootKey = `ALARM:${groupKey}`;
        await tx.query("SELECT pg_advisory_xact_lock(hashtext('m05.agg.grp'), hashtext($1))", [`${actor.factory}:${groupKey}`]);

        // 在组级互斥锁内重新读取最新超限点，防止并发聚合用锁前旧快照回滚刚并入的新测点
        const groupPoints = await readGroupFailPointsForAlarmAggregation(
          tx,
          actor.factory,
          sample0.device_id,
          sample0.task_id ?? null,
          sample0.metric_code
        );
        if (groupPoints.length === 0) continue;
        for (const pt of groupPoints) {
          const attr = pt.task_id ? taskAttrMap.get(String(pt.task_id)) : undefined;
          pt.spool_id = attr?.spool_id ?? sample0.spool_id ?? null;
          pt.work_order_id = attr?.work_order_id ?? sample0.work_order_id ?? null;
        }

        const groupAlarms = (await tx.query(
          `SELECT * FROM m05.alarm_event
           WHERE factory_id = $1 AND device_id = $2
             AND (source_alarm_key = $3 OR left(source_alarm_key, length($3) + 1) = $3 || ':')
           ORDER BY created_at ASC, id ASC
           FOR UPDATE`,
          [actor.factory, sample0.device_id, rootKey]
        )).rows;

        const pointById = new Map<string, any>(groupPoints.map((pt: any) => [String(pt.id), pt]));
        const existingKeys = new Set<string>(groupAlarms.map((r: any) => String(r.source_alarm_key)));
        let nextSegIdx = 2;
        for (const k of existingKeys) {
          const m = k.match(/:SEG(\d+)$/);
          if (m) nextSegIdx = Math.max(nextSegIdx, Number(m[1]) + 1);
        }

        const closedOwnerByRecord = new Map<string, any>();
        const openAlarms: any[] = [];
        const allOwnedBefore = new Set<string>();
        for (const al of groupAlarms) {
          const recs = snapshotRecords(al);
          for (const rid of recs) allOwnedBefore.add(rid);
          if (isClosedAlarm(al)) {
            for (const rid of recs) {
              if (!closedOwnerByRecord.has(rid)) closedOwnerByRecord.set(rid, al);
            }
          } else {
            openAlarms.push(al);
          }
        }

        const hasUnowned = groupPoints.some((pt: any) => !allOwnedBefore.has(String(pt.id)));
        if (!hasUnowned && openAlarms.length === 0) {
          clustersFormed += groupAlarms.length;
          continue;
        }

        // 通过 M04 公共只读接口获取完整画面时间线（不跨模块写 SQL），按 frame_key 完整归并后再按采样时间分段
        const timelineRows = await readGroupTimelineForAlarmAggregation(
          tx,
          actor.factory,
          sample0.device_id,
          sample0.task_id ?? null,
          sample0.metric_code
        );

        type FrameItem = {
          frameKey: string;
          sampleTime: Date;
          minSeq: bigint;
          posDec: Decimal | null;
          segmentId: string | null;
          failIds: string[];
          hasPass: boolean;
          hasUnevaluated: boolean;
        };
        const frameMap = new Map<string, FrameItem>();
        let orderCounter = 0n;
        for (const tr of timelineRows) {
          orderCounter += 1n;
          const ts = new Date(tr.sample_time);
          const seg = tr.position_segment_id !== null && tr.position_segment_id !== undefined ? String(tr.position_segment_id) : null;
          const posStr = tr.position_m !== null && tr.position_m !== undefined ? String(tr.position_m) : '';
          const fk = typeof tr.frame_key === 'string' && tr.frame_key.length > 0
            ? tr.frame_key
            : `${ts.toISOString()}|${seg ?? ''}|${posStr}`;
          let seqNum = orderCounter;
          if (tr.capture_sequence !== null && tr.capture_sequence !== undefined && /^\d+$/.test(String(tr.capture_sequence))) {
            seqNum = BigInt(String(tr.capture_sequence));
          }
          let curFrame = frameMap.get(fk);
          if (!curFrame) {
            curFrame = {
              frameKey: fk,
              sampleTime: ts,
              minSeq: seqNum,
              posDec: posStr !== '' ? new Decimal(posStr) : null,
              segmentId: seg,
              failIds: [],
              hasPass: false,
              hasUnevaluated: false,
            };
            frameMap.set(fk, curFrame);
          } else {
            if (ts < curFrame.sampleTime) curFrame.sampleTime = ts;
            if (seqNum < curFrame.minSeq) curFrame.minSeq = seqNum;
            if (curFrame.posDec === null && posStr !== '') curFrame.posDec = new Decimal(posStr);
            if (curFrame.segmentId === null && seg !== null) curFrame.segmentId = seg;
          }
          if (tr.quality_result === 'FAIL') curFrame.failIds.push(String(tr.id));
          else if (tr.quality_result === 'PASS') curFrame.hasPass = true;
          else curFrame.hasUnevaluated = true;
        }

        const frames = [...frameMap.values()].sort((a, b) => {
          const dt = a.sampleTime.getTime() - b.sampleTime.getTime();
          if (dt !== 0) return dt;
          if (a.minSeq !== b.minSeq) return a.minSeq < b.minSeq ? -1 : 1;
          return a.frameKey < b.frameKey ? -1 : a.frameKey > b.frameKey ? 1 : 0;
        });

        type Episode = {
          segmentId: string | null;
          lastSampleTime: Date;
          lastPos: Decimal | null;
          allFailIds: string[];
        };
        const episodes: Episode[] = [];
        let activeEp: Episode | null = null;

        for (const fr of frames) {
          if (fr.failIds.length === 0) {
            // 仅当整帧全部已判定为 PASS（不含未判定/缺测残帧）才确认恢复正常并截断当前连续缺陷段
            if (fr.hasPass && !fr.hasUnevaluated) activeEp = null;
            continue;
          }
          let canContinue = false;
          if (activeEp !== null && activeEp.segmentId === fr.segmentId) {
            const timeDiffSec = Math.abs(fr.sampleTime.getTime() - activeEp.lastSampleTime.getTime()) / 1000;
            const bothHavePos = fr.posDec !== null && activeEp.lastPos !== null;
            const posDiff = bothHavePos ? fr.posDec!.minus(activeEp.lastPos!).abs().toNumber() : 0;
            canContinue = timeDiffSec <= windowSeconds && (!bothHavePos || posDiff <= windowMeters);
          }
          if (canContinue && activeEp) {
            activeEp.allFailIds.push(...fr.failIds);
            if (fr.sampleTime > activeEp.lastSampleTime) activeEp.lastSampleTime = fr.sampleTime;
            if (fr.posDec !== null) activeEp.lastPos = fr.posDec;
          } else {
            activeEp = {
              segmentId: fr.segmentId,
              lastSampleTime: fr.sampleTime,
              lastPos: fr.posDec,
              allFailIds: [...fr.failIds],
            };
            episodes.push(activeEp);
          }
        }
        clustersFormed += episodes.length;

        const allocateNextKey = (closedOwner: any | null): string => {
          if (!existingKeys.has(rootKey)) return rootKey;
          if (closedOwner) {
            const anchor = String(closedOwner.source_alarm_key).replace(/:R\d+$/, '');
            let rIdx = 1;
            while (existingKeys.has(`${anchor}:R${rIdx}`)) rIdx++;
            return `${anchor}:R${rIdx}`;
          }
          while (existingKeys.has(`${rootKey}:SEG${nextSegIdx}`)) nextSegIdx++;
          return `${rootKey}:SEG${nextSegIdx++}`;
        };

        const usedOpenAlarmIds = new Set<string>();
        const protectedOpenRecords = new Set<string>();

        for (const ep of episodes) {
          let closedOwner: any | null = null;
          for (const rid of ep.allFailIds) {
            const co = closedOwnerByRecord.get(rid);
            if (co) closedOwner = co;
          }

          let activeIds = ep.allFailIds.filter((rid) => !closedOwnerByRecord.has(rid) && !protectedOpenRecords.has(rid) && pointById.has(rid));
          if (activeIds.length === 0) continue;

          const activeSet = new Set(activeIds);
          const matchingOpen = openAlarms.filter(
            (al) => !isClosedAlarm(al) && !usedOpenAlarmIds.has(String(al.id)) && snapshotRecords(al).some((rid) => activeSet.has(rid))
          );

          if (matchingOpen.length > 0) {
            const primary = matchingOpen[0];
            usedOpenAlarmIds.add(String(primary.id));

            if (matchingOpen.length > 1) {
              for (const extra of matchingOpen.slice(1)) {
                const canAbsorb =
                  extra.handling_state === 'PENDING' &&
                  (await tx.query("SELECT 1 FROM m05.alarm_action WHERE alarm_id = $1 AND action <> 'TRIGGER' LIMIT 1", [extra.id])).rowCount === 0;
                if (canAbsorb) {
                  await tx.query("DELETE FROM m05.alarm_action WHERE alarm_id = $1 AND action = 'TRIGGER'", [extra.id]);
                  const delRes = await tx.query(
                    "DELETE FROM m05.alarm_event WHERE id = $1 AND version = $2 AND handling_state = 'PENDING'",
                    [extra.id, extra.version]
                  );
                  if (delRes.rowCount && delRes.rowCount > 0) {
                    usedOpenAlarmIds.add(String(extra.id));
                    existingKeys.delete(String(extra.source_alarm_key));
                    continue;
                  }
                }
                // 已确认/有人工动作的未结案报警保留其既有测点，不强行删除合并
                usedOpenAlarmIds.add(String(extra.id));
                for (const erid of snapshotRecords(extra)) protectedOpenRecords.add(erid);
              }
              activeIds = activeIds.filter((rid) => !protectedOpenRecords.has(rid));
              if (activeIds.length === 0) continue;
            }

            const curPrimaryIds = snapshotRecords(primary);
            const isExactSame =
              curPrimaryIds.length === activeIds.length &&
              curPrimaryIds.every((id, i) => id === activeIds[i]);
            if (isExactSame) {
              for (const rid of activeIds) protectedOpenRecords.add(rid);
              continue;
            }

            const targetCluster = buildClusterFromPoints(activeIds.map((rid) => pointById.get(rid)!));
            const nextSnap = {
              ...(primary.trigger_snapshot || {}),
              records: targetCluster.records,
              initial_count: primary.trigger_snapshot?.initial_count ?? targetCluster.sampleCount,
              ...(targetCluster.peakRecordId ? { peak_record_id: targetCluster.peakRecordId } : {}),
            };
            const upd = await tx.query(
              `UPDATE m05.alarm_event
               SET sample_count = $1,
                   start_position_m = $2,
                   end_position_m = $3,
                   peak_value = $4,
                   triggered_at = $5,
                   trigger_snapshot = $6,
                   version = version + 1,
                   updated_at = now()
               WHERE id = $7
                 AND version = $8
                 AND handling_state NOT IN ('HANDLED', 'REVIEWED')`,
              [
                targetCluster.sampleCount,
                targetCluster.startPos ? targetCluster.startPos.toFixed() : null,
                targetCluster.endPos ? targetCluster.endPos.toFixed() : null,
                targetCluster.peakValue.toFixed(),
                targetCluster.firstSampleTime,
                JSON.stringify(nextSnap),
                primary.id,
                primary.version,
              ]
            );
            if (upd.rowCount && upd.rowCount > 0) {
              updatedCount++;
              primary.sample_count = targetCluster.sampleCount;
              primary.start_position_m = targetCluster.startPos ? targetCluster.startPos.toFixed() : null;
              primary.end_position_m = targetCluster.endPos ? targetCluster.endPos.toFixed() : null;
              primary.peak_value = targetCluster.peakValue.toFixed();
              primary.triggered_at = targetCluster.firstSampleTime.toISOString();
              primary.trigger_snapshot = nextSnap;
              primary.version = Number(primary.version || 1) + 1;
              for (const rid of activeIds) protectedOpenRecords.add(rid);
              continue;
            }
            // primary 刚刚被人工并发结案：其原有测点归入 closed，仅对剩余未归属测点新建 :R 报警
            primary.handling_state = 'REVIEWED';
            for (const rid of curPrimaryIds) closedOwnerByRecord.set(rid, primary);
            closedOwner = primary;
            activeIds = activeIds.filter((rid) => !closedOwnerByRecord.has(rid));
            if (activeIds.length === 0) continue;
          }

          const cl = buildClusterFromPoints(activeIds.map((rid) => pointById.get(rid)!));
          const newKey = allocateNextKey(closedOwner);
          const newId = await this.insertAlarm(tx, actor.factory, newKey, cl);
          existingKeys.add(newKey);
          const createdRow = {
            id: newId,
            source_alarm_key: newKey,
            handling_state: 'PENDING',
            version: 1,
            sample_count: cl.sampleCount,
            start_position_m: cl.startPos ? cl.startPos.toFixed() : null,
            end_position_m: cl.endPos ? cl.endPos.toFixed() : null,
            peak_value: cl.peakValue.toFixed(),
            triggered_at: cl.firstSampleTime.toISOString(),
            trigger_snapshot: { records: cl.records, initial_count: cl.sampleCount, peak_record_id: cl.peakRecordId },
          };
          groupAlarms.push(createdRow);
          openAlarms.push(createdRow);
          usedOpenAlarmIds.add(newId);
          for (const rid of cl.records) protectedOpenRecords.add(rid);
          createdCount++;
        }
      }
      return {
        total_fail_points: failPoints.length,
        created_alarms: createdCount,
        updated_alarms: updatedCount,
        clusters_formed: clustersFormed,
      };
    });
  }

  private async insertAlarm(tx: Pick<PoolClient, 'query'>, factory: string, key: string, cl: Cluster) {
    const alarmId = `ALR-${randomUUID().slice(0, 8)}`;
    await tx.query(
      `INSERT INTO m05.alarm_event(
        id, factory_id, device_id, task_id, spool_id, work_order_id,
        source_alarm_key, alarm_type, metric_code, severity, lifecycle, handling_state,
        sample_count, start_position_m, end_position_m, peak_value, unit,
        triggered_at, trigger_snapshot
      ) VALUES(
        $1, $2, $3, $4, $5, $6,
        $7, 'QUALITY', $8, 'CRITICAL', 'ACTIVE', 'PENDING',
        $9, $10, $11, $12, $13,
        $14, $15
      )`,
      [
        alarmId,
        factory,
        cl.deviceId,
        cl.taskId === 'UNKNOWN' ? null : cl.taskId,
        cl.spoolId,
        cl.workOrderId,
        key,
        cl.metricCode,
        cl.sampleCount,
        cl.startPos ? cl.startPos.toFixed() : null,
        cl.endPos ? cl.endPos.toFixed() : null,
        cl.peakValue.toFixed(),
        cl.unit,
        cl.firstSampleTime,
        JSON.stringify({ records: cl.records, initial_count: cl.sampleCount, peak_record_id: cl.peakRecordId }),
      ]
    );
    await tx.query(
      `INSERT INTO m05.alarm_action(id, alarm_id, action, actor_id, actor_name, from_state, to_state, opinion, occurred_at)
       VALUES($1, $2, 'TRIGGER', 'SYSTEM', '质量检测引擎', NULL, 'PENDING', '连续超限采样自动合并，触发质量报警', $3)`,
      [randomUUID(), alarmId, cl.firstSampleTime]
    );
    return alarmId;
  }

  /** 把超限点并入未结案的报警；按 record_id 去重，同时校验未结案状态并递增 version。 */
  private async mergeIntoAlarm(
    tx: Pick<PoolClient, 'query'>,
    cur: any,
    cl: Cluster,
    pointById?: Map<string, any>
  ): Promise<'UPDATED' | 'UNCHANGED' | 'CONFLICT_CLOSED'> {
    const prevSnap = cur.trigger_snapshot && typeof cur.trigger_snapshot === 'object' ? cur.trigger_snapshot : {};
    const prevRecords = snapshotRecords(cur);
    const mergedRecords = Array.from(new Set([...prevRecords, ...cl.records]));
    const newCount = mergedRecords.length > 0 ? mergedRecords.length : cl.sampleCount;
    const curStartDec = cur.start_position_m !== null && cur.start_position_m !== undefined ? new Decimal(String(cur.start_position_m)) : null;
    const curEndDec = cur.end_position_m !== null && cur.end_position_m !== undefined ? new Decimal(String(cur.end_position_m)) : null;
    const curPeakDec = new Decimal(String(cur.peak_value));
    const newStartDec = cl.startPos !== null
      ? (curStartDec !== null ? Decimal.min(curStartDec, cl.startPos) : cl.startPos)
      : curStartDec;
    const newEndDec = cl.endPos !== null
      ? (curEndDec !== null ? Decimal.max(curEndDec, cl.endPos) : cl.endPos)
      : curEndDec;
    const newPeakDec = isLowerBoundMetric(cl.metricCode)
      ? Decimal.min(curPeakDec, cl.peakValue)
      : Decimal.max(curPeakDec, cl.peakValue);

    const countChanged = Number(cur.sample_count) !== newCount;
    const startChanged = (curStartDec === null ? null : curStartDec.toFixed()) !== (newStartDec === null ? null : newStartDec.toFixed());
    const endChanged = (curEndDec === null ? null : curEndDec.toFixed()) !== (newEndDec === null ? null : newEndDec.toFixed());
    const peakChanged = !curPeakDec.eq(newPeakDec);
    const recordsChanged = prevRecords.length !== mergedRecords.length;
    if (!(countChanged || startChanged || endChanged || peakChanged || recordsChanged)) return 'UNCHANGED';

    const clBeatsCurPeak = isLowerBoundMetric(cl.metricCode)
      ? cl.peakValue.lt(curPeakDec)
      : cl.peakValue.gt(curPeakDec);
    const recoveredHistoricalPeakId = typeof prevSnap.peak_record_id === 'string' && prevSnap.peak_record_id
      ? prevSnap.peak_record_id
      : (pointById
          ? (prevRecords.find((rid) => {
              const pt = pointById.get(rid);
              const pv = pt ? alarmPointValue(cl.metricCode, pt) : null;
              return pv !== null && pv !== undefined && new Decimal(String(pv)).eq(curPeakDec);
            }) || null)
          : null);
    const nextPeakRecordId = clBeatsCurPeak
      ? (cl.peakRecordId ?? null)
      : recoveredHistoricalPeakId;
    const nextSnapshot = {
      ...prevSnap,
      records: mergedRecords,
      initial_count: prevSnap.initial_count ?? cl.sampleCount,
      ...(nextPeakRecordId ? { peak_record_id: nextPeakRecordId } : {}),
    };
    const upd = await tx.query(
      `UPDATE m05.alarm_event
       SET sample_count = $1,
           start_position_m = $2,
           end_position_m = $3,
           peak_value = $4,
           trigger_snapshot = $5,
           version = version + 1,
           updated_at = now()
       WHERE id = $6
         AND version = $7
         AND handling_state NOT IN ('HANDLED', 'REVIEWED')`,
      [
        newCount,
        newStartDec ? newStartDec.toFixed() : null,
        newEndDec ? newEndDec.toFixed() : null,
        newPeakDec.toFixed(),
        JSON.stringify(nextSnapshot),
        cur.id,
        cur.version,
      ]
    );
    return (upd.rowCount ?? 0) > 0 ? 'UPDATED' : 'CONFLICT_CLOSED';
  }
}
