import {hydrateMeasurementRows} from '../m04-measurements/storage-api';
import type { PoolClient } from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { pool, transaction } from '../../infrastructure/db';
import { ApiError, requireValue } from '../../infrastructure/errors';
import type { Actor, IdentityApi } from '../m00-identity/api';
import { allow } from '../m00-identity/api';
import { currentMetricScope } from '../../infrastructure/metric-scope';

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
  REWORK: '真实缺陷，已返工',
  CONCESSION: '真实缺陷，让步放行',
  OTHER: '真实缺陷，其他处理',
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
  firstSampleTime: Date;
  lastSampleTime: Date;
  sampleCount: number;
  records: string[];
  /** 这一段之前符合记录的条数；不同值之间夹着符合的记录，不合并。 */
  passRun?: string;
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

/** 用一组超限点重新计算区段、峰值与时间（用于结案后新开的报警）。 */
function clusterFromPoints(base: Cluster, points: any[]): Cluster {
  let startPos: Decimal | null = null;
  let endPos: Decimal | null = null;
  let peak: Decimal | null = null;
  let first: Date | null = null;
  let last: Date | null = null;
  for (const pt of points) {
    const value = new Decimal(String(pt.value));
    const pos = pt.position_m !== null && pt.position_m !== undefined ? new Decimal(String(pt.position_m)) : null;
    const at = new Date(pt.sample_time);
    if (pos !== null) {
      if (startPos === null || pos.lt(startPos)) startPos = pos;
      if (endPos === null || pos.gt(endPos)) endPos = pos;
    }
    peak = peak === null ? value : isLowerBoundMetric(base.metricCode) ? Decimal.min(peak, value) : Decimal.max(peak, value);
    if (first === null || at < first) first = at;
    if (last === null || at > last) last = at;
  }
  return {
    ...base,
    startPos,
    endPos,
    peakValue: peak as Decimal,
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
      conditions.push(`handling_state = $${idx++}`);
      values.push(targetDbState);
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
    if (filter.after_id) {
      conditions.push(`id > $${idx++}`);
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
             version, created_at
      FROM m05.alarm_event
      WHERE ${conditions.join(' AND ')}
      ORDER BY triggered_at DESC, id DESC
      LIMIT $${idx}
    `;

    const rows = (await db.query(sql, values)).rows;
    const more = rows.length > limit;
    const sliced = rows.slice(0, limit);
    const actorNames = this.identity
      ? await this.identity.resolveActors(sliced.map((r) => r.acknowledged_by), db).catch(() => ({} as Record<string, string>))
      : {};
    const items = sliced.map((r) => ({
      ...r,
      acknowledged_by: r.acknowledged_by ? (actorNames[r.acknowledged_by] || r.acknowledged_by) : null,
      status: mapDbToBusinessStatus(r.handling_state),
    }));

    return {
      items,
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

    return {
      ...alarm,
      acknowledged_by: alarm.acknowledged_by ? (actorNames[alarm.acknowledged_by] || alarm.acknowledged_by) : null,
      status: mapDbToBusinessStatus(alarm.handling_state),
      actions: actionsRes.rows.map((a) => ({
        ...a,
        actor_name: a.action === 'TRIGGER'
          ? (a.actor_name || '质量检测引擎')
          : (actorNames[a.actor_name] || actorNames[a.actor_id] || a.actor_name || a.actor_id),
      })),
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
      // 幂等检查
      if (commandKey) {
        const receipt = await tx.query(
          'SELECT response FROM m05.alarm_command_receipt WHERE factory_id = $1 AND actor_id = $2 AND command_key = $3',
          [actor.factory, actor.id, commandKey]
        );
        if (receipt.rowCount && receipt.rowCount > 0) {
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
        const hash = createHash('sha256').update(JSON.stringify({ id, action: 'ACK' })).digest('hex');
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

    return transaction(async (tx) => {
      if (commandKey) {
        const receipt = await tx.query(
          'SELECT response FROM m05.alarm_command_receipt WHERE factory_id = $1 AND actor_id = $2 AND command_key = $3',
          [actor.factory, actor.id, commandKey]
        );
        if (receipt.rowCount && receipt.rowCount > 0) {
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
      if (alarm.handling_state === 'REVIEWED') {
        throw new ApiError(409, 'ALARM_STATE_INVALID', '这条报警已结案');
      }

      const fromState = alarm.handling_state;
      const now = new Date();

      await tx.query(
        `UPDATE m05.alarm_event
         SET handling_state = 'REVIEWED',
             lifecycle = 'RECOVERED',
             recovered_at = COALESCE(recovered_at, $1),
             disposition = $4,
             acknowledged_at = COALESCE(acknowledged_at, $1),
             acknowledged_by = COALESCE(acknowledged_by, $2),
             version = version + 1,
             updated_at = $1
         WHERE id = $3`,
        [now, actorName, id, disposition]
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
        handled_by: actorName,
        handled_at: now.toISOString(),
      };

      if (commandKey) {
        const hash = createHash('sha256').update(JSON.stringify({ id, dto })).digest('hex');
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
      if (commandKey) {
        const receipt = await tx.query(
          'SELECT response FROM m05.alarm_command_receipt WHERE factory_id = $1 AND actor_id = $2 AND command_key = $3',
          [actor.factory, actor.id, commandKey]
        );
        if (receipt.rowCount && receipt.rowCount > 0) {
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
      const now = new Date();

      await tx.query(
        `UPDATE m05.alarm_event
         SET handling_state = $1,
             lifecycle = $2,
             recovered_at = CASE WHEN $2 = 'RECOVERED' THEN $3 ELSE recovered_at END,
             version = version + 1,
             updated_at = $3
         WHERE id = $4`,
        [targetState, lifecycle, now, id]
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

      // 写入审计轨迹 (Audit Event)
      if (this.identity) {
        await this.identity.audit(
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
      } else {
        await tx.query(
          `INSERT INTO m00.audit_event(id, factory_id, actor_type, actor_id, action, resource_type, resource_id, request_id, result, details)
           VALUES($1, $2, $3, $4, $5, 'ALARM', $6, $7, 'SUCCESS', $8)`,
          [
            randomUUID(),
            actor.factory,
            actor.kind,
            actor.id,
            isApproved ? 'ALARM_VERIFIED_CLOSED' : 'ALARM_REVIEW_REJECTED',
            id,
            requestId,
            JSON.stringify({ previous_state: 'HANDLED', target_state: targetState, opinion, approved: isApproved }),
          ]
        );
      }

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
        const hash = createHash('sha256').update(JSON.stringify({ id, dto })).digest('hex');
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
   *
   * TASKNO02：
   * 1. 两个超限点之间只要有一条符合的记录，就是两处缺陷，分开报警（不再因时间接近合成一段）。
   * 2. 超限点按“已属于哪条报警”归位，不按分段序号：补判或迟到数据让更靠前的位置出现超限时，
   *    不会把后面的报警挤到别的分段上，也不会让同一条记录进两条报警。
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
      // pass_run 是该点之前（同设备、同任务、同指标，按位置再按时间排）符合记录的条数：
      // 两个超限点的 pass_run 不同，说明中间夹着符合的记录。
      const sql = `
        SELECT * FROM (
          SELECT r.id, r.factory_id, r.device_id, r.task_id, r.position_m, r.sample_time, r.raw_payload,
                 v.metric_code, v.value, v.unit, t.spool_id, t.work_order_id, e.quality_result,
                 sum((e.quality_result = 'PASS' AND r.receipt_status = 'STORED')::int) OVER (
                   PARTITION BY r.device_id, r.task_id, v.metric_code
                   ORDER BY r.position_m ASC NULLS LAST, r.sample_time ASC, r.ingest_order ASC
                 ) AS pass_run
          FROM m04.measurement_record r
          JOIN m04.measurement_value v ON v.record_id = r.id
          LEFT JOIN m04.measurement_evaluation_current ec ON ec.record_id = r.id
          JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = COALESCE(ec.version, 1)
          LEFT JOIN m02.inspection_task t ON t.id = r.task_id
          WHERE r.factory_id = $1
            AND e.quality_result IN ('FAIL', 'PASS')
            ${taskId ? 'AND r.task_id = $2' : ''}
        ) x
        WHERE x.quality_result = 'FAIL'
        ORDER BY x.device_id, x.task_id, x.metric_code, x.position_m ASC NULLS LAST, x.sample_time ASC
      `;

      const values = taskId ? [actor.factory, taskId] : [actor.factory];
      const failPoints = (await tx.query(sql, values)).rows;
      await hydrateMeasurementRows(actor.factory, failPoints, tx);

      let createdCount = 0;
      let updatedCount = 0;

      // 按分组进行滑动窗口防抖归纳
      const clusters: Cluster[] = [];

      for (const pt of failPoints) {
        const valDec = new Decimal(String(pt.value));
        const posDec = pt.position_m !== null && pt.position_m !== undefined ? new Decimal(String(pt.position_m)) : null;
        const ptTime = new Date(pt.sample_time);

        // 尝试并入已存在的最后一个符合条件的 cluster
        let targetCluster: Cluster | null = null;
        for (let i = clusters.length - 1; i >= 0; i--) {
          const c = clusters[i];
          if (c.deviceId === pt.device_id && c.taskId === (pt.task_id || 'UNKNOWN') && c.metricCode === pt.metric_code && c.passRun === String(pt.pass_run)) {
            // 判定米数或时间窗口防抖
            const posDiff = (posDec !== null && c.endPos !== null) ? posDec.minus(c.endPos).abs().toNumber() : 0;
            const timeDiffSec = Math.abs(ptTime.getTime() - c.lastSampleTime.getTime()) / 1000;

            if (posDiff <= windowMeters || timeDiffSec <= windowSeconds) {
              targetCluster = c;
              break;
            }
          }
        }

        if (targetCluster) {
          // 防抖累加并入当前连续毛刺段
          targetCluster.sampleCount += 1;
          targetCluster.records.push(pt.id);
          targetCluster.lastSampleTime = ptTime;
          if (posDec !== null) {
            if (targetCluster.startPos === null || posDec.lt(targetCluster.startPos)) {
              targetCluster.startPos = posDec;
            }
            if (targetCluster.endPos === null || posDec.gt(targetCluster.endPos)) {
              targetCluster.endPos = posDec;
            }
          }
          // 峰值更新（搭盖率与护套厚度均为下限超标，峰值取最薄/最小实测值）
          if (pt.metric_code === 'SHIELD_OVERLAP_RATE' || pt.metric_code === 'SHEATH_THICKNESS') {
            targetCluster.peakValue = Decimal.min(targetCluster.peakValue, valDec);
          } else {
            targetCluster.peakValue = Decimal.max(targetCluster.peakValue, valDec);
          }
        } else {
          // 超出窗口，开启新超限段
          clusters.push({
            deviceId: pt.device_id,
            taskId: pt.task_id || 'UNKNOWN',
            spoolId: pt.spool_id,
            workOrderId: pt.work_order_id,
            metricCode: pt.metric_code,
            unit: pt.unit,
            startPos: posDec,
            endPos: posDec,
            peakValue: valDec,
            firstSampleTime: ptTime,
            lastSampleTime: ptTime,
            sampleCount: 1,
            records: [pt.id],
            passRun: String(pt.pass_run),
          });
        }
      }

      // 写入或更新数据库。每个超限点只属于一条报警：
      // - 这一段里没有任何点已属于某条报警 → 新开一条（首条沿用原键，其余追加 SEG 序号）；
      // - 有点已属于未结案的报警 → 新点并入那条；
      // - 只属于已结案的报警 → 已结案的不改，新点另开一条（键为原键 + :R 序号）。
      const pointById = new Map<string, any>(failPoints.map((pt: any) => [String(pt.id), pt]));
      const groups = new Map<string, { rows: any[]; owner: Map<string, any>; keys: Set<string> }>();
      const loadGroup = async (cl: Cluster) => {
        const groupKey = `${cl.deviceId}:${cl.taskId}:${cl.metricCode}`;
        let group = groups.get(groupKey);
        if (!group) {
          const rows = (await tx.query(
            `SELECT * FROM m05.alarm_event
             WHERE factory_id = $1 AND device_id = $2
               AND (source_alarm_key = $3 OR left(source_alarm_key, length($3) + 1) = $3 || ':')
             ORDER BY created_at ASC, id ASC`,
            [actor.factory, cl.deviceId, `ALARM:${groupKey}`]
          )).rows;
          group = { rows, owner: new Map(), keys: new Set(rows.map((row: any) => String(row.source_alarm_key))) };
          // 同一条记录同时出现在已结案和未结案报警里时（旧数据），以未结案的为准，新点才能继续并入。
          for (const row of rows) for (const id of snapshotRecords(row)) if (!group.owner.has(id) || !isClosedAlarm(row)) group.owner.set(id, row);
          groups.set(groupKey, group);
        }
        return { groupKey, group };
      };
      for (const cl of clusters) {
        const { groupKey, group } = await loadGroup(cl);
        const fresh = cl.records.filter((id) => !group.owner.has(id));
        if (!fresh.length) continue;
        const owners = [...new Set(cl.records.map((id) => group.owner.get(id)).filter(Boolean))];
        const part = fresh.length === cl.records.length ? cl : clusterFromPoints(cl, fresh.map((id) => pointById.get(id)).filter(Boolean));
        const openOwner = owners.find((row: any) => !isClosedAlarm(row));
        if (openOwner) {
          if (await this.mergeIntoAlarm(tx, openOwner, part)) updatedCount++;
          // 同一次合并里这条报警可能再被并入，后面要按最新的区段和峰值算。
          Object.assign(openOwner, (await tx.query('SELECT * FROM m05.alarm_event WHERE id = $1', [openOwner.id])).rows[0]);
          for (const id of fresh) group.owner.set(id, openOwner);
          continue;
        }
        let key: string;
        if (owners.length) {
          const root = String(owners[0].source_alarm_key).replace(/:R\d+$/, '');
          let n = group.rows.filter((row: any) => row.source_alarm_key === root || String(row.source_alarm_key).startsWith(root + ':R')).length;
          while (group.keys.has(`${root}:R${n}`)) n++;
          key = `${root}:R${n}`;
        } else {
          key = `ALARM:${groupKey}`;
          for (let n = 2; group.keys.has(key); n++) key = `ALARM:${groupKey}:SEG${n}`;
        }
        const alarmId = await this.insertAlarm(tx, actor.factory, key, part);
        createdCount++;
        const created = (await tx.query('SELECT * FROM m05.alarm_event WHERE id = $1', [alarmId])).rows[0];
        group.rows.push(created);
        group.keys.add(key);
        for (const id of part.records) group.owner.set(id, created);
      }
      return {
        total_fail_points: failPoints.length,
        created_alarms: createdCount,
        updated_alarms: updatedCount,
        clusters_formed: clusters.length,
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
        JSON.stringify({ records: cl.records, initial_count: cl.sampleCount }),
      ]
    );
    await tx.query(
      `INSERT INTO m05.alarm_action(id, alarm_id, action, actor_id, actor_name, from_state, to_state, opinion, occurred_at)
       VALUES($1, $2, 'TRIGGER', 'SYSTEM', '质量检测引擎', NULL, 'PENDING', '连续超限采样自动合并，触发质量报警', $3)`,
      [randomUUID(), alarmId, cl.firstSampleTime]
    );
    return alarmId;
  }

  /** 把超限点并入未结案的报警；按 record_id 去重，返回是否有变化。 */
  private async mergeIntoAlarm(tx: Pick<PoolClient, 'query'>, cur: any, cl: Cluster): Promise<boolean> {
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
    if (!(countChanged || startChanged || endChanged || peakChanged || recordsChanged)) return false;

    const nextSnapshot = {
      ...prevSnap,
      records: mergedRecords,
      initial_count: prevSnap.initial_count ?? cl.sampleCount,
    };
    await tx.query(
      `UPDATE m05.alarm_event
       SET sample_count = $1,
           start_position_m = $2,
           end_position_m = $3,
           peak_value = $4,
           trigger_snapshot = $5,
           updated_at = now()
       WHERE id = $6`,
      [
        newCount,
        newStartDec ? newStartDec.toFixed() : null,
        newEndDec ? newEndDec.toFixed() : null,
        newPeakDec.toFixed(),
        JSON.stringify(nextSnapshot),
        cur.id,
      ]
    );
    return true;
  }
}
