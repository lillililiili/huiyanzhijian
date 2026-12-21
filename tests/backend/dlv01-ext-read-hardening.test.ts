import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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

test('DLV01 031_ext_read_wire_gap_hardening + provision-external-readonly + MeasurementImportService real-DB regression', async () => {
  const adminBaseUrl = resolveLocalPgAdminUrl();
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const tempDb = `hy_dlv01_test_${suffix}`;
  const tempRole = `hy_dlv01_reader_${suffix}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hy-dlv01-ext-'));
  const outJson = path.join(tempDir, 'external-readonly-access.json');

  const adminPool = new PgPool({ connectionString: adminBaseUrl });
  try {
    await adminPool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hy_runtime') THEN
          CREATE ROLE hy_runtime NOLOGIN;
        END IF;
      END $$;
    `);
    await adminPool.query(`CREATE DATABASE ${tempDb}`);
  } catch (err) {
    await adminPool.end();
    throw err;
  }

  const testDbUrl = new URL(adminBaseUrl);
  testDbUrl.pathname = `/${tempDb}`;
  process.env.DATABASE_URL = testDbUrl.toString();

  const dbPool = new PgPool({ connectionString: testDbUrl.toString() });
  let platformDbModule: any = null;

  try {
    const migrationsDir = path.resolve(__dirname, '../../apps/platform/db/migrations');
    await runMigrations({ connectionString: testDbUrl.toString(), directory: migrationsDir }, () => {});

    // Seed factory, line, process, device, and catalog specifications
    await dbPool.query(`
      INSERT INTO m01.factory (id, code, name, timezone, status)
      VALUES ('factory-local', 'LOCAL', '本地联调工厂', 'Asia/Shanghai', 'ACTIVE')
      ON CONFLICT (id) DO NOTHING
    `);
    await dbPool.query(`
      INSERT INTO m01.production_line (id, factory_id, code, name)
      VALUES ('line-jx', 'factory-local', 'line-jx', '铜丝屏蔽产线')
      ON CONFLICT (id) DO NOTHING
    `);
    await dbPool.query(`
      INSERT INTO m01.inspection_process (id, factory_id, code, name)
      VALUES ('process-jx', 'factory-local', 'process-jx', '铜丝屏蔽工序')
      ON CONFLICT (id) DO NOTHING
    `);
    await dbPool.query(`
      INSERT INTO m01.product_specification (
        id, factory_id, code, name, voltage_kv, conductor_area_mm2, core_count, shield_structure, enabled, source_metadata
      ) VALUES
        ('spec-placeholder', 'factory-local', 'SP110-800', '110kV 800mm² 默认占位规格', 110, 800, 1, 'WIRE', true, '{}'::jsonb),
        ('spec-confirmed', 'factory-local', 'SP220-1200', '220kV 1200mm² 客户派工规格', 220, 1200, 1, 'WIRE', true, '{}'::jsonb)
      ON CONFLICT (id) DO NOTHING
    `);
    await dbPool.query(`
      INSERT INTO m01.device (
        id, factory_id, line_id, process_id, code, name, metric_code, model, enabled,
        data_environment, capability_version, raw_schema_versions, source_identification, source_metadata
      ) VALUES (
        'HY-JX-01', 'factory-local', 'line-jx', 'process-jx', 'HY-JX-01', '铜丝屏蔽间隙视觉检测一体机',
        'WIRE_GAP', 'WIE-TS-3220', true, 'REAL', 'v1', ARRAY['inspur-gap-http.v1'], 'SAMPLE_ID', '{}'::jsonb
      )
      ON CONFLICT (id) DO NOTHING
    `);
    await dbPool.query(`
      INSERT INTO m02.work_order (id, factory_id, source_system, external_code, specification_id)
      VALUES ('wo-real-1', 'factory-local', 'ODM_AUTO', 'P-20261220-01', 'spec-placeholder')
    `);
    await dbPool.query(`
      INSERT INTO m02.cable_spool (id, factory_id, work_order_id, spool_code)
      VALUES ('sp-real-1', 'factory-local', 'wo-real-1', 'P-20261220-01')
    `);

    // 1. REAL task with PLACEHOLDER_UNSPECIFIED spec (should appear in ext_read with NULL spec fields!)
    await dbPool.query(`
      INSERT INTO m02.inspection_task (
        id, factory_id, task_code, work_order_id, spool_id, device_id, process_id, specification_id,
        metric_code, planned_length_m, data_environment, state, recipe_version_id, rule_snapshot, context_snapshot,
        started_at, ended_at, report_excluded
      ) VALUES (
        'task-real-unspec', 'factory-local', '261220090001', 'wo-real-1', 'sp-real-1', 'HY-JX-01', 'process-jx', 'spec-placeholder',
        'WIRE_GAP', 1000, 'REAL', 'ENDED', NULL,
        '{"comparison":null}'::jsonb,
        '{"specification_source":"PLACEHOLDER_UNSPECIFIED","specification":{"id":"spec-placeholder","code":"SP110-800"},"scan_execution":{"round":2}}'::jsonb,
        '2026-12-20T01:00:00Z', '2026-12-20T01:10:00Z', false
      )
    `);

    // 2. REAL task with report_excluded = true (voided round — must be hidden from ext_read!)
    await dbPool.query(`
      INSERT INTO m02.inspection_task (
        id, factory_id, task_code, work_order_id, spool_id, device_id, process_id, specification_id,
        metric_code, planned_length_m, data_environment, state, recipe_version_id, rule_snapshot, context_snapshot,
        started_at, ended_at, report_excluded
      ) VALUES (
        'task-real-void', 'factory-local', '261220080001', 'wo-real-1', 'sp-real-1', 'HY-JX-01', 'process-jx', 'spec-confirmed',
        'WIRE_GAP', 1000, 'REAL', 'ENDED', NULL,
        '{"comparison":{"operator":"LTE","upper":"3.0"}}'::jsonb,
        '{"specification_source":"DISPATCH_MATCHED"}'::jsonb,
        '2026-12-20T00:00:00Z', '2026-12-20T00:10:00Z', true
      )
    `);

    // 3. SIMULATED task (must be hidden from ext_read by default!)
    await dbPool.query(`
      INSERT INTO m02.inspection_task (
        id, factory_id, task_code, work_order_id, spool_id, device_id, process_id, specification_id,
        metric_code, planned_length_m, data_environment, state, recipe_version_id, rule_snapshot, context_snapshot,
        started_at, ended_at, report_excluded
      ) VALUES (
        'task-sim-1', 'factory-local', '261220070001', 'wo-real-1', 'sp-real-1', 'HY-JX-01', 'process-jx', 'spec-confirmed',
        'WIRE_GAP', 1000, 'SIMULATED', 'ENDED', NULL,
        '{"comparison":{"operator":"LTE","upper":"3.0"}}'::jsonb,
        '{"specification_source":"USER_CONFIRMED"}'::jsonb,
        '2026-12-19T23:00:00Z', '2026-12-19T23:10:00Z', false
      )
    `);

    // Verify MeasurementImportService blocks empty string coercion to 0 and rejects unconfigured dynamic task
    platformDbModule = await import('../../apps/platform/infrastructure/db');
    const { MeasurementImportService } = await import('../../apps/platform/modules/m04-measurements/import');
    const importSvc = new MeasurementImportService();
    const actor = {
      id: 'u-qa',
      kind: 'USER',
      factory: 'factory-local',
      permissions: ['data:read', 'task:write'],
      devices: [],
      environment: null,
    } as any;

    const emptyCheck = await importSvc.parse(
      actor,
      {
        task_id: 'task-real-unspec',
        rows: [{ position_m: '   ', value: '', sample_time: '2026-12-20T01:02:00Z' }],
      },
      dbPool
    );
    assert.equal(emptyCheck.valid, false, 'Empty position_m/value strings must NEVER be coerced to 0');
    assert.equal(emptyCheck.rows[0].errors.length >= 2, true);

    await assert.rejects(
      () =>
        importSvc.submit(
          { actor, requestId: 'req-dlv01-1', traceId: 'tr-dlv01-1', ip: '127.0.0.1' } as any,
          {
            task_id: 'task-real-unspec',
            rows: [{ position_m: 10, value: 2.5, sample_time: '2026-12-20T01:02:00Z' }],
          },
          undefined,
          dbPool
        ),
      (err: any) => err?.code === 'MANUAL_IMPORT_RULE_REQUIRED' && err?.status === 422
    );

    // Insert measurements: 1 PASS (no archived image), 1 FAIL (with archived image + REVIEWED FALSE_ALARM), 1 SIMULATED, 1 VOIDED
    let seq = 0;
    const insertSample = async (opts: {
      id: string;
      taskId: string;
      env: 'REAL' | 'SIMULATED';
      val: string;
      res: 'PASS' | 'FAIL';
      srcKey: string;
    }) => {
      seq++;
      await dbPool.query(
        `INSERT INTO m04.measurement_record (
          id, factory_id, device_id, task_id, source_record_key, capture_session_id, capture_sequence,
          sample_kind, sample_time, received_at, time_source, position_m, position_quality,
          source_type, data_environment, data_status, receipt_status, raw_payload, payload_hash, schema_version
        ) VALUES (
          $1, 'factory-local', 'HY-JX-01', $2, $3, 'sess-1', $4,
          'NEW_SAMPLE', '2026-12-20T01:05:00Z', '2026-12-20T01:05:01Z', 'DEVICE', 12.5, 'KNOWN',
          'DEVICE_HTTP', $5, 'VALID', 'STORED',
          '{"raw":{"data":{"vendor_record_json":"{\\"coreSpeed\\":18.6,\\"buildPicPath\\":\\"E:\\\\\\\\pic\\\\\\\\local.jpg\\"}"}}}'::jsonb,
          repeat('b', 64), '1.0'
        )`,
        [opts.id, opts.taskId, opts.srcKey, seq, opts.env]
      );
      await dbPool.query(
        `INSERT INTO m04.measurement_value (
          record_id, metric_code, value, unit, data_status, source_quality_result, method_id, window_definition
        ) VALUES ($1, 'WIRE_GAP', $2, 'mm', 'VALID', $3, 'inspur-gap-http.v1', '{}'::jsonb)`,
        [opts.id, opts.val, opts.res]
      );
      await dbPool.query(
        `INSERT INTO m04.measurement_evaluation (record_id, version, quality_result, rule_snapshot, evaluated_at)
         VALUES ($1, 1, $2, '{"comparison":{"operator":"LTE","upper":"3.0"}}'::jsonb, '2026-12-20T01:05:01Z')`,
        [opts.id, opts.res]
      );
      await dbPool.query(
        `INSERT INTO m04.measurement_qualification (record_id, version, eligibility)
         VALUES ($1, 1, 'EFFECTIVE')`,
        [opts.id]
      );
      await dbPool.query(
        `INSERT INTO m04.measurement_projection (record_id, numeric_value, calculation_version)
         VALUES ($1, $2, 'v1')`,
        [opts.id, opts.val]
      );
    };

    await insertSample({ id: 'rec-real-pass', taskId: 'task-real-unspec', env: 'REAL', val: '2.10', res: 'PASS', srcKey: 'SRC:1' });
    await insertSample({ id: 'rec-real-fail', taskId: 'task-real-unspec', env: 'REAL', val: '3.65', res: 'FAIL', srcKey: 'SRC:2' });
    await insertSample({ id: 'rec-void-1', taskId: 'task-real-void', env: 'REAL', val: '2.00', res: 'PASS', srcKey: 'SRC:3' });
    await insertSample({ id: 'rec-sim-1', taskId: 'task-sim-1', env: 'SIMULATED', val: '2.00', res: 'PASS', srcKey: 'SRC:4' });

    // Archive evidence image for rec-real-fail + close alarm as FALSE_ALARM
    await dbPool.query(`
      INSERT INTO m04.evidence_file (
        id, factory_id, source_device_id, data_environment, upload_id, source_record_key,
        storage_key, content_type, byte_size, sha256, availability
      ) VALUES (
        'ev-real-fail-1', 'factory-local', 'HY-JX-01', 'REAL', 'up-1', 'SRC:2',
        '2026/12/rec-real-fail.jpg', 'image/jpeg', 1024, repeat('a', 64), 'AVAILABLE'
      )
    `);
    await dbPool.query(`
      INSERT INTO m05.alarm_event (
        id, factory_id, device_id, task_id, spool_id, work_order_id, source_alarm_key,
        alarm_type, metric_code, severity, lifecycle, handling_state, disposition,
        sample_count, start_position_m, end_position_m, peak_value, unit,
        trigger_snapshot, triggered_at
      ) VALUES (
        'alm-real-1', 'factory-local', 'HY-JX-01', 'task-real-unspec', 'sp-real-1', 'wo-real-1', 'ALM:SRC:2',
        'QUALITY', 'WIRE_GAP', 'CRITICAL', 'RECOVERED', 'REVIEWED', 'FALSE_ALARM',
        1, 12.5, 12.5, 3.65, 'mm',
        '{"records":["rec-real-fail"]}'::jsonb, '2026-12-20T01:05:01Z'
      )
    `);

    // Provision external read-only account via script
    const scriptPath = path.resolve(__dirname, '../../apps/platform/scripts/provision-external-readonly.mjs');
    execFileSync(process.execPath, [scriptPath, '--role', tempRole, '--out', outJson], {
      env: { ...process.env, MIGRATION_DATABASE_URL: testDbUrl.toString() },
      stdio: 'pipe',
    });

    const creds = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(creds.username, tempRole);
    assert.equal('dispatch_sync_account' in creds, false, 'Read-only JSON must never bundle writable credentials');

    // Connect strictly as external reader role and query full 30-col & 28-col views
    const readerUrl = new URL(testDbUrl.toString());
    readerUrl.username = creds.username;
    readerUrl.password = creds.password;
    const readerPool = new PgPool({ connectionString: readerUrl.toString() });
    try {
      const mRes = await readerPool.query('SELECT * FROM ext_read.v_wire_gap_measurements ORDER BY record_id ASC');
      assert.equal(mRes.fields.length, 30, 'v_wire_gap_measurements must expose 30 columns');
      assert.deepEqual(
        mRes.rows.map((r: any) => r.record_id),
        ['rec-real-fail', 'rec-real-pass'],
        'Must include REAL active task rows and exclude SIMULATED + report_excluded rows'
      );

      const failRow = mRes.rows[0];
      const passRow = mRes.rows[1];
      // Placeholder SP110-800 must be suppressed to NULL
      assert.equal(failRow.specification_code, null);
      assert.equal(failRow.specification_name, null);
      assert.equal(failRow.voltage_kv, null);
      assert.equal(failRow.conductor_area_mm2, null);
      assert.equal(failRow.core_count, null);
      // Central archived image exposed on failRow, local E:\pic\ dead path suppressed on passRow
      assert.equal(failRow.has_archived_image, true);
      assert.equal(failRow.image_url, '/api/v1/measurements/rec-real-fail/image');
      assert.equal(failRow.alarm_conclusion_cn, '误报');
      assert.equal(failRow.round_no, 2);

      assert.equal(passRow.has_archived_image, false);
      assert.equal(passRow.image_url, null);
      assert.equal(passRow.alarm_conclusion_cn, null);

      const tRes = await readerPool.query('SELECT * FROM ext_read.v_wire_gap_tasks');
      assert.equal(tRes.fields.length, 34, 'v_wire_gap_tasks must expose 28 original + 6 appended 032 columns');
      assert.equal(tRes.rows.length, 1);
      assert.equal(tRes.rows[0].task_id, 'task-real-unspec');
      assert.equal(tRes.rows[0].specification_code, null);
      assert.equal(Number(tRes.rows[0].round_no), 2);
      assert.equal(Number(tRes.rows[0].false_alarm_samples), 1);
      // 032: 1 FAIL already confirmed as FALSE_ALARM -> 0 effective fails, 100.00% (same as quality report), verdict PASS
      assert.equal(Number(tRes.rows[0].effective_failed_samples), 0);
      assert.equal(Number(tRes.rows[0].pending_alarm_samples), 0);
      assert.equal(Number(tRes.rows[0].compliance_rate), 100);
      assert.equal(tRes.rows[0].verdict, 'PASS');
      assert.equal(tRes.rows[0].verdict_cn, '合格');

      // Verify write and internal table accesses are strictly denied
      await assert.rejects(() => readerPool.query('SELECT count(*) FROM ext_read.incoming_dispatch_order'));
      await assert.rejects(() => readerPool.query('SELECT count(*) FROM m00.app_user'));
    } finally {
      await readerPool.end();
    }
  } finally {
    if (platformDbModule?.pool?.end) {
      try {
        await platformDbModule.pool.end();
      } catch {}
    }
    await dbPool.end();
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS ${tempDb} WITH (FORCE)`);
    } catch {}
    try {
      await adminPool.query(`DROP ROLE IF EXISTS ${tempRole}`);
    } catch {}
    await adminPool.end();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
