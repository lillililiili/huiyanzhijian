import { useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../web/src/ui/Icon';
import { useDialog } from '../../web/src/ui/useDialog';
import { reasonDisplayLabel } from '../../web/src/shared/api';
import { isDeviceMetricEnabled } from '../../web/src/shared/metricScope';

function inferDeviceMetric(deviceId: string): string | null {
  const upper = deviceId.toUpperCase();
  if (upper.includes('-DG-') || upper.startsWith('DG')) return 'SHIELD_OVERLAP_RATE';
  if (upper.includes('-JX-') || upper.startsWith('JX')) return 'WIRE_GAP';
  if (upper.includes('-BY-') || upper.startsWith('BY')) return 'OVALITY';
  return null;
}

export function formatAdminActor(
  actorName?: string | null,
  actorType?: string | null,
  actorId?: string | null
): string {
  const raw = (actorName || '').trim();
  const credMatch = raw.match(/^设备凭据[（(](.+)[）)]$/);
  if (credMatch) {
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
  if (raw && (raw !== actorId || !isLongIdentifier(raw))) return raw;
  return (actorType && actorTypeNames[actorType]) || '未记录操作人';
}

export const roleNames: Record<string, string> = {
  admin: '管理员',
  quality: '操作员',
  viewer: '只读用户',
};

export const batchStateNames: Record<string, string> = {
  COMPLETED: '已完成',
  PROCESSING: '处理中',
};

export const receiptStatusNames: Record<string, string> = {
  STORED: '正常入库',
  DUPLICATE: '重复跳过',
  QUARANTINED: '异常隔离',
  REJECTED: '校验拒收',
};

export const receiptStatusHints: Record<string, string> = {
  STORED: '已入库',
  DUPLICATE: '重复上传，已去重',
  QUARANTINED: '已保存，待核实，不计入统计',
  REJECTED: '格式、单位或序号有误，未入库',
};

export const auditResultNames: Record<string, string> = {
  SUCCESS: '成功',
  FAILURE: '失败',
};

export const actorTypeNames: Record<string, string> = {
  PERSON: '人员账号',
  USER: '人员账号',
  DEVICE: '设备凭据',
  SYSTEM: '系统自动执行',
  ANONYMOUS: '未登录访客',
};

export const moduleNames: Record<string, string> = {
  M00: '身份与权限',
  M01: '设备与规格档案',
  M02: '工单与检测任务',
  M03: '标准与判定配方',
  M04: '数据采集与测量',
  M05: '异常报警处置',
  M06: '质量统计与报告',
  M07: 'MES 数据同步',
  M09: '边缘终端协同',
  INFRA: '系统基础服务',
};

export const levelNames: Record<string, string> = {
  ERROR: '错误',
  WARN: '警告',
  INFO: '常规信息',
  DEBUG: '调试明细',
};

export const logEventNames: Record<string, string> = {
  HTTP_REJECTED: '请求被拒绝',
  HTTP_FAILED: '请求处理失败',
  HTTP_SLOW: '请求耗时较长',
  LOGIN_SUCCEEDED: '账号登录成功',
  LOGIN_FAILED: '账号登录失败',
  ADMIN_COMMAND_SUCCEEDED: '管理操作成功',
  ADMIN_COMMAND_REJECTED: '管理操作被拒绝',
  ADMIN_COMMAND_FAILED: '管理操作失败',
  AUTO_REPORT_SUCCEEDED: '自动生成报告完成',
  AUTO_REPORT_FAILED: '自动生成报告未完成',
  AUTO_MES_COMPLETED: '自动触发MES投递完成',
  AUTO_MES_FAILED: '自动触发MES投递失败',
  AUDIT_WRITE_FAILED: '审计记录写入异常',
  API_READY: '平台服务已就绪',
  STARTUP_FAILED: '平台服务启动失败',
  DATABASE_IDLE_CONNECTION_ERROR: '数据库空闲连接异常',
  RUNTIME_LOG_UNAVAILABLE: '运行日志写库受限',
};

export const apiCodeNames: Record<string, string> = {
  OK: '正常',
  AUTH_REQUIRED: '未登录或会话已过期',
  AUTH_EXPIRED: '设备凭据已过期或撤销',
  ACCESS_DENIED: '权限不足或超出管辖范围',
  RESOURCE_NOT_FOUND: '目标记录不存在',
  RESOURCE_CONFLICT: '记录已存在或设备已被占用',
  VERSION_CONFLICT: '数据版本冲突，请刷新重试',
  RESOURCE_VERSION_MISMATCH: '数据已被他人修改，请刷新',
  RESOURCE_VERSION_REQUIRED: '缺少数据版本校验头',
  IDEMPOTENCY_CONFLICT: '幂等请求键冲突',
  IDEMPOTENCY_PAYLOAD_CONFLICT: '重复请求内容不一致',
  VALIDATION_FAILED: '查询或提交参数格式有误',
  REQUEST_INVALID: '请求参数格式有误',
  PASSWORD_POLICY: '密码不符合安全长度或复杂度要求',
  LAST_ADMIN: '每个工厂须至少保留一名有效管理员',
  RATE_LIMITED: '请求过于频繁',
  DISPATCH_ALREADY_EXISTS: '任务单已存在',
  DEPENDENCY_UNAVAILABLE: '依赖服务暂不可用',
  PROJECTION_NOT_READY: '统计投影尚未准备就绪',
  TASK_STATE_CONFLICT: '当前任务状态不允许此操作',
  TASK_BINDING_INVALID: '设备、规格或工序绑定不相容',
  DEVICE_OCCUPIED: '该设备当前已有运行中任务',
  ODM_DEFAULT_LINE_UNASSIGNED: '设备未录入任务单号',
  ODM_TIME_CONFLICT: '采样时间冲突或设备时钟超前',
  METRIC_DISABLED: '当前系统未启用该检测项',
  FEATURE_NOT_IMPLEMENTED: '该功能当前阶段暂未开放',
};

export const auditActionNames: Record<string, string> = {
  LOGIN: '账号登录',
  LOGOUT: '退出登录',
  FACTORY_SWITCH: '切换所属工厂',
  USER_CREATE: '创建用户账号',
  USER_UPDATE: '修改账号资料与权限',
  PASSWORD_RESET: '重置账号密码',
  SETTINGS_UPDATE: '修改系统设置',
  CATALOG_CREATED: '新增基础档案',
  CATALOG_UPDATED: '修改基础档案',
  WORK_ORDER_CREATED: '新建生产工单',
  WORK_ORDER_SPECIFICATIONS_UPDATED: '调整工单适用规格',
  WORK_ORDER_DELETED: '移除空工单',
  WORK_ORDER_DELETE_REJECTED: '移除工单被拦截',
  SPOOL_CREATED: '登记线缆盘',
  SPOOL_UPDATED: '维护线缆盘号与归并',
  TASK_CREATED: '创建检测任务',
  TASK_SCAN_REPEAT: '重复扫码新建采集轮次',
  TASK_SYNC_TRANSITION: '双测径关联任务同步启停',
  TASK_START: '启动检测任务',
  TASK_END: '结束检测任务',
  TASK_CANCEL: '取消检测任务',
  TASK_VOIDED: '标记检测任务作废',
  TASK_RESTORED: '恢复已作废检测任务',
  TASK_REASSOCIATED: '更正任务关联盘号',
  TASK_PRODUCTION_INFO_UPDATED: '补录任务生产与规格信息',
  ODM_ORDER_AUTO_BOUND: '设备工单自动绑定任务',
  SHEATH_HISTORY_LINKED: '关联历史护套厚度任务',
  ASSIGNMENT_ACK: '设备确认任务绑定',
  PLAN_CREATED: '创建批量检测计划',
  PLAN_ITEM_GENERATE: '按计划生成检测任务',
  PLAN_ITEM_START: '按计划启动检测任务',
  PLAN_ITEM_REMOVE: '移除计划内未执行项',
  DISCOVERY_CONFIGURED: '更新自动发现配置',
  PRODUCTION_ENTER: '设备进料触发任务',
  PRODUCTION_EXIT: '设备出料结束任务',
  RECIPE_CREATED: '新建判定配方',
  RECIPE_VERSION_CREATED: '新增判定配方版本',
  RECIPE_STATUS_CHANGED: '启停判定配方版本',
  ALARM_ACKNOWLEDGED: '确认知悉报警',
  ALARM_DISPOSITION_SUBMITTED: '提交报警处置结果',
  ALARM_VERIFIED_CLOSED: '复核结案报警',
  ALARM_REVIEW_REJECTED: '驳回报警重新处置',
  HISTORICAL_ASSIGNMENT_CORRECTED: '更正历史采样归属',
  QUALITY_REPORT_GENERATE: '生成质量报告',
  MANUAL_IMPORT_SUBMITTED: '提交人工导入数据',
  DEVICE_SESSION_OPEN: '建立设备通信连接',
  EDGE_SYNC_CONFIG_UPDATE: '更新边缘初始化配置',
  PLATFORM_BUSINESS_RESET: '执行平台业务数据重置',
  ADMIN_COMMAND_REJECTED: '管理操作未通过校验',
};

export const auditResourceNames: Record<string, string> = {
  SESSION: '登录会话',
  ADMIN: '后台管理指令',
  PLATFORM: '平台业务数据',
  USER: '用户账号',
  PLATFORM_CONFIG: '平台公共设置',
  USER_PREFERENCE: '个人显示偏好',
  SPECIFICATIONS: '产品规格档案',
  SPECIFICATION: '产品规格档案',
  DEVICES: '检测设备档案',
  DEVICE: '检测设备',
  PRODUCTION_LINES: '产线工位',
  INSPECTION_PROCESSES: '检测工序',
  WORK_ORDER: '生产工单',
  SPOOL: '线缆盘',
  TASK: '检测任务',
  BINDING: '设备任务绑定',
  PLAN: '批量检测计划',
  RECIPE: '判定配方',
  ALARM: '报警事件',
  PERIODIC_REPORT: '周期与工单质量报告',
  REPORT: '单项质量报告',
  MANUAL_IMPORT: '人工导入批次',
  MEASUREMENT_IMPORT: '人工导入批次',
  MES_OUTBOX: 'MES推送队列',
  DEVICE_SESSION: '设备通信连接',
  EDGE_SYNC_CONFIG: '边缘初始化配置',
  EDGE_SYNC: '边缘初始化配置',
};

export function formatAuditAction(code?: string | null): string {
  if (!code) return '系统操作';
  if (auditActionNames[code]) return auditActionNames[code];
  return /^[A-Z0-9_]+$/.test(code) ? '系统记录变更' : code;
}

export function formatAuditResource(code?: string | null): string {
  if (!code) return '—';
  if (auditResourceNames[code]) return auditResourceNames[code];
  return /^[A-Z0-9_]+$/.test(code) ? '业务对象' : code;
}

export function ingestionReasonLabel(code?: string | null): string {
  if (!code || code === 'NONE') return '正常';
  const mapped = reasonDisplayLabel(code);
  return mapped !== code ? mapped : apiCodeNames[code] || '原因待核实';
}

const requestSubjects: Record<string, string> = {
  '/api/v1/measurements:ingest': '测量数据上报',
  '/api/v1/devices/_/odm-auto-bind': '设备自动绑定',
  '/api/v1/devices/_/odm-auto-finish': '设备任务自动结束',
  '/api/v1/device-status:heartbeat': '设备心跳上报',
  '/api/v1/evidence': '检测凭证传输',
  '/api/v1/simulator/measurement-evaluations': '测量结果查询',
  '/api/v1/simulator/dispatch-orders': '任务单请求',
  '/api/v1/ingestion/profile': '采集配置查询',
  '/api/v1/alarms': '报警事件查询',
  '/api/v1/catalog': '基础档案查询',
};

export function logEventTitle(record: {
  event?: string; message?: string; status?: number; duration_ms?: number;
  route?: string; context?: { route?: string };
}) {
  const event = record.event || '';
  if (event.startsWith('HTTP_')) {
    const subject = requestSubjects[record.route || record.context?.route || ''] || '请求';
    // Older rows used HTTP_REQUEST even for failures and slow calls.
    if (event === 'HTTP_FAILED' || Number(record.status) >= 500) return subject + '处理失败';
    if (event === 'HTTP_REJECTED' || Number(record.status) >= 400) return subject + '被拒绝';
    if (event === 'HTTP_SLOW' || Number(record.duration_ms) >= 1000) return subject + '耗时较长';
    return subject + '异常';
  }
  if (event === 'LOGIN_SUCCEEDED' || event === 'LOGIN_FAILED') return '账号登录';
  if (record.message && /[\u4e00-\u9fff]/.test(record.message) && !record.message.includes('/api/')) {
    return record.message.replace(/：(成功|已拒绝|失败)$/, '');
  }
  return logEventNames[event] || '平台运行事件';
}

export function formatHttpOutcome(status?: number | null, code?: string | null): string {
  if (code && code !== 'OK') {
    const reason = apiCodeNames[code] || reasonDisplayLabel(code);
    if (reason && reason !== code && reason !== '—') return reason;
  }
  if (!status) return '内部事件';
  if (status >= 500) return '服务处理失败';
  if (status >= 400) return '请求未通过';
  if (status >= 300) return '请求已转向';
  return status >= 200 && (!code || code === 'OK') ? '处理成功' : '结果待核实';
}

export function isLongIdentifier(value?: string | null): boolean {
  if (!value) return false;
  return value.length > 14 || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value);
}

export function shortIdentifierText(value?: string | null, prefix = '#'): string {
  if (!value) return '—';
  if (!isLongIdentifier(value)) return value;
  return `${prefix}${value.slice(0, 8)}…`;
}

export function ShortIdCopy({
  value,
  prefix = '#',
  emptyText = '—',
  alwaysCopy = false,
}: {
  value?: string | null;
  prefix?: string;
  emptyText?: string;
  alwaysCopy?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  if (!value) return <span className="muted">{emptyText}</span>;
  const long = isLongIdentifier(value);
  const display = long ? `${prefix}${value.slice(0, 8)}…` : value;

  async function handleCopy() {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value!);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <span className="short-id-pill" title={`完整编号：${value}`}>
      <code className="short-id-code">{display}</code>
      {(long || alwaysCopy) && (
        <button
          type="button"
          className="short-id-copy"
          aria-label={`复制完整编号 ${value}`}
          onClick={handleCopy}
        >
          {copied ? '已复制' : '复制'}
        </button>
      )}
    </span>
  );
}

export function AdminReadDialog({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useDialog(true, onClose, ref, 'button');
  const titleId = 'admin-read-dialog-title';
  return createPortal(
    <div className="overlay">
      <section
        ref={ref}
        className="modal log-modal admin-read-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="modal-header">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle && <div className="muted small admin-modal-subtitle">{subtitle}</div>}
          </div>
          <button className="btn ux-close" type="button" aria-label="关闭" onClick={onClose}>
            <Icon name="x" />
            <span>关闭</span>
          </button>
        </div>
        <div className="modal-content">{children}</div>
      </section>
    </div>,
    document.body
  );
}

export function isoToLocalInput(value?: string | null): string {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return value;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.valueOf())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(parsed);
  const p = (k: string) => parts.find(x => x.type === k)?.value || '00';
  return `${p('year')}-${p('month')}-${p('day')}T${p('hour')}:${p('minute')}:${p('second')}`;
}

export function localInputToIso(value?: string | null): string {
  const v = String(value || '').trim();
  if (!v) return '';
  if (/(Z|[+-]\d{2}:\d{2})$/i.test(v)) return v;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return `${v}:00+08:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(v)) return `${v}+08:00`;
  return v;
}
