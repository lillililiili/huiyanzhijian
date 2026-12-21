'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GAP, testConfig, mapRecord, dateText } = require('../../adapters/inspur/http/contract.cjs');
const { isRecordRuleFailure } = require('../../adapters/inspur/http/image-sync.cjs');
const { AutoCollector } = require('../../adapters/inspur/http/auto-collector.cjs');
const {
  initVendorStore,
  externalVendorGapQuery,
  renderExternalMockPng,
} = require('../../tools/simulator/dist/vendor-http');

const DOC_ITEM_KEYS = [
  'id', 'dataType', 'workTableTeam', 'customerNames', 'voltageLevel', 'processStandard', 'processWidth', 'lineId',
  'dataDate', 'dataTime', 'seat', 'buildWidth', 'createTime', 'buildPicPath', 'x1', 'y1', 'x2', 'y2', 'x0', 'y0',
  'horspace', 'dataCreateTime', 'toleranceTop', 'toleranceBottom', 'coreSpeed',
];

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex'
);

test('SHOP01 T01+T12: external vendor GAP/PITCH protocol matches 25-field spec and contract rejects negative gap', () => {
  const db = new DatabaseSync(':memory:');
  initVendorStore(db);
  try {
    const gapRes = externalVendorGapQuery(db, { dataType: 'GAP', limit: 5, page: 1 }, 'http://127.0.0.1:4196');
    assert.equal(gapRes.code, 200);
    assert.equal(gapRes.success, true);
    assert.ok(gapRes.count >= 5 && gapRes.data.length === 5);
    assert.deepEqual(Object.keys(gapRes.data[0]), DOC_ITEM_KEYS);
    assert.ok(gapRes.data[0].dataCreateTime >= gapRes.data[1].dataCreateTime);

    const pitchRes = externalVendorGapQuery(db, { dataType: 'PITCH', limit: 3, page: 1 }, 'http://127.0.0.1:4196');
    assert.equal(pitchRes.code, 200);
    assert.equal(pitchRes.data[0].dataType, 'PITCH');
    assert.deepEqual(Object.keys(pitchRes.data[0]), DOC_ITEM_KEYS);

    const badDt = externalVendorGapQuery(db, { dataType: 'XX' }, 'http://127.0.0.1:4196');
    assert.equal(badDt.code, 400);
    assert.equal(badDt.success, false);
    assert.deepEqual(badDt.data, []);

    const missingDt = externalVendorGapQuery(db, { limit: 5 }, 'http://127.0.0.1:4196');
    assert.equal(missingDt.code, 400);

    const png = renderExternalMockPng('11004-4');
    assert.equal(png.readUInt32BE(16), 800);
    assert.equal(png.readUInt32BE(20), 400);

    const neg = mapRecord(
      { ...gapRes.data[0], lineId: 'NEG-LINE', buildWidth: -0.5, processWidth: 4.0 },
      { lineId: 'NEG-LINE', metric: GAP, device_id: 'HY-JX-01', capture_session_id: 'sess-1', capture_sequence: '1' },
      testConfig(GAP)
    );
    assert.equal(neg.data_status, 'INVALID');
    assert.equal(neg.values[0].value, null);
    assert.equal(neg.values[0].reason_code, 'VENDOR_NEGATIVE_VALUE_INVALID');
    assert.equal(neg.values[0].source_quality_result, 'NOT_EVALUATED');

    // P1-09: missing process_width under DEVICE_PROCESS_WIDTH must never borrow earlier task upper limit for image fetching
    const noPw = mapRecord(
      { ...gapRes.data[0], lineId: 'NOPW-LINE', buildWidth: 5.2, processWidth: null },
      { lineId: 'NOPW-LINE', metric: GAP, device_id: 'HY-JX-01', capture_session_id: 'sess-2', capture_sequence: '1' },
      testConfig(GAP)
    );
    const devSnap = {
      schema_version: 'rule-snapshot.v1',
      method_id: 'device-process-width',
      method_version: '1.0',
      approval_state: 'APPROVED',
      comparison: { operator: 'LE', lower: null, upper: '4' },
      parameters: { unit: 'mm', source: 'DEVICE_PROCESS_WIDTH' },
    };
    assert.deepEqual(isRecordRuleFailure(noPw, devSnap), {
      isFail: false,
      reason: 'DEVICE_PROCESS_WIDTH_MISSING_SKIPPED',
    });

    // P1-12: closed DB returns explicit 500 error envelope instead of silent 200 empty
    const closedDb = new DatabaseSync(':memory:');
    initVendorStore(closedDb);
    closedDb.close();
    const dbErrRes = externalVendorGapQuery(closedDb, { dataType: 'GAP', limit: 5, page: 1 }, 'http://127.0.0.1:4196');
    assert.equal(dbErrRes.code, 500);
    assert.equal(dbErrRes.success, false);

    // Round-2 P0-A: Legacy 5-column clock_wait SQLite file upgrades transactionally with 100% data conservation
    const upgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hy-cw-upg-'));
    const upgFile = path.join(upgDir, 'legacy.sqlite');
    const legacyDb = new DatabaseSync(upgFile);
    legacyDb.exec(`
      CREATE TABLE clock_wait(
        id TEXT PRIMARY KEY,
        line_id TEXT NOT NULL,
        sample_ms INTEGER NOT NULL,
        source_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
    `);
    legacyDb.prepare('INSERT INTO clock_wait VALUES(?,?,?,?,?)').run(
      'LEG-5MM-0',
      'LEG-ORDER',
      1797642000000,
      JSON.stringify({ id: 'LEG-5MM-0', lineId: 'LEG-ORDER', buildWidth: 5.0, dataType: 'GAP' }),
      new Date().toISOString()
    );
    legacyDb.close();

    const upgCollector = new AutoCollector({
      ...testConfig(GAP),
      baseUrl: 'http://127.0.0.1:4196',
      platformUrl: 'http://127.0.0.1:4192',
      platformToken: 'tok',
      deviceId: 'HY-JX-01',
      queueFile: upgFile,
    });
    const migratedRow = upgCollector.db.prepare('SELECT device_id, id, source_json FROM clock_wait').get();
    upgCollector.close();
    assert.equal(migratedRow.device_id, 'HY-JX-01');
    assert.equal(migratedRow.id, 'LEG-5MM-0');
    assert.equal(JSON.parse(migratedRow.source_json).buildWidth, 5.0);
  } finally {
    db.close();
  }
});

test('SHOP01 T03+T05+T07+T08+T10+T15+T16: AutoCollector meter state, same-second tie-break, skipped conservation, clock_wait, and late image patch', async t => {
  const t0 = Date.now() - 30000;
  let vendorRows = [];
  let imgReady = false;

  let allowDefaultLine1 = false;
  let imgNetworkFail = false;

  const vendor = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/mock/image/')) {
      if (imgNetworkFail) { res.writeHead(503); res.end(); return; }
      if (!imgReady) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    let body = '';
    for await (const c of req) body += c;
    const q = JSON.parse(body || '{}');
    const sorted = [...vendorRows].sort(
      (a, b) => Number(b.dataCreateTime || 0) - Number(a.dataCreateTime || 0) || String(b.id).localeCompare(String(a.id))
    );
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      code: 200,
      success: true,
      msg: '',
      timestamp: String(Date.now()),
      count: sorted.length,
      data: sorted.slice((q.page - 1) * q.limit, q.page * q.limit),
    }));
  });
  await new Promise(r => vendor.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { vendor.close(r); vendor.closeAllConnections(); }));
  const vendorUrl = `http://127.0.0.1:${vendor.address().port}`;

  const bindOrder = [];
  const ingested = [];
  const uploaded = [];
  let rejectClockAhead = false;

  const platform = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBuf = Buffer.concat(chunks);
    if (req.url === '/api/v1/evidence') {
      uploaded.push(rawBuf.length);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 'OK', data: { evidence_id: 'ev-' + uploaded.length, upload_id: 'u', sha256: '0'.repeat(64), availability: 'AVAILABLE', duplicate: false } }));
      return;
    }
    const b = rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : null;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/ingestion/profile') {
      res.end(JSON.stringify({ code: 'OK', data: { data_environment: 'SIMULATED', devices: [{ device_id: 'HY-JX-01', raw_schema_versions: ['inspur-gap-http.v1'], image_supported: true }] } }));
      return;
    }
    if (req.url === '/api/v1/device-sessions') {
      res.end(JSON.stringify({ code: 'OK', data: { connection_id: 'conn-shop01', active: true } }));
      return;
    }
    if (req.url === '/api/v1/device-status:heartbeat') {
      res.end(JSON.stringify({ code: 'OK', data: { accepted: true } }));
      return;
    }
    if (req.url === '/api/v1/devices/HY-JX-01/odm-auto-bind') {
      if (b.line_id === '1' && !allowDefaultLine1) {
        res.statusCode = 422;
        res.end(JSON.stringify({ code: 'ODM_DEFAULT_LINE_UNASSIGNED', message: '默认固定产线号1待确认' }));
        return;
      }
      if (rejectClockAhead && b.line_id === 'FAST-CLK') {
        res.statusCode = 409;
        res.end(JSON.stringify({ code: 'ODM_TIME_CONFLICT', message: '采样时间超前，请核对设备时钟' }));
        return;
      }
      bindOrder.push(b.line_id);
      res.end(JSON.stringify({
        code: 'OK',
        data: {
          reused: false,
          device_id: 'HY-JX-01',
          line_id: b.line_id,
          data_environment: 'SIMULATED',
          metric_code: GAP,
          task_id: 'task-' + b.line_id,
          task_code: 'TC-' + b.line_id,
          binding_id: 'bind-' + b.line_id,
          binding_version: '1',
          recipe_version_id: null,
          method_id: 'device-process-width',
          rule_snapshot: {
            schema_version: 'rule-snapshot.v1',
            method_id: 'device-process-width',
            method_version: '1.0',
            approval_state: 'APPROVED',
            comparison: { operator: 'LE', lower: null, upper: '4' },
            parameters: { unit: 'mm', source: 'DEVICE_PROCESS_WIDTH' },
          },
          capture_session_id: 'sess-' + b.line_id,
          effective_at: b.first_sample_time,
          next_capture_sequence: '1',
        },
      }));
      return;
    }
    if (req.url === '/api/v1/measurements:ingest') {
      ingested.push(...b.records);
      res.end(JSON.stringify({
        code: 'OK',
        data: {
          counts: { total: b.records.length },
          items: b.records.map((r, i) => ({ input_index: i, source_id: r.record_id, receipt_status: 'STORED', initial_status: 'STORED' })),
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(r => platform.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { platform.close(r); platform.closeAllConnections(); }));

  const row = (id, lineId, ms, bw, extra = {}) => {
    const dt = dateText(ms, 480);
    return {
      id,
      dataType: 'GAP',
      workTableTeam: '甲班',
      customerNames: '测试',
      voltageLevel: null,
      processStandard: null,
      processWidth: 4.0,
      lineId,
      dataDate: dt.slice(0, 10),
      dataTime: dt.slice(11),
      seat: 10.0,
      buildWidth: bw,
      createTime: dt,
      buildPicPath: '',
      dataCreateTime: String(ms),
      coreSpeed: 10.0,
      ...extra,
    };
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hy-shop01-'));
  const c = new AutoCollector({
    ...testConfig(GAP),
    sampleTimeField: 'dataDate+dataTime',
    baseUrl: vendorUrl,
    platformUrl: `http://127.0.0.1:${platform.address().port}`,
    platformToken: 'tok',
    deviceId: 'HY-JX-01',
    queueFile: path.join(dir, 'q.sqlite'),
    allowedImageHosts: ['127.0.0.1'],
    startTime: dateText(t0 - 5000, 480),
  });
  t.after(() => c.close());

  // 1. Same-second tie-break [40001-0 (A), 40002-0 (B)] + empty lineId + default '1' + plain unconnected meter
  const secMs = Math.floor(t0 / 1000) * 1000;
  vendorRows = [
    row('90001-0', '', secMs, 2.1),
    row('90002-0', '1', secMs, 2.2),
    row('40001-0', 'SAME-A', secMs, 2.3, { seat: 0.0, coreSpeed: 0.0 }),
    row('40002-0', 'SAME-B', secMs, 2.4, { seat: 100.0, coreSpeed: 12.0 }),
    row('40003-0', 'SAME-B', secMs + 1000, 2.5, { seat: 0.0, coreSpeed: 12.0 }),
  ];
  await c.pollOnce(secMs + 4000);
  assert.deepEqual(bindOrder.slice(0, 2), ['SAME-A', 'SAME-B']);
  const recA = ingested.find(r => r.source_record_id === '40001-0');
  assert.equal(recA.position_m, null, 'unconnected meter (seat=0, coreSpeed=0) must store null position_m');
  assert.equal(recA.raw.data.meter_state, 'UNCONNECTED_ZERO');
  const recB1 = ingested.find(r => r.source_record_id === '40002-0');
  const recB2 = ingested.find(r => r.source_record_id === '40003-0');
  assert.notEqual(recB1.position_segment_id, recB2.position_segment_id, 'meter reset 100->0 must advance position_segment_id');
  assert.equal(recB2.raw.data.position_event, 'METER_RESET');

  // 2. Patching empty lineId with malformed timestamp NEVER deletes row from skipped_unlabeled;
  //    and Round-2 P0-B: overwriting held DEFAULT_FIXED_LINE_ID ('90002-0', 2.2mm) with empty lineId + 1.1mm MUST throw conflict & preserve 2.2mm!
  // TASKNO03: the conflict no longer fails the whole poll (that stopped the device). The conflicting copy is set aside
  // with its reason and the poll goes on; the held 2.2mm row is preserved exactly as before.
  vendorRows = [{ ...row('90002-0', '', secMs, 1.1) }];
  await c.pollOnce(secMs + 4500);
  assert.equal(c.db.prepare("SELECT reason FROM set_aside_rows WHERE source_id='90002-0'").get().reason, 'VENDOR_SOURCE_CONTENT_CONFLICT');
  assert.equal(JSON.parse(c.db.prepare("SELECT source_json FROM skipped_unlabeled WHERE id='90002-0'").get().source_json).buildWidth, 2.2);

  // TASKNO03: a row that is malformed on its own (here an unreadable sample date) no longer fails the whole poll.
  // It is set aside with its reason; as before, the held row is NOT deleted from skipped_unlabeled.
  vendorRows = [{ ...row('90001-0', 'PATCHED', secMs, 2.1), dataDate: 'BAD-DATE' }];
  await c.pollOnce(secMs + 5000);
  assert.equal(c.db.prepare("SELECT reason FROM set_aside_rows WHERE source_id='90001-0'").get().reason, 'VENDOR_DATE_INVALID');
  assert.ok(!ingested.some(r => r.source_record_id === '90001-0'), 'the malformed patch must not be ingested');
  assert.equal(c.db.prepare('SELECT count(*) n FROM skipped_unlabeled WHERE id=?').get('90001-0').n, 1);
  assert.equal(c.db.prepare("SELECT reason FROM skipped_unlabeled WHERE id='90002-0'").get().reason, 'DEFAULT_FIXED_LINE_ID');

  // Round-3 P0: EMPTY_LINE_ID ('90001-0', 2.1mm) cannot be silently overwritten by same ID with mutated buildWidth (whether empty lineId or '1')!
  // TASKNO03: still never overwritten; each mutated copy is set aside instead of failing the poll.
  vendorRows = [row('90001-0', '', secMs, 5.5)];
  await c.pollOnce(secMs + 5200);
  vendorRows = [row('90001-0', '1', secMs, 5.5)];
  await c.pollOnce(secMs + 5400);
  assert.equal(c.db.prepare("SELECT count(*) n FROM set_aside_rows WHERE source_id='90001-0' AND reason='VENDOR_SOURCE_CONTENT_CONFLICT'").get().n, 2);
  assert.ok(!ingested.some(r => r.source_record_id === '90001-0'), 'a mutated copy of a held row must not be ingested');
  assert.equal(JSON.parse(c.db.prepare("SELECT source_json FROM skipped_unlabeled WHERE id='90001-0'").get().source_json).buildWidth, 2.1);

  // Valid backfill of ONLY lineId ('90001-0' -> 'PATCHED-OK', keeping 2.1mm intact) succeeds and clears skipped_unlabeled!
  vendorRows = [row('90001-0', 'PATCHED-OK', secMs, 2.1)];
  await c.pollOnce(secMs + 5600);
  assert.equal(c.db.prepare("SELECT count(*) n FROM skipped_unlabeled WHERE id='90001-0'").get().n, 0);
  assert.ok(ingested.some(r => r.source_record_id === '90001-0' && r.values[0].value === '2.1'));

  // 3. P0-01: Fast clock held in clock_wait; conflicting ID reuse MUST reject without overwriting original 5.0mm record;
  //    replay still succeeds even when vendor no longer returns the row!
  rejectClockAhead = true;
  vendorRows = [
    row('15001-0', 'FAST-CLK', secMs + 6000, 5.0, { createTime: dateText(Date.now() + 300000, 480) }),
    row('16001-0', 'IMG-LATE', secMs + 6000, 4.9, { buildPicPath: `${vendorUrl}/mock/image/16001-0.png` }),
    row('16002-0', 'IMG-LATE', secMs + 7000, 4.8, { buildPicPath: '' }),
  ];
  await c.pollOnce(secMs + 8000);
  assert.ok(Number(c.getMeta('watermark_ms')) <= secMs + 8000, 'fast createTime must never push watermark into future');
  assert.equal(c.db.prepare('SELECT count(*) n FROM clock_wait WHERE device_id=? AND id=?').get('HY-JX-01', '15001-0').n, 1);
  assert.equal(c.db.prepare("SELECT state FROM evidence_sync WHERE id='16001-0'").get().state, 'RETRYABLE');

  // Device reboot reuses ID '15001-0' for a different 2.0mm row while 5.0mm is still in clock_wait -> must throw conflict & preserve 5.0mm!
  // TASKNO03: the reused ID is set aside instead of failing the poll; the held 5.0mm row is preserved and still replays below.
  vendorRows = [row('15001-0', 'OTHER-ORDER', secMs + 6000, 2.0)];
  await c.pollOnce(secMs + 8500);
  assert.equal(c.db.prepare("SELECT reason FROM set_aside_rows WHERE source_id='15001-0'").get().reason, 'VENDOR_SOURCE_CONTENT_CONFLICT');
  assert.ok(!bindOrder.includes('OTHER-ORDER'), 'the conflicting copy must not open a task');
  const preservedCw = JSON.parse(c.db.prepare("SELECT source_json FROM clock_wait WHERE device_id='HY-JX-01' AND id='15001-0'").get().source_json);
  assert.equal(preservedCw.buildWidth, 5.0);
  assert.equal(preservedCw.lineId, 'FAST-CLK');

  // P2-03: 4 transient 503 network errors do NOT consume the 5-attempt 404 budget!
  imgNetworkFail = true;
  for (let k = 0; k < 4; k++) {
    c.db.prepare("UPDATE evidence_sync SET next_retry_ms=0 WHERE id='16001-0'").run();
    await c.syncPendingImages();
  }
  imgNetworkFail = false;
  c.db.prepare("UPDATE evidence_sync SET next_retry_ms=0 WHERE id='16001-0'").run();
  await c.syncPendingImages(); // 2nd 404 overall (not 6th!) -> still RETRYABLE!
  const syncAfter503And404 = c.db.prepare("SELECT state, http_404_attempts FROM evidence_sync WHERE id='16001-0'").get();
  assert.equal(syncAfter503And404.state, 'RETRYABLE');
  assert.equal(syncAfter503And404.http_404_attempts, 2);

  // P1-05 + P0-01 replay: vendor now only returns updated 16002-0 (no longer returning 15001-0 or 90002-0);
  // clock catches up AND default '1' gets dispatched -> both replay from local durable queues!
  rejectClockAhead = false;
  allowDefaultLine1 = true;
  imgReady = true;
  vendorRows = [row('16002-0', 'IMG-LATE', secMs + 7000, 4.8, { buildPicPath: `${vendorUrl}/mock/image/16002-0.png` })];
  c.db.prepare('UPDATE evidence_sync SET next_retry_ms=0').run();
  await c.pollOnce(secMs + 10000);
  assert.equal(c.db.prepare('SELECT count(*) n FROM clock_wait').get().n, 0);
  assert.equal(c.db.prepare("SELECT count(*) n FROM skipped_unlabeled WHERE id='90002-0'").get().n, 0);
  assert.ok(ingested.some(r => r.source_record_id === '15001-0' && r.values[0].value === '5'));
  assert.ok(ingested.some(r => r.source_record_id === '90002-0'));
  assert.equal(uploaded.length, 2, 'both 404-retried and path-backfilled defect images must upload');

  // 4. P1-06 & P1-07: Out-of-order late sample does NOT trigger false rollback; cross-poll stationary frames get marked!
  vendorRows = [
    row('17001-0', 'FWD-ORDER', secMs + 11000, 2.1, { seat: 100.0, coreSpeed: 12.0 }),
    row('17003-0', 'FWD-ORDER', secMs + 13000, 2.2, { seat: 120.0, coreSpeed: 12.0 }),
  ];
  await c.pollOnce(secMs + 14000);
  // Late historical 110m arrives at secMs + 12000, followed by forward 121m at secMs + 15000
  vendorRows = [
    row('17002-0', 'FWD-ORDER', secMs + 12000, 2.1, { seat: 110.0, coreSpeed: 12.0 }),
    row('17004-0', 'FWD-ORDER', secMs + 15000, 2.2, { seat: 121.0, coreSpeed: 12.0 }),
  ];
  await c.pollOnce(secMs + 16000);
  const segsFwd = ingested.filter(r => r.source_record_id.startsWith('1700')).map(r => r.position_segment_id);
  assert.equal(new Set(segsFwd).size, 1, 'out-of-order historical sample must not create false meter rollback segment');

  // Cross-poll stationary parked frames (1 frame per poll across 4 separate polls at 121.0m, speed=0)
  for (let p = 1; p <= 4; p++) {
    vendorRows = [row(`1710${p}-0`, 'FWD-ORDER', secMs + 16000 + p * 1000, 4.5, { seat: 121.0, coreSpeed: 0.0 })];
    await c.pollOnce(secMs + 17000 + p * 1000);
  }
  const stationaryCrossPoll = ingested.filter(r => r.source_record_id.startsWith('1710') && r.raw.data.motion_state === 'STATIONARY_REPEAT');
  assert.equal(stationaryCrossPoll.length, 4, 'all 4 cross-poll stationary frames at parked 121.0m must be marked STATIONARY_REPEAT');

  // 5. Round-2 P1-06: After meter reset to 0.0m (segment 2), a late backfill from BEFORE the reset still receives segment 1!
  vendorRows = [row('17200-0', 'FWD-ORDER', secMs + 25000, 2.1, { seat: 0.0, coreSpeed: 12.0 })];
  await c.pollOnce(secMs + 26000);
  const seg2Id = ingested.find(r => r.source_record_id === '17200-0').position_segment_id;
  assert.notEqual(seg2Id, segsFwd[0]);

  vendorRows = [row('17005-0', 'FWD-ORDER', secMs + 14000, 2.1, { seat: 120.5, coreSpeed: 12.0 })];
  await c.pollOnce(secMs + 27000);
  const latePreResetSeg = ingested.find(r => r.source_record_id === '17005-0').position_segment_id;
  assert.equal(latePreResetSeg, segsFwd[0], 'late pre-reset sample must resolve to historical segment 1 rather than post-reset segment 2');
});
