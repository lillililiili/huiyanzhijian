import {TaskActivityPanel} from './ActivityStatus';
import {useTaskOrderSource} from './OdmSource';
import {RecordFilterSwitch} from './RecordFilterSwitch';
import {startVisiblePolling} from '../shared/refreshPolicy';
import {SheathResult} from './SheathResult';
import {DefectExamples, DefectExampleViewer} from './DefectExamples';
import {compactDecimal, detectionLimit, extractMeasurementAvgGapWidth, extractMeasurementCoreSpeed, extractMeasurementProcessWidth, formatMeasuredValue} from './detectionDisplay';
import {formatDisplayUnit, minDecimalsForUnit, precisionHoverTitle} from '../shared/numericFormat';
import {bindDetectionTrend, computeZoomedMean, type ZoomRange} from './trendSampling';
import {readTaskTrend,readTrendDetail,type TrendSample,type TrendSummary} from './taskTrend';
import {compareSampleTime} from './sampleTime';
import './detection-review.css';
import {AdvancedFilters,DateTimeField,ScopedOptions} from "./UxFields";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as echarts from "echarts";
import { PageTitle } from "../ui/PageTitle";
import { Panel } from "../ui/Panel";
import { DataTable } from "../ui/DataTable";
import { Field } from "../ui/Field";
import { Button } from "../ui/Button";
import { Badge } from "../ui/Badge";
import { Note } from "../ui/Note";
import { Drawer } from "../ui/Drawer";
import { HashLink } from "../ui/HashLink";

import { buildMeasurementExport } from "./measurementExport";
import { downloadFile } from "../ui/download";
import { navigate } from "../app/hashRoute";
import { names, quality, measurementJudgment, ruleText, labelTime, labelSecond, deviceDisplayLabel, taskOrderLabel, taskOrderOptions, reasonDisplayLabel, type Rule, type ApiClient, type Measurement, type Page, type Task, type Workspace } from "./api";
import { ShortIdCopy, shortIdText } from "./ShortIdCopy";
import { compareDecimal, measurementContext, measurementTaskId } from "./defectMatch";
import { enabledShortCodes, isAllMetricsEnabled, isDeviceMetricEnabled, isMetricEnabled, isWireGapOnlyMode } from "../shared/metricScope";

export function LiveTrend<T extends TrendSample>({ rows, unit, onSelect, rule, onZoomRangeChange }: { rows: T[]; unit: string; onSelect: (r: T) => void; rule?: Rule; onZoomRangeChange?: (range: ZoomRange) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<echarts.ECharts | null>(null);
  const zoomCb = useRef(onZoomRangeChange);
  zoomCb.current = onZoomRangeChange;
  useEffect(() => {
    if (!host.current) return;
    const chart = echarts.init(host.current); instance.current = chart;
    let raf=0;
    const resize=()=>{
      if(typeof requestAnimationFrame==='function'){
        if(raf)cancelAnimationFrame(raf);
        raf=requestAnimationFrame(()=>{raf=0;if(!chart.isDisposed())chart.resize();});
      }else{
        chart.resize();
      }
    };
    const observer=typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(host.current);window.addEventListener("resize",resize);
    return()=>{if(raf&&typeof cancelAnimationFrame==='function')cancelAnimationFrame(raf);observer?.disconnect();window.removeEventListener("resize",resize);chart.dispose();instance.current=null;};
  },[]);
  useEffect(()=>{
    const chart=instance.current;if(!chart)return;
    return bindDetectionTrend(chart,rows,unit,rule,onSelect,r=>zoomCb.current?.(r));
  },[rows,unit,onSelect,rule?.comparison?.operator,rule?.comparison?.lower,rule?.comparison?.upper]);
  return <div className="review-chart"><div className="review-chart-toolbar"><span className="review-scope-tag">采样时间</span><div className="review-chart-legend"><span>检测值</span>{rule?.comparison&&<span className="is-fail">单点超限</span>}</div><button type="button" className="review-chart-reset" onClick={()=>{instance.current?.dispatchAction({type:'dataZoom',start:0,end:100});zoomCb.current?.({start:0,end:100});}}>恢复全局</button></div><div ref={host} className="chart-host" style={{height:350}} role="img" aria-label="点击数据点查看记录"/><p className="review-zoom-hint">全局范围 <span>拖动滑块查看局部</span></p></div>;
}

function isReading(value: unknown) {
  return (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) && Number.isFinite(Number(value));
}

function ovalityDrawerContent(chosen: Measurement) {
  const rawData=(chosen.raw_payload as any)?.raw?.data as Record<string,unknown>|undefined;
  const obs=rawData?.observation as Record<string,unknown>|undefined;
  const hasAxes=isReading(obs?.diameter_x_mm)&&isReading(obs?.diameter_y_mm);
  if(!hasAxes) return {
    summary: <section className="sheath-thickness-card" aria-label="双向测径仪观测明细" data-testid="ovality-drawer-card"><div className="sheath-card-header"><strong>双向测径仪观测明细</strong><Badge tone="gray">双轴明细缺失</Badge></div><p className="sheath-footnote">未记录 X/Y 轴直径。原测量值为 {chosen.value != null ? formatMeasuredValue(chosen.value, minDecimalsForUnit(chosen.unit)) : "—"} {formatDisplayUnit(chosen.unit)}。</p></section>,
    technical: null
  };
  const dx=String(obs!.diameter_x_mm),dy=String(obs!.diameter_y_mm),nx=Number(dx),ny=Number(dy);
  const major=obs!.major_axis_mm!==undefined?String(obs!.major_axis_mm):String(Math.max(nx,ny));
  const minor=obs!.minor_axis_mm!==undefined?String(obs!.minor_axis_mm):String(Math.min(nx,ny));
  const avgD=obs!.average_diameter_mm!==undefined?String(obs!.average_diameter_mm):((nx+ny)/2).toFixed(6);
  const diffD=obs!.ovality_difference_mm!==undefined?String(obs!.ovality_difference_mm):Math.abs(nx-ny).toFixed(6);
  const centripetalF=obs!.centripetal_ratio_f!==undefined?String(obs!.centripetal_ratio_f):(Math.max(nx,ny)>0?(Math.min(nx,ny)/Math.max(nx,ny)).toFixed(6):"—");
  const regs=obs!.registers as Record<string,unknown>|undefined;
  const posX=obs!.axis1_position_pct??regs?.["0x0203_axis1_position"];
  const posY=obs!.axis2_position_pct??regs?.["0x0205_axis2_position"];
  const positionLabel=(value:unknown)=>isReading(value) ? `光束位置偏移 ${value}%` : "光束位置未上报";
  const modelName=obs!.instrument_model||rawData?.instrument_model;
  return {
    summary: <section className="sheath-thickness-card" aria-label="双向测径仪观测明细" data-testid="ovality-drawer-card">
      <div className="sheath-card-header"><strong>双向测径仪观测明细{typeof modelName==="string" && modelName.trim() ? `（${modelName}）` : ""}</strong></div>
      <div className="sheath-stats-row">
        <div className="sheath-stat-cell"><span className="stat-label">轴 1 测量直径 X (0°—180° 两点距离)</span><strong className="stat-value">{compactDecimal(dx)} <small>mm</small></strong><span className="stat-note">主机 X 轴 · {positionLabel(posX)}</span></div>
        <div className="sheath-stat-cell"><span className="stat-label">轴 2 测量直径 Y (90°—270° 两点距离)</span><strong className="stat-value">{compactDecimal(dy)} <small>mm</small></strong><span className="stat-note">从机 Y 轴 · {positionLabel(posY)}</span></div>
        <div className="sheath-stat-cell"><span className="stat-label">椭圆长轴 a / 短轴 b</span><strong className="stat-value">{compactDecimal(major)} / {compactDecimal(minor)} <small>mm</small></strong><span className="stat-note">椭圆度误差 OvAL = |X−Y| = {compactDecimal(diffD)} mm · 向心率 f(b/a) = {compactDecimal(centripetalF)}</span></div>
        <div className="sheath-stat-cell"><span className="stat-label">平均直径 (X + Y) ÷ 2</span><strong className="stat-value">{compactDecimal(avgD)} <small>mm</small></strong><span className="stat-note">{chosen.unit==='1'?'圆整度 = min(X,Y)÷max(X,Y) = ':'历史不圆度 = 2×(a−b)÷(a+b)×100% = '}{formatMeasuredValue(chosen.value,minDecimalsForUnit(chosen.unit))} {formatDisplayUnit(chosen.unit)}</span></div>
      </div>
      <p className="sheath-footnote">由双轴测径 X/Y 值计算。</p>
    </section>,
    technical: <>
      <div className="sheath-drawer-points">
        <span>主机 X 轴 (202H/42H) · 光束位置偏移 (203H)</span>
        <span>从机 Y 轴 (204H/43H) · 光束位置偏移 (205H)</span>
        <span>平均直径 (201H/41H)</span>
      </div>
      {regs&&<div className="sheath-drawer-points"><span>寄存器：</span><code>200H状态:{String(regs["0x0200_status_word"]??"—")}</code><code>201H均径:{String(regs["0x0201_avg_diameter_001mm"]??"—")}</code><code>202H X径:{String(regs["0x0202_axis1_diameter_001mm"]??"—")}</code><code>203H X位:{String(regs["0x0203_axis1_position"]??"—")}</code><code>204H Y径:{String(regs["0x0204_axis2_diameter_001mm"]??"—")}</code><code>205H Y位:{String(regs["0x0205_axis2_position"]??"—")}</code>{regs["0x003E_run_status"]!==undefined&&<code>3EH运行:{String(regs["0x003E_run_status"])}</code>}</div>}
      {regs?.rx_frame_hex!==undefined&&<div className="sheath-drawer-points"><span>Modbus-RTU 报文帧：</span>{regs.tx_frame_hex!==undefined&&<code>TX: {String(regs.tx_frame_hex)}</code>}<code>RX: {String(regs.rx_frame_hex)}</code></div>}
    </>
  };
}

// 历史列表按入库顺序分页，同一采样时间也可能有多条记录。沿首屏游标查找，保留前页供回翻和完整导出。
async function locateAlarmRecord(
  api: ApiClient, search: URLSearchParams, first: Page<Measurement>, recordId: string, signal: AbortSignal
) {
  const pages = [first];
  const query = new URLSearchParams(search);
  const size = Number(query.get("limit") || 25);
  query.set("limit", "100");
  const cursors = new Set<string>();
  let page = first;
  let count = page.items.length;
  if (first.items.some(row => row.id === recordId)) return { pages, index: 0 };
  while (page.has_more) {
    const cursor = page.next_cursor;
    // 总数被截断时只代表已知下限，后续记录仍可通过游标读取。
    if (!cursor || cursors.has(cursor) || !page.items.length || (!first.total_capped && count >= (first.total ?? 2000))) {
      throw new Error("记录分页异常，请重新查询");
    }
    cursors.add(cursor);
    query.set("cursor", cursor);
    signal.throwIfAborted();
    page = await api.request<Page<Measurement>>(`/measurements?${query}`, undefined, {}, signal);
    if (page.as_of !== first.as_of || page.total !== first.total) throw new Error("查询范围已变化，请重新查询");
    // 按接口上限续读，拆回用户选择的每页条数。仅批次末页需要继续请求的游标。
    let index = -1;
    for (let start = 0; start < page.items.length; start += size) {
      const cachedNext = start + size < page.items.length;
      const items = page.items.slice(start, start + size);
      if (items.some(row => row.id === recordId)) index = pages.length;
      pages.push({
        ...page, items,
        has_more: cachedNext || page.has_more, next_cursor: cachedNext ? null : page.next_cursor,
      });
    }
    if (index >= 0) return { pages, index };
    count += page.items.length;
  }
  return { pages, index: -1 };
}

export function Measurements({ api, data, task, params, live = false }: {api:ApiClient;data:Workspace;task?:Task;params:URLSearchParams;live?:boolean}) {
  const [pages,setPages]=useState<Page<Measurement>[]>([]),[index,setIndex]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [chosen,setChosen]=useState<Measurement|null>(null),[following,setFollowing]=useState(live&&task?.state==="RUNNING"),[exporting,setExporting]=useState(false);
  useEffect(()=>setFollowing(Boolean(live&&task?.state==='RUNNING')),[live,task?.state]);
  const [pageSize,setPageSize]=useState(()=>{const requested=Number(params.get("limit")||"25");return [25,50,100].includes(requested)?requested:25;});
  const [chartRows,setChartRows]=useState<TrendSample[]>([]),[chartError,setChartError]=useState(""),[chartLoaded,setChartLoaded]=useState(false);
  const [chartProgress,setChartProgress]=useState(''),[chartBusy,setChartBusy]=useState(false);
  const [trendSummary,setTrendSummary]=useState<TrendSummary>();
  const [zoomRange,setZoomRange]=useState<ZoomRange>({start:0,end:100});
  const handleZoomRange=useCallback((r:ZoomRange)=>setZoomRange(prev=>Math.abs(prev.start-r.start)<0.001&&Math.abs(prev.end-r.end)<0.001?prev:r),[]);
  const refreshChart=useRef<()=>Promise<void>>();
  const detailRequest=useRef<AbortController>();
  const [detailMessage,setDetailMessage]=useState('');
  const selectRecord=useCallback(async(row:TrendSample)=>{
    detailRequest.current?.abort();
    setDetailMessage('');
    if(!('trendOnly' in row)){setChosen(row);return;}
    if(!task?.id)return;
    const controller=new AbortController();
    detailRequest.current=controller;
    setDetailMessage('正在读取记录详情…');
    try{
      const record=await readTrendDetail(api,task.id,row,controller.signal);
      if(!controller.signal.aborted){setChosen(record);setDetailMessage('');}
    }catch{
      if(!controller.signal.aborted)setDetailMessage('记录详情读取失败，请重新点击该记录。');
    }
  },[api,task?.id]);
  const [chartAsOf,setChartAsOf]=useState<string|undefined>();
  const followTrend=useRef(following);followTrend.current=following;
  const [showFailures,setShowFailures]=useState(false);
  const [showStationaryDrawer,setShowStationaryDrawer]=useState(false);
  const alarmId = task ? null : params.get("alarm_id");
  const filterKey = params.toString();
  const [selection,setSelection] = useState<{key:string;quality:string}>();
  const qualityFilter = alarmId ? "FAIL" : selection?.key === filterKey ? selection.quality : params.get("quality") || "";
  const focusRecordId = !live && !task && !alarmId && !qualityFilter && params.get("task_id") && params.get("from") && params.get("to")
    ? params.get("focus_record_id") : null;
  const alarmMarker = useRef<HTMLSpanElement>(null);
  const [alarmProblem, setAlarmProblem] = useState<"missing" | "failed" | null>(null);
  const simpleHistory = !live && isWireGapOnlyMode();
  const [showTools,setShowTools] = useState(false);
  const [resetVersion,setResetVersion] = useState(0);
  const watchMode=params.get("watch");
  const [paused,setPaused] = useState(watchMode==="paused");
  // 只有从报警页主动打开的实时超限列表跟随新数据，普通历史查询和固定时段不轮询。
  const watchFailures = simpleHistory && !alarmId && (watchMode==="1"||watchMode==="paused") && qualityFilter==="FAIL" && !params.get("from") && !params.get("to");
  const watchActive = watchFailures && !paused && !index && !chosen && !exporting;
  const watchRef = useRef(false);
  watchRef.current = watchActive && !busy;
  const exportController = useRef<AbortController>();
  const [exportProgress,setExportProgress] = useState("");
  const [exportProblem,setExportProblem] = useState("");
  const [taskTotal,setTaskTotal]=useState<number|undefined>();
  const search=new URLSearchParams({limit:String(pageSize),order:"desc"});
  const selectedSpool=params.get("spool")||"";
  const source = useTaskOrderSource(api, live ? task : undefined);
  const currentSpool = task && (task.current_spool_code?.trim() || data.spools.find(s => s.id === task.spool_id)?.spool_code?.trim() || task.context_snapshot?.spool_code?.trim());
  const currentOrder = task && (task.current_order_code?.trim() || data.orders.find(o => o.id === task.work_order_id)?.external_code?.trim() || task.context_snapshot?.external_code?.trim());
  const primaryOrderNo = taskOrderLabel(task, { odm_line_id: source }, currentSpool, currentOrder);
  if(task) {
    search.set("task_id",task.id);
    if(qualityFilter) search.set("quality", qualityFilter);
  } else {
    for(const key of ["task_id","alarm_id","metric_code","device_id","from","to","quality","process_id","data_status","receipt_status"]) {
      if(params.get(key)) search.set(key,params.get(key)!);
    }
    if(qualityFilter) search.set("quality", qualityFilter); else search.delete("quality");
  }
  if(selectedSpool&&!task)search.set("spool_id",selectedSpool);
  const url=`/measurements?${search}`;
  const listPosition=useRef({index,chosen});listPosition.current={index,chosen};
  const generation=useRef(0);
  const [reload,setReload]=useState(0);
  function refreshDetection(){
    void refreshChart.current?.();
    setReload(v=>v+1);
  }
  useEffect(()=>{
    setDetailMessage('');
    setAlarmProblem(null);
    setExportProblem("");setExportProgress("");
    const controller=new AbortController();let active=true,inFlight=false;generation.current++;setPages([]);setIndex(0);setChosen(null);setError("");setExporting(false);
    async function load(){
      if(inFlight)return;
      inFlight=true;setBusy(true);
      try{
        const totalQuery=new URLSearchParams({limit:"1",order:"desc",task_id:task?.id||""});
        const [page,totalPage]=await Promise.all([
          api.request<Page<Measurement>>(url,undefined,{},controller.signal),
          live&&task&&qualityFilter ? api.request<Page<Measurement>>(`/measurements?${totalQuery}`,undefined,{},controller.signal) : Promise.resolve(null),
        ]);
        if(!active)return;
        let result = { pages: [page], index: 0 };
        if(focusRecordId){
          try {
            result = await locateAlarmRecord(api, search, page, focusRecordId, controller.signal);
            if(active && result.index < 0) setAlarmProblem("missing");
          } catch {
            // 后续页请求失败时保留可用的首屏，允许重新定位。
            if(active) setAlarmProblem("failed");
          }
        }
        if(active){
          setPages(result.pages);
          setTaskTotal((totalPage||page).total);
          setIndex(Math.max(0, result.index));
          setError("");
        }
      }
      catch(e){if(active&&!controller.signal.aborted)setError(e instanceof Error?e.message:"查询失败");}
      finally{inFlight=false;if(active)setBusy(false);}
    }
    void load();
    const timer=watchFailures
      ? startVisiblePolling(()=>{if(watchRef.current)return load();},5000)
      : live&&task?.state==="RUNNING"?startVisiblePolling(()=>{if(followTrend.current&&listPosition.current.index===0&&!listPosition.current.chosen)return load();},3000):null;
    return()=>{active=false;generation.current++;controller.abort();detailRequest.current?.abort();exportController.current?.abort();if(timer)timer();};
  },[api,url,live,reload,task?.state,task?.id,qualityFilter,watchFailures,focusRecordId]);
  // 只在新查询落表时滚动，手动翻页和关闭详情不抢走当前位置。
  const firstPage = pages[0];
  useEffect(() => {
    if (focusRecordId && firstPage) alarmMarker.current?.closest("tr")?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [focusRecordId, firstPage]);
  const page=pages[index],rows=page?.items||[];
  useEffect(()=>{
    setTrendSummary(undefined);
    setZoomRange({start:0,end:100});
    if(!live||!task){setChartRows([]);setChartError("");setChartLoaded(false);return;}
    const controller=new AbortController();let active=true,inFlight=false,all:TrendSample[]=[];
    let watermark:string|undefined;
    setChartRows([]);setChartError("");setChartLoaded(false);setChartAsOf(undefined);setChartProgress('');
    async function loadChartHistory(){
      if(inFlight)return;inFlight=true;
      setChartBusy(true);setChartProgress('');
      try{
        const result=await readTaskTrend(api,task!.id,all,controller.signal,{
          metric:task!.metric_code,since:watermark,
          onSummary:summary=>{if(active)setTrendSummary(summary);},
          onProgress:(loaded,total)=>{if(active)setChartProgress(`已读取 ${loaded} / ${total} 条`);},
        });
        if(active){
          // A successful empty delta keeps the same immutable points and statistics.
          if(result.rows!==all||!watermark)setTrendSummary(result.summary);
          watermark=result.watermark;all=result.rows;
          setChartRows(all);setChartAsOf(result.asOf);
          setChartError("");setChartLoaded(true);
        }
      }catch(e){if(active&&!controller.signal.aborted)setChartError(e instanceof Error?e.message:"完整检测趋势读取失败");}
      finally{inFlight=false;if(active)setChartBusy(false);}
    }
    refreshChart.current=loadChartHistory;
    void loadChartHistory();
    const timer=task.state==='RUNNING'?startVisiblePolling(()=>{if(followTrend.current)return loadChartHistory();},3000):null;
    return()=>{active=false;controller.abort();refreshChart.current=undefined;if(timer)timer();};
  },[api,live,task?.id,task?.metric_code,task?.state]);
  async function next(){
    if(busy)return;
    if(pages[index+1]){setIndex(index+1);setError("");return;}
    if(!page?.next_cursor)return;
    const gen=generation.current;setBusy(true);
    try{
      const result=await api.request<Page<Measurement>>(`${url}&cursor=${encodeURIComponent(page.next_cursor)}`);
      if(gen===generation.current){setPages([...pages,result]);setIndex(index+1);setError("");}
    }
    catch(e){if(gen===generation.current)setError((e as Error).message);}finally{if(gen===generation.current)setBusy(false);}
  }
  async function exportAll(format:"csv"|"json"){
    if(!pages[0]||exporting||error)return;
    const gen=generation.current,controller=new AbortController();
    exportController.current=controller;
    setExporting(true);setExportProblem("");setExportProgress("");
    try{
      const statusCn:Record<string,string>={VALID:"有效",INVALID:"无效",MISSING:"缺测"};
      const qualityCn:Record<string,string>={PASS:"符合",FAIL:"超限",NOT_EVALUATED:"未判定"};
      const content=await buildMeasurementExport(api,search,pages[0],format,r=>{
        const { primaryNo } = recordOrder(r);
        let upperLimitMm="";
        if(r.metric_code==="WIRE_GAP"){
          const evalUpper=r.limit_upper??r.rule_snapshot?.comparison?.upper;
          if(evalUpper!=null&&String(evalUpper).trim()!==""){
            const cd=compactDecimal(String(evalUpper));
            if(cd!=="—")upperLimitMm=cd;
          }else{
            const pw=extractMeasurementProcessWidth(r.raw_payload);
            if(pw)upperLimitMm=pw;
            else if(task?.rule_snapshot?.comparison?.upper!=null){
              const cd=compactDecimal(String(task.rule_snapshot.comparison.upper));
              if(cd!=="—")upperLimitMm=cd;
            }
          }
        }
        return [labelTime(r.raw_payload.sample_time),primaryNo,deviceDisplayLabel(data,r.raw_payload.device_id),names[r.metric_code],r.raw_payload.position_m!=null?compactDecimal(String(r.raw_payload.position_m)):"",extractMeasurementCoreSpeed(r.raw_payload)??"",r.value!=null?formatMeasuredValue(r.value,minDecimalsForUnit(r.unit)):"",formatDisplayUnit(r.unit),upperLimitMm,statusCn[r.raw_payload.data_status]||"未知状态",qualityCn[r.quality_result]||"未判定",r.false_alarm?"报警已判为误报，报告不计":reasonLabel(r.evaluation_reason),labelTime(r.received_at),labelTime(pages[0].as_of),r.id];
      },controller.signal,setExportProgress);
      if(gen!==generation.current||controller.signal.aborted)return;
      const orderNo=task?taskOrderLabel(task):"";
      const safeLabel=orderNo&&orderNo!=="—"?orderNo.replace(/[\\/:*?"<>|]+/g,"_"):"历史";
      const base=`慧眼智检-${safeLabel}-${Date.now()}`;
      downloadFile(base+"."+format,content,format==="json"?"application/json":"text/csv;charset=utf-8");
    }catch(e){
      if(gen===generation.current&&!controller.signal.aborted)setExportProblem(e instanceof Error?e.message:"请重试");
    }finally{
      if(gen===generation.current){exportController.current=undefined;setExporting(false);setExportProgress("");}
    }
  }
  const latest=rows[0],initialLoading=busy&&!page;
  const overviewReady=live&&task?chartLoaded:!initialLoading;
  const summaryRows:TrendSample[]=live&&task?chartRows:rows;
  const summaryScope=live&&task?"本任务完整记录":"当前查询范围";
  const stats=live&&task&&trendSummary?.task_id===task.id?trendSummary:undefined;
  const zoomStats=useMemo(()=>computeZoomedMean(chartRows,zoomRange),[chartRows,zoomRange]);
  const {samplingCounts,qualityCounts,minimum,maximum,newestMeasured,recentFailure,stationaryRows,meterResetCount}=useMemo(()=>{
    const samplingCounts={valid:0,invalid:0,missing:0,quarantined:0};
    const qualityCounts={PASS:stats?.passed??0,FAIL:stats?.failed??0,NOT_EVALUATED:stats?.unevaluated??0};
    let minimum=stats?.minimum??null,maximum=stats?.maximum??null;
    let newestMeasured:TrendSample|null=null,recentFailure:TrendSample|null=null;
    const stationaryRows:TrendSample[]=[];
    const resetFrames=new Set<string>();
    for(const row of summaryRows){
      const status=row.raw_payload.data_status,quality=row.quality_result;
      const rawData=(row.raw_payload as any)?.raw?.data as Record<string,unknown>|undefined;
      const motionState=typeof rawData?.motion_state==='string'?rawData.motion_state:'';
      const meterState=typeof rawData?.meter_state==='string'?rawData.meter_state:'';
      const posEvent=typeof rawData?.position_event==='string'?rawData.position_event:'';
      const frameKey=typeof rawData?.frame_key==='string'&&rawData.frame_key?rawData.frame_key:row.id;
      if(motionState==='STATIONARY_REPEAT'&&meterState!=='UNCONNECTED_ZERO'){
        stationaryRows.push(row);
      }
      if(posEvent==='METER_RESET'||posEvent==='METER_ROLLBACK'){
        resetFrames.add(frameKey);
      }
      if(status==='VALID')samplingCounts.valid++;
      if(status==='INVALID')samplingCounts.invalid++;
      if(status==='MISSING')samplingCounts.missing++;
      if(row.receipt_status==='QUARANTINED')samplingCounts.quarantined++;
      if(!stats&&(quality==='PASS'||quality==='FAIL'||quality==='NOT_EVALUATED'))qualityCounts[quality]++;
      if(status!=='VALID'||row.receipt_status!=='STORED'||row.value===null)continue;
      if(!stats){
        if(compareDecimal(row.value,row.value)===null)continue;
        if(minimum===null||compareDecimal(row.value,minimum)===-1)minimum=row.value;
        if(maximum===null||compareDecimal(row.value,maximum)===1)maximum=row.value;
      }
      if(!newestMeasured||compareSampleTime(row,newestMeasured)>0)newestMeasured=row;
      if(quality==='FAIL'&&(!recentFailure||compareSampleTime(row,recentFailure)>0))recentFailure=row;
    }
    return {samplingCounts,qualityCounts,minimum,maximum,newestMeasured,recentFailure,stationaryRows,meterResetCount:resetFrames.size};
  },[summaryRows,stats]);
  // The stored invalid count includes missing samples. Split them only from the completed trend.
  const statsReady=!!stats||overviewReady;
  const initialTrendFailed=!chartLoaded&&!!chartError&&!chartBusy;
  const metricUnit=stats?.unit||newestMeasured?.unit||latest?.unit||(task?.metric_code==='WIRE_GAP'?'mm':'%');
  const rawReturnTo=params.get("return_to");
  const returnTo=rawReturnTo&&(rawReturnTo.startsWith("detection?")||rawReturnTo==="alarms"||rawReturnTo.startsWith("alarms?"))?rawReturnTo:null;
  const selectedTask=data.tasks.find(t=>t.id===params.get("task_id"));
  const backParams=new URLSearchParams(params);
  if(watchFailures)backParams.set("watch",paused?"paused":"1");
  else if(simpleHistory)backParams.delete("watch");
  function recordOrder(row: Measurement) {
    const ctx = measurementContext(row);
    const taskId = measurementTaskId(row);
    const linked = task?.id === taskId ? task : data.tasks.find(t => t.id === taskId);
    const spoolCode = ctx?.spool_code?.trim() || linked?.current_spool_code?.trim()
      || (pages[0]?.scope?.members || data.spools).find(s => s.id === (ctx?.spool_id || linked?.spool_id))?.spool_code?.trim()
      || linked?.context_snapshot?.spool_code?.trim();
    const originalSpool = ctx?.original_spool_code?.trim() || linked?.context_snapshot?.spool_code?.trim();
    const primaryNo = taskOrderLabel(linked || (taskId ? { id: taskId } : undefined), ctx, spoolCode);
    return { taskId, linked, primaryNo, spoolCode, originalSpool };
  }
  function historyOrderCell(row: Measurement) {
    const { taskId, primaryNo, spoolCode } = recordOrder(row);
    if (!taskId) return "隔离记录";
    return <>
      <HashLink route={`task?id=${taskId}&back=${encodeURIComponent(backRoute)}`}>{primaryNo}</HashLink>
      {spoolCode && spoolCode !== primaryNo && <div className="muted small">盘号：{spoolCode}</div>}
    </>;
  }
  if(!live){if(qualityFilter)backParams.set("quality",qualityFilter);else backParams.delete("quality");backParams.set("limit",String(pageSize));}
  const backRoute=(live?"detection?":"history?")+backParams.toString();
  const reasonLabel=(code?:string|null)=>reasonDisplayLabel(code);
  const ovality = chosen?.metric_code === "OVALITY" ? ovalityDrawerContent(chosen) : null;
  const chosenOrder = chosen && recordOrder(chosen);
  const chosenTask = chosenOrder?.linked;
  const chosenCurrentSpool = chosenOrder?.spoolCode;
  const chosenOriginalSpool = chosenOrder?.originalSpool;
  const chosenAssocVersion=chosen && measurementContext(chosen)?.association_version;
  const chosenSpoolChanged=Boolean(chosen&&((chosenOriginalSpool&&chosenCurrentSpool&&chosenOriginalSpool!==chosenCurrentSpool)||(chosenAssocVersion&&String(chosenAssocVersion)!=="1")));
  const chosenExtraReason=chosen?.evaluation_reason&&chosen.evaluation_reason!=="WITHIN_TOLERANCE"?reasonLabel(chosen.evaluation_reason):"";
  const chosenDeviceLimit=chosen?.metric_code==="WIRE_GAP"?extractMeasurementProcessWidth(chosen.raw_payload):null;
  const chosenAvgGap=chosen?.metric_code==="WIRE_GAP"?extractMeasurementAvgGapWidth(chosen):null;
  const rawChosenLimit=chosenDeviceLimit?`≤ ${chosenDeviceLimit} ${formatDisplayUnit(chosen?.unit||"mm")}`:(chosen&&chosenTask?.rule_snapshot?.comparison?detectionLimit(chosenTask.rule_snapshot,chosen.unit):"");
  const chosenFrozenLimit=rawChosenLimit&&rawChosenLimit!=="—"?rawChosenLimit:"";
  const chosenSpeed=chosen?extractMeasurementCoreSpeed(chosen.raw_payload):null;
  const showChosenSpeed=Boolean(chosen&&(chosenSpeed!==null||["WIRE_GAP","SHIELD_OVERLAP_RATE"].includes(chosen.metric_code)));
  const filterFailBadgeCount = live
    ? (statsReady ? qualityCounts.FAIL : undefined)
    : (qualityFilter === "FAIL" ? page?.total : (page && !page.has_more && qualityFilter === "" ? qualityCounts.FAIL : undefined));
  return <>
    {!live&&<PageTitle title="历史检测数据" subtitle={watchFailures
      ? watchActive ? "超限记录每 5 秒更新一次" : index ? "翻页时暂停自动刷新" : "自动刷新已暂停"
      : "按任务单号、时间与判定结果查询导出"} actions={<>
      {watchFailures&&index===0&&<Button onClick={()=>setPaused(v=>!v)}>{paused?"继续自动刷新":"暂停自动刷新"}</Button>}
      {returnTo&&<HashLink route={returnTo}>{returnTo.startsWith("alarms")?"返回报警事件":"返回检测"}</HashLink>}
    </>} />}
    {!live&&(()=>{
      const metrics = Object.values(enabledShortCodes());
      const metricOpts = metrics.filter(c => !selectedTask || c === selectedTask.metric_code);
      const orders = taskOrderOptions(data.tasks.filter(t => isMetricEnabled(t.metric_code)), data, metrics.length === 1);
      const deviceOpts=data.catalog.device.filter(d=>isDeviceMetricEnabled(d.metric_code)&&(selectedTask?d.id===selectedTask.device_id:!params.get("metric_code")||d.metric_code===params.get("metric_code"))).map(d=>({id:d.id,label:deviceDisplayLabel(data,d.id)}));
      const processOpts=data.catalog.inspection_process.filter(p=>(isAllMetricsEnabled()||data.catalog.device.some(d=>d.process_id===p.id&&isDeviceMetricEnabled(d.metric_code)))&&(!selectedTask||p.id===selectedTask.process_id)).map(p=>({id:p.id,label:p.name}));
      const showMetric=isAllMetricsEnabled()||metricOpts.length>1||Boolean(params.get("metric_code"));
      const showDevice=isAllMetricsEnabled()||deviceOpts.length!==1||Boolean(params.get("device_id"));
      const showProcess=isAllMetricsEnabled()||processOpts.length!==1||Boolean(params.get("process_id"));
      return <form key={filterKey+":"+resetVersion} className="filters" onSubmit={e=>{
        e.preventDefault();
        const q=new URLSearchParams();
        for(const [k,v] of new FormData(e.currentTarget))if(String(v))q.set(k,String(v));
        if(simpleHistory&&qualityFilter)q.set("quality",qualityFilter);
        if(watchFailures&&!q.has("from")&&!q.has("to"))q.set("watch",paused?"paused":"1");
        if(alarmId){q.set("alarm_id",alarmId);q.set("task_id",params.get("task_id")||"");q.set("quality","FAIL");}
        if(selectedSpool)q.set("spool",selectedSpool);
        q.set("limit",String(pageSize));
        if(returnTo)q.set("return_to",returnTo);
        if(simpleHistory&&q.toString()===params.toString())setReload(n=>n+1);
        else navigate(`history?${q}`);
      }}>
      <Field label="任务单号"><select name="task_id" disabled={!!alarmId} defaultValue={params.get("task_id") || ""}>
        <option value="">全部任务单</option>
        {params.get("task_id") && !orders.some(o => o.id === params.get("task_id")) && <option value={params.get("task_id")!}>任务单待核对</option>}
        {orders.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select></Field>
      {showMetric&&<Field label="检测项"><select name="metric_code" defaultValue={params.get("metric_code")||""}><option value="">全部项目</option><ScopedOptions selected={params.get("metric_code")} options={metricOpts.map(c=>({id:c,label:names[c]}))}/></select></Field>}
      {showDevice&&<Field label="设备"><select name="device_id" defaultValue={params.get("device_id")||""}><option value="">全部设备</option><ScopedOptions selected={params.get("device_id")} options={deviceOpts}/></select></Field>}
      <AdvancedFilters params={params} keys={["process_id","data_status","receipt_status","from","to",...(alarmId||simpleHistory?[]:["quality"])]}>{showProcess&&<Field label="工序"><select name="process_id" defaultValue={params.get("process_id")||""}><option value="">全部工序</option><ScopedOptions selected={params.get("process_id")} options={processOpts}/></select></Field>}
      <Field label="数据有效性"><select name="data_status" defaultValue={params.get("data_status")||""}><option value="">全部有效性</option><option value="VALID">有效</option><option value="INVALID">无效</option><option value="MISSING">缺测</option></select></Field>
      <Field label="接收状态"><select name="receipt_status" defaultValue={params.get("receipt_status")||""}><option value="">全部接收状态</option><option value="STORED">已存储</option><option value="QUARANTINED">隔离</option></select></Field>
      <DateTimeField name="from" label="开始时间（含）" value={params.get("from")}/><DateTimeField name="to" label="结束时间（不含）" value={params.get("to")}/>
      {!alarmId&&!simpleHistory&&<Field label="判定"><select name="quality" defaultValue={params.get("quality")||""}><option value="">全部判定</option>{Object.entries(quality).filter(([k])=>k!=="NOT_EVALUATED").map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field>}
      </AdvancedFilters><Button primary type="submit">查询</Button><HashLink route={returnTo?"history?return_to="+encodeURIComponent(returnTo):"history"} onClick={e=>{
        if(simpleHistory&&e.currentTarget.hash===window.location.hash){
          setResetVersion(v=>v+1);
          setSelection(undefined);setIndex(0);setPageSize(25);
        }
      }}>清空筛选</HashLink>
    </form>;})()}
    {alarmId&&<Note>仅显示本次报警 <ShortIdCopy value={alarmId}/> 的超限测点。</Note>}
    {!live&&!alarmId&&selectedTask&&<Note>当前任务单：{taskOrderLabel(selectedTask, null, data.spools.find(s => s.id === selectedTask.spool_id)?.spool_code, data.orders.find(o => o.id === selectedTask.work_order_id)?.external_code)} · {deviceDisplayLabel(data,selectedTask.device_id)} · {names[selectedTask.metric_code]}；其余条件取交集。</Note>}
    {error&&<Note><span role="alert">查询失败，原列表未更新：{error}</span></Note>}
    {pages[0]?.scope&&<Note>当前范围包含 {pages[0].scope.task_count} 个关联任务。任务信息变更后请刷新查询。</Note>}
    {live&&<div className="detection-overview">
      {showFailures&&task&&<DefectExampleViewer api={api} task={task} context={`任务单 ${primaryOrderNo}`} onClose={()=>setShowFailures(false)}/>}
      {task&&<section className="review-context" aria-label="任务与生产信息">
        <div className="review-context-heading"><div><span>任务单号</span><strong>{primaryOrderNo}</strong></div><div className="review-context-badges"><TaskActivityPanel api={api} task={task} compact/></div></div>
        <dl className="review-context-facts">
          {currentSpool && currentSpool !== primaryOrderNo && <div><dt>当前盘号</dt><dd>{currentSpool}</dd></div>}
          <div><dt>执行设备</dt><dd>{deviceDisplayLabel(data, task.device_id)}</dd></div>
          {currentOrder && currentOrder !== primaryOrderNo && currentOrder !== currentSpool && <div><dt>工单编号</dt><dd>{currentOrder}</dd></div>}
        </dl>
      </section>}
      {task?.metric_code==='OVALITY'&&<p className="review-footnote">与护套厚度同次采集，结果分开保存。</p>}
      {stationaryRows.length>0&&(()=>{
        const distinctPositions=[...new Set(stationaryRows.map(r=>r.raw_payload?.position_m!=null?compactDecimal(r.raw_payload.position_m):null).filter((v):v is string=>Boolean(v&&v!=='—')))];
        const posText=distinctPositions.length>1
          ? `${distinctPositions[distinctPositions.length-1]} m 等 ${distinctPositions.length} 处共`
          : distinctPositions.length===1
            ? `${distinctPositions[0]} m 处`
            : '同一位置';
        return <div className="shopfloor-alert-bar is-warn" role="status">
          <span>机台在 {posText}原地重拍 {stationaryRows.length} 条（米数未动），疑似停车未关相机。查看整盘比例时请留意。</span>
          <Button onClick={()=>setShowStationaryDrawer(true)}>查看这批停车记录</Button>
        </div>;
      })()}
      {meterResetCount>0&&<div className="shopfloor-alert-bar is-info" role="status">
        <span>生产中途米数归零或回退 {meterResetCount} 次，已自动分段记录（前后超限不会混成同一处）。</span>
      </div>}
      <section className="review-kpis" aria-label="检测关键结果">
        <div className="review-kpi review-kpi-primary"><span>最近有效值</span><div className="review-kpi-value" title={newestMeasured?precisionHoverTitle(newestMeasured.value,formatMeasuredValue(newestMeasured.value,minDecimalsForUnit(newestMeasured.unit)),newestMeasured.unit):undefined}><strong>{overviewReady?formatMeasuredValue(newestMeasured?.value,minDecimalsForUnit(metricUnit)):'—'}</strong><span>{formatDisplayUnit(metricUnit)}</span></div><small>{overviewReady&&newestMeasured?labelTime(newestMeasured.raw_payload.sample_time):overviewReady?'暂无有效采样':initialTrendFailed?'趋势读取失败':'等待读取'}</small></div>
        <div className="review-kpi"><span>接收记录总数</span><div className="review-kpi-value"><strong>{stats?.total??(chartLoaded&&task?.metric_code==='WIRE_GAP'?chartRows.length:error||initialLoading?'—':(!following&&live&&task?.state==='RUNNING'&&chartLoaded?chartRows.length:(taskTotal??'—')))}</strong><span>条</span></div><small>本任务累计</small></div>
        <div className={'review-kpi review-kpi-failure'+(statsReady&&qualityCounts.FAIL>0?' has-failures':'')}><span>超限记录</span><div className="review-kpi-value"><strong>{statsReady?qualityCounts.FAIL:'—'}</strong><span>条</span></div><small>{summaryScope} · 按采样记录计数</small></div>
        <div className="review-kpi review-kpi-rule"><span>判定限值</span><div className="review-kpi-value"><strong title={task?ruleText(task.rule_snapshot,metricUnit):undefined}>{detectionLimit(task?.rule_snapshot,metricUnit)}</strong></div><small>{task?.rule_snapshot?.parameters?.source==='DEVICE_PROCESS_WIDTH'?'设备上报标准':'建任务时固定'}</small></div>
      </section>
      <section className="review-main-grid">
        <Panel core className="review-trend-panel" title={task?.state==='RUNNING'?'实时检测趋势':'检测趋势回看'} tools={<><span className="review-scope-tag">{chartLoaded?`完整任务趋势 · ${chartRows.length}条`:initialTrendFailed?'趋势读取失败':chartProgress||'正在读取趋势…'}</span>{task?.state==='RUNNING'&&<Button onClick={()=>setFollowing(!following)}>{following?'暂停自动刷新':'继续自动刷新'}</Button>}<Button disabled={busy||chartBusy} onClick={refreshDetection}>刷新</Button></>}>
          <div className="review-range"><span>有效值范围</span><strong>{!statsReady?(initialTrendFailed?'读取失败':'读取中…'):minimum!==null&&maximum!==null?<>{formatMeasuredValue(minimum,minDecimalsForUnit(metricUnit))} <span>—</span> {formatMeasuredValue(maximum,minDecimalsForUnit(metricUnit))} <small>{formatDisplayUnit(metricUnit)}</small></>:<span className="muted" style={{fontWeight:400,fontSize:13}}>暂无有效采样</span>}</strong><span className="review-range-scope">{summaryScope}</span></div>
          {chartError&&<Note>完整趋势更新失败：{chartError}。{chartLoaded?'显示上次结果。':'尚未取得完整趋势。'}<Button disabled={chartBusy} onClick={()=>void refreshChart.current?.()}>重新加载完整趋势</Button></Note>}
          {detailMessage&&<Note><span role="status">{detailMessage}</span></Note>}
          {chartLoaded&&(chartRows.length===0?<Note>暂无采样。</Note>:<LiveTrend rows={chartRows} unit={metricUnit} onSelect={selectRecord} rule={task?.rule_snapshot} onZoomRangeChange={handleZoomRange}/>)}
          {chartRows.length>0&&<p className="review-footnote" aria-label="完整趋势采样范围">{labelTime(chartRows[0].raw_payload.sample_time)} → {labelTime(chartRows[chartRows.length-1].raw_payload.sample_time)}</p>}
          <p className="review-footnote">从首条采样至末条采样，新增数据自动扩展时间范围；列表筛选不影响趋势。{chartAsOf&&<> 快照：{labelTime(chartAsOf)}</>}</p>
        </Panel>
        <div className="review-side-stack">
        <Panel core className="review-judgment-panel" title="判定概况" tools={<span className="review-scope-tag">{summaryScope}</span>}>
          <div className="review-results" aria-label="服务端判定统计">{[['PASS','符合当前规则'],['FAIL','超限']].map(([key,label])=><div className={`review-result-row review-result-${key.toLowerCase()}`} key={key}><span><i/>{label}</span><strong>{statsReady?qualityCounts[key as keyof typeof qualityCounts]:'—'}<small> 条</small></strong></div>)}</div>
          <p className="review-footnote">{statsReady?'无效、缺测或无规则的记录会注明原因。':error||chartError?'记录读取失败，请刷新重试。':'正在读取完整检测记录…'}</p>
          <div className="review-latest-failure">
            <span className="review-section-label">最近超限</span>
            {overviewReady&&recentFailure?<><button type="button" className="review-failure-record" onClick={()=>void selectRecord(recentFailure)}><strong>{formatMeasuredValue(recentFailure.value,minDecimalsForUnit(recentFailure.unit))} <small>{formatDisplayUnit(recentFailure.unit)}</small></strong><span>查看记录 →</span></button><p>{labelTime(recentFailure.raw_payload.sample_time)}</p><p>接收：{labelTime(recentFailure.received_at)}</p></>:<p>{overviewReady?'无超限记录。':initialTrendFailed?'暂无结果。':'记录读取后展示。'}</p>}
            {statsReady&&qualityCounts.FAIL>0&&task&&task.metric_code!=="OVALITY"&&<Button onClick={()=>setShowFailures(true)}>查看超限记录与图片</Button>}
          </div>
          <div className="review-sampling-line"><span>有效 <b>{stats?.valid??(overviewReady?samplingCounts.valid:'—')}</b></span><span>无效 <b>{overviewReady?samplingCounts.invalid:'—'}</b></span><span>缺测 <b>{overviewReady?samplingCounts.missing:'—'}</b></span><span>隔离 <b>{stats?.quarantined??(overviewReady?samplingCounts.quarantined:'—')}</b></span></div>
        </Panel>
        <Panel core className="review-zoom-avg-panel" title="当前平均值" tools={<span className="review-scope-tag">{zoomStats.isZoomed?'当前缩放范围':'全局范围'}</span>}>
          <div className="review-zoom-avg-value" data-testid="trend-zoom-mean">
            <strong>{chartLoaded&&zoomStats.mean!==null?formatMeasuredValue(zoomStats.mean.toFixed(6),minDecimalsForUnit(metricUnit)):'—'}</strong>
            <span>{formatDisplayUnit(metricUnit)}</span>
          </div>
          <p className="review-footnote">{chartLoaded?`有效采样 ${zoomStats.count} 条${zoomStats.fromTime&&zoomStats.toTime?` · ${labelTime(zoomStats.fromTime).slice(11,19)} → ${labelTime(zoomStats.toTime).slice(11,19)}`:''}`:initialTrendFailed?'趋势读取失败':'正在读取…'}</p>
        </Panel>
        </div>
      </section>
      <details className="review-data-help"><summary>统计说明</summary><p>总条数为平台已接收条数；判定和极值按{summaryScope}统计。未判定不算符合。原始精度见记录详情。规则：{task?ruleText(task.rule_snapshot):''}。采样时间是检测时间，接收时间是入库时间。</p></details>
    </div>}
    {live&&task?.metric_code==="OVALITY"&&newestMeasured&&"sheath_result" in newestMeasured&&newestMeasured.sheath_result?.pair&&<SheathResult result={newestMeasured.sheath_result}/>}
    <Panel core table className="detection-record-panel" title={live?(task?.state==='ENDED'||task?.state==='CANCELLED'?'检测记录回看':'当前页测量记录'):"测量明细"} tools={<>
      {!alarmId&&<RecordFilterSwitch label="判定状态筛选" value={qualityFilter} disabled={busy} onChange={value=>{setSelection({key:filterKey,quality:value});setIndex(0);}} options={[
        {value:'',label:'全部记录'},
        {value:'FAIL',label:'仅超限项',tone:'fail',count:filterFailBadgeCount},
        {value:'PASS',label:'符合规则',tone:'pass'},
      ]}/>}
      <span className="muted">{busy?"正在查询…":`第${index+1}页 · ${rows.length}条`}</span>
      {!live&&<>
        {!simpleHistory&&<Button disabled={busy} onClick={()=>setReload(reload+1)}>刷新查询</Button>}
        <Button disabled={exporting||!pages.length||busy||!!error} onClick={()=>void exportAll("csv")}>导出完整筛选CSV</Button>
        {simpleHistory
          ? <Button aria-expanded={showTools} onClick={()=>setShowTools(v=>!v)}>{showTools?"收起排障":"技术排障"}</Button>
          : <Button disabled={exporting||!pages.length||busy||!!error} onClick={()=>void exportAll("json")}>导出原始JSON</Button>}
      </>}
    </>}>
      {simpleHistory&&showTools&&<div className="row" style={{justifyContent:"flex-end",paddingBlock:10}}>
        <span className="muted small">按当前筛选范围导出原始报文</span>
        <Button disabled={exporting||!pages.length||busy||!!error} onClick={()=>void exportAll("json")}>导出原始JSON</Button>
      </div>}
      {exporting&&<Note><span role="status">{exportProgress||"正在准备导出…"}</span> <Button onClick={()=>exportController.current?.abort()}>取消导出</Button></Note>}
      {exportProblem&&<Note><span role="alert">导出失败，{exportProblem}</span></Note>}
      {alarmProblem==="missing"&&<Note>当前时段未找到该报警记录，请返回报警事件核对。</Note>}
      {alarmProblem==="failed"&&!rows.some(row=>row.id===focusRecordId)&&<Note>未能定位报警记录。 <Button disabled={busy||exporting} onClick={()=>setReload(n=>n+1)}>重新定位</Button></Note>}
      {initialLoading?<Note>{focusRecordId ? "正在定位报警记录…" : "正在读取测量记录…"}</Note>:error?<Note>{live?"查询失败，请刷新重试。":"查询失败，请刷新重试。"}</Note>:<DataTable headers={live?["采样时间","米数位置","接收时间","值 / 单位","有效性 / 判定","操作"]:["采样时间","任务单号","设备 / 指标","来源米数","值 / 单位","有效性 / 判定","操作"]} emptyText={qualityFilter === "FAIL" ? "当前范围没有超限记录" : qualityFilter === "PASS" ? "当前无符合规则记录" : "未找到符合条件的记录"} rows={rows.map(r=>{
        const timeCell=<span title={labelTime(r.raw_payload.sample_time)} style={{whiteSpace:'nowrap'}}>{labelTime(r.raw_payload.sample_time)}
          {r.id===focusRecordId&&<span className="alarm-record-marker" ref={alarmMarker}>本次报警</span>}
        </span>;
        const meterCell=r.raw_payload.position_m != null ? <span style={{whiteSpace:'nowrap'}}>{compactDecimal(r.raw_payload.position_m)} m</span> : "未上报";
        const receiptTimeCell=<span title={labelTime(r.received_at)} style={{whiteSpace:'nowrap'}}>{labelSecond(r.received_at)}</span>;
        const formattedVal=r.value != null ? formatMeasuredValue(r.value,minDecimalsForUnit(r.unit)) : "—";
        const valCell=r.value != null ? <span title={precisionHoverTitle(r.value,formattedVal,r.unit)} style={{whiteSpace:'nowrap'}}>{formattedVal} {formatDisplayUnit(r.unit)}</span> : "—";
        const statusCell=<><Badge tone={r.quality_result==="FAIL"?"red":r.quality_result==="PASS"?"green":"gray"}>{measurementJudgment(r)||r.quality_result}</Badge>{r.false_alarm&&<Badge tone="gray">已判误报</Badge>}<div title={r.raw_payload.data_status}>{{VALID:"有效",INVALID:"无效",MISSING:"缺测"}[r.raw_payload.data_status]||r.raw_payload.data_status}</div></>;
        const actCell=<Button onClick={()=>void selectRecord(r)}>详情</Button>;
        return live?[timeCell,meterCell,receiptTimeCell,valCell,statusCell,actCell]:[timeCell,historyOrderCell(r),<>{deviceDisplayLabel(data,r.raw_payload.device_id)}<div>{names[r.metric_code]}</div></>,meterCell,valCell,statusCell,actCell];
      })} />}
      <div className="row measurement-pagination">
        <Button disabled={!index||busy} onClick={()=>setIndex(index-1)}>上一页</Button>
        <Button disabled={!page?.has_more||busy||!!error} onClick={()=>void next()}>下一页</Button>
        <span className="muted small">{page?.total_capped?<>第 {index+1} 页 · 超过 {page.total} 条，可加条件缩小范围</>:<>第 {page?index+1:0} / {page?Math.max(1,Math.ceil((page.total??rows.length)/pageSize)):0} 页 · 共 {page?.total??rows.length} 条</>}</span>
        {!alarmId && qualityFilter === "FAIL" && <span className="filter-active-note">已筛选：仅显示超限记录</span>}
        {qualityFilter === "PASS" && <span className="filter-active-note filter-active-pass">仅显示符合记录</span>}
        <label className="muted small">每页显示 <select aria-label="每页显示条数" value={pageSize} disabled={busy} onChange={e=>setPageSize(Number(e.target.value))}>{[25,50,100].map(size=><option key={size} value={size}>{size} 条</option>)}</select></label>
        {!live&&<span className="muted small" title={labelTime(pages[0]?.as_of)}>查询截止：{labelSecond(pages[0]?.as_of)}</span>}
      </div>
    </Panel>
    <Drawer title="停车原地重拍记录" open={showStationaryDrawer} onClose={()=>setShowStationaryDrawer(false)}>
      <p className="muted small" style={{marginTop:0}}>共识别出 {stationaryRows.length} 条同米数位置原地重拍记录（完整任务范围，点击可打开单条详情）：</p>
      <DataTable
        headers={["序号","采样时间","米数位置","实测值","判定","操作"]}
        rows={stationaryRows.map((r,idx)=>[
          `第 ${idx+1} 条`,
          labelTime(r.raw_payload.sample_time),
          r.raw_payload.position_m!=null?`${compactDecimal(r.raw_payload.position_m)} m`:'未上报',
          r.value!=null?`${formatMeasuredValue(r.value,minDecimalsForUnit(r.unit))} ${formatDisplayUnit(r.unit)}`:'—',
          <Badge tone={r.quality_result==="FAIL"?"red":r.quality_result==="PASS"?"green":"gray"}>{measurementJudgment(r)||quality[r.quality_result]||"未判定"}</Badge>,
          <Button onClick={()=>{setShowStationaryDrawer(false);void selectRecord(r);}}>查看详情</Button>,
        ])}
      />
    </Drawer>
    <Drawer title="原始测量记录" open={!!chosen} onClose={()=>setChosen(null)}>{chosen&&<><div className="measurement-drawer-head"><div className="measurement-drawer-title"><strong title={chosen.value != null ? precisionHoverTitle(chosen.value, formatMeasuredValue(chosen.value, minDecimalsForUnit(chosen.unit)), chosen.unit) : undefined}>{chosen.value != null ? `${formatMeasuredValue(chosen.value, minDecimalsForUnit(chosen.unit))} ${formatDisplayUnit(chosen.unit)}` : "—"}</strong><span className="muted">· {labelTime(chosen.raw_payload.sample_time)}</span></div>{!live && chosenOrder?.taskId && <HashLink route={`task?id=${chosenOrder.taskId}&back=${encodeURIComponent(backRoute)}`}>任务单 {chosenOrder.primaryNo}</HashLink>}</div><div className="measurement-drawer-meta">{live&&<div className="meta-item"><span className="muted small">判定结论</span><div><Badge tone={chosen.quality_result==="FAIL"?"red":chosen.quality_result==="PASS"?"green":"gray"}>{measurementJudgment(chosen)||chosen.quality_result}</Badge></div></div>}<div className="meta-item"><span className="muted small">米数位置</span><div>{chosen.raw_payload.position_m != null ? `${compactDecimal(chosen.raw_payload.position_m)} m` : "未上报"}</div></div>{showChosenSpeed&&<div className="meta-item"><span className="muted small">当时线速度</span><div>{chosenSpeed !== null ? `${chosenSpeed} m/min` : "未上报"}</div></div>}<div className="meta-item"><span className="muted small">接收时间</span><div>{labelTime(chosen.received_at)}</div></div><div className="meta-item"><span className="muted small">{!live&&chosen.position_eligibility?"接收与位置资格":"接收状态"}</span><div>{chosen.receipt_status==="STORED"?"已存储":chosen.receipt_status==="QUARANTINED"?"隔离":chosen.receipt_status}{!live&&chosen.position_eligibility?` · ${chosen.position_eligibility==="UNVERIFIED"?"位置未验证":chosen.position_eligibility}`:""}</div></div>{chosenFrozenLimit&&<div className="meta-item"><span className="muted small">{chosenDeviceLimit?"设备标准间隙":"任务冻结限值"}</span><div>{chosenFrozenLimit}</div></div>}{chosenAvgGap&&<div className="meta-item"><span className="muted small">单帧均值</span><div>{formatMeasuredValue(chosenAvgGap,minDecimalsForUnit(chosen.unit))} {formatDisplayUnit(chosen.unit)}</div></div>}{chosenExtraReason&&<div className="meta-item"><span className="muted small">判定原因</span><div>{chosenExtraReason}</div></div>}{live&&chosenCurrentSpool&&chosenCurrentSpool!==primaryOrderNo&&<div className="meta-item"><span className="muted small">当前线缆盘号</span><div>{chosenCurrentSpool}</div></div>}{chosenSpoolChanged&&<div className="meta-item"><span className="muted small">创建时盘号</span><div>{chosenOriginalSpool && chosenOriginalSpool === (live ? primaryOrderNo : chosenOrder?.primaryNo) ? "同任务单" : chosenOriginalSpool || "—"}{chosenAssocVersion?` · 关联版本 ${chosenAssocVersion}`:""}</div></div>}<div className="meta-item"><span className="muted small">记录编号</span><div><ShortIdCopy value={chosen.id}/></div></div></div>{chosen.metric_code === "OVALITY" && <SheathResult result={chosen.sheath_result}/>} {ovality?.summary}{chosen.quality_result==="FAIL"&&<DefectExamples api={api} record={chosen} task={chosenTask} compact key={chosen.id} failed={1} context={`记录 ${shortIdText(chosen.id)} · ${labelTime(chosen.raw_payload.sample_time)}`}/>}<details className="ux-technical" key={`raw-${chosen.id}`}><summary>技术详情（原始报文）</summary>{ovality?.technical}{chosen.value!=null&&<p className="muted small">原始存储精度：<code>{chosen.value} {chosen.unit}</code></p>}<pre className="b2-json">{JSON.stringify(chosen.raw_payload,null,2)}</pre></details></>}</Drawer>
  </>;
}
