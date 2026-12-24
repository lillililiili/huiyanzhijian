const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AutoCollector, createCollectorLogger } = require('../../adapters/inspur/http/auto-collector.cjs');

test('createCollectorLogger suppresses duplicate offline errors, summarizes after interval, logs recovery, and throttles idle ticks', () => {
  let clock = 1_700_000_000_000;
  const logs = [];
  const errs = [];
  const logger = createCollectorLogger({
    offlineLogIntervalMs: 600_000,
    idleLogIntervalMs: 300_000,
    now: () => clock,
    log: line => logs.push(JSON.parse(line)),
    error: line => errs.push(JSON.parse(line)),
  });

  // First offline error logs immediately
  logger.onError({ code: 23, message: 'timeout' });
  assert.equal(errs.length, 1);
  assert.equal(errs[0].event, 'ODM04_AUTO_RETRYABLE_ERROR');
  assert.equal(errs[0].offline, true);
  assert.equal(errs[0].code, '23');

  // Repeated identical errors within 10 min are suppressed
  for (let i = 0; i < 10; i++) {
    clock += 30_000;
    logger.onError({ code: 23, message: 'timeout' });
  }
  assert.equal(errs.length, 1);

  // After 10 min, emits summary with suppressed_count
  clock += 300_000;
  logger.onError({ code: 23, message: 'timeout' });
  assert.equal(errs.length, 2);
  assert.equal(errs[1].suppressed_count, 11);
  assert.equal(errs[1].code, '23');

  // Different error code logs immediately
  clock += 5_000;
  logger.onError({ code: 'ECONNREFUSED' });
  assert.equal(errs.length, 3);
  assert.equal(errs[2].code, 'ECONNREFUSED');

  // One more suppressed repeat before recovery
  clock += 10_000;
  logger.onError({ code: 'ECONNREFUSED' });
  assert.equal(errs.length, 3);

  // Recovery emits ODM04_AUTO_RECOVERED + ODM04_AUTO_POLLED
  clock += 10_000;
  logger.onTick({ fetched: 0, enqueued: 0, drain: { sent: 0 } });
  assert.equal(logs.length, 2);
  assert.equal(logs[0].event, 'ODM04_AUTO_RECOVERED');
  assert.equal(logs[0].previous_error, 'ECONNREFUSED');
  assert.equal(logs[0].suppressed_errors, 1);
  assert.equal(logs[1].event, 'ODM04_AUTO_POLLED');

  // Idle ticks within 5 min are throttled
  clock += 30_000;
  logger.onTick({ fetched: 0, enqueued: 0, drain: { sent: 0 } });
  assert.equal(logs.length, 2);

  // Active tick logs immediately even inside idle throttle window
  clock += 10_000;
  logger.onTick({ fetched: 5, enqueued: 5, drain: { sent: 5 } });
  assert.equal(logs.length, 3);
  assert.equal(logs[2].fetched, 5);

  // After 5 min idle, emits one heartbeat poll log
  clock += 300_000;
  logger.onTick({ fetched: 0, enqueued: 0, drain: { sent: 0 } });
  assert.equal(logs.length, 4);
});

test('AutoCollector.start backs off polling delay when DISCONNECTED and resets after recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odm-backoff-'));
  const queueFile = path.join(dir, 'queue.sqlite');
  const collector = new AutoCollector({
    metric: 'WIRE_GAP',
    environment: 'REAL',
    confirmed: true,
    confirmationReference: 'test-offline-backoff',
    baseUrl: 'http://127.0.0.1:1',
    method: 'POST',
    path: '/sys/copperStrip/getGapRealTimeData',
    percentScale: 'UNKNOWN',
    gapUnit: 'mm',
    timezoneOffsetMinutes: 480,
    sampleTimeField: 'dataCreateTime',
    headerEnv: {},
    syncImages: false,
    platformUrl: 'http://127.0.0.1:2',
    platformTokenEnv: 'TEST_OFFLINE_BACKOFF_TOKEN',
    deviceId: 'HY-JX-REAL-01',
    queueFile,
    limit: 50,
    timeoutMs: 1000,
    pollIntervalMs: 1000,
    offlineMaxPollIntervalMs: 5000,
  });

  const delays = [];
  const origSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return origSetTimeout(fn, 1, ...rest);
  };

  let attempt = 0;
  collector.pollOnce = async () => {
    attempt++;
    if (attempt <= 4) {
      collector.instrumentState = 'DISCONNECTED';
      throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
    }
    collector.instrumentState = 'READY';
    return { fetched: 0, enqueued: 0, drain: { sent: 0 } };
  };

  try {
    let ticks = 0;
    await new Promise(resolve => {
      collector.start({
        intervalMs: 1000,
        heartbeatIntervalMs: 60000,
        onError: () => {},
        onTick: () => {
          ticks++;
          if (ticks >= 2) resolve();
        },
      });
    });
    await collector.stop();
    assert.deepEqual(delays.slice(0, 5), [1000, 2000, 4000, 5000, 1000]);
  } finally {
    global.setTimeout = origSetTimeout;
    await collector.stop();
    collector.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
