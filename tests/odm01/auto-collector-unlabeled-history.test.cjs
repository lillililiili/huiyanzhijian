'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { AutoCollector } = require('../../adapters/inspur/http/auto-collector.cjs');

test('AutoCollector ingests unlabeled history with task_id=null, deduplicates incrementally, reconciles missing history, and still binds labeled rows', async t => {
  const nowMs = Date.now();
  const makeRow = (id, lineId, sampleMs, width) => {
    const dt = new Date(sampleMs + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
    return {
      id,
      lineId,
      dataType: 'GAP',
      dataDate: dt.slice(0, 10),
      dataTime: dt.slice(11, 19),
      createTime: dt,
      dataCreateTime: String(sampleMs),
      buildWidth: width,
      processWidth: 4,
      seat: 10,
      coreSpeed: 5,
      workTableTeam: '',
      customerNames: '',
      buildPicPath: '',
    };
  };

  const old1Ms = nowMs - 4 * 3600000;
  const old2Ms = nowMs - 3 * 3600000;
  const backfilledMs = nowMs - 3.5 * 3600000;
  const labeledMs = nowMs - 30000;

  let vendorRows = [
    makeRow('old-1', '', old1Ms, 0.25),
    makeRow('old-2', '', old2Ms, 4.5),
  ];

  const ingested = [];
  const bindCalls = [];
  const receiptQueries = [];

  const vendor = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const q = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const toMs = s => Date.parse(s.replace(' ', 'T') + 'Z') - 8 * 3600000;
      const startMs = toMs(q.startTime);
      const endMs = toMs(q.endTime);
      const matched = vendorRows.filter(r => {
        const ms = Number(r.dataCreateTime);
        return ms >= startMs && ms <= endMs;
      }).sort((a, b) => Number(b.dataCreateTime) - Number(a.dataCreateTime));
      const offset = (q.page - 1) * q.limit;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 200,
        success: true,
        msg: '',
        timestamp: String(Date.now()),
        count: matched.length,
        data: matched.slice(offset, offset + q.limit),
      }));
    });
  });

  const platform = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      const send = data => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'OK', data }));
      };
      if (req.url === '/api/v1/ingestion/profile') {
        return send({
          data_environment: 'REAL',
          devices: [{ device_id: 'HY-JX-REAL-01', raw_schema_versions: ['inspur-gap-http.v1'], image_supported: false }],
        });
      }
      if (req.url === '/api/v1/device-sessions') return send({ connection_id: 'conn-u1' });
      if (req.url === '/api/v1/device-status:heartbeat') {
        return send({ accepted: true, reason_code: null, server_time: new Date().toISOString(), online_until: new Date(Date.now() + 30000).toISOString() });
      }
      if (req.url === '/api/v1/receipts:query') {
        receiptQueries.push(body);
        return send({ items: body.source_ids.map(source_id => ({ source_id, lookup_status: 'NOT_FOUND' })) });
      }
      if (req.url === '/api/v1/devices/HY-JX-REAL-01/odm-auto-bind') {
        bindCalls.push(body);
        return send({
          device_id: 'HY-JX-REAL-01',
          line_id: body.line_id,
          task_id: 'task-1',
          task_code: 'T-001',
          spool_code: body.line_id,
          binding_id: 'bind-1',
          binding_version: '1',
          capture_session_id: 'sess-labeled-1',
          next_capture_sequence: '1',
          recipe_version_id: null,
          data_environment: 'REAL',
          reused: false,
          auto_created: true,
        });
      }
      if (req.url === '/api/v1/measurements:ingest') {
        const items = body.records.map((rec, i) => {
          ingested.push(rec);
          const status = rec.task_id ? 'STORED' : 'QUARANTINED';
          return {
            input_index: i,
            source_id: rec.record_id,
            receipt_status: status,
            initial_status: status,
            stored_id: 'stored-' + rec.source_record_id,
            error_code: rec.task_id ? null : 'TASK_BINDING_UNVERIFIED',
            retryable: false,
          };
        });
        return send({
          schema_version: '1.0',
          batch_id: body.batch_id,
          counts: { total: items.length, stored: items.filter(x => x.receipt_status === 'STORED').length, duplicate: 0, quarantined: items.filter(x => x.receipt_status === 'QUARANTINED').length, rejected: 0 },
          items,
        });
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(r => vendor.listen(0, '127.0.0.1', r));
  await new Promise(r => platform.listen(0, '127.0.0.1', r));
  process.env.TEST_UNLABELED_TOKEN = 'tok-u1';

  const collector = new AutoCollector({
    metric: 'WIRE_GAP',
    environment: 'REAL',
    confirmed: true,
    confirmationReference: 'test-unlabeled-history',
    baseUrl: 'http://127.0.0.1:' + vendor.address().port,
    method: 'POST',
    path: '/sys/copperStrip/getGapRealTimeData',
    percentScale: 'UNKNOWN',
    gapUnit: 'mm',
    timezoneOffsetMinutes: 480,
    sampleTimeField: 'dataCreateTime',
    startTime: '2020-01-01 00:00:00',
    ingestUnlabeled: true,
    reconcileIntervalMs: 1000,
    headerEnv: {},
    syncImages: false,
    platformUrl: 'http://127.0.0.1:' + platform.address().port,
    platformTokenEnv: 'TEST_UNLABELED_TOKEN',
    deviceId: 'HY-JX-REAL-01',
    queueFile: ':memory:',
    limit: 50,
    overlapMs: 120000,
  });

  t.after(() => {
    collector.close();
    vendor.close();
    platform.close();
    delete process.env.TEST_UNLABELED_TOKEN;
  });

  // 1. Initial full-history pull ingests unlabeled old rows with task_id=null and zero auto-bind calls.
  const r1 = await collector.pollOnce(nowMs);
  assert.equal(r1.fetched, 2);
  assert.equal(r1.enqueued, 2);
  assert.equal(bindCalls.length, 0);
  assert.equal(receiptQueries.length, 1);
  assert.equal(ingested.length, 2);
  assert.ok(ingested.every(r => r.task_id === null && r.binding_id === null && r.binding_version === null));
  assert.deepEqual(ingested.map(r => r.source_record_id), ['old-1', 'old-2']);
  assert.deepEqual(ingested.map(r => r.capture_sequence), ['1', '2']);

  // 2. Subsequent poll within reconcileIntervalMs does not re-fetch or re-upload old records.
  const r2 = await collector.pollOnce(nowMs + 500);
  assert.equal(r2.fetched, 0);
  assert.equal(r2.enqueued, 0);
  assert.equal(ingested.length, 2);

  // 3. A historical row appears on the vendor older than watermark; reconcile probe widens window and backfills ONLY the diff.
  vendorRows.push(makeRow('old-backfill', '', backfilledMs, 1.2));
  const r3 = await collector.pollOnce(nowMs + 2000);
  assert.equal(r3.window.startTime, '2020-01-01 00:00:00');
  assert.equal(r3.fetched, 3);
  assert.equal(r3.duplicateWindowRows, 2);
  assert.equal(r3.enqueued, 1);
  assert.equal(ingested.length, 3);
  assert.equal(ingested[2].source_record_id, 'old-backfill');
  assert.equal(ingested[2].task_id, null);
  assert.equal(ingested[2].capture_sequence, '3');
  assert.equal(bindCalls.length, 0);

  // 4. Labeled new row still flows through odm-auto-bind normally.
  vendorRows.push(makeRow('labeled-1', 'REEL-001', labeledMs, 0.8));
  const r4 = await collector.pollOnce(nowMs + 2500);
  assert.equal(r4.enqueued, 1);
  assert.equal(bindCalls.length, 1);
  assert.equal(bindCalls[0].line_id, 'REEL-001');
  assert.equal(ingested[3].source_record_id, 'labeled-1');
  assert.equal(ingested[3].task_id, 'task-1');
});
