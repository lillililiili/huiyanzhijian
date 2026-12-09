import { labelTime } from '../../web/src/shared/api';
import { labelSecond } from '../../web/src/live/displayTime';
import { Badge } from '../../web/src/ui/Badge';
import { HashLink } from '../../web/src/ui/HashLink';
import { Note } from '../../web/src/ui/Note';
import {
  actorTypeNames,
  AdminReadDialog,
  formatAdminActor,
  formatHttpOutcome,
  levelNames,
  logEventNames,
  moduleNames,
  ShortIdCopy,
} from './adminLabels';
import './logs.css';

export function LogDialog({ record, onClose }: { record: any; onClose: () => void }) {
  const eventTitle = record.message || logEventNames[record.event] || '请求记录';
  const showDuration = record.duration_ms != null && (Boolean(record.status) || Number(record.duration_ms) > 0);
  return (
    <AdminReadDialog
      title="运行日志详情"
      subtitle={`${eventTitle} · ${labelSecond(record.occurred_at)} · ${formatHttpOutcome(record.status, record.code)}${showDuration ? ` (${record.duration_ms} ms)` : ''}`}
      onClose={onClose}
    >
      <LogDetail record={record} />
    </AdminReadDialog>
  );
}

const contextKeyNames: Record<string, string> = {
  task_id: '关联任务',
  device_id: '关联设备',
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
  process_name: '后台进程',
  record_count: '本批条数',
  failed_count: '失败次数',
  exit_code: '退出码',
  page: '查询页码',
  limit: '每页条数',
};

export function LogDetail({ record: r }: { record: any }) {
  const logMethod = r.method || r.context?.method;
  const logRoute = r.route || r.context?.route;
  const endpoint = logMethod || logRoute ? `${logMethod || ''} ${logRoute || ''}`.trim() : '后台内部事件';
  const contextEntries = Object.entries(r.context || {}).filter(
    ([k]) => !['task_ids_truncated', 'device_ids_truncated', 'data_environment', 'method', 'route'].includes(k)
  );
  const actorKindLabel = r.actor_kind ? actorTypeNames[r.actor_kind] || r.actor_kind : '';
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
          <div>
            <strong>{labelSecond(r.occurred_at)}</strong>
            <div className="muted small">精确至微秒：{labelTime(r.occurred_at)}</div>
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">调用接口 / 事件源</span>
          <div>
            <code>{endpoint}</code>
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">日志级别 / 功能模块</span>
          <div className="receipt-stat-strip">
            <Badge tone={r.level === 'ERROR' ? 'danger' : r.level === 'WARN' ? 'warn' : 'info'}>
              {levelNames[r.level] || r.level}
            </Badge>
            <span>{moduleNames[r.module] || r.module || '—'}</span>
          </div>
        </div>
        <div className="meta-item">
          <span className="muted small">操作人</span>
          <div>
            {actorDisplay}
            {actorKindLabel ? <span className="muted small">（{actorKindLabel}）</span> : null}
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
        <HashLink route={`audit?view=diagnostics&request_id=${q}`}>关联数据接收详情</HashLink>
      </div>

      {contextEntries.length > 0 && (
        <>
          <h3>关联业务对象摘要</h3>
          <div className="detail-grid">
            {contextEntries.map(([k, v]) => {
              const resolved = r.context_labels?.[k];
              return (
                <div key={k} className="meta-item">
                  <span className="muted small">{contextKeyNames[k] || k}</span>
                  <div>
                    {resolved ? (
                      <strong>{resolved}</strong>
                    ) : Array.isArray(v) ? (
                      v.map((item, idx) => (
                        <span key={idx} style={{ marginRight: 6 }}>
                          <ShortIdCopy value={String(item)} />
                        </span>
                      ))
                    ) : typeof v === 'string' ? (
                      <ShortIdCopy value={v} />
                    ) : (
                      String(v)
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <Note>业务标识取自本次请求上下文，仅用于定位；被拦截的请求不代表数据已入库。口令、令牌与原始采样均不记录。</Note>
        </>
      )}

      {r.error && (
        <>
          <h3>异常类型与代码位置</h3>
          <p>
            {r.error.type} · {r.error.code ? `错误代码 ${r.error.code}` : '无底层错误代码'}
          </p>
          <pre className="admin-json">
            {r.error.frames?.length ? r.error.frames.join('\n') : '当前异常没有可用代码位置'}
            {r.error.cause ? '\n上级原因：' + JSON.stringify(r.error.cause) : ''}
          </pre>
          <Note>已自动过滤可能包含敏感口令或客户数据的异常原文，仅保留安全文件名与行号供技术定位。</Note>
        </>
      )}

      <details className="tech-raw-details">
        <summary>展开技术排障原始记录（服务实例、调用节点与结构化报文）</summary>
        <div className="detail-grid" style={{ marginTop: 12 }}>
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
