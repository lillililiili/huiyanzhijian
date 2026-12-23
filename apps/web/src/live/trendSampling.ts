import type { ECharts, LineSeriesOption } from 'echarts';
import type { Rule } from './api';
import type { TrendSample } from './taskTrend';
import { detectionTrendPlot, trendBreaks } from './detectionTrend';
import { compareDecimal } from './defectMatch';
import { plotTime } from './sampleTime';

function compare(a: TrendSample, b: TrendSample) {
  if (a.value === b.value) return 0;
  return Number(a.value) - Number(b.value) || (compareDecimal(a.value,b.value) ?? 0);
}

// Input is sorted by sample time. Keep the original objects for tooltips and drill-down.
export function sampleTrend<T extends TrendSample>(
  points: T[], pixels: number, start = 0, end = 100, breaks = trendBreaks(points)
): T[] {
  if (points.length <= 2500 || points.length <= pixels * 4 || pixels <= 0) return points;
  const time = (i: number) => plotTime(points[i].raw_payload.sample_time);
  const first = time(0), span = time(points.length-1) - first;
  const left = first + span * start / 100, right = first + span * end / 100;
  function bound(timestamp: number, upper: boolean) {
    let lo = 0, hi = points.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (upper ? time(mid) <= timestamp : time(mid) < timestamp) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  // One neighbour on either side preserves lines crossing the viewport edges.
  const from = Math.max(0,bound(left,false) - 1), to = Math.min(points.length,bound(right,true) + 1);
  if (to - from <= pixels * 4) return points.slice(from,to);
  const keep = new Uint8Array(to-from);
  let bucket = -1, min = -1, max = -1;
  function finish(last: number) {
    keep[last-from] = 1;
    if (min >= 0) keep[min-from] = keep[max-from] = 1;
  }
  for (let i = from; i < to; ++i) {
    const x = right === left ? 0 : Math.max(0,Math.min(pixels-1,Math.floor((time(i)-left)*pixels/(right-left))));
    if (x !== bucket) {
      if (i > from) finish(i-1);
      bucket = x;
      keep[i-from] = 1;
      min = max = -1;
    }
    const p = points[i];
    if (breaks.has(p)) keep.fill(1,Math.max(0,i-from-1),i-from+1);
    if (p.raw_payload.data_status !== 'VALID' || p.value === null || !Number.isFinite(Number(p.value))) {
      // Preserve both ends of each gap as well as the missing sample itself.
      keep.fill(1,Math.max(0,i-from-1),i-from+2);
      continue;
    }
    if (p.quality_result === 'FAIL') keep[i-from] = 1;
    if (min < 0 || compare(p, points[min]) < 0) min = i;
    if (max < 0 || compare(p, points[max]) > 0) max = i;
  }
  finish(to-1);
  const result: T[] = [];
  for (let i = from; i < to; ++i) if (keep[i-from]) result.push(points[i]);
  return result;
}

export type ZoomRange = {start: number; end: number};

export function computeZoomedMean<T extends TrendSample>(
  rows: T[], range: ZoomRange = {start: 0, end: 100}
): { mean: number | null; count: number; isZoomed: boolean; fromTime: string | null; toTime: string | null } {
  const start = Math.max(0, Math.min(100, range.start));
  const end = Math.max(start, Math.min(100, range.end));
  const isZoomed = start > 0.01 || end < 99.99;
  if (!rows.length) return { mean: null, count: 0, isZoomed, fromTime: null, toTime: null };
  const first = plotTime(rows[0].raw_payload.sample_time);
  const last = plotTime(rows[rows.length - 1].raw_payload.sample_time);
  const span = last - first;
  const left = first + span * start / 100;
  const right = first + span * end / 100;
  let sum = 0;
  let count = 0;
  let fromTime: string | null = null;
  let toTime: string | null = null;
  for (const r of rows) {
    const t = plotTime(r.raw_payload.sample_time);
    if (isZoomed && (t < left || t > right)) continue;
    if (fromTime === null) fromTime = r.raw_payload.sample_time;
    toTime = r.raw_payload.sample_time;
    if (r.raw_payload.data_status !== 'VALID' || r.value === null) continue;
    const n = Number(r.value);
    if (!Number.isFinite(n)) continue;
    sum += n;
    count++;
  }
  return { mean: count > 0 ? sum / count : null, count, isZoomed, fromTime, toTime };
}

type Zoom = {start?: number; end?: number};

export function bindDetectionTrend<T extends TrendSample>(
  chart: ECharts, rows: T[], unit: string, rule: Rule | undefined, onSelect: (row: T) => void,
  onZoomRangeChange?: (range: ZoomRange) => void
) {
  // The overview, both axes and the snapshot always reflect every original sample.
  const breaks = trendBreaks(rows);
  const full = detectionTrendPlot(rows,unit,rule,breaks);
  const width = () => Math.floor(chart.getWidth?.() || 0) - 54 - 24;
  let pixels = width();
  const currentZoom = () => (chart.getOption?.()?.dataZoom as Zoom[] | undefined)?.[0];
  let zoom = currentZoom();
  let displayed = rows;
  let plotted = full.plotted;
  const emitZoom = () => {
    if (!onZoomRangeChange) return;
    const start = typeof zoom?.start === 'number' && Number.isFinite(zoom.start) ? zoom.start : 0;
    const end = typeof zoom?.end === 'number' && Number.isFinite(zoom.end) ? zoom.end : 100;
    onZoomRangeChange({ start, end });
  };
  function render(initial: boolean) {
    const next = sampleTrend(rows,pixels,zoom?.start,zoom?.end,breaks);
    if (!initial && next === displayed) return;
    displayed = next;
    const view = displayed === rows ? full : detectionTrendPlot(displayed,unit,rule,breaks);
    plotted = view.plotted;
    const main = (view.option.series as LineSeriesOption[])[0];
    const overview = (full.option.series as LineSeriesOption[])[1];
    if (initial) chart.setOption({...full.option, series:[main,overview], tooltip:view.option.tooltip});
    else chart.setOption({series:[main],tooltip:view.option.tooltip},{silent:true});
  }
  function onZoom(event: unknown) {
    const e = event as Zoom & {batch?: Zoom[]};
    const range = e.batch?.[0] ?? e;
    zoom = range.start === undefined || range.end === undefined ? currentZoom() : range;
    emitZoom();
    render(false);
  }
  function onResize() {
    if (width() === pixels) return;
    pixels = width();
    render(false);
  }
  function select(event: unknown) {
    const e = event as {componentType?:string; seriesIndex?: number; dataIndex?: number};
    if (e.componentType !== 'series' || (e.seriesIndex ?? 0) !== 0 || e.dataIndex === undefined) return;
    const point = plotted[e.dataIndex];
    if (point) onSelect(point);
  }
  render(true);
  emitZoom();
  chart.on('updated',onResize);
  chart.on('datazoom',onZoom);
  chart.on('click',select);
  return () => {
    chart.off?.('updated',onResize);
    chart.off?.('datazoom',onZoom);
    chart.off?.('click',select);
  };
}
