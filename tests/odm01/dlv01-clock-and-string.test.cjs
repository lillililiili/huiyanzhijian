'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { AutoCollector } = require('../../adapters/inspur/http/auto-collector.cjs');
const { isRecordRuleFailure } = require('../../adapters/inspur/http/image-sync.cjs');
const {
  GAP,
  dateText,
  dateMillis,
  mapRecord,
  testConfig,
} = require('../../adapters/inspur/http/contract.cjs');

test('DLV01 mapRecord and isRecordRuleFailure accept string-typed decimals without losing precision or skipping fail photos', () => {
  const cfg = testConfig(GAP);
  const raw = {
    id: 'str-dec-1',
    lineId: 'P-20261220-01',
    dataType: 'GAP',
    dataCreateTime: String(Date.parse('2026-12-20T01:00:00.000Z')),
    createTime: '2026-12-20 09:00:00',
    buildWidth: '3.0500',
    processWidth: '3.0000',
    seat: '125.45',
    coreSpeed: '18.5',
    buildPicPath: 'E:\\pic\\fail-01.jpg',
  };

  const normalized = mapRecord(
    raw,
    {
      lineId: 'P-20261220-01',
      metric: GAP,
      device_id: 'HY-JX-01',
      capture_session_id: 'cs-1',
      capture_sequence: '1',
      data_environment: 'REAL',
    },
    cfg
  );
  assert.equal(normalized.data_status, 'VALID');
  assert.equal(normalized.position_m, '125.45');
  assert.equal(normalized.values[0].value, '3.05');
  assert.equal(normalized.values[0].source_quality_result, 'FAIL');
  assert.equal(normalized.raw.data.process_width, '3');

  const verdict = isRecordRuleFailure(normalized, { parameters: { source: 'DEVICE_PROCESS_WIDTH' }, comparison: null });
  assert.equal(verdict.isFail, true);
});

test('DLV01 AutoCollector compensates 15-second slow vendor clock in REAL mode with zero dropped samples across continuous 2s polls', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'odm-dlv01-skew-'));
  const queueFile = join(directory, 'queue.sqlite');
  const device = 'HY-JX-01';
  const baseEpoch = Date.parse('2026-12-20T01:00:00.000Z');
  const vendorSlowSkewMs = 15_000; // Vendor IPC clock lags central platform by 15s

  // Vendor produces samples stamped with its own (15s slow) local clock
  const generatedSamples = [];
  let currentCollectorNow = baseEpoch;

  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const q = JSON.parse(opts.body);
    const vendorNow = currentCollectorNow - vendorSlowSkewMs;
    const startMs = dateMillis(q.startTime, 480);
    const endMs = dateMillis(q.endTime, 480);
    const visibleRows = generatedSamples
      .filter(s => s.appearedAtCollectorMs <= currentCollectorNow)
      .map(s => s.row)
      .filter(r => +r.dataCreateTime >= startMs && +r.dataCreateTime <= endMs);
    const slice = visibleRows.slice((q.page - 1) * q.limit, q.page * q.limit);
    return Response.json({
      code: 200,
      success: true,
      msg: '',
      timestamp: String(vendorNow),
      count: visibleRows.length,
      data: slice,
    });
  });

  const ingestedIds = new Set();
  const collector = new AutoCollector({
    ...testConfig(GAP),
    environment: 'REAL',
    confirmed: true,
    confirmationReference: 'REF01-WIE-TS-3220',
    deviceId: device,
    queueFile,
    syncImages: false,
    initialLookbackMs: 25_000,
    overlapMs: 4_000, // Deliberately smaller than 15s clock skew to prove dynamic skew compensation works
    limit: 50,
    baseUrl: 'http://127.0.0.1',
    platformUrl: 'http://127.0.0.1',
  });

  collector.platform = async (route, body) => {
    if (route === '/ingestion/profile') {
      return {
        data_environment: 'REAL',
        devices: [{ device_id: device, raw_schema_versions: ['inspur-gap-http.v1'] }],
      };
    }
    if (route === '/device-sessions') return { connection_id: 'conn-1' };
    if (route === '/device-status:heartbeat') return { accepted: true };
    if (route.endsWith('/odm-auto-bind')) {
      return {
        device_id: device,
        line_id: 'P-SKEW-01',
        capture_session_id: 'sess-1',
        task_id: 'task-skew-1',
        binding_id: 'bind-1',
        binding_version: '1',
      };
    }
    if (route === '/measurements:ingest') {
      for (const rec of body.records) ingestedIds.add(rec.source_record_id);
      return {
        counts: { total: body.records.length },
        items: body.records.map((r, input_index) => ({
          input_index,
          source_id: r.record_id,
          receipt_status: 'STORED',
        })),
      };
    }
    throw new Error('Unexpected route: ' + route);
  };

  t.after(() => {
    collector.close();
    rmSync(directory, { recursive: true, force: true });
  });

  // Simulate 12 rounds of 2-second polling (24 seconds total), generating 2 samples per round stamped at vendor's slow clock
  let expectedCount = 0;
  for (let round = 1; round <= 12; round++) {
    for (const offsetMs of [500, 1500]) {
      const appearedAt = baseEpoch + (round - 1) * 2000 + offsetMs;
      const vendorSampleTime = appearedAt - vendorSlowSkewMs;
      expectedCount++;
      generatedSamples.push({
        appearedAtCollectorMs: appearedAt,
        row: {
          id: `skew-row-${expectedCount}`,
          lineId: 'P-SKEW-01',
          dataType: 'GAP',
          dataCreateTime: String(vendorSampleTime),
          createTime: dateText(vendorSampleTime, 480),
          buildWidth: '2.15',
          processWidth: '3.00',
          seat: String(expectedCount),
        },
      });
    }
    currentCollectorNow = baseEpoch + round * 2000;
    await collector.pollOnce(currentCollectorNow);
  }

  assert.equal(Number(collector.getMeta('vendor_slow_skew_ms')) >= 15_000, true);
  assert.equal(ingestedIds.size, expectedCount, 'Every sample generated under 15s slow vendor clock must be ingested without drop');
});
