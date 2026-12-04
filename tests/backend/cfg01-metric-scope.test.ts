import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMetricScope,
  withMetricScope,
  currentMetricScope,
  currentDeviceMetricScope,
  filterCatalogPayload,
} from '../../apps/platform/infrastructure/metric-scope';

test('parseMetricScope parses WIRE_GAP, short codes, ALL, and rejects unknown tokens', () => {
  assert.equal(parseMetricScope(undefined, ''), null);
  assert.equal(parseMetricScope('ALL', 'WIRE_GAP'), null);
  assert.deepEqual(parseMetricScope('WIRE_GAP', ''), ['WIRE_GAP']);
  assert.deepEqual(parseMetricScope('jx', ''), ['WIRE_GAP']);
  assert.deepEqual(parseMetricScope('ht,jx', ''), ['WIRE_GAP', 'SHEATH_THICKNESS']);
  assert.equal(parseMetricScope('dg,jx,by,ht', ''), null);
  assert.throws(() => parseMetricScope('UNKNOWN_METRIC', ''), /不支持的检测项范围/);
});

test('withMetricScope isolates request context and filters catalog payload without mutating source', async () => {
  const sourceCatalog = {
    device: [
      { id: 'HY-BY-01', metric_code: 'OVALITY', process_id: 'process-by', line_id: 'line-2' },
      { id: 'HY-DG-01', metric_code: 'SHIELD_OVERLAP_RATE', process_id: 'process-dg', line_id: 'line-1' },
      { id: 'HY-JX-01', metric_code: 'WIRE_GAP', process_id: 'process-jx', line_id: 'line-1' },
    ],
    recipes: [
      { id: 'r-jx', metric_code: 'WIRE_GAP' },
      { id: 'r-by', metric_code: 'OVALITY' },
    ],
    specification_applicability: [
      { specification_id: 'sp1', process_id: 'process-jx', metric_code: 'WIRE_GAP' },
      { specification_id: 'sp1', process_id: 'process-by', metric_code: 'OVALITY' },
    ],
    inspection_process: [{ id: 'process-jx' }, { id: 'process-by' }],
    production_line: [{ id: 'line-1' }, { id: 'line-2' }],
  };

  await withMetricScope(['WIRE_GAP'], async () => {
    assert.deepEqual(currentMetricScope(), ['WIRE_GAP']);
    assert.deepEqual(currentDeviceMetricScope(), ['WIRE_GAP']);
    const filtered = filterCatalogPayload(sourceCatalog);
    assert.deepEqual(filtered.device.map((d: any) => d.id), ['HY-JX-01']);
    assert.deepEqual(filtered.recipes.map((r: any) => r.id), ['r-jx']);
    assert.deepEqual(filtered.inspection_process.map((p: any) => p.id), ['process-jx']);
    assert.deepEqual(filtered.production_line.map((l: any) => l.id), ['line-1']);
  });

  // Outside withMetricScope, context is unrestricted (e.g. DEVICE / simulator requests)
  assert.equal(currentMetricScope(), null);
  assert.equal(filterCatalogPayload(sourceCatalog).device.length, 3);

  // Sheath-only scope keeps OVALITY physical dual-gauge device enabled
  await withMetricScope(['SHEATH_THICKNESS'], async () => {
    assert.deepEqual(currentDeviceMetricScope(), ['SHEATH_THICKNESS', 'OVALITY']);
  });
});
