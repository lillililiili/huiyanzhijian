/**
 * M05 工业级报警生命周期引擎 - 前端类型定义
 */

export type AlarmSeverity = 'INFO' | 'WARN' | 'CRITICAL' | 'FATAL';
export type AlarmLifecycle = 'ACTIVE' | 'RECOVERED';
export type AlarmHandlingState = 'PENDING' | 'PROCESSING' | 'HANDLED' | 'REVIEWED';

/** 复检来自后续独立检测轮次，不改变人工确认和结案记录。 */
export interface Reinspection {
  state: 'RUNNING' | 'FAILED' | 'PASSED' | 'INCOMPLETE';
  reason: 'IN_PROGRESS' | 'LIMIT_EXCEEDED' | 'MATCHED' | 'NO_DATA' | 'POSITION_UNKNOWN' | 'RANGE_NOT_COVERED' | 'INVALID_DATA';
  round: number;
  task_id: string;
  started_at: string;
  ended_at: string | null;
}

export interface AlarmItem {
  id: string;
  factory_id: string;
  device_id: string;
  task_id: string | null;
  spool_id: string | null;
  work_order_id: string | null;
  source_alarm_key: string | null;
  alarm_type: string;
  metric_code: string;
  severity: AlarmSeverity;
  lifecycle: AlarmLifecycle;
  handling_state: AlarmHandlingState;
  reinspection?: Reinspection | null;
  /** 处理结论（ALM02 起处理时必选；旧报警为空） */
  disposition?: AlarmDisposition | null;
  sample_count: number;
  start_position_m: string; // 保证高精度小数字符串，如 "10.0000000000"
  end_position_m: string;   // 保证高精度小数字符串，如 "11.5000000000"
  peak_value: string;       // 保证高精度小数字符串，如 "18.1818181818"
  unit: string;             // 如 "mm" 或 "%"
  acknowledged_at: string | null; // ISO UTC
  acknowledged_by: string | null;
  closed_by?: string | null;
  triggered_at: string;     // ISO UTC
  recovered_at: string | null; // ISO UTC
  version: number;
  created_at: string;
}

export interface AlarmAction {
  id: string;
  action: 'TRIGGER' | 'ACKNOWLEDGE' | 'HANDLE' | 'REVIEW' | 'RECOVER' | 'AUTO_RECOVER';
  actor_id: string;
  actor_name: string;
  from_state: AlarmHandlingState | null;
  to_state: AlarmHandlingState;
  opinion: string | null;
  evidence_refs: Array<{ name: string; url: string }> | null;
  occurred_at: string; // ISO UTC
}

export interface AlarmFollowUpSample {
  sample_time: string;
  gap_seconds: number;
  position_m: string | null;
  value: string | null;
  unit: string;
  data_status: string;
  quality_result: string;
}

export interface AlarmSampleWindowContext {
  first_sample_time: string | null;
  last_sample_time: string | null;
  next_sample: AlarmFollowUpSample | null;
  no_task?: boolean;
  error?: boolean;
}

export interface AlarmDetail extends AlarmItem {
  record_ids?: string[];
  peak_record_id?: string | null;
  actions: AlarmAction[];
  reinspection_history?: Reinspection[];
  follow_up?: AlarmSampleWindowContext;
}

export interface AlarmFilterParams {
  handling_state?: AlarmHandlingState;
  lifecycle?: AlarmLifecycle;
  metric_code?: string;
  device_id?: string;
  task_id?: string;
  severity?: AlarmSeverity;
  limit?: number;
  after_id?: string;
}

export interface AlarmSummaryCounts {
  pending: number;
  processing: number;
  reviewed: number;
  open: number;
  total: number;
}

export interface AlarmListResponse {
  items: AlarmItem[];
  total?: number;
  summary?: AlarmSummaryCounts;
  has_more: boolean;
  next_cursor: string | null;
  as_of?: string;
}

export type AlarmDisposition = 'FALSE_ALARM' | 'REWORK' | 'CONCESSION' | 'OTHER';

/** 处理结论选项（顺序即页面显示顺序） */
export const dispositionOptions: Array<{ value: AlarmDisposition; label: string; hint?: string; badge?: string; subtitle?: string }> = [
  { value: 'FALSE_ALARM', label: '误报', hint: '（报告自动剔除）', badge: '报告自动剔除', subtitle: '水珠反光、飞絮或镜头干扰' },
  { value: 'REWORK', label: '现场已处理', subtitle: '停机拨匀或返修后复测合格' },
  { value: 'CONCESSION', label: '让步接收', subtitle: '轻微偏差评估可控，特批放行' },
  { value: 'OTHER', label: '其他', subtitle: '转线下隔离复检或另行说明' }
];

export function dispositionLabel(value?: string | null): string {
  return dispositionOptions.find(o => o.value === value)?.label || '';
}

export interface HandleAlarmDto {
  disposition: AlarmDisposition;
  opinion?: string;
  action_plan?: string;
  evidence_refs?: Array<{ name: string; url: string }>;
}

export interface ReviewAlarmDto {
  approved: boolean;
  opinion: string;
}

export const handlingStateMeta: Record<AlarmHandlingState, { label: string; tone: 'red' | 'amber' | 'blue' | 'green'; desc: string }> = {
  PENDING: { label: '待确认', tone: 'amber', desc: '待确认' },
  PROCESSING: { label: '处理中', tone: 'amber', desc: '处理中' },
  HANDLED: { label: '待结案', tone: 'amber', desc: '旧流程待复核，可直接结案' },
  REVIEWED: { label: '已结案', tone: 'green', desc: '已结案' }
};

export const severityMeta: Record<AlarmSeverity, { label: string; tone: 'red' | 'amber' | 'blue' | 'neutral' }> = {
  FATAL: { label: '致命超标', tone: 'red' },
  CRITICAL: { label: '严重缺陷', tone: 'red' },
  WARN: { label: '超限警告', tone: 'amber' },
  INFO: { label: '工艺提示', tone: 'blue' }
};

export const actionNames: Record<string, string> = {
  TRIGGER: '触发报警',
  ACKNOWLEDGE: '确认',
  HANDLE: '处理并结案',
  REVIEW: '复核结案（旧流程）',
  RECOVER: '系统自动恢复',
  AUTO_RECOVER: '系统自动恢复'
};

export const alarmStateLabels: Record<string, string> = {
  START: '监测触发',
  PENDING: '待确认',
  PROCESSING: '处理中',
  HANDLED: '待结案',
  REVIEWED: '已结案'
};

export function formatAlarmState(state?: string | null): string {
  if (!state) return '监测触发';
  return alarmStateLabels[state] || (/^[A-Za-z0-9_.:-]+$/.test(state) ? '状态待确认' : state);
}

import { isDeviceMetricEnabled } from '../shared/metricScope';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function inferDeviceMetric(deviceId: string): string | null {
  const upper = deviceId.toUpperCase();
  if (upper.includes('-DG-') || upper.startsWith('DG')) return 'SHIELD_OVERLAP_RATE';
  if (upper.includes('-JX-') || upper.startsWith('JX')) return 'WIRE_GAP';
  if (upper.includes('-BY-') || upper.startsWith('BY')) return 'OVALITY';
  return null;
}

export function formatAlarmActor(
  actorName?: string | null,
  actorId?: string | null,
  preferredDeviceId?: string | null
): string {
  const raw = (actorName || actorId || '').trim();
  if (!raw) return '系统';
  if (raw === 'SYSTEM') return '质量检测引擎';
  if (raw === 'b1-simulator' || raw === 'edge-simulator' || /simulator/i.test(raw)) return '采集端自动同步';
  const credMatch = raw.match(/^设备凭据[（(](.+)[）)]$/);
  if (credMatch) {
    if (preferredDeviceId) return `设备凭据（${preferredDeviceId}）`;
    const devices = credMatch[1]
      .split(/[、,，\s]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .filter(dev => {
        const m = inferDeviceMetric(dev);
        return !m || isDeviceMetricEnabled(m);
      });
    return devices.length ? `设备凭据（${devices.join('、')}）` : '设备凭据';
  }
  if (UUID_RE.test(raw)) return `操作账号 (${raw.slice(0, 8)})`;
  return raw;
}

export function formatAlarmOpinion(opinion?: string | null): string {
  if (!opinion) return '';
  return opinion.replace(/连续超限采样毛刺防抖聚合/g, '连续超限采样自动合并');
}

export interface AlarmLifecycleStageDef {
  key: 'TRIGGER' | 'ACKNOWLEDGE' | 'HANDLE' | 'REVIEW';
  step: number;
  title: string;
  role: string;
  fromState: string;
  toState: AlarmHandlingState;
  pendingDesc: string;
}

export const ALARM_LIFECYCLE_STAGES: AlarmLifecycleStageDef[] = [
  {
    key: 'TRIGGER',
    step: 1,
    title: '触发报警',
    role: '质量检测引擎',
    fromState: 'START',
    toState: 'PENDING',
    pendingDesc: '超限，生成报警'
  },
  {
    key: 'ACKNOWLEDGE',
    step: 2,
    title: '确认',
    role: '质量人员',
    fromState: 'PENDING',
    toState: 'PROCESSING',
    pendingDesc: '确认看到报警'
  },
  {
    key: 'HANDLE',
    step: 3,
    title: '处理并结案',
    role: '质量人员',
    fromState: 'PROCESSING',
    toState: 'REVIEWED',
    pendingDesc: '选处理结论，结案'
  }
];

export function completedStageCount(state: AlarmHandlingState): number {
  switch (state) {
    case 'PENDING':
      return 1;
    case 'PROCESSING':
    case 'HANDLED':
      return 2;
    case 'REVIEWED':
      return 3;
    default:
      return 1;
  }
}

export function getPendingLifecycleStages(state: AlarmHandlingState): Array<AlarmLifecycleStageDef & { isCurrent: boolean }> {
  const doneCount = completedStageCount(state);
  return ALARM_LIFECYCLE_STAGES.slice(doneCount).map((stage, idx) => ({
    ...stage,
    isCurrent: idx === 0
  }));
}
