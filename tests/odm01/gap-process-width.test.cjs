'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GAP, mapRecord, testConfig } = require('../../adapters/inspur/http/contract.cjs');
const { isRecordRuleFailure } = require('../../adapters/inspur/http/image-sync.cjs');

function makeGapContext(seq = 1) {
  return {
    lineId: 'RW-20261218-01',
    metric: GAP,
    device_id: 'HY-JX-01',
    capture_session_id: '33333333-3333-4333-8333-333333333333',
    capture_sequence: String(seq),
    task_id: '11111111-1111-4111-8111-111111111111',
    binding_id: '22222222-2222-4222-8222-222222222222',
    binding_version: '1',
    recipe_version_id: null,
    method_id: 'device-process-width',
  };
}

function makeVendorGapRow(id, buildWidth, processWidth, extra = {}) {
  return {
    id,
    workTableTeam: '甲班',
    customerNames: '车间',
    lineId: 'RW-20261218-01',
    voltageLevel: null,
    processStandard: null,
    dataDate: '2026-12-18',
    dataTime: '09:00:00',
    dataType: 'GAP',
    buildWidth,
    processWidth,
    seat: 128.5,
    coreSpeed: 18.5,
    createTime: '2026-12-18 09:00:00',
    dataCreateTime: '1797642000000',
    buildPicPath: `/sys/copperStrip/pic/${id}.png`,
    x1: null,
    y1: null,
    x2: null,
    y2: null,
    x0: null,
    y0: null,
    horspace: null,
    toleranceTop: null,
    toleranceBottom: null,
    ...extra,
  };
}

test('GAPSPEC01: exact decimal boundary buildWidth <= processWidth (below, equal, above, missing, and um unit scaling)', () => {
  const cfgMm = { ...testConfig(GAP), gapUnit: 'mm' };

  // 1. Below standard (2.9999 <= 3.0) -> PASS, skip image
  const below = mapRecord(makeVendorGapRow('gap-below', 2.9999, 3.0), makeGapContext(1), cfgMm);
  assert.equal(below.raw.data.process_width, '3');
  assert.equal(below.values[0].value, '2.9999');
  assert.equal(below.values[0].source_quality_result, 'PASS');
  assert.deepEqual(isRecordRuleFailure(below, null), { isFail: false, reason: 'PASS_RECORD_SKIPPED' });

  // 2. Inclusive boundary (3.0000 <= 3.0) -> PASS, skip image
  const equal = mapRecord(makeVendorGapRow('gap-equal', 3.0, 3), makeGapContext(2), cfgMm);
  assert.equal(equal.raw.data.process_width, '3');
  assert.equal(equal.values[0].value, '3');
  assert.equal(equal.values[0].source_quality_result, 'PASS');
  assert.deepEqual(isRecordRuleFailure(equal, null), { isFail: false, reason: 'PASS_RECORD_SKIPPED' });

  // 3. Above standard (3.0001 > 3.0) -> FAIL, upload image without needing platform rule_snapshot
  const above = mapRecord(makeVendorGapRow('gap-above', 3.0001, 3.0), makeGapContext(3), cfgMm);
  assert.equal(above.raw.data.process_width, '3');
  assert.equal(above.values[0].value, '3.0001');
  assert.equal(above.values[0].source_quality_result, 'FAIL');
  assert.equal(isRecordRuleFailure(above, null).isFail, true);

  // 4. Missing processWidth (null) -> NOT_EVALUATED, skip image when no fallback rule_snapshot
  const noPw = mapRecord(makeVendorGapRow('gap-nopw', 3.5, null), makeGapContext(4), cfgMm);
  assert.equal(noPw.raw.data.process_width, null);
  assert.equal(noPw.values[0].source_quality_result, 'NOT_EVALUATED');
  assert.deepEqual(isRecordRuleFailure(noPw, null), { isFail: false, reason: 'UNAPPROVED_RULE_SKIPPED' });

  // 5. Missing buildWidth (null) -> INVALID / NOT_EVALUATED, never coerced to 0 or PASS
  const noVal = mapRecord(makeVendorGapRow('gap-noval', null, 3.0), makeGapContext(5), cfgMm);
  assert.equal(noVal.values[0].value, null);
  assert.equal(noVal.values[0].data_status, 'INVALID');
  assert.equal(noVal.values[0].source_quality_result, 'NOT_EVALUATED');
  assert.deepEqual(isRecordRuleFailure(noVal, null), { isFail: false, reason: 'NON_VALID_RECORD_SKIPPED' });

  // 6. gapUnit = 'cm' scales both buildWidth and processWidth consistently to mm (0.32 cm <= 0.4 cm => 3.2 mm <= 4 mm PASS)
  const cfgCm = { ...testConfig(GAP), gapUnit: 'cm' };
  const cmPass = mapRecord(makeVendorGapRow('gap-cm', 0.32, 0.4), makeGapContext(6), cfgCm);
  assert.equal(cmPass.values[0].value, '3.2');
  assert.equal(cmPass.raw.data.process_width, '4');
  assert.equal(cmPass.values[0].source_quality_result, 'PASS');

  // 7. Explicit non-device M03 frozen recipe (e.g. <= 2 mm in multi-metric ALL mode) overrides vendor processWidth=3.0
  const m03PassUnderDevice = mapRecord(makeVendorGapRow('gap-m03', 2.5, 3.0), makeGapContext(7), cfgMm);
  assert.equal(m03PassUnderDevice.values[0].source_quality_result, 'PASS');
  const explicitRecipeSnap = {
    schema_version: 'rule-snapshot.v1',
    method_id: 'test-jx',
    method_version: '1',
    approval_state: 'APPROVED',
    comparison: { operator: 'LE', lower: null, upper: '2' },
    parameters: { unit: 'mm' },
  };
  assert.equal(isRecordRuleFailure(m03PassUnderDevice, explicitRecipeSnap).isFail, true);
});
