import {startVisiblePolling} from '../shared/refreshPolicy';
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { navigate } from "../app/hashRoute";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { DataTable } from "../ui/DataTable";
import { Drawer } from "../ui/Drawer";
import { Field } from "../ui/Field";
import { HashLink } from "../ui/HashLink";
import { Kpi } from "../ui/Kpi";
import { Modal } from "../ui/Modal";
import { Note } from "../ui/Note";
import { PageTitle } from "../ui/PageTitle";
import { Panel } from "../ui/Panel";
import { DefectExamples } from "./DefectExamples";
import { extractMeasurementCoreSpeed, formatMeasuredValue } from "./detectionDisplay";
import { formatDisplayUnit, formatMeter, minDecimalsForUnit, precisionHoverTitle } from "../shared/numericFormat";
import { ShortIdCopy, shortIdText } from "./ShortIdCopy";
import { DateTimeField, ScopedOptions } from "./UxFields";
import {
  deviceDisplayLabel,
  labelSecond,
  labelTime,
  names,
  reasonDisplayLabel,
  ruleText,
  type ApiClient,
  type Measurement,
  type Page,
  type Person,
  type Task,
  type Workspace
} from "./api";
import {
  ALARM_LIFECYCLE_STAGES,
  actionNames,
  completedStageCount,
  formatAlarmActor,
  formatAlarmOpinion,
  formatAlarmState,
  getPendingLifecycleStages,
  handlingStateMeta,
  severityMeta,
  type AlarmAggregateResult,
  type AlarmDetail,
  type AlarmItem,
  type AlarmListResponse
} from "./alarmTypes";
import { enabledMetricNames, isAllMetricsEnabled, isDeviceMetricEnabled, isMetricEnabled } from "../shared/metricScope";
import "./alarms.css";

const FILTERS = ["metric_code", "task_id", "spool_id", "device_id", "from", "to"] as const;

function taskIdOf(record: Measurement) {
  return record.raw_payload.task_id || record.task_id || record.business_context?.task_id || "";
}

function measurementUrl(params: URLSearchParams, limit: number) {
  const query = new URLSearchParams({ quality: "FAIL", order: "desc", limit: String(limit) });
  for (const key of FILTERS) if (params.get(key)) query.set(key, params.get(key)!);
  return `/measurements?${query.toString()}`;
}

function formatAlarmPosition(start?: string | null, end?: string | null): string {
  if (start == null || end == null) return "无位置数据";
  const s = Number(start);
  const e = Number(end);
  if (Number.isFinite(s) && Number.isFinite(e) && s === e) {
    return `${formatMeter(start, 2)} m 处`;
  }
  return `${formatMeter(start, 2)} m ~ ${formatMeter(end, 2)} m`;
}

export function AnomalyRecords({ api, data, params, user }: { api: ApiClient; data: Workspace; params: URLSearchParams; user?: Person }) {
  const canWriteAlarms = !user || user.permissions.includes("alarms:write");
  // 视图切换：'alarms' 为工业级报警工作台（默认），'raw_fails' 为底层原始超限测点
  const [activeTab, setActiveTab] = useState<"alarms" | "raw_fails">(() => params.get("tab") === "raw_fails" ? "raw_fails" : "alarms");
  const urlTab = params.get("tab") === "raw_fails" ? "raw_fails" : "alarms";
  useEffect(() => { setActiveTab(urlTab); }, [urlTab]);
  const [rawFailTotal, setRawFailTotal] = useState<number | undefined>();

  // ===================== M05 工业级报警工作台状态 =====================
  const [alarms, setAlarms] = useState<AlarmItem[]>([]);
  const [alarmKpis, setAlarmKpis] = useState<{ pending: number; processing: number; handled: number; reviewed: number }>({
    pending: 0,
    processing: 0,
    handled: 0,
    reviewed: 0
  });
  const [alarmLoading, setAlarmLoading] = useState(false);
  const [alarmError, setAlarmError] = useState("");
  const [alarmReload, setAlarmReload] = useState(0);
  const [aggregating, setAggregating] = useState(false);
  const [aggregateMsg, setAggregateMsg] = useState("");

  // 详情与流转弹窗
  const [selectedAlarm, setSelectedAlarm] = useState<AlarmItem | null>(null);
  const [alarmDetail, setAlarmDetail] = useState<AlarmDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [handleModalAlarm, setHandleModalAlarm] = useState<AlarmItem | null>(null);
  const [reviewModalAlarm, setReviewModalAlarm] = useState<AlarmItem | null>(null);
  const [reviewApproved, setReviewApproved] = useState(true);

  // 报警筛选器状态
  const [alarmFilterState, setAlarmFilterState] = useState<string>(params.get("handling_state") || "");
  const [alarmFilterSeverity, setAlarmFilterSeverity] = useState<string>(params.get("severity") || "");
  const [alarmFilterMetric, setAlarmFilterMetric] = useState<string>(params.get("metric_code") || "");
  const [alarmFilterDevice, setAlarmFilterDevice] = useState<string>(params.get("device_id") || "");
  const [alarmFilterLifecycle, setAlarmFilterLifecycle] = useState<string>(params.get("lifecycle") || "");

  // ===================== 原始超限测点状态（向后兼容保留） =====================
  const requestedLimit = Number(params.get("limit") || "25");
  const limit = [25, 50, 100].includes(requestedLimit) ? requestedLimit : 25;
  const url = measurementUrl(params, limit);
  const [pages, setPages] = useState<Page<Measurement>[]>([]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(!params.get("from")&&!params.get("to"));
  const alarmPending=useRef<AbortController|null>(null);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<Measurement | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const firstRequest = useRef<AbortController | null>(null);
  const pageIndex = useRef(0);
  const page = pages[index];
  const rows = page?.items || [];
  const total = page?.total;
  const queryAsOf = page?.as_of;

  useEffect(() => { pageIndex.current = index; }, [index]);

  useEffect(() => {
    const controller = new AbortController();
    api.request<Page<Measurement>>(measurementUrl(params, 1), undefined, {}, controller.signal)
      .then(res => { if (!controller.signal.aborted && typeof res?.total === "number") setRawFailTotal(res.total); })
      .catch(() => {});
    return () => controller.abort();
  }, [api, url, alarmReload, reload]);

  // ===================== 加载 M05 工业级报警列表 =====================
  const loadAlarms = useCallback(async () => {
    if(alarmPending.current)return;const controller=new AbortController();alarmPending.current=controller;
    setAlarmLoading(true);
    setAlarmError("");
    try {
      const q = new URLSearchParams({ limit: "50" });
      if (alarmFilterState) q.set("handling_state", alarmFilterState);
      if (alarmFilterSeverity) q.set("severity", alarmFilterSeverity);
      if (alarmFilterMetric) q.set("metric_code", alarmFilterMetric);
      if (alarmFilterDevice) q.set("device_id", alarmFilterDevice);
      if (alarmFilterLifecycle) q.set("lifecycle", alarmFilterLifecycle);

      // 查询当前筛选下的报警
      const res = await api.request<AlarmListResponse>(`/alarms?${q.toString()}`,undefined,{},controller.signal);
      if(controller.signal.aborted)return;
      setAlarms((res.items || []).filter(a => isMetricEnabled(a.metric_code)));

      // 统计各状态的报警数
      try {
        const allRes = await api.request<AlarmListResponse>("/alarms?limit=100",undefined,{},controller.signal);
        if(controller.signal.aborted)return;
        const allItems = (allRes.items || []).filter(a => isMetricEnabled(a.metric_code));
        setAlarmKpis({
          pending: allItems.filter(a => a.handling_state === "PENDING").length,
          processing: allItems.filter(a => a.handling_state === "PROCESSING").length,
          handled: allItems.filter(a => a.handling_state === "HANDLED").length,
          reviewed: allItems.filter(a => a.handling_state === "REVIEWED").length
        });
      } catch {
        // KPI 查询忽略降级
      }
    } catch (cause) {
      if(!controller.signal.aborted)setAlarmError(cause instanceof Error ? cause.message : "获取报警列表失败");
    } finally {
      if(alarmPending.current===controller){alarmPending.current=null;setAlarmLoading(false);}
    }
  }, [api, alarmFilterState, alarmFilterSeverity, alarmFilterMetric, alarmFilterDevice, alarmFilterLifecycle]);

  useEffect(() => {
    if(activeTab==="alarms")void loadAlarms();
    return()=>{alarmPending.current?.abort();alarmPending.current=null;};
  }, [loadAlarms, alarmReload,activeTab]);

  // Only the visible latest alarm workspace refreshes; never interrupt handling or history.
  useEffect(() => {
    if (!autoRefresh||activeTab!=="alarms"||selectedAlarm||handleModalAlarm||reviewModalAlarm||alarmFilterState==='REVIEWED'||alarmFilterLifecycle==='CLOSED') return;
    return startVisiblePolling(loadAlarms,5000);
  }, [autoRefresh,activeTab,selectedAlarm,handleModalAlarm,reviewModalAlarm,alarmFilterState,alarmFilterLifecycle,loadAlarms]);

  // 加载单条报警详情与审计时间线
  const loadAlarmDetail = useCallback(async (alarmId: string) => {
    setDetailLoading(true);
    try {
      const detail = await api.request<AlarmDetail>(`/alarms/${encodeURIComponent(alarmId)}`);
      setAlarmDetail(detail);
      if (detail?.handling_state) {
        setSelectedAlarm(prev => (prev && prev.id === detail.id ? { ...prev, ...detail } : prev));
      }
    } catch {
      setAlarmDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, [api]);

  function openAlarmDetail(alarm: AlarmItem) {
    setSelectedAlarm(alarm);
    setAlarmDetail(null);
    void loadAlarmDetail(alarm.id);
  }

  // ===================== 报警四阶流转动作 =====================
  // 1. 操作员确认 (Ack)
  async function handleAck(alarm: AlarmItem) {
    try {
      const res = await api.request< Partial<AlarmItem> >(`/alarms/${encodeURIComponent(alarm.id)}:ack`, {});
      setAggregateMsg(`已确认报警 ${shortIdText(alarm.id)}，状态流转为处置中`);
      setSelectedAlarm(prev => (prev && prev.id === alarm.id ? { ...prev, ...res, handling_state: res?.handling_state || "PROCESSING" } : prev));
      setAlarmReload(v => v + 1);
      if (selectedAlarm?.id === alarm.id) await loadAlarmDetail(alarm.id);
    } catch (cause) {
      alert(cause instanceof Error ? cause.message : "确认操作失败");
    }
  }

  // 2. 登记处置整改意见 (Handle)
  async function submitHandle(formData: FormData) {
    if (!handleModalAlarm) return;
    const targetId = handleModalAlarm.id;
    const opinion = String(formData.get("opinion") || "").trim();
    const actionPlan = String(formData.get("action_plan") || "").trim();

    if (!opinion) {
      throw new Error("请填写具体的处置意见说明");
    }

    await api.request(`/alarms/${encodeURIComponent(targetId)}:handle`, {
      opinion,
      action_plan: actionPlan || undefined
    });

    setAggregateMsg(`报警 ${shortIdText(targetId)} 处置登记完成，已进入待主管复核`);
    setHandleModalAlarm(null);
    setSelectedAlarm(prev => (prev && prev.id === targetId ? { ...prev, handling_state: "HANDLED" } : prev));
    setAlarmReload(v => v + 1);
    if (selectedAlarm?.id === targetId) await loadAlarmDetail(targetId);
  }

  // 3. 主管复核审批 (Review)
  async function submitReview(formData: FormData) {
    if (!reviewModalAlarm) return;
    const targetId = reviewModalAlarm.id;
    const opinion = String(formData.get("opinion") || "").trim();
    if (!opinion) {
      throw new Error("请填写复核意见说明");
    }

    await api.request(`/alarms/${encodeURIComponent(targetId)}:review`, {
      approved: reviewApproved,
      opinion
    });

    setAggregateMsg(`报警 ${shortIdText(targetId)} 复核完成（结论：${reviewApproved ? "复核通过结案" : "驳回重提"}）`);
    setReviewModalAlarm(null);
    setSelectedAlarm(prev => (prev && prev.id === targetId ? {
      ...prev,
      handling_state: reviewApproved ? "REVIEWED" : "PROCESSING",
      lifecycle: reviewApproved ? "RECOVERED" : prev.lifecycle
    } : prev));
    setAlarmReload(v => v + 1);
    if (selectedAlarm?.id === targetId) await loadAlarmDetail(targetId);
  }

  // 4. 手动触发超限点合并
  async function handleAggregate() {
    setAggregating(true);
    setAggregateMsg("");
    try {
      const res = await api.request<AlarmAggregateResult>("/alarms:aggregate", {});
      setAggregateMsg(`超限报警合并完成：已分析 ${res.total_fail_points} 个超限测点，新建 ${res.created_alarms} 个报警，更新 ${res.updated_alarms} 个报警`);
      setAlarmReload(v => v + 1);
    } catch (cause) {
      alert(cause instanceof Error ? cause.message : "触发报警聚合失败");
    } finally {
      setAggregating(false);
    }
  }

  // ===================== 原始超限测点加载逻辑 =====================
  const loadFirstPage = useCallback(async () => {
    if (inFlight.current) return;
    const controller = new AbortController();
    firstRequest.current = controller;
    inFlight.current = true;
    const currentGeneration = generation.current;
    setBusy(true);
    setError("");
    try {
      const result = await api.request<Page<Measurement>>(url, undefined, {}, controller.signal);
      if (currentGeneration === generation.current) {
        setPages([result]);
        setIndex(0);
        pageIndex.current = 0;
      }
    } catch (cause) {
      if (currentGeneration === generation.current && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : "异常记录查询失败");
    } finally {
      if (firstRequest.current === controller) {
        firstRequest.current = null;
        inFlight.current = false;
        if (currentGeneration === generation.current) setBusy(false);
      }
    }
  }, [api, url]);

  useEffect(() => {
    if (activeTab !== "raw_fails") return;
    generation.current++;
    firstRequest.current?.abort();
    firstRequest.current = null;
    inFlight.current = false;
    setPages([]);
    setIndex(0);
    pageIndex.current = 0;
    setSelected(null);
    void loadFirstPage();
    return () => {
      generation.current++;
      firstRequest.current?.abort();
      firstRequest.current = null;
      inFlight.current = false;
    };
  }, [activeTab, loadFirstPage, reload]);

  useEffect(()=>{
    if(!autoRefresh||activeTab!=="raw_fails"||index!==0||selected||params.get('from')||params.get('to'))return;
    return startVisiblePolling(loadFirstPage,5000);
  },[autoRefresh,activeTab,index,selected,params,loadFirstPage]);

  async function nextPage() {
    const current = pages[index];
    if (!current?.has_more || !current.next_cursor || busy) return;
    const followingIndex = index + 1;
    if (pages[followingIndex]) {
      setIndex(followingIndex);
      pageIndex.current = followingIndex;
      return;
    }
    const currentGeneration = generation.current;
    setBusy(true);
    setError("");
    try {
      const result = await api.request<Page<Measurement>>(`${url}&cursor=${encodeURIComponent(current.next_cursor)}`);
      if (currentGeneration === generation.current) {
        setPages(previous => [...previous.slice(0, followingIndex), result]);
        setIndex(followingIndex);
        pageIndex.current = followingIndex;
      }
    } catch (cause) {
      if (currentGeneration === generation.current) setError(cause instanceof Error ? cause.message : "下一页查询失败");
    } finally {
      if (currentGeneration === generation.current) setBusy(false);
    }
  }

  function submitFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = new URLSearchParams();
    query.set("tab", "raw_fails");
    new FormData(event.currentTarget).forEach((value, key) => {
      if (String(value)) query.set(key, String(value));
    });
    navigate(`alarms?${query.toString()}`);
  }

  const affectedTaskCount = new Set(rows.map(taskIdOf).filter(Boolean)).size;
  const selectedTaskId = selected ? taskIdOf(selected) : "";
  const selectedTask = selectedTaskId ? data.tasks.find(task => task.id === selectedTaskId) : undefined;
  const currentParams = new URLSearchParams(params);
  if (activeTab === "raw_fails") currentParams.set("tab", "raw_fails");
  else currentParams.delete("tab");
  const currentRoute = currentParams.toString() ? `alarms?${currentParams.toString()}` : "alarms";
  const hasAlarmFilters = Boolean(alarmFilterState || alarmFilterSeverity || alarmFilterMetric || alarmFilterDevice || alarmFilterLifecycle);
  const hasRawFilters = FILTERS.some(key => Boolean(params.get(key))) || params.get("limit") === "50" || params.get("limit") === "100";
  const totalPages = typeof total === "number" ? Math.max(1, Math.ceil(total / limit)) : null;

  return (
    <>
      <PageTitle
        title="报警事件"
        subtitle="超限缺陷区段自动合并，支持操作员确认、处置登记与主管复核闭环管理"
        actions={
          <>
            <Button disabled={alarmLoading || busy} onClick={() => { setAlarmReload(v => v + 1); setReload(v => v + 1); }}>
              刷新最新
            </Button>
            <Button onClick={() => setAutoRefresh(v => !v)}>
              {autoRefresh ? "暂停自动刷新" : "开启自动刷新"}
            </Button>
            {activeTab === "alarms" && canWriteAlarms && (
              <Button primary disabled={aggregating} onClick={() => void handleAggregate()}>
                {aggregating ? "正在合并..." : "重新合并报警"}
              </Button>
            )}
          </>
        }
      />

      {aggregateMsg && (
        <Note tone="green">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <span>{aggregateMsg}</span>
            <button className="btn" type="button" onClick={() => setAggregateMsg("")} style={{ padding: "2px 8px" }}>关闭</button>
          </div>
        </Note>
      )}

      {/* 视图切换 Tabs */}
      <div className="alarms-workbench-tabs">
        <button
          type="button"
          className={activeTab === "alarms" ? "active" : ""}
          onClick={() => setActiveTab("alarms")}
        >
          报警事件（{alarms.length}）
        </button>
        <button
          type="button"
          className={activeTab === "raw_fails" ? "active" : ""}
          onClick={() => setActiveTab("raw_fails")}
        >
          超限采样明细{typeof total === "number" ? `（${total}）` : typeof rawFailTotal === "number" ? `（${rawFailTotal}）` : ""}
        </button>
      </div>

      {activeTab === "alarms" ? (
        // ======================== TAB 1: 工业级报警工作台 ========================
        <>
          <div className="alarm-kpis">
            <Kpi
              label="待确认响应"
              value={alarmKpis.pending}
              note="新触发的缺陷报警，操作员需优先响应"
              icon="alert-triangle"
              tone={alarmKpis.pending > 0 ? "red" : "neutral"}
            />
            <Kpi
              label="正在排查处置"
              value={alarmKpis.processing}
              note="已确认看到，正在现场排查并登记方案"
              icon="activity"
              tone={alarmKpis.processing > 0 ? "amber" : "neutral"}
            />
            <Kpi
              label="待主管复核"
              value={alarmKpis.handled}
              note="已提交纠正措施，等待质量主管审批结案"
              icon="clock"
              tone={alarmKpis.handled > 0 ? "blue" : "neutral"}
            />
            <Kpi
              label="已复核结案"
              value={alarmKpis.reviewed}
              note="已完整闭环并归档的报警事件"
              icon="check"
              tone="green"
            />
          </div>

          {(() => {
            const alarmMetricOptions = Object.entries(enabledMetricNames()).filter(([code]) => code !== "SHEATH_THICKNESS" || isMetricEnabled("SHEATH_THICKNESS"));
            const alarmDeviceOptions = data.catalog.device.filter(d => isDeviceMetricEnabled(d.metric_code));
            const showAlarmMetric = isAllMetricsEnabled() || alarmMetricOptions.length > 1 || Boolean(alarmFilterMetric);
            const showAlarmDevice = isAllMetricsEnabled() || alarmDeviceOptions.length > 1 || Boolean(alarmFilterDevice);
            return (
              <div className="filters">
                <Field label="处理状态">
                  <select value={alarmFilterState} onChange={e => setAlarmFilterState(e.target.value)}>
                    <option value="">全部状态</option>
                    <option value="PENDING">待确认</option>
                    <option value="PROCESSING">处置中</option>
                    <option value="HANDLED">待主管复核</option>
                    <option value="REVIEWED">已结案</option>
                  </select>
                </Field>
                <Field label="严重级别">
                  <select value={alarmFilterSeverity} onChange={e => setAlarmFilterSeverity(e.target.value)}>
                    <option value="">全部严重度</option>
                    <option value="CRITICAL">严重缺陷</option>
                    <option value="FATAL">致命超标</option>
                    <option value="WARN">超限警告</option>
                    <option value="INFO">工艺提示</option>
                  </select>
                </Field>
                {showAlarmMetric && (
                  <Field label="检测项目">
                    <select value={alarmFilterMetric} onChange={e => setAlarmFilterMetric(e.target.value)}>
                      <option value="">全部检测项</option>
                      {alarmMetricOptions.map(([code, label]) => (
                        <option key={code} value={code}>{label}</option>
                      ))}
                    </select>
                  </Field>
                )}
                {showAlarmDevice && (
                  <Field label="监控设备">
                    <select name="device_id" value={alarmFilterDevice} onChange={e => setAlarmFilterDevice(e.target.value)}>
                      <option value="">全部设备</option>
                      {alarmDeviceOptions.map(d => (
                        <option key={d.id} value={d.id}>{deviceDisplayLabel(data, d.id)} · {names[d.metric_code] || d.metric_code}</option>
                      ))}
                    </select>
                  </Field>
                )}
                <Field label="生命周期">
                  <select value={alarmFilterLifecycle} onChange={e => setAlarmFilterLifecycle(e.target.value)}>
                    <option value="">全部生命周期</option>
                    <option value="ACTIVE">活动中</option>
                    <option value="RECOVERED">已自动恢复</option>
                  </select>
                </Field>
                <div className="row">
                  <Button
                    disabled={!hasAlarmFilters}
                    onClick={() => {
                      setAlarmFilterState("");
                      setAlarmFilterSeverity("");
                      setAlarmFilterMetric("");
                      setAlarmFilterDevice("");
                      setAlarmFilterLifecycle("");
                    }}
                  >
                    重置筛选
                  </Button>
                </div>
              </div>
            );
          })()}

          {alarmError && <Note tone="red"><span role="alert">报警查询失败：{alarmError}</span></Note>}

          <Panel
            core
            table
            title="报警事件列表"
            tools={<span className="muted small">{autoRefresh ? "每5秒后台轮询" : "自动刷新已暂停"}</span>}
          >
            {alarmLoading && !alarms.length && <Note>正在加载报警事件…</Note>}
            {!alarmLoading && !alarms.length && !alarmError && (
              <Note tone="green">当前筛选条件下暂无超限报警事件，产线运行平稳。</Note>
            )}
            {alarms.length > 0 && (
              <DataTable
                className="alarm-workbench-table"
                headers={["报警编号 / 级别", "检测项目 / 监控设备", "缺陷区段 / 超限峰值", "工单 / 盘号 / 任务", "处理状态 / 生命周期", "触发时间 / 确认人", "闭环操作"]}
                rows={alarms.map(alarm => {
                  const sMeta = severityMeta[alarm.severity] || { label: alarm.severity, tone: "neutral" };
                  const hMeta = handlingStateMeta[alarm.handling_state] || { label: alarm.handling_state, tone: "neutral", desc: "" };
                  const validTaskId = alarm.task_id && alarm.task_id !== "UNKNOWN" ? alarm.task_id : null;
                  const task = validTaskId ? data.tasks.find(t => t.id === validTaskId) : undefined;
                  const spool = data.spools.find(s => s.id === alarm.spool_id);
                  const order = data.orders.find(o => o.id === alarm.work_order_id);

                  const spoolCode = spool?.spool_code || task?.context_snapshot?.spool_code || "—";
                  const orderCode = order?.external_code || task?.context_snapshot?.external_code || "—";
                  const taskCode = task?.task_code || (validTaskId ? validTaskId.slice(0, 8) : "未关联");

                  return [
                    <div key="id">
                      <ShortIdCopy value={alarm.id} />
                      <div className="alarm-badge-group" style={{ marginTop: "3px" }}>
                        <Badge tone={sMeta.tone}>{sMeta.label}</Badge>
                      </div>
                    </div>,
                    <div key="metric">
                      <strong>{names[alarm.metric_code] || alarm.metric_code}</strong>
                      <div className="small muted">{deviceDisplayLabel(data, alarm.device_id)}</div>
                    </div>,
                    <div key="section">
                      <span className="alarm-pos-tag">
                        {formatAlarmPosition(alarm.start_position_m, alarm.end_position_m)}
                      </span>
                      <div className="small muted" style={{ marginTop: "2px" }}>
                        共包含 {alarm.sample_count} 个超限测点
                      </div>
                      <div className="alarm-peak-val" style={{ marginTop: "2px", whiteSpace: "nowrap" }}>
                        峰值: {formatMeasuredValue(alarm.peak_value, minDecimalsForUnit(alarm.unit))} {formatDisplayUnit(alarm.unit)}
                      </div>
                    </div>,
                    <div key="context">
                      <div>盘: {spoolCode}</div>
                      <div className="small muted">单: {orderCode}</div>
                      <div className="small">
                        {validTaskId ? (
                          <HashLink route={`task?id=${encodeURIComponent(validTaskId)}&back=${encodeURIComponent(currentRoute)}`}>
                            {taskCode}
                          </HashLink>
                        ) : "—"}
                      </div>
                    </div>,
                    <div key="state">
                      <Badge tone={hMeta.tone}>{hMeta.label}</Badge>
                      <div style={{ marginTop: "4px" }}>
                        <Badge tone={alarm.lifecycle === "ACTIVE" ? "red" : "green"}>
                          {alarm.lifecycle === "ACTIVE" ? "活动中" : "已恢复"}
                        </Badge>
                      </div>
                    </div>,
                    <div key="time">
                      <div title={labelTime(alarm.triggered_at)}>{labelSecond(alarm.triggered_at)}</div>
                      <div className="small muted">
                        {alarm.acknowledged_by ? `确认人: ${formatAlarmActor(alarm.acknowledged_by)}` : "尚未确认"}
                      </div>
                    </div>,
                    <div key="actions" className="alarm-actions-cell">
                      {canWriteAlarms && alarm.handling_state === "PENDING" && (
                        <Button primary onClick={() => void handleAck(alarm)}>
                          一键确认
                        </Button>
                      )}
                      {canWriteAlarms && alarm.handling_state === "PROCESSING" && (
                        <Button primary onClick={() => setHandleModalAlarm(alarm)}>
                          登记处置
                        </Button>
                      )}
                      {canWriteAlarms && alarm.handling_state === "HANDLED" && (
                        <Button primary onClick={() => { setReviewModalAlarm(alarm); setReviewApproved(true); }}>
                          主管复核
                        </Button>
                      )}
                      <Button onClick={() => openAlarmDetail(alarm)}>
                        轨迹详情
                      </Button>
                    </div>
                  ];
                })}
              />
            )}
          </Panel>

          {/* 报警详情与审计时间线抽屉 */}
          {(() => {
            const activeAlarm = alarmDetail && selectedAlarm && alarmDetail.id === selectedAlarm.id ? alarmDetail : selectedAlarm;
            const activeTaskId = activeAlarm?.task_id && activeAlarm.task_id !== "UNKNOWN" ? activeAlarm.task_id : null;
            const activeTask = activeTaskId ? data.tasks.find(t => t.id === activeTaskId) : undefined;
            const activeSpool = activeAlarm ? data.spools.find(s => s.id === activeAlarm.spool_id) : undefined;
            const activeOrder = activeAlarm ? data.orders.find(o => o.id === activeAlarm.work_order_id) : undefined;
            const activeSpoolCode = activeSpool?.spool_code || activeTask?.context_snapshot?.spool_code || "—";
            const activeOrderCode = activeOrder?.external_code || activeTask?.context_snapshot?.external_code || "—";
            const activeTaskCode = activeTask?.task_code || (activeTaskId ? activeTaskId.slice(0, 8) : null);
            const doneSteps = activeAlarm ? completedStageCount(activeAlarm.handling_state) : 0;
            const pendingStages = activeAlarm ? getPendingLifecycleStages(activeAlarm.handling_state) : [];
            const occurredActions = alarmDetail && activeAlarm && alarmDetail.id === activeAlarm.id ? (alarmDetail.actions || []) : [];

            return (
              <Drawer title={activeAlarm ? `报警事件详情 · ${shortIdText(activeAlarm.id)}` : "报警事件详情"} open={!!activeAlarm} onClose={() => { setSelectedAlarm(null); setAlarmDetail(null); }}>
                {activeAlarm && (
                  <>
                    <div className="measurement-drawer-head">
                      <div className="row" style={{ gap: "6px", flexWrap: "wrap" }}>
                        <Badge tone={severityMeta[activeAlarm.severity]?.tone || "neutral"}>
                          {severityMeta[activeAlarm.severity]?.label || activeAlarm.severity}
                        </Badge>
                        <Badge tone={handlingStateMeta[activeAlarm.handling_state]?.tone || "neutral"}>
                          {handlingStateMeta[activeAlarm.handling_state]?.label || activeAlarm.handling_state}
                        </Badge>
                        <Badge tone={activeAlarm.lifecycle === "ACTIVE" ? "red" : "green"}>
                          {activeAlarm.lifecycle === "ACTIVE" ? "活动中" : "已自动恢复"}
                        </Badge>
                      </div>
                      <div className="row" style={{ gap: "8px", flexWrap: "wrap" }}>
                        {canWriteAlarms && activeAlarm.handling_state === "PENDING" && (
                          <Button primary onClick={() => void handleAck(activeAlarm)}>
                            一键确认报警
                          </Button>
                        )}
                        {canWriteAlarms && activeAlarm.handling_state === "PROCESSING" && (
                          <Button primary onClick={() => setHandleModalAlarm(activeAlarm)}>
                            登记处置方案
                          </Button>
                        )}
                        {canWriteAlarms && activeAlarm.handling_state === "HANDLED" && (
                          <Button primary onClick={() => { setReviewModalAlarm(activeAlarm); setReviewApproved(true); }}>
                            主管复核审批
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="measurement-drawer-meta">
                      <div className="meta-item">
                        <span className="muted small">报警编号 / 设备</span>
                        <div>
                          <ShortIdCopy value={activeAlarm.id} /> · {deviceDisplayLabel(data, activeAlarm.device_id)}
                        </div>
                      </div>
                      <div className="meta-item">
                        <span className="muted small">缺陷区段 / 超限峰值</span>
                        <div>
                          <strong>{formatAlarmPosition(activeAlarm.start_position_m, activeAlarm.end_position_m)}</strong>
                          {" · "}{activeAlarm.sample_count} 点 · <strong className="text-red">{formatMeasuredValue(activeAlarm.peak_value, minDecimalsForUnit(activeAlarm.unit))} {formatDisplayUnit(activeAlarm.unit)}</strong>
                        </div>
                      </div>
                      <div className="meta-item">
                        <span className="muted small">关联追溯</span>
                        <div>
                          {activeSpoolCode}{activeOrderCode !== "—" ? ` · ${activeOrderCode}` : ""} · {activeTaskId ? <HashLink route={`task?id=${encodeURIComponent(activeTaskId)}&back=${encodeURIComponent(currentRoute)}`}>{activeTaskCode}</HashLink> : "未关联任务"}
                          {activeTaskId && (
                            <>
                              {" · "}
                              <HashLink route={`history?task_id=${encodeURIComponent(activeTaskId)}&quality=FAIL&return_to=${encodeURIComponent(currentRoute)}`}>
                                查看超限测点
                              </HashLink>
                            </>
                          )}
                        </div>
                      </div>
                      {activeAlarm.acknowledged_at && (
                        <div className="meta-item">
                          <span className="muted small">确认时间 / 确认人</span>
                          <div title={labelTime(activeAlarm.acknowledged_at)}>
                            {labelSecond(activeAlarm.acknowledged_at)}（{formatAlarmActor(activeAlarm.acknowledged_by, null, activeAlarm.device_id)}）
                          </div>
                        </div>
                      )}
                      {activeAlarm.recovered_at && (
                        <div className="meta-item">
                          <span className="muted small">自动恢复时间</span>
                          <div title={labelTime(activeAlarm.recovered_at)}>{labelSecond(activeAlarm.recovered_at)}</div>
                        </div>
                      )}
                    </div>

                    <h4 style={{ marginTop: "4px", marginBottom: "0" }}>报警处置生命周期轨迹（时间线）</h4>

                    {/* 四阶闭环进度总览条 */}
                    <div className="alarm-stepper" aria-label="报警四阶闭环进度">
                      {ALARM_LIFECYCLE_STAGES.map((stage, idx) => {
                        const isDone = idx < doneSteps;
                        const isCurrent = idx === doneSteps && activeAlarm.handling_state !== "REVIEWED";
                        const stateClass = isDone ? "is-done" : isCurrent ? "is-current" : "is-upcoming";
                        return (
                          <div key={stage.key} className={`alarm-step ${stateClass}`}>
                            <div className="alarm-step-dot">{isDone ? "✓" : stage.step}</div>
                            <div className="alarm-step-body">
                              <div className="alarm-step-title">{stage.title}</div>
                              <div className="alarm-step-status">
                                {isDone ? "已完成" : isCurrent ? "当前待办" : "待流转"}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {detailLoading && !occurredActions.length && <Note>正在读取报警审计时间线…</Note>}

                    {(!detailLoading || occurredActions.length > 0) && (
                      <div className="alarm-timeline">
                        {occurredActions.map((action, idx) => {
                          const isRejectedReview = action.action === "REVIEW" && action.to_state === "PROCESSING";
                          const actionTitle = isRejectedReview ? "主管驳回重办" : (actionNames[action.action] || action.action);
                          const fromLabel = action.action === "TRIGGER" && (!action.from_state || action.from_state === "PENDING")
                            ? "监测触发"
                            : formatAlarmState(action.from_state);
                          const toLabel = formatAlarmState(action.to_state);
                          const leadsToPending = idx === occurredActions.length - 1 && pendingStages.length > 0;

                          return (
                            <div
                              key={action.id}
                              className={`timeline-item is-occurred ${isRejectedReview ? "REVIEW_REJECTED" : action.action}${leadsToPending ? " leads-to-pending" : ""}`}
                            >
                              <div className="timeline-header">
                                <span>
                                  <span className="timeline-stage-tag done">已记录</span>
                                  {actionTitle} · {formatAlarmActor(action.actor_name, action.actor_id)}
                                </span>
                                <span className="timeline-time" title={labelTime(action.occurred_at)}>{labelSecond(action.occurred_at)}</span>
                              </div>
                              <div className="timeline-flow">
                                <span>状态流转：</span>
                                <span className="badge gray">{fromLabel}</span>
                                <span>&rarr;</span>
                                <span className={`badge ${action.to_state === "REVIEWED" ? "green" : action.to_state === "HANDLED" ? "blue" : action.to_state === "PROCESSING" ? "amber" : "red"}`}>{toLabel}</span>
                              </div>
                              {action.opinion && (
                                <div className="timeline-opinion">
                                  {formatAlarmOpinion(action.opinion)}
                                </div>
                              )}
                              {action.evidence_refs && action.evidence_refs.length > 0 && (
                                <div className="timeline-evidence">
                                  {action.evidence_refs.map((ref, refIdx) => (
                                    <a key={refIdx} href={ref.url} target="_blank" rel="noopener noreferrer">
                                      &#128206; {ref.name}
                                    </a>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {pendingStages.map(stage => (
                          <div
                            key={`pending-${stage.key}`}
                            className={`timeline-item is-pending ${stage.isCurrent ? "is-current-stage" : "is-upcoming-stage"}`}
                          >
                            <div className="timeline-header">
                              <span>
                                <span className={`timeline-stage-tag ${stage.isCurrent ? "current" : "upcoming"}`}>
                                  {stage.isCurrent ? "当前待办" : "后续环节"}
                                </span>
                                {stage.title} · {stage.role}
                              </span>
                              <span className="timeline-time">{stage.isCurrent ? "等待处理" : "尚未到达"}</span>
                            </div>
                            <div className="timeline-flow">
                              <span>预计流转：</span>
                              <span className="badge muted-badge">{formatAlarmState(stage.fromState)}</span>
                              <span>&rarr;</span>
                              <span className="badge muted-badge">{formatAlarmState(stage.toState)}</span>
                            </div>
                            <div className="timeline-pending-desc">
                              {stage.pendingDesc}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </Drawer>
            );
          })()}

          {/* 登记处置弹窗（置于抽屉之后，确保抽屉内打开时层级在最上方） */}
          <Modal
            title={handleModalAlarm ? `登记报警处置意见与整改方案 · ${shortIdText(handleModalAlarm.id)}` : "登记报警处置意见与整改方案"}
            open={!!handleModalAlarm}
            submitLabel="提交处置方案"
            onClose={() => setHandleModalAlarm(null)}
            onSubmit={submitHandle}
          >
            {handleModalAlarm && (
              <>
                <div className="detail-grid" style={{ marginBottom: "12px" }}>
                  <div className="meta-item"><span className="muted small">检测项</span><div>{names[handleModalAlarm.metric_code] || handleModalAlarm.metric_code}</div></div>
                  <div className="meta-item"><span className="muted small">缺陷区段</span><div>{formatAlarmPosition(handleModalAlarm.start_position_m, handleModalAlarm.end_position_m)}</div></div>
                  <div className="meta-item"><span className="muted small">超限峰值</span><div><strong className="text-red">{formatMeasuredValue(handleModalAlarm.peak_value, minDecimalsForUnit(handleModalAlarm.unit))} {formatDisplayUnit(handleModalAlarm.unit)}</strong></div></div>
                  <div className="meta-item"><span className="muted small">当前状态</span><div><Badge tone="amber">处置中</Badge></div></div>
                </div>

                <Field label="处置分析意见说明 (必填)">
                  <textarea
                    name="opinion"
                    rows={3}
                    required
                    placeholder="例：排查发现挤出机温控热电偶接触不良导致偏芯，已调节模具水压并降速生产，切除此区段电缆"
                  />
                </Field>

                <Field label="纠正预防行动方案 (选填)">
                  <textarea
                    name="action_plan"
                    rows={2}
                    placeholder="例：1. 校正下模同心度；2. 报废此区段线缆并对下批次做逐米复检"
                  />
                </Field>
              </>
            )}
          </Modal>

          {/* 主管复核审批弹窗 */}
          <Modal
            title={reviewModalAlarm ? `质检主管复核审批 · ${shortIdText(reviewModalAlarm.id)}` : "质检主管复核审批"}
            open={!!reviewModalAlarm}
            submitLabel={reviewApproved ? "审批通过并结案" : "驳回并退回重新处置"}
            onClose={() => setReviewModalAlarm(null)}
            onSubmit={submitReview}
          >
            {reviewModalAlarm && (
              <>
                <div className="detail-grid" style={{ marginBottom: "12px" }}>
                  <div className="meta-item"><span className="muted small">检测项</span><div>{names[reviewModalAlarm.metric_code] || reviewModalAlarm.metric_code}</div></div>
                  <div className="meta-item"><span className="muted small">缺陷区段</span><div>{formatAlarmPosition(reviewModalAlarm.start_position_m, reviewModalAlarm.end_position_m)}</div></div>
                  <div className="meta-item"><span className="muted small">超限峰值</span><div><strong className="text-red">{formatMeasuredValue(reviewModalAlarm.peak_value, minDecimalsForUnit(reviewModalAlarm.unit))} {formatDisplayUnit(reviewModalAlarm.unit)}</strong></div></div>
                  <div className="meta-item"><span className="muted small">当前状态</span><div><Badge tone="blue">待主管复核</Badge></div></div>
                </div>

                <Field label="复核审批结论">
                  <div className="row" style={{ gap: "20px", padding: "6px 0" }}>
                    <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                      <input
                        type="radio"
                        name="review_decision"
                        checked={reviewApproved}
                        onChange={() => setReviewApproved(true)}
                      />
                      <strong style={{ color: "#16a34a" }}>复核通过 (准予结案归档)</strong>
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                      <input
                        type="radio"
                        name="review_decision"
                        checked={!reviewApproved}
                        onChange={() => setReviewApproved(false)}
                      />
                      <strong style={{ color: "#dc2626" }}>驳回 (整改不充分，退回重新处置)</strong>
                    </label>
                  </div>
                </Field>

                <Field label="质检主管复核审核意见 (必填)">
                  <textarea
                    name="opinion"
                    rows={3}
                    required
                    placeholder={reviewApproved ? "例：经现场复查，缺陷段已切除报废，后续150米连续采样指标合格，准予结案。" : "例：未附带模具检修校准凭据，且纠正方案未明确责任人，请补充后重新提交。"}
                  />
                </Field>
              </>
            )}
          </Modal>
        </>
      ) : (
        // ======================== TAB 2: 原始超限测点明细 ========================
        <>
          <Note tone="amber">
            当前列表展示单点超限采样记录；如需确认、登记处置与复核闭环，请切换至“报警事件”。
          </Note>

          <div className="grid cols-3">
            <Kpi label="筛选范围超限记录" value={typeof total === "number" ? total : page ? "不可用" : "—"} note="按测量记录统计" icon="alert-triangle" tone="red" />
            <Kpi label="当前页异常记录" value={page ? rows.length : "—"} note={`每页 ${limit} 条`} icon="clipboard-list" />
            <Kpi label="涉及任务（当前页）" value={page ? affectedTaskCount : "—"} note="按关联任务统计" icon="clipboard" tone="blue" />
          </div>

          {(() => {
            const rawMetricOptions = Object.entries(enabledMetricNames());
            const rawDeviceOptions = data.catalog.device.filter(device => isDeviceMetricEnabled(device.metric_code)).map(device => ({ id: device.id, label: `${deviceDisplayLabel(data, device.id)} · ${names[device.metric_code] || device.metric_code}` }));
            const showRawMetric = isAllMetricsEnabled() || rawMetricOptions.length > 1 || Boolean(params.get("metric_code"));
            const showRawDevice = isAllMetricsEnabled() || rawDeviceOptions.length > 1 || Boolean(params.get("device_id"));
            return (
              <form className="filters" onSubmit={submitFilters}>
                {showRawMetric && (
                  <Field label="检测项目">
                    <select name="metric_code" defaultValue={params.get("metric_code") || ""}>
                      <option value="">{rawMetricOptions.length === 4 ? "全部四项检测" : "全部检测项"}</option>
                      {rawMetricOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </Field>
                )}
                <Field label="任务">
                  <select name="task_id" defaultValue={params.get("task_id") || ""}>
                    <option value="">全部任务</option>
                    {params.get("task_id") && !data.tasks.some(task => task.id === params.get("task_id") && isMetricEnabled(task.metric_code)) && (
                      <option value={params.get("task_id")!}>{params.get("task_id")}（当前目录不可见）</option>
                    )}
                    {data.tasks.filter(task => isMetricEnabled(task.metric_code)).map(task => (
                      <option key={task.id} value={task.id}>
                        {task.context_snapshot?.spool_code} · {names[task.metric_code] || task.metric_code} · {task.task_code || task.id}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="每页条数">
                  <select name="limit" defaultValue={String(limit)}>
                    {[25, 50, 100].map(size => <option key={size} value={size}>{size} 条</option>)}
                  </select>
                </Field>
                <details className="ux-advanced">
                  <summary>更多筛选{FILTERS.filter(key => ["spool_id", "device_id", "from", "to"].includes(key) && params.has(key)).length ? "（已应用）" : ""}</summary>
                  <div className="filters">
                    <Field label="线缆盘号">
                      <select name="spool_id" defaultValue={params.get("spool_id") || ""}>
                        <option value="">全部线缆</option>
                        {params.get("spool_id") && !data.spools.some(spool => spool.id === params.get("spool_id")) && (
                          <option value={params.get("spool_id")!}>{params.get("spool_id")}（当前目录不可见）</option>
                        )}
                        {data.spools.map(spool => (
                          <option key={spool.id} value={spool.id}>
                            {spool.spool_code} · {data.orders.find(order => order.id === spool.work_order_id)?.external_code || "无工单"}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {showRawDevice && (
                      <Field label="检测设备">
                        <select name="device_id" defaultValue={params.get("device_id") || ""}>
                          <option value="">全部设备</option>
                          <ScopedOptions selected={params.get("device_id") || null} options={rawDeviceOptions} />
                        </select>
                      </Field>
                    )}
                    <DateTimeField name="from" label="采样起点（含）" value={params.get("from")} />
                    <DateTimeField name="to" label="采样终点（不含）" value={params.get("to")} />
                  </div>
                </details>
                <div className="row">
                  <Button primary type="submit">查询超限记录</Button>
                  <Button disabled={!hasRawFilters} onClick={() => navigate("alarms?tab=raw_fails")}>重置筛选</Button>
                </div>
              </form>
            );
          })()}

          {error && <Note tone="red"><span role="alert">异常记录查询失败：{error}</span></Note>}

          <Panel
            core
            table
            title="检测超限记录"
            tools={<span className="muted small" title={queryAsOf ? labelTime(queryAsOf) : undefined}>{queryAsOf ? `更新于 ${labelSecond(queryAsOf)}` : autoRefresh ? "每5秒刷新最新页" : "自动刷新已暂停"}</span>}
          >
            {!page && !error && <Note>正在从平台读取异常记录…</Note>}
            {page && (
              <DataTable
                emptyText={total === 0 ? "当前筛选范围没有超限的检测记录。" : "当前页没有记录；请刷新或调整筛选条件。"}
                headers={["采样时间 / 接收时间", "线缆 / 工单 / 任务", "检测项目 / 设备", "实测值 / 规则", "来源米数", "判定 / 接收状态", "操作"]}
                rows={rows.map(record => {
                  const taskId = taskIdOf(record);
                  const task = taskId ? data.tasks.find(item => item.id === taskId) : undefined;
                  const spoolCode = record.business_context?.spool_code || task?.current_spool_code || task?.context_snapshot?.spool_code || "盘号未关联";
                  const orderCode = record.business_context?.external_code || task?.current_order_code || task?.context_snapshot?.external_code || "工单未关联";
                  return [
                    <div key="time">
                      <span style={{ whiteSpace: "nowrap" }}>{labelTime(record.raw_payload.sample_time)}</span>
                      <div className="small muted" title={labelTime(record.received_at)}>接收：{labelSecond(record.received_at)}</div>
                    </div>,
                    <div key="context">
                      {record.business_context?.spool_id ? (
                        <HashLink route={`trace?spool=${encodeURIComponent(record.business_context.spool_id)}`}>{spoolCode}</HashLink>
                      ) : spoolCode}
                      <div>{orderCode}</div>
                      <div className="small">
                        {taskId ? (
                          <HashLink route={`task?id=${encodeURIComponent(taskId)}&back=${encodeURIComponent(currentRoute)}`}>
                            {record.business_context?.task_code || task?.task_code || shortIdText(taskId)}
                          </HashLink>
                        ) : "未关联任务"}
                      </div>
                    </div>,
                    <div key="metric">
                      {names[record.metric_code] || record.metric_code}
                      <div className="small muted">{deviceDisplayLabel(data, record.raw_payload.device_id)}</div>
                    </div>,
                    <div key="value">
                      <strong className="text-red" style={{ whiteSpace: "nowrap" }} title={record.value != null ? precisionHoverTitle(record.value, formatMeasuredValue(record.value, minDecimalsForUnit(record.unit)), record.unit) : undefined}>{record.value != null ? `${formatMeasuredValue(record.value, minDecimalsForUnit(record.unit))} ${formatDisplayUnit(record.unit)}` : "—"}</strong>
                      <div className="small muted">{task ? ruleText(task.rule_snapshot, record.unit) : reasonDisplayLabel(record.evaluation_reason)}</div>
                    </div>,
                    <div key="pos">
                      {record.raw_payload.position_m == null ? "未知" : `${formatMeter(record.raw_payload.position_m, 2)} m`}
                    </div>,
                    <div key="status">
                      <Badge tone="red">超限</Badge>
                      <div className="small muted">
                        {record.receipt_status === "STORED" ? "已存储" : record.receipt_status === "QUARANTINED" ? "隔离" : record.receipt_status}
                      </div>
                    </div>,
                    <Button key="btn" onClick={() => setSelected(record)}>记录详情</Button>
                  ];
                })}
              />
            )}
            <div className="row measurement-pagination">
              <Button disabled={index === 0 || busy} onClick={() => { setIndex(value => Math.max(0, value - 1)); pageIndex.current = Math.max(0, index - 1); }}>上一页</Button>
              <Button disabled={!page?.has_more || busy || !!error} onClick={() => void nextPage()}>下一页</Button>
              <span className="muted small">第 {page ? index + 1 : 0} / {totalPages ?? "—"} 页 · 筛选内 {typeof total === "number" ? total : "—"} 条</span>
              <span className="muted small">{autoRefresh ? index === 0 ? "第一页自动刷新中" : "已翻页；自动刷新暂不打断历史浏览" : "自动刷新已暂停"}</span>
            </div>
          </Panel>

          <Drawer title="超限测量记录" open={!!selected} onClose={() => setSelected(null)}>
            {selected && (() => {
              const curSpool = selected.business_context?.spool_code || selectedTask?.current_spool_code || selectedTask?.context_snapshot?.spool_code || "";
              const origSpool = selected.business_context?.original_spool_code || selectedTask?.context_snapshot?.spool_code || "";
              const assocVer = selected.business_context?.association_version;
              const spoolChanged = Boolean((origSpool && curSpool && origSpool !== curSpool) || (assocVer && String(assocVer) !== "1"));
              const selectedSpeed = extractMeasurementCoreSpeed(selected.raw_payload);
              const showSelectedSpeed = selectedSpeed !== null || ["WIRE_GAP", "SHIELD_OVERLAP_RATE"].includes(selected.metric_code);
              return (
                <>
                  <div className="measurement-drawer-head">
                    <div className="measurement-drawer-title">
                      <strong className="text-red" title={selected.value != null ? precisionHoverTitle(selected.value, formatMeasuredValue(selected.value, minDecimalsForUnit(selected.unit)), selected.unit) : undefined}>
                        {selected.value != null ? `${formatMeasuredValue(selected.value, minDecimalsForUnit(selected.unit))} ${formatDisplayUnit(selected.unit)}` : "—"}
                      </strong>
                      <span className="muted">· {labelTime(selected.raw_payload.sample_time)}</span>
                    </div>
                    {selectedTaskId && (
                      <div className="row" style={{ gap: "10px" }}>
                        <HashLink route={`task?id=${encodeURIComponent(selectedTaskId)}&back=${encodeURIComponent(currentRoute)}`}>查看关联任务</HashLink>
                        <HashLink route={`history?task_id=${encodeURIComponent(selectedTaskId)}&quality=FAIL&return_to=${encodeURIComponent(currentRoute)}`}>查看该任务超限历史</HashLink>
                      </div>
                    )}
                  </div>
                  <div className="measurement-drawer-meta">
                    <div className="meta-item">
                      <span className="muted small">米数位置</span>
                      <div>{selected.raw_payload.position_m != null ? `${formatMeter(selected.raw_payload.position_m, 2)} m` : "未上报"}</div>
                    </div>
                    {showSelectedSpeed && (
                      <div className="meta-item">
                        <span className="muted small">当时线速度</span>
                        <div>{selectedSpeed !== null ? `${selectedSpeed} m/min` : "未上报"}</div>
                      </div>
                    )}
                    <div className="meta-item">
                      <span className="muted small">判定原因</span>
                      <div>{reasonDisplayLabel(selected.evaluation_reason)}</div>
                    </div>
                    <div className="meta-item">
                      <span className="muted small">检测设备</span>
                      <div>{deviceDisplayLabel(data, selected.raw_payload.device_id)}</div>
                    </div>
                    <div className="meta-item">
                      <span className="muted small">接收状态</span>
                      <div>{selected.receipt_status === "STORED" ? "已存储" : selected.receipt_status === "QUARANTINED" ? "隔离" : selected.receipt_status}</div>
                    </div>
                    <div className="meta-item">
                      <span className="muted small">记录编号</span>
                      <div><ShortIdCopy value={selected.id} /></div>
                    </div>
                    {spoolChanged && (
                      <div className="meta-item">
                        <span className="muted small">创建时盘号</span>
                        <div>{origSpool || "—"}{assocVer ? ` · 关联版本 ${assocVer}` : ""}</div>
                      </div>
                    )}
                  </div>
                  {selected.quality_result === "FAIL" && (
                    <DefectExamples api={api} record={selected} task={selectedTask as Task | undefined} compact key={selected.id} failed={1} context={`记录 ${shortIdText(selected.id)} · ${labelTime(selected.raw_payload.sample_time)}`} />
                  )}
                  <details className="ux-technical" key={`raw-${selected.id}`}>
                    <summary>展开技术排障原始记录（原始报文）</summary>
                    <pre className="b2-json">{JSON.stringify(selected.raw_payload, null, 2)}</pre>
                  </details>
                </>
              );
            })()}
          </Drawer>
        </>
      )}
    </>
  );
}
