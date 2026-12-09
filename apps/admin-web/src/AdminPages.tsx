import { LogDialog } from './LogDetail';
import { useState, useContext, type ReactNode } from 'react';
import { PageTitle } from '../../web/src/ui/PageTitle';
import { Panel } from '../../web/src/ui/Panel';
import { DataTable } from '../../web/src/ui/DataTable';
import { Button } from '../../web/src/ui/Button';
import { Field } from '../../web/src/ui/Field';
import { Note } from '../../web/src/ui/Note';
import { Modal } from '../../web/src/ui/Modal';
import { Badge } from '../../web/src/ui/Badge';
import { useRead } from '../../web/src/shared/useRead';
import { navigate } from '../../web/src/app/hashRoute';
import { labelTime, names, shieldStructureLabel, trimNumber, type ApiClient, type Commands, type Person } from '../../web/src/shared/api';
import { labelSecond } from '../../web/src/live/displayTime';
import { AdminPreferences } from '../../web/src/shared/preferences';
import { isDualGaugeEnabled } from '../../web/src/shared/metricScope';
import {
  AdminReadDialog,
  auditActionNames,
  auditResourceNames,
  auditResultNames,
  batchStateNames,
  formatAdminActor,
  formatAuditAction,
  formatAuditResource,
  formatHttpOutcome,
  ingestionReasonLabel,
  isLongIdentifier,
  isoToLocalInput,
  levelNames,
  localInputToIso,
  logEventNames,
  moduleNames,
  receiptStatusHints,
  receiptStatusNames,
  roleNames,
  ShortIdCopy,
} from './adminLabels';

type Props = { api: ApiClient; commands: Commands; user: Person; params: URLSearchParams };
type DeviceOption = { id: string; name: string; metric_code: string };
type Result = {
  as_of?: string;
  items: any[];
  total: number;
  page: number;
  limit: number;
  receipts?: any[];
  devices?: DeviceOption[];
  factory_names?: Record<string, string>;
  source?: string;
  expired?: boolean;
  available?: { earliest: string; latest: string };
};

const format = (v: any) => JSON.stringify(v, null, 2);

function formatDiffValue(k: string, v: any, factoryNames: Record<string, string> = {}): ReactNode {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') {
    if (k === 'enabled') return v ? '启用' : '停用';
    return v ? '是' : '否';
  }
  if (k === 'status' || k === 'state' || k === 'previous_state' || k === 'target_state') {
    const map: Record<string, string> = {
      ACTIVE: '启用',
      DISABLED: '停用',
      INACTIVE: '未启用',
      ARCHIVED: '已归档',
      CREATED: '已创建',
      READY: '待启动',
      RUNNING: '采集中',
      PAUSED: '已暂停',
      ENDED: '已结束',
      CANCELLED: '已取消',
      TRIGGERED: '已触发',
      ACKNOWLEDGED: '已确认',
      HANDLED: '已处置',
      VERIFIED_CLOSED: '已复核结案',
    };
    return map[String(v)] || String(v);
  }
  if (k === 'density') return v === 'compact' ? '紧凑' : v === 'comfortable' ? '舒适' : String(v);
  if (k === 'shield_structure') return shieldStructureLabel(String(v));
  if (k === 'metric_code') return names[String(v)] || String(v);
  if (k === 'simultaneous_metrics' && Array.isArray(v)) {
    return v.length ? v.map(x => names[String(x)] || String(x)).join('、') : '—';
  }
  if (k === 'specification_ids' && Array.isArray(v)) {
    return v.length ? v.join('、') : '—';
  }
  if (k === 'data_environment') {
    return v === 'REAL' ? '设备现场采集' : v === 'SIMULATED' ? '模拟测试数据' : String(v);
  }
  if (k === 'source_system' || k === 'creation_source') {
    const map: Record<string, string> = {
      PLATFORM: '平台创建',
      MES: 'MES下发',
      ODM_AUTO: '设备自动发现',
      SCAN: '现场扫码',
      MANUAL: '人工录入',
    };
    return map[String(v)] || String(v);
  }
  if (k === 'unit') return v === '1' ? '比值' : String(v);
  if (k === 'core_count') return `${v} 芯`;
  if (k === 'voltage_kv') return `${trimNumber(String(v))} kV`;
  if (k === 'conductor_area_mm2') return `${trimNumber(String(v))} mm²`;
  if (['planned_length_m', 'reported_length_m', 'start_position_m', 'end_position_m'].includes(k)) return `${trimNumber(String(v))} m`;
  if (['distance_mm', 'nominal_thickness_mm'].includes(k)) return `${trimNumber(String(v))} mm`;
  if (['delay_ms', 'tolerance_ms'].includes(k)) return `${trimNumber(String(v))} ms`;
  if (k === 'delivery_state') {
    const map: Record<string, string> = { PENDING: '等待推送', DELIVERED: '已送达', FAILED: '推送失败', RETRYING: '重试中' };
    return map[String(v)] || String(v);
  }
  if (k === 'approval_state') {
    const map: Record<string, string> = { APPROVED: '企业正式标准', TEST_ONLY: '企业配置标准', UNAPPROVED: '待审核' };
    return map[String(v)] || String(v);
  }
  if (k.endsWith('_at') && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) {
    return labelSecond(v);
  }
  if (k === 'roles' && Array.isArray(v)) {
    return v.length
      ? v
          .map(
            (r: any) =>
              `${factoryNames[r.factory_id] || r.factory_id}：${roleNames[r.role_code] || r.role_code}`
          )
          .join('；')
      : '无访问权限';
  }
  if (['lower', 'upper', 'value', 'minimum', 'maximum', 'mean', 'peak_value', 'total_covered_meters'].includes(k)) {
    return trimNumber(String(v));
  }
  if (typeof v === 'string' && (k.endsWith('_id') || k === 'snapshot_hash') && isLongIdentifier(v)) {
    return <ShortIdCopy value={v} />;
  }
  return typeof v === 'object' ? format(v) : String(v);
}

function AuditEventDialog({
  record: r,
  factoryNames = {},
  onClose,
}: {
  record: any;
  factoryNames?: Record<string, string>;
  onClose: () => void;
}) {
  const fields: Record<string, string> = {
    display_name: '姓名',
    login_name: '登录账号',
    status: '启用状态',
    state: '任务/对象状态',
    previous_state: '变更前状态',
    target_state: '目标状态',
    enabled: '启用状态',
    roles: '所属工厂与角色',
    version: '数据版本',
    version_number: '版本号',
    spool_version: '线盘版本',
    association_version: '关联版本',
    platform_name: '平台名称',
    organization_name: '机构名称',
    default_page_size: '默认每页条数',
    page_size: '个人每页条数',
    density: '表格显示密度',
    external_code: '工单号',
    work_order_id: '关联工单编号',
    spool_code: '线缆盘号',
    spool_id: '关联线盘编号',
    canonical_spool_id: '归并主盘编号',
    specification_id: '产品规格编号',
    specification_ids: '适用产品规格',
    recipe_version_id: '判定配方版本',
    sheath_recipe_version_id: '护套判定配方版本',
    previous_version_id: '上一配方版本',
    process_id: '检测工序',
    device_id: '采集设备',
    line_id: '产线/订单标识',
    task_id: '检测任务编号',
    source_task_id: '来源任务编号',
    previous_task_id: '前序任务编号',
    ended_task_id: '自动结束任务编号',
    binding_id: '绑定凭据编号',
    group_id: '任务组编号',
    item_id: '计划项编号',
    event_id: '事件编号',
    encounter_id: '进出料批次号',
    change_id: '变更流水号',
    name: '名称',
    code: '编码',
    manufacturer: '设备厂商',
    model: '设备型号',
    firmware: '固件版本',
    capability_version: '能力协议版本',
    raw_schema_versions: '支持报文版本',
    source_identification: '样本标识方式',
    simultaneous_metrics: '同步检测项目',
    simultaneous_task_ids: '同步关联任务',
    serial_number: '出厂序列号',
    voltage_kv: '额定电压',
    conductor_area_mm2: '导体截面积',
    core_count: '芯数',
    shield_structure: '屏蔽结构',
    cable_model: '线缆型号',
    customer_code: '客户代码',
    product_type: '产品类型',
    description: '说明',
    planned_length_m: '计划长度',
    reported_length_m: '上报长度',
    distance_mm: '安装间距',
    delay_ms: '补偿延迟',
    tolerance_ms: '同步容差',
    delivery_state: '推送状态',
    last_attempt_at: '最近推送尝试',
    delivered_at: '推送送达时间',
    approval_state: '规则状态',
    approved: '审核通过',
    metric_code: '检测项目',
    unit: '单位',
    revision: '版本号',
    standard_reference: '标准依据',
    nominal_thickness_mm: '护套标称厚度',
    creation_source: '创建来源',
    source_system: '来源系统',
    data_environment: '数据来源环境',
    applicability: '适用条件',
    rule_snapshot: '规则快照',
    snapshot_hash: '快照校验摘要',
    report_code: '报告编号',
    kind: '统计周期类型',
    record_count: '纳入采样条数',
    batch_name: '导入批次名称',
    total_rows: '总行数',
    inserted_count: '入库条数',
    fail_count: '超限条数',
    notes: '处置说明',
    opinion: '复核意见',
    result: '处理结果',
    round: '采集轮次',
    credentials_changed: '密码已更新',
    sessions_revoked: '历史会话已注销',
    updated_at: '更新时间',
  };
  const rawBefore = r.details?.before;
  const rawAfter = r.details?.after;
  const isArrayDiff = Array.isArray(rawBefore) || Array.isArray(rawAfter);
  const before = !isArrayDiff && rawBefore && typeof rawBefore === 'object' ? rawBefore : {};
  const after = !isArrayDiff && rawAfter && typeof rawAfter === 'object' ? rawAfter : {};
  const keys = isArrayDiff
    ? ['specification_ids']
    : [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        k => !['id', 'user_id', 'factory_id', 'editable', 'created_at'].includes(k)
      );
  const actionLabel = formatAuditAction(r.action);
  const resourceTypeLabel = formatAuditResource(r.resource_type);
  const actorLabel = formatAdminActor(r.actor_name, r.actor_type, r.actor_id);
  const reasonText = r.details?.reason || (r.details?.code ? ingestionReasonLabel(r.details.code) : '');
  const hasStructuredDiff = keys.length > 0;
  const formatFieldLabel = (k: string) => fields[k] || (/^[a-z0-9_]+$/i.test(k) ? `扩展属性（${k}）` : k);

  return (
    <AdminReadDialog
      title="操作审计详情"
      subtitle={`${actionLabel} · ${actorLabel} · ${labelSecond(r.occurred_at)}`}
      onClose={onClose}
    >
      <div className="receipt-overview-card">
        <div className="meta-item">
          <span className="muted small">精确时间（微秒）</span>
          <div>{labelTime(r.occurred_at)}</div>
        </div>
        <div className="meta-item">
          <span className="muted small">排障追踪单号</span>
          <div>
            <ShortIdCopy value={r.request_id} alwaysCopy />
          </div>
        </div>
        {(r.resource_label || r.resource_id) && (
          <div className="meta-item">
            <span className="muted small">作用对象标识</span>
            <div className="receipt-stat-strip">
              <span>{resourceTypeLabel}{r.resource_label ? ` · ${r.resource_label}` : ''}</span>
              {r.resource_id && <ShortIdCopy value={r.resource_id} alwaysCopy />}
            </div>
          </div>
        )}
        {reasonText && (
          <div className="meta-item" style={{ gridColumn: '1 / -1' }}>
            <span className="muted small">变更原因 / 说明</span>
            <div>{reasonText}</div>
          </div>
        )}
      </div>

      {hasStructuredDiff && (
        <>
          <h3>变更前后对照</h3>
          <DataTable
            headers={['变更项', '变更前', '变更后']}
            rows={keys.map(k => [
              formatFieldLabel(k),
              formatDiffValue(k, isArrayDiff ? rawBefore : before[k], factoryNames),
              formatDiffValue(k, isArrayDiff ? rawAfter : after[k], factoryNames),
            ])}
          />
        </>
      )}

      <details className="tech-raw-details" open={!hasStructuredDiff}>
        <summary>展开技术排障原始记录（仅供运维核对）</summary>
        <pre className="admin-json">{format(r)}</pre>
      </details>
    </AdminReadDialog>
  );
}

function BatchReceiptDialog({
  batch,
  receiptsState,
  onClose,
}: {
  batch: any;
  receiptsState: { value?: Result | null; error: string };
  onClose: () => void;
}) {
  const [onlyAbnormal, setOnlyAbnormal] = useState(false);
  const allReceipts: any[] = receiptsState.value?.receipts || [];
  const abnormalCount = allReceipts.filter(r => r.receipt_status !== 'STORED').length;
  const shownReceipts = onlyAbnormal
    ? allReceipts.filter(r => r.receipt_status !== 'STORED')
    : allReceipts;
  const hasIssue = (batch.quarantined || 0) + (batch.rejected || 0) > 0;

  return (
    <AdminReadDialog
      title="数据接收详情"
      subtitle="展示设备单次上报批次的接收时间、入库汇总与逐条校验结果"
      onClose={onClose}
    >
      <div className="receipt-overview-card">
        <div className="meta-item">
          <span className="muted small">接收时间</span>
          <div>
            <strong>{labelSecond(batch.received_at)}</strong>
            <div className="muted small">精确至微秒：{labelTime(batch.received_at)}</div>
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">处理状态</span>
          <div className="receipt-stat-strip">
            <Badge tone={batch.state === 'COMPLETED' ? 'ok' : 'info'}>
              {batchStateNames[batch.state] || batch.state}
            </Badge>
            {!hasIssue && batch.state === 'COMPLETED' && (
              <span className="muted small">全部校验完成</span>
            )}
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">本批接收汇总</span>
          <div className="receipt-stat-strip">
            <strong>共接收 {batch.total ?? allReceipts.length} 条</strong>
            <Badge tone="ok">正常入库 {batch.stored ?? 0}</Badge>
            {(batch.duplicate || 0) > 0 && (
              <Badge tone="neutral">重复跳过 {batch.duplicate}</Badge>
            )}
            {(batch.quarantined || 0) > 0 && (
              <Badge tone="warn">异常隔离 {batch.quarantined}</Badge>
            )}
            {(batch.rejected || 0) > 0 && (
              <Badge tone="danger">校验拒收 {batch.rejected}</Badge>
            )}
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">排障追踪单号</span>
          <div>
            <ShortIdCopy value={batch.request_id} alwaysCopy />
          </div>
        </div>
      </div>

      <Feedback
        error={receiptsState.error}
        loading={!receiptsState.value && !receiptsState.error}
      />

      {receiptsState.value && (
        <>
          <div className="receipt-section-head">
            <h3>本批逐条接收明细</h3>
            <div className="receipt-filter-tabs" role="group" aria-label="回执筛选">
              <button
                type="button"
                className={`receipt-filter-btn ${!onlyAbnormal ? 'active' : ''}`}
                onClick={() => setOnlyAbnormal(false)}
              >
                全部（{allReceipts.length}）
              </button>
              <button
                type="button"
                className={`receipt-filter-btn ${onlyAbnormal ? 'active' : ''}`}
                onClick={() => setOnlyAbnormal(true)}
              >
                非正常入库（{abnormalCount}）
              </button>
            </div>
          </div>

          {shownReceipts.length === 0 ? (
            <Note>本批次全部记录均已正常入库，没有隔离、重复或拒收记录。</Note>
          ) : (
            <DataTable
              headers={['序号', '接收结果', '关联任务 / 盘号', '采集设备', '结果说明', '入库编号']}
              rows={shownReceipts.map(r => {
                const statusTone =
                  r.receipt_status === 'STORED'
                    ? 'ok'
                    : r.receipt_status === 'DUPLICATE'
                      ? 'neutral'
                      : r.receipt_status === 'QUARANTINED'
                        ? 'warn'
                        : 'danger';
                const taskCell = r.task_code ? (
                  <>
                    <strong>任务 {r.task_code}</strong>
                    <div className="muted small">
                      {r.spool_code ? `盘号 ${r.spool_code}` : ''}
                      {r.work_order_code ? ` · 工单 ${r.work_order_code}` : ''}
                    </div>
                  </>
                ) : r.task_id ? (
                  <ShortIdCopy value={r.task_id} />
                ) : (
                  <span className="muted">未关联任务</span>
                );
                const deviceCell = r.device_name ? (
                  <>
                    <strong>{r.device_name}</strong>
                    <div className="muted small">{r.device_id}</div>
                  </>
                ) : (
                  r.device_id || <span className="muted">未识别设备</span>
                );
                const reasonCell = r.error_code ? (
                  <span title={`原始原因代码：${r.error_code}`}>
                    {ingestionReasonLabel(r.error_code)}
                  </span>
                ) : r.receipt_status === 'DUPLICATE' ? (
                  <span className="muted small">重复上传已自动去重</span>
                ) : (
                  <span className="muted">正常</span>
                );
                return [
                  `第 ${Number(r.input_index) + 1} 条`,
                  <span title={receiptStatusHints[r.receipt_status] || ''}>
                    <Badge tone={statusTone}>
                      {receiptStatusNames[r.receipt_status] || r.receipt_status}
                    </Badge>
                  </span>,
                  taskCell,
                  deviceCell,
                  reasonCell,
                  r.stored_id ? (
                    <ShortIdCopy value={r.stored_id} />
                  ) : (
                    <span className="muted">未入库</span>
                  ),
                ];
              })}
            />
          )}
        </>
      )}

      <details className="tech-raw-details">
        <summary>展开技术排障原始记录（仅供运维核对）</summary>
        <pre className="admin-json">{format(batch)}</pre>
      </details>
    </AdminReadDialog>
  );
}

function Feedback({ error, loading }: { error: string; loading: boolean }) {
  return error ? (
    <Note>
      <span role="alert">读取失败：{error}</span>
    </Note>
  ) : loading ? (
    <Note>正在读取服务端数据…</Note>
  ) : null;
}

function PageNav({
  result,
  params,
  route,
}: {
  result: Result;
  params: URLSearchParams;
  route: string;
}) {
  function go(page: number) {
    const next = new URLSearchParams(params);
    next.set('page', String(page));
    if (result.as_of && !next.has('to')) next.set('to', result.as_of);
    navigate(route + '?' + next);
  }
  return (
    <div className="row">
      <Button disabled={result.page <= 1} onClick={() => go(result.page - 1)}>
        上一页
      </Button>
      <span>
        共 {result.total} 条 · 第 {result.page} 页 · 每页 {result.limit} 条
      </span>
      <Button disabled={result.page * result.limit >= result.total} onClick={() => go(result.page + 1)}>
        下一页
      </Button>
    </div>
  );
}

function queryFrom(params: URLSearchParams, allowed: string[], limit: number) {
  const q = new URLSearchParams();
  for (const k of allowed) if (params.get(k)) q.set(k, params.get(k)!);
  if (!q.has('limit')) q.set('limit', String(limit));
  return q;
}

function exportPage(value: Result) {
  const blob = new Blob(
    [JSON.stringify({ exported_at: new Date().toISOString(), scope: '当前筛选页', ...value }, null, 2)],
    { type: 'application/json' }
  );
  const url = URL.createObjectURL(blob),
    a = document.createElement('a');
  a.href = url;
  a.download = '操作审计_当前页.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AdminUsers({ api, commands, user, params }: Props) {
  const [tick, setTick] = useState(0),
    [edit, setEdit] = useState<any>(null),
    [reset, setReset] = useState<any>(null),
    [notice, setNotice] = useState('');
  const prefs = useContext(AdminPreferences),
    allowed = user.permissions.includes('users:manage');
  const query = queryFrom(params, ['q', 'status', 'limit', 'page'], prefs.pageSize),
    result = useRead<Result>(api, allowed ? '/admin/users?' + query : null, tick),
    options = useRead<any>(api, allowed ? '/admin/users/options' : null, tick);
  if (!allowed) return <Note>当前账号没有账号管理权限。</Note>;
  const factoryName = (id: string) => {
    const f = options.value?.factories?.find((x: any) => x.id === id);
    return f ? f.name : id;
  };
  return (
    <>
      <PageTitle
        title="用户角色与权限"
        subtitle={`当前工厂：${factoryName(user.factory_id)} · 账号变更留痕；权限调整自动撤销旧会话`}
        actions={
          <Button primary disabled={!options.value} onClick={() => setEdit({})}>
            创建账号
          </Button>
        }
      />
      {notice && <Note>{notice}</Note>}
      <form
        className="filters"
        onSubmit={e => {
          e.preventDefault();
          const q = new URLSearchParams();
          new FormData(e.currentTarget).forEach((v, k) => {
            if (v) q.set(k, String(v));
          });
          setTick(t => t + 1);
          navigate('users?' + q);
        }}
      >
        <Field label="账号或姓名">
          <input name="q" defaultValue={params.get('q') || ''} placeholder="输入登录名或姓名" />
        </Field>
        <Field label="账号状态">
          <select name="status" defaultValue={params.get('status') || ''}>
            <option value="">全部</option>
            <option value="ACTIVE">启用</option>
            <option value="DISABLED">停用</option>
          </select>
        </Field>
        <Field label="每页条数">
          <select name="limit" defaultValue={query.get('limit')!}>
            {[20, 50, 100].map(n => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </Field>
        <div className="filter-actions">
          <button className="btn primary">查询</button>
          <Button
            disabled={!params.get('q') && !params.get('status') && !params.get('limit')}
            onClick={() => navigate('users')}
          >
            重置
          </Button>
        </div>
      </form>
      <Feedback error={result.error || options.error} loading={!result.value && !result.error} />
      {result.value && (
        <Panel core table title="账号列表">
          <DataTable
            headers={['登录账号', '姓名', '状态', '所属工厂与角色', '版本', '操作']}
            rows={result.value.items.map(u => {
              const roleSummary =
                u.roles
                  .map(
                    (r: any) =>
                      `${options.value?.factories?.find((x: any) => x.id === r.factory_id)?.name || r.factory_id}：${roleNames[r.role_code] || r.role_code}`
                  )
                  .join('；') || '未分配角色';
              return [
                u.login_name,
                u.display_name,
                <Badge tone={u.status === 'ACTIVE' ? 'ok' : 'neutral'}>
                  {u.status === 'ACTIVE' ? '启用' : '停用'}
                </Badge>,
                roleSummary + (u.editable ? '' : ' · 含其他管辖范围'),
                `V${u.version}`,
                <div className="row">
                  <Button disabled={!u.editable || !options.value} onClick={() => setEdit(u)}>
                    修改资料与权限
                  </Button>
                  <Button disabled={!u.editable} onClick={() => setReset(u)}>
                    重置密码
                  </Button>
                </div>,
              ];
            })}
          />
          {result.value.total === 0 && <Note>查询成功，没有匹配账号。</Note>}
          <PageNav result={result.value} params={params} route="users" />
        </Panel>
      )}
      {edit && options.value && (
        <Modal
          title={edit.id ? '修改账号' : '创建账号'}
          open
          onClose={() => setEdit(null)}
          onSubmit={async f => {
            const roles = options.value.factories
              .map((x: any) => ({ factory_id: x.id, role_code: String(f.get('factory:' + x.id) || '') }))
              .filter((r: any) => r.role_code);
            const body: any = {
              display_name: f.get('display_name'),
              roles,
              reason: f.get('reason'),
            };
            if (edit.id) body.status = f.get('status');
            else {
              body.login_name = f.get('login_name');
              body.password = f.get('password');
            }
            await commands.run('/admin/users' + (edit.id ? '/' + edit.id : ''), body, edit.version);
            setNotice('账号信息已保存。');
            setTick(tick + 1);
          }}
        >
          {!edit.id && (
            <Field label="登录账号">
              <input
                name="login_name"
                required
                pattern="[A-Za-z0-9][A-Za-z0-9._-]{2,63}"
                autoComplete="off"
              />
            </Field>
          )}
          <Field label="姓名">
            <input name="display_name" required maxLength={128} defaultValue={edit.display_name || ''} />
          </Field>
          {edit.id ? (
            <Field label="启用状态">
              <select name="status" defaultValue={edit.status}>
                <option value="ACTIVE">启用</option>
                <option value="DISABLED">停用</option>
              </select>
            </Field>
          ) : (
            <PasswordField />
          )}
          {options.value.factories.map((f: any) => (
            <Field key={f.id} label={`工厂权限：${f.name}`}>
              <select
                name={'factory:' + f.id}
                defaultValue={
                  edit.roles?.find((r: any) => r.factory_id === f.id)?.role_code ||
                  (!edit.id && f.id === user.factory_id ? 'viewer' : '')
                }
              >
                <option value="">不授予访问</option>
                {options.value.roles.map((r: any) => (
                  <option key={r.code} value={r.code}>
                    {r.name}
                  </option>
                ))}
              </select>
            </Field>
          ))}
          <Field label="变更原因">
            <input name="reason" required maxLength={500} />
          </Field>
          <Note>
            管理员：账号、设置、审计、日志及任务操作；操作员：任务操作与查询；只读：查询及个人偏好。每个工厂至少保留一名有效管理员。请勿在原因中填写密码或凭据。
          </Note>
        </Modal>
      )}
      {reset && (
        <Modal
          title={`重置密码 · ${reset.login_name}`}
          open
          onClose={() => setReset(null)}
          onSubmit={async f => {
            await commands.run(
              `/admin/users/${reset.id}:reset`,
              { password: f.get('password'), reason: f.get('reason') },
              reset.version
            );
            setTick(tick + 1);
            setNotice('密码已更新，目标账号旧会话已撤销。');
          }}
        >
          <PasswordField />
          <Field label="重置原因">
            <input name="reason" required maxLength={500} />
          </Field>
        </Modal>
      )}
    </>
  );
}

function PasswordField() {
  return (
    <>
      <Field label="密码（12～128位，包含字母和数字）">
        <input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password" />
      </Field>
      <Note>仅保存加盐散列，不回显密码；请通过可信渠道向账号持有人交付。远程访问须使用HTTPS。</Note>
    </>
  );
}

export function AdminSettings({ api, commands, user }: Props) {
  const [tick, setTick] = useState(0),
    [editing, setEditing] = useState(''),
    [notice, setNotice] = useState('');
  const settings = useRead<any>(api, '/admin/settings', tick),
    status = useRead<any>(api, '/admin/status', tick),
    factories = useRead<any[]>(api, '/auth/factories', tick);
  const p = settings.value?.platform,
    u = settings.value?.personal;
  return (
    <>
      <PageTitle
        title="系统设置与运行状态"
        subtitle="平台标识按工厂保存；个人显示偏好按账号保存"
        actions={<Button onClick={() => setTick(tick + 1)}>刷新状态与设置</Button>}
      />
      {notice && <Note>{notice}</Note>}
      <Feedback error={settings.error} loading={!p && !settings.error} />
      {p && (
        <>
          <Panel
            core
            title="平台设置"
            tools={
              user.permissions.includes('settings:write') && (
                <Button onClick={() => setEditing('platform')}>修改平台设置</Button>
              )
            }
          >
            <dl className="detail-grid">
              <div>
                <dt>平台名称</dt>
                <dd>{p.platform_name}</dd>
              </div>
              <div>
                <dt>机构名称</dt>
                <dd>{p.organization_name || '未设置'}</dd>
              </div>
              <div>
                <dt>默认管理列表条数</dt>
                <dd>{p.default_page_size} 条/页</dd>
              </div>
              <div>
                <dt>配置版本</dt>
                <dd>V{p.version}</dd>
              </div>
              {factories.value && factories.value.length <= 1 && (
                <div>
                  <dt>所属工厂</dt>
                  <dd>{factories.value[0]?.name || user.factory_id}</dd>
                </div>
              )}
            </dl>
          </Panel>
          <Panel
            core
            title="个人显示偏好"
            tools={<Button onClick={() => setEditing('personal')}>修改个人偏好</Button>}
          >
            <dl className="detail-grid">
              <div>
                <dt>管理列表条数</dt>
                <dd>{u.page_size ? `${u.page_size} 条/页` : `跟随平台（${p.default_page_size} 条/页）`}</dd>
              </div>
              <div>
                <dt>表格密度</dt>
                <dd>{u.density === 'compact' ? '紧凑' : '舒适'}</dd>
              </div>
              <div>
                <dt>偏好版本</dt>
                <dd>V{u.version}</dd>
              </div>
            </dl>
            <Note>
              保存后立即更新平台标题和表格密度；新打开的管理列表使用默认条数，URL中的显式条数优先。原有业务列表分页规则、检测精度、阈值、配方和历史快照不受影响。
            </Note>
          </Panel>
        </>
      )}
      {(!factories.value || factories.value.length > 1 || Boolean(factories.error)) && (
        <Panel core title="当前工厂">
          <Feedback error={factories.error} loading={!factories.value && !factories.error} />
          {factories.value && factories.value.length > 1 && (
            <form
              className="row"
              onSubmit={async e => {
                e.preventDefault();
                try {
                  await api.request('/auth/factory', {
                    factory_id: new FormData(e.currentTarget).get('factory_id'),
                  });
                  window.location.reload();
                } catch (e) {
                  setNotice((e as Error).message);
                }
              }}
            >
              <select aria-label="当前工厂" name="factory_id" defaultValue={user.factory_id}>
                {factories.value.map(f => (
                  <option value={f.id} key={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <button className="btn">切换工厂</button>
            </form>
          )}
        </Panel>
      )}
      <Panel core title="实时服务状态">
        <Feedback error={status.error} loading={!status.value && !status.error} />
        {status.error && <Note>本次检查失败，API/数据库状态未知；不沿用上一次健康结论。</Note>}
        {status.value && (
          <>
            <p className="muted small">检查时间：{labelSecond(status.value.checked_at)}</p>
            <DataTable
              headers={['服务组件', '当前状态', '说明']}
              rows={[
                ['平台后端服务', <Badge tone="ok">运行正常</Badge>, '本次健康检查请求成功'],
                ['业务数据库（PostgreSQL）', <Badge tone="ok">连接正常</Badge>, '本次只读查询检查成功'],
                [
                  '区段分析进程',
                  <Badge
                    tone={
                      status.value.analysis_worker.state === 'HEALTHY'
                        ? 'ok'
                        : status.value.analysis_worker.state === 'UNKNOWN'
                          ? 'warn'
                          : 'danger'
                    }
                  >
                    {status.value.analysis_worker.state === 'HEALTHY'
                      ? '心跳正常'
                      : status.value.analysis_worker.state === 'UNKNOWN'
                        ? '状态未知'
                        : '异常'}
                  </Badge>,
                  status.value.analysis_worker.last_seen_at
                    ? `最近心跳 ${labelSecond(status.value.analysis_worker.last_seen_at)}`
                    : '尚未收到分析进程心跳',
                ],
                ['外部缓存与对象存储', <Badge tone="neutral">未启用</Badge>, '当前单机架构无需启用'],
              ]}
            />
          </>
        )}
      </Panel>
      {editing && p && (
        <Modal
          title={editing === 'platform' ? '修改平台设置' : '修改个人偏好'}
          open
          onClose={() => setEditing('')}
          onSubmit={async f => {
            const body =
              editing === 'platform'
                ? {
                    platform_name: f.get('platform_name'),
                    organization_name: f.get('organization_name'),
                    default_page_size: Number(f.get('default_page_size')),
                    reason: f.get('reason'),
                  }
                : {
                    page_size: f.get('page_size') ? Number(f.get('page_size')) : null,
                    density: f.get('density'),
                    reason: f.get('reason'),
                  };
            await commands.run(
              '/admin/settings/' + editing,
              body,
              String(editing === 'platform' ? p.version : u.version)
            );
            setNotice('设置已保存。');
            setTick(tick + 1);
            window.dispatchEvent(new Event('huiyan-settings-changed'));
          }}
        >
          {editing === 'platform' ? (
            <>
              <Field label="平台名称">
                <input required maxLength={128} name="platform_name" defaultValue={p.platform_name} />
              </Field>
              <Field label="机构名称">
                <input maxLength={128} name="organization_name" defaultValue={p.organization_name} />
              </Field>
              <Field label="默认管理列表条数">
                <select name="default_page_size" defaultValue={p.default_page_size}>
                  {[20, 50, 100].map(n => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </Field>
            </>
          ) : (
            <>
              <Field label="个人管理列表条数">
                <select name="page_size" defaultValue={u.page_size || ''}>
                  <option value="">跟随平台</option>
                  {[20, 50, 100].map(n => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </Field>
              <Field label="表格密度">
                <select name="density" defaultValue={u.density}>
                  <option value="comfortable">舒适</option>
                  <option value="compact">紧凑</option>
                </select>
              </Field>
            </>
          )}
          <Field label="修改原因">
            <input required maxLength={500} name="reason" />
          </Field>
        </Modal>
      )}
    </>
  );
}

export function AdminEvents({ api, user, params }: Props) {
  const mode =
      params.get('view') === 'logs'
        ? 'logs'
        : params.get('view') === 'diagnostics'
          ? 'diagnostics'
          : 'audits',
    logs = mode === 'logs',
    diag = mode === 'diagnostics';
  const allowed = user.permissions.includes(mode === 'audits' ? 'audit:read' : 'logs:read');
  const [tick, setTick] = useState(0),
    [detail, setDetail] = useState<any>(null),
    [exportError, setExportError] = useState(''),
    [exporting, setExporting] = useState(false),
    prefs = useContext(AdminPreferences);

  const primaryFields = logs
    ? ['level', 'module', 'from', 'to']
    : diag
      ? ['state', 'task_id', 'device_id', 'from', 'to']
      : ['actor_id', 'action', 'resource_type', 'result', 'from', 'to'];
  const advancedFields = logs
    ? ['task_id', 'device_id', 'actor_id', 'event', 'code', 'request_id', 'trace_id']
    : diag
      ? ['request_id']
      : ['resource_id', 'request_id'];
  const allFields = [...primaryFields, ...advancedFields];

  const q = queryFrom(params, [...allFields, 'page', 'limit'], prefs.pageSize);
  const result = useRead<Result>(api, allowed ? `/admin/${mode}?${q}` : null, tick);
  const receipts = useRead<Result>(
    api,
    diag && detail ? '/admin/diagnostics?id=' + encodeURIComponent(detail.id) : null,
    detail?.id
  );

  const labels: Record<string, string> = {
    module: '功能模块',
    event: '事件类型',
    code: '错误代码',
    trace_id: '链路追踪号',
    level: '日志级别',
    request_id: '排障请求号',
    from: '开始时间',
    to: '结束时间',
    actor_id: '操作人',
    action: '操作动作',
    resource_type: '对象类型',
    resource_id: '对象内部编号',
    result: '执行结果',
    state: '处理状态',
    task_id: '任务单号',
    device_id: '采集设备',
  };

  const placeholders: Record<string, string> = {
    task_id: '输入任务单号（如 202611300001）',
    actor_id: '输入姓名或账号（如 admin）',
    request_id: '粘贴完整请求号定位',
    trace_id: '粘贴完整链路号定位',
    resource_id: '输入对象内部编号',
    code: '如 ACCESS_DENIED',
  };

  const devices = result.value?.devices || [];

  function renderFilterControl(k: string) {
    const current = q.get(k) || '';
    if (k === 'from' || k === 'to') {
      return <input type="datetime-local" step={1} name={k} defaultValue={isoToLocalInput(current)} />;
    }
    if (k === 'device_id' && devices.length > 0) {
      const hasCurrent = !current || devices.some(d => d.id === current);
      return (
        <select name={k} defaultValue={current}>
          <option value="">全部设备</option>
          {!hasCurrent && <option value={current}>{current}</option>}
          {devices.map(d => (
            <option key={d.id} value={d.id}>
              {d.name ? `${d.name}（${d.id}）` : d.id}
            </option>
          ))}
        </select>
      );
    }
    const dictMap: Record<string, Record<string, string>> = {
      level: levelNames,
      module: moduleNames,
      result: auditResultNames,
      state: batchStateNames,
      action: auditActionNames,
      resource_type: auditResourceNames,
      event: logEventNames,
    };
    const dict = dictMap[k];
    if (dict) {
      const dualOnlyCodes = new Set([
        'TASK_SYNC_TRANSITION',
        'EDGE_SYNC_CONFIG_UPDATE',
        'EDGE_SYNC_CONFIG',
        'EDGE_SYNC',
      ]);
      const dualEnabled = isDualGaugeEnabled();
      const seenLabels = new Set<string>();
      const entries = Object.entries(dict).filter(([code, text]) => {
        if (!dualEnabled && dualOnlyCodes.has(code) && code !== current) return false;
        if (seenLabels.has(text) && code !== current) return false;
        seenLabels.add(text);
        return true;
      });
      const hasCurrent = !current || entries.some(([code]) => code === current);
      return (
        <select name={k} defaultValue={current}>
          <option value="">全部</option>
          {!hasCurrent && <option value={current}>{dict[current] || current}</option>}
          {entries.map(([code, text]) => (
            <option key={code} value={code}>
              {text}
            </option>
          ))}
        </select>
      );
    }
    return (
      <input
        name={k}
        defaultValue={current}
        maxLength={128}
        placeholder={placeholders[k]}
      />
    );
  }

  return (
    <>
      <PageTitle
        title={logs ? '运行日志' : diag ? '采集诊断' : '操作审计'}
        subtitle={
          logs
            ? '记录平台关键异常、慢请求与管理变更 · 保留最近 7 天（最多 100,000 条）'
            : diag
              ? '核查设备每次上报数据的接收与入库结果 · 按任务单号或设备筛选仅匹配已入库记录'
              : '记录人员与系统的关键业务变更 · 支持按条件筛选与导出当前页'
        }
      />

      {!allowed ? (
        <Note>当前账号无权查询此记录。</Note>
      ) : (
        <>
          <form
            className="filters"
            onSubmit={e => {
              e.preventDefault();
              const next = new URLSearchParams();
              if (mode !== 'audits') next.set('view', mode);
              new FormData(e.currentTarget).forEach((v, k) => {
                const raw = String(v).trim();
                if (!raw) return;
                next.set(k, k === 'from' || k === 'to' ? localInputToIso(raw) : raw);
              });
              setTick(t => t + 1);
              navigate('audit?' + next);
            }}
          >
            {primaryFields.map(k => (
              <Field key={k} label={labels[k]}>
                {renderFilterControl(k)}
              </Field>
            ))}

            <div className="admin-limit-field">
              <Field label="每页条数">
                <select name="limit" defaultValue={q.get('limit')!}>
                  {[20, 50, 100].map(n => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </Field>
            </div>

            <details
              className="log-advanced"
              open={advancedFields.some(k => !!q.get(k)) || undefined}
            >
              <summary>
                {logs
                  ? '更多筛选（任务单号、设备、事件类型、追踪号）'
                  : diag
                    ? '更多排障筛选（按追踪单号定位）'
                    : '更多排障筛选（对象内部编号、追踪单号）'}
              </summary>
              <div className="row">
                {advancedFields.map(k => (
                  <Field key={k} label={labels[k]}>
                    {renderFilterControl(k)}
                  </Field>
                ))}
              </div>
            </details>

            <div className="filter-actions">
              <button className="btn primary">查询</button>
              <Button
                disabled={!allFields.some(k => Boolean(params.get(k))) && !params.get('limit')}
                onClick={() => navigate(mode === 'audits' ? 'audit' : `audit?view=${mode}`)}
              >
                重置
              </Button>
              {mode === 'audits' && (
                <Button
                  disabled={!result.value || exporting}
                  onClick={async () => {
                    setExportError('');
                    setExporting(true);
                    try {
                      const query = new URLSearchParams(q);
                      if (result.value?.as_of) query.set('to', result.value.as_of);
                      exportPage(await api.request<Result>('/admin/audits?' + query));
                    } catch (e) {
                      setExportError((e as Error).message);
                    } finally {
                      setExporting(false);
                    }
                  }}
                >
                  导出当前页
                </Button>
              )}
            </div>
          </form>

          {exportError && (
            <Note>
              <span role="alert">导出失败：{exportError}</span>
            </Note>
          )}
          <Feedback error={result.error} loading={!result.value && !result.error} />

          {result.value && (
            <Panel
              core
              table
              title={logs ? '运行日志列表' : diag ? '数据接收批次列表' : '操作审计记录列表'}
            >
              {logs && (
                <Note>
                  {result.value.expired
                    ? '查询时间已超过7天保留范围。'
                    : result.value.available?.earliest
                      ? `当前工厂可查日志最早时间：${labelSecond(result.value.available.earliest)}。`
                      : '当前工厂暂无运行日志记录；日志采集已启用。'}{' '}
                  普通成功查询与设备心跳默认不落库；仅保留错误、慢请求及管理变更记录。
                </Note>
              )}

              {(!logs || result.value.items.length > 0) && (
                <DataTable
                  headers={
                    logs
                      ? ['发生时间 / 耗时', '级别 / 模块', '事件说明', '处理结果', '排障请求号', '操作']
                      : diag
                        ? [
                            '接收时间',
                            '处理状态',
                            '入库统计（总计 / 正常入库 / 重复跳过）',
                            '异常统计（隔离 / 拒收）',
                            '排障追踪单号',
                            '操作',
                          ]
                        : ['操作时间', '操作人', '操作内容 / 作用对象', '结果', '排障追踪单号', '操作']
                  }
                  rows={result.value.items.map(r =>
                    logs
                      ? [
                          <>
                            <span title={labelTime(r.occurred_at)}>{labelSecond(r.occurred_at)}</span>
                            <div className="muted small">{r.status ? `耗时 ${r.duration_ms ?? 0} ms` : (r.duration_ms ? `耗时 ${r.duration_ms} ms` : '内部事件')}</div>
                          </>,
                          <>
                            <Badge
                              tone={
                                r.level === 'ERROR' ? 'danger' : r.level === 'WARN' ? 'warn' : 'info'
                              }
                            >
                              {levelNames[r.level] || r.level}
                            </Badge>
                            <div className="muted small">{moduleNames[r.module] || r.module || '—'}</div>
                          </>,
                          <>
                            <strong>{r.message || logEventNames[r.event] || '请求记录'}</strong>
                            {(r.method || r.route || r.context?.method || r.context?.route) && (
                              <div className="muted small">
                                <code>{`${r.method || r.context?.method || ''} ${r.route || r.context?.route || ''}`.trim()}</code>
                              </div>
                            )}
                            {r.context_labels?.task_id && (
                              <div className="muted small">任务：{r.context_labels.task_id}</div>
                            )}
                            {r.context_labels?.device_id && (
                              <div className="muted small">设备：{r.context_labels.device_id}</div>
                            )}
                          </>,
                          formatHttpOutcome(r.status, r.code),
                          <ShortIdCopy value={r.request_id} />,
                          <Button onClick={() => setDetail(r)}>查看详情</Button>,
                        ]
                      : diag
                        ? [
                            <span title={labelTime(r.received_at)}>{labelSecond(r.received_at)}</span>,
                            <Badge tone={r.state === 'COMPLETED' ? 'ok' : 'info'}>
                              {batchStateNames[r.state] || r.state}
                            </Badge>,
                            `共 ${r.total} 条 · 入库 ${r.stored} · 重复 ${r.duplicate}`,
                            (r.quarantined || 0) + (r.rejected || 0) > 0 ? (
                              <Badge tone="danger">
                                隔离 {r.quarantined} · 拒收 {r.rejected}
                              </Badge>
                            ) : (
                              <span className="muted">无异常</span>
                            ),
                            <ShortIdCopy value={r.request_id} />,
                            <Button onClick={() => setDetail(r)}>查看回执</Button>,
                          ]
                        : [
                            <span title={labelTime(r.occurred_at)}>{labelSecond(r.occurred_at)}</span>,
                            formatAdminActor(r.actor_name, r.actor_type, r.actor_id),
                            <>
                              <strong>{formatAuditAction(r.action)}</strong>
                              <div className="muted small">
                                {formatAuditResource(r.resource_type)}
                                {r.resource_label ? ` · ${r.resource_label}` : ''}
                              </div>
                            </>,
                            <Badge tone={r.result === 'SUCCESS' ? 'ok' : 'danger'}>
                              {auditResultNames[r.result] || r.result}
                            </Badge>,
                            <ShortIdCopy value={r.request_id} />,
                            <Button onClick={() => setDetail(r)}>查看详情</Button>,
                          ]
                  )}
                />
              )}
              {result.value.total === 0 && <Note>查询成功，没有匹配记录。</Note>}
              <PageNav result={result.value} params={params} route="audit" />
            </Panel>
          )}
        </>
      )}

      {detail && logs && <LogDialog record={detail} onClose={() => setDetail(null)} />}
      {detail && mode === 'audits' && (
        <AuditEventDialog
          record={detail}
          factoryNames={result.value?.factory_names}
          onClose={() => setDetail(null)}
        />
      )}
      {detail && diag && (
        <BatchReceiptDialog
          batch={detail}
          receiptsState={receipts}
          onClose={() => setDetail(null)}
        />
      )}
    </>
  );
}
