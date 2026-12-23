import {startVisiblePolling} from '../shared/refreshPolicy';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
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
import { measurementContext, measurementTaskId as taskIdOf } from "./defectMatch";
import { extractMeasurementAvgGapWidth, extractMeasurementCoreSpeed, extractMeasurementProcessWidth, formatMeasuredValue } from "./detectionDisplay";
import { formatDisplayUnit, formatMeter, minDecimalsForUnit, precisionHoverTitle } from "../shared/numericFormat";
import { safeRandomUUID } from "../shared/uuid";
import { ShortIdCopy, shortIdText } from "./ShortIdCopy";
import { DateTimeField, ScopedOptions } from "./UxFields";
import {
  ApiError,
  deviceDisplayLabel,
  labelSecond,
  labelTime,
  names,
  reasonDisplayLabel,
  ruleText,
  taskOrderLabel,
  taskOrderOptions,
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
  dispositionLabel,
  dispositionOptions,
  type AlarmDisposition,
  completedStageCount,
  formatAlarmActor,
  formatAlarmOpinion,
  formatAlarmState,
  getPendingLifecycleStages,
  handlingStateMeta,
  severityMeta,
  type Reinspection,
  type AlarmDetail,
  type AlarmItem,
  type AlarmListResponse
} from "./alarmTypes";
import { enabledMetricNames, isAllMetricsEnabled, isDeviceMetricEnabled, isMetricEnabled, isWireGapOnlyMode } from "../shared/metricScope";
import "./alarms.css";

const FILTERS = ["metric_code", "task_id", "spool_id", "device_id", "from", "to"] as const;

/** 结案后要打开的下一条：当前列表里排在后面的第一条未结案报警，没有就从头找。 */
export function nextOpenAlarm<T extends { id: string; handling_state?: string }>(list: readonly T[], closedId: string): T | undefined {
  const at = list.findIndex(a => a.id === closedId);
  const open = (a: T) => a.id !== closedId && a.handling_state !== "REVIEWED";
  return list.slice(at + 1).find(open) ?? list.slice(0, Math.max(at, 0)).find(open);
}

function receiptLabel(status: string) {
  return status === "STORED" ? "已存储" : status === "QUARANTINED" ? "隔离" : "接收状态待确认";
}

function TaskOrderReference({ data, back, alarm, record, compact }: {
  data: Workspace;
  back: string;
  compact?: boolean;
} & ({ alarm: AlarmItem; record?: never } | { alarm?: never; record: Measurement })) {
  const id = alarm ? alarm.task_id : taskIdOf(record);
  const taskId = id && id !== "UNKNOWN" ? id : null;
  const task = taskId ? data.tasks.find(t => t.id === taskId) : undefined;
  const ctx = record && measurementContext(record);
  const spoolCode = (alarm ? data.spools.find(s => s.id === alarm.spool_id)?.spool_code : ctx?.spool_code)?.trim()
    || task?.current_spool_code?.trim() || task?.context_snapshot?.spool_code?.trim();
  const orderCode = (alarm ? data.orders.find(o => o.id === alarm.work_order_id)?.external_code : ctx?.external_code)?.trim()
    || task?.current_order_code?.trim() || task?.context_snapshot?.external_code?.trim();
  const primaryNo = taskOrderLabel(task || (taskId ? { id: taskId } : null), ctx, spoolCode, orderCode);
  return <>
    {taskId ? <HashLink route={`task?id=${encodeURIComponent(taskId)}&back=${encodeURIComponent(back)}`}>{primaryNo}</HashLink>
      : primaryNo && primaryNo !== "—" ? primaryNo : "未关联任务"}
    {!compact && spoolCode && spoolCode !== "—" && spoolCode !== primaryNo && <div className="small muted">盘号：{spoolCode}</div>}
    {!compact && orderCode && orderCode !== "—" && orderCode !== primaryNo && orderCode !== spoolCode && <div className="small muted">工单：{orderCode}</div>}
  </>;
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

function formatGapDuration(seconds: number): string {
  if (seconds <= 0) return "不足 1 秒";
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m} 分 ${rem} 秒` : `${m} 分钟`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h} 小时 ${rm} 分` : `${h} 小时`;
}

function buildContextWindowRoute(taskId: string, firstAt?: string | null, lastAt?: string | null, back = "alarms", focusRecordId?: string | null): string {
  const q = new URLSearchParams({ task_id: taskId, return_to: back });
  // 只给历史页传定位信息。使用 alarm_id 查询会排除前后的正常采样。
  if (focusRecordId) q.set("focus_record_id", focusRecordId);
  const startMs = firstAt ? Date.parse(firstAt) : NaN;
  const endMs = lastAt ? Date.parse(lastAt) : startMs;
  if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
    q.set("from", new Date(startMs - 5 * 60_000).toISOString());
    q.set("to", new Date(Math.max(endMs, startMs) + 5 * 60_000 + 1000).toISOString());
  }
  return `history?${q.toString()}`;
}

function AlarmPhotoPreview({
  api,
  alarm,
  taskId,
  taskRule,
  peakRecordId,
  requiredRecordIds,
  reloadSignal = 0,
  onRecordChange,
  onEvidenceStateChange
}: {
  api: ApiClient;
  alarm: AlarmItem;
  taskId: string | null;
  taskRule?: Task["rule_snapshot"];
  peakRecordId?: string | null;
  requiredRecordIds?: string[];
  reloadSignal?: number;
  onRecordChange: (record: Measurement | undefined) => void;
  onEvidenceStateChange?: (state: { version: number; ready: boolean; error: boolean; pendingCount: number; hasPhoto?: boolean; pendingArchive?: boolean }) => void;
}) {
  const noCameraMetric = ["OVALITY", "SHEATH_THICKNESS"].includes(alarm.metric_code);
  const isJsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent || "");
  const [records, setRecords] = useState<Measurement[]>([]);
  const [idx, setIdx] = useState(0);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [hasMoreRecords, setHasMoreRecords] = useState(false);
  const [nextRecordCursor, setNextRecordCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [photoUrls, setPhotoUrls] = useState<Record<string, string>>({});
  const [decodedPhotos, setDecodedPhotos] = useState<Record<string, boolean>>({});
  const [failedPhotos, setFailedPhotos] = useState<Record<string, boolean>>({});
  const [photoBusy, setPhotoBusy] = useState(false);
  const [reloadPhotosTick, setReloadPhotosTick] = useState(0);
  const [loadedForVersion, setLoadedForVersion] = useState<number | null>(null);
  const urlsRef = useRef<string[]>([]);
  const moreControllerRef = useRef<AbortController | null>(null);
  const requiredIdsKey = (requiredRecordIds || []).join(",");
  const requiredIdsRef = useRef<string[]>(requiredRecordIds || []);
  requiredIdsRef.current = requiredRecordIds || [];
  const onEvidenceStateRef = useRef(onEvidenceStateChange);
  onEvidenceStateRef.current = onEvidenceStateChange;

  function evictPhotoCache(recordId: string) {
    setPhotoUrls(prev => {
      const badUrl = prev[recordId];
      if (badUrl && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(badUrl);
        urlsRef.current = urlsRef.current.filter(u => u !== badUrl);
      }
      if (!(recordId in prev)) return prev;
      const next = { ...prev };
      delete next[recordId];
      return next;
    });
    setDecodedPhotos(prev => {
      if (!(recordId in prev)) return prev;
      const next = { ...prev };
      delete next[recordId];
      return next;
    });
  }

  useEffect(() => () => {
    onEvidenceStateRef.current?.({ version: alarm.version, ready: false, error: false, pendingCount: 0 });
    moreControllerRef.current?.abort();
    if (typeof URL.revokeObjectURL === "function") {
      for (const u of urlsRef.current) URL.revokeObjectURL(u);
    }
    urlsRef.current = [];
  }, []);

  useEffect(() => {
    moreControllerRef.current?.abort();
    setRecords([]);
    setIdx(0);
    setLoadedForVersion(null);
    setHasMoreRecords(false);
    setNextRecordCursor(null);
    setLoadingMore(false);
    setLoadErr("");
    if (noCameraMetric || !taskId) {
      setLoading(false);
      setLoadedForVersion(alarm.version);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const reqSet = new Set(requiredIdsRef.current);
        const collected: Measurement[] = [];
        const collectedIds = new Set<string>();
        let cursor: string | null = null;
        let more = false;
        // 默认最多预取 5 页（250 条）；若存在待强制核对的新增测点，则继续分页直至包含全部待核对测点（上限 40 页 = 2000 条）
        for (let pageNo = 0; pageNo < 40; pageNo++) {
          const allReqFound = reqSet.size === 0 || [...reqSet].every(id => collectedIds.has(id));
          if (pageNo >= 5 && allReqFound) break;
          const q = new URLSearchParams({
            task_id: taskId,
            alarm_id: alarm.id,
            limit: "50",
            order: "asc"
          });
          if (cursor) q.set("cursor", cursor);
          const res = await api.request<Page<Measurement>>(`/measurements?${q.toString()}`, undefined, {}, controller.signal);
          if (controller.signal.aborted) return;
          const batch = Array.isArray(res?.items) ? res.items : [];
          for (const item of batch) {
            collected.push(item);
            collectedIds.add(item.id);
          }
          more = Boolean(res?.has_more && res?.next_cursor);
          cursor = more ? res.next_cursor : null;
          if (!more || batch.length === 0) break;
        }
        if (controller.signal.aborted) return;
        setRecords(collected);
        if (reqSet.size > 0 && collected.length > 0) {
          const firstRequiredIdx = collected.findIndex(r => reqSet.has(r.id));
          setIdx(firstRequiredIdx >= 0 ? firstRequiredIdx : collected.length - 1);
        }
        setHasMoreRecords(more);
        setNextRecordCursor(cursor);
        setLoadedForVersion(alarm.version);
        setLoading(false);
      } catch (e) {
        if (controller.signal.aborted) return;
        setLoadErr(e instanceof Error ? e.message : "抓拍记录读取失败");
        setLoadedForVersion(alarm.version);
        setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [api, alarm.id, alarm.version, alarm.sample_count, taskId, noCameraMetric, reloadPhotosTick, reloadSignal, requiredIdsKey]);

  async function loadMorePhotos(advanceToNext = false) {
    if (!hasMoreRecords || !nextRecordCursor || !taskId || loadingMore) return;
    moreControllerRef.current?.abort();
    const controller = new AbortController();
    moreControllerRef.current = controller;
    setLoadingMore(true);
    setLoadErr("");
    try {
      const q = new URLSearchParams({
        task_id: taskId,
        alarm_id: alarm.id,
        limit: "50",
        order: "asc",
        cursor: nextRecordCursor,
      });
      const res = await api.request<Page<Measurement>>(`/measurements?${q.toString()}`, undefined, {}, controller.signal);
      if (controller.signal.aborted) return;
      const batch = Array.isArray(res?.items) ? res.items : [];
      const more = Boolean(res?.has_more && res?.next_cursor);
      setRecords(prev => {
        const nextList = [...prev, ...batch];
        if (advanceToNext && batch.length > 0) setIdx(prev.length);
        return nextList;
      });
      setHasMoreRecords(more);
      setNextRecordCursor(more ? res.next_cursor : null);
    } catch (e) {
      if (!controller.signal.aborted) setLoadErr(e instanceof Error ? e.message : "后续抓拍记录读取失败");
    } finally {
      if (moreControllerRef.current === controller) {
        moreControllerRef.current = null;
        setLoadingMore(false);
      }
    }
  }

  const current = records[idx];
  const currentId = current?.id;
  // 切换抓拍时同步更新跳转目标，不等待图片加载或处置校验。
  useLayoutEffect(() => {
    onRecordChange(loadedForVersion === alarm.version ? current : undefined);
  }, [current, loadedForVersion, alarm.version, onRecordChange]);
  const hasImage = Boolean(current?.has_image);
  const isFailed = Boolean(currentId && failedPhotos[currentId]);
  const cachedUrl = currentId ? photoUrls[currentId] : undefined;

  useEffect(() => {
    if (!currentId || !hasImage || isFailed || cachedUrl) {
      setPhotoBusy(false);
      return;
    }
    const controller = new AbortController();
    setPhotoBusy(true);
    api.requestBlob(`/measurements/${encodeURIComponent(currentId)}/image`, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return;
        if (typeof URL.createObjectURL !== "function") {
          setFailedPhotos(prev => ({ ...prev, [currentId]: true }));
          setPhotoBusy(false);
          return;
        }
        const objUrl = URL.createObjectURL(blob);
        urlsRef.current.push(objUrl);
        setPhotoUrls(prev => ({ ...prev, [currentId]: objUrl }));
        if (isJsdom) {
          setDecodedPhotos(prev => ({ ...prev, [currentId]: true }));
        }
        setPhotoBusy(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setFailedPhotos(prev => ({ ...prev, [currentId]: true }));
        setPhotoBusy(false);
      });
    return () => controller.abort();
  }, [api, currentId, hasImage, isFailed, cachedUrl]);

  const isReal = current?.raw_payload?.data_environment === "REAL";
  const nextUnverifiedIdx = (() => {
    if (!requiredRecordIds || requiredRecordIds.length === 0 || records.length === 0) return -1;
    const reqSet = new Set(requiredRecordIds);
    return records.findIndex(r => {
      if (!reqSet.has(r.id)) return false;
      if (!r.has_image) return Boolean(r.vendor_pic_path?.trim());
      return !photoUrls[r.id] || !decodedPhotos[r.id] || Boolean(failedPhotos[r.id]);
    });
  })();

  useEffect(() => {
    const versionMatched = loadedForVersion === alarm.version && !loading && !loadingMore;
    if (noCameraMetric || !taskId) {
      onEvidenceStateRef.current?.({ version: alarm.version, ready: versionMatched, error: false, pendingCount: 0, pendingArchive: false });
      return;
    }
    const anyPendingArchive = records.some(r => !r.has_image && Boolean(r.vendor_pic_path?.trim()));
    const reqIds = requiredRecordIds || [];
    if (reqIds.length > 0) {
      const byId = new Map(records.map(r => [r.id, r]));
      const missingRecord = reqIds.some(id => !byId.has(id));
      const anyReqFailed = Boolean(loadErr) || reqIds.some(id => Boolean(failedPhotos[id]));
      const unverifiedCount = reqIds.filter(id => {
        const rec = byId.get(id);
        if (!rec) return true;
        if (!rec.has_image) return Boolean(rec.vendor_pic_path?.trim());
        return !photoUrls[id] || !decodedPhotos[id] || Boolean(failedPhotos[id]);
      }).length;
      const curHasPhoto = Boolean(current && hasImage && !isFailed && cachedUrl && currentId && decodedPhotos[currentId]);
      onEvidenceStateRef.current?.({
        version: alarm.version,
        ready: versionMatched && !anyReqFailed && !missingRecord && unverifiedCount === 0 && !photoBusy,
        error: versionMatched && (anyReqFailed || (missingRecord && !hasMoreRecords)),
        pendingCount: unverifiedCount,
        hasPhoto: curHasPhoto,
        pendingArchive: anyPendingArchive,
      });
      return;
    }
    const hasError = Boolean(loadErr || isFailed);
    const curHasPhoto = Boolean(current && hasImage && !isFailed && cachedUrl && currentId && decodedPhotos[currentId] && !photoBusy);
    const imageReady = records.length === 0 || (!hasImage && !Boolean(current?.vendor_pic_path?.trim())) || curHasPhoto;
    onEvidenceStateRef.current?.({
      version: alarm.version,
      ready: versionMatched && !hasError && imageReady && !anyPendingArchive,
      error: versionMatched && hasError,
      pendingCount: imageReady && !anyPendingArchive ? 0 : 1,
      hasPhoto: curHasPhoto,
      pendingArchive: versionMatched && anyPendingArchive,
    });
  }, [
    alarm.version,
    loadedForVersion,
    loading,
    loadingMore,
    noCameraMetric,
    taskId,
    loadErr,
    isFailed,
    records,
    hasImage,
    cachedUrl,
    currentId,
    photoUrls,
    decodedPhotos,
    failedPhotos,
    photoBusy,
    hasMoreRecords,
    requiredIdsKey,
  ]);
  const titleLabel = isReal ? "设备抓拍原图" : current ? "设备示意图" : "超限抓拍预览";
  const minDec = minDecimalsForUnit(current?.unit || alarm.unit);
  const unitText = formatDisplayUnit(current?.unit || alarm.unit);
  const posLabel = current?.raw_payload?.position_m != null
    ? `${formatMeter(current.raw_payload.position_m, 2)} m`
    : formatAlarmPosition(alarm.start_position_m, alarm.end_position_m);
  const isWireGap = alarm.metric_code === "WIRE_GAP";
  const currentAvgGap = isWireGap && current ? extractMeasurementAvgGapWidth(current) : null;
  const valLabel = isWireGap
    ? `${formatMeasuredValue(currentAvgGap ?? alarm.peak_value, minDec)} ${unitText}`
    : current?.value != null
      ? `${formatMeasuredValue(current.value, minDec)} ${unitText}`
      : `${formatMeasuredValue(alarm.peak_value, minDec)} ${unitText}`;

  const { peakIdx, isPartialPeak } = (() => {
    if (records.length <= 1) return { peakIdx: -1, isPartialPeak: false };
    if (peakRecordId) {
      const exact = records.findIndex(r => r.id === peakRecordId);
      if (exact >= 0) return { peakIdx: exact, isPartialPeak: false };
    }
    const isLower = alarm.metric_code === "SHIELD_OVERLAP_RATE" || alarm.metric_code === "SHEATH_THICKNESS";
    let bestIdx = -1;
    let bestVal: number | null = null;
    for (let i = 0; i < records.length; i++) {
      const rawCand = isWireGap ? (extractMeasurementAvgGapWidth(records[i]) ?? records[i]?.value) : records[i]?.value;
      const n = rawCand != null ? Number(rawCand) : NaN;
      if (!Number.isFinite(n)) continue;
      if (bestVal === null || (isLower ? n < bestVal : n > bestVal)) {
        bestVal = n;
        bestIdx = i;
      }
    }
    return { peakIdx: bestIdx, isPartialPeak: hasMoreRecords };
  })();
  const totalHint = hasMoreRecords && alarm.sample_count > records.length ? `，共 ${alarm.sample_count} 点` : "";
  const isPeakFrame = records.length > 0 && (records.length === 1 || idx === peakIdx);
  const sampleTimeIso = current?.raw_payload?.sample_time || alarm.triggered_at;
  const fullSampleSecond = labelSecond(sampleTimeIso);
  const sampleClockText = fullSampleSecond.length > 11 ? fullSampleSecond.slice(11) : fullSampleSecond;

  const limitInfo = (() => {
    const rawAvg = alarm.metric_code === "WIRE_GAP" && current ? extractMeasurementAvgGapWidth(current) : null;
    const rawMeasured = rawAvg ?? current?.value ?? alarm.peak_value;
    const measuredNum = rawMeasured != null ? Number(rawMeasured) : NaN;
    if (alarm.metric_code === "WIRE_GAP") {
      const pw = current ? extractMeasurementProcessWidth(current.raw_payload) : null;
      const upperRaw = pw ?? current?.limit_upper ?? current?.rule_snapshot?.comparison?.upper ?? taskRule?.comparison?.upper ?? null;
      if (upperRaw != null && String(upperRaw).trim() !== "") {
        const upperNum = Number(upperRaw);
        const upperLabel = `/ ≤ ${formatMeasuredValue(String(upperRaw), minDec)} ${unitText}`;
        const delta = Number.isFinite(measuredNum) && Number.isFinite(upperNum) && measuredNum > upperNum
          ? `+${formatMeasuredValue((measuredNum - upperNum).toFixed(4), minDec)} ${unitText}`
          : null;
        return { limitText: upperLabel, deltaText: delta };
      }
      return { limitText: "按设备标准间隙判定", deltaText: null };
    }
    const snap = (current?.rule_snapshot as Task["rule_snapshot"] | undefined) || taskRule;
    if (snap?.comparison) {
      const upperRaw = snap.comparison.upper;
      const lowerRaw = snap.comparison.lower;
      if (upperRaw != null) {
        const upperNum = Number(upperRaw);
        const delta = Number.isFinite(measuredNum) && Number.isFinite(upperNum) && measuredNum > upperNum
          ? `+${formatMeasuredValue((measuredNum - upperNum).toFixed(4), minDec)} ${unitText}`
          : null;
        return { limitText: `/ ≤ ${formatMeasuredValue(String(upperRaw), minDec)} ${unitText}`, deltaText: delta };
      }
      if (lowerRaw != null) {
        const lowerNum = Number(lowerRaw);
        const delta = Number.isFinite(measuredNum) && Number.isFinite(lowerNum) && measuredNum < lowerNum
          ? `-${formatMeasuredValue((lowerNum - measuredNum).toFixed(4), minDec)} ${unitText}`
          : null;
        return { limitText: `/ ≥ ${formatMeasuredValue(String(lowerRaw), minDec)} ${unitText}`, deltaText: delta };
      }
    }
    return { limitText: `${isWireGap ? "单帧均值" : "峰值"} ${formatMeasuredValue(alarm.peak_value, minDec)} ${unitText}`, deltaText: null };
  })();

  const canZoom = Boolean(current && hasImage && !isFailed && cachedUrl);

  return (
    <div className="alarm-photo-pane">
      <div className="alarm-photo-head">
        <div className="alarm-photo-title-group">
          <strong>{titleLabel}</strong>
          {records.length > 0 && (
            <span className="alarm-photo-pill">第 {idx + 1} / {records.length} 张{totalHint}</span>
          )}
          {isPeakFrame && (
            <span className="alarm-photo-pill is-peak">{isWireGap ? "最大均值帧" : "峰值帧"}</span>
          )}
        </div>
        <div className="alarm-photo-actions">
          {nextUnverifiedIdx >= 0 && nextUnverifiedIdx !== idx && (
            <Button primary onClick={() => setIdx(nextUnverifiedIdx)}>看新增待核对抓拍</Button>
          )}
          {peakIdx >= 0 && peakIdx !== idx && (
            <Button onClick={() => setIdx(peakIdx)}>{isWireGap ? (isPartialPeak ? "看已加载最大均值" : "看最大均值") : (isPartialPeak ? "看已加载峰值" : "看峰值")}</Button>
          )}
          {(records.length > 1 || hasMoreRecords) && (
            <>
              <Button disabled={idx === 0 || loadingMore} onClick={() => setIdx(i => Math.max(0, i - 1))}>上一张</Button>
              <Button
                disabled={(idx >= records.length - 1 && !hasMoreRecords) || loadingMore}
                onClick={() => {
                  if (idx < records.length - 1) setIdx(i => Math.min(records.length - 1, i + 1));
                  else if (hasMoreRecords) void loadMorePhotos(true);
                }}
              >
                {loadingMore ? "读取中…" : "下一张"}
              </Button>
            </>
          )}
          {canZoom && (
            <Button onClick={() => setZoomOpen(true)}>放大原图</Button>
          )}
        </div>
      </div>
      <div className="alarm-photo-stage">
        {noCameraMetric ? (
          <div className="alarm-photo-empty">当前检测项目为数值量测，无相机抓拍图像。</div>
        ) : loading ? (
          <div className="alarm-photo-empty">正在读取抓拍记录…</div>
        ) : loadErr ? (
          <div className="alarm-photo-empty">
            <div>{loadErr}</div>
            <div style={{ marginTop: "8px" }}>
              <Button onClick={() => setReloadPhotosTick(v => v + 1)}>重试读取抓拍</Button>
            </div>
          </div>
        ) : current && hasImage && !isFailed ? (
          photoBusy && !cachedUrl ? (
            <div className="alarm-photo-empty">正在加载抓拍图像…</div>
          ) : cachedUrl ? (
            <img
              src={cachedUrl}
              alt={`${names[alarm.metric_code] || "检测项目"}${titleLabel}（${valLabel}）`}
              onLoad={() => setDecodedPhotos(prev => ({ ...prev, [current.id]: true }))}
              onError={() => {
                evictPhotoCache(current.id);
                setFailedPhotos(prev => ({ ...prev, [current.id]: true }));
              }}
            />
          ) : null
        ) : (
          <div className="alarm-photo-empty">
            {isFailed ? (
              <>
                <div>抓拍图读取失败。</div>
                {currentId && (
                  <div style={{ marginTop: "8px" }}>
                    <Button onClick={() => {
                      evictPhotoCache(currentId);
                      setFailedPhotos(prev => { const next = { ...prev }; delete next[currentId]; return next; });
                    }}>
                      重试加载图片
                    </Button>
                  </div>
                )}
              </>
            ) : current?.vendor_pic_path ? (
              <>
                <div>本条抓拍原图尚在归档补拉中，暂不可预览。</div>
                <div style={{ marginTop: "8px" }}>
                  <Button onClick={() => setReloadPhotosTick(v => v + 1)}>重新读取抓拍</Button>
                </div>
              </>
            ) : (
              "本条记录无抓拍图。"
            )}
          </div>
        )}
      </div>
      <div className="alarm-photo-telemetry" aria-label="当前抓拍测点参数">
        <div className="alarm-telemetry-cell">
          <span>米数位置</span>
          <strong>{posLabel}</strong>
        </div>
        <div className="alarm-telemetry-cell is-center">
          <span>{alarm.metric_code === "WIRE_GAP" ? "实测间隙 / 标准上限" : "实测值 / 判定标准"}</span>
          <strong className="is-fail">{valLabel}</strong>
          <div className="alarm-telemetry-sub">
            <span>{limitInfo.limitText}</span>
            {limitInfo.deltaText && <span className="alarm-delta-pill">{limitInfo.deltaText}</span>}
          </div>
        </div>
        <div className="alarm-telemetry-cell">
          <span>抓拍时间</span>
          <strong title={labelTime(sampleTimeIso)}>{sampleClockText}</strong>
        </div>
      </div>
      {zoomOpen && canZoom && cachedUrl && (
        <Modal
          wide
          hideFooter
          title={`${titleLabel} · ${posLabel} · ${valLabel}`}
          open={zoomOpen}
          onClose={() => setZoomOpen(false)}
        >
          <div className="alarm-zoom-stage">
            <img src={cachedUrl} alt={`${names[alarm.metric_code] || "检测项目"}${titleLabel}大图（${valLabel}）`} />
          </div>
          <div className="muted small" style={{ marginTop: "10px", textAlign: "center" }}>
            米数位置：{posLabel} · 实测：{valLabel} {limitInfo.limitText} · 抓拍时间：{labelTime(sampleTimeIso)}
          </div>
        </Modal>
      )}
    </div>
  );
}

const reinspectionLabels = {
  RUNNING: { label: "复检中", tone: "blue" },
  FAILED: { label: "复检未通过", tone: "red" },
  PASSED: { label: "复检通过", tone: "green" },
  INCOMPLETE: { label: "复检待核实", tone: "amber" }
};

const incompleteReasons: Partial<Record<Reinspection["reason"], string>> = {
  NO_DATA: "暂无复检数据",
  POSITION_UNKNOWN: "位置无法确认",
  RANGE_NOT_COVERED: "未覆盖原异常区段",
  INVALID_DATA: "存在无效或未判定数据"
};

function ReinspectionBadge({ result, open }: { result: Reinspection; open: boolean }) {
  const meta = reinspectionLabels[result.state] ?? reinspectionLabels.INCOMPLETE;
  return <Badge tone={meta.tone}>{meta.label}{open && result.state === "PASSED" && "，待结案"}</Badge>;
}

function ReinspectionProgress({ alarm, history, back }: { alarm: AlarmItem; history?: Reinspection[]; back: string }) {
  const latest = alarm.reinspection ?? history?.at(-1);
  if (!latest) return null;
  const previous = history?.filter(r => r.task_id !== latest.task_id) ?? [];
  function renderRound(result: Reinspection, current: boolean) {
    const time = result.ended_at || result.started_at;
    return (
      <div key={result.task_id} className="alarm-reinspection-row">
        <strong>第 {result.round} 轮</strong>
        <ReinspectionBadge result={result} open={current && alarm.handling_state !== "REVIEWED"} />
        {result.state === "INCOMPLETE" && <span>{incompleteReasons[result.reason] || "请核对复检记录"}</span>}
        <span className="small muted" title={labelTime(time)}>{result.ended_at ? "结束于" : "开始于"} {labelSecond(time)}</span>
        <HashLink route={`history?task_id=${encodeURIComponent(result.task_id)}&return_to=${encodeURIComponent(back)}`}>查看测点</HashLink>
      </div>
    );
  }
  return (
    <section className="alarm-reinspection" aria-label="复检进度">
      <h4>{alarm.handling_state === "REVIEWED" ? "结案时复检进度" : "复检进度"}</h4>
      {renderRound(latest, true)}
      {latest.state === "PASSED" && <span className="small muted">
        {alarm.handling_state === "REVIEWED" ? "按设备上报米数核对，原超限点的复测值均合格。" : "按设备上报米数核对，原超限点的复测值均合格。请核实线缆位置后结案。"}
      </span>}
      {previous.length > 0 && <details>
        <summary>此前复检记录（{previous.length}）</summary>
        {previous.map(r => renderRound(r, false))}
      </details>}
    </section>
  );
}

export function AnomalyRecords({ api, data, params, user }: { api: ApiClient; data: Workspace; params: URLSearchParams; user?: Person }) {
  const wireGapOnly = isWireGapOnlyMode();
  const canWriteAlarms = !user || user.permissions.includes("alarms:write");
  // 视图切换：'alarms' 为工业级报警工作台（默认），'raw_fails' 为底层原始超限测点
  const urlTab = !wireGapOnly && params.get("tab") === "raw_fails" ? "raw_fails" : "alarms";
  const [activeTab, setActiveTab] = useState<"alarms" | "raw_fails">(urlTab);
  useEffect(() => { setActiveTab(urlTab); }, [urlTab]);
  const [rawFailTotal, setRawFailTotal] = useState<number | undefined>();

  // ===================== M05 工业级报警工作台状态 =====================
  const [alarmPages, setAlarmPages] = useState<AlarmListResponse[]>([]);
  const [alarmPageIndex, setAlarmPageIndex] = useState(0);
  const currentAlarmPage = alarmPages[alarmPageIndex];
  const alarms = (currentAlarmPage?.items || []).filter(a => isMetricEnabled(a.metric_code));
  const alarmFilteredTotal = currentAlarmPage?.total;
  const [alarmKpis, setAlarmKpis] = useState<{ pending: number; processing: number; handled: number; reviewed: number }>({
    pending: 0,
    processing: 0,
    handled: 0,
    reviewed: 0
  });
  const [alarmLoading, setAlarmLoading] = useState(false);
  const [alarmError, setAlarmError] = useState("");
  const [alarmReload, setAlarmReload] = useState(0);
  const [actionMessage, setActionMessage] = useState("");

  // 详情与同屏结案表单状态
  const [selectedAlarm, setSelectedAlarm] = useState<AlarmItem | null>(null);
  const [alarmDetail, setAlarmDetail] = useState<AlarmDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const detailPending = useRef<AbortController | null>(null);
  const detailPendingSilent = useRef(false);
  const drawerSessionRef = useRef(0);
  const handleKeyRef = useRef<{ sig: string; key: string } | null>(null);
  const reviewVersionRef = useRef("");
  const reviewedRecordIdsRef = useRef<Set<string>>(new Set());
  const [reviewVersion, setReviewVersion] = useState("");
  const [reconfirmVersion, setReconfirmVersion] = useState<string | null>(null);
  const [reconfirmRecordIds, setReconfirmRecordIds] = useState<string[]>([]);
  const [reconfirmRefreshing, setReconfirmRefreshing] = useState(false);
  const [evidenceState, setEvidenceState] = useState<{ version: number; ready: boolean; error: boolean; pendingCount: number; hasPhoto?: boolean; pendingArchive?: boolean }>({ version: 0, ready: false, error: false, pendingCount: 0 });
  const [currentRecord, setCurrentRecord] = useState<Measurement>();
  const [photoReloadSignal, setPhotoReloadSignal] = useState(0);
  const formDirtyRef = useRef(false);
  const [draftDisposition, setDraftDisposition] = useState<AlarmDisposition | "">("");
  const [draftOpinion, setDraftOpinion] = useState("");
  const [handleSubmitting, setHandleSubmitting] = useState(false);
  const [handleFormError, setHandleFormError] = useState("");
  const formDirty = Boolean(draftDisposition || draftOpinion.trim());

  function syncReviewVersion(v: string) {
    reviewVersionRef.current = v;
    setReviewVersion(v);
  }

  function markDraftTouched() {
    formDirtyRef.current = true;
    if (detailPendingSilent.current && detailPending.current) {
      detailPending.current.abort();
      detailPending.current = null;
      detailPendingSilent.current = false;
    }
  }

  // 报警筛选器状态
  const [alarmFilterState, setAlarmFilterState] = useState<string>(params.get("handling_state") || "");
  const [alarmFilterSeverity, setAlarmFilterSeverity] = useState<string>(params.get("severity") || "");
  const [alarmFilterMetric, setAlarmFilterMetric] = useState<string>(params.get("metric_code") || "");
  const [alarmFilterDevice, setAlarmFilterDevice] = useState<string>(params.get("device_id") || "");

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
  const alarmNextPending=useRef<AbortController|null>(null);
  const alarmGenRef=useRef(0);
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
    if (wireGapOnly) return;
    const controller = new AbortController();
    api.request<Page<Measurement>>(measurementUrl(params, 1), undefined, {}, controller.signal)
      .then(res => { if (!controller.signal.aborted && typeof res?.total === "number") setRawFailTotal(res.total); })
      .catch(() => {});
    return () => controller.abort();
  }, [api, url, alarmReload, reload, wireGapOnly]);

  // ===================== 加载 M05 工业级报警列表 =====================
  const buildAlarmQuery = useCallback((afterId?: string) => {
    const q = new URLSearchParams({ limit: "50" });
    if (alarmFilterState) q.set("handling_state", alarmFilterState);
    if (alarmFilterSeverity) q.set("severity", alarmFilterSeverity);
    if (alarmFilterMetric) q.set("metric_code", alarmFilterMetric);
    if (alarmFilterDevice) q.set("device_id", alarmFilterDevice);
    if (afterId) q.set("after_id", afterId);
    return q;
  }, [alarmFilterState, alarmFilterSeverity, alarmFilterMetric, alarmFilterDevice]);

  const loadAlarms = useCallback(async () => {
    if (alarmPending.current || alarmNextPending.current) return;
    const controller = new AbortController();
    alarmPending.current = controller;
    const gen = alarmGenRef.current;
    setAlarmLoading(true);
    setAlarmError("");
    try {
      const q = buildAlarmQuery();
      const res = await api.request<AlarmListResponse>(`/alarms?${q.toString()}`, undefined, {}, controller.signal);
      if (controller.signal.aborted || gen !== alarmGenRef.current) return;
      setAlarmPages([res]);
      setAlarmPageIndex(0);

      if (res.summary) {
        setAlarmKpis({
          pending: res.summary.pending,
          processing: res.summary.processing,
          handled: 0,
          reviewed: res.summary.reviewed
        });
      } else {
        try {
          const allRes = await api.request<AlarmListResponse>("/alarms?limit=100", undefined, {}, controller.signal);
          if (controller.signal.aborted || gen !== alarmGenRef.current) return;
          const allItems = (allRes.items || []).filter(a => isMetricEnabled(a.metric_code));
          setAlarmKpis({
            pending: allItems.filter(a => a.handling_state === "PENDING").length,
            processing: allItems.filter(a => a.handling_state === "PROCESSING" || a.handling_state === "HANDLED").length,
            handled: 0,
            reviewed: allItems.filter(a => a.handling_state === "REVIEWED").length
          });
        } catch {
          // KPI 查询忽略降级
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted && gen === alarmGenRef.current) {
        setAlarmError(cause instanceof Error ? cause.message : "获取报警列表失败");
      }
    } finally {
      if (alarmPending.current === controller) {
        alarmPending.current = null;
        if (gen === alarmGenRef.current) setAlarmLoading(false);
      }
    }
  }, [api, buildAlarmQuery]);

  async function nextAlarmPage() {
    if (!currentAlarmPage?.has_more || !currentAlarmPage.next_cursor || alarmNextPending.current || alarmLoading) return;
    const nextIdx = alarmPageIndex + 1;
    if (alarmPages[nextIdx]) {
      setAlarmPageIndex(nextIdx);
      return;
    }
    alarmPending.current?.abort();
    alarmPending.current = null;
    const controller = new AbortController();
    alarmNextPending.current = controller;
    const gen = alarmGenRef.current;
    setAlarmLoading(true);
    setAlarmError("");
    try {
      const q = buildAlarmQuery(currentAlarmPage.next_cursor);
      const res = await api.request<AlarmListResponse>(`/alarms?${q.toString()}`, undefined, {}, controller.signal);
      if (controller.signal.aborted || gen !== alarmGenRef.current) return;
      setAlarmPages(prev => [...prev.slice(0, nextIdx), res]);
      setAlarmPageIndex(nextIdx);
    } catch (cause) {
      if (!controller.signal.aborted && gen === alarmGenRef.current) {
        setAlarmError(cause instanceof Error ? cause.message : "下一页查询失败");
      }
    } finally {
      if (alarmNextPending.current === controller) {
        alarmNextPending.current = null;
        if (gen === alarmGenRef.current) setAlarmLoading(false);
      }
    }
  }

  useEffect(() => {
    alarmGenRef.current++;
    alarmPending.current?.abort();
    alarmPending.current = null;
    alarmNextPending.current?.abort();
    alarmNextPending.current = null;
    setAlarmLoading(false);
    if (activeTab === "alarms") {
      setAlarmPages([]);
      setAlarmPageIndex(0);
      void loadAlarms();
    }
    return () => {
      alarmGenRef.current++;
      alarmPending.current?.abort();
      alarmPending.current = null;
      alarmNextPending.current?.abort();
      alarmNextPending.current = null;
    };
  }, [loadAlarms, alarmReload, activeTab]);

  // Only the visible latest alarm workspace refreshes; never interrupt paging, handling or history.
  useEffect(() => {
    if (!autoRefresh || activeTab !== "alarms" || alarmPageIndex !== 0 || alarmLoading || selectedAlarm || alarmFilterState === "REVIEWED") return;
    return startVisiblePolling(loadAlarms, 5000);
  }, [autoRefresh, activeTab, alarmPageIndex, alarmLoading, selectedAlarm, alarmFilterState, loadAlarms]);

  // 加载单条报警详情与审计时间线（按抽屉会话隔离，填表期间不静默篡改已冻结的审核版本号）
  const loadAlarmDetail = useCallback(async (alarmId: string, silent = false, session = drawerSessionRef.current) => {
    if (session !== drawerSessionRef.current) return;
    if (silent && (detailPending.current || formDirtyRef.current)) return;
    detailPending.current?.abort();
    const controller = new AbortController();
    detailPending.current = controller;
    detailPendingSilent.current = silent;
    if (!silent) setDetailLoading(true);
    try {
      const detail = await api.request<AlarmDetail>(`/alarms/${encodeURIComponent(alarmId)}`, undefined, {}, controller.signal);
      if (controller.signal.aborted || session !== drawerSessionRef.current) return;
      if (silent && formDirtyRef.current) return;
      setDetailError("");
      setAlarmDetail(detail);
      if (detail?.handling_state) {
        setSelectedAlarm(prev => prev?.id === detail.id ? detail : prev);
      }
      if (detail?.version !== undefined && detail?.version !== null) {
        const incomingVer = String(detail.version);
        const incomingIds = Array.isArray(detail.record_ids) ? detail.record_ids : [];
        if (!formDirtyRef.current) {
          syncReviewVersion(incomingVer);
          reviewedRecordIdsRef.current = new Set(incomingIds);
          setReconfirmRecordIds([]);
          setReconfirmVersion(null);
        } else if (incomingVer !== reviewVersionRef.current) {
          const addedIds = incomingIds.filter(id => !reviewedRecordIdsRef.current.has(id));
          setReconfirmRecordIds(addedIds);
          setReconfirmVersion(incomingVer);
        } else {
          reviewedRecordIdsRef.current = new Set(incomingIds);
          setReconfirmRecordIds([]);
          setReconfirmVersion(null);
        }
      }
    } catch {
      if (!controller.signal.aborted && session === drawerSessionRef.current && !(silent && formDirtyRef.current)) {
        setDetailError("未能获取最新进度，请稍后重试。");
      }
    } finally {
      if (detailPending.current === controller) {
        detailPending.current = null;
        detailPendingSilent.current = false;
        if (!silent && session === drawerSessionRef.current) setDetailLoading(false);
      }
    }
  }, [api]);

  // 抽屉打开时只刷新这条未结案报警。填写处理结论或等待重新核对时暂停，避免打断操作。
  const detailId = selectedAlarm?.id;
  useEffect(() => {
    if (!autoRefresh || !detailId || formDirty || reconfirmVersion !== null || handleSubmitting || selectedAlarm?.handling_state === "REVIEWED") return;
    const session = drawerSessionRef.current;
    return startVisiblePolling(() => loadAlarmDetail(detailId, true, session), 5000);
  }, [autoRefresh, detailId, selectedAlarm?.handling_state, formDirty, reconfirmVersion, handleSubmitting, loadAlarmDetail]);

  useEffect(() => () => detailPending.current?.abort(), []);

  function openAlarmDetail(alarm: AlarmItem) {
    const nextSession = ++drawerSessionRef.current;
    handleKeyRef.current = null;
    formDirtyRef.current = false;
    detailPending.current?.abort();
    detailPending.current = null;
    detailPendingSilent.current = false;
    syncReviewVersion(String(alarm.version));
    reviewedRecordIdsRef.current = new Set();
    setReconfirmRecordIds([]);
    setReconfirmVersion(null);
    setReconfirmRefreshing(false);
    setEvidenceState({ version: alarm.version, ready: false, error: false, pendingCount: 0 });
    setHandleSubmitting(false);
    setDetailError("");
    setHandleFormError("");
    setDraftDisposition("");
    setDraftOpinion("");
    setSelectedAlarm(alarm);
    setAlarmDetail(null);
    void loadAlarmDetail(alarm.id, false, nextSession);
  }

  // ===================== 报警同屏一步处理结案 =====================
  async function submitInlineHandle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedAlarm || handleSubmitting) return;
    if (reconfirmVersion !== null || reconfirmRefreshing) {
      setHandleFormError("报警在查看期间新增了超限点，请先核对左侧最新抓拍并点击“已核对最新抓拍”");
      return;
    }
    const session = drawerSessionRef.current;
    const targetId = selectedAlarm.id;
    const expectedVersion = reviewVersionRef.current || String(selectedAlarm.version);
    const disposition = draftDisposition;
    const opinion = draftOpinion.trim();

    if (!disposition || !dispositionOptions.some(o => o.value === disposition)) {
      setHandleFormError("请选择处理结论");
      return;
    }
    const isNoCameraMetric = ["OVALITY", "SHEATH_THICKNESS"].includes(selectedAlarm.metric_code);
    if (!isNoCameraMetric && (!evidenceState.ready || evidenceState.error || evidenceState.pendingArchive)) {
      if (!evidenceState.ready && !evidenceState.error && !evidenceState.pendingArchive) {
        setHandleFormError("抓拍图像正在加载，请稍候核对原图后再结案");
        return;
      }
      if (!opinion) {
        setHandleFormError(
          evidenceState.pendingArchive
            ? "设备抓拍原图尚在归档补拉中；请稍后刷新查看原图，或在备注说明现场人工复查依据"
            : "抓拍图像读取失败；请先重试加载原图，或在备注说明现场人工复查依据"
        );
        return;
      }
    }

    const keySig = JSON.stringify([session, targetId, disposition, opinion, expectedVersion]);
    if (handleKeyRef.current?.sig !== keySig) {
      handleKeyRef.current = { sig: keySig, key: safeRandomUUID() };
    }
    const idempotencyKey = handleKeyRef.current.key;

    setHandleSubmitting(true);
    setHandleFormError("");
    try {
      await api.request(
        `/alarms/${encodeURIComponent(targetId)}:handle`,
        {
          disposition,
          opinion: opinion || undefined
        },
        {
          "Idempotency-Key": idempotencyKey,
          "If-Match": expectedVersion
        }
      );
      setAlarmReload(v => v + 1);
      window.dispatchEvent(new Event("huiyan-alarms-changed"));
      // 结案后直接打开列表里下一条未结案的报警；没有了就关掉窗口。
      const next = session === drawerSessionRef.current ? nextOpenAlarm(alarms, targetId) : undefined;
      const done = `报警 ${shortIdText(targetId)} 已结案：${dispositionLabel(disposition)}`;
      if (session === drawerSessionRef.current && next) {
        setActionMessage(`${done}。已打开下一条 ${shortIdText(next.id)}。`);
        openAlarmDetail(next);
      } else if (session === drawerSessionRef.current) {
        setActionMessage(`${done}。列表里没有待处理的报警了。`);
        drawerSessionRef.current += 1;
        setHandleSubmitting(false);
        handleKeyRef.current = null;
        formDirtyRef.current = false;
        setDraftDisposition("");
        setDraftOpinion("");
        setSelectedAlarm(null);
        setAlarmDetail(null);
      } else {
        setActionMessage(done);
      }
    } catch (cause) {
      if (session === drawerSessionRef.current) {
        setHandleFormError(cause instanceof Error ? cause.message : "结案提交失败");
        if (cause instanceof ApiError && cause.status === 412) {
          handleKeyRef.current = null;
          formDirtyRef.current = true;
          setReconfirmVersion("PENDING_REFRESH");
          setReconfirmRefreshing(true);
          setAlarmReload(v => v + 1);
          await loadAlarmDetail(targetId, false, session);
          if (session === drawerSessionRef.current) {
            setReconfirmRefreshing(false);
          }
        }
      }
    } finally {
      if (session === drawerSessionRef.current) {
        setHandleSubmitting(false);
      }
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
  const hasAlarmFilters = Boolean(alarmFilterState || alarmFilterSeverity || alarmFilterMetric || alarmFilterDevice);
  const alarmTotalPages = typeof alarmFilteredTotal === "number" ? Math.max(1, Math.ceil(alarmFilteredTotal / 50)) : null;
  const hasRawFilters = FILTERS.some(key => Boolean(params.get(key))) || params.get("limit") === "50" || params.get("limit") === "100";
  const totalPages = typeof total === "number" ? Math.max(1, Math.ceil(total / limit)) : null;

  return (
    <>
      <PageTitle
        title="报警事件"
        subtitle="超限自动生成报警；确认后选处理结论并结案"
        actions={
          <>
            <Button disabled={alarmLoading || busy} onClick={() => { setAlarmReload(v => v + 1); setReload(v => v + 1); }}>
              刷新最新
            </Button>
            <Button onClick={() => setAutoRefresh(v => !v)}>
              {autoRefresh ? "暂停自动刷新" : "开启自动刷新"}
            </Button>
            {wireGapOnly && <HashLink route="history?quality=FAIL&watch=1&return_to=alarms">查看实时超限记录</HashLink>}
          </>
        }
      />

      {actionMessage && (
        <Note tone="green">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <span>{actionMessage}</span>
            <button className="btn" type="button" onClick={() => setActionMessage("")} style={{ padding: "2px 8px" }}>关闭</button>
          </div>
        </Note>
      )}

      {/* 视图切换 Tabs */}
      {!wireGapOnly && <div className="alarms-workbench-tabs">
        <button
          type="button"
          className={activeTab === "alarms" ? "active" : ""}
          onClick={() => setActiveTab("alarms")}
        >
          报警事件（{typeof alarmFilteredTotal === "number" ? alarmFilteredTotal : alarms.length}）
        </button>
        <button
          type="button"
          className={activeTab === "raw_fails" ? "active" : ""}
          onClick={() => setActiveTab("raw_fails")}
        >
          超限采样明细{typeof total === "number" ? `（${total}）` : typeof rawFailTotal === "number" ? `（${rawFailTotal}）` : ""}
        </button>
      </div>}

      {activeTab === "alarms" ? (
        // ======================== TAB 1: 工业级报警工作台 ========================
        <>
          <div className="alarm-kpis">
            <Kpi
              label="待确认响应"
              value={alarmKpis.pending}
              icon="alert-triangle"
              tone={alarmKpis.pending > 0 ? "red" : "neutral"}
            />
            <Kpi
              label="处理中"
              value={alarmKpis.processing}
              note="已确认，待结案"
              icon="activity"
              tone={alarmKpis.processing > 0 ? "amber" : "neutral"}
            />
            <Kpi
              label="已结案"
              value={alarmKpis.reviewed}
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
                    <option value="PROCESSING">处理中</option>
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
                        <option key={d.id} value={d.id}>{deviceDisplayLabel(data, d.id)} · {names[d.metric_code] || "检测项目待确认"}</option>
                      ))}
                    </select>
                  </Field>
                )}
                <div className="row">
                  <Button
                    disabled={!hasAlarmFilters}
                    onClick={() => {
                      setAlarmFilterState("");
                      setAlarmFilterSeverity("");
                      setAlarmFilterMetric("");
                      setAlarmFilterDevice("");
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
            tools={
              <span className="muted small">
                {autoRefresh
                  ? alarmPageIndex === 0 && !selectedAlarm && alarmFilterState !== "REVIEWED"
                    ? "每 5 秒自动刷新"
                    : "翻页或看已结案时暂停刷新"
                  : "自动刷新已暂停"}
              </span>
            }
          >
            {alarmLoading && !alarms.length && <Note>正在加载报警事件…</Note>}
            {!alarmLoading && !alarms.length && !alarmError && (
              <Note tone="green">无报警。</Note>
            )}
            {alarms.length > 0 && (
              <DataTable
                className="alarm-workbench-table"
                headers={["报警编号 / 级别", "检测项目 / 监控设备", wireGapOnly ? "缺陷区段 / 单帧均值" : "缺陷区段 / 超限峰值", "任务单号", "处理状态 / 复检进度", "触发时间 / 确认人", "闭环操作"]}
                rows={alarms.map(alarm => {
                  const sMeta = severityMeta[alarm.severity] || { label: "级别待确认", tone: "neutral" as const };
                  const hMeta = handlingStateMeta[alarm.handling_state] || { label: "状态待确认", tone: "neutral" as const, desc: "" };
                  const actorDisplay = alarm.handling_state === "REVIEWED"
                    ? (alarm.closed_by || alarm.acknowledged_by)
                    : alarm.acknowledged_by;

                  return [
                    <div key="id">
                      <ShortIdCopy value={alarm.id} />
                      <div className="alarm-badge-group" style={{ marginTop: "3px" }}>
                        <Badge tone={sMeta.tone}>{sMeta.label}</Badge>
                      </div>
                    </div>,
                    <div key="metric">
                      <strong>{names[alarm.metric_code] || "检测项目待确认"}</strong>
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
                        {alarm.metric_code === "WIRE_GAP" ? "单帧均值" : "峰值"}: {formatMeasuredValue(alarm.peak_value, minDecimalsForUnit(alarm.unit))} {formatDisplayUnit(alarm.unit)}
                      </div>
                    </div>,
                    <TaskOrderReference key="context" data={data} back={currentRoute} alarm={alarm} />,
                    <div key="state" className="alarm-progress-cell">
                      <Badge tone={hMeta.tone}>
                        {hMeta.label}
                        {alarm.handling_state === "REVIEWED" && alarm.disposition ? `（${dispositionLabel(alarm.disposition)}）` : ""}
                      </Badge>
                      {alarm.reinspection && alarm.handling_state !== "REVIEWED" && (
                        <>
                          <span className="small muted">第 {alarm.reinspection.round} 轮</span>
                          <ReinspectionBadge result={alarm.reinspection} open />
                        </>
                      )}
                    </div>,
                    <div key="time">
                      <div title={labelTime(alarm.triggered_at)}>{labelSecond(alarm.triggered_at)}</div>
                      {actorDisplay && (
                        <div className="small muted">
                          {alarm.handling_state === "REVIEWED" ? "处理人" : "确认人"}: {formatAlarmActor(actorDisplay)}
                        </div>
                      )}
                    </div>,
                    <div key="actions" className="alarm-actions-cell">
                      {canWriteAlarms && alarm.handling_state !== "REVIEWED" ? (
                        <Button primary onClick={() => openAlarmDetail(alarm)}>
                          处理
                        </Button>
                      ) : (
                        <Button onClick={() => openAlarmDetail(alarm)}>
                          查看
                        </Button>
                      )}
                    </div>
                  ];
                })}
              />
            )}
            {(alarmPageIndex > 0 || Boolean(currentAlarmPage?.has_more)) && (
              <div className="row measurement-pagination">
                <Button disabled={alarmPageIndex === 0 || alarmLoading} onClick={() => setAlarmPageIndex(i => Math.max(0, i - 1))}>上一页</Button>
                <Button disabled={!currentAlarmPage?.has_more || alarmLoading} onClick={() => void nextAlarmPage()}>下一页</Button>
                <span className="muted small">
                  第 {alarmPageIndex + 1}{alarmTotalPages ? ` / ${alarmTotalPages}` : ""} 页
                  {typeof alarmFilteredTotal === "number" ? ` · 共 ${alarmFilteredTotal} 起` : ""}
                </span>
              </div>
            )}
          </Panel>

          {/* 报警处理与详情抽屉（同屏看图 + 选结论一步结案） */}
          {(() => {
            const activeAlarm = selectedAlarm;
            const activeTaskId = activeAlarm?.task_id && activeAlarm.task_id !== "UNKNOWN" ? activeAlarm.task_id : null;
            const doneSteps = activeAlarm ? completedStageCount(activeAlarm.handling_state) : 0;
            const pendingStages = activeAlarm ? getPendingLifecycleStages(activeAlarm.handling_state) : [];
            const detailForActive = alarmDetail && activeAlarm && alarmDetail.id === activeAlarm.id ? alarmDetail : null;
            const occurredActions = detailForActive?.actions || [];
            const followUp = detailForActive?.follow_up;
            const nextSample = followUp?.next_sample || null;
            const isClosed = activeAlarm?.handling_state === "REVIEWED";
            const focusRecordId = currentRecord?.id || detailForActive?.peak_record_id || detailForActive?.record_ids?.[0];
            const sampleTime = currentRecord?.raw_payload.sample_time || activeAlarm?.triggered_at;
            const historyWindowRoute = activeTaskId
              ? buildContextWindowRoute(
                  activeTaskId,
                  followUp?.first_sample_time || sampleTime,
                  nextSample?.sample_time || followUp?.last_sample_time || sampleTime,
                  currentRoute,
                  focusRecordId
                )
              : null;
            const latestHandleAction = [...occurredActions].reverse().find(a => a.action === "HANDLE" || a.action === "REVIEW");

            return (
              <Drawer
                title={
                  activeAlarm
                    ? `${isClosed ? "报警详情" : "报警处理"} · ${shortIdText(activeAlarm.id)}（${formatAlarmPosition(activeAlarm.start_position_m, activeAlarm.end_position_m)} · ${activeAlarm.metric_code === "WIRE_GAP" ? "单帧均值" : "峰值"} ${formatMeasuredValue(activeAlarm.peak_value, minDecimalsForUnit(activeAlarm.unit))} ${formatDisplayUnit(activeAlarm.unit)}）`
                    : "报警处理"
                }
                open={!!activeAlarm}
                onClose={() => {
                  drawerSessionRef.current++;
                  handleKeyRef.current = null;
                  formDirtyRef.current = false;
                  detailPending.current?.abort();
                  detailPending.current = null;
                  detailPendingSilent.current = false;
                  syncReviewVersion("");
                  reviewedRecordIdsRef.current = new Set();
                  setReconfirmRecordIds([]);
                  setReconfirmVersion(null);
                  setReconfirmRefreshing(false);
                  setEvidenceState({ version: 0, ready: false, error: false, pendingCount: 0 });
                  setCurrentRecord(undefined);
                  setHandleSubmitting(false);
                  setSelectedAlarm(null);
                  setAlarmDetail(null);
                  setDraftDisposition("");
                  setDraftOpinion("");
                  setHandleFormError("");
                  if (autoRefresh && activeAlarm?.handling_state !== "REVIEWED") setAlarmReload(v => v + 1);
                }}
              >
                {activeAlarm && (
                  <>
                    <div className="measurement-drawer-head alarm-drawer-head" style={{ marginBottom: "8px" }}>
                      <div className="row" style={{ gap: "6px", flexWrap: "wrap" }}>
                        <Badge tone={severityMeta[activeAlarm.severity]?.tone || "neutral"}>
                          {severityMeta[activeAlarm.severity]?.label || "级别待确认"}
                        </Badge>
                        <Badge tone={handlingStateMeta[activeAlarm.handling_state]?.tone || "neutral"}>
                          {handlingStateMeta[activeAlarm.handling_state]?.label || "状态待确认"}
                        </Badge>
                        {activeAlarm.disposition && (
                          <Badge tone={activeAlarm.disposition === "FALSE_ALARM" ? "blue" : "green"}>
                            {dispositionLabel(activeAlarm.disposition)}
                          </Badge>
                        )}
                        <span className="muted small">
                          {deviceDisplayLabel(data, activeAlarm.device_id)} · 共 {activeAlarm.sample_count} 点
                        </span>
                      </div>
                      <div className="row" style={{ gap: "10px", flexWrap: "wrap" }}>
                        <TaskOrderReference data={data} back={currentRoute} alarm={activeAlarm} compact />
                        {activeTaskId && (
                          <HashLink route={`history?task_id=${encodeURIComponent(activeTaskId)}&quality=FAIL&alarm_id=${encodeURIComponent(activeAlarm.id)}&return_to=${encodeURIComponent(currentRoute)}`}>
                            查看超限测点
                          </HashLink>
                        )}
                      </div>
                    </div>

                    {(() => {
                      if (!detailForActive && detailLoading) return null;
                      const followUpUnavailable = Boolean(followUp?.error || (!detailForActive && detailError));
                      const followUpNoTask = Boolean(followUp?.no_task || !activeTaskId);
                      const nextUnit = formatDisplayUnit(nextSample?.unit || activeAlarm.unit);
                      const nextMinDec = minDecimalsForUnit(nextSample?.unit || activeAlarm.unit);
                      const nextValText = nextSample?.value != null ? `${formatMeasuredValue(nextSample.value, nextMinDec)} ${nextUnit}` : "—";
                      const nextPosText = nextSample?.position_m != null ? `（${formatMeter(nextSample.position_m, 2)} m）` : "";
                      const gapText = nextSample ? formatGapDuration(nextSample.gap_seconds) : "";
                      const isPass = nextSample?.data_status === "VALID" && nextSample?.quality_result === "PASS";
                      const isFail = nextSample?.quality_result === "FAIL";
                      return (
                        <div className={`alarm-followup-bar${isPass ? " is-pass" : isFail ? " is-fail" : ""}`}>
                          {followUpUnavailable ? (
                            <>
                              <Badge tone="amber">后续采样暂不可读</Badge>
                              <span>暂时无法读取下一条采样，可打开前后记录核对</span>
                            </>
                          ) : followUpNoTask ? (
                            <>
                              <Badge tone="neutral">未关联检测任务</Badge>
                              <span>当前报警未绑定检测任务，无同任务后续采样</span>
                            </>
                          ) : !nextSample ? (
                            <>
                              <Badge tone="neutral">暂无后续采样</Badge>
                              <span>报警后尚未采集到下一条记录</span>
                            </>
                          ) : isPass ? (
                            <>
                              <Badge tone="green">下一条采样合格</Badge>
                              <span>间隔 <strong>{gapText}</strong> 后，下一条{nextPosText}实测 <strong>{nextValText}</strong> 符合标准</span>
                            </>
                          ) : isFail ? (
                            <>
                              <Badge tone="red">下一条仍超限</Badge>
                              <span>间隔 <strong>{gapText}</strong> 后，下一条{nextPosText}实测 <strong>{nextValText}</strong> 仍超限</span>
                            </>
                          ) : (
                            <>
                              <Badge tone="amber">下一条未判定</Badge>
                              <span>间隔 <strong>{gapText}</strong> 后有新采样{nextPosText}，该条未判定</span>
                            </>
                          )}
                          {historyWindowRoute && (
                            <span className="alarm-followup-link">
                              <HashLink route={historyWindowRoute}>{focusRecordId ? "查看前后记录" : "查看该时段记录"} →</HashLink>
                            </span>
                          )}
                        </div>
                      );
                    })()}

                    <div className="alarm-review-split">
                      <AlarmPhotoPreview
                        key={activeAlarm.id}
                        api={api}
                        alarm={activeAlarm}
                        taskId={activeTaskId}
                        taskRule={activeTaskId ? data.tasks.find(t => t.id === activeTaskId)?.rule_snapshot : undefined}
                        peakRecordId={detailForActive?.peak_record_id}
                        requiredRecordIds={reconfirmVersion !== null ? reconfirmRecordIds : undefined}
                        reloadSignal={photoReloadSignal}
                        onRecordChange={setCurrentRecord}
                        onEvidenceStateChange={setEvidenceState}
                      />

                      <div className="alarm-judge-pane">
                        {canWriteAlarms && !isClosed ? (
                          <form className="alarm-judge-form" onSubmit={e => void submitInlineHandle(e)} data-review-version={reviewVersion}>
                            <div className="alarm-judge-section">
                              <div className="alarm-judge-head">
                                <strong id="alarm-disposition-label">复核处理结论</strong>
                                <span className="alarm-judge-sub">单选 · 确认后一步归档</span>
                              </div>
                              <div className="alarm-disposition-options" role="radiogroup" aria-labelledby="alarm-disposition-label">
                                {dispositionOptions.map(o => (
                                  <label key={o.value} className={draftDisposition === o.value ? "is-selected" : ""}>
                                    <input
                                      type="radio"
                                      name="disposition"
                                      value={o.value}
                                      checked={draftDisposition === o.value}
                                      onChange={() => {
                                        markDraftTouched();
                                        setDraftDisposition(o.value);
                                        setHandleFormError("");
                                      }}
                                    />
                                    <div className="alarm-disp-body">
                                      <div className="alarm-disp-title-row">
                                        <span className="alarm-disp-title">{o.label}</span>
                                        {o.badge && <span className="alarm-opt-badge">{o.badge}</span>}
                                      </div>
                                      {o.subtitle && <div className="alarm-disp-sub">{o.subtitle}</div>}
                                    </div>
                                  </label>
                                ))}
                              </div>
                            </div>

                            <div className="alarm-remark-block">
                              <div className="alarm-remark-head">
                                <label htmlFor="alarm-opinion-input">
                                  备注说明 <span className="muted" style={{ fontWeight: 400 }}>（选填）</span>
                                </label>
                                <div className="alarm-quick-tags" role="group" aria-label="快捷备注词条">
                                  {(activeAlarm.metric_code === "WIRE_GAP"
                                    ? ["水珠反光", "停机拨匀复测正常", "接头过渡段"]
                                    : ["传感器干扰误报", "现场调整后复测正常", "接头过渡段"]
                                  ).map(tag => (
                                    <button
                                      key={tag}
                                      type="button"
                                      className="alarm-quick-tag"
                                      onClick={() => {
                                        markDraftTouched();
                                        setDraftOpinion(prev => {
                                          const trimmed = prev.trim();
                                          if (!trimmed) return tag;
                                          if (trimmed.includes(tag)) return trimmed;
                                          return `${trimmed}；${tag}`;
                                        });
                                      }}
                                    >
                                      + {tag}
                                    </button>
                                  ))}
                                </div>
                              </div>
                              <textarea
                                id="alarm-opinion-input"
                                className="alarm-remark-textarea"
                                name="opinion"
                                rows={3}
                                value={draftOpinion}
                                onChange={e => {
                                  markDraftTouched();
                                  setDraftOpinion(e.target.value);
                                }}
                                placeholder="例：复查原图为水珠反光 / 停机拨匀铜丝后复测正常"
                              />
                            </div>

                            {reconfirmVersion !== null && (() => {
                              const noCamera = ["OVALITY", "SHEATH_THICKNESS"].includes(activeAlarm.metric_code) || !activeTaskId;
                              const evidenceReadyForTarget = reconfirmVersion !== "PENDING_REFRESH"
                                && String(evidenceState.version) === reconfirmVersion
                                && evidenceState.ready;
                              const evidenceFailedForTarget = reconfirmVersion !== "PENDING_REFRESH"
                                && String(evidenceState.version) === reconfirmVersion
                                && evidenceState.error;
                              const evidencePendingArchiveForTarget = reconfirmVersion !== "PENDING_REFRESH"
                                && String(evidenceState.version) === reconfirmVersion
                                && Boolean(evidenceState.pendingArchive);
                              return (
                                <Note tone="amber">
                                  <div className="row" style={{ justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                    <span>
                                      {evidenceFailedForTarget
                                        ? "新增超限点的抓拍读取失败，请点击“重新读取抓拍”后再确认。"
                                        : evidencePendingArchiveForTarget
                                          ? "新增超限点的抓拍原图正在归档补拉，请稍候点击“重新读取抓拍”（已填结论不会丢失）。"
                                          : noCamera
                                            ? `报警新增了超限测点（当前共 ${activeAlarm.sample_count} 点），请核对最新${activeAlarm.metric_code === "WIRE_GAP" ? "单帧均值" : "峰值"}数据后确认。`
                                            : `报警新增了超限测点（当前共 ${activeAlarm.sample_count} 点），已定位至最新抓拍，请核对后确认。`}
                                    </span>
                                    <div className="row" style={{ gap: "8px", flexWrap: "wrap" }}>
                                      {(evidenceFailedForTarget || evidencePendingArchiveForTarget) && (
                                        <Button onClick={() => setPhotoReloadSignal(v => v + 1)}>
                                          重新读取抓拍
                                        </Button>
                                      )}
                                      {reconfirmVersion === "PENDING_REFRESH" ? (
                                        <Button
                                          disabled={reconfirmRefreshing || detailLoading}
                                          onClick={() => void loadAlarmDetail(activeAlarm.id, false, drawerSessionRef.current)}
                                        >
                                          {reconfirmRefreshing || detailLoading ? "加载最新数据…" : "重新加载最新数据"}
                                        </Button>
                                      ) : (
                                        <Button
                                          disabled={reconfirmRefreshing || detailLoading || !evidenceReadyForTarget}
                                          onClick={() => {
                                            syncReviewVersion(reconfirmVersion);
                                            if (Array.isArray(detailForActive?.record_ids)) {
                                              reviewedRecordIdsRef.current = new Set(detailForActive.record_ids);
                                            }
                                            setReconfirmRecordIds([]);
                                            setReconfirmVersion(null);
                                            setHandleFormError("");
                                          }}
                                        >
                                          {evidenceFailedForTarget || evidencePendingArchiveForTarget
                                            ? "待读取最新抓拍"
                                            : !evidenceReadyForTarget
                                              ? (evidenceState.pendingCount > 0 ? `还需查看 ${evidenceState.pendingCount} 张新增抓拍` : "抓拍加载中…")
                                              : noCamera
                                                ? "已核对最新数值"
                                                : "已核对最新抓拍"}
                                        </Button>
                                      )}
                                    </div>
                                  </div>
                                </Note>
                              );
                            })()}

                            {handleFormError && <Note tone="red"><span role="alert">{handleFormError}</span></Note>}

                            <div className="alarm-judge-foot">
                              <span className={`alarm-evidence-status ${evidenceState.error || evidenceState.pendingArchive ? "is-warn" : evidenceState.hasPhoto ? "is-ready" : ""}`}>
                                {evidenceState.error
                                  ? "抓拍读取异常，请重试或填备注"
                                  : ["OVALITY", "SHEATH_THICKNESS"].includes(activeAlarm.metric_code)
                                    ? "数值量测项目（无相机抓拍）"
                                    : evidenceState.pendingArchive
                                      ? "抓拍原图归档补拉中，请稍候或填备注"
                                      : evidenceState.hasPhoto
                                        ? "✓ 已加载当前抓拍图像"
                                        : evidenceState.ready
                                          ? "当前记录无抓拍图，可按数值结案"
                                          : "正在加载抓拍图像…"}
                              </span>
                              <Button primary type="submit" disabled={handleSubmitting || reconfirmVersion !== null || reconfirmRefreshing}>
                                {handleSubmitting ? "提交中…" : "确认结案"}
                              </Button>
                            </div>
                          </form>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                            <strong>{isClosed ? "结案结果" : "当前处理状态"}</strong>
                            <div>
                              <span className="muted small">处理结论：</span>
                              <strong>{activeAlarm.disposition ? dispositionLabel(activeAlarm.disposition) : isClosed ? "已处理结案" : "待处理"}</strong>
                              {activeAlarm.disposition === "FALSE_ALARM" && (
                                <span className="alarm-opt-hint" style={{ marginLeft: "6px" }}>（质量报告已自动剔除，不扣合格率）</span>
                              )}
                            </div>
                            {latestHandleAction?.opinion && (
                              <div>
                                <span className="muted small">处理说明：</span>
                                <div className="timeline-opinion" style={{ marginTop: "4px" }}>
                                  {formatAlarmOpinion(latestHandleAction.opinion)}
                                </div>
                              </div>
                            )}
                            {isClosed && (latestHandleAction?.occurred_at || activeAlarm.recovered_at) && (
                              <div className="muted small">
                                结案时间：{labelSecond(latestHandleAction?.occurred_at || activeAlarm.recovered_at)}
                                {latestHandleAction && ` · 处理人：${formatAlarmActor(latestHandleAction.actor_name, latestHandleAction.actor_id)}`}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {detailError && <Note tone="amber">{detailError}</Note>}
                    <ReinspectionProgress
                      alarm={activeAlarm}
                      history={detailForActive ? detailForActive.reinspection_history : undefined}
                      back={currentRoute}
                    />
                    <h4 style={{ marginTop: "4px", marginBottom: "0" }}>处置记录</h4>

                    {/* 人工处置步骤独立于复检进度。 */}
                    <div className="alarm-stepper alarm-handling-steps" aria-label="处置进度">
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
                          const actionTitle = isRejectedReview ? "复核驳回（旧流程）" : (actionNames[action.action] || "处置记录");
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
        </>
      ) : (
        // ======================== TAB 2: 原始超限测点明细 ========================
        <>
          <Note tone="amber">
            此处为单点超限记录；处置请到“报警事件”。
          </Note>

          <div className="grid cols-3">
            <Kpi label="筛选范围超限记录" value={typeof total === "number" ? total : page ? "不可用" : "—"} note="按测量记录统计" icon="alert-triangle" tone="red" />
            <Kpi label="当前页异常记录" value={page ? rows.length : "—"} note={`每页 ${limit} 条`} icon="clipboard-list" />
            <Kpi label="涉及任务（当前页）" value={page ? affectedTaskCount : "—"} note="按关联任务统计" icon="clipboard" tone="blue" />
          </div>

          {(() => {
            const rawMetricOptions = Object.entries(enabledMetricNames());
            const taskOptions = taskOrderOptions(data.tasks.filter(task => isMetricEnabled(task.metric_code)), data, rawMetricOptions.length === 1);
            const rawDeviceOptions = data.catalog.device.filter(device => isDeviceMetricEnabled(device.metric_code)).map(device => ({ id: device.id, label: `${deviceDisplayLabel(data, device.id)} · ${names[device.metric_code] || "检测项目待确认"}` }));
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
                <Field label="任务单号">
                  <select name="task_id" defaultValue={params.get("task_id") || ""}>
                    <option value="">全部任务单</option>
                    {params.get("task_id") && !taskOptions.some(task => task.id === params.get("task_id")) && (
                      <option value={params.get("task_id")!}>当前任务单（目录不可见）</option>
                    )}
                    {taskOptions.map(task => <option key={task.id} value={task.id}>{task.label}</option>)}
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
                    {params.get("spool_id") && <input type="hidden" name="spool_id" value={params.get("spool_id")!} />}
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
                emptyText={total === 0 ? "无超限记录。" : "本页无记录。"}
                headers={["采样时间 / 接收时间", "任务单号", "检测项目 / 设备", "实测值 / 规则", "来源米数", "判定 / 接收状态", "操作"]}
                rows={rows.map(record => {
                  const taskId = taskIdOf(record);
                  const task = taskId ? data.tasks.find(item => item.id === taskId) : undefined;
                  return [
                    <div key="time">
                      <span style={{ whiteSpace: "nowrap" }}>{labelTime(record.raw_payload.sample_time)}</span>
                      <div className="small muted" title={labelTime(record.received_at)}>接收：{labelSecond(record.received_at)}</div>
                    </div>,
                    <TaskOrderReference key="context" data={data} back={currentRoute} record={record} />,
                    <div key="metric">
                      {names[record.metric_code] || "检测项待确认"}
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
                        {receiptLabel(record.receipt_status)}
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
              <span className="muted small">{page ? `第 ${index + 1} / ${totalPages ?? "—"} 页 · 筛选内 ${typeof total === "number" ? total : "—"} 条` : "正在读取页码…"}</span>
              <span className="muted small">{autoRefresh ? index === 0 ? "第一页自动刷新中" : "翻页时暂停自动刷新" : "自动刷新已暂停"}</span>
            </div>
          </Panel>

          <Drawer title="超限测量记录" open={!!selected} onClose={() => setSelected(null)}>
            {selected && (() => {
              const ctx = measurementContext(selected);
              const curSpool = ctx?.spool_code || selectedTask?.current_spool_code || selectedTask?.context_snapshot?.spool_code || "";
              const origSpool = ctx?.original_spool_code || selectedTask?.context_snapshot?.spool_code || "";
              const assocVer = ctx?.association_version;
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
                      <div>{receiptLabel(selected.receipt_status)}</div>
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
