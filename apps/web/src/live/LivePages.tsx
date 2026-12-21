import {ImportConfiguration} from './ImportConfiguration';
import {useTaskOrderSource} from './OdmSource';
import {SheathDetection} from './SheathDetection';
import {RecipesPage} from './RecipesPage';
import {ReportingReports as ReportsLivePage, ReportingView as ReportLiveView} from './reporting/ReportingPages';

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
import { routeTitles } from "../app/hashRoute";
import { ProductionTasks, PlanPages, DiscoveryPage, TaskProcess } from "./ProductionPages";
import {TaskAssociation} from "./TaskAssociation";
import {CableTrace} from "./CableTrace";
import { Measurements } from "./Measurements";
import { AnomalyRecords } from "./AnomalyRecords";
import {ShortIdCopy} from './ShortIdCopy';
import { taskOrderLabel, specificationLabel, codes, names, shortCode, taskState, ruleText, labelTime, labelSecond, trimNumber, taskEndReasonLabel, deviceDisplayLabel, type ApiClient, type Commands, type Workspace, type Person, type Task } from "./api";
import { defaultDetectionShortCode, isMetricEnabled, isWireGapOnlyMode } from "../shared/metricScope";
import "./live.css";

type Props={workspaceStatus?:"loading"|"ready"|"failed";route:string;params:URLSearchParams;api:ApiClient;commands:Commands;data:Workspace;user:Person;refresh:()=>Promise<void>;prepareForms?:()=>Promise<void>};
const status=(state:string)=><Badge tone={state==="RUNNING"?"blue":state==="ENDED"?"gray":"amber"}>{taskState[state]||"状态待确认"}</Badge>;
function TaskDetail({task,data,commands,refresh,user,api,params}: {task:Task;data:Workspace;commands:Commands;refresh:()=>Promise<void>;user:Person;api:ApiClient;params:URLSearchParams}){
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[ending,setEnding]=useState(false),[editingInfo,setEditingInfo]=useState(false),[correctingOrder,setCorrectingOrder]=useState(false),[voiding,setVoiding]=useState(false);
  const write=user.permissions.includes("task:write"); const scanDriven=task.data_environment==="SIMULATED";
  async function start(){setBusy(true);setError("");try{await commands.run(`/tasks/${task.id}:start`,{},String(task.version));await refresh();}catch(e){setError((e as Error).message);await refresh();}finally{setBusy(false);}}
  async function restoreTask(){setBusy(true);setError("");try{await commands.run(`/tasks/${task.id}:restore`,{},String(task.version));await refresh();}catch(e){setError((e as Error).message);await refresh();}finally{setBusy(false);}}
  const currentSpoolCode=data.spools.find(s=>s.id===task.spool_id)?.spool_code?.trim()||task.current_spool_code?.trim()||task.context_snapshot.spool_code?.trim()||"—";
  const currentOrderCode=data.orders.find(o=>o.id===task.work_order_id)?.external_code?.trim()||task.current_order_code?.trim()||task.context_snapshot.external_code?.trim()||"—";
  const applicableSpecs=data.catalog.product_specification.filter(s=>s.enabled&&data.catalog.specification_applicability.some(a=>a.specification_id===s.id&&a.process_id===task.process_id&&a.metric_code===(task.metric_code==="SHEATH_THICKNESS"?"OVALITY":task.metric_code)));
  const originalSpool=task.context_snapshot.spool_code?.trim();
  const spoolReassociated=Boolean((task.original_spool_id&&task.original_spool_id!==task.spool_id)||(originalSpool&&originalSpool!==currentSpoolCode));
  const wireGapOnly=isWireGapOnlyMode()&&task.metric_code==="WIRE_GAP";
  const unitLabel=["WIRE_GAP","SHEATH_THICKNESS"].includes(task.metric_code)?"mm":"%";
  const rawRule=ruleText(task.rule_snapshot);
  const formattedRule=wireGapOnly&&!task.rule_snapshot?.comparison?"按设备标准间隙判定":(rawRule&&task.rule_snapshot?.comparison&&!rawRule.includes(unitLabel)?`${rawRule} ${unitLabel}`:rawRule);
  const source=useTaskOrderSource(api,task);
  const boundNo=task.odm_line_id?.trim()||task.context_snapshot?.odm_line_id?.trim()||source;
  const canEditInfo=write&&task.state!=="CANCELLED"&&!(wireGapOnly&&boundNo);
  const canCorrectEndedOdmOrder=write&&wireGapOnly&&Boolean(boundNo)&&task.state==="ENDED";
  const specPending=!wireGapOnly&&Boolean(task.context_snapshot.specification_pending&&task.specification_id===task.context_snapshot.specification?.id);
  const canKeepSpec=!specPending&&applicableSpecs.some(s=>s.id===task.specification_id);
  const fallbackSpecId=applicableSpecs.find(s=>s.id===task.specification_id)?.id||applicableSpecs[0]?.id||task.specification_id;
  const specField=!wireGapOnly&&editingInfo&&(
      <Field label="产品规格">
        <select name="specification_id" defaultValue={canKeepSpec?task.specification_id:""} required>
          <option value="">{applicableSpecs.length?"请选择产品规格":"暂无适用的产品规格"}</option>
          {applicableSpecs.map(s=><option key={s.id} value={s.id}>{specificationLabel(s)}</option>)}
        </select>
      </Field>
  );
  const primaryNo=taskOrderLabel({...task,current_spool_code:currentSpoolCode,current_order_code:currentOrderCode},{odm_line_id:source});
  const meta: [string,ReactNode][]=[["任务单号",<><ShortIdCopy value={primaryNo} prefix=""/>{task.report_excluded&&<> <Badge tone="amber">已作废（不计入报告）</Badge></>}</>]];
  if(boundNo&&boundNo!==primaryNo) meta.push(["设备原始单号",`${boundNo}（已更正）`]);
  if(task.report_excluded&&task.report_exclude_reason) meta.push(["作废说明",task.report_exclude_reason]);
  if(specPending) meta.push(["判定状态",<span><Badge tone="warn">规格待确认</Badge> 暂不判定。{write&&task.state!=="CANCELLED"&&"可在“完善任务信息”中指定。"}</span>]);
  meta.push(["工序 / 检测项",`${data.catalog.inspection_process.find(p=>p.id===task.process_id)?.name||task.process_id} · ${names[task.metric_code]}`],["执行设备",deviceDisplayLabel(data, task.device_id)]);
  if(!wireGapOnly)meta.push(["计划长度",task.planned_length_m != null ? `${trimNumber(task.planned_length_m)} m` : "未设定"]);
  meta.push([wireGapOnly?"判定标准":"冻结规则",formattedRule],["创建时间",<span title={labelTime(task.created_at)}>{labelSecond(task.created_at)}</span>],["开始 / 结束",<span title={`${labelTime(task.started_at)} → ${labelTime(task.ended_at)}`}>{labelSecond(task.started_at)} → {labelSecond(task.ended_at)}</span>],...(task.end_reason?[["结束原因",taskEndReasonLabel(task.end_reason)] as [string,ReactNode]]:[]));
  const technicalDetails=<>
        <p>内部任务流水号：{task.task_code||"未分配"} · 版本 v{task.version}</p>
        <p>内部ID：<ShortIdCopy value={task.id}/></p>
        {spoolReassociated&&<>
          <p>创建时原盘：{originalSpool===primaryNo?"同任务单":originalSpool||"—"}</p>
          <TaskAssociation {...{api,commands,task,data,user,refresh}}/>
        </>}
  </>;
  const backParam=params.get("back"),backMonitor=backParam==="monitor"||backParam==="dashboard";
  return <><PageTitle title="检测任务详情" subtitle="任务单、判定限值、采样与状态" actions={<><HashLink route={backMonitor?"monitor":backParam||"tasks"}>{backMonitor?"返回综合监控":backParam?.startsWith("workorders?")?"返回工单详情":backParam?.startsWith("trace?")?"返回线缆详情":backParam?.startsWith("history?")?"返回历史查询":backParam?.includes("view=plans")?"返回批量计划":backParam?.startsWith("detection?")?"返回检测":"返回任务列表"}</HashLink>{canEditInfo&&<Button disabled={busy} onClick={()=>setEditingInfo(true)}>完善任务信息</Button>}{canCorrectEndedOdmOrder&&<Button disabled={busy} onClick={()=>setCorrectingOrder(true)}>更正单号</Button>}{write&&!scanDriven&&task.state==="CREATED"&&<Button primary disabled={busy} onClick={()=>void start()}>开始检测</Button>}{write&&!scanDriven&&task.state==="RUNNING"&&<Button disabled={busy} onClick={()=>setEnding(true)}>结束检测</Button>}{write&&task.state==="ENDED"&&(task.report_excluded?<Button disabled={busy} onClick={()=>void restoreTask()}>恢复计入</Button>:<Button disabled={busy} onClick={()=>setVoiding(true)}>作废</Button>)}</>}/>
    {error&&<Note><span role="alert">{error}</span></Note>}<Panel core title="任务与生产快照" tools={<div className="row" style={{gap:8}}><HashLink route={`detection?metric=${shortCode(task.metric_code)}&task=${task.id}`}>{task.state==="RUNNING"?"进入实时检测":"进入检测回看"}</HashLink><HashLink route={`history?task_id=${task.id}`}>查询历史记录</HashLink>{status(task.state)}</div>}><div className="detail-grid task-facts">{meta.map(([label,value])=><div className="meta-item" key={label}><span className="muted small">{label}</span><div>{value}</div></div>)}</div><Note>{scanDriven&&["SHIELD_OVERLAP_RATE","WIRE_GAP"].includes(task.metric_code)?"设备输入任务单号后自动开始检测；换单号自动切换任务。":scanDriven?"扫描任务码开始检测；扫下一任务码自动切换；边缘关机即结束。":"开始后需采集端确认绑定。同一设备切换任务单前先结束当前任务。"}</Note>{task.simultaneous_tasks?.length? <Note>同设备同时检测两项 · {task.simultaneous_tasks.map(t=><HashLink key={t.id} route={`task?id=${t.id}`}>{names[t.metric_code]} </HashLink>)} · 统一扫码启停，各自保存结果。</Note>:null}{!wireGapOnly&&<details className="ux-technical"><summary>展开技术排障标识</summary>{technicalDetails}</details>}
    </Panel>
    <TaskActivityPanel api={api} task={task}/><TaskProcess api={api} task={task} primaryNo={primaryNo} technicalDetails={technicalDetails}/>
    {ending&&<Modal title="结束本次检测" open onClose={()=>setEnding(false)} submitLabel="确认结束" onSubmit={async v=>{await commands.run(`/tasks/${task.id}:end`,{reason:String(v.get("reason")).trim()},String(task.version));await refresh();}}><Field label="结束原因"><TextInput name="reason" required maxLength={1000}/></Field><Note>请先停止该设备采样。结束不代表质量合格。</Note></Modal>}
    {voiding&&<Modal title="标记作废（不计入报告）" open onClose={()=>setVoiding(false)} submitLabel="确认作废" onSubmit={async v=>{const reason=String(v.get("reason")||"").trim();await commands.run(`/tasks/${task.id}:void`,{reason:reason||undefined},String(task.version));setVoiding(false);await refresh();}}><Field label="作废原因（选填）"><TextInput name="reason" maxLength={500} placeholder="例：试机调试 / 整盘重测作废"/></Field><Note>作废后该轮（含同次双测径关联项）不计入后续新生成的质量报告；已归档的历史报告不受影响，原始测量记录与报警保留不删，随时可恢复计入。</Note></Modal>}
    {canCorrectEndedOdmOrder&&correctingOrder&&<Modal title="更正任务单号" open onClose={()=>setCorrectingOrder(false)} submitLabel="确认更正" onSubmit={async v=>{
      const nextNo=String(v.get("correct_task_order_no")||"").trim();
      const reason=String(v.get("reason")||"").trim();
      if(!nextNo)throw Error("请输入更正后的任务单号");
      if(!reason)throw Error("请填写更正原因");
      const preserveSpool=currentSpoolCode!=="—"&&currentSpoolCode!==primaryNo&&currentSpoolCode!==boundNo;
      await commands.run(`/tasks/${task.id}:production-info`,{
        work_order_code:nextNo,
        spool_code:preserveSpool?currentSpoolCode:nextNo,
        specification_id:task.specification_id,
        planned_length_m:task.planned_length_m??null,
        reason,
        correct_task_order:true,
      },String(task.version));
      setCorrectingOrder(false);
      await refresh();
    }}>
      <Field label="更正后任务单号"><TextInput key={primaryNo} name="correct_task_order_no" aria-label="更正后任务单号" value={primaryNo} required maxLength={128}/></Field>
      {boundNo&&<div className="muted small">设备原始上报单号：{boundNo}（更正后将归入新单号统计与质量报告）</div>}
      <Field label="更正说明"><TextInput name="reason" aria-label="更正说明" value="现场单号录入纠错" required maxLength={1000}/></Field>
      <Note>仅更正业务归属单号，不改动已采集的测量数值与设备原始报文。</Note>
    </Modal>}
    {canEditInfo&&editingInfo&&<Modal title="完善任务信息" open onClose={()=>setEditingInfo(false)} submitLabel="保存修改" onSubmit={async v=>{
      const number=boundNo?primaryNo:String(v.get("task_order_no")||"").trim();
      // 接口按整组字段保存，隐藏计划长度时必须原样传回，避免更正单号清空历史值。
      const length=wireGapOnly ? task.planned_length_m ?? null : String(v.get("planned_length_m")||"").trim()||null;
      const reason=String(v.get("reason")||"").trim();
      if(!number)throw Error("请输入任务单号");
      if(!wireGapOnly&&length&&(!/^\d{1,14}(\.\d{1,10})?$/.test(length)||Number(length)<=0))throw Error("计划长度须为正数，整数最多 14 位，小数最多 10 位");
      if(!reason)throw Error("请填写补充或修改说明");
      // 保留旧任务的异名关联，仅在操作员更改任务单号时同步改号。
      const keepCodes=number===primaryNo;
      await commands.run(`/tasks/${task.id}:production-info`,{
        work_order_code:keepCodes&&currentOrderCode!=="—"?currentOrderCode:number,
        spool_code:keepCodes&&currentSpoolCode!=="—"?currentSpoolCode:number,
        specification_id:wireGapOnly?fallbackSpecId:String(v.get("specification_id")||"").trim(),
        planned_length_m:length,
        reason,
      },String(task.version));
      await refresh();
    }}>
      <Field label="任务单号"><TextInput key={primaryNo} name="task_order_no" aria-label="任务单号" value={primaryNo} required maxLength={128} readOnly={Boolean(boundNo)}/></Field>
      {boundNo&&<div className="muted small">设备已上报绑定任务单号</div>}
      {!wireGapOnly&&(canKeepSpec?<details className="ux-technical"><summary>更正任务匹配</summary>{specField}</details>:specField)}
      {!wireGapOnly&&<Field label="计划长度（m，选填）"><TextInput name="planned_length_m" aria-label="计划长度（m，选填）" inputMode="decimal" value={task.planned_length_m!=null?trimNumber(task.planned_length_m):""} placeholder="例如：1000"/></Field>}
      <Field label="补充或修改说明"><TextInput name="reason" aria-label="补充或修改说明" value={wireGapOnly||canKeepSpec?"完善任务信息":"补齐任务单规格"} required maxLength={1000}/></Field>
      <Note>修改任务信息不会改变已采集的数据。</Note>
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
    if(route==="task")return <TaskDetail key={task.id} {...{task,data,commands,user,refresh,api,params}}/>;
    if(params.get("metric")&&targetMetric!==task.metric_code)return <Note>指标与任务不匹配。<HashLink route={`task?id=${task.id}`}>返回任务详情</HashLink></Note>;
    const detBack=params.get("back"),detBackMonitor=detBack==="monitor"||detBack==="dashboard";
    return <><PageTitle title={metricKey==="ht"?"护套厚度检测":`${names[task.metric_code]}检测`} subtitle="趋势与判定明细" actions={<><HashLink route={detBackMonitor?"monitor":detBack||`detection?metric=${metricKey==="ht"?"ht":shortCode(task.metric_code)}`}>{detBackMonitor?"返回综合监控":"切换任务"}</HashLink><HashLink route={`task?id=${task.id}&back=${encodeURIComponent("detection?"+params)}`}>任务详情</HashLink></>}/>{metricKey==="ht"?<SheathDetection key={task.id} api={api} task={{...task,current_spool_code:data.spools.find(s=>s.id===task.spool_id)?.spool_code||task.current_spool_code,current_order_code:data.orders.find(o=>o.id===task.work_order_id)?.external_code||task.current_order_code}}/>:<Measurements key={task.id} api={api} data={data} task={task} params={params} live/>}</>;
  }
  if(route==="history")return <Measurements api={api} data={data} params={params}/>;
  if(route==="alarms")return <AnomalyRecords api={api} data={data} params={params} user={user}/>;
  if(route==="trace")return params.get("spool")?<CableTrace {...{data,commands,user,refresh,api}} id={params.get("spool")!} listBack={params.get("back")||undefined}/>:<CableList {...props}/>;
  if(route==="connections")return isWireGapOnlyMode()
    ? <ManagedDevices {...props} params={new URLSearchParams()}/>
    : <ImportConfiguration api={api} user={user}/>;
  if(route==="monitor"||route==="dashboard")return <OperationsPage api={api} data={data} refresh={refresh} workspaceStatus={props.workspaceStatus}/>;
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
    mes:'未启用 MES 对接。',
    sync:'启用后在此查看工单接收和结果回传。'
  };
  return <><PageTitle title={routeTitles[route]||"页面不存在"}/><Panel core title={route==="mes"||route==="sync"?"模块说明":"功能说明"}><Note>{pending[route]||"此页面尚未启用。"}</Note></Panel></>;
}
