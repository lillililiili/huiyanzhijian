import {ImportConfiguration} from './ImportConfiguration';
import {OdmSource} from './OdmSource';
import {SheathDetection} from './SheathDetection';
import {RecipesPage} from './RecipesPage';
import {ReportingReports as ReportsLivePage, ReportingView as ReportLiveView} from './reporting/ReportingPages';

import {taskDisplayLabel} from './ExecutionSummary';
import {Specifications,ManagedDevices} from './CatalogPages';
import {WorkOrders} from './WorkOrders';
import {AdminRedirect} from '../shared/AdminRedirect';
import {OperationsPage,MetricDefinitions} from './OperationsPages';
import {TaskActivityPanel} from './ActivityStatus';
import {CableList} from './ServerLists';
import { useState, type ReactNode } from "react";
import { PageTitle } from "../ui/PageTitle";
import { Panel } from "../ui/Panel";
import { Button } from "../ui/Button";
import { Badge } from "../ui/Badge";
import { Note } from "../ui/Note";
import { Field, TextInput } from "../ui/Field";
import { HashLink } from "../ui/HashLink";
import { Modal } from "../ui/Modal";
import { Kpi } from "../ui/Kpi";
import { routeTitles } from "../app/hashRoute";
import { ProductionTasks, PlanPages, DiscoveryPage, TaskProcess } from "./ProductionPages";
import {TaskAssociation} from "./TaskAssociation";
import {CableTrace} from "./CableTrace";
import { Measurements } from "./Measurements";
import { AnomalyRecords } from "./AnomalyRecords";
import {ShortIdCopy} from './ShortIdCopy';
import {SpecPendingBadge,SpecReevaluation,isSpecPending,specPendingReason} from './SpecPending';
import { specificationLabel, codes, names, shortCode, taskState, ruleText, labelTime, labelSecond, trimNumber, taskEndReasonLabel, deviceDisplayLabel, type ApiClient, type Commands, type Workspace, type Person, type Task } from "./api";
import { defaultDetectionShortCode, isMetricEnabled } from "../shared/metricScope";
import "./live.css";

type Props={workspaceStatus?:"loading"|"ready"|"failed";route:string;params:URLSearchParams;api:ApiClient;commands:Commands;data:Workspace;user:Person;refresh:()=>Promise<void>;prepareForms?:()=>Promise<void>};
const status=(state:string)=><Badge tone={state==="RUNNING"?"blue":state==="ENDED"?"gray":"amber"}>{taskState[state]||state}</Badge>;
function TaskDetail({task,data,commands,refresh,user,api,params}: {task:Task;data:Workspace;commands:Commands;refresh:()=>Promise<void>;user:Person;api:ApiClient;params:URLSearchParams}){
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[ending,setEnding]=useState(false),[editingInfo,setEditingInfo]=useState(false),[reevalPrompt,setReevalPrompt]=useState(0),[reevalDone,setReevalDone]=useState(0);
  const write=user.permissions.includes("task:write"); const scanDriven=task.data_environment==="SIMULATED";
  async function start(){setBusy(true);setError("");try{await commands.run(`/tasks/${task.id}:start`,{},String(task.version));await refresh();}catch(e){setError((e as Error).message);await refresh();}finally{setBusy(false);}}
  const currentSpoolCode=data.spools.find(s=>s.id===task.spool_id)?.spool_code||task.context_snapshot.spool_code||"—";
  const currentOrderCode=data.orders.find(o=>o.id===task.work_order_id)?.external_code||task.context_snapshot.external_code||"—";
  const liveSpec=data.catalog.product_specification.find(s=>s.id===task.specification_id)||task.context_snapshot.specification;
  // TASKNO02：规格待确认看后台给的状态（人确认后即解除），不再拿创建时的快照去猜。
  const specPending=isSpecPending(task);
  const applicableSpecs=data.catalog.product_specification.filter(s=>s.enabled&&data.catalog.specification_applicability.some(a=>a.specification_id===s.id&&a.process_id===task.process_id&&a.metric_code===(task.metric_code==="SHEATH_THICKNESS"?"OVALITY":task.metric_code)));
  // 规格待确认、或原规格已停用时，下拉框不替人选，必须自己选一个。
  const specKept=!specPending&&applicableSpecs.some(s=>s.id===task.specification_id);
  const spoolReassociated=Boolean((task.original_spool_id&&task.original_spool_id!==task.spool_id)||(task.context_snapshot.spool_code&&task.context_snapshot.spool_code!==currentSpoolCode));
  const unitLabel=["WIRE_GAP","SHEATH_THICKNESS"].includes(task.metric_code)?"mm":"%";
  const rawRule=ruleText(task.rule_snapshot);
  const formattedRule=rawRule&&task.rule_snapshot?.comparison&&!rawRule.includes(unitLabel)?`${rawRule} ${unitLabel}`:rawRule;
  const meta: [string,ReactNode][]=[["任务编号",taskDisplayLabel(task)],["关联线缆盘",<HashLink route={`trace?spool=${task.spool_id}`}>{currentSpoolCode}</HashLink>],...(spoolReassociated?[["创建时原盘",<HashLink route={`trace?spool=${task.original_spool_id||task.spool_id}`}>{task.context_snapshot.spool_code}</HashLink>] as [string,ReactNode]]:[]),["所属工单",<HashLink route={`workorders?id=${task.work_order_id}`}>{currentOrderCode}</HashLink>],["规格",specPending?<span><SpecPendingBadge/> {specPendingReason(task)}数据暂不算超限，请在“完善生产信息”里选规格。</span>:specificationLabel(liveSpec)],["工序 / 检测项",`${data.catalog.inspection_process.find(p=>p.id===task.process_id)?.name||task.process_id} · ${names[task.metric_code]}`],["执行设备",deviceDisplayLabel(data, task.device_id)],["计划长度",task.planned_length_m != null ? `${trimNumber(task.planned_length_m)} m` : "未设定"],["冻结规则",specPending?"选好规格后生效":formattedRule],["创建时间",<span title={labelTime(task.created_at)}>{labelSecond(task.created_at)}</span>],["开始 / 结束",<span title={`${labelTime(task.started_at)} → ${labelTime(task.ended_at)}`}>{labelSecond(task.started_at)} → {labelSecond(task.ended_at)}</span>],...(task.end_reason?[["结束原因",taskEndReasonLabel(task.end_reason)] as [string,ReactNode]]:[])];
  return <><PageTitle title="检测任务详情" subtitle="工单、线缆、采样与状态" actions={<><HashLink route={params.get("back")||"tasks"}>{params.get("back")==="dashboard"?"返回工作台":params.get("back")?.startsWith("workorders?")?"返回工单详情":params.get("back")?.startsWith("trace?")?"返回线缆详情":params.get("back")?.startsWith("history?")?"返回历史查询":params.get("back")?.includes("view=plans")?"返回批量计划":params.get("back")?.startsWith("detection?")?"返回检测":"返回任务列表"}</HashLink>{write&&task.state!=="CANCELLED"&&<Button disabled={busy} onClick={()=>setEditingInfo(true)}>完善生产信息</Button>}{write&&!scanDriven&&task.state==="CREATED"&&<Button primary disabled={busy} onClick={()=>void start()}>开始检测</Button>}{write&&!scanDriven&&task.state==="RUNNING"&&<Button disabled={busy} onClick={()=>setEnding(true)}>结束检测</Button>}</>}/>
    {error&&<Note><span role="alert">{error}</span></Note>}<SpecReevaluation {...{api,commands,task,data,write,refresh}} prompt={reevalPrompt} onDone={()=>setReevalDone(n=>n+1)}/><Panel core title="任务与生产快照" tools={<div className="row" style={{gap:8}}><HashLink route={`detection?metric=${shortCode(task.metric_code)}&task=${task.id}`}>{task.state==="RUNNING"?"进入实时检测":"进入检测回看"}</HashLink><HashLink route={`history?task_id=${task.id}`}>查询历史记录</HashLink>{status(task.state)}</div>}><div className="detail-grid">{meta.map(([label,value])=><div className="meta-item" key={label}><span className="muted small">{label}</span><div>{value}</div></div>)}{["SHIELD_OVERLAP_RATE","WIRE_GAP"].includes(task.metric_code)&&<OdmSource api={api} task={task} asMetaItem/>}</div><Note>{scanDriven&&["SHIELD_OVERLAP_RATE","WIRE_GAP"].includes(task.metric_code)?"设备输入任务单号后自动开始检测；换单号自动切换任务。":scanDriven?"扫描任务码开始检测；扫下一任务码自动切换；边缘关机即结束。":"开始后需采集端确认绑定。同一设备换盘前先结束当前任务。"}</Note>{task.simultaneous_tasks?.length? <Note>同设备同时检测两项 · {task.simultaneous_tasks.map(t=><HashLink key={t.id} route={`task?id=${t.id}`}>{names[t.metric_code]} · {t.task_code} </HashLink>)} · 统一扫码启停，各自保存结果。</Note>:null}<details className="ux-technical"><summary>展开技术排障标识</summary><p>原任务编号：{task.task_code||"未分配"} · 版本 v{task.version}</p><p>内部ID：<ShortIdCopy value={task.id}/></p></details></Panel>
    <TaskActivityPanel api={api} task={task} revision={reevalDone}/><TaskProcess api={api} task={task} revision={reevalDone}/><TaskAssociation {...{api,commands,task,data,user,refresh}}/>
    {ending&&<Modal title="结束本次检测" open onClose={()=>setEnding(false)} submitLabel="确认结束" onSubmit={async v=>{await commands.run(`/tasks/${task.id}:end`,{reason:String(v.get("reason")).trim()},String(task.version));await refresh();}}><Field label="结束原因"><TextInput name="reason" required maxLength={1000}/></Field><Note>请先停止该设备采样。结束不代表质量合格。</Note></Modal>}
    {editingInfo&&<Modal title="完善生产信息" open onClose={()=>setEditingInfo(false)} submitLabel="保存修改" onSubmit={async v=>{
      const result=await commands.run<{specification_confirmed?:{rule_available:boolean};reevaluable_count?:number}>(`/tasks/${task.id}:production-info`,{
        work_order_code:String(v.get("work_order_code")||"").trim(),
        spool_code:String(v.get("spool_code")||"").trim(),
        specification_id:String(v.get("specification_id")||"").trim(),
        planned_length_m:String(v.get("planned_length_m")||"").trim()||null,
        reason:String(v.get("reason")||"").trim(),
      },String(task.version));
      await refresh();
      // 规格刚确认、之前又有没算过的数据：直接问要不要重算。
      if(result?.specification_confirmed?.rule_available&&(result.reevaluable_count||0)>0)setReevalPrompt(n=>n+1);
    }}>
      <Field label="所属工单号"><TextInput name="work_order_code" value={currentOrderCode==="—"?"":currentOrderCode} required maxLength={128}/></Field>
      <Field label="线缆盘号"><TextInput name="spool_code" value={currentSpoolCode==="—"?"":currentSpoolCode} required maxLength={128}/></Field>
      <Field label="线缆规格"><select name="specification_id" defaultValue={specKept?task.specification_id:""} required>{!specKept&&<option value="" disabled>请选择规格</option>}{applicableSpecs.map(s=><option key={s.id} value={s.id}>{specificationLabel(s)}</option>)}</select></Field>
      <Field label="计划长度（m，选填）"><TextInput name="planned_length_m" value={task.planned_length_m!=null?trimNumber(task.planned_length_m):""} placeholder="例如：1000"/></Field>
      <Field label="补充或修改说明"><TextInput name="reason" value={specPending?"确认规格":"补齐规格与工单"} required maxLength={1000}/></Field>
      <Note>{specPending?"保存后，这个任务后面进来的数据按所选规格算超限。":"更新本任务的工单、盘号、规格和计划长度；已采集数据不变。"}</Note>
    </Modal>}
  </>;
}
export function LivePages(props:Props){
  const {route,params,api,commands,data,user,refresh}=props;
  if(['users','settings','audit'].includes(route))return <AdminRedirect route={route} params={params}/>;
  const aliasMetrics: Record<string, string> = { gap: "jx", overlap: "dg", ovality: "by", sheath: "ht", orders: "workorders", spools: "trace", plans: "tasks" };
  if (route === "orders") return <WorkOrders {...props} />;
  if (route === "spools") return params.get("spool") ? <CableTrace {...{ data, commands, user, refresh, api }} id={params.get("spool")!} listBack={params.get("back") || undefined} /> : <CableList {...props} />;
  if (route === "plans") return <PlanPages {...props} />;
  if (route in aliasMetrics && ["gap", "overlap", "ovality", "sheath"].includes(route)) {
    const aliasParams = new URLSearchParams(params);
    aliasParams.set("metric", aliasMetrics[route]);
    return <LivePages {...props} route="detection" params={aliasParams} />;
  }
  if(route==="workorders")return <WorkOrders {...props}/>;
  if(route==="tasks"){if(params.get("view")==="plans")return <PlanPages {...props}/>;if(params.get("view")==="auto")return <DiscoveryPage {...props}/>;return <ProductionTasks {...props}/>;}
  if(route==="task"||route==="detection"){
    const id=params.get(route==="task"?"id":"task"),task=data.tasks.find(t=>t.id===id);
    const metricKey=params.get("metric")||defaultDetectionShortCode();
    const targetMetric=metricKey==="ht"?"SHEATH_THICKNESS":codes[metricKey];
    if(route==="detection"&&(!targetMetric||!isMetricEnabled(targetMetric)))return <Note>当前系统未启用该检测项目。<HashLink route={`detection?metric=${defaultDetectionShortCode()}`}>进入当前检测项目</HashLink></Note>;
    if(route==="detection"&&!id)return <ProductionTasks {...props} metric={targetMetric} detectionView={metricKey==="ht"?"ht":undefined}/>;
    if(!task||!isMetricEnabled(task.metric_code))return <Note>{props.workspaceStatus==="loading"?"正在读取任务，请稍候…":props.workspaceStatus==="failed"?"任务读取失败，请重试。":"任务不存在或无权查看。"}<HashLink route="tasks">返回任务列表</HashLink></Note>;
    if(route==="task")return <TaskDetail {...{task,data,commands,user,refresh,api,params}}/>;
    if(params.get("metric")&&targetMetric!==task.metric_code)return <Note>指标与任务不匹配。<HashLink route={`task?id=${task.id}`}>返回任务详情</HashLink></Note>;
    return <><PageTitle title={metricKey==="ht"?"护套厚度检测":`${names[task.metric_code]}检测`} subtitle="趋势与判定明细" actions={<><HashLink route={params.get("back")||`detection?metric=${metricKey==="ht"?"ht":shortCode(task.metric_code)}`}>{params.get("back")==="dashboard"?"返回工作台":"切换任务"}</HashLink><HashLink route={`task?id=${task.id}&back=${encodeURIComponent("detection?"+params)}`}>任务详情</HashLink></>}/>{metricKey==="ht"?<SheathDetection key={task.id} api={api} task={{...task,current_spool_code:data.spools.find(s=>s.id===task.spool_id)?.spool_code||task.current_spool_code,current_order_code:data.orders.find(o=>o.id===task.work_order_id)?.external_code||task.current_order_code}}/>:<Measurements key={task.id} api={api} data={data} task={task} params={params} live/>}</>;
  }
  if(route==="history")return <Measurements api={api} data={data} params={params}/>;
  if(route==="alarms")return <AnomalyRecords api={api} data={data} params={params} user={user}/>;
  if(route==="trace")return params.get("spool")?<CableTrace {...{data,commands,user,refresh,api}} id={params.get("spool")!} listBack={params.get("back")||undefined}/>:<CableList {...props}/>;
  if(route==="dashboard"){
    if(props.workspaceStatus && props.workspaceStatus!=="ready")return <><PageTitle title="工作台首页"/><Note>{props.workspaceStatus==="loading"?"正在读取任务与设备概况…":"概况读取失败，请重试。"}</Note></>;
    const day=(v:string)=>new Date(v).toLocaleDateString("en-CA",{timeZone:"Asia/Shanghai"});const today=day(new Date().toISOString());
    return <><PageTitle title="工作台首页" subtitle="平台实时任务与设备概况" actions={<Button onClick={()=>void refresh()}>刷新概况</Button>}/><div className="grid cols-4"><Kpi label="今日创建任务" value={data.tasks.filter(t=>day(t.created_at)===today).length} note="当日新建检测任务" icon="clipboard"/><Kpi label="今日登记线缆" value={data.spools.filter(s=>!s.canonical_spool_id&&day(s.created_at)===today).length} note="当日新登记物理线缆" icon="box"/><Kpi label="运行任务" value={data.tasks.filter(t=>t.state==="RUNNING").length} note="当前运行中的任务" icon="activity"/><Kpi label="在线设备" value={data.devices.filter(d=>d.online).length} note="通信正常连接的设备" icon="monitor"/></div><OperationsPage api={api} data={data} compact/></>;
  }
  if(route==="connections")return <ImportConfiguration api={api} user={user}/>;
  if(route==="monitor")return <OperationsPage api={api} data={data}/>;
  if(route==="devices"&&params.get("view")==="auto")return <DiscoveryPage {...props}/>;
  if(route==="devices")return <ManagedDevices {...props}/>;
  if(route==="metrics")return <MetricDefinitions data={data} api={api} commands={commands} user={user} refresh={refresh}/>;
  if(route==="specs")return <Specifications {...props}/>;
  if(route==="recipes")return <RecipesPage api={api} commands={commands} data={data} user={user} refresh={refresh} params={params}/>;
  if(route==="templates")return <><PageTitle title="报告管理"/><Note>此入口已移除。<HashLink route="reports">进入统计与质量报告</HashLink></Note></>;
  if(route==="analytics"||route==="reports")return <ReportsLivePage api={api} data={data} user={user} params={params} refresh={refresh}/>;
  if(route==="report")return <ReportLiveView api={api} data={data} user={user} params={params} refresh={refresh}/>;
  const pending:Record<string,string>={
    users:'请在管理后台维护账号与权限。',
    settings:'请在管理后台维护系统设置。',
    audit:'请在管理后台查看审计与日志。',
    connections:'按模板导入规格、配方、工单、线缆和任务。',
    mes:'未启用 MES 对接。',
    sync:'启用后在此查看工单接收和结果回传。'
  };
  return <><PageTitle title={routeTitles[route]||"页面不存在"}/><Panel core title={route==="mes"||route==="sync"?"模块说明":"功能说明"}><Note>{pending[route]||"此页面尚未启用。"}</Note></Panel></>;
}
