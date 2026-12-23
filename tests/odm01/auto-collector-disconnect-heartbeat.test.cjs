'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { AutoCollector } = require('../../adapters/inspur/http/auto-collector.cjs');

test('AutoCollector reports DISCONNECTED once on fetch failure, skips timer heartbeats while disconnected, and reports READY immediately on recovery', async t => {
  const heartbeats = [];
  let vendorOnline = true;

  const vendor = http.createServer((req, res) => {
    if (!vendorOnline) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      code: 200,
      success: true,
      msg: '',
      timestamp: String(Date.now()),
      count: 0,
      data: [],
    }));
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
          devices: [{ device_id: 'HY-JX-REAL-01', raw_schema_versions: ['inspur-gap-http.v1'], image_supported: true }],
        });
      }
      if (req.url === '/api/v1/device-sessions') {
        return send({ connection_id: 'conn-1' });
      }
      if (req.url === '/api/v1/device-status:heartbeat') {
        heartbeats.push({ state: body.instrument_state, seq: body.heartbeat_sequence });
        const disconnected = body.instrument_state === 'DISCONNECTED';
        return send({
          accepted: true,
          reason_code: null,
          server_time: new Date().toISOString(),
          online_until: disconnected ? null : new Date(Date.now() + 30000).toISOString(),
        });
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(r => vendor.listen(0, '127.0.0.1', r));
  await new Promise(r => platform.listen(0, '127.0.0.1', r));
  process.env.TEST_HB_TOKEN = 'tok-123';
  const collector = new AutoCollector({
    metric: 'WIRE_GAP',
    environment: 'REAL',
    confirmed: true,
    confirmationReference: 'test-disconnect-heartbeat',
    baseUrl: 'http://127.0.0.1:' + vendor.address().port,
    method: 'POST',
    path: '/sys/copperStrip/getGapRealTimeData',
    percentScale: 'UNKNOWN',
    gapUnit: 'mm',
    timezoneOffsetMinutes: 480,
    sampleTimeField: 'dataCreateTime',
    headerEnv: {},
    syncImages: false,
    platformUrl: 'http://127.0.0.1:' + platform.address().port,
    platformTokenEnv: 'TEST_HB_TOKEN',
    deviceId: 'HY-JX-REAL-01',
    queueFile: ':memory:',
    limit: 50,
    timeoutMs: 1000,
    heartbeatIntervalMs: 50,
    pollIntervalMs: 60000,
  });

  t.after(async () => {
    await collector.stop();
    collector.close();
    vendor.close();
    platform.close();
    delete process.env.TEST_HB_TOKEN;
  });

  // 1. Initial poll succeeds -> reports READY
  await collector.pollOnce(Date.now());
  assert.deepEqual(heartbeats.map(h => h.state), ['READY']);

  // 2. Vendor goes down -> first failure reports DISCONNECTED once
  vendorOnline = false;
  await assert.rejects(() => collector.pollOnce(Date.now()));
  assert.deepEqual(heartbeats.map(h => h.state), ['READY', 'DISCONNECTED']);

  // 3. Repeated failures do not spam DISCONNECTED heartbeats
  await assert.rejects(() => collector.pollOnce(Date.now()));
  assert.deepEqual(heartbeats.map(h => h.state), ['READY', 'DISCONNECTED']);

  // 4. Periodic heartbeatTimer does not send heartbeats while DISCONNECTED
  collector.start({ intervalMs: 60000, heartbeatIntervalMs: 50 });
  // Wait long enough for timer to fire multiple times, skipping initial poll
  await new Promise(r => setTimeout(r, 180));
  await collector.stop();
  assert.equal(heartbeats.length, 2, 'must not emit periodic heartbeats while DISCONNECTED');

  // 5. Vendor recovers -> immediately reports READY even within 10s of last heartbeat
  vendorOnline = true;
  await collector.pollOnce(Date.now());
  assert.deepEqual(heartbeats.map(h => h.state), ['READY', 'DISCONNECTED', 'READY']);
});
