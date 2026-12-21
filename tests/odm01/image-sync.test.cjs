'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  detectImageMime,
  resolveVendorImageUrl,
  syncRecordEvidence,
} = require('../../adapters/inspur/http/image-sync.cjs');
const { AutoCollector } = require('../../adapters/inspur/http/collector.cjs');
const { GAP, testConfig, dateText } = require('../../adapters/inspur/http/contract.cjs');

// Minimal valid 1x1 RGB PNG
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex'
);

test('IMG06 resolveVendorImageUrl supports full same-host HTTP URL and relative path, while skipping empty/Windows local paths and blocking SSRF', () => {
  const base = 'http://192.168.10.102:8080';

  assert.deepEqual(resolveVendorImageUrl(base, ''), { url: null, skipReason: 'EMPTY' });
  assert.deepEqual(resolveVendorImageUrl(base, '   '), { url: null, skipReason: 'EMPTY' });
  assert.deepEqual(resolveVendorImageUrl(base, 'D:\\InspurData\\Pic\\20261208\\001.jpg'), {
    url: null,
    skipReason: 'LOCAL_DISK_PATH_UNSUPPORTED',
  });
  assert.deepEqual(resolveVendorImageUrl(base, '\\\\192.168.10.102\\share\\001.jpg'), {
    url: null,
    skipReason: 'LOCAL_DISK_PATH_UNSUPPORTED',
  });
  assert.deepEqual(resolveVendorImageUrl(base, 'http://169.254.169.254/latest/meta-data'), {
    url: null,
    skipReason: 'CROSS_HOST_BLOCKED',
    sameOriginAsVendorApi: false,
  });

  // Standard full HTTP URL on same equipment IP & port (same origin)
  assert.deepEqual(resolveVendorImageUrl(base, 'http://192.168.10.102:8080/pic/20261208/gap_01.jpg'), {
    url: 'http://192.168.10.102:8080/pic/20261208/gap_01.jpg',
    skipReason: null,
    sameOriginAsVendorApi: true,
  });
  // Different port on same equipment IP (allowed host, but NOT same origin -> never forwards vendor API token)
  assert.deepEqual(resolveVendorImageUrl(base, 'http://192.168.10.102:8081/pic/gap_01.jpg'), {
    url: 'http://192.168.10.102:8081/pic/gap_01.jpg',
    skipReason: null,
    sameOriginAsVendorApi: false,
  });
  // Relative path against baseUrl
  assert.deepEqual(resolveVendorImageUrl(base, '/sys/copperStrip/pic/gap_01.png'), {
    url: 'http://192.168.10.102:8080/sys/copperStrip/pic/gap_01.png',
    skipReason: null,
    sameOriginAsVendorApi: true,
  });
  assert.equal(detectImageMime(TINY_PNG), 'image/png');
});

test('IMG06 AutoCollector syncs vendor HTTP defect images to /api/v1/evidence without blocking records when local path or 404 occurs', async t => {
  const t0 = Date.parse('2026-12-08T02:00:00.000Z');
  const dt = ms => dateText(ms, 480);
  let vendorPort = 0;

  const makeRow = (id, width, picFn) => ({
    id,
    workTableTeam: '甲班',
    customerNames: '测试厂',
    lineId: 'GD-IMG06-01',
    voltageLevel: '110kV',
    processStandard: 'GB/T 11017',
    dataDate: dt(t0).slice(0, 10),
    dataTime: dt(t0).slice(11),
    seat: 15.2,
    buildWidth: width,
    createTime: dt(t0),
    get buildPicPath() {
      return picFn();
    },
    dataCreateTime: String(t0),
    coreSpeed: 12.5,
    dataType: 'GAP',
    horspace: null,
    toleranceTop: 3,
    toleranceBottom: 0,
  });

  const vendorRows = [
    makeRow('row-rel-png', 3.45, () => '/sys/copperStrip/pic/row-rel-png.png'),
    makeRow('row-full-url', 3.62, () => `http://127.0.0.1:${vendorPort}/pic/row-full-url.png`),
    makeRow('row-win-disk', 3.2, () => 'D:\\Pic\\local_only.jpg'),
    makeRow('row-404', 3.3, () => '/pic/missing.png'),
  ];

  const vendorServer = createServer(async (req, res) => {
    if (req.method === 'GET' && (req.url === '/sys/copperStrip/pic/row-rel-png.png' || req.url === '/pic/row-full-url.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(TINY_PNG.length) });
      res.end(TINY_PNG);
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = '';
    for await (const c of req) raw += c;
    const q = JSON.parse(raw);
    const plainRows = vendorRows.map(r => ({ ...r, buildPicPath: r.buildPicPath }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 200,
        success: true,
        msg: 'ok',
        timestamp: String(Date.now()),
        count: plainRows.length,
        data: q.page === 1 ? plainRows : [],
      })
    );
  });
  await new Promise(r => vendorServer.listen(0, '127.0.0.1', r));
  vendorPort = vendorServer.address().port;
  t.after(() => new Promise(r => { vendorServer.close(r); vendorServer.closeAllConnections(); }));

  const uploadedEvidence = [];
  const ingestedRecords = [];

  const platformServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBuf = Buffer.concat(chunks);

    if (req.url === '/api/v1/evidence' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '');
      assert.match(ct, /^multipart\/form-data; boundary=/);
      const rawText = rawBuf.toString('latin1');
      const metaMatch = rawText.match(/name="metadata"\r\nContent-Type: application\/json\r\n\r\n(\{[^\r\n]+\})\r\n/);
      assert.ok(metaMatch, 'metadata part present');
      const meta = JSON.parse(metaMatch[1]);
      assert.equal(meta.sha256, createHash('sha256').update(TINY_PNG).digest('hex'));
      assert.equal(meta.byte_size, TINY_PNG.length);
      assert.equal(meta.content_type, 'image/png');
      uploadedEvidence.push(meta);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 'OK',
          data: {
            evidence_id: 'ev-' + uploadedEvidence.length,
            upload_id: meta.upload_id,
            sha256: meta.sha256,
            availability: 'AVAILABLE',
            duplicate: false,
          },
        })
      );
      return;
    }

    const body = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : null;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/ingestion/profile') {
      res.end(
        JSON.stringify({
          code: 'OK',
          data: {
            data_environment: 'SIMULATED',
            devices: [{ device_id: 'HY-JX-01', raw_schema_versions: ['inspur-gap-http.v1'], image_supported: true }],
          },
        })
      );
      return;
    }
    if (req.url === '/api/v1/device-sessions') {
      res.end(JSON.stringify({ code: 'OK', data: { connection_id: 'conn-img06', active: true } }));
      return;
    }
    if (req.url === '/api/v1/device-status:heartbeat') {
      res.end(JSON.stringify({ code: 'OK', data: { accepted: true } }));
      return;
    }
    if (req.url === '/api/v1/devices/HY-JX-01/odm-auto-bind') {
      res.end(
        JSON.stringify({
          code: 'OK',
          data: {
            reused: false,
            device_id: 'HY-JX-01',
            line_id: body.line_id,
            data_environment: 'SIMULATED',
            metric_code: GAP,
            task_id: 'task-img06',
            task_code: '202612080001',
            binding_id: 'bind-img06',
            binding_version: '1',
            recipe_version_id: 'JX-V1.0',
            method_id: 'inspur-gap-http.v1',
            rule_snapshot: {
              schema_version: 'rule-snapshot.v1',
              method_id: 'gap-max-width.v1',
              method_version: '1.0',
              approval_state: 'APPROVED',
              comparison: { operator: 'LE', lower: null, upper: '3' },
              parameters: { unit: 'mm' },
            },
            capture_session_id: 'odm-sess-img06',
            effective_at: body.first_sample_time,
            next_capture_sequence: '1',
          },
        })
      );
      return;
    }
    if (req.url === '/api/v1/measurements:ingest') {
      ingestedRecords.push(...body.records);
      const items = body.records.map((r, i) => ({
        input_index: i,
        source_id: r.record_id,
        receipt_status: 'STORED',
        initial_status: 'STORED',
      }));
      res.end(JSON.stringify({ code: 'OK', data: { counts: { total: items.length }, items } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 'NOT_FOUND' }));
  });
  await new Promise(r => platformServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { platformServer.close(r); platformServer.closeAllConnections(); }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hy-img06-'));
  const collector = new AutoCollector({
    ...testConfig(GAP),
    baseUrl: `http://127.0.0.1:${vendorPort}`,
    platformUrl: `http://127.0.0.1:${platformServer.address().port}`,
    platformToken: 'test-device-token',
    deviceId: 'HY-JX-01',
    queueFile: path.join(dir, 'auto.sqlite'),
    initialLookbackMs: 3600000,
  });

  try {
    const summary = await collector.pollOnce(t0 + 5000);
    // All 4 numeric measurement records were stored without being blocked by the Windows disk path or 404 image!
    assert.equal(ingestedRecords.length, 4);
    assert.deepEqual(summary.states.map(s => ({ ...s })), [{ state: 'STORED', count: 4 }]);
    // Both HTTP URL forms (relative and full same-host URL) uploaded cleanly to /api/v1/evidence!
    assert.equal(uploadedEvidence.length, 2);
    const syncRows = collector.db.prepare('SELECT id, state FROM evidence_sync ORDER BY id').all();
    assert.deepEqual(
      syncRows.map(r => [r.id, r.state]),
      [
        ['row-404', 'RETRYABLE'],
        ['row-full-url', 'UPLOADED'],
        ['row-rel-png', 'UPLOADED'],
        ['row-win-disk', 'SKIPPED'],
      ]
    );
    // Exhaust bounded 404 retries (5 attempts total) and confirm permanent missing image settles as FAILED.
    for (let attempt = 2; attempt <= 5; attempt++) {
      collector.db.prepare("UPDATE evidence_sync SET next_retry_ms=0 WHERE id='row-404'").run();
      await collector.syncPendingImages();
    }
    const final404 = collector.db.prepare("SELECT state, attempts FROM evidence_sync WHERE id='row-404'").get();
    assert.equal(final404.state, 'FAILED');
    assert.equal(final404.attempts, 5);
  } finally {
    collector.close();
  }
});

test('AutoCollector only fetches and archives defect (FAIL) images under task rule_snapshot, skipping PASS, boundary, and invalid rows', async t => {
  const t0 = Date.parse('2026-12-08T03:00:00.000Z');
  const dt = ms => dateText(ms, 480);
  const fetchedImagePaths = [];

  const vendorRows = [
    {
      id: 'row-pass',
      workTableTeam: 'admin',
      customerNames: '1',
      lineId: 'GD-FAIL-ONLY-01',
      dataDate: dt(t0).slice(0, 10),
      dataTime: dt(t0).slice(11),
      seat: 10.0,
      buildWidth: 1.85,
      createTime: dt(t0),
      buildPicPath: '/pic/row-pass.png',
      dataCreateTime: String(t0),
      coreSpeed: 16.4,
      dataType: 'GAP',
    },
    {
      id: 'row-boundary',
      workTableTeam: 'admin',
      customerNames: '1',
      lineId: 'GD-FAIL-ONLY-01',
      dataDate: dt(t0 + 1000).slice(0, 10),
      dataTime: dt(t0 + 1000).slice(11),
      seat: 10.5,
      buildWidth: 3.0,
      createTime: dt(t0 + 1000),
      buildPicPath: '/pic/row-boundary.png',
      dataCreateTime: String(t0 + 1000),
      coreSpeed: 16.4,
      dataType: 'GAP',
    },
    {
      id: 'row-invalid',
      workTableTeam: null,
      customerNames: null,
      lineId: 'GD-FAIL-ONLY-01',
      dataDate: null,
      dataTime: null,
      seat: null,
      buildWidth: null,
      createTime: null,
      buildPicPath: '/pic/row-invalid.png',
      dataCreateTime: String(t0 + 2000),
      coreSpeed: null,
      dataType: 'GAP',
    },
    {
      id: 'row-fail',
      workTableTeam: null,
      customerNames: null,
      lineId: 'GD-FAIL-ONLY-01',
      dataDate: null,
      dataTime: null,
      seat: 11.2,
      buildWidth: 3.0001,
      createTime: null,
      buildPicPath: '/pic/row-fail.png',
      dataCreateTime: String(t0 + 3000),
      coreSpeed: 22.8,
      dataType: 'GAP',
    },
  ];

  const vendorServer = createServer(async (req, res) => {
    if (req.method === 'GET') {
      fetchedImagePaths.push(req.url);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(TINY_PNG.length) });
      res.end(TINY_PNG);
      return;
    }
    let raw = '';
    for await (const c of req) raw += c;
    const q = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 200,
        success: true,
        msg: 'ok',
        timestamp: String(Date.now()),
        count: vendorRows.length,
        data: q.page === 1 ? vendorRows : [],
      })
    );
  });
  await new Promise(r => vendorServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { vendorServer.close(r); vendorServer.closeAllConnections(); }));

  const uploadedEvidence = [];
  const platformServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBuf = Buffer.concat(chunks);
    if (req.url === '/api/v1/evidence' && req.method === 'POST') {
      const rawText = rawBuf.toString('latin1');
      const metaMatch = rawText.match(/name="metadata"\r\nContent-Type: application\/json\r\n\r\n(\{[^\r\n]+\})\r\n/);
      const meta = JSON.parse(metaMatch[1]);
      uploadedEvidence.push(meta);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'OK', data: { evidence_id: 'ev-fail-1', upload_id: meta.upload_id, sha256: meta.sha256, availability: 'AVAILABLE', duplicate: false } }));
      return;
    }
    const body = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : null;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/ingestion/profile') {
      res.end(JSON.stringify({ code: 'OK', data: { data_environment: 'SIMULATED', devices: [{ device_id: 'HY-JX-01', raw_schema_versions: ['inspur-gap-http.v1'], image_supported: true }] } }));
      return;
    }
    if (req.url === '/api/v1/device-sessions') {
      res.end(JSON.stringify({ code: 'OK', data: { connection_id: 'conn-fail-only', active: true } }));
      return;
    }
    if (req.url === '/api/v1/device-status:heartbeat') {
      res.end(JSON.stringify({ code: 'OK', data: { accepted: true } }));
      return;
    }
    if (req.url === '/api/v1/devices/HY-JX-01/odm-auto-bind') {
      res.end(
        JSON.stringify({
          code: 'OK',
          data: {
            reused: false,
            device_id: 'HY-JX-01',
            line_id: body.line_id,
            data_environment: 'SIMULATED',
            metric_code: GAP,
            task_id: 'task-fail-only',
            task_code: '202612080002',
            binding_id: 'bind-fail-only',
            binding_version: '1',
            recipe_version_id: 'JX-V1.0',
            method_id: 'gap-max-width.v1',
            rule_snapshot: {
              schema_version: 'rule-snapshot.v1',
              method_id: 'gap-max-width.v1',
              method_version: '1.0',
              approval_state: 'APPROVED',
              comparison: { operator: 'LE', lower: null, upper: '3' },
              parameters: { unit: 'mm' },
            },
            capture_session_id: 'odm-sess-fail-only',
            effective_at: body.first_sample_time,
            next_capture_sequence: '1',
          },
        })
      );
      return;
    }
    if (req.url === '/api/v1/measurements:ingest') {
      const items = body.records.map((r, i) => ({
        input_index: i,
        source_id: r.record_id,
        receipt_status: 'STORED',
        initial_status: 'STORED',
      }));
      res.end(JSON.stringify({ code: 'OK', data: { counts: { total: items.length }, items } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 'NOT_FOUND' }));
  });
  await new Promise(r => platformServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { platformServer.close(r); platformServer.closeAllConnections(); }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hy-fail-only-'));
  const collector = new AutoCollector({
    ...testConfig(GAP),
    baseUrl: `http://127.0.0.1:${vendorServer.address().port}`,
    platformUrl: `http://127.0.0.1:${platformServer.address().port}`,
    platformToken: 'test-device-token',
    deviceId: 'HY-JX-01',
    queueFile: path.join(dir, 'auto.sqlite'),
    initialLookbackMs: 3600000,
  });

  try {
    await collector.pollOnce(t0 + 5000);
    // Only the over-limit (3.0001 mm > 3 mm) row triggered an image download and upload!
    assert.deepEqual(fetchedImagePaths, ['/pic/row-fail.png']);
    assert.equal(uploadedEvidence.length, 1);
    const syncRows = collector.db.prepare('SELECT id, state, detail FROM evidence_sync ORDER BY id').all();
    assert.deepEqual(
      syncRows.map(r => [r.id, r.state, r.detail]),
      [
        ['row-boundary', 'SKIPPED', 'PASS_RECORD_SKIPPED'],
        ['row-fail', 'UPLOADED', 'ev-fail-1'],
        ['row-invalid', 'SKIPPED', 'NON_VALID_RECORD_SKIPPED'],
        ['row-pass', 'SKIPPED', 'PASS_RECORD_SKIPPED'],
      ]
    );
  } finally {
    collector.close();
  }
});
