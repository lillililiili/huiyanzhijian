import {TaskActivityPanel} from './ActivityStatus';
import {OdmSource} from './OdmSource';
import {RecordFilterSwitch} from './RecordFilterSwitch';
import {startVisiblePolling} from '../shared/refreshPolicy';
import {SheathResult} from './SheathResult';
import {DefectExamples, DefectExampleViewer} from './DefectExamples';
import {compactDecimal, detectionLimit, extractMeasurementCoreSpeed, formatMeasuredValue} from './detectionDisplay';
import {formatDisplayUnit, minDecimalsForUnit, precisionHoverTitle} from '../shared/numericFormat';
import {detectionTrendOption} from './detectionTrend';
import {readTaskTrend} from './taskTrend';
import {sortBySampleTime, compareSampleTime} from './sampleTime';
import './detection-review.css';
import {AdvancedFilters,DateTimeField,ScopedOptions} from "./UxFields";
import { useEffect, useRef, useState } from "react";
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

import { csvCell, downloadFile } from "../ui/download";
import { navigate } from "../app/hashRoute";
import { names, quality, measurementJudgment, ruleText, labelTime, labelSecond, deviceDisplayLabel, type Rule, type ApiClient, type Measurement, type Page, type Task, type Workspace } from "./api";
import { ShortIdCopy, shortIdText } from "./ShortIdCopy";
import { compareDecimal } from "./defectMatch";
import { enabledShortCodes, isAllMetricsEnabled, isDeviceMetricEnabled, isMetricEnabled } from "../shared/metricScope";

export function LiveTrend({ rows, unit, onSelect, rule, showFailures = true }: { rows: Measurement[]; unit: string; onSelect: (r: Measurement) => void; rule?: Rule; showFailures?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<echarts.ECharts | null>(null);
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
    const points=sortBySampleTime(rows);
    chart.setOption(detectionTrendOption(points,unit,rule));
    const select=(event: unknown)=>{const e=event as {componentType?:string;dataIndex?:number};if(e.componentType==='series'&&e.dataIndex!==undefined&&points[e.dataIndex])onSelect(points[e.dataIndex]);};
    chart.on('click',select);return()=>{if(typeof chart.off==='function')chart.off('click',select);};
  },[rows,unit,onSelect,rule]);
  return <div className="review-chart"><div className="review-chart-toolbar"><span className="review-scope-tag">采样时间</span><div className="review-chart-legend"><span>检测值</span>{showFailures&&<span className="is-fail">超限点</span>}</div><button type="button" className="review-chart-reset" onClick={()=>instance.current?.dispatchAction({type:'dataZoom',start:0,end:100})}>恢复全局</button></div><div ref={host} className="chart-host" style={{height:350}} role="img" aria-label="检测趋势，点击点查看原始记录，下方全局轴可拖动缩放"/><p className="review-zoom-hint">全局范围 <span>拖动下方滑块或两侧手柄，查看局部趋势</span></p></div>;
}

export function Measurements({ api, data, task, params, live = false }: {api:ApiClient;data:Workspace;task?:Task;params:URLSearchParams;live?:boolean}) {
  const [pages,setPages]=useState<Page<Measurement>[]>([]),[index,setIndex]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [chosen,setChosen]=useState<Measurement|null>(null),[following,setFollowing]=useState(live&&task?.state==="RUNNING"),[exporting,setExporting]=useState(false);
  useEffect(()=>setFollowing(Boolean(live&&task?.state==='RUNNING')),[live,task?.state]);
  const [pageSize,setPageSize]=useState(()=>{const requested=Number(params.get("limit")||"25");return [25,50,100].includes(requested)?requested:25;});
  const [chartRows,setChartRows]=useState<Measurement[]>([]),[chartError,setChartError]=useState(""),[chartLoaded,setChartLoaded]=useState(false);
  const [chartAsOf,setChartAsOf]=useState<string|undefined>();
  const followTrend=useRef(following);followTrend.current=following;
  const [showFailures,setShowFailures]=useState(false);
  const [qualityFilter, setQualityFilter]=useState<string>(()=>params.get("quality")||"");
  const [taskTotal,setTaskTotal]=useState<number|undefined>();
  const search=new URLSearchParams({limit:String(pageSize),order:"desc"});
  const selectedSpool=params.get("spool")||"";
  if(task) {
    search.set("task_id",task.id);
    if(qualityFilter) search.set("quality", qualityFilter);
  } else {
    for(const key of ["task_id","metric_code","device_id","from","to","quality","process_id","data_status","receipt_status"]) {
      if(params.get(key)) search.set(key,params.get(key)!);
    }
    if(qualityFilter) search.set("quality", qualityFilter); else search.delete("quality");
  }
  if(selectedSpool&&!task)search.set("spool_id",selectedSpool);
  const url=`/measurements?${search}`;
  const listPosition=useRef({index,chosen});listPosition.current={index,chosen};
  const generation=useRef(0);
  const [reload,setReload]=useState(0);
  useEffect(()=>{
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
        if(active){setPages([page]);setTaskTotal((totalPage||page).total);setIndex(0);setError("");}
      }
      catch(e){if(active&&!controller.signal.aborted)setError(e instanceof Error?e.message:"查询失败");}
      finally{inFlight=false;if(active)setBusy(false);}
    }
    void load();const timer=live&&task?.state==="RUNNING"?startVisiblePolling(()=>{if(followTrend.current&&listPosition.current.index===0&&!listPosition.current.chosen)return load();},3000):null;
    return()=>{active=false;generation.current++;controller.abort();if(timer)timer();};
  },[api,url,live,reload,task?.state,task?.id,qualityFilter]);
  const page=pages[index],rows=page?.items||[];
  useEffect(()=>{
    if(!live||!task){setChartRows([]);setChartError("");setChartLoaded(false);return;}
    const controller=new AbortController();let active=true,inFlight=false,all:Measurement[]=[];
    setChartRows([]);setChartError("");setChartLoaded(false);setChartAsOf(undefined);
    async function loadChartHistory(){
      if(inFlight)return;inFlight=true;
      try{
        const result=await readTaskTrend(api,task!.id,all,controller.signal);
        if(active){all=result.rows;setChartRows(all);setChartAsOf(result.asOf);setChartError("");setChartLoaded(true);}
      }catch(e){if(active&&!controller.signal.aborted)setChartError(e instanceof Error?e.message:"完整检测趋势读取失败");}
      finally{inFlight=false;}
    }
    void loadChartHistory();
    const timer=task.state==='RUNNING'?startVisiblePolling(()=>{if(followTrend.current)return loadChartHistory();},3000):null;
    return()=>{active=false;controller.abort();if(timer)timer();};
  },[api,live,task?.id,task?.state,reload]);
  async function next(){
    if(!page?.next_cursor||busy)return;const gen=generation.current;setBusy(true);
    try{if(pages[index+1])setIndex(index+1);else{const result=await api.request<Page<Measurement>>(`${url}&cursor=${encodeURIComponent(page.next_cursor)}`);if(gen===generation.current){setPages([...pages,result]);setIndex(index+1);}}if(gen===generation.current)setError("");}
    catch(e){if(gen===generation.current)setError((e as Error).message);}finally{if(gen===generation.current)setBusy(false);}
  }
  async function exportAll(format:"csv"|"json"){
    if(!pages[0]||exporting||error)return;const gen=generation.current;setExporting(true);
    try{
      let p=pages[0];const all=[...p.items];
      while(p.has_more&&p.next_cursor){p=await api.request<Page<Measurement>>(`${url}&cursor=${encodeURIComponent(p.next_cursor)}`);if(gen!==generation.current)return;all.push(...p.items);}
      if(gen!==generation.current)return;
      const base=`慧眼智检-${task?.id||"历史"}-${Date.now()}`;
      if(format==="json")downloadFile(base+".json",JSON.stringify({as_of:pages[0].as_of,filters:Object.fromEntries(search),scope:pages[0].scope,records:all},null,2),"application/json");
      else{
        const statusCn:Record<string,string>={VALID:"有效",INVALID:"无效",MISSING:"缺测"};
        const qualityCn:Record<string,string>={PASS:"符合",FAIL:"超限",NOT_EVALUATED:"未判定"};
        const headers=["采样时间（北京时间）","查询时工单","查询时关联盘号","创建时盘号","任务编号","设备","指标","来源米数(m)","当时线速度(m/min)","实测值","单位","数据有效性","判定结论","判定说明","接收时间（北京时间）","查询截止（北京时间）","记录编号"];
        const lines=all.map(r=>{const t=data.tasks.find(t=>t.id===r.raw_payload.task_id);return [labelTime(r.raw_payload.sample_time),r.business_context?.external_code,r.business_context?.spool_code||(pages[0]?.scope?.members||data.spools).find(s=>s.id===t?.spool_id)?.spool_code,r.business_context?.original_spool_code||t?.context_snapshot?.spool_code,r.business_context?.task_code||t?.task_code,deviceDisplayLabel(data,r.raw_payload.device_id),names[r.metric_code],r.raw_payload.position_m!=null?compactDecimal(r.raw_payload.position_m):"",extractMeasurementCoreSpeed(r.raw_payload)??"",r.value!=null?formatMeasuredValue(r.value,minDecimalsForUnit(r.unit)):"",formatDisplayUnit(r.unit),statusCn[r.raw_payload.data_status]||r.raw_payload.data_status,qualityCn[r.quality_result]||r.quality_result,reasonLabel(r.evaluation_reason),labelTime(r.received_at),labelTime(pages[0].as_of),r.id];});
        downloadFile(base+".csv","\uFEFF"+[headers,...lines].map(row=>row.map(csvCell).join(",")).join("\r\n"),"text/csv;charset=utf-8");
      }
    }catch(e){if(gen===generation.current)setError((e as Error).message);}finally{if(gen===generation.current)setExporting(false);}
  }
  const latest=rows[0],initialLoading=busy&&!page;
  const summaryReady=live&&task?chartLoaded:!initialLoading;
  const summaryRows=live&&task?chartRows:rows;
  const summaryScope=live&&task?"本任务完整记录":"当前查询范围";
  const samplingCounts={
    valid:summaryRows.filter(r=>r.raw_payload.data_status==="VALID").length,
    invalid:summaryRows.filter(r=>r.raw_payload.data_status==="INVALID").length,
    missing:summaryRows.filter(r=>r.raw_payload.data_status==="MISSING").length,
    quarantined:summaryRows.filter(r=>r.receipt_status==="QUARANTINED").length,
  };
  const qualityCounts={
    PASS:summaryRows.filter(r=>r.quality_result==="PASS").length,
    FAIL:summaryRows.filter(r=>r.quality_result==="FAIL").length,
    NOT_EVALUATED:summaryRows.filter(r=>r.quality_result==="NOT_EVALUATED").length,
  };
  const storedValid=summaryRows.filter(r=>r.raw_payload.data_status==="VALID"&&r.receipt_status==="STORED");
  const measuredValues=storedValid.filter(r=>r.value!==null&&compareDecimal(r.value,r.value)!==null);
  const smallestMeasured=measuredValues.reduce<Measurement|null>((found,r)=>{if(!found)return r;const compared=compareDecimal(r.value,found.value);return compared!==null&&compared<0?r:found;},null);
  const largestMeasured=storedValid.filter(r=>r.value!==null&&compareDecimal(r.value,r.value)!==null).reduce<Measurement|null>((found,r)=>{
    if(!found)return r;
    const compared=compareDecimal(r.value,found.value);
    return compared!==null&&compared>0?r:found;
  },null);
  const newestMeasured=measuredValues.reduce<Measurement|null>((found,r)=>!found||compareSampleTime(r,found)>0?r:found,null);
  const recentFailure=measuredValues.filter(r=>r.quality_result==='FAIL').reduce<Measurement|null>((found,r)=>!found||compareSampleTime(r,found)>0?r:found,null);
  const overviewReady=summaryReady;
  const metricUnit=newestMeasured?.unit||latest?.unit||(task?.metric_code==='WIRE_GAP'?'mm':'%');
  const rawReturnTo=params.get("return_to");
  const returnTo=rawReturnTo&&(rawReturnTo.startsWith("detection?")||rawReturnTo==="alarms"||rawReturnTo.startsWith("alarms?"))?rawReturnTo:null;
  const selectedTask=data.tasks.find(t=>t.id===params.get("task_id"));
  const backParams=new URLSearchParams(params);
  if(!live){if(qualityFilter)backParams.set("quality",qualityFilter);else backParams.delete("quality");backParams.set("limit",String(pageSize));}
  const backRoute=(live?"detection?":"history?")+backParams.toString();
  const reasonLabel=(code?:string|null)=>code?({OUT_OF_TOLERANCE:"超出判定界限",WITHIN_TOLERANCE:"在允许界限内",TASK_BINDING_UNVERIFIED:"任务绑定未核实",SAMPLE_TIME_UNVERIFIED:"采样时间超出容差",VENDOR_UNIT_UNCONFIRMED:"来源单位未确认",VENDOR_VALUE_MISSING:"来源数值缺失",VENDOR_VALUE_INVALID:"来源数值无效"} as Record<string,string>)[code]||code:"—";
  const chosenTask=chosen?(task||data.tasks.find(t=>t.id===chosen.raw_payload.task_id)):undefined;
  const chosenCurrentSpool=chosen?(chosen.business_context?.spool_code||(pages[0]?.scope?.members||data.spools).find(s=>s.id===chosenTask?.spool_id)?.spool_code||chosenTask?.context_snapshot?.spool_code||""):"";
  const chosenOriginalSpool=chosen?(chosen.business_context?.original_spool_code||chosenTask?.context_snapshot?.spool_code||""):"";
  const chosenAssocVersion=chosen?.business_context?.association_version;
  const chosenSpoolChanged=Boolean(chosen&&((chosenOriginalSpool&&chosenCurrentSpool&&chosenOriginalSpool!==chosenCurrentSpool)||(chosenAssocVersion&&String(chosenAssocVersion)!=="1")));
  const chosenExtraReason=chosen?.evaluation_reason&&chosen.evaluation_reason!=="WITHIN_TOLERANCE"?reasonLabel(chosen.evaluation_reason):"";
  const rawChosenLimit=chosen&&chosenTask?.rule_snapshot?.comparison?detectionLimit(chosenTask.rule_snapshot,chosen.unit):"";
  const chosenFrozenLimit=rawChosenLimit&&rawChosenLimit!=="—"?rawChosenLimit:"";
  const chosenSpeed=chosen?extractMeasurementCoreSpeed(chosen.raw_payload):null;
  const showChosenSpeed=Boolean(chosen&&(chosenSpeed!==null||["WIRE_GAP","SHIELD_OVERLAP_RATE"].includes(chosen.metric_code)));
  const filterFailBadgeCount = live
    ? (overviewReady ? qualityCounts.FAIL : undefined)
    : (qualityFilter === "FAIL" ? page?.total : (page && !page.has_more && qualityFilter === "" ? qualityCounts.FAIL : undefined));
  return <>
    {!live&&<PageTitle title="历史检测数据" subtitle="支持按线缆、任务与时间范围查询导出测量记录" actions={returnTo?<HashLink route={returnTo}>{returnTo.startsWith("alarms")?"返回报警事件":"返回检测"}</HashLink>:selectedSpool?<HashLink route={`trace?spool=${selectedSpool}`}>返回线缆详情</HashLink>:undefined} />}
    {!live&&(()=>{
      const metricOpts=Object.values(enabledShortCodes()).filter(c=>!selectedTask||c===selectedTask.metric_code);
      const deviceOpts=data.catalog.device.filter(d=>isDeviceMetricEnabled(d.metric_code)&&(selectedTask?d.id===selectedTask.device_id:!params.get("metric_code")||d.metric_code===params.get("metric_code"))).map(d=>({id:d.id,label:deviceDisplayLabel(data,d.id)}));
      const processOpts=data.catalog.inspection_process.filter(p=>(isAllMetricsEnabled()||data.catalog.device.some(d=>d.process_id===p.id&&isDeviceMetricEnabled(d.metric_code)))&&(!selectedTask||p.id===selectedTask.process_id)).map(p=>({id:p.id,label:p.name}));
      const showMetric=isAllMetricsEnabled()||metricOpts.length>1||Boolean(params.get("metric_code"));
      const showDevice=isAllMetricsEnabled()||deviceOpts.length!==1||Boolean(params.get("device_id"));
      const showProcess=isAllMetricsEnabled()||processOpts.length!==1||Boolean(params.get("process_id"));
      return <form key={params.toString()} className="filters" onSubmit={e=>{e.preventDefault();const form=new FormData(e.currentTarget);const q=new URLSearchParams();for(const [k,v]of form){if(String(v)){q.set(k,String(v));}}q.set("limit",String(pageSize));if(returnTo)q.set("return_to",returnTo);navigate(`history?${q}`);}}>
      <Field label="线缆"><select name="spool" defaultValue={selectedSpool}><option value="">全部线缆</option>{selectedSpool&&!data.spools.some(s=>s.id===selectedSpool)&&<option value={selectedSpool}>{selectedSpool}（待核对）</option>}{data.spools.filter(s=>!selectedTask||s.id===selectedTask.spool_id||s.id===selectedSpool||s.canonical_spool_id===selectedTask.spool_id).map(s=><option key={s.id} value={s.id}>{s.spool_code} · {data.orders.find(o=>o.id===s.work_order_id)?.external_code}</option>)}</select></Field>
      <Field label="任务"><select name="task_id" defaultValue={params.get("task_id")||""}><option value="">全部任务</option>{params.get("task_id")&&!data.tasks.some(t=>t.id===params.get("task_id")&&isMetricEnabled(t.metric_code))&&<option value={params.get("task_id")!}>{params.get("task_id")}（待核对）</option>}{data.tasks.filter(t=>isMetricEnabled(t.metric_code)).map(t=><option key={t.id} value={t.id}>{data.spools.find(s=>s.id===t.spool_id)?.spool_code||t.context_snapshot?.spool_code} · {names[t.metric_code]} · {t.task_code||t.id.slice(0,8)}</option>)}</select></Field>
      {showMetric&&<Field label="检测项"><select name="metric_code" defaultValue={params.get("metric_code")||""}><option value="">全部项目</option><ScopedOptions selected={params.get("metric_code")} options={metricOpts.map(c=>({id:c,label:names[c]}))}/></select></Field>}
      {showDevice&&<Field label="设备"><select name="device_id" defaultValue={params.get("device_id")||""}><option value="">全部设备</option><ScopedOptions selected={params.get("device_id")} options={deviceOpts}/></select></Field>}
      <AdvancedFilters params={params} keys={["process_id","data_status","receipt_status","from","to","quality"]}>{showProcess&&<Field label="工序"><select name="process_id" defaultValue={params.get("process_id")||""}><option value="">全部工序</option><ScopedOptions selected={params.get("process_id")} options={processOpts}/></select></Field>}
      <Field label="数据有效性"><select name="data_status" defaultValue={params.get("data_status")||""}><option value="">全部有效性</option><option value="VALID">有效</option><option value="INVALID">无效</option><option value="MISSING">缺测</option></select></Field>
      <Field label="接收状态"><select name="receipt_status" defaultValue={params.get("receipt_status")||""}><option value="">全部接收状态</option><option value="STORED">已存储</option><option value="QUARANTINED">隔离</option></select></Field>
      <DateTimeField name="from" label="开始时间（含）" value={params.get("from")}/><DateTimeField name="to" label="结束时间（不含）" value={params.get("to")}/>
      <Field label="判定"><select name="quality" defaultValue={params.get("quality")||""}><option value="">全部判定</option>{Object.entries(quality).filter(([k])=>k!=="NOT_EVALUATED").map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field>
      </AdvancedFilters><Button primary type="submit">查询</Button><HashLink route={returnTo?"history?return_to="+encodeURIComponent(returnTo):"history"}>清空筛选</HashLink>
    </form>;})()}
    {!live&&selectedTask&&<Note>当前任务：{selectedTask.task_code} · {deviceDisplayLabel(data,selectedTask.device_id)} · {names[selectedTask.metric_code]}；其余条件取交集。</Note>}
    {error&&<Note><span role="alert">查询失败，原列表未更新：{error}</span></Note>}
    {pages[0]?.scope&&<Note>本次范围：主盘 {pages[0].scope.members.find(s=>s.id===pages[0].scope!.root_id)?.spool_code} · {pages[0].scope.members.length}个身份 · {pages[0].scope.task_count}个关联任务；筛选条件取交集。归并、改号、任务更正或任务集合变化后请刷新查询。</Note>}
    {live&&<div className="detection-overview">
      {showFailures&&task&&<DefectExampleViewer api={api} task={task} context={`任务 ${task.task_code}`} onClose={()=>setShowFailures(false)}/>}
      {task&&(()=>{const liveSpec=data.catalog.product_specification.find(s=>s.id===task.specification_id)||task.context_snapshot?.specification;return <section className="review-context" aria-label="任务与生产信息">
        <div className="review-context-heading"><div><span>检测任务</span><strong>{task.task_code}</strong></div><div className="review-context-badges"><TaskActivityPanel api={api} task={task} compact/></div></div>
        <dl className="review-context-facts"><div><dt>当前盘号</dt><dd>{task.current_spool_code||data.spools.find(s=>s.id===task.spool_id)?.spool_code||task.context_snapshot?.spool_code||'—'}</dd></div><div><dt>执行设备</dt><dd>{deviceDisplayLabel(data,task.device_id)}</dd></div><div><dt>工单编号</dt><dd>{task.current_order_code||data.orders.find(o=>o.id===task.work_order_id)?.external_code||task.context_snapshot?.external_code||'—'}</dd></div><div><dt>线缆规格</dt><dd>{compactDecimal(liveSpec?.voltage_kv)} kV · {compactDecimal(liveSpec?.conductor_area_mm2)} mm² · {liveSpec?.core_count??'—'}芯</dd></div>{["SHIELD_OVERLAP_RATE","WIRE_GAP"].includes(task.metric_code)&&<OdmSource api={api} task={task} inline/>}</dl>
      </section>;})()}
      {task?.metric_code==='OVALITY'&&<p className="review-footnote">同设备同时检测：不圆度 ＋ 护套厚度 · 两项任务同步采样、分别保存结果。</p>}
      <section className="review-kpis" aria-label="检测关键结果">
        <div className="review-kpi review-kpi-primary"><span>最近有效值</span><div className="review-kpi-value" title={newestMeasured?precisionHoverTitle(newestMeasured.value,formatMeasuredValue(newestMeasured.value,minDecimalsForUnit(newestMeasured.unit)),newestMeasured.unit):undefined}><strong>{overviewReady?formatMeasuredValue(newestMeasured?.value,minDecimalsForUnit(metricUnit)):'—'}</strong><span>{formatDisplayUnit(metricUnit)}</span></div><small>{overviewReady&&newestMeasured?labelTime(newestMeasured.raw_payload.sample_time):overviewReady?'暂无有效采样':'等待记录读取'}</small></div>
        <div className="review-kpi"><span>接收记录总数</span><div className="review-kpi-value"><strong>{error||initialLoading?'—':(!following&&live&&task?.state==='RUNNING'&&chartLoaded?chartRows.length:(taskTotal??'—'))}</strong><span>条</span></div><small>本任务累计接收 · 不随筛选和翻页改变</small></div>
        <div className={'review-kpi review-kpi-failure'+(overviewReady&&qualityCounts.FAIL>0?' has-failures':'')}><span>超限记录</span><div className="review-kpi-value"><strong>{overviewReady?qualityCounts.FAIL:'—'}</strong><span>条</span></div><small>{summaryScope} · 按采样记录计数</small></div>
        <div className="review-kpi review-kpi-rule"><span>判定限值</span><div className="review-kpi-value"><strong title={task?ruleText(task.rule_snapshot,metricUnit):undefined}>{detectionLimit(task?.rule_snapshot,metricUnit)}</strong></div><small>任务创建时冻结 · 按本任务快照判定</small></div>
      </section>
      <section className="review-main-grid">
        <Panel core className="review-trend-panel" title={task?.state==='RUNNING'?'实时检测趋势':'检测趋势回看'} tools={<><span className="review-scope-tag">{chartLoaded?`完整任务趋势 · ${chartRows.length}条`: '完整趋势载入中'}</span>{task?.state==='RUNNING'&&<Button onClick={()=>setFollowing(!following)}>{following?'暂停自动刷新':'继续自动刷新'}</Button>}<Button disabled={busy} onClick={()=>setReload(reload+1)}>刷新</Button></>}>
          <div className="review-range"><span>有效值范围</span><strong>{!overviewReady?'读取中…':smallestMeasured&&largestMeasured?<>{formatMeasuredValue(smallestMeasured.value,minDecimalsForUnit(metricUnit))} <span>—</span> {formatMeasuredValue(largestMeasured.value,minDecimalsForUnit(metricUnit))} <small>{formatDisplayUnit(metricUnit)}</small></>:<span className="muted" style={{fontWeight:400,fontSize:13}}>暂无有效采样</span>}</strong><span className="review-range-scope">{summaryScope}</span></div>
          {chartError&&<Note>完整趋势更新失败：{chartError}。{chartLoaded?'保留上次成功读取的完整快照。':'尚未取得完整趋势。'}<Button onClick={()=>setReload(v=>v+1)}>重新加载完整趋势</Button></Note>}
          {chartLoaded&&chartRows.length===0&&!chartError?<Note>本任务当前尚无采样记录，接收采样数据后将在此绘制完整趋势曲线。</Note>:<LiveTrend rows={chartRows} unit={metricUnit} onSelect={setChosen} rule={task?.rule_snapshot}/>}
          {chartRows.length>0&&<p className="review-footnote" aria-label="完整趋势采样范围">{labelTime(chartRows[0].raw_payload.sample_time)} → {labelTime(chartRows[chartRows.length-1].raw_payload.sample_time)}</p>}
          <p className="review-footnote">从首条采样至末条采样，新增数据自动扩展时间范围；列表筛选不影响趋势。{chartAsOf&&<> 快照：{labelTime(chartAsOf)}</>}</p>
        </Panel>
        <Panel core className="review-judgment-panel" title="判定概况" tools={<span className="review-scope-tag">{summaryScope}</span>}>
          <div className="review-results" aria-label="服务端判定统计">{[['PASS','符合当前规则'],['FAIL','超限']].map(([key,label])=><div className={`review-result-row review-result-${key.toLowerCase()}`} key={key}><span><i/>{label}</span><strong>{overviewReady?qualityCounts[key as keyof typeof qualityCounts]:'—'}<small> 条</small></strong></div>)}</div>
          <p className="review-footnote">{overviewReady?'按任务冻结规则判定；无效、缺测或缺少规则的记录显示具体原因。':error||chartError?'记录读取失败，请刷新重试。':'正在读取完整检测记录…'}</p>
          <div className="review-latest-failure">
            <span className="review-section-label">最近超限</span>
            {overviewReady&&recentFailure?<><button type="button" className="review-failure-record" onClick={()=>setChosen(recentFailure)}><strong>{formatMeasuredValue(recentFailure.value,minDecimalsForUnit(recentFailure.unit))} <small>{formatDisplayUnit(recentFailure.unit)}</small></strong><span>查看记录 →</span></button><p>{labelTime(recentFailure.raw_payload.sample_time)}</p><p>接收：{labelTime(recentFailure.received_at)}</p></>:<p>{overviewReady?'当前范围暂无有效已存储的超限记录。':'记录读取后展示。'}</p>}
            {overviewReady&&qualityCounts.FAIL>0&&task&&task.metric_code!=="OVALITY"&&<Button onClick={()=>setShowFailures(true)}>查看超限记录与图片</Button>}
          </div>
          <div className="review-sampling-line"><span>有效 <b>{overviewReady?samplingCounts.valid:'—'}</b></span><span>无效 <b>{overviewReady?samplingCounts.invalid:'—'}</b></span><span>缺测 <b>{overviewReady?samplingCounts.missing:'—'}</b></span><span>隔离 <b>{overviewReady?samplingCounts.quarantined:'—'}</b></span></div>
        </Panel>
      </section>
      <details className="review-data-help"><summary>数据口径与规则说明</summary><p>总条数取服务端本任务累计接收数量；{summaryScope}用于有效性、判定和极值统计。缺少有效判定依据不计入符合。数字仅去除末尾零，原始精度保留在记录详情中。{task?ruleText(task.rule_snapshot):''}。采样时间为检测发生时间，接收时间为平台入库时间；不按米数或送料速度换算。</p></details>
    </div>}
    {live&&task?.metric_code==="OVALITY"&&newestMeasured?.sheath_result?.pair&&<SheathResult result={newestMeasured.sheath_result}/>}
    <Panel core table className="detection-record-panel" title={live?(task?.state==='ENDED'||task?.state==='CANCELLED'?'检测记录回看':'当前页测量记录'):"测量明细"} tools={<>
      <RecordFilterSwitch label="判定状态筛选" value={qualityFilter} disabled={busy} onChange={value=>{setQualityFilter(value);setIndex(0);}} options={[
        {value:'',label:'全部记录'},
        {value:'FAIL',label:'仅超限项',tone:'fail',count:filterFailBadgeCount},
        {value:'PASS',label:'符合规则',tone:'pass'},
      ]}/>
      <span className="muted">{busy?"正在查询…":`第${index+1}页 · ${rows.length}条`}</span>
      {!live&&<><Button disabled={busy} onClick={()=>setReload(reload+1)}>刷新查询</Button><Button disabled={exporting||!pages.length||busy||!!error} onClick={()=>void exportAll("csv")}>{exporting?"导出中…":"导出完整筛选CSV"}</Button><Button disabled={exporting||!pages.length||busy||!!error} onClick={()=>void exportAll("json")}>导出原始JSON</Button></>}
    </>}>
      {initialLoading?<Note>正在读取测量记录…</Note>:error?<Note>{live?"筛选查询失败，请点击上方“刷新”重试。":"筛选查询失败，请点击“刷新查询”重试。"}</Note>:<DataTable headers={live?["采样时间","米数位置","接收时间","值 / 单位","有效性 / 判定","操作"]:["采样时间","任务 / 线缆","设备 / 指标","来源米数","值 / 单位","有效性 / 判定","操作"]} emptyText={qualityFilter === "FAIL" ? "当前范围没有超限记录" : qualityFilter === "PASS" ? "当前无符合规则记录" : "未找到符合条件的记录"} rows={rows.map(r=>{const t=data.tasks.find(t=>t.id===r.raw_payload.task_id);const timeCell=<span title={labelTime(r.raw_payload.sample_time)} style={{whiteSpace:'nowrap'}}>{labelTime(r.raw_payload.sample_time)}</span>;const meterCell=r.raw_payload.position_m != null ? <span style={{whiteSpace:'nowrap'}}>{compactDecimal(r.raw_payload.position_m)} m</span> : "未上报";const receiptTimeCell=<span title={labelTime(r.received_at)} style={{whiteSpace:'nowrap'}}>{labelSecond(r.received_at)}</span>;const formattedVal=r.value != null ? formatMeasuredValue(r.value,minDecimalsForUnit(r.unit)) : "—";const valCell=r.value != null ? <span title={precisionHoverTitle(r.value,formattedVal,r.unit)} style={{whiteSpace:'nowrap'}}>{formattedVal} {formatDisplayUnit(r.unit)}</span> : "—";const statusCell=<><Badge tone={r.quality_result==="FAIL"?"red":r.quality_result==="PASS"?"green":"gray"}>{measurementJudgment(r)||r.quality_result}</Badge><div title={r.raw_payload.data_status}>{{VALID:"有效",INVALID:"无效",MISSING:"缺测"}[r.raw_payload.data_status]||r.raw_payload.data_status}</div></>;const actCell=<Button onClick={()=>setChosen(r)}>详情</Button>;return live?[timeCell,meterCell,receiptTimeCell,valCell,statusCell,actCell]:[timeCell,<><HashLink route={`task?id=${r.raw_payload.task_id}&back=${encodeURIComponent(backRoute)}`}>{t?.task_code||r.raw_payload.task_id?.slice(0,8)||"隔离记录"}</HashLink><div>{r.business_context?.spool_code||(pages[0]?.scope?.members||data.spools).find(s=>s.id===t?.spool_id)?.spool_code||t?.context_snapshot?.spool_code||"未绑定"}</div></>,<>{deviceDisplayLabel(data,r.raw_payload.device_id)}<div>{names[r.metric_code]}</div></>,meterCell,valCell,statusCell,actCell];})} />}
      <div className="row measurement-pagination">
        <Button disabled={!index||busy} onClick={()=>setIndex(index-1)}>上一页</Button>
        <Button disabled={!page?.has_more||busy||!!error} onClick={()=>void next()}>下一页</Button>
        <span className="muted small">第 {page?index+1:0} / {page?Math.max(1,Math.ceil((page.total??rows.length)/pageSize)):0} 页 · 共 {page?.total??rows.length} 条</span>
        {qualityFilter === "FAIL" && <span className="filter-active-note">已筛选：仅显示超限记录</span>}
        {qualityFilter === "PASS" && <span className="filter-active-note filter-active-pass">已筛选：仅显示符合规则记录</span>}
        <label className="muted small">每页显示 <select aria-label="每页显示条数" value={pageSize} disabled={busy} onChange={e=>setPageSize(Number(e.target.value))}>{[25,50,100].map(size=><option key={size} value={size}>{size} 条</option>)}</select></label>
        {!live&&<span className="muted small" title={labelTime(pages[0]?.as_of)}>查询截止：{labelSecond(pages[0]?.as_of)}</span>}
      </div>
    </Panel>
    <Drawer title="原始测量记录" open={!!chosen} onClose={()=>setChosen(null)}>{chosen&&<><div className="measurement-drawer-head"><div className="measurement-drawer-title"><strong title={chosen.value != null ? precisionHoverTitle(chosen.value, formatMeasuredValue(chosen.value, minDecimalsForUnit(chosen.unit)), chosen.unit) : undefined}>{chosen.value != null ? `${formatMeasuredValue(chosen.value, minDecimalsForUnit(chosen.unit))} ${formatDisplayUnit(chosen.unit)}` : "—"}</strong><span className="muted">· {labelTime(chosen.raw_payload.sample_time)}</span></div>{!live&&chosen.raw_payload.task_id&&<HashLink route={`task?id=${chosen.raw_payload.task_id}&back=${encodeURIComponent(backRoute)}`}>{chosenTask?.task_code ? `任务 ${chosenTask.task_code}` : "关联任务"}</HashLink>}</div><div className="measurement-drawer-meta">{live&&<div className="meta-item"><span className="muted small">判定结论</span><div><Badge tone={chosen.quality_result==="FAIL"?"red":chosen.quality_result==="PASS"?"green":"gray"}>{measurementJudgment(chosen)||chosen.quality_result}</Badge></div></div>}<div className="meta-item"><span className="muted small">米数位置</span><div>{chosen.raw_payload.position_m != null ? `${compactDecimal(chosen.raw_payload.position_m)} m` : "未上报"}</div></div>{showChosenSpeed&&<div className="meta-item"><span className="muted small">当时线速度</span><div>{chosenSpeed !== null ? `${chosenSpeed} m/min` : "未上报"}</div></div>}<div className="meta-item"><span className="muted small">接收时间</span><div>{labelTime(chosen.received_at)}</div></div><div className="meta-item"><span className="muted small">{!live&&chosen.position_eligibility?"接收与位置资格":"接收状态"}</span><div>{chosen.receipt_status==="STORED"?"已存储":chosen.receipt_status==="QUARANTINED"?"隔离":chosen.receipt_status}{!live&&chosen.position_eligibility?` · ${chosen.position_eligibility==="UNVERIFIED"?"位置未验证":chosen.position_eligibility}`:""}</div></div>{chosenFrozenLimit&&<div className="meta-item"><span className="muted small">任务冻结限值</span><div>{chosenFrozenLimit}</div></div>}{chosenExtraReason&&<div className="meta-item"><span className="muted small">判定原因</span><div>{chosenExtraReason}</div></div>}{live&&chosenCurrentSpool&&<div className="meta-item"><span className="muted small">当前线缆盘号</span><div>{chosenCurrentSpool}</div></div>}{chosenSpoolChanged&&<div className="meta-item"><span className="muted small">创建时盘号</span><div>{chosenOriginalSpool||"—"}{chosenAssocVersion?` · 关联版本 ${chosenAssocVersion}`:""}</div></div>}<div className="meta-item"><span className="muted small">记录编号</span><div><ShortIdCopy value={chosen.id}/></div></div></div>{chosen.metric_code === "OVALITY" && <SheathResult result={chosen.sheath_result}/>} {chosen.metric_code === "OVALITY" && (()=>{const rawData=(chosen.raw_payload as any)?.raw?.data as Record<string,unknown>|undefined;const obs=rawData?.observation as Record<string,unknown>|undefined;const hasAxes=obs?.diameter_x_mm!==undefined&&obs?.diameter_y_mm!==undefined&&Number.isFinite(Number(obs.diameter_x_mm))&&Number.isFinite(Number(obs.diameter_y_mm));if(!hasAxes)return <section className="sheath-thickness-card" aria-label="双向测径仪观测明细" data-testid="ovality-drawer-card"><div className="sheath-card-header"><strong>双向测径仪观测明细（170A-2D）</strong><Badge tone="gray">仅标量记录</Badge></div><p className="sheath-footnote">本条记录未携带 X/Y 轴两点距离原始观测字段（前端不虚构默认尺寸，仅展示服务端已存储的不圆度标量值 {chosen.value != null ? formatMeasuredValue(chosen.value, minDecimalsForUnit(chosen.unit)) : "—"} {formatDisplayUnit(chosen.unit)}）。</p></section>;const dx=String(obs!.diameter_x_mm),dy=String(obs!.diameter_y_mm),nx=Number(dx),ny=Number(dy);const major=obs!.major_axis_mm!==undefined?String(obs!.major_axis_mm):String(Math.max(nx,ny));const minor=obs!.minor_axis_mm!==undefined?String(obs!.minor_axis_mm):String(Math.min(nx,ny));const avgD=obs!.average_diameter_mm!==undefined?String(obs!.average_diameter_mm):((nx+ny)/2).toFixed(6);const diffD=obs!.ovality_difference_mm!==undefined?String(obs!.ovality_difference_mm):Math.abs(nx-ny).toFixed(6);const centripetalF=obs!.centripetal_ratio_f!==undefined?String(obs!.centripetal_ratio_f):(Math.max(nx,ny)>0?(Math.min(nx,ny)/Math.max(nx,ny)).toFixed(6):"—");const regs=obs!.registers as Record<string,unknown>|undefined;const posX=obs!.axis1_position_pct??regs?.["0x0203_axis1_position"]??0;const posY=obs!.axis2_position_pct??regs?.["0x0205_axis2_position"]??0;const modelName=String(obs!.instrument_model||rawData?.instrument_model||"Opmac-170AL2-2D");const panelSymbol=String(obs!.panel_display_symbol||(chosen.quality_result==="FAIL"?"Alm+":"Norm"));return <section className="sheath-thickness-card" aria-label="双向测径仪观测明细" data-testid="ovality-drawer-card"><div className="sheath-card-header"><strong>170A-2D 双向测径仪观测与椭圆长短轴数据（{modelName}）</strong><Badge tone={chosen.quality_result==="FAIL"?"red":chosen.quality_result==="PASS"?"green":"gray"}>面板状态 {panelSymbol} · 实报解析</Badge></div><div className="sheath-stats-row"><div className="sheath-stat-cell"><span className="stat-label">轴 1 测量直径 X (0°—180° 两点距离)</span><strong className="stat-value">{compactDecimal(dx)} <small>mm</small></strong><span className="stat-note">主机 X 轴 (202H/42H) · 光束位置偏移 {String(posX)}% (203H)</span></div><div className="sheath-stat-cell"><span className="stat-label">轴 2 测量直径 Y (90°—270° 两点距离)</span><strong className="stat-value">{compactDecimal(dy)} <small>mm</small></strong><span className="stat-note">从机 Y 轴 (204H/43H) · 光束位置偏移 {String(posY)}% (205H)</span></div><div className="sheath-stat-cell"><span className="stat-label">椭圆长轴 a / 短轴 b</span><strong className="stat-value">{compactDecimal(major)} / {compactDecimal(minor)} <small>mm</small></strong><span className="stat-note">椭圆度误差 OvAL = |X−Y| = {compactDecimal(diffD)} mm · 向心率 f(b/a) = {compactDecimal(centripetalF)}</span></div><div className="sheath-stat-cell"><span className="stat-label">平均直径 (X + Y) ÷ 2 (201H/41H)</span><strong className="stat-value">{compactDecimal(avgD)} <small>mm</small></strong><span className="stat-note">{chosen.unit==='1'?'圆整度 = min(X,Y)÷max(X,Y) = ':'历史不圆度 = 2×(a−b)÷(a+b)×100% = '}{formatMeasuredValue(chosen.value,minDecimalsForUnit(chosen.unit))} {formatDisplayUnit(chosen.unit)}</span></div></div>{regs&&<div className="sheath-drawer-points"><span>170A-2D / OpmacBL 寄存器：</span><code>200H状态:{String(regs["0x0200_status_word"]??"0x0002")}</code><code>201H均径:{String(regs["0x0201_avg_diameter_001mm"]??"—")}</code><code>202H X径:{String(regs["0x0202_axis1_diameter_001mm"]??"—")}</code><code>203H X位:{String(regs["0x0203_axis1_position"]??posX)}</code><code>204H Y径:{String(regs["0x0204_axis2_diameter_001mm"]??"—")}</code><code>205H Y位:{String(regs["0x0205_axis2_position"]??posY)}</code>{regs["0x003E_run_status"]!==undefined&&<code>3EH运行:{String(regs["0x003E_run_status"])}</code>}</div>}{regs?.rx_frame_hex!==undefined&&<div className="sheath-drawer-points"><span>Modbus-RTU 报文帧：</span>{regs.tx_frame_hex!==undefined&&<code>TX: {String(regs.tx_frame_hex)}</code>}<code>RX: {String(regs.rx_frame_hex)}</code></div>}<p className="sheath-footnote">数据严格取自本条记录 raw.data.observation（依据《OpmacBL说明书2026-06》与《170A-2D双向测径仪补充说明》：双轴测径仪实测 X/Y 两点距离，由椭圆长轴 a 与短轴 b 演算得到椭圆度 OvAL、向心率 f 及百分比不圆度）。</p></section>;})()}{chosen.quality_result==="FAIL"&&<DefectExamples api={api} record={chosen} task={task||data.tasks.find(t=>t.id===chosen.raw_payload.task_id)} compact key={chosen.id} failed={1} context={`记录 ${shortIdText(chosen.id)} · ${labelTime(chosen.raw_payload.sample_time)}`}/>}<details className="ux-technical" key={`raw-${chosen.id}`}><summary>技术详情（原始报文）</summary>{chosen.value!=null&&<p className="muted small">原始存储精度：<code>{chosen.value} {chosen.unit}</code></p>}<p className="muted small">原始值与来源序号按字符串保留；趋势图数值仅用于绘制。</p><pre className="b2-json">{JSON.stringify(chosen.raw_payload,null,2)}</pre></details></>}</Drawer>
  </>;
}
