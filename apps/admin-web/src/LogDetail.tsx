import { labelTime } from '../../web/src/shared/api';
import { labelSecond } from '../../web/src/live/displayTime';
import { Badge } from '../../web/src/ui/Badge';
import { HashLink } from '../../web/src/ui/HashLink';
import {
  actorTypeNames,
  AdminReadDialog,
  formatAdminActor,
  formatHttpOutcome,
  levelNames,
  logEventTitle,
  moduleNames,
  ShortIdCopy,
} from './adminLabels';
import './logs.css';

type LogDetailProps = { record: any; devices?: { id: string; name: string }[] };

export function LogDialog({ record, devices, onClose }: LogDetailProps & { onClose: () => void }) {
  const eventTitle = logEventTitle(record);
  const showDuration = record.duration_ms != null && (Boolean(record.status) || Number(record.duration_ms) > 0);
  return (
    <AdminReadDialog
      title="运行日志详情"
      subtitle={`${eventTitle} · ${formatHttpOutcome(record.status, record.code)}${showDuration ? ` · 耗时 ${record.duration_ms} ms` : ''}`}
      onClose={onClose}
    >
      <LogDetail record={record} devices={devices} />
    </AdminReadDialog>
  );
}

const contextKeyNames: Record<string, string> = {
  task_id: '关联任务',
  task_ids: '关联任务',
  device_id: '关联设备',
  device_ids: '关联设备',
  batch_id: '上报批次号',
  spool_id: '线缆盘',
  work_order_id: '工单',
  plan_id: '批量计划',
  recipe_version_id: '配方版本',
  connection_id: '设备连接会话',
  target_user_id: '目标账号',
  record_id: '测量记录',
  report_id: '质量报告',
  delivery_id: 'MES 投递单',
  record_count: '本批条数',
  failed_count: '失败次数',
  page: '查询页码',
  limit: '每页条数',
};

export function LogDetail({ record: r, devices = [] }: LogDetailProps) {
  function contextValue(key: string, value: string) {
    const device = key === 'device_ids' || key === 'device_id' ? devices.find(d => d.id === value) : undefined;
    return device?.name ? `${device.name}（${device.id}）` : <ShortIdCopy value={value} />;
  }
  const logMethod = r.method || r.context?.method;
  const logRoute = r.route || r.context?.route;
  const endpoint = logMethod || logRoute ? `${logMethod || ''} ${logRoute || ''}`.trim() : '后台内部事件';
  const contextEntries = Object.entries(r.context || {}).filter(
    ([k, value]) => Object.hasOwn(contextKeyNames, k) && value != null && (!Array.isArray(value) || value.length > 0)
  );
  const actorKindLabel = actorTypeNames[r.actor_kind];
  const actorDisplay =
    r.actor_name || r.actor_id
      ? formatAdminActor(r.actor_name, r.actor_kind, r.actor_id)
      : '历史未记录';
  const q = encodeURIComponent(r.request_id);

  return (
    <>
      <div className="receipt-overview-card">
        <div className="meta-item">
          <span className="muted small">发生时间</span>
          <strong>{labelSecond(r.occurred_at)}</strong>
        </div>
        <div className="meta-item">
          <span className="muted small">日志级别 / 功能模块</span>
          <div className="receipt-stat-strip">
            <Badge tone={r.level === 'ERROR' ? 'danger' : r.level === 'WARN' ? 'warn' : 'info'}>
              {levelNames[r.level] || '级别待核实'}
            </Badge>
            <span>{moduleNames[r.module] || '其他模块'}</span>
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">操作人</span>
          <div>
            {actorDisplay}
            {actorKindLabel && !actorDisplay.startsWith(actorKindLabel) && <span className="muted small">（{actorKindLabel}）</span>}
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">请求号 / 链路号</span>
          <div className="receipt-stat-strip">
            <ShortIdCopy value={r.request_id} alwaysCopy />
            {r.trace_id && <ShortIdCopy value={r.trace_id} />}
          </div>
        </div>
      </div>

      <div className="row">
        <HashLink route={`audit?view=logs&request_id=${q}`}>查看同请求日志</HashLink>
        {r.trace_id && (
          <HashLink route={`audit?view=logs&trace_id=${encodeURIComponent(r.trace_id)}`}>
            查看同链路日志
          </HashLink>
        )}
        <HashLink route={`audit?request_id=${q}`}>关联操作审计</HashLink>
        <HashLink route={`audit?view=diagnostics&request_id=${q}`}>查看关联数据接收记录</HashLink>
      </div>

      {contextEntries.length > 0 && (
        <>
          <h3>关联业务对象摘要</h3>
          <div className="detail-grid">
            {contextEntries.map(([k, v]) => {
              const resolved = r.context_labels?.[k];
              return (
                <div key={k} className="meta-item">
                  <span className="muted small">{contextKeyNames[k]}</span>
                  <div>
                    {resolved ? (
                      <strong>{resolved}</strong>
                    ) : Array.isArray(v) ? (
                      v.map((item, idx) => (
                        <span key={idx} style={{ marginRight: 6 }}>
                          {contextValue(k, String(item))}
                        </span>
                      ))
                    ) : typeof v === 'string' ? (
                      contextValue(k, v)
                    ) : (
                      String(v)
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <details className="tech-raw-details">
        <summary>原始记录（运维用）</summary>
        <div className="detail-grid" style={{ marginTop: 12 }}>
          <div className="meta-item">
            <span className="muted small">调用接口 / 事件源</span>
            <code>{endpoint}</code>
          </div>
          {Boolean(r.status) && (
            <div className="meta-item">
              <span className="muted small">响应状态码</span>
              <div>{r.status}</div>
            </div>
          )}
          <div className="meta-item">
            <span className="muted small">精确时间</span>
            <div>{labelTime(r.occurred_at)}</div>
          </div>
          <div className="meta-item">
            <span className="muted small">服务实例</span>
            <div>{r.service} / {r.instance || '历史未记录'}</div>
          </div>
          <div className="meta-item">
            <span className="muted small">调用节点（Span / 父节点）</span>
            <div>{r.span_id || '—'} / {r.parent_span_id || '—'}</div>
          </div>
        </div>
        <pre className="admin-json">{JSON.stringify(r, null, 2)}</pre>
      </details>
    </>
  );
}
