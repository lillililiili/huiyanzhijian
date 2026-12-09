import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import {
  clampPassRateNumber,
  formatDisplayUnit,
  formatMeasured,
  formatMeter,
  formatNominal,
  formatPassRate,
  formatStatMean,
  precisionHoverTitle,
  roundDecimalString,
} from '../shared/numericFormat';
import { trimNumber, ruleText } from '../shared/api';
import { DefectRecordGraphic } from '../live/DefectRecordGraphic';
import { TaskSamples } from '../live/TaskSamples';
import { conclusion, num, rate, ruleText as reportRuleText, type Snapshot } from '../live/reporting/model';
import { ReportSummaryVisuals } from '../live/ReportSummaryVisuals';
import type { Measurement, Task } from '../live/api';

let root: Root | undefined;
let host: HTMLDivElement | undefined;

async function render(node: ReactNode) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  host?.remove();
  vi.restoreAllMocks();
});

test('NUM01 Tier 1-6: measured values, statistical means, nominal thresholds, meters, QMS pass-rate clamping, and hover title suppression', () => {
  // Tier 1: Measured values retain min 2 decimals and preserve deeper non-zero digits without rounding
  expect(formatMeasured('3.1000000000')).toBe('3.10');
  expect(formatMeasured('3')).toBe('3.00');
  expect(formatMeasured('3.0004000000')).toBe('3.0004');
  expect(formatMeasured('0.9850000000', 3)).toBe('0.985');
  expect(formatMeasured('-0.0000000000')).toBe('0.00');
  expect(formatMeasured(null)).toBe('—');

  // Tier 2: Derived statistical averages round 19-digit repeating strings cleanly to 3 decimals (min 2)
  expect(formatStatMean('2.5666666666666666667')).toBe('2.567');
  expect(formatStatMean('2.5000000000000000000')).toBe('2.50');
  expect(formatStatMean('3')).toBe('3.00');
  expect(roundDecimalString('9.9995000000', 3)).toBe('10.000');

  // Tier 3: Nominal recipe thresholds & specification nameplates strip all trailing zeros
  expect(formatNominal('110.000')).toBe('110');
  expect(formatNominal('800.0000')).toBe('800');
  expect(formatNominal('3.8000000000')).toBe('3.8');
  expect(trimNumber('1.0050000', 2)).toBe('1.01'); // exact BigInt half-up without IEEE-754 1.005*100=100.499999 bug!
  expect(ruleText({ approval_state: 'APPROVED', method_id: 'jx-v1', method_version: '1', comparison: { operator: 'LE', lower: null, upper: '3.0000000000' } }, 'mm')).toBe('≤ 3 mm');

  // Tier 4: Meter positions
  expect(formatMeter('0.700000')).toBe('0.7');
  expect(formatMeter('1000.0000000000')).toBe('1000');
  expect(formatMeter('12.346', 2)).toBe('12.35');

  // Tier 5: QMS pass-rate clamping (never 100.00% when failed > 0; never 0.00% when passed > 0)
  expect(formatPassRate(100000, 1, 2)).toBe('99.99%');
  expect(clampPassRateNumber(100000, 1, 2)).toBe(99.99);
  expect(formatPassRate(1000, 1, 1)).toBe('99.9%');
  expect(formatPassRate(100, 0, 2)).toBe('100.00%');
  expect(formatPassRate(1, 100000, 2)).toBe('0.01%');
  expect(formatPassRate(0, 100, 2)).toBe('0.00%');
  expect(formatPassRate(0, 0, 2)).toBe('—');

  // Tier 6: Suppress redundant DB padding-zero hover titles
  expect(precisionHoverTitle('3.1000000000', '3.10', 'mm')).toBeUndefined();
  expect(precisionHoverTitle('3.1234', '3.12', 'mm')).toBe('3.1234 mm');
  expect(formatDisplayUnit('1')).toBe('比值');
  expect(formatDisplayUnit('mm')).toBe('mm');
});

test('NUM01 UI: DefectRecordGraphic formats 3.1000000000 mm to 3.10 mm, TaskSamples formats 19-digit mean, and reporting guards edge cases', async () => {
  const task = {
    id: 't-jx',
    task_code: '202612080001',
    metric_code: 'WIRE_GAP',
    state: 'ENDED',
    rule_snapshot: {
      approval_state: 'APPROVED',
      method_id: 'inspur-gap-http.v1',
      method_version: '1',
      comparison: { operator: 'LE', lower: null, upper: '3.0000000000' },
    },
  } as Task;
  const record = {
    id: 'rec-jx-310',
    metric_code: 'WIRE_GAP',
    value: '3.1000000000',
    unit: 'mm',
    quality_result: 'FAIL',
    receipt_status: 'STORED',
    raw_payload: {
      task_id: 't-jx',
      device_id: 'HY-JX-01',
      record_id: '1',
      sample_time: '2026-12-08T02:00:00Z',
      position_m: '15.000000',
      position_quality: 'VERIFIED',
      data_status: 'VALID',
      data_environment: 'REAL',
      capture_sequence: '1',
      recipe_version_id: null,
      values: [],
    },
  } as unknown as Measurement;

  await render(<DefectRecordGraphic record={record} task={task} />);
  expect(host!.textContent).toContain('规则上限：3 mm');
  expect(host!.textContent).toContain('本条测量：3.10 mm');
  expect(host!.textContent).not.toContain('3.1000000000');

  await render(
    <TaskSamples
      summary={{
        task_id: 't-jx',
        total: 3,
        valid: 3,
        invalid: 0,
        passed: 2,
        failed: 1,
        unevaluated: 0,
        quarantined: 0,
        first_sample_at: '2026-12-08T02:00:00Z',
        latest_sample_at: '2026-12-08T02:01:00Z',
        minimum: '2.3000000000',
        maximum: '3.1000000000',
        mean: '2.5666666666666666667',
        unit: 'mm',
      }}
    />
  );
  expect(host!.textContent).toContain('有效范围：2.30 ～ 3.10 mm · 均值 2.567');
  expect(host!.textContent).not.toContain('2.5666666666666666667');
  // Padded zeros never create redundant hover title, whereas truncated repeating means expose exact hover title
  await render(
    <TaskSamples
      summary={{
        task_id: 't-jx-pad',
        total: 2,
        valid: 2,
        invalid: 0,
        passed: 2,
        failed: 0,
        unevaluated: 0,
        quarantined: 0,
        first_sample_at: '2026-12-08T02:00:00Z',
        latest_sample_at: '2026-12-08T02:01:00Z',
        minimum: '2.5000000000',
        maximum: '2.5000000000',
        mean: '2.5000000000000000',
        unit: 'mm',
      }}
    />
  );
  expect(host!.querySelector('[title*="2.50000000"]')).toBeNull();

  // Reporting edge cases
  expect(num('')).toBe('—');
  expect(num(NaN)).toBe('—');
  expect(num(-0)).toBe('0');
  expect(reportRuleText({ comparison: { lower: '2.8500000000', upper: null } }, 'mm')).toBe('≥ 2.85 mm');
  expect(rate({ total: 10001, valid: 10001, passed: 10000, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0 })).toBe('99.99%');
  const unjudgedSnap = {
    spools: [{}],
    tasks: [{}],
    totals: { total: 5, valid: 0, passed: 0, failed: 0, invalid: 2, unevaluated: 3, quarantined: 0 },
  } as unknown as Snapshot;
  expect(conclusion(unjudgedSnap)).not.toContain('符合率为 —');
  expect(conclusion(unjudgedSnap)).toContain('暂不计算记录符合率');
  // 同一事实只说一次：不再出现“尚无有效的明确判定”与“尚无明确判定记录”并列
  expect(conclusion(unjudgedSnap).match(/尚无.{0,4}明确判定/g)?.length).toBe(1);
  expect(conclusion({...unjudgedSnap,totals:{...unjudgedSnap.totals,total:30,passed:0,failed:0,invalid:0,unevaluated:30}} as any)).toBe(`纳入 30 条检测记录，涉及 ${unjudgedSnap.spools.length} 根线缆、${unjudgedSnap.tasks.length} 个检测任务。全部记录需核查有效性或判定依据，尚无明确判定，暂不计算记录符合率。`);

  await render(
    <ReportSummaryVisuals
      metrics={[
        {
          metric_code: 'WIRE_GAP',
          unit: 'mm',
          total_samples: 5000,
          valid_samples: 5000,
          passed_samples: 4999,
          failed_samples: 1,
          min_value: '2.1000000000',
          max_value: '3.1000000000',
          avg_value: '2.5666666667',
          compliance_rate: 99.98,
          verdict: 'FAIL',
        },
      ]}
    />
  );
  expect(host!.textContent).toContain('99.9%');
  expect(host!.textContent).toContain('99.98%');
  expect(host!.textContent).not.toContain('100.0%');
  expect(host!.textContent).not.toContain('3.1000000000');
});
