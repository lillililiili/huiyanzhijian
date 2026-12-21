import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const localEnvPath = path.resolve(__dirname, '../../runtime/b1/local.env');
const hasLocalEnv = fs.existsSync(localEnvPath);

test(
  'SHOP01 M02/M04/M05/M06 shopfloor anomalies: frame/segment alarm episodes, same-second switch, idle resume, per-row standard, disabled-device retry, and post-report backfill warning',
  { skip: !hasLocalEnv && 'runtime/b1/local.env not present', timeout: 90000 },
  async () => {
    const envLines = Object.fromEntries(
      fs.readFileSync(localEnvPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .filter(l => l && !l.startsWith('#') && l.includes('='))
        .map(l => {
          const i = l.indexOf('=');
          return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
        })
    );
    const reqFromPlatform = createRequire(path.resolve(__dirname, '../../apps/platform/package.json'));
    const { Pool } = reqFromPlatform('pg');
    const testDb = `hy_shop01_test_${Date.now()}`;
    const adminUrl = new URL(envLines.MIGRATION_DATABASE_URL);
    adminUrl.pathname = '/postgres';
    const migUrl = new URL(envLines.MIGRATION_DATABASE_URL);
    migUrl.pathname = '/' + testDb;
    const appUrl = new URL(envLines.DATABASE_URL);
    appUrl.pathname = '/' + testDb;

    const adminPool = new Pool({ connectionString: adminUrl.toString(), max: 1 });
    await adminPool.query(`CREATE DATABASE ${testDb}`);
    await adminPool.end();

    Object.assign(process.env, envLines, {
      DATABASE_URL: appUrl.toString(),
      MIGRATION_DATABASE_URL: migUrl.toString(),
      VITE_ENABLED_METRICS: 'WIRE_GAP',
    });

    const { runMigrations } = await import('../../apps/platform/db/migration-runner');
    let platformPool: any = null;
    try {
      await runMigrations(
        { connectionString: migUrl.toString(), directory: path.resolve(__dirname, '../../apps/platform/db/migrations') },
        () => {}
      );
      const { execFileSync } = await import('node:child_process');
      execFileSync(
        process.execPath,
        [path.resolve(__dirname, '../../apps/platform/node_modules/tsx/dist/cli.mjs'), 'db/bootstrap.ts'],
        {
          cwd: path.resolve(__dirname, '../../apps/platform'),
          env: { ...process.env },
          stdio: 'pipe',
        }
      );

      const dbMod = await import('../../apps/platform/infrastructure/db');
      platformPool = dbMod.pool;
      const { IdentityApi } = await import('../../apps/platform/modules/m00-identity/api');
      const { CatalogApi } = await import('../../apps/platform/modules/m01-catalog/api');
      const { RuleApi } = await import('../../apps/platform/modules/m03-rules/api');
      const { TaskApi } = await import('../../apps/platform/modules/m02-tasks/api');
      const { OdmAutoBinding } = await import('../../apps/platform/modules/m02-tasks/odm-auto');
      const { TaskAssociations } = await import('../../apps/platform/modules/m02-tasks/associations');
      const { MeasurementApi } = await import('../../apps/platform/modules/m04-measurements/api');
      const { AlarmService } = await import('../../apps/platform/modules/m05-alarms/service');
      const { PeriodicReports } = await import('../../apps/platform/modules/m06-quality/periodic-reports');

      const identity = new IdentityApi();
      const catalog = new CatalogApi();
      const rules = new RuleApi();
      const tasks = new TaskApi(identity, catalog, rules);
      const odm = new OdmAutoBinding(tasks, identity, catalog, rules);
      const associations = new TaskAssociations(tasks, identity, catalog, rules);
      const measurements = new MeasurementApi(identity, catalog, tasks, rules);
      const alarms = new AlarmService(identity);
      const periodicReports = new PeriodicReports();

      const factory = 'factory-local';
      const device = 'HY-JX-01';
      const userRow = (await platformPool.query("SELECT id FROM m00.app_user WHERE login_name='admin'")).rows[0];
      const deviceActor = { id: 'shop01-dev', kind: 'DEVICE' as const, factory, permissions: ['device:ingest'], devices: [device], environment: 'SIMULATED' };
      const adminActor = {
        id: userRow.id,
        kind: 'USER' as const,
        factory,
        permissions: ['data:read', 'task:write', 'alarms:read', 'alarms:write', 'reports:read', 'reports:write', 'catalog:write'],
        devices: [],
        environment: 'SIMULATED',
      };

      const sess = await measurements.session(
        { actor: deviceActor, requestId: randomUUID() },
        { schema_version: '1.0', device_id: device, client_session_id: 'shop01-sess-1', data_environment: 'SIMULATED', producer_version: 'test' }
      );
      const connId = sess.connection_id;

      // 1. Default unassigned '1' rejected with 422 ODM_DEFAULT_LINE_UNASSIGNED
      await assert.rejects(
        () => odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, { connection_id: connId, line_id: '1', first_sample_time: new Date().toISOString() }),
        (err: any) => err?.status === 422 && err?.code === 'ODM_DEFAULT_LINE_UNASSIGNED'
      );

      // 2. P1-04: Same-second A -> B -> A creates 3 distinct tasks, future finished_at is rejected, and exact-same-instant idle resume opens Round 2
      const tBase = Date.now() - 90000;
      const iso = (offset: number) => new Date(tBase + offset).toISOString();
      const bindA = await odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        line_id: 'SHOP01-A',
        first_sample_time: iso(0),
        last_sample_time: iso(0),
        process_width_mm: '4',
      });
      const bindB = await odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        line_id: 'SHOP01-B',
        first_sample_time: iso(0),
        last_sample_time: iso(0),
        process_width_mm: '4',
      });
      assert.equal(bindB.ended_task_id, bindA.task_id);

      const bindARound2SameSec = await odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        line_id: 'SHOP01-A',
        first_sample_time: iso(0),
        last_sample_time: iso(0),
        process_width_mm: '4',
      });
      assert.notEqual(bindARound2SameSec.task_id, bindA.task_id, 'same-second A -> B -> A must open Round 2 of A');
      assert.equal(bindARound2SameSec.ended_task_id, bindB.task_id);

      await assert.rejects(
        () =>
          odm.finishIdle({ actor: deviceActor, requestId: randomUUID() }, device, {
            connection_id: connId,
            expected_task_id: bindARound2SameSec.task_id,
            finished_at: new Date(Date.now() + 60000).toISOString(),
          }),
        (err: any) => err?.status === 409 && err?.code === 'ODM_TIME_CONFLICT'
      );

      await odm.finishIdle({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        expected_task_id: bindARound2SameSec.task_id,
        finished_at: iso(2000),
      });
      // Exact same millisecond iso(2000) resumption on B (and on A) succeeds cleanly without ODM_TIME_CONFLICT!
      const bindBRound2 = await odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        line_id: 'SHOP01-B',
        first_sample_time: iso(2000),
        last_sample_time: iso(2000),
        process_width_mm: '4',
      });
      assert.notEqual(bindBRound2.task_id, bindB.task_id);

      // 3. Per-record processWidth (no borrowing old 4.0 when null), negative guard, disabled-device retryable receipt, and M05 episode splitting
      const makeRec = (seq: number, offsetMs: number, val: string | null, pw: string | null, pos: string | null, extraRaw: Record<string, any> = {}, seg: string | null = bindBRound2.capture_session_id) => ({
        record_id: `shop01-rec-${seq}`,
        device_id: device,
        capture_session_id: bindBRound2.capture_session_id,
        capture_sequence: String(seq),
        source_record_id: `1000${seq}-0`,
        source_session_id: null,
        source_sequence: null,
        sample_kind: 'NEW_SAMPLE',
        task_id: bindBRound2.task_id,
        binding_id: bindBRound2.binding_id,
        binding_version: bindBRound2.binding_version,
        sample_time: iso(offsetMs),
        time_source: 'SIMULATOR',
        position_m: pos,
        position_quality: pos === null ? 'UNKNOWN' : 'KNOWN',
        position_segment_id: pos === null ? null : seg,
        source_type: 'DEVICE',
        data_environment: 'SIMULATED',
        data_status: val === null ? 'INVALID' : 'VALID',
        recipe_version_id: null,
        values: [
          {
            metric_code: 'WIRE_GAP',
            value: val,
            unit: 'mm',
            data_status: val === null ? 'INVALID' : 'VALID',
            source_quality_result: 'NOT_EVALUATED',
            method_id: null,
            window: { kind: 'INSTANT', definition_id: null, start: null, end: null, position_from_m: null, position_to_m: null },
            reason_code: val === null ? 'VENDOR_NEGATIVE_VALUE_INVALID' : null,
          },
        ],
        raw: {
          schema_version: 'inspur-gap-http.v1',
          data: {
            vendor_record_json: JSON.stringify({ lineId: 'SHOP01-B', processWidth: pw === null ? null : Number(pw) }),
            process_width: pw,
            ...extraRaw,
          },
        },
        evidence_refs: [],
      });

      // Temporarily disable device -> ingest returns retryable REJECTED instead of permanent false
      await platformPool.query("UPDATE m01.device SET enabled=false WHERE id=$1", [device]);
      const disabledRes = await measurements.ingest({ actor: deviceActor, requestId: randomUUID() }, {
        schema_version: '1.0',
        batch_id: 'batch-disabled-1',
        sent_at: new Date().toISOString(),
        records: [makeRec(1, 5000, '4.6', '4', '15.0', { frame_key: 'f1' })],
      });
      assert.equal(disabledRes.items[0].receipt_status, 'REJECTED');
      assert.equal(disabledRes.items[0].retryable, true);
      await platformPool.query("UPDATE m01.device SET enabled=true WHERE id=$1", [device]);

      // P1-02: First arrive f1 (5s) and f3 (15s) FAILs without f2 -> initially 1 merged open alarm;
      // then late PASS frame f2 (10s) arrives -> reconciles into 2 distinct open alarms!
      const ingestFailsFirst = await measurements.ingest({ actor: deviceActor, requestId: randomUUID() }, {
        schema_version: '1.0',
        batch_id: 'batch-ok-1a',
        sent_at: new Date().toISOString(),
        records: [
          makeRec(1, 5000, '4.6', '4', '15.0', { frame_key: 'f1' }),
          makeRec(2, 5000, '4.9', '4', '15.0', { frame_key: 'f1' }),
          makeRec(4, 15000, '4.7', '4', '16.0', { frame_key: 'f3', motion_state: 'STATIONARY_REPEAT' }),
          makeRec(5, 16000, '3.5', null, '16.5', { frame_key: 'f4' }),
          makeRec(7, 17000, '-1.2', '4', '17.0', { frame_key: 'f5' }),
        ],
      });
      assert.equal(ingestFailsFirst.counts.stored, 5);
      await alarms.aggregateFailMeasurements(adminActor, bindBRound2.task_id);
      assert.equal((await alarms.list(adminActor, { task_id: bindBRound2.task_id })).items.length, 1);

      // Now late PASS frame f2 (10s, 15.5m) arrives -> splits open alarm into 2 alarms!
      await measurements.ingest({ actor: deviceActor, requestId: randomUUID() }, {
        schema_version: '1.0',
        batch_id: 'batch-ok-1b-late-pass',
        sent_at: new Date().toISOString(),
        records: [makeRec(3, 10000, '2.1', '4', '15.5', { frame_key: 'f2' })],
      });
      const negStored = (
        await platformPool.query("SELECT r.data_status, p.numeric_value FROM m04.measurement_record r LEFT JOIN m04.measurement_projection p ON p.record_id=r.id WHERE r.source_record_key='shop01-rec-7'")
      ).rows[0];
      assert.equal(negStored.data_status, 'INVALID', 'legacy negative value must be normalized to INVALID');
      assert.equal(negStored.numeric_value, null, 'negative value must never enter projection numeric_value');

      const missingPwEval = (
        await platformPool.query(
          "SELECT e.quality_result FROM m04.measurement_record r JOIN m04.measurement_evaluation e ON e.record_id=r.id WHERE r.source_record_key='shop01-rec-5'"
        )
      ).rows[0];
      assert.equal(missingPwEval.quality_result, 'NOT_EVALUATED', 'missing per-row processWidth must never borrow earlier standard');

      await alarms.aggregateFailMeasurements(adminActor, bindBRound2.task_id);
      const taskAlarms = (await alarms.list(adminActor, { task_id: bindBRound2.task_id })).items;
      assert.equal(taskAlarms.length, 2, 'late intervening PASS frame f2 must split f1 and f3 into 2 distinct alarms');

      // 4. Generate report, then backfill a late FAIL record and verify exact member conservation + post_report_updates + non-ambiguous corrected order lookup
      const gen = await periodicReports.generate(adminActor, { kind: 'TASK_ORDER', line_id: 'SHOP01-B', environment: 'SIMULATED' }, 'rep-shop01-' + randomUUID());
      await measurements.ingest({ actor: deviceActor, requestId: randomUUID() }, {
        schema_version: '1.0',
        batch_id: 'batch-late-backfill',
        sent_at: new Date().toISOString(),
        records: [makeRec(6, 2000, '5.1', '4', '2.0', { frame_key: 'f-late' })],
      });
      await alarms.aggregateFailMeasurements(adminActor, bindBRound2.task_id);
      const allAlarmsAfterLate = (await platformPool.query('SELECT source_alarm_key, trigger_snapshot FROM m05.alarm_event WHERE task_id=$1', [bindBRound2.task_id])).rows;
      const allRefs = allAlarmsAfterLate.flatMap((r: any) => r.trigger_snapshot?.records || []);
      const expectedFailIds = (
        await platformPool.query(
          "SELECT r.id FROM m04.measurement_record r JOIN m04.measurement_evaluation e ON e.record_id=r.id WHERE r.task_id=$1 AND e.quality_result='FAIL'",
          [bindBRound2.task_id]
        )
      ).rows.map((r: any) => String(r.id));
      assert.equal(expectedFailIds.length, 4);
      assert.deepEqual([...allRefs].sort(), [...expectedFailIds].sort(), 'every FAIL record must be owned by exactly 1 alarm with 0 dropped and 0 duplicated');

      const detail = await periodicReports.detail(adminActor, gen.id);
      assert.equal(detail.stationary_repeat_count, 1);
      assert.equal(detail.moving_only_totals.failed, 2);
      assert.equal(detail.post_report_updates.check_failed, false);
      assert.equal(detail.post_report_updates.added_fail_records, 1);
      assert.equal(detail.post_report_updates.needs_recheck, true);

      // End task and correct production info -> taskOrderReportContext finds it under new order code without merging unrelated spool codes
      await odm.finishIdle({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        expected_task_id: bindBRound2.task_id,
        finished_at: iso(19000),
      });
      // Create an unrelated order 'SHOP01-UNRELATED' whose spool_code is later edited to 'SHOP01-B-CORRECTED' -> must NOT merge!
      const bindUnrelated = await odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        line_id: 'SHOP01-UNRELATED',
        first_sample_time: iso(20000),
        last_sample_time: iso(20000),
        process_width_mm: '4',
      });
      await platformPool.query(
        'UPDATE m02.cable_spool SET spool_code=$2 WHERE id=$1',
        [bindUnrelated.spool_id, 'SHOP01-B-CORRECTED']
      );

      const tRow = (await platformPool.query('SELECT * FROM m02.inspection_task WHERE id=$1', [bindBRound2.task_id])).rows[0];
      await associations.updateProductionInfo(
        { actor: adminActor, requestId: randomUUID() },
        tRow.id,
        { work_order_code: 'SHOP01-B-CORRECTED', spool_code: 'SHOP01-B-CORRECTED', specification_id: tRow.specification_id, reason: '更正单号' },
        'cmd-shop01-corr-' + randomUUID(),
        String(tRow.version)
      );
      const correctedPreview = await periodicReports.preview(adminActor, { kind: 'TASK_ORDER', line_id: 'SHOP01-B-CORRECTED', environment: 'SIMULATED' });
      assert.equal(correctedPreview.tasks.length, 1, 'unrelated order sharing only a spool_code must not merge into TASK_ORDER report');
      assert.equal(correctedPreview.totals.total, 7);

      // 5. Round-2 P1-02: Late middle FAIL bridging two PENDING alarms (0s + 40s -> 2 alarms; then 20s arrives -> collapses into 1 alarm owning all 3!)
      const bindBridge = await odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        line_id: 'SHOP01-BRIDGE',
        first_sample_time: iso(30000),
        last_sample_time: iso(75000),
        process_width_mm: '4',
      });
      const bBase = tBase + 30000;
      const bIso = (s: number) => new Date(bBase + s * 1000).toISOString();
      const makeBridgeRec = (seq: number, sec: number, pos: string) => ({
        ...makeRec(100 + seq, 0, '4.8', '4', pos, { frame_key: 'fb-' + seq }, bindBridge.capture_session_id),
        record_id: `bridge-rec-${seq}`,
        capture_session_id: bindBridge.capture_session_id,
        capture_sequence: String(seq),
        task_id: bindBridge.task_id,
        binding_id: bindBridge.binding_id,
        binding_version: bindBridge.binding_version,
        sample_time: bIso(sec),
        raw: {
          schema_version: 'inspur-gap-http.v1',
          data: {
            vendor_record_json: JSON.stringify({ lineId: 'SHOP01-BRIDGE', processWidth: 4 }),
            process_width: '4',
            frame_key: 'fb-' + seq,
          },
        },
      });
      await measurements.ingest({ actor: deviceActor, requestId: randomUUID() }, {
        schema_version: '1.0',
        batch_id: 'batch-bridge-1',
        sent_at: new Date().toISOString(),
        records: [makeBridgeRec(1, 0, '10.0'), makeBridgeRec(2, 40, '14.0')],
      });
      await alarms.aggregateFailMeasurements(adminActor, bindBridge.task_id, { windowSeconds: 30, windowMeters: 5.0 });
      assert.equal((await alarms.list(adminActor, { task_id: bindBridge.task_id })).items.length, 2);

      // Middle 20s / 12.0m FAIL arrives -> bridges 0s and 40s into 1 unified open alarm with sample_count = 3!
      await measurements.ingest({ actor: deviceActor, requestId: randomUUID() }, {
        schema_version: '1.0',
        batch_id: 'batch-bridge-2',
        sent_at: new Date().toISOString(),
        records: [makeBridgeRec(3, 20, '12.0')],
      });
      await alarms.aggregateFailMeasurements(adminActor, bindBridge.task_id, { windowSeconds: 30, windowMeters: 5.0 });
      const bridgedAlarms = (await alarms.list(adminActor, { task_id: bindBridge.task_id })).items;
      assert.equal(bridgedAlarms.length, 1, 'late middle FAIL within window must bridge two unacknowledged PENDING alarms into 1');
      assert.equal(bridgedAlarms[0].sample_count, 3);

      // 6. SHOP03 P1-01/05/06: effective_task_order_no, diagnostics retry-recovery under WIRE_GAP scope, and DAILY report false-positive guard
      const { withMetricScope } = await import('../../apps/platform/infrastructure/metric-scope');
      const { diagnostics } = await import('../../apps/platform/modules/m04-measurements/diagnostics');
      const { CatalogManagement } = await import('../../apps/platform/modules/m01-catalog/management');
      const catalogManagement = new CatalogManagement(identity, catalog);
      const logsActor = { ...adminActor, permissions: [...adminActor.permissions, 'logs:read'] };

      const bridgeTaskBefore = await tasks.get(adminActor, bindBridge.task_id);
      assert.equal(bridgeTaskBefore.effective_task_order_no, 'SHOP01-BRIDGE');

      // Same-work-order spool change must keep effective_task_order_no = 'SHOP01-BRIDGE'
      await associations.updateProductionInfo(
        { actor: adminActor, requestId: randomUUID() },
        bindBridge.task_id,
        {
          work_order_code: 'SHOP01-BRIDGE',
          spool_code: 'SHOP01-BRIDGE-SP2',
          specification_id: bridgeTaskBefore.specification_id,
          planned_length_m: bridgeTaskBefore.planned_length_m,
          reason: '同单换盘',
        },
        randomUUID(),
        String(bridgeTaskBefore.version)
      );
      const bridgeTaskAfterSpoolOnly = await tasks.get(adminActor, bindBridge.task_id);
      assert.equal(bridgeTaskAfterSpoolOnly.effective_task_order_no, 'SHOP01-BRIDGE');

      // Order code correction updates effective_task_order_no to 'SHOP01-BRIDGE-FIXED'
      await associations.updateProductionInfo(
        { actor: adminActor, requestId: randomUUID() },
        bindBridge.task_id,
        {
          work_order_code: 'SHOP01-BRIDGE-FIXED',
          spool_code: 'SHOP01-BRIDGE-SP2',
          specification_id: bridgeTaskAfterSpoolOnly.specification_id,
          planned_length_m: bridgeTaskAfterSpoolOnly.planned_length_m,
          reason: '更正工单号',
        },
        randomUUID(),
        String(bridgeTaskAfterSpoolOnly.version)
      );
      const bridgeTaskCorrected = await tasks.get(adminActor, bindBridge.task_id);
      assert.equal(bridgeTaskCorrected.effective_task_order_no, 'SHOP01-BRIDGE-FIXED');

      // Diagnostics: temporarily disable SIMULATED device (requiring version + operationId), ingest 1 record (retryable REJECTED), verify visible under WIRE_GAP scope, then re-enable & store
      const devBefore = await catalog.getDevice(factory, device);
      const disabledDev = await catalogManagement.setSimulatedDeviceEnabled(
        { actor: deviceActor, requestId: randomUUID() },
        device,
        false,
        '演练模拟停用',
        String(devBefore.version),
        'op-shop01-1'
      );
      const retryRec = makeBridgeRec(4, 45, '16.0');
      const rejReqId = randomUUID();
      const rejRes = await measurements.ingest({ actor: deviceActor, requestId: rejReqId }, {
        schema_version: '1.0',
        batch_id: 'batch-disabled-1',
        sent_at: new Date().toISOString(),
        records: [retryRec],
      });
      assert.equal(rejRes.items[0].receipt_status, 'REJECTED');
      assert.equal(rejRes.items[0].retryable, true);

      const diagPending = await withMetricScope(['WIRE_GAP'], () =>
        diagnostics(logsActor, { request_id: rejReqId, device_id: device, has_anomalies: 'true' })
      );
      assert.equal(diagPending.total, 1, 'pure retryable-rejected batch must be visible under WIRE_GAP scope and device_id filter');
      assert.ok((diagPending.anomaly_summary?.pending_retry_total ?? 0) >= 1);

      await assert.rejects(
        () => catalogManagement.setSimulatedDeviceEnabled({ actor: deviceActor, requestId: randomUUID() }, device, true, '错操作号恢复拦截', null, 'op-wrong'),
        (err: any) => err?.status === 412 && err?.code === 'RESOURCE_VERSION_MISMATCH'
      );
      await catalogManagement.setSimulatedDeviceEnabled(
        { actor: deviceActor, requestId: randomUUID() },
        device,
        true,
        '演练恢复启用',
        String(disabledDev.version),
        'op-shop01-1'
      );
      const recovRes = await measurements.ingest({ actor: deviceActor, requestId: randomUUID() }, {
        schema_version: '1.0',
        batch_id: 'batch-disabled-retry-1',
        sent_at: new Date().toISOString(),
        records: [retryRec],
      });
      assert.equal(recovRes.items[0].receipt_status, 'STORED');

      const diagRecovered = await withMetricScope(['WIRE_GAP'], () =>
        diagnostics(logsActor, { id: diagPending.items[0].id })
      );
      assert.equal(diagRecovered.receipts[0].stored_id, null, 'rejected attempt keeps stored_id null');
      assert.equal(diagRecovered.receipts[0].recovered_later, true, 'rejected attempt resolves recovered_later=true once retried');

      // DAILY report must only count tasks with samples in [from, to) (no false-positive on empty/unrelated tasks), and detect voided tasks!
      await odm.finishIdle({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        expected_task_id: bindBridge.task_id,
        reason: 'idle_timeout',
      });
      const todayBjt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(bBase));
      const dailyRep = await periodicReports.generate(
        adminActor,
        {
          kind: 'DAILY',
          anchor: todayBjt,
          order_id: '',
          line_id: '',
          environment: 'SIMULATED',
          presentation: { supplier: '', recipient: '', title: '', trends: false, details: false },
        },
        'daily-rep-key-1'
      );
      // Bind a brand-new task with 0 samples in scope -> DAILY report must STILL have has_updates: false!
      const nowBindIso = new Date().toISOString();
      await odm.bind({ actor: deviceActor, requestId: randomUUID() }, device, {
        connection_id: connId,
        line_id: 'SHOP01-TODAY-NOSAMPLE',
        first_sample_time: nowBindIso,
        last_sample_time: nowBindIso,
        process_width_mm: '4',
      });
      const dailyCheckClean = await periodicReports.detail(adminActor, dailyRep.id);
      assert.equal(dailyCheckClean.post_report_updates.has_updates, false, 'DAILY report must not false-positive on tasks without samples in scope');

      // Voiding bindBridge.task_id (which WAS included in dailyRep) MUST trigger removed_task_count = 1 & has_updates = true!
      const bridgeRowForVoid = await tasks.get(adminActor, bindBridge.task_id);
      await tasks.setReportInclusion(
        { actor: adminActor, requestId: randomUUID() },
        bindBridge.task_id,
        true,
        { reason: '事后作废' },
        randomUUID(),
        String(bridgeRowForVoid.version)
      );
      const dailyCheckVoided = await periodicReports.detail(adminActor, dailyRep.id);
      assert.equal(dailyCheckVoided.post_report_updates.removed_task_count, 1);
      assert.equal(dailyCheckVoided.post_report_updates.has_updates, true);
    } finally {
      if (platformPool) await platformPool.end().catch(() => {});
      const dropPool = new Pool({ connectionString: adminUrl.toString(), max: 1 });
      await dropPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1', [testDb]).catch(() => {});
      await dropPool.query(`DROP DATABASE IF EXISTS ${testDb}`).catch(() => {});
      await dropPool.end().catch(() => {});
    }
  }
);
