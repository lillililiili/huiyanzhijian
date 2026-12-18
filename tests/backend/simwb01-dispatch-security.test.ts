import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { computeExtDispatchRowDigest } from '../../apps/platform/modules/m02-tasks/sim-dispatch-own';

const require = createRequire(resolve('package.json'));
const { Pool } = require('pg');
const Decimal = require('decimal.js');

test('SIM-WB01 isolated PostgreSQL end-to-end: authoritative dispatch ownership, external/cross-factory protection, create race, and authoritative center evaluations', { timeout: 90000 }, async () => {
  const root = resolve('../..');
  const local = Object.fromEntries(
    readFileSync(resolve(root, 'runtime/b1/local.env'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(s => s && !s.startsWith('#') && s.includes('='))
      .map(s => {
        const i = s.indexOf('=');
        return [s.slice(0, i), s.slice(i + 1)];
      })
  );
  const access = JSON.parse(readFileSync(resolve(root, 'runtime/b1/access.json'), 'utf8'));
  const dbName = 'hy_simwb01_test_' + Date.now();
  const replaceDb = (u: string) => u.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
  const storageDir = mkdtempSync(join(tmpdir(), 'hy-simwb01-store-'));
  const port = '4228';
  const tsEnv = Object.fromEntries(
    readFileSync(resolve(root, 'runtime/local-start-7303d46/backend.env'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(s => s && !s.startsWith('#') && s.includes('='))
      .map(s => {
        const i = s.indexOf('=');
        return [s.slice(0, i), s.slice(i + 1)];
      })
  );
  const edgeSharedToken = 'simwb01-edge-shared-token-32chars-minimum-001';
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...local,
    ...tsEnv,
    DATABASE_URL: replaceDb(local.DATABASE_URL),
    MIGRATION_DATABASE_URL: replaceDb(local.MIGRATION_DATABASE_URL),
    EVIDENCE_STORAGE_DIR: storageDir,
    OVALITY_EDGE_TOKEN: edgeSharedToken,
    PORT: port,
  };

  const adminDbUrl = replaceDb(local.MIGRATION_DATABASE_URL).replace(`/${dbName}`, '/postgres');
  const bootstrapPool = new Pool({ connectionString: adminDbUrl });
  await bootstrapPool.query('CREATE DATABASE ' + dbName);
  await bootstrapPool.end();

  for (const script of ['migrate', 'bootstrap']) {
    execFileSync(process.execPath, ['--import', 'tsx', 'db/' + script + '.ts'], { env, stdio: 'pipe' });
  }

  const owner = new Pool({ connectionString: env.MIGRATION_DATABASE_URL });
  let api: ChildProcess | undefined;
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

  let apiLogs = '';
  try {
    // Seed an external customer ERP dispatch order directly in ext_read.incoming_dispatch_order (even with SIM- prefix!)
    // AND a second factory + second factory SIMULATED credential to prove cross-factory isolation!
    await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, cable_model, planned_length_m, updated_at)
       VALUES
         ('SIM-ERP-EXTERNAL-01', 'WO-ERP-01', 'P-ERP-01', 'SP110-800', 'YJLW03-64/110kV-1×800', 800, now()),
         ('RW-REAL-CUSTOMER-02', 'WO-ERP-02', 'P-ERP-02', 'SP110-800', 'YJLW03-64/110kV-1×800', 1200, now())`
    );

    const factoryBToken = 'sim-factory-b-secret-token-' + randomUUID();
    const factoryBHash = createHash('sha256').update(factoryBToken).digest('hex');
    await owner.query(
      `INSERT INTO m01.factory(id, code, name, timezone, status) VALUES('factory-b', 'F-B', '二分厂', 'Asia/Shanghai', 'ACTIVE')`
    );
    await owner.query(
      `INSERT INTO m01.production_line(id, factory_id, code, name) VALUES('line-b1', 'factory-b', 'L-B1', '二厂产线')`
    );
    await owner.query(
      `INSERT INTO m01.inspection_process(id, factory_id, code, name) VALUES('proc-b1', 'factory-b', 'P-B1', '二厂屏蔽工序')`
    );
    await owner.query(
      `INSERT INTO m01.device(id, factory_id, line_id, process_id, code, name, metric_code, model, enabled, data_environment, capability_version, raw_schema_versions, source_identification, source_metadata)
       VALUES('HY-JX-B1', 'factory-b', 'line-b1', 'proc-b1', 'HY-JX-B1', '二厂铜丝间隙仪', 'WIRE_GAP', 'WIE-TS-3220', true, 'SIMULATED', '1.0', ARRAY['inspur-gap-http.v1'], 'SAMPLE_ID', '{}'::jsonb)`
    );
    await owner.query(
      `INSERT INTO m00.access_credential(id, token_hash, factory_id, device_ids, data_environment, scopes, expires_at)
       VALUES('cred-sim-b1', $1, 'factory-b', ARRAY['HY-JX-B1'], 'SIMULATED', ARRAY['device:ingest'], now() + interval '7 days')`,
      [factoryBHash]
    );

    api = spawn(process.execPath, ['dist/composition/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    api.stdout!.on('data', s => (apiLogs += s));
    api.stderr!.on('data', s => (apiLogs += s));
    let ready = false;
    for (let n = 0; n < 80; n++) {
      try {
        if ((await fetch(baseUrl + '/health/live')).ok) {
          ready = true;
          break;
        }
      } catch {}
      await pause(120);
    }
    assert.ok(ready, 'Platform API should start ready: ' + apiLogs);

    const headersA = { Authorization: 'Bearer ' + access.device_token, 'Content-Type': 'application/json' };
    const headersB = { Authorization: 'Bearer ' + factoryBToken, 'Content-Type': 'application/json' };

    // 1. P1-1: Initial GET /simulator/dispatch-orders must NOT leak external ERP orders!
    const initListRes = await fetch(baseUrl + '/simulator/dispatch-orders', { headers: headersA });
    assert.equal(initListRes.status, 200);
    const initList: any = await initListRes.json();
    assert.equal(initList.data.orders.length, 0, 'unowned external ERP orders must not leak to simulator');

    // 2. P0: Attempt to overwrite or delete external ERP order (even with SIM- prefix or forged allow_overwrite!) -> REJECTED!
    const forgedAllowRes = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ line_id: 'SIM-ERP-EXTERNAL-01', work_order_code: 'WO-HACK', allow_overwrite: true }),
    });
    assert.equal(forgedAllowRes.status, 400, 'allow_overwrite field is rejected by strict schema validation');

    const createOnExternalRes = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'create', line_id: 'SIM-ERP-EXTERNAL-01', work_order_code: 'WO-HACK' }),
    });
    assert.equal(createOnExternalRes.status, 409);

    const updateOnExternalRes = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'update', line_id: 'SIM-ERP-EXTERNAL-01', work_order_code: 'WO-HACK' }),
    });
    assert.equal(updateOnExternalRes.status, 403);

    const deleteOnExternalRes = await fetch(baseUrl + '/simulator/dispatch-orders:delete', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ line_id: 'SIM-ERP-EXTERNAL-01' }),
    });
    assert.equal(deleteOnExternalRes.status, 403);

    // Verify external ERP row in PG is 100% untouched
    const extCheck = await owner.query("SELECT work_order_code FROM ext_read.incoming_dispatch_order WHERE line_id='SIM-ERP-EXTERNAL-01'");
    assert.equal(extCheck.rows[0].work_order_code, 'WO-ERP-01');

    // 3. P0 Concurrent create race: 12 concurrent creates for SIM-RACE-001 -> exactly 1 succeeds (200), 11 return 409!
    const raceResults = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        fetch(baseUrl + '/simulator/dispatch-orders', {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({
            mode: 'create',
            line_id: 'SIM-RACE-001',
            work_order_code: `WO-RACE-${idx}`,
            spool_code: 'P-RACE',
            specification_code: 'SP110-800',
            planned_length_m: '500',
          }),
        })
      )
    );
    assert.equal(raceResults.filter(r => r.status === 200).length, 1);
    assert.equal(raceResults.filter(r => r.status === 409).length, 11);

    // 4. Cross-factory isolation: Factory B cannot read, update, or delete Factory A's SIM-RACE-001!
    const listBRes = await fetch(baseUrl + '/simulator/dispatch-orders?line_id=SIM-RACE-001', { headers: headersB });
    const listB: any = await listBRes.json();
    assert.equal(listB.data.orders.length, 0, 'Factory B must not see Factory A simulated orders');

    const updateFromBRes = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({ mode: 'update', line_id: 'SIM-RACE-001', work_order_code: 'WO-B-STEAL' }),
    });
    assert.equal(updateFromBRes.status, 404, 'physically partitioned per-factory store reveals zero cross-factory existence oracle');

    const deleteFromBRes = await fetch(baseUrl + '/simulator/dispatch-orders:delete', {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({ line_id: 'SIM-RACE-001' }),
    });
    assert.equal(deleteFromBRes.status, 200);
    assert.equal(((await deleteFromBRes.json()) as any).data.deleted, false, 'Factory B delete cannot touch Factory A store');
    const listAAfterB: any = await (await fetch(baseUrl + '/simulator/dispatch-orders?line_id=SIM-RACE-001', { headers: headersA })).json();
    assert.equal(listAAfterB.data.orders.length, 1, 'Factory A SIM-RACE-001 remains 100% intact');

    // 5. P0 Physical Table Isolation & External ERP Takeover (including A -> B -> A edit):
    // Simulated dispatch orders live EXCLUSIVELY in m02.command_receipt (actor_id='SIMULATED_DISPATCH_STORE') and NEVER insert/update/delete ext_read.incoming_dispatch_order!
    const createOwn2 = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'create', line_id: 'SIM-TAMPER-CHECK-01', work_order_code: 'WO-ORIG', spool_code: 'P-ORIG' }),
    });
    assert.equal(createOwn2.status, 200);
    const extBeforeTakeover = await owner.query("SELECT count(*)::int AS n FROM ext_read.incoming_dispatch_order WHERE line_id='SIM-TAMPER-CHECK-01'");
    assert.equal(extBeforeTakeover.rows[0].n, 0, 'simulator create must NEVER write into ext_read.incoming_dispatch_order');

    // External ERP now syncs a real row with the same line_id (and even mutates A -> B -> A back to WO-ORIG with identical columns!)
    await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, updated_at)
       VALUES('SIM-TAMPER-CHECK-01', 'WO-ERP-B', 'P-ORIG', now())`
    );
    await owner.query(
      `UPDATE ext_read.incoming_dispatch_order SET work_order_code='WO-ORIG' WHERE line_id='SIM-TAMPER-CHECK-01'`
    );

    // Unbound ERP-taken order immediately disappears from simulator list (no ERP row exposure)
    const listAfterErp: any = await (await fetch(baseUrl + '/simulator/dispatch-orders?line_id=SIM-TAMPER-CHECK-01', { headers: headersA })).json();
    assert.equal(listAfterErp.data.orders.some((o: any) => o.line_id === 'SIM-TAMPER-CHECK-01'), false);

    // Both update and delete must be rejected 403, and ext_read.incoming_dispatch_order remains 100% untouched!
    const updateAfterErpRes = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'update', line_id: 'SIM-TAMPER-CHECK-01', work_order_code: 'WO-OVERWRITE' }),
    });
    assert.equal(updateAfterErpRes.status, 403, 'external ERP row blocks simulator update even on identical A->B->A columns');
    const deleteAfterErpRes = await fetch(baseUrl + '/simulator/dispatch-orders:delete', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ line_id: 'SIM-TAMPER-CHECK-01' }),
    });
    assert.equal(deleteAfterErpRes.status, 403, 'external ERP row blocks simulator delete even on identical A->B->A columns');
    const preservedErp = await owner.query("SELECT work_order_code FROM ext_read.incoming_dispatch_order WHERE line_id='SIM-TAMPER-CHECK-01'");
    assert.equal(preservedErp.rows[0].work_order_code, 'WO-ORIG');

    // 5b. P1 Cross-factory auto-bind isolation: Factory B ODM auto-bind must NOT consume Factory A's SIM-RACE-001 dispatch!
    await owner.query(
      `INSERT INTO m01.product_specification(id, factory_id, code, name, voltage_kv, conductor_area_mm2, core_count, shield_structure, enabled, source_metadata)
       VALUES('SP-B-110', 'factory-b', 'SP110-800', '二厂110kV规格', 110, 800, 1, 'COPPER_WIRE', true, '{}'::jsonb)`
    );
    await owner.query(
      `INSERT INTO m01.specification_applicability(specification_id, process_id, metric_code)
       VALUES('SP-B-110', 'proc-b1', 'WIRE_GAP')`
    );
    const sessBRes = await fetch(baseUrl + '/device-sessions', {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({
        schema_version: '1.0',
        device_id: 'HY-JX-B1',
        data_environment: 'SIMULATED',
        client_session_id: 'sess-b-01',
        producer_version: 'sim-wb01-test',
      }),
    });
    assert.equal(sessBRes.status, 200);
    const connIdB = ((await sessBRes.json()) as any).data.connection_id;
    const bindBRes = await fetch(baseUrl + '/devices/HY-JX-B1/odm-auto-bind', {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({
        connection_id: connIdB,
        line_id: 'SIM-RACE-001',
        first_sample_time: new Date().toISOString(),
        last_sample_time: new Date().toISOString(),
      }),
    });
    assert.equal(bindBRes.status, 200);
    const bindBData = ((await bindBRes.json()) as any).data;
    assert.equal(bindBData.rule_snapshot.approval_state, 'UNAPPROVED', 'Factory B must not consume Factory A simulated dispatch spec');
    assert.equal(bindBData.external_code, 'SIM-RACE-001', 'Factory B must not inherit Factory A work_order_code');
    const listBAfterBind: any = await (await fetch(baseUrl + '/simulator/dispatch-orders', { headers: headersB })).json();
    assert.equal(listBAfterBind.data.orders.length, 0, 'Factory B orders list remains empty');
    assert.equal(listBAfterBind.data.unbound_auto_tasks.some((t: any) => t.task_id === bindBData.task_id), true, 'Factory B sees its own unbound auto task');

    // 5c. P1 Platform work-order & REAL auto-bind namespace isolation (DEVICE_DISCOVERY_SIM vs PLATFORM / DEVICE_DISCOVERY):
    const loginRes = await fetch(baseUrl + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: access.users.admin }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody: any = await loginRes.json();
    const userHeaders = {
      Cookie: loginRes.headers.getSetCookie().map((s: string) => s.split(';')[0]).join('; '),
      'X-CSRF-Token': loginBody.data.csrf_token,
      'Content-Type': 'application/json',
    };
    const platWoRes = await fetch(baseUrl + '/work-orders', {
      method: 'POST',
      headers: { ...userHeaders, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ external_code: 'WO-PLATFORM-REAL-01', specification_ids: ['SP110-800'] }),
    });
    assert.equal(platWoRes.status, 200);
    const platWoId = ((await platWoRes.json()) as any).data.id;

    const simRefPlatWo = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'create', line_id: 'SIM-TRY-PLAT-WO', work_order_code: 'WO-PLATFORM-REAL-01', specification_code: 'SP035-400' }),
    });
    assert.equal(simRefPlatWo.status, 409, 'simulated dispatch cannot reference PLATFORM work order');

    // Even if an external ERP order references WO-PLATFORM-REAL-01 with SP035-400, SIMULATED auto-bind must NOT append SP035-400 onto the PLATFORM work order!
    await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, updated_at)
       VALUES('ERP-REF-PLAT-WO', 'WO-PLATFORM-REAL-01', 'P-EXT-NEW', 'SP035-400', now())`
    );
    const sessPreflight = await (await fetch(baseUrl + '/device-sessions', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ schema_version: '1.0', device_id: 'HY-JX-01', data_environment: 'SIMULATED', client_session_id: 'sess-plat-wo-check', producer_version: 'sim-wb01-test' }),
    })).json() as any;
    const simPlatBindRes = await fetch(baseUrl + '/devices/HY-JX-01/odm-auto-bind', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        connection_id: sessPreflight.data.connection_id,
        line_id: 'ERP-REF-PLAT-WO',
        first_sample_time: new Date().toISOString(),
        last_sample_time: new Date().toISOString(),
      }),
    });
    assert.equal(simPlatBindRes.status, 200);
    const simPlatBindData = ((await simPlatBindRes.json()) as any).data;
    assert.notEqual(simPlatBindData.work_order_id, platWoId, 'SIMULATED auto-task must use DEVICE_DISCOVERY_SIM work order and never attach to PLATFORM work order');
    const platWoCheck = await owner.query('SELECT specification_ids FROM m02.work_order WHERE id=$1', [platWoId]);
    assert.deepEqual(platWoCheck.rows[0].specification_ids, ['SP110-800'], 'PLATFORM work order specification_ids remained immutable');

    // Furthermore, a REAL device auto-binding the exact same ERP work_order_code after a SIMULATED auto-bind must NOT collide on UNIQUE(factory_id, source_system, external_code)!
    const realToken = 'real-device-secret-token-' + randomUUID();
    const realHash = createHash('sha256').update(realToken).digest('hex');
    await owner.query(
      `INSERT INTO m01.device(id, factory_id, line_id, process_id, code, name, metric_code, model, enabled, data_environment, capability_version, raw_schema_versions, source_identification, source_metadata)
       SELECT 'HY-JX-REAL-01', factory_id, line_id, process_id, 'HY-JX-REAL-01', '真机铜丝间隙仪', metric_code, model, true, 'REAL', capability_version, raw_schema_versions, source_identification, source_metadata
       FROM m01.device WHERE id='HY-JX-01'`
    );
    await owner.query(
      `INSERT INTO m00.access_credential(id, token_hash, factory_id, device_ids, data_environment, scopes, expires_at)
       VALUES('cred-real-jx-01', $1, 'factory-local', ARRAY['HY-JX-REAL-01'], 'REAL', ARRAY['device:ingest'], now() + interval '7 days')`,
      [realHash]
    );
    const realHeaders = { Authorization: 'Bearer ' + realToken, 'Content-Type': 'application/json' };
    await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, updated_at)
       VALUES('ERP-SHARED-WO-LINE', 'WO-ERP-SHARED-99', 'P-SHARED-99', 'SP110-800', now())`
    );
    const simSharedSess: any = await (await fetch(baseUrl + '/device-sessions', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ schema_version: '1.0', device_id: 'HY-JX-01', data_environment: 'SIMULATED', client_session_id: 'sess-sim-shared', producer_version: 'sim-wb01-test' }),
    })).json();
    const simSharedBind = await fetch(baseUrl + '/devices/HY-JX-01/odm-auto-bind', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ connection_id: simSharedSess.data.connection_id, line_id: 'ERP-SHARED-WO-LINE', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    });
    assert.equal(simSharedBind.status, 200);
    const realSharedSess: any = await (await fetch(baseUrl + '/device-sessions', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ schema_version: '1.0', device_id: 'HY-JX-REAL-01', data_environment: 'REAL', client_session_id: 'sess-real-shared', producer_version: 'odm04-real' }),
    })).json();
    const realSharedBind = await fetch(baseUrl + '/devices/HY-JX-REAL-01/odm-auto-bind', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ connection_id: realSharedSess.data.connection_id, line_id: 'ERP-SHARED-WO-LINE', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    });
    assert.equal(realSharedBind.status, 200, 'REAL auto-bind succeeds cleanly after SIMULATED auto-bind on the same ERP work_order_code');
    const simSharedWoId = ((await simSharedBind.json()) as any).data.work_order_id;
    const realSharedWoId = ((await realSharedBind.json()) as any).data.work_order_id;
    assert.notEqual(simSharedWoId, realSharedWoId, 'SIMULATED and REAL auto-tasks stay in separate work-order namespaces');

    // 5d. P1 Same spool_code + specification_code across two DIFFERENT work orders must never cross-attach to the wrong work order!
    await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'create', line_id: 'SIM-DUP-SPOOL-WO1', work_order_code: 'WO-SIM-SPOOL-A', spool_code: 'P-SHARED-DUP', specification_code: 'SP110-800' }),
    });
    await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'create', line_id: 'SIM-DUP-SPOOL-WO2', work_order_code: 'WO-SIM-SPOOL-B', spool_code: 'P-SHARED-DUP', specification_code: 'SP110-800' }),
    });
    const bindDup1: any = await (await fetch(baseUrl + '/devices/HY-JX-01/odm-auto-bind', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ connection_id: simSharedSess.data.connection_id, line_id: 'SIM-DUP-SPOOL-WO1', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    })).json();
    const bindDup2: any = await (await fetch(baseUrl + '/devices/HY-JX-01/odm-auto-bind', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ connection_id: simSharedSess.data.connection_id, line_id: 'SIM-DUP-SPOOL-WO2', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    })).json();
    assert.equal(bindDup1.data.external_code, 'WO-SIM-SPOOL-A');
    assert.equal(bindDup2.data.external_code, 'WO-SIM-SPOOL-B', 'second work order with identical spool_code+spec attaches to its own work order');
    assert.notEqual(bindDup1.data.work_order_id, bindDup2.data.work_order_id);

    // 5e. P1 Already-bound simulated dispatch order cannot be deleted (409 DISPATCH_ALREADY_BOUND), and already-bound line_id cannot be recreated (409 DISPATCH_ALREADY_EXISTS)!
    const delBoundRes = await fetch(baseUrl + '/simulator/dispatch-orders:delete', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ line_id: 'SIM-DUP-SPOOL-WO1' }),
    });
    assert.equal(delBoundRes.status, 409, 'already-bound simulated dispatch order cannot be deleted');
    await fetch(baseUrl + '/devices/HY-JX-01/odm-auto-bind', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ connection_id: simSharedSess.data.connection_id, line_id: 'SIM-UNLISTED-BOUND-77', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    });
    const createOnBoundUnlisted = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'create', line_id: 'SIM-UNLISTED-BOUND-77', work_order_code: 'WO-NEW-77', specification_code: 'SP110-800' }),
    });
    assert.equal(createOnBoundUnlisted.status, 409, 'cannot create new dispatch order on a line_id that already bound an immutable historical task');
    const seedOnBoundUnlisted = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'seed', line_id: 'SIM-UNLISTED-BOUND-77', work_order_code: 'WO-SEED-77', specification_code: 'SP110-800' }),
    });
    assert.equal(seedOnBoundUnlisted.status, 200);
    const seedBoundBody: any = await seedOnBoundUnlisted.json();
    assert.equal(seedBoundBody.data.skipped_bound_history, true, 'seed mode must ALSO skip writing on an already-bound line_id');
    assert.equal(seedBoundBody.data.simulator_owned, false);

    // 5f. P1 PostgreSQL Upgrade Compatibility:
    // (i) Digest-verified SIMULATED_DISPATCH_OWNERSHIP & SIMULATED_DISPATCH rows in ext_read, silent ERP column edit detection, and digestless SIMULATED_DISPATCH fail-closed behavior!
    const upgExtIns = await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, planned_length_m, updated_at)
       VALUES('SIM-UPG-LEGACY-01', 'WO-UPG-SIM-01', 'P-UPG-01', 'SP110-800', 500, clock_timestamp())
       RETURNING *, to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS iso`
    );
    const upgRow = upgExtIns.rows[0];
    const upgIso = upgRow.iso;
    const upgDigest = computeExtDispatchRowDigest(upgRow, upgIso);
    await owner.query(
      `INSERT INTO m02.command_receipt(factory_id, actor_id, command_key, payload_hash, response, created_at)
       VALUES('factory-local', 'SIMULATED_DISPATCH_OWNERSHIP', $1, $2, $3::jsonb, clock_timestamp())`,
      ['SIM-UPG-LEGACY-01:' + upgIso, 'a'.repeat(64), JSON.stringify({ line_id: 'SIM-UPG-LEGACY-01', op: 'CREATE', updated_at: upgIso, row_digest: upgDigest })]
    );
    const listUpg: any = await (await fetch(baseUrl + '/simulator/dispatch-orders?line_id=SIM-UPG-LEGACY-01', { headers: headersA })).json();
    assert.equal(listUpg.data.orders.some((o: any) => o.line_id === 'SIM-UPG-LEGACY-01'), true, 'digest-verified legacy ext_read row visible in READ ONLY dispatchContext');
    const realBindOnLegacySim: any = await (await fetch(baseUrl + '/devices/HY-JX-REAL-01/odm-auto-bind', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ connection_id: realSharedSess.data.connection_id, line_id: 'SIM-UPG-LEGACY-01', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    })).json();
    assert.equal(realBindOnLegacySim.data.rule_snapshot.approval_state, 'UNAPPROVED', 'REAL auto-bind ignores pre-upgrade simulator row in ext_read');
    assert.equal(realBindOnLegacySim.data.external_code, 'SIM-UPG-LEGACY-01');

    // If ERP silently updates a business column on a digest-backed legacy row while preserving updated_at, digest mismatch immediately hides it from simulator and rejects update/delete with 403!
    const upgExtInsB = await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, planned_length_m, updated_at)
       VALUES('SIM-UPG-LEGACY-01B', 'WO-UPG-SIM-01B', 'P-UPG-01B', 'SP110-800', 500, clock_timestamp())
       RETURNING *, to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS iso`
    );
    const upgRowB = upgExtInsB.rows[0];
    const upgDigestB = computeExtDispatchRowDigest(upgRowB, upgRowB.iso);
    await owner.query(
      `INSERT INTO m02.command_receipt(factory_id, actor_id, command_key, payload_hash, response, created_at)
       VALUES('factory-local', 'SIMULATED_DISPATCH_OWNERSHIP', $1, $2, $3::jsonb, clock_timestamp())`,
      ['SIM-UPG-LEGACY-01B:' + upgRowB.iso, 'a'.repeat(64), JSON.stringify({ line_id: 'SIM-UPG-LEGACY-01B', op: 'CREATE', updated_at: upgRowB.iso, row_digest: upgDigestB })]
    );
    await owner.query("UPDATE ext_read.incoming_dispatch_order SET work_order_code='WO-ERP-SILENT-EDIT' WHERE line_id='SIM-UPG-LEGACY-01B'");
    const listUpgAfterErp: any = await (await fetch(baseUrl + '/simulator/dispatch-orders?line_id=SIM-UPG-LEGACY-01B', { headers: headersA })).json();
    assert.equal(listUpgAfterErp.data.orders.some((o: any) => o.line_id === 'SIM-UPG-LEGACY-01B'), false, 'ERP column-only edit on legacy row hides it from simulator');
    const updUpgAfterErp = await fetch(baseUrl + '/simulator/dispatch-orders', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ mode: 'update', line_id: 'SIM-UPG-LEGACY-01B', work_order_code: 'WO-HACK' }),
    });
    assert.equal(updUpgAfterErp.status, 403);

    // Ancient digestless SIMULATED_DISPATCH actor row: fail-closed in simulator (hidden) AND fail-closed in REAL (not consumed as ERP)!
    const ancIns = await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, updated_at)
       VALUES('SIM-UPG-ANCIENT-02', 'WO-ANC-02', 'P-ANC-02', 'SP110-800', clock_timestamp())
       RETURNING to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS iso`
    );
    const ancIso = ancIns.rows[0].iso;
    await owner.query(
      `INSERT INTO m02.command_receipt(factory_id, actor_id, command_key, payload_hash, response, created_at)
       VALUES('factory-local', 'SIMULATED_DISPATCH', $1, $2, $3::jsonb, clock_timestamp())`,
      ['SIM-UPG-ANCIENT-02:' + ancIso, 'b'.repeat(64), JSON.stringify({ line_id: 'SIM-UPG-ANCIENT-02', op: 'CREATE', updated_at: ancIso })]
    );
    const listAnc: any = await (await fetch(baseUrl + '/simulator/dispatch-orders?line_id=SIM-UPG-ANCIENT-02', { headers: headersA })).json();
    assert.equal(listAnc.data.orders.some((o: any) => o.line_id === 'SIM-UPG-ANCIENT-02'), false, 'digestless ancient row fails closed in simulator');
    const realBindOnAncient: any = await (await fetch(baseUrl + '/devices/HY-JX-REAL-01/odm-auto-bind', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ connection_id: realSharedSess.data.connection_id, line_id: 'SIM-UPG-ANCIENT-02', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    })).json();
    assert.equal(realBindOnAncient.data.rule_snapshot.approval_state, 'UNAPPROVED', 'REAL auto-bind also ignores ancient SIMULATED_DISPATCH row');

    // Partial-field legacy SIMULATED_DISPATCH row (has work_order_code in receipt, missing specification_code/spool_code which exist in ext_read):
    // REAL auto-bind must STILL ignore it and never consume simulated specification_code!
    const partIns = await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, updated_at)
       VALUES('SIM-UPG-PARTIAL-03', 'WO-PART-03', 'P-PART-03', 'SP110-800', clock_timestamp())
       RETURNING to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS iso`
    );
    const partIso = partIns.rows[0].iso;
    await owner.query(
      `INSERT INTO m02.command_receipt(factory_id, actor_id, command_key, payload_hash, response, created_at)
       VALUES('factory-local', 'SIMULATED_DISPATCH', $1, $2, $3::jsonb, clock_timestamp())`,
      ['SIM-UPG-PARTIAL-03:' + partIso, 'c'.repeat(64), JSON.stringify({ line_id: 'SIM-UPG-PARTIAL-03', work_order_code: 'WO-PART-03', op: 'CREATE', updated_at: partIso })]
    );
    const realBindOnPartial: any = await (await fetch(baseUrl + '/devices/HY-JX-REAL-01/odm-auto-bind', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ connection_id: realSharedSess.data.connection_id, line_id: 'SIM-UPG-PARTIAL-03', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    })).json();
    assert.equal(realBindOnPartial.data.rule_snapshot.approval_state, 'UNAPPROVED', 'REAL auto-bind ignores partial-field SIMULATED_DISPATCH row');
    assert.equal(realBindOnPartial.data.external_code, 'SIM-UPG-PARTIAL-03');

    // (ii) Pre-upgrade DEVICE_DISCOVERY work order tainted by a SIMULATED task (both on a sibling spool AND via a cross-work-order merged child spool canonical_spool_id!) does NOT get reused by REAL auto-bind!
    const taintedWoId = 'wo-legacy-tainted-' + randomUUID().slice(0, 8);
    const taintedSpoolId = 'sp-legacy-tainted-' + randomUUID().slice(0, 8);
    const siblingUntaskedSpoolId = 'sp-legacy-sibling-' + randomUUID().slice(0, 8);
    await owner.query(
      `INSERT INTO m02.work_order(id, factory_id, source_system, external_code, specification_id, specification_ids)
       VALUES($1, 'factory-local', 'DEVICE_DISCOVERY', 'WO-TAINTED-UPG-99', 'SP110-800', ARRAY['SP110-800'])`,
      [taintedWoId]
    );
    await owner.query(
      `INSERT INTO m02.cable_spool(id, factory_id, work_order_id, spool_code, specification_id)
       VALUES($1, 'factory-local', $2, 'P-TAINTED-99', 'SP110-800'),
             ($3, 'factory-local', $2, 'P-SIBLING-CLEAN-99', 'SP110-800')`,
      [taintedSpoolId, taintedWoId, siblingUntaskedSpoolId]
    );
    await owner.query(
      `INSERT INTO m02.inspection_task(id, factory_id, task_code, work_order_id, spool_id, device_id, process_id, specification_id, metric_code, planned_length_m, data_environment, state, creation_source, rule_snapshot, context_snapshot)
       SELECT $1, 'factory-local', '202699990001', $2, $3, 'HY-JX-01', process_id, 'SP110-800', 'WIRE_GAP', 500, 'SIMULATED', 'ENDED', 'AUTO', '{"approval_state":"UNAPPROVED"}'::jsonb, '{}'::jsonb
       FROM m01.device WHERE id='HY-JX-01'`,
      ['task-legacy-tainted-' + randomUUID().slice(0, 8), taintedWoId, taintedSpoolId]
    );
    await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, updated_at)
       VALUES('ERP-TAINTED-WO-LINE', 'WO-TAINTED-UPG-99', 'P-SIBLING-CLEAN-99', 'SP110-800', now())`
    );
    const realOnTaintedRes = await fetch(baseUrl + '/devices/HY-JX-REAL-01/odm-auto-bind', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ connection_id: realSharedSess.data.connection_id, line_id: 'ERP-TAINTED-WO-LINE', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    });
    assert.equal(realOnTaintedRes.status, 200, 'REAL auto-bind refuses mixed work order even on untasked sibling spool and creates clean DEVICE_DISCOVERY_REAL work order');
    const realOnTaintedData: any = await realOnTaintedRes.json();
    assert.notEqual(realOnTaintedData.data.work_order_id, taintedWoId);
    assert.notEqual(realOnTaintedData.data.spool_id, siblingUntaskedSpoolId);

    // Cross-work-order merged child spool (canonical_spool_id pointing to Master Spool A on WO-MERGED-MASTER-88 while REAL dispatch targets untasked Master Spool B on the SAME WO-MERGED-MASTER-88!):
    const masterMergeWoId = 'wo-merge-master-' + randomUUID().slice(0, 8);
    const masterMergeSpoolId = 'sp-merge-master-a-' + randomUUID().slice(0, 8);
    const masterMergeSpoolBId = 'sp-merge-master-b-' + randomUUID().slice(0, 8);
    const childMergeWoId = 'wo-merge-child-' + randomUUID().slice(0, 8);
    const childMergeSpoolId = 'sp-merge-child-' + randomUUID().slice(0, 8);
    await owner.query(
      `INSERT INTO m02.work_order(id, factory_id, source_system, external_code, specification_id, specification_ids)
       VALUES($1, 'factory-local', 'DEVICE_DISCOVERY', 'WO-MERGED-MASTER-88', 'SP110-800', ARRAY['SP110-800']),
             ($2, 'factory-local', 'DEVICE_DISCOVERY_SIM', 'WO-SIM-CHILD-88', 'SP110-800', ARRAY['SP110-800'])`,
      [masterMergeWoId, childMergeWoId]
    );
    await owner.query(
      `INSERT INTO m02.cable_spool(id, factory_id, work_order_id, spool_code, specification_id, canonical_spool_id)
       VALUES($1, 'factory-local', $2, 'P-MERGED-88A', 'SP110-800', NULL),
             ($5, 'factory-local', $2, 'P-MERGED-88B', 'SP110-800', NULL),
             ($3, 'factory-local', $4, 'P-CHILD-88', 'SP110-800', $1)`,
      [masterMergeSpoolId, masterMergeWoId, childMergeSpoolId, childMergeWoId, masterMergeSpoolBId]
    );
    await owner.query(
      `INSERT INTO m02.inspection_task(id, factory_id, task_code, work_order_id, spool_id, device_id, process_id, specification_id, metric_code, planned_length_m, data_environment, state, creation_source, rule_snapshot, context_snapshot)
       SELECT $1, 'factory-local', '202699990002', $2, $3, 'HY-JX-01', process_id, 'SP110-800', 'WIRE_GAP', 500, 'SIMULATED', 'ENDED', 'AUTO', '{"approval_state":"UNAPPROVED"}'::jsonb, '{}'::jsonb
       FROM m01.device WHERE id='HY-JX-01'`,
      ['task-merge-child-' + randomUUID().slice(0, 8), childMergeWoId, childMergeSpoolId]
    );
    await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, updated_at)
       VALUES('ERP-MERGED-CHILD-LINE', 'WO-MERGED-MASTER-88', 'P-MERGED-88B', 'SP110-800', now())`
    );
    const realOnMergedRes = await fetch(baseUrl + '/devices/HY-JX-REAL-01/odm-auto-bind', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ connection_id: realSharedSess.data.connection_id, line_id: 'ERP-MERGED-CHILD-LINE', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    });
    assert.equal(realOnMergedRes.status, 200);
    const realOnMergedData: any = await realOnMergedRes.json();
    assert.notEqual(realOnMergedData.data.spool_id, masterMergeSpoolBId, 'REAL auto-bind rejects sibling Master Spool B when Master Spool A has a merged SIMULATED child spool');
    assert.notEqual(realOnMergedData.data.work_order_id, masterMergeWoId);

    // If BOTH DEVICE_DISCOVERY and DEVICE_DISCOVERY_REAL work orders for WO-MERGED-MASTER-88 now contain SIMULATED tasks,
    // a subsequent REAL auto-bind still allocates DEVICE_DISCOVERY_REAL_2 cleanly with zero UNIQUE collision!
    const secondTaintedSpoolId = 'sp-tainted-realwo-' + randomUUID().slice(0, 8);
    await owner.query(
      `INSERT INTO m02.cable_spool(id, factory_id, work_order_id, spool_code, specification_id)
       VALUES($1, 'factory-local', $2, 'P-SIM-ON-REALWO', 'SP110-800')`,
      [secondTaintedSpoolId, realOnMergedData.data.work_order_id]
    );
    await owner.query(
      `INSERT INTO m02.inspection_task(id, factory_id, task_code, work_order_id, spool_id, device_id, process_id, specification_id, metric_code, planned_length_m, data_environment, state, creation_source, rule_snapshot, context_snapshot)
       SELECT $1, 'factory-local', '202699990003', $2, $3, 'HY-JX-01', process_id, 'SP110-800', 'WIRE_GAP', 500, 'SIMULATED', 'ENDED', 'AUTO', '{"approval_state":"UNAPPROVED"}'::jsonb, '{}'::jsonb
       FROM m01.device WHERE id='HY-JX-01'`,
      ['task-taint-realwo-' + randomUUID().slice(0, 8), realOnMergedData.data.work_order_id, secondTaintedSpoolId]
    );
    await owner.query(
      `INSERT INTO ext_read.incoming_dispatch_order(line_id, work_order_code, spool_code, specification_code, updated_at)
       VALUES('ERP-MERGED-CHILD-LINE-2', 'WO-MERGED-MASTER-88', 'P-MERGED-88C', 'SP110-800', now())`
    );
    const realThirdWoRes = await fetch(baseUrl + '/devices/HY-JX-REAL-01/odm-auto-bind', {
      method: 'POST',
      headers: realHeaders,
      body: JSON.stringify({ connection_id: realSharedSess.data.connection_id, line_id: 'ERP-MERGED-CHILD-LINE-2', first_sample_time: new Date().toISOString(), last_sample_time: new Date().toISOString() }),
    });
    assert.equal(realThirdWoRes.status, 200, 'allocates DEVICE_DISCOVERY_REAL_2 when both DEVICE_DISCOVERY and DEVICE_DISCOVERY_REAL are tainted');
    const realThirdWoData: any = await realThirdWoRes.json();
    assert.notEqual(realThirdWoData.data.work_order_id, masterMergeWoId);
    assert.notEqual(realThirdWoData.data.work_order_id, realOnMergedData.data.work_order_id);

    // 6. Real ODM auto-bind + Measurement ingest (VALID PASS + VALID FAIL + INVALID precision-overflow) -> authoritative /simulator/measurement-evaluations
    const sessRes = await fetch(baseUrl + '/device-sessions', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        schema_version: '1.0',
        device_id: 'HY-JX-01',
        data_environment: 'SIMULATED',
        client_session_id: 'sess-simwb01-01',
        producer_version: 'sim-wb01-test',
      }),
    });
    assert.equal(sessRes.status, 200);
    const connId = ((await sessRes.json()) as any).data.connection_id;

    // The three new samples must follow the earlier device switches in this test.
    // Backdating by three seconds overlapped a different order on fast runners.
    const nowMs = Date.now();
    const bindRes = await fetch(baseUrl + '/devices/HY-JX-01/odm-auto-bind', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        connection_id: connId,
        line_id: 'SIM-RACE-001',
        first_sample_time: new Date(nowMs - 2).toISOString(),
        last_sample_time: new Date(nowMs).toISOString(),
      }),
    });
    assert.equal(bindRes.status, 200);
    const bindData = ((await bindRes.json()) as any).data;

    const makeRec = (seq: number, sourceKey: string, val: string | null, status: 'VALID' | 'INVALID') => ({
      record_id: sourceKey,
      device_id: 'HY-JX-01',
      capture_session_id: bindData.capture_session_id,
      capture_sequence: String(seq),
      source_record_id: sourceKey,
      source_session_id: null,
      source_sequence: String(seq),
      sample_kind: 'NEW_SAMPLE',
      task_id: bindData.task_id,
      binding_id: bindData.binding_id,
      binding_version: String(bindData.binding_version),
      sample_time: new Date(nowMs - (3 - seq)).toISOString(),
      time_source: 'SIMULATOR',
      position_m: String(seq * 5),
      position_quality: 'KNOWN',
      position_segment_id: bindData.capture_session_id,
      source_type: 'DEVICE',
      data_environment: 'SIMULATED',
      data_status: status,
      recipe_version_id: bindData.recipe_version_id,
      values: [
        {
          metric_code: 'WIRE_GAP',
          value: val,
          unit: 'mm',
          data_status: status,
          source_quality_result: 'NOT_EVALUATED',
          method_id: bindData.method_id,
          window: { kind: 'INSTANT', definition_id: null, start: null, end: null, position_from_m: null, position_to_m: null },
          reason_code: status === 'INVALID' ? 'VENDOR_NUMBER_PRECISION_UNSUPPORTED' : null,
        },
      ],
      raw: {
        schema_version: 'inspur-gap-http.v1',
        data: { vendor_record_json: JSON.stringify({ id: sourceKey, lineId: 'SIM-RACE-001', dataType: 'GAP' }) },
      },
      evidence_refs: [],
    });

    const ingestRes = await fetch(baseUrl + '/measurements:ingest', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'batch-simwb01-' + randomUUID(),
        sent_at: new Date().toISOString(),
        records: [
          makeRec(1, 'odm-rec-pass', '1.35', 'VALID'),
          makeRec(2, 'odm-rec-fail', '3.75', 'VALID'),
          makeRec(3, 'odm-rec-invalid-overflow', null, 'INVALID'),
        ],
      }),
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson: any = await ingestRes.json();
    assert.equal(ingestJson.data.counts.stored, 3);

    const evalRes = await fetch(baseUrl + '/simulator/measurement-evaluations', {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        device_id: 'HY-JX-01',
        source_ids: ['odm-rec-pass', 'odm-rec-fail', 'odm-rec-invalid-overflow', 'odm-rec-missing-id'],
      }),
    });
    assert.equal(evalRes.status, 200);
    const evalItems: any[] = ((await evalRes.json()) as any).data.items;
    assert.equal(evalItems[0].quality_result, 'PASS');
    assert.equal(evalItems[1].quality_result, 'FAIL');
    assert.equal(evalItems[2].quality_result, 'NOT_EVALUATED');
    assert.equal(evalItems[2].evaluation_reason, 'VENDOR_NUMBER_PRECISION_UNSUPPORTED');
    assert.equal(evalItems[3].found, false);

    // 7. 16x concurrent GET /simulator/dispatch-orders (verifies fast task_statistics lookup without pool exhaustion)
    const parGet = await Promise.all(
      Array.from({ length: 16 }, () => fetch(baseUrl + '/simulator/dispatch-orders?line_id=SIM-RACE-001', { headers: headersA }))
    );
    assert.ok(parGet.every(r => r.status === 200));
    const finalCtx: any = await parGet[0].json();
    const matchedOrder = finalCtx.data.orders.find((o: any) => o.line_id === 'SIM-RACE-001');
    assert.ok(matchedOrder);
    const jxMatch = matchedOrder.matches.find((m: any) => m.device_id === 'HY-JX-01');
    assert.equal(jxMatch.rule_source, 'TASK_FROZEN');
    assert.equal(matchedOrder.tasks[0].summary.total, 3);
    assert.equal(matchedOrder.tasks[0].summary.failed, 1);

    // 8. P1 Real OVALITY + SHEATH_THICKNESS end-to-end verification through WorkbenchManager -> real M02 APPLIED ack -> real M04 + InfluxDB + verifySheath!
    process.env.CONTRACT_ROOT = resolve(root, 'contracts');
    process.env.INSPUR_ADAPTER_ROOT = resolve(root, 'adapters/inspur/http');
    const { Queue } = require(resolve(root, 'tools/simulator/dist/queue.js'));
    const { DeviceClient } = require(resolve(root, 'tools/simulator/dist/client.js'));
    const { WorkbenchManager } = require(resolve(root, 'tools/simulator/dist/workbench.js'));

    // Create & start a real SIMULATED OVALITY (roundness-min-max.v1, unit '1') + SHEATH_THICKNESS task on HY-BY-01
    await owner.query("INSERT INTO m03.metric_definition(code, name, unit, display_scale) VALUES('SHEATH_THICKNESS', '护套厚度', 'mm', 3) ON CONFLICT DO NOTHING");
    await owner.query("INSERT INTO m01.specification_applicability(specification_id, process_id, metric_code) VALUES('SP110-800', 'process-by', 'SHEATH_THICKNESS') ON CONFLICT DO NOTHING");
    const byRndRule = {
      schema_version: 'rule-snapshot.v1',
      method_id: 'roundness-min-max.v1',
      method_version: '1',
      approval_state: 'APPROVED',
      comparison: { operator: 'GE', lower: '0.92', upper: null },
      parameters: { unit: '1' },
    };
    const htRule = {
      schema_version: 'rule-snapshot.v1',
      method_id: 'sheath-a-mean-minus-b-mean.meter-time.v3',
      method_version: '1',
      approval_state: 'APPROVED',
      comparison: { operator: 'GE', lower: '2.5', upper: null },
      parameters: { unit: 'mm' },
    };
    const hashJson = (obj: any) => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
    await owner.query(
      `INSERT INTO m03.recipe_version(id, factory_id, metric_code, revision, approval_state, rule_snapshot, source_metadata, snapshot_hash)
       VALUES
         ('BY-RND-V1.0', 'factory-local', 'OVALITY', 'V1.0', 'APPROVED', $1::jsonb, '{}'::jsonb, $2),
         ('HT-V1.0', 'factory-local', 'SHEATH_THICKNESS', 'V1.0', 'APPROVED', $3::jsonb, '{}'::jsonb, $4)`,
      [JSON.stringify(byRndRule), hashJson(byRndRule), JSON.stringify(htRule), hashJson(htRule)]
    );
    await owner.query(
      `INSERT INTO m03.recipe_metadata(recipe_version_id, factory_id, group_id, code, name, version_number, unit, standard_reference, reason)
       VALUES
         ('BY-RND-V1.0', 'factory-local', 'BY-RND', 'BY-RND-V1.0', '圆整度轴比配方', 1, '1', 'GB/T', 'test'),
         ('HT-V1.0', 'factory-local', 'HT-DEF', 'HT-V1.0', '护套厚度配方', 1, 'mm', 'GB/T', 'test')`
    );
    await owner.query("INSERT INTO m03.recipe_state(recipe_version_id) VALUES('BY-RND-V1.0'), ('HT-V1.0')");

    const ovaWo: any = await (await fetch(baseUrl + '/work-orders', {
      method: 'POST',
      headers: { ...userHeaders, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ external_code: 'WO-SIM-OVA-REAL', specification_ids: ['SP110-800'] }),
    })).json();
    const ovaSpool: any = await (await fetch(baseUrl + '/spools', {
      method: 'POST',
      headers: { ...userHeaders, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ work_order_id: ovaWo.data.id, spool_code: 'SP-SIM-OVA-01', specification_id: 'SP110-800' }),
    })).json();
    const ovaTaskCreateRes = await fetch(baseUrl + '/tasks', {
      method: 'POST',
      headers: { ...userHeaders, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({
        work_order_id: ovaWo.data.id,
        spool_id: ovaSpool.data.id,
        device_id: 'HY-BY-01',
        process_id: 'process-by',
        specification_id: 'SP110-800',
        metric_code: 'OVALITY',
        recipe_version_id: 'BY-RND-V1.0',
        sheath_recipe_version_id: 'HT-V1.0',
        planned_length_m: '200',
      }),
    });
    assert.equal(ovaTaskCreateRes.status, 200);
    const ovaTask = ((await ovaTaskCreateRes.json()) as any).data;
    const ovaStartRes = await fetch(`${baseUrl}/tasks/${ovaTask.id}:start`, {
      method: 'POST',
      headers: { ...userHeaders, 'Idempotency-Key': randomUUID(), 'If-Match': `"${ovaTask.version}"` },
      body: JSON.stringify({}),
    });
    assert.equal(ovaStartRes.status, 200);
    const assignRow = await owner.query('SELECT id FROM m02.task_device_binding WHERE task_id=$1 ORDER BY binding_version DESC LIMIT 1', [ovaTask.id]);
    const realBindingId = assignRow.rows[0].id;

    // Spin up a lightweight Edge relay that attaches edge_gateway + edge_sheath (identical to Go Edge M09) and forwards directly to real 4192 /measurements:ingest!
    const edgeReceipts = new Map<string, any>();
    const edgeRelay = createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const send = (c: number, d: any) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
      if (u.pathname === '/edge/v1/scanner-state') {
        send(200, {
          state: 'RUNNING',
          run: {
            id: 'edge-real-pg-run',
            taskId: ovaTask.id,
            bindingId: realBindingId,
            order: { code: 'WO-SIM-OVA-REAL', spool: 'SP-SIM-OVA-01', taskCode: ovaTask.task_code },
            config: { deviceId: 'HY-BY-01', sync: { distanceMm: 200, revision: '1' } },
          },
        });
        return;
      }
      if (u.pathname === '/edge/v1/measurements:accept') {
        let raw = ''; for await (const c of req) raw += c;
        const b = JSON.parse(raw);
        const enrichedRecords = b.records.map((r: any) => {
          const obs = r.raw.data.observation;
          const m = r.raw.data.edge_simulation.meter;
          const gb = r.raw.data.edge_simulation.gauge_b;
          const aMean = new Decimal(obs.diameter_x_mm).plus(obs.diameter_y_mm).div(2);
          const bMean = new Decimal(gb.values[0]).plus(gb.values[1]).div(2);
          const sheathVal = aMean.minus(bMean);
          return {
            ...r,
            raw: {
              ...r.raw,
              data: {
                ...r.raw.data,
                edge_gateway: { run_id: 'edge-real-pg-run', received_at: new Date().toISOString() },
                edge_sheath: {
                  status: 'TIME_COMPENSATED',
                  method: 'sheath-a-mean-minus-b-mean.meter-time.v3',
                  value: sheathVal.toFixed(10),
                  unit: 'mm',
                  aMean: aMean.toFixed(10),
                  bMean: bMean.toFixed(10),
                  aAt: r.sample_time,
                  bAt: gb.sample_time,
                  targetAt: gb.sample_time,
                  delayMs: String(m.delay_ms),
                  distanceMm: String(m.distance_mm),
                  syncRevision: m.sync_revision,
                  meterSource: 'SIMULATED',
                  meterRecordId: m.record_id,
                  upstreamGauge: 'B',
                  residualMs: '0',
                },
              },
            },
          };
        });
        const fwd = await fetch(baseUrl + '/measurements:ingest', {
          method: 'POST',
          headers: { ...headersA, 'X-Huiyan-Edge-Token': env.OVALITY_EDGE_TOKEN },
          body: JSON.stringify({ ...b, records: enrichedRecords }),
        });
        const fwdJson: any = await fwd.json();
        assert.equal(fwd.status, 200, JSON.stringify(fwdJson));
        for (const it of fwdJson.data.items) edgeReceipts.set(it.source_id, it);
        send(200, {
          schema_version: 'edge-local.1',
          batch_id: b.batch_id,
          items: b.records.map((r: any, idx: number) => ({ status: 'LOCAL_DURABLE', source_id: r.record_id, device_id: r.device_id, sample_id: idx + 1 })),
        });
        return;
      }
      if (u.pathname === '/edge/v1/measurement-receipts') {
        let raw = ''; for await (const c of req) raw += c;
        const b = JSON.parse(raw);
        send(200, {
          schema_version: 'edge-receipts.1',
          items: b.records.map((r: any) => ({
            source_id: r.record_id,
            device_id: r.device_id,
            local_durable: true,
            receipt: edgeReceipts.get(r.record_id) || null,
          })),
        });
        return;
      }
      send(404, {});
    });
    await new Promise<void>(r => edgeRelay.listen(0, '127.0.0.1', r));
    process.env.OVALITY_EDGE_URL = 'http://127.0.0.1:' + (edgeRelay.address() as any).port;
    process.env.OVALITY_EDGE_INBOUND_TOKEN = 'edge-inbound-test';

    const simDbPath = join(storageDir, 'wb-real-ova.sqlite');
    const simQueue = new Queue(simDbPath);
    const wbReal = new WorkbenchManager(simQueue, new DeviceClient(`http://127.0.0.1:${port}`, access.device_token, simQueue), simDbPath, `http://127.0.0.1:${port}`, access.device_token);
    try {
      const ovaOut = await wbReal.emitSingle({
        metric: 'OVALITY',
        device_id: 'HY-BY-01',
        line_id: '',
        kind: 'NORMAL',
        normal_value: 2.0,
        seat_m: 15,
        speed_m_min: 20,
        b_diameter_mm: 34.0,
        meter_delay_ms: 1200,
        jitter: false,
      });
      const detail = await wbReal.sampleDetail(ovaOut.record_id);
      assert.equal(detail.reconciliation.chain_code, 'STORED', 'OVALITY must pass M02 APPLIED ack check and reach STORED in M04');
      assert.equal(detail.reconciliation.verdict, 'PASS');
      assert.equal(detail.center_evaluation.sheath_result?.status, 'VERIFIED', 'Center M04 verifySheath verified A/B meter pairing');
    } finally {
      await wbReal.close();
      simQueue.db.close();
      await new Promise<void>(r => edgeRelay.close(() => r()));
      delete process.env.OVALITY_EDGE_URL;
      delete process.env.OVALITY_EDGE_INBOUND_TOKEN;
    }
  } finally {
    if (api && !api.killed) {
      api.kill();
      await pause(400);
    }
    await owner.end();
    const dropPool = new Pool({ connectionString: adminDbUrl });
    await dropPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await dropPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  }
});
