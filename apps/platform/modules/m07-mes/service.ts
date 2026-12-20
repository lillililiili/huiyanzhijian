import {assertDatabaseViews} from '../../infrastructure/database-readiness';
import {completedTaskContext} from '../m02-tasks/completion-api';
import {taskFinalReport} from '../m06-quality/completion-api';
import {inspectionPayload} from './report-payload';
import type { PoolClient } from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import { pool, transaction } from '../../infrastructure/db';
import { requireValue } from '../../infrastructure/errors';
import type { Actor } from '../m00-identity/api';
import { allow } from '../m00-identity/api';
import { MesClient } from './client';

export type MesDeliveryStatus = 'PENDING' | 'SENDING' | 'SENT' | 'ACKNOWLEDGED' | 'REJECTED' | 'RETRYING' | 'FAILED';

export interface MesDeliveryFilter {
  status?: string;
  state?: 'PENDING' | 'SENDING' | 'SENT' | 'FAILED';
  task_id?: string;
  spool_id?: string;
  limit?: number;
  after_id?: string;
}

export function computeDeliveryStatus(row: any): MesDeliveryStatus {
  if (row.business_ack) return 'ACKNOWLEDGED';
  if (row.state === 'SENT') return 'SENT';
  if (row.state === 'SENDING') return 'SENDING';
  if (row.state === 'PENDING') return 'PENDING';
  if (row.state === 'FAILED') {
    const err = String(row.last_error || '');
    if (/^(MES_REJECTED:|INVALID_|REJECTED|400\b|BAD_REQUEST)/.test(err)) {
      return 'REJECTED';
    }
    if (Number(row.attempt_count) < Number(row.max_attempts) && row.next_attempt_at) {
      return 'RETRYING';
    }
    return 'FAILED';
  }
  return row.state as MesDeliveryStatus;
}

export class MesService {
  private workerTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;

  /**
   * 启动出站 Worker 轮询机制
   */
  startOutboxWorker(intervalMs = 3000) {
    if (this.workerTimer) return;
    this.workerTimer = setInterval(async () => {
      try {
        await this.processOutboxBatch(10);
      } catch (err) {
        console.error('[MES Outbox Worker Error]', err);
      }
    }, intervalMs);
    // 不阻止 Node 进程退出
    if (this.workerTimer.unref) {
      this.workerTimer.unref();
    }
  }

  /**
   * 停止出站 Worker
   */
  stopOutboxWorker() {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
  }

  /**
   * 确保兼容视图 m07.measurement_outbox 存在
   */
  async ensureViews(db: Pick<PoolClient, 'query'> = pool) {
    // Compatibility method: check only; DDL belongs to the migration role.
    await assertDatabaseViews(db,['m07.measurement_outbox']);
  }

  /**
   * 查询 MES 出站队列记录（支持管理员控制与对账筛选，兼容 outbox 与 deliveries）
   */
  async list(actor: Actor, filter: MesDeliveryFilter, db: Pick<PoolClient, 'query'> = pool) {
    allow(actor, 'data:read', 'USER');

    const conditions: string[] = ['factory_id = $1'];
    const values: any[] = [actor.factory];
    let idx = 2;

    if (filter.state) {
      conditions.push(`state = $${idx++}`);
      values.push(filter.state);
    }
    if (filter.task_id) {
      conditions.push(`task_id = $${idx++}`);
      values.push(filter.task_id);
    }
    if (filter.spool_id) {
      conditions.push(`spool_id = $${idx++}`);
      values.push(filter.spool_id);
    }
    if (filter.after_id) {
      conditions.push(`id::text > $${idx++}`);
      values.push(filter.after_id);
    }

    const limit = Math.min(Math.max(Number(filter.limit) || 50, 1), 100);
    values.push(limit + 1);

    const sql = `
      SELECT id, factory_id, endpoint_id, task_id, spool_id, work_order_id,
             business_key, message_type, state, attempt_count, max_attempts,
             business_ack,
             to_char(next_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_attempt_at,
             to_char(acked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS acked_at,
             last_error, payload,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
      FROM m07.mes_delivery
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${idx}
    `;

    const rawRows = (await db.query(sql, values)).rows;
    let items = rawRows.map((r) => ({
      ...r,
      status: computeDeliveryStatus(r),
    }));

    if (filter.status) {
      const want = filter.status.toUpperCase();
      items = items.filter((it) => it.status === want);
    }

    const more = items.length > limit;
    const paged = items.slice(0, limit);

    return {
      items: paged,
      total: paged.length,
      has_more: more,
      next_cursor: more ? paged.at(-1)?.id : null,
    };
  }

  /** Freeze only the first valid report. Replaying completion must not alter its key, payload or receipt. */
  async enqueueTask(actor: Actor, taskId: string, db: Pick<PoolClient, 'query'> = pool) {
    allow(actor, 'task:write', 'USER');
    const enqueue = async (tx: Pick<PoolClient, 'query'>) => {
      const businessKey = 'TASK-QC:' + taskId;
      const existing = await tx.query(
        'SELECT id,state,attempt_count,max_attempts,next_attempt_at,business_ack,last_error,payload ' +
        'FROM m07.mes_delivery WHERE factory_id=$1 AND business_key=$2', [actor.factory, businessKey]);
      if (existing.rows.length) return this.deliveryInfo(existing.rows[0]);

      const task = await completedTaskContext(tx, actor.factory, taskId);
      requireValue(task, 'RESOURCE_NOT_FOUND', '检测任务不存在', 404);
      requireValue(task.state === 'ENDED' && task.ended_at, 'MES_TASK_NOT_ENDED', '检测任务尚未完工，未发送', 422);
      const report = await taskFinalReport(tx, actor.factory, task);
      const payload = inspectionPayload(actor, task, report);
      const { rows } = await tx.query(
        `INSERT INTO m07.mes_delivery(
          id,factory_id,endpoint_id,task_id,spool_id,work_order_id,business_key,
          message_type,state,attempt_count,max_attempts,payload,payload_hash,next_attempt_at
        ) VALUES(
          $1,$2,(SELECT id FROM m07.mes_endpoint WHERE factory_id=$2 AND enabled ORDER BY id LIMIT 1),
          $3,$4,$5,$6,'INSPECTION_REPORT','PENDING',0,5,$7,$8,now()
        ) ON CONFLICT(factory_id,business_key) DO NOTHING
        RETURNING id,state,payload`,
        [payload.delivery_id, actor.factory, task.id, task.spool_id, task.work_order_id, businessKey,
          JSON.stringify(payload), createHash('sha256').update(JSON.stringify(payload)).digest('hex')],
      );
      // If a concurrent writer won the unique key, fetch its committed snapshot, never overwrite it.
      const row = rows[0] ?? (await tx.query(
        'SELECT id,state,attempt_count,max_attempts,next_attempt_at,business_ack,last_error,payload ' +
        'FROM m07.mes_delivery WHERE factory_id=$1 AND business_key=$2', [actor.factory, businessKey])).rows[0];
      return this.deliveryInfo(row);
    };
    return db === pool ? transaction(enqueue) : enqueue(db);
  }

  private deliveryInfo(row: any) {
    return {
      delivery_id: row.id, state: row.state, status: computeDeliveryStatus(row),
      verdict: row.payload?.overall_verdict, ack_code: row.business_ack || undefined,
      error: row.last_error || undefined,
    };
  }

  async enqueueAndDeliver(actor: Actor, taskId: string) {
    const enq = await this.enqueueTask(actor, taskId);
    if (enq.state !== 'PENDING') return enq;
    const {item} = await this.deliver(pool, actor.factory, enq.delivery_id, false);
    return item;
  }

  /** A single conditional UPDATE claims a row across workers and manual requests.
   * No open transaction or pool connection is held while waiting for the receiver.
   */
  private async deliver(db: Pick<PoolClient, 'query'>, factory: string, id: string, manual: boolean) {
    const claim = await db.query(
      `WITH claimed AS (
        UPDATE m07.mes_delivery d SET state='SENDING', updated_at=now()
        WHERE d.factory_id=$1 AND d.id=$2 AND d.business_ack IS NULL AND d.state IN ('PENDING','FAILED')
          AND ($3::boolean OR (d.attempt_count < d.max_attempts AND
            ((d.state='PENDING' AND d.next_attempt_at IS NULL) OR d.next_attempt_at <= now())))
        RETURNING d.*
      )
      SELECT c.*,ep.base_url,ep.api_token,ep.secret_key,ep.timeout_ms FROM claimed c
      LEFT JOIN m07.mes_endpoint ep ON ep.factory_id=c.factory_id AND ep.id=c.endpoint_id AND ep.enabled`,
      [factory, id, manual],
    );
    const row = claim.rows[0];
    if (!row) {
      const current = (await db.query('SELECT * FROM m07.mes_delivery WHERE factory_id=$1 AND id=$2', [factory,id])).rows[0];
      requireValue(current, 'RESOURCE_NOT_FOUND', '投递记录不存在', 404);
      return {processed: false, item: this.deliveryInfo(current)};
    }

    let ack: string | null = null;
    let error: string | null = null;
    let backoff: number | null = null;
    let attempt = row.attempt_count;
    if (!row.base_url) {
      error = 'ENDPOINT_NOT_CONFIGURED';
    } else if (row.payload?.delivery_id !== row.id) {
      // Old conflicting records are retained for manual reconciliation, never signed under a different ID.
      error = 'MES_PAYLOAD_ID_MISMATCH';
    } else {
      const client = new MesClient({
        endpointUrl: row.base_url, apiToken: row.api_token, secretKey: row.secret_key,
        timeoutMs: row.timeout_ms || 5000,
      });
      const result = await client.deliverReport(row.payload, row.id);
      attempt++;
      if (result.success && result.ackCode) {
        ack = result.ackCode;
      } else {
        const code = /^[A-Z0-9_]{1,64}$/.test(result.errorCode || '') ? result.errorCode : 'HTTP_ERROR';
        error = result.rejected ? 'MES_REJECTED:' + code : code || 'HTTP_ERROR';
        if (!result.rejected && attempt < row.max_attempts) {
          const delays = [10,30,60,300,900];
          backoff = delays[Math.min(attempt - 1, delays.length - 1)];
        }
      }
    }

    const {rows} = await db.query(
      `UPDATE m07.mes_delivery SET state=$3,attempt_count=$4,business_ack=$5,
       acked_at=CASE WHEN $5::text IS NULL THEN NULL ELSE now() END,last_error=$6,
       next_attempt_at=CASE WHEN $7::integer IS NULL THEN NULL ELSE now() + $7 * interval '1 second' END,
       updated_at=now()
       WHERE factory_id=$1 AND id=$2 AND state='SENDING' AND business_ack IS NULL
       RETURNING id,state,attempt_count,max_attempts,next_attempt_at,business_ack,last_error,payload`,
      [factory,id,ack ? 'SENT' : 'FAILED',attempt,ack,error,backoff],
    );
    requireValue(rows[0], 'MES_DELIVERY_CHANGED', '投递状态已变化，请刷新后核对', 409);
    return {processed: true, item: this.deliveryInfo(rows[0])};
  }

  async processOutboxBatch(batchSize = 10, db: Pick<PoolClient, 'query'> = pool, factoryId?: string) {
    const counts = {processed: 0, success: 0, failed: 0};
    if (this.isProcessing) return counts;
    this.isProcessing = true;
    try {
      const limit = Math.min(100, Math.max(1, Math.trunc(batchSize) || 10));
      const {rows} = await db.query(
        `SELECT id,factory_id FROM m07.mes_delivery
         WHERE state IN ('PENDING','FAILED') AND business_ack IS NULL AND attempt_count < max_attempts
           AND ((state='PENDING' AND next_attempt_at IS NULL) OR next_attempt_at <= now())
           AND ($2::text IS NULL OR factory_id=$2)
         ORDER BY created_at,id LIMIT $1`,
        [limit, factoryId ?? null],
      );
      for (const candidate of rows) {
        const result = await this.deliver(db, candidate.factory_id, candidate.id, false);
        if (!result.processed) continue;
        counts.processed++;
        if (result.item.status === 'ACKNOWLEDGED') counts.success++;
        else counts.failed++;
      }
      return counts;
    } finally {
      this.isProcessing = false;
    }
  }

  async retry(actor: Actor, deliveryId: string) {
    allow(actor, 'task:write', 'USER');
    const {item} = await this.deliver(pool, actor.factory, deliveryId, true);
    return {id: item.delivery_id, state: item.state, status: item.status, ack_code: item.ack_code, error: item.error};
  }

  /**
   * 平台内置的 MES 模拟接收桩（用于本地端到端自闭环与契约验证）
   */
  mockReceiver(body: any, headers: Record<string, any>) {
    const idempKey = headers['x-idempotency-key'] || randomUUID();
    const sig = headers['x-signature'];

    if (!sig) {
      return {
        code: 4001,
        error_code: 'MISSING_SIGNATURE',
        message: '缺少 X-Signature 签名报文头',
      };
    }

    if (!body?.spool_code) {
      return {
        code: 4002,
        error_code: 'INVALID_SPOOL_CODE',
        message: '线缆盘号缺失，MES拒绝入库',
      };
    }

    return {
      code: 0,
      message: 'SUCCESS',
      data: {
        ack_code: `MES-ACK-${idempKey.slice(0, 8).toUpperCase()}`,
        received_at: new Date().toISOString(),
        spool_code: body?.spool_code,
        verdict: body?.overall_verdict,
        status: 'ACCEPTED',
      },
    };
  }
}
