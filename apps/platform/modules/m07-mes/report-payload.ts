import { randomUUID } from 'node:crypto';
import { requireValue } from '../../infrastructure/errors';
import type { Actor } from '../m00-identity/api';
import type { TaskFinalReport } from '../m06-quality/completion-api';
import type { MesInspectionPayload } from './client';

type SnapshotTask = {
  metric_code: string;
  rule_snapshot: { comparison?: { operator: string; lower?: string; upper?: string } };
  context_snapshot: { specification_pending?: unknown; specification?: {code: string; name?: string} };
  planned_length_m: string | null;
  work_order_code: string;
  spool_code: string;
  started_at: Date | null;
  ended_at: Date;
};

function numberOrNull(value: string | null | undefined) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function expression(rule: SnapshotTask['rule_snapshot'], unit: string) {
  const c = rule?.comparison;
  if (c?.operator === 'LE' && numberOrNull(c.upper) !== null) return '<= ' + c.upper + unit;
  if (c?.operator === 'GE' && numberOrNull(c.lower) !== null) return '>= ' + c.lower + unit;
  if (c?.operator === 'BETWEEN' && numberOrNull(c.lower) !== null && numberOrNull(c.upper) !== null)
    return '>= ' + c.lower + unit + ' AND <= ' + c.upper + unit;
  return undefined;
}

/** v1 cannot encode an indeterminate overall verdict or unknown lengths. Never invent a substitute. */
export function inspectionPayload(actor: Actor, task: SnapshotTask, report?: TaskFinalReport): MesInspectionPayload {
  requireValue(report, 'MES_REPORT_REQUIRED', '缺少该任务的完工报告，未发送', 422);
  const {final_result, coverage_snapshot: coverage, statistics} = report;
  requireValue(final_result === 'PASS' || final_result === 'FAIL', 'MES_VERDICT_UNRESOLVED', '完工结论尚未确定，未发送', 422);
  const metric = task.metric_code;
  requireValue(metric === 'WIRE_GAP' || metric === 'SHIELD_OVERLAP_RATE' || metric === 'OVALITY',
    'MES_METRIC_UNSUPPORTED', '当前出站协议不支持该检测项，未发送', 422);

  const items = Object.values(statistics || {});
  const stat = items[0];
  requireValue(items.length === 1 && stat?.metric_code === metric && stat.total_samples > 0 &&
    stat.total_samples === coverage?.total_records && stat.verdict === final_result &&
    (final_result === 'PASS'
      ? stat.failed_samples === 0 && stat.passed_samples === stat.total_samples && stat.valid_samples === stat.total_samples
      : stat.failed_samples > 0), 'MES_VERDICT_UNRESOLVED', '指标与完工结论不一致或有未判定记录，未发送', 422);

  const mean = numberOrNull(stat.avg_value);
  const min = numberOrNull(stat.min_value);
  const max = numberOrNull(stat.max_value);
  requireValue(mean !== null && min !== null && max !== null, 'MES_STATISTICS_INCOMPLETE',
    '报告中缺少有效测量统计值，未发送', 422);

  const length = numberOrNull(task.planned_length_m);
  const covered = numberOrNull(coverage.total_covered_meters);
  requireValue(length !== null && length > 0, 'MES_LENGTH_UNKNOWN', '任务未登记线缆长度，未发送', 422);
  requireValue(covered !== null && covered >= 0 && coverage.positioned_records === coverage.total_records &&
    coverage.valid_records === coverage.total_records && coverage.quarantined_records === 0,
    'MES_COVERAGE_UNKNOWN', '没有完整的有效位置依据，未发送', 422);

  const spec = task.context_snapshot?.specification;
  requireValue(!task.context_snapshot?.specification_pending && spec?.code && task.work_order_code && task.spool_code,
    'MES_CONTEXT_INCOMPLETE', '缺少工单、盘号或已确认的规格，未发送', 422);
  const rule = expression(task.rule_snapshot, stat.unit);
  requireValue(rule && stat.unit, 'MES_RULE_UNKNOWN', '缺少任务冻结规则或计量单位，未发送', 422);

  return {
    delivery_id: randomUUID(), send_time: new Date().toISOString(), factory_code: actor.factory,
    work_order_code: task.work_order_code, spool_code: task.spool_code,
    specification_code: spec.code, product_name: spec.name,
    inspection_scope: {
      total_length_m: length,
      effective_coverage_m: covered,
      start_time: task.started_at?.toISOString(),
      end_time: task.ended_at.toISOString(),
    },
    overall_verdict: final_result,
    metric_results: [{
      metric_code: metric, metric_name: stat.metric_name, unit: stat.unit,
      sample_count: stat.total_samples, failed_count: stat.failed_samples,
      rule_expression: rule, mean_value: mean, min_value: min, max_value: max,
      verdict: stat.verdict,
    }],
    inspector: {operator_id: actor.id},
  };
}
