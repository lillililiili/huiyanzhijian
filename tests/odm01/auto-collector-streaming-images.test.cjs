'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { AutoCollector } = require('../../adapters/inspur/http/auto-collector.cjs');

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeOutboxRow({ id, lineId, seq, value, processWidth = '7', picUrl, deviceId = 'HY-JX-REAL-01', taskId = null }) {
  const numVal = Number(value);
  const numLimit = Number(processWidth);
  const quality = numVal > numLimit ? 'FAIL' : 'PASS';
  const sampleTime = new Date(Date.parse('2026-12-23T03:00:00.000Z') + seq * 1000).toISOString();
  const vendorRow = {
    id,
    dataType: 'GAP',
    lineId,
    buildWidth: numVal,
    processWidth: numLimit,
    buildPicPath: picUrl,
    createTime: sampleTime.replace('T', ' ').slice(0, 19),
    dataCreateTime: String(Date.parse(sampleTime)),
  };
  const payload = {
    record_id: `rec-${id}`,
    device_id: deviceId,
    task_id: taskId,
    source_record_id: id,
    sample_time: sampleTime,
    data_environment: 'REAL',
    data_status: 'VALID',
    values: [
      {
        metric_code: 'WIRE_GAP',
        value: String(value),
        unit: 'mm',
        data_status: 'VALID',
        source_quality_result: quality,
      },
    ],
    raw: {
      schema_version: 'inspur-gap-http.v1',
      data: {
        process_width: String(processWidth),
        vendor_record_json: JSON.stringify(vendorRow),
      },
    },
  };
  return {
    id,
    line_id: lineId,
    sample_ms: Date.parse(sampleTime),
    source_json: JSON.stringify(vendorRow),
    payload: JSON.stringify(payload),
    state: 'STORED',
    receipt: JSON.stringify({ receipt_status: 'STORED', source_id: `rec-${id}` }),
  };
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huiyan-stream-img-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function listen(server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test('streaming image sync drains 1200 rows in one pass, skips PASS in bulk, reuses same-frame images, and uploads newest FAIL first', async t => {
  const dir = makeTempDir(t);
  const fetchedImageCounts = new Map();
  const uploadedKeys = [];

  const vendorServer = createServer((req, res) => {
    if (req.url && req.url.startsWith('/api/pic/')) {
      const count = (fetchedImageCounts.get(req.url) || 0) + 1;
      fetchedImageCounts.set(req.url, count);
      // Small delay so concurrent workers overlap on shared frame URLs
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': TINY_PNG.length });
        res.end(TINY_PNG);
      }, 15);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const vendorUrl = await listen(vendorServer);
  t.after(() => new Promise(r => { vendorServer.close(r); vendorServer.closeAllConnections(); }));

  const platformServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/v1/evidence' && req.method === 'POST') {
      const m = raw.match(/name="metadata"\r\nContent-Type: application\/json\r\n\r\n(\{[^\r\n]+\})\r\n/);
      assert.ok(m, 'multipart metadata must exist');
      const meta = JSON.parse(m[1]);
      uploadedKeys.push(meta.source_record_key);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 'OK',
        data: {
          evidence_id: `ev-${uploadedKeys.length}`,
          upload_id: meta.upload_id,
          sha256: meta.sha256,
          availability: 'AVAILABLE',
          duplicate: false,
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const platformUrl = await listen(platformServer);
  t.after(() => new Promise(r => { platformServer.close(r); platformServer.closeAllConnections(); }));

  const collector = new AutoCollector({
    metric: 'WIRE_GAP',
    environment: 'REAL',
    confirmed: true,
    confirmationReference: 'streaming-test',
    baseUrl: vendorUrl,
    method: 'POST',
    path: '/sys/copperStrip/getGapRealTimeData',
    percentScale: 'UNKNOWN',
    gapUnit: 'mm',
    timezoneOffsetMinutes: 480,
    sampleTimeField: 'dataCreateTime',
    headerEnv: {},
    syncImages: true,
    imageSyncConcurrency: 4,
    platformUrl,
    platformToken: 'test-token',
    deviceId: 'HY-JX-REAL-01',
    queueFile: path.join(dir, 'queue.sqlite'),
  });
  t.after(() => collector.close());
  collector.imageSupported = true;

  collector.db.prepare(
    'INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,1,0,?)'
  ).run(
    'WO-STREAM-1',
    JSON.stringify({
      device_id: 'HY-JX-REAL-01',
      task_id: 'task-stream-1',
      data_environment: 'REAL',
      rule_snapshot: { parameters: { source: 'DEVICE_PROCESS_WIDTH' } },
    }),
    new Date().toISOString()
  );

  // Insert 1,200 STORED rows: 30 FAIL rows spread across 10 frame URLs (3 per frame), 1,170 PASS rows.
  const insert = collector.db.prepare(
    'INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)'
  );
  const failIds = new Set();
  let failIdx = 0;
  collector.db.exec('BEGIN IMMEDIATE');
  for (let i = 1; i <= 1200; i++) {
    const isFail = i % 40 === 0; // 30 FAILs: 40, 80, ..., 1200
    let frameId;
    let val;
    if (isFail) {
      frameId = Math.floor(failIdx / 3) + 1; // 1..10, 3 FAIL rows per frame
      failIdx++;
      val = '8.5';
      failIds.add(`row-${i}`);
    } else {
      frameId = 1000 + i;
      val = '2.1';
    }
    const row = makeOutboxRow({
      id: `row-${i}`,
      lineId: 'WO-STREAM-1',
      taskId: 'task-stream-1',
      seq: i,
      value: val,
      processWidth: '7',
      picUrl: `${vendorUrl}/api/pic/${frameId}/image?image=annot`,
    });
    insert.run(row.id, row.line_id, row.sample_ms, row.source_json, row.payload, row.state, row.receipt);
  }
  collector.db.exec('COMMIT');

  // Single schedule call must drain ALL 1,200 rows continuously in descending rowid order.
  collector.scheduleBackgroundImageSync();
  assert.ok(collector.runningImageSync, 'background streaming loop must start immediately');
  await collector.runningImageSync;

  const counts = collector.db.prepare('SELECT state, COUNT(*) AS cnt FROM evidence_sync GROUP BY state ORDER BY state').all();
  assert.deepEqual(
    counts.map(r => [r.state, Number(r.cnt)]),
    [
      ['SKIPPED', 1170],
      ['UPLOADED', 30],
    ]
  );
  assert.equal(uploadedKeys.length, 30);
  // Every distinct frame URL (10 frames) should be fetched only once thanks to imageCache reuse!
  assert.equal(fetchedImageCounts.size, 10);
  for (const [url, cnt] of fetchedImageCounts.entries()) {
    assert.equal(cnt, 1, `expected frame ${url} fetched once, got ${cnt}`);
  }
  // Newest FAIL (row-1200) must be processed in the first batch ahead of oldest FAIL (row-40).
  const firstIdx = uploadedKeys.indexOf('rec-row-1200');
  const lastIdx = uploadedKeys.indexOf('rec-row-40');
  assert.ok(firstIdx !== -1 && lastIdx !== -1 && firstIdx < lastIdx, `expected newest FAIL before oldest, got ${firstIdx} vs ${lastIdx}`);
});

test('streaming image sync automatically rescans when new FAIL row arrives during active upload', async t => {
  const dir = makeTempDir(t);
  let releaseFirstImage;
  let firstImageStarted;
  const firstImageGate = new Promise(r => { releaseFirstImage = r; });
  const firstStartedPromise = new Promise(r => { firstImageStarted = r; });
  let firstBlocked = false;
  const uploadedKeys = [];

  const vendorServer = createServer(async (req, res) => {
    if (req.url === '/api/pic/1/image?image=annot' && !firstBlocked) {
      firstBlocked = true;
      firstImageStarted();
      await firstImageGate;
    }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': TINY_PNG.length });
    res.end(TINY_PNG);
  });
  const vendorUrl = await listen(vendorServer);
  t.after(() => new Promise(r => { vendorServer.close(r); vendorServer.closeAllConnections(); }));

  const platformServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/api/v1/evidence' && req.method === 'POST') {
      const m = raw.match(/name="metadata"\r\nContent-Type: application\/json\r\n\r\n(\{[^\r\n]+\})\r\n/);
      const meta = JSON.parse(m[1]);
      uploadedKeys.push(meta.source_record_key);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        code: 'OK',
        data: {
          evidence_id: `ev-${uploadedKeys.length}`,
          upload_id: meta.upload_id,
          sha256: meta.sha256,
          availability: 'AVAILABLE',
          duplicate: false,
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const platformUrl = await listen(platformServer);
  t.after(() => new Promise(r => { platformServer.close(r); platformServer.closeAllConnections(); }));

  const collector = new AutoCollector({
    metric: 'WIRE_GAP',
    environment: 'REAL',
    confirmed: true,
    confirmationReference: 'rescan-test',
    baseUrl: vendorUrl,
    method: 'POST',
    path: '/sys/copperStrip/getGapRealTimeData',
    percentScale: 'UNKNOWN',
    gapUnit: 'mm',
    timezoneOffsetMinutes: 480,
    sampleTimeField: 'dataCreateTime',
    headerEnv: {},
    syncImages: true,
    imageSyncConcurrency: 2,
    platformUrl,
    platformToken: 'test-token',
    deviceId: 'HY-JX-REAL-01',
    queueFile: path.join(dir, 'queue.sqlite'),
  });
  t.after(() => collector.close());
  collector.imageSupported = true;

  collector.db.prepare(
    'INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,1,0,?)'
  ).run(
    'WO-RESCAN-1',
    JSON.stringify({
      device_id: 'HY-JX-REAL-01',
      task_id: 'task-rescan-1',
      data_environment: 'REAL',
      rule_snapshot: { parameters: { source: 'DEVICE_PROCESS_WIDTH' } },
    }),
    new Date().toISOString()
  );

  const insert = collector.db.prepare(
    'INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)'
  );
  const firstRow = makeOutboxRow({
    id: 'row-first',
    lineId: 'WO-RESCAN-1',
    taskId: 'task-rescan-1',
    seq: 1,
    value: '9.1',
    picUrl: `${vendorUrl}/api/pic/1/image?image=annot`,
  });
  insert.run(firstRow.id, firstRow.line_id, firstRow.sample_ms, firstRow.source_json, firstRow.payload, firstRow.state, firstRow.receipt);

  collector.scheduleBackgroundImageSync();
  await firstStartedPromise;

  // Insert a new FAIL row while the first image is actively uploading, and trigger schedule again.
  const secondRow = makeOutboxRow({
    id: 'row-second',
    lineId: 'WO-RESCAN-1',
    taskId: 'task-rescan-1',
    seq: 2,
    value: '9.5',
    picUrl: `${vendorUrl}/api/pic/2/image?image=annot`,
  });
  insert.run(secondRow.id, secondRow.line_id, secondRow.sample_ms, secondRow.source_json, secondRow.payload, secondRow.state, secondRow.receipt);
  collector.scheduleBackgroundImageSync();
  assert.equal(collector.imageSyncRescan, true);

  releaseFirstImage();
  await collector.runningImageSync;

  uploadedKeys.sort();
  assert.deepEqual(uploadedKeys, ['rec-row-first', 'rec-row-second']);
  const syncStates = collector.db.prepare('SELECT id, state FROM evidence_sync ORDER BY id').all();
  assert.deepEqual(
    syncStates.map(r => [r.id, r.state]),
    [
      ['row-first', 'UPLOADED'],
      ['row-second', 'UPLOADED'],
    ]
  );
});
