import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from '../../apps/platform/node_modules/pg/lib/index.js';
import { runMigrations } from '../../apps/platform/db/migration-runner';

const PgPool: any = (pg as any).Pool;

function resolveLocalPgAdminUrl(): string {
  if (process.env.TEST_PG_ADMIN_URL) return process.env.TEST_PG_ADMIN_URL;
  const envOut = execFileSync(
    'docker',
    ['inspect', 'huiyan-b1-database-1', '--format', '{{range .Config.Env}}{{println .}}{{end}}'],
    { encoding: 'utf8' }
  );
  const kv = new Map(
    envOut
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx), line.slice(idx + 1)] as const;
      })
  );
  const user = kv.get('POSTGRES_USER') || 'postgres';
  const pass = kv.get('POSTGRES_PASSWORD') || '';
  const hostPort = process.env.TEST_PG_HOST_PORT || '127.0.0.1:4193';
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${hostPort}/postgres`;
}

test('032 ext_read tasks verdict / compliance aligned with quality report + task changes view keeps voided rounds', async () => {
  const adminBaseUrl = resolveLocalPgAdminUrl();
  const tempDb = `hy_ext032_test_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const adminPool = new PgPool({ connectionString: adminBaseUrl });
  await adminPool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hy_runtime') THEN
        CREATE ROLE hy_runtime NOLOGIN;
      END IF;
    END $$;
  `);
  await adminPool.query(`CREATE DATABASE ${tempDb}`);
  const dbUrl = new URL(adminBaseUrl);
  dbUrl.pathname = `/${tempDb}`;
  const db = new PgPool({ connectionString: dbUrl.toString() });

  try {
    await runMigrations(
      { connectionString: dbUrl.toString(), directory: path.resolve(__dirname, '../../apps/platform/db/migrations') },
      () => {}
    );
    // Idempotent re-run must be a no-op
    await runMigrations(
      { connectionString: dbUrl.toString(), directory: path.resolve(__dirname, '../../apps/platform/db/migrations') },
      () => {}
    );

    await db.query(`INSERT INTO m01.factory (id, code, name, timezone, status) VALUES ('factory-local','LOCAL','本地','Asia/Shanghai','ACTIVE') ON CONFLICT (id) DO NOTHING`);
    await db.query(`INSERT INTO m01.production_line (id, factory_id, code, name) VALUES ('line-jx','factory-local','line-jx','铜丝屏蔽产线') ON CONFLICT (id) DO NOTHING`);
    await db.query(`INSERT INTO m01.inspection_process (id, factory_id, code, name) VALUES ('process-jx','factory-local','process-jx','铜丝屏蔽工序') ON CONFLICT (id) DO NOTHING`);
    await db.query(`
      INSERT INTO m01.product_specification (id, factory_id, code, name, voltage_kv, conductor_area_mm2, core_count, shield_structure, enabled, source_metadata)
      VALUES ('spec-1','factory-local','SP110-800','占位',110,800,1,'WIRE',true,'{}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    await db.query(`
      INSERT INTO m01.device (id, factory_id, line_id, process_id, code, name, metric_code, model, enabled,
        data_environment, capability_version, raw_schema_versions, source_identification, source_metadata)
      VALUES ('HY-JX-01','factory-local','line-jx','process-jx','HY-JX-01','铜丝屏蔽间隙检测设备','WIRE_GAP','WIE-TS-3220',true,
        'REAL','v1',ARRAY['inspur-gap-http.v1'],'SAMPLE_ID','{}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    await db.query(`INSERT INTO m02.work_order (id, factory_id, source_system, external_code, specification_id) VALUES ('wo-1','factory-local','ODM_AUTO','RW-20261221-01','spec-1')`);
    await db.query(`INSERT INTO m02.cable_spool (id, factory_id, work_order_id, spool_code) VALUES ('sp-1','factory-local','wo-1','RW-20261221-01')`);

    const insertTask = async (id: string, state: string, round: number, excluded = false) => {
      await db.query(
        `INSERT INTO m02.inspection_task (
          id, factory_id, task_code, work_order_id, spool_id, device_id, process_id, specification_id,
          metric_code, planned_length_m, data_environment, state, recipe_version_id, rule_snapshot, context_snapshot,
          started_at, ended_at, report_excluded
        ) VALUES ($1,'factory-local',$2,'wo-1','sp-1','HY-JX-01','process-jx','spec-1',
          'WIRE_GAP',1000,'REAL',$3,NULL,
          '{"comparison":{"operator":"LTE","upper":"3.0"}}'::jsonb,
          jsonb_build_object('scan_execution', jsonb_build_object('round', $4::int)),
          '2026-12-21T01:00:00Z', CASE WHEN $3 = 'ENDED' THEN '2026-12-21T01:10:00Z'::timestamptz ELSE NULL END, $5)`,
        [id, `CODE-${id}`, state, round, excluded]
      );
    };
    await insertTask('t-pending', 'ENDED', 1);
    await insertTask('t-fail', 'ENDED', 2);
    await insertTask('t-void', 'ENDED', 3, true);
    await insertTask('t-running', 'RUNNING', 4);
    await insertTask('t-empty', 'ENDED', 5);

    let seq = 0;
    const sample = async (id: string, taskId: string, val: string | null, res: 'PASS' | 'FAIL' | 'NOT_EVALUATED') => {
      seq++;
      const status = val === null ? 'MISSING' : 'VALID';
      await db.query(
        `INSERT INTO m04.measurement_record (
          id, factory_id, device_id, task_id, source_record_key, capture_session_id, capture_sequence,
          sample_kind, sample_time, received_at, time_source, position_m, position_quality,
          source_type, data_environment, data_status, receipt_status, raw_payload, payload_hash, schema_version
        ) VALUES ($1,'factory-local','HY-JX-01',$2,$3,'sess-1',$4,
          'NEW_SAMPLE','2026-12-21T01:05:00Z','2026-12-21T01:05:01Z','DEVICE',12.5,'KNOWN',
          'DEVICE_HTTP','REAL',$5,'STORED','{}'::jsonb,repeat('b',64),'1.0')`,
        [id, taskId, `SRC:${id}`, seq, status]
      );
      await db.query(
        `INSERT INTO m04.measurement_value (record_id, metric_code, value, unit, data_status, source_quality_result, method_id, window_definition)
         VALUES ($1,'WIRE_GAP',$2,'mm',$3,$4,'inspur-gap-http.v1','{}'::jsonb)`,
        [id, val, status, res]
      );
      await db.query(
        `INSERT INTO m04.measurement_evaluation (record_id, version, quality_result, rule_snapshot, evaluated_at)
         VALUES ($1,1,$2,'{"comparison":{"operator":"LTE","upper":"3.0"}}'::jsonb,'2026-12-21T01:05:01Z')`,
        [id, res]
      );
      await db.query(`INSERT INTO m04.measurement_qualification (record_id, version, eligibility) VALUES ($1,1,'EFFECTIVE')`, [id]);
      await db.query(`INSERT INTO m04.measurement_projection (record_id, numeric_value, calculation_version) VALUES ($1,$2,'v1')`, [id, val]);
    };

    // t-pending: 3 PASS, 1 MISSING, 2 FAIL (1 confirmed FALSE_ALARM, 1 still unhandled)
    await sample('p1', 't-pending', '2.10', 'PASS');
    await sample('p2', 't-pending', '2.20', 'PASS');
    await sample('p3', 't-pending', '2.30', 'PASS');
    await sample('p-miss', 't-pending', null, 'NOT_EVALUATED');
    await sample('p-fa', 't-pending', '3.40', 'FAIL');
    await sample('p-open', 't-pending', '3.50', 'FAIL');
    // t-fail: 2 PASS, 1 FAIL closed as REWORK
    await sample('f1', 't-fail', '2.00', 'PASS');
    await sample('f2', 't-fail', '2.05', 'PASS');
    await sample('f-rework', 't-fail', '3.60', 'FAIL');
    // t-void: voided round
    await sample('v1', 't-void', '2.00', 'PASS');
    // t-running
    await sample('r1', 't-running', '2.00', 'PASS');

    const alarm = async (id: string, taskId: string, state: string, disposition: string | null, records: string[]) => {
      await db.query(
        `INSERT INTO m05.alarm_event (
          id, factory_id, device_id, task_id, spool_id, work_order_id, source_alarm_key,
          alarm_type, metric_code, severity, lifecycle, handling_state, disposition,
          sample_count, start_position_m, end_position_m, peak_value, unit, trigger_snapshot, triggered_at
        ) VALUES ($1,'factory-local','HY-JX-01',$2,'sp-1','wo-1',$3,
          'QUALITY','WIRE_GAP','CRITICAL',$4,$5,$6,
          $7,12.5,12.5,3.5,'mm',jsonb_build_object('records', $8::jsonb),'2026-12-21T01:05:01Z')`,
        [id, taskId, `ALM:${id}`, state === 'PENDING' ? 'ACTIVE' : 'RECOVERED', state, disposition, records.length, JSON.stringify(records)]
      );
    };
    await alarm('a-fa', 't-pending', 'REVIEWED', 'FALSE_ALARM', ['p-fa']);
    await alarm('a-open', 't-pending', 'PENDING', null, ['p-open']);
    await alarm('a-rework', 't-fail', 'REVIEWED', 'REWORK', ['f-rework']);

    await db.query(
      `INSERT INTO m05.alarm_action (id, alarm_id, action, actor_id, actor_name, from_state, to_state, opinion, occurred_at)
       VALUES (gen_random_uuid(),'a-rework','HANDLE','u-qa','质检员','PENDING','REVIEWED','【现场已处理】','2026-12-21T01:20:00Z')`
    );
    await db.query(
      `INSERT INTO m02.task_report_inclusion_change (id, factory_id, task_id, excluded, reason, actor_id, request_id, task_version, occurred_at)
       VALUES (gen_random_uuid(),'factory-local','t-void',true,'试机调机作废','u-qa','req-1',2,'2026-12-21T01:30:00Z')`
    );

    const tasks = (await db.query('SELECT * FROM ext_read.v_wire_gap_tasks ORDER BY round_no')).rows;
    const tCols = (await db.query('SELECT * FROM ext_read.v_wire_gap_tasks LIMIT 0')).fields.map((f: any) => f.name);
    assert.equal(tCols.length, 34);
    assert.deepEqual(tCols.slice(28), [
      'effective_failed_samples',
      'pending_alarm_samples',
      'unevaluated_samples',
      'compliance_rate',
      'verdict',
      'verdict_cn',
    ]);
    const byId = new Map(tasks.map((r: any) => [r.task_id, r]));

    assert.equal(byId.has('t-void'), false, 'voided round stays hidden from summary view');

    const pending: any = byId.get('t-pending');
    assert.equal(Number(pending.failed_samples), 2, 'original failed_samples still includes false alarm (031 contract)');
    assert.equal(Number(pending.false_alarm_samples), 1);
    assert.equal(Number(pending.effective_failed_samples), 1);
    assert.equal(Number(pending.pending_alarm_samples), 1);
    assert.equal(Number(pending.unevaluated_samples), 1);
    assert.equal(Number(pending.compliance_rate), 75, '3 / (3 + 1) — same as quality report');
    assert.equal(pending.verdict, 'PENDING_REVIEW');
    assert.equal(pending.verdict_cn, '待处理');

    const fail: any = byId.get('t-fail');
    assert.equal(Number(fail.effective_failed_samples), 1);
    assert.equal(Number(fail.pending_alarm_samples), 0);
    assert.equal(Number(fail.compliance_rate), 66.67);
    assert.equal(fail.verdict, 'FAIL');
    assert.equal(fail.verdict_cn, '不合格');

    const running: any = byId.get('t-running');
    assert.equal(running.verdict, 'NOT_FINISHED');
    assert.equal(running.verdict_cn, '未结束');

    const empty: any = byId.get('t-empty');
    assert.equal(empty.compliance_rate, null);
    assert.equal(empty.verdict, 'NOT_EVALUATED');

    const changes = (await db.query('SELECT * FROM ext_read.v_wire_gap_task_changes ORDER BY change_time_bjt, change_id')).rows;
    const voided = changes.find((c: any) => c.change_type === 'VOIDED');
    assert.ok(voided, 'voided round must be visible in changes view');
    assert.equal(voided.task_id, 't-void');
    assert.equal(voided.round_no, 3);
    assert.equal(voided.change_type_cn, '作废（不计入报告）');
    assert.equal(voided.note, '试机调机作废');
    assert.equal(String(voided.change_time_bjt.toISOString?.() ?? voided.change_time_bjt).length > 0, true);
    const closed = changes.find((c: any) => c.change_type === 'ALARM_CLOSED');
    assert.ok(closed);
    assert.equal(closed.task_id, 't-fail');
    assert.equal(closed.note, '现场已处理，1 个超限点');
  } finally {
    await db.end();
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS ${tempDb} WITH (FORCE)`);
    } catch {}
    await adminPool.end();
  }
});
