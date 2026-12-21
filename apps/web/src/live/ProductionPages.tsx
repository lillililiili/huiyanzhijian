import {WorkOrderTaskGroups} from './WorkOrderTaskGroups';
import {useWorkOrderTasks,type TaskListResult} from './groupedTaskData';
import {startVisiblePolling} from '../shared/refreshPolicy';
import {TaskLabels} from './TaskLabels';
import {DiscoveryRecipeForm} from './DiscoveryRecipeForm';
import {DefectExamples,DefectExampleViewer} from './DefectExamples';
import {usePlanDraft} from "./usePlanDraft";
import {AdvancedFilters,DateTimeField,ScopedOptions} from "./UxFields";
import {useRead,ServerList} from './ServerLists';
import {useRunningActivities} from './useActivityRead';
import {ActivityStatus,TaskExecutionStatus} from './ActivityStatus';
import {TaskSamples} from './TaskSamples';
import {useEffect,useState,type ReactNode} from 'react';
import {PageTitle} from '../ui/PageTitle';
import {Panel} from '../ui/Panel';
import {DataTable} from '../ui/DataTable';
import {Button} from '../ui/Button';
import {Badge} from '../ui/Badge';
import {Field,TextInput} from '../ui/Field';
import {Modal} from '../ui/Modal';
import {Note} from '../ui/Note';
import {HashLink} from '../ui/HashLink';
import {navigate} from '../app/hashRoute';
import {TaskSupplementForm,TaskForm,SpoolForm,WorkOrderForm} from './TaskForms';
import {taskOrderLabel,names,taskState,labelTime,labelSecond,trimNumber,taskEndReasonLabel,deviceDisplayLabel,shortCode,specificationLabel,ruleText,type ApiClient,type Commands,type Workspace,type Person,type Task} from './api';
import {formatMeasuredValue} from './detectionDisplay';
import {formatDisplayUnit,formatMeter,formatStatMean,minDecimalsForUnit} from '../shared/numericFormat';
import {formatAlarmActor} from './alarmTypes';
import './alarms.css';
import {enabledMetricNames,enabledMetrics,isAllMetricsEnabled,isDeviceMetricEnabled,isDualGaugeEnabled,isMetricEnabled,isWireGapOnlyMode} from '../shared/metricScope';

export type ProductionProps={api:ApiClient;commands:Commands;data:Workspace;user:Person;refresh:()=>Promise<void>;params:URLSearchParams;prepareForms?:()=>Promise<void>};
const renderSampleDetail=(m:NonNullable<Task['measurements']>)=>{const minDec=minDecimalsForUnit(m.unit),u=formatDisplayUnit(m.unit);return <div className="b3r3-samples"><div className="muted small">无效/缺测 {m.invalid} · 隔离 {m.quarantined}</div><div className="muted small" title={labelTime(m.latest_sample_at)}>最近：{labelSecond(m.latest_sample_at)}</div><div className="muted small">有效范围：{formatMeasuredValue(m.minimum,minDec)} ～ {formatMeasuredValue(m.maximum,minDec)}{u?` ${u}`:''} · 均值 {formatStatMean(m.mean,3,minDec)}</div></div>;};
const renderSampleCell=(m?:Task['measurements'],falseAlarms=0)=>!m?<TaskSamples summary={m}/>:m.total===0?<span className="muted small">尚无采样</span>:<div><div>样本 <strong>{m.total}</strong> · 有效 {m.valid} · {m.failed?<strong className="text-red">超限 {m.failed}{falseAlarms>0?`（误报 ${falseAlarms}）`:''}</strong>:'超限 0'}</div><details><summary className="muted small">查看范围与均值</summary>{renderSampleDetail(m)}</details></div>;
export function ProductionTabs({active="tasks"}:{active?:string}){return <nav aria-label="任务视图" className="row b3-tabs"><a href="#tasks" aria-current={active==="tasks"?"page":undefined}>检测任务</a><a href="#tasks?view=plans" aria-current={active==="plans"?"page":undefined}>批量计划</a></nav>;}
export function ProductionTasks(props:ProductionProps&{metric?:string;detectionView?:"ht";scopeSpec?:string;embedded?:boolean;externalRevision?:number;context?:{route:string;params:Record<string,string>}}){
 const {data,api,commands,refresh,user,params,metric}=props;const [modal,setModal]=useState('');
 const [labelTask,setLabelTask]=useState<Task|null>(null);
 const [voidModalTask,setVoidModalTask]=useState<Task|null>(null);
 const [voidBusyId,setVoidBusyId]=useState('');
 const [preparing,setPreparing]=useState(false),[prepareError,setPrepareError]=useState('');
 async function open(name:string){setPreparing(true);setPrepareError('');try{await (props.prepareForms||refresh)();setModal(name);}catch(e){setPrepareError((e as Error).message);}finally{setPreparing(false);}}
 const [revision,setRevision]=useState(0);const combinedRevision=revision+(props.externalRevision||0);const filter=new URLSearchParams(params);filter.delete('specification_id');filter.delete('view');filter.delete('metric');filter.delete('id');filter.delete('tab');filter.delete('back');if(metric)filter.set('metric_code',metric);filter.set('limit','20');
 const grouped=props.context?.route==='workorders';
 const groupFilter=new URLSearchParams(filter);groupFilter.delete('page');groupFilter.delete('limit');groupFilter.sort();
 const singleRead=useRead<TaskListResult>(api,grouped?null:'/production/tasks?'+filter,combinedRevision,60000);
 const groupRead=useWorkOrderTasks(api,grouped?groupFilter.toString():null,combinedRevision);
 const {value,error}=grouped?groupRead:singleRead;
 const activityFor=useRunningActivities(api,value?.items||[]);

 const wireGapOnly=isWireGapOnlyMode();
 const canWriteTask=user.permissions.includes('task:write');
 const canSupplement=canWriteTask&&!wireGapOnly,route=props.context?.route||(metric?'detection':'tasks');
 async function restoreTask(t:Task){
  setVoidBusyId(t.id);setPrepareError('');
  try{await commands.run(`/tasks/${t.id}:restore`,{},String(t.version));await reload();}
  catch(e){setPrepareError((e as Error).message);}
  finally{setVoidBusyId('');}
 }
 function go(q:URLSearchParams){if(props.context)for(const [k,v] of Object.entries(props.context.params))q.set(k,v);if(metric)q.set('metric',props.detectionView||shortCode(metric));navigate(route+'?'+q);}
 async function reload(){setPrepareError('');try{await refresh();setRevision(v=>v+1);}catch(e){setPrepareError((e as Error).message);}}

 const activeMetricNames=enabledMetricNames(),singleMetric=enabledMetrics().length===1;
 const taskHeaders=[
  ...(grouped?['任务号 / 盘号',metric?'执行设备':'设备 / 指标']:['任务单号','设备与限值']),
  '执行状态','通信与采样状态',...(metric?[]:['采样摘要']),'操作'
 ];
 function taskColumns(t:Task,primaryNo:string,spoolNo:string,orderNo:string){
  const dualGauge=["OVALITY","SHEATH_THICKNESS"].includes(t.metric_code)&&isDualGaugeEnabled()&&
   <div className="muted small">双项同步采集 · {t.acquisition_source_task_id?"护套厚度":"不圆度"}</div>;
  if(grouped)return [
   <><strong title={t.id}>{t.task_code}</strong>{t.report_excluded&&<> <Badge tone="amber">已作废（不计入报告）</Badge></>}<ScanExecution task={t}/><div><HashLink route={`trace?spool=${t.canonical_spool_id||t.spool_id}`}>{t.current_spool_code}</HashLink></div></>,
   <>{deviceDisplayLabel(data,t.device_id)}{!metric&&<div>{names[t.metric_code]}</div>}{dualGauge}</>
  ];

  const deviceLabel=deviceDisplayLabel(data,t.device_id);
  const suffix='（'+t.device_id+'）';
  const hideSpecState=wireGapOnly&&t.metric_code==='WIRE_GAP';
  const specPending=!hideSpecState&&Boolean(t.context_snapshot?.specification_pending&&t.specification_id===t.context_snapshot?.specification?.id);
  const unitLabel=['WIRE_GAP','SHEATH_THICKNESS'].includes(t.metric_code)?'mm':'%';
  const limitLabel=specPending?'待确认规格后判定':t.rule_snapshot?(hideSpecState&&!t.rule_snapshot.comparison?'按设备标准间隙判定':ruleText(t.rule_snapshot,unitLabel)):'暂无规则快照';
  return [
   <>
    <strong title={t.id}>{primaryNo}</strong>
    {t.report_excluded&&<div style={{marginTop:3}}><Badge tone="amber">已作废（不计入报告）</Badge></div>}
    <ScanExecution task={t}/>
    {spoolNo&&spoolNo!==primaryNo&&<div className="muted small">盘号：{spoolNo}</div>}
    {orderNo&&orderNo!==primaryNo&&orderNo!==spoolNo&&<div className="muted small">工单：{orderNo}</div>}
   </>,
   <>
    {specPending&&<Badge tone="warn">规格待确认</Badge>}
    <div className="task-device-name">{deviceLabel.endsWith(suffix)?<>{deviceLabel.slice(0,-suffix.length)}<span>{suffix}</span></>:deviceLabel}{!metric&&!singleMetric?` · ${names[t.metric_code]}`:''}</div>
    <div className="muted small" style={{textWrap:"balance"}}>限值：{limitLabel}</div>
    {dualGauge}
   </>
  ];
 }
 const renderTask=(t:Task)=>{
  const source=t.creation_source==='AUTO'?(wireGapOnly?'':'自动'):'手动';
  const preloaded=t.state==='CREATED'&&Boolean(t.measurements?.total||t.activity?.latest);
  const sourceNote=[source,preloaded?'已有预传采样':''].filter(Boolean).join(' · ');
  const spoolNo=(t.current_spool_code||data.spools.find(s=>s.id===t.spool_id)?.spool_code||t.context_snapshot?.spool_code||'').trim();
  const orderNo=(t.current_order_code||data.orders.find(o=>o.id===t.work_order_id)?.external_code||t.context_snapshot?.external_code||'').trim();
  const primaryNo=taskOrderLabel(t,null,spoolNo,orderNo);
  return [
  ...taskColumns(t,primaryNo,spoolNo,orderNo),
 <><TaskExecutionStatus state={t.state} {...activityFor(t)}/>{sourceNote&&<div className="muted small">{sourceNote}</div>}</>,<ActivityStatus {...activityFor(t)}/>,...(metric?[]:[renderSampleCell(t.measurements,t.false_alarm_count)]),
 <div className="ux-actions">{props.context?.route==='workorders'&&<Button onClick={()=>setLabelTask(t)}>下载条码</Button>}{Boolean(t.measurements?.failed)&&<DefectExamples api={api} task={t} failed={t.measurements?.failed} total={t.measurements?.total} context={`任务单 ${primaryNo}`} compact/>}<HashLink route={`detection?metric=${props.detectionView||shortCode(t.metric_code)}&task=${t.id}&back=${encodeURIComponent(route+'?'+params)}`}>{t.state==='ENDED'||t.state==='CANCELLED'?'回看检测':'进入检测'}</HashLink><HashLink route={`task?id=${t.id}&back=${encodeURIComponent(route+'?'+params)}`}>任务详情</HashLink>{!metric&&canWriteTask&&t.state==='ENDED'&&(t.report_excluded?<button type="button" className="btn" disabled={voidBusyId===t.id} onClick={()=>void restoreTask(t)}>{voidBusyId===t.id?'恢复中…':'恢复计入'}</button>:<button type="button" className="btn" disabled={voidBusyId===t.id} onClick={()=>setVoidModalTask(t)}>作废</button>)}</div>
  ];
 };

 const deviceOptions=data.catalog.device.filter(d=>isDeviceMetricEnabled(d.metric_code)&&(!metric||(d.metric_code===metric||(metric==="SHEATH_THICKNESS"&&d.metric_code==="OVALITY")))&&(!props.scopeSpec||data.catalog.specification_applicability.some(a=>a.specification_id===props.scopeSpec&&a.process_id===d.process_id&&a.metric_code===d.metric_code))).map(d=>({id:d.id,label:deviceDisplayLabel(data,d.id)}));
 const lineOptions=data.catalog.production_line.filter(l=>l.id===params.get("line_id")||data.catalog.device.some(d=>isDeviceMetricEnabled(d.metric_code)&&d.line_id===l.id&&(!metric||(d.metric_code===metric||(metric==="SHEATH_THICKNESS"&&d.metric_code==="OVALITY")))&&(!props.scopeSpec||data.catalog.specification_applicability.some(a=>a.specification_id===props.scopeSpec&&a.metric_code===d.metric_code&&a.process_id===d.process_id))));
 const showMetricFilter=!metric&&(isAllMetricsEnabled()||Object.keys(activeMetricNames).length>1||Boolean(params.get('metric_code')));
 const showDeviceFilter=isAllMetricsEnabled()||deviceOptions.length>1||Boolean(params.get('device_id'));
 const showLineFilter=isAllMetricsEnabled()||lineOptions.length>1||Boolean(params.get('line_id'));
 return <>{!props.embedded&&<PageTitle title={metric?`${props.detectionView==='ht'?'护套厚度':names[metric]} · 选择任务`:'检测任务列表'} subtitle={props.detectionView==='ht'?"与不圆度同设备同次采集，结果分开保存。":singleMetric?`设备上报任务单号后自动建任务。`:"设备上报任务单号后自动建任务；同一任务单可检测多项。"} actions={<><Button onClick={()=>void reload()}>刷新列表</Button>{canSupplement&&!metric&&<Button disabled={preparing} onClick={()=>void open('task')} title="正常自动建立；客户系统未下发时补录">手工补录任务</Button>}</>}/>}
 {preparing&&<Note>加载中…</Note>}<form key={params.toString()} className="filters" onSubmit={e=>{e.preventDefault();const q=new URLSearchParams();if(params.get('work_order_id'))q.set('work_order_id',params.get('work_order_id')!);new FormData(e.currentTarget).forEach((v,k)=>{if(String(v))q.set(k,String(v));});go(q);}}>
 <Field label="任务单号"><input name="q" defaultValue={params.get('q')||''} maxLength={128}/></Field>
 <Field label="执行状态"><select name="state" defaultValue={params.get('state')||''}><option value="">全部</option>{Object.entries(taskState).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field>
 {showMetricFilter&&<Field label="检测项目"><select name="metric_code" defaultValue={params.get('metric_code')||''}><option value="">全部</option>{Object.entries(activeMetricNames).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field>}
 {showDeviceFilter&&<Field label="设备"><select name="device_id" defaultValue={params.get('device_id')||''}><option value="">全部</option><ScopedOptions selected={params.get("device_id")} options={deviceOptions}/></select></Field>}
 <AdvancedFilters params={params} keys={["line_id","creation_source","from","to"]}>
 {showLineFilter&&<Field label="产线"><select name="line_id" defaultValue={params.get('line_id')||''}><option value="">全部</option>{lineOptions.map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>}
 <Field label="创建方式"><select name="creation_source" defaultValue={params.get('creation_source')||''}><option value="">全部</option><option value="MANUAL">手动 / 计划</option><option value="AUTO">自动发现</option></select></Field>
 <DateTimeField name="from" label="创建起点（含）" value={params.get("from")}/><DateTimeField name="to" label="创建终点（不含）" value={params.get("to")}/></AdvancedFilters><button className="btn primary" type="submit">查询</button><HashLink route={props.context?props.context.route+'?'+new URLSearchParams(props.context.params):metric?`detection?metric=${props.detectionView||shortCode(metric)}`:'tasks'}>重置</HashLink></form>
 {(error||prepareError)&&<Note><span role="alert">{error||prepareError}</span>{props.context&&<Button onClick={()=>void reload()}>重试</Button>}</Note>}
 {value?<><div className="row">筛选内 {value.total} 任务 · 待开始 {value.waiting} · 任务运行中 {value.running} · 已结束 {value.ended}{(value as any).cancelled ? ` · 已取消 ${(value as any).cancelled}` : ''}</div>
 {grouped?<WorkOrderTaskGroups key={groupFilter.toString()} tasks={value.items} data={data} back={route+'?'+params} headers={taskHeaders} renderTask={renderTask} page={Number(params.get('page')||1)} pageChange={page=>{filter.set('page',String(page));go(filter);}}/>:<Panel core table title={metric?"选择要查看的任务":"检测任务"}><DataTable className={metric?"ux-task-table task-picker":"ux-task-table task-list"} headers={taskHeaders} rows={value.items.map(renderTask)}/></Panel>}
 {!grouped&&<div className="row"><Button disabled={value.page===1} onClick={()=>{filter.set('page',String(value.page-1));go(filter);}}>上一页</Button><span>第 {value.page} 页 / {Math.max(1,Math.ceil(value.total/20))} 页</span><Button disabled={value.page*20>=value.total} onClick={()=>{filter.set('page',String(value.page+1));go(filter);}}>下一页</Button></div>}</>:!error&&<Note>读取任务中…</Note>}
 {labelTask&&<TaskLabels api={api} data={data} orderId={labelTask.work_order_id} taskId={labelTask.id} close={()=>setLabelTask(null)}/>}
 {voidModalTask&&<Modal title="标记作废（不计入报告）" open onClose={()=>setVoidModalTask(null)} submitLabel="确认作废" onSubmit={async v=>{const reason=String(v.get('reason')||'').trim();await commands.run(`/tasks/${voidModalTask.id}:void`,{reason:reason||undefined},String(voidModalTask.version));setVoidModalTask(null);await reload();}}><Field label="作废原因（选填）"><TextInput name="reason" maxLength={500} placeholder="例：试机调试 / 整盘重测作废"/></Field><Note>作废后该轮（含同次双测径关联项）不计入后续新生成的质量报告；已归档的历史报告不受影响，原始测量记录与报警保留不删，随时可恢复计入。</Note></Modal>}
 {modal==='order'&&<WorkOrderForm commands={commands} data={data} refresh={reload} close={()=>setModal('')}/>}{modal==='spool'&&<SpoolForm commands={commands} data={data} refresh={reload} close={()=>setModal('')}/>}{canSupplement&&modal==='task'&&<TaskSupplementForm commands={commands} data={data} refresh={reload} close={()=>setModal('')}/>}
 </>;
}
type PlanItem={id:string;request:Record<string,string>;task:Task|null;last_error:{message:string}|null;removed_at:string|null;remove_reason:string|null};
type Plan={id:string;name:string;created_at:string;items:PlanItem[];item_count:number;spool_count:number;ended_count:number;running_count:number;removed_count:number;failed_count:number};
export function PlanPages(props:ProductionProps){
 const {api,commands,data,user,params,refresh}=props,id=params.get('plan');const [revision,setRevision]=useState(0),[modal,setModal]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[creating,setCreating]=useState(false);
 const saved=usePlanDraft(user),draft=saved.draft.items,name=saved.draft.name,pending=Boolean(saved.draft.pendingKey);
 const setDraft=(items:Record<string,unknown>[])=>saved.update({...saved.draft,items,labels:{...saved.draft.labels,...Object.fromEntries(data.spools.map(s=>[s.id,s.spool_code]))}});
 const setName=(name:string)=>saved.update({...saved.draft,name});
 const {value,error:readError}=useRead<Plan>(api,id?'/plans/'+id:null,revision),write=user.permissions.includes('task:write');
 const canCreate=write&&!isWireGapOnlyMode();
 async function reload(){await refresh();setRevision(x=>x+1);}
 async function run(action:string,item?:string,reason?:string){setBusy(true);setError('');try{await commands.run(`/plans/${id}:${action}`,{...(item?{item_id:item}:{}),...(reason?{reason}:{})});await reload();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 const plan=value,active=plan?.items.filter(i=>!i.removed_at)||[],finished=active.length>0&&active.every(i=>i.task?.state==='ENDED');
 const planRecipe=(id:unknown)=>{if(!id)return '仅采集';const r=data.catalog.recipes.find(r=>r.id===id);return r?`${r.code} · ${r.name} · ${r.revision}`:'配方版本资料不可用';};
 const planDevice=(id:unknown)=>{const d=data.catalog.device.find(d=>d.id===id);return d?`${d.id} · ${d.name}`:String(id);};
 return <><PageTitle title={id?`批量计划 · ${plan?.name||'读取中'}`:'批量检测计划'} subtitle="跨工单、跨盘安排检测任务。" actions={<>{id&&<Button onClick={()=>void reload()}>刷新计划详情</Button>}{!id&&canCreate&&<Button primary onClick={()=>setCreating(!creating)}>{creating?"返回计划列表":name||draft.length?"继续未保存草稿":"新建计划"}</Button>}{id&&<HashLink route={params.get("back")||"tasks?view=plans"}>返回计划列表</HashLink>}</>}/><ProductionTabs active="plans"/>
 {(error||readError)&&<Note><span role="alert">{error||readError}</span></Note>}
 {saved.storageError&&<Note><span role="alert">{saved.storageError}</span></Note>}{!id&&<>{!creating&&<ServerList api={api} data={data} params={params} revision={revision} kind="plans"/>}
 {canCreate&&creating&&<Panel core title="新建计划"><Note>{pending?"上次保存未确认，请重试，不会重复创建。":"草稿仅存于本标签页，保存后才写入平台。"}</Note>{busy&&<Note>正在处理，请稍候…</Note>}<Field label="计划名称"><input disabled={busy||pending} value={name} maxLength={128} onChange={e=>setName(e.target.value)}/></Field><div className="row"><Button disabled={busy||pending} onClick={async()=>{setBusy(true);setError('');try{await (props.prepareForms||refresh)();setModal('add');}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>添加多盘执行项</Button><Button primary disabled={busy||!draft.length||!name.trim()} onClick={async()=>{setBusy(true);setError('');try{const p=await saved.save(api);navigate(`tasks?view=plans&plan=${p.id}`);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>{pending?"重试确认保存":"保存计划"}（{draft.length}项）</Button></div><Note>最多 50 项。保存后生成任务，失败项可单独重试。</Note>{!draft.length?<Note>尚未添加执行项</Note>:<DataTable headers={['盘号','设备 / 配方','计划长度 m','操作']} rows={draft.map((i,n)=>[data.spools.find(s=>s.id===i.spool_id)?.spool_code||saved.draft.labels[String(i.spool_id)]||String(i.spool_id),planDevice(i.device_id)+' / '+planRecipe(i.recipe_version_id)+(i.sheath_recipe_version_id&&isMetricEnabled('SHEATH_THICKNESS')?' / 护套：'+planRecipe(i.sheath_recipe_version_id):''),trimNumber(String(i.planned_length_m)),<Button disabled={busy||pending} onClick={()=>setDraft(draft.filter((_,j)=>j!==n))}>移除草稿项</Button>])}/>}</Panel>}</>}
 {plan&&<><Panel core title="执行汇总"><div className="row">有效项 {active.length} · 申请盘数 {new Set(active.map(i=>i.request.spool_id)).size} · 当前盘数 {new Set(active.map(i=>i.task?.spool_id||i.request.spool_id)).size} · 结束 {active.filter(i=>i.task?.state==='ENDED').length} · 失败 {active.filter(i=>i.last_error).length} · {!active.length?'无有效执行项':finished?'执行完成':'尚未全部结束'}</div>{active.length>0&&(()=>{const endedCnt=active.filter(i=>i.task?.state==='ENDED').length,pct=Math.min(100,Math.round((endedCnt/active.length)*100));return <div className={`ux-micro-progress${pct===100?' is-done':''}`} style={{maxWidth:360}} aria-hidden="true"><span style={{width:`${pct}%`}}/></div>;})()}<Note>计划完成只表示执行结束，不代表质量合格。</Note>{write&&active.length>0&&<div className="row">{canCreate&&<Button disabled={busy} onClick={()=>void run('generate')}>生成 / 重试未生成项</Button>}{active.every(i=>i.task?.data_environment==='REAL')&&<Button primary disabled={busy} onClick={()=>void run('start')}>批量开始 / 重试</Button>}</div>}</Panel>
 <Panel core table title="逐盘执行矩阵"><DataTable headers={['原申请盘号 / 工单','当前任务盘号 / 工单','指标','设备 / 配方','任务编号 / 状态','任务采样摘要','结果 / 移除原因','操作']} rows={plan.items.map(i=>[<>{data.spools.find(s=>s.id===i.request.spool_id)?.spool_code||i.request.spool_id}<div>{data.orders.find(o=>o.id===i.request.work_order_id)?.external_code}</div></>,i.task?<><HashLink route={`trace?spool=${i.task.spool_id}`}>{data.spools.find(s=>s.id===i.task?.spool_id)?.spool_code||i.task.spool_id}</HashLink><div>{data.orders.find(o=>o.id===i.task?.work_order_id)?.external_code}</div>{i.task.spool_id!==i.request.spool_id&&<small>关联已更正</small>}</>:'未生成',`${i.request.metric_code==='OVALITY'&&isMetricEnabled('SHEATH_THICKNESS')?'不圆度 ＋ 护套厚度（同时检测）':names[i.request.metric_code]}`,`${planDevice(i.request.device_id)} / ${planRecipe(i.request.recipe_version_id)}${i.request.sheath_recipe_version_id&&isMetricEnabled('SHEATH_THICKNESS')?' / 护套：'+planRecipe(i.request.sheath_recipe_version_id):''}`,i.task?<>{[i.task,...(i.task.simultaneous_tasks||[]).filter(t=>isMetricEnabled(t.metric_code))].map(t=><div key={t.id}><HashLink route={`task?id=${t.id}&back=${encodeURIComponent("tasks?"+params)}`}>{t.task_code} · {names[t.metric_code]} · {taskState[t.state]}</HashLink>{t.report_excluded&&<> <Badge tone="amber">已作废</Badge></>}</div>)}</>:'未生成',i.task?renderSampleCell(i.task.measurements,i.task.false_alarm_count):'未生成',i.removed_at?'已移除：'+i.remove_reason:i.last_error?.message||'无执行错误',write&&!i.removed_at?<div className="row">{canCreate&&!i.task&&<Button disabled={busy} onClick={()=>void run('generate',i.id)}>生成此项</Button>}{i.task?.state==='CREATED'&&i.task.data_environment!=='SIMULATED'&&<Button disabled={busy} onClick={()=>void run('start',i.id)}>开始此项</Button>}{(!i.task||i.task.state==='CREATED')&&<Button disabled={busy} onClick={()=>setModal(i.id)}>移除未执行项</Button>}</div>:'—'])}/></Panel></>}
 {canCreate&&modal==='add'&&<TaskForm commands={commands} data={data} refresh={refresh} close={()=>setModal('')} collect={items=>{const merged=[...draft];for(const item of items)if(!merged.some(i=>i.spool_id===item.spool_id&&i.device_id===item.device_id))merged.push(item);if(merged.length>50)throw Error('一个计划最多50项');setDraft(merged);}}/>}
 {modal&&modal!=='add'&&<Modal title="移除未执行项" open onClose={()=>setModal('')} onSubmit={async v=>{await run('remove',modal,String(v.get('reason')));}}><Field label="原因"><TextInput name="reason" required maxLength={1000}/></Field><Note>待开始的任务将取消。</Note></Modal>}
 </>;
}
type Profile={device_id:string;enabled:boolean;specification_id:string;recipe_version_id:string|null;sheath_recipe_version_id?:string|null;version:string};
export function DiscoveryPage({api,commands,data,user}:ProductionProps){
 const [revision,setRevision]=useState(0),[selected,setSelected]=useState('');const {value,error}=useRead<Profile[]>(api,'/discovery-profiles',revision);const visibleDevices=data.catalog.device.filter(d=>isDeviceMetricEnabled(d.metric_code));const current=value?.find(p=>p.device_id===selected),device=visibleDevices.find(d=>d.id===selected);
 const wireGapOnly=isWireGapOnlyMode();
 return <><PageTitle title="产线自动发现" subtitle={wireGapOnly?"设备上报新任务单号后自动建单，并按设备标准间隙判定。":"设备上报任务单号后自动建任务，按派工表匹配规格。"}/><HashLink route="devices">返回设备档案</HashLink>{error&&<Note>{error}</Note>}<Panel core table title="设备自动任务配置"><DataTable headers={wireGapOnly?['设备 / 产线','检测项','模式','判定标准']:['设备 / 产线','检测项','模式','规格 / 配方','操作']} rows={visibleDevices.map(d=>{const p=value?.find(x=>x.device_id===d.id);const lineName=data.catalog.production_line.find(l=>l.id===d.line_id)?.name||d.line_id;const specObj=p?data.catalog.product_specification.find(s=>s.id===p.specification_id):undefined;if(wireGapOnly)return [<>{deviceDisplayLabel(data, d.id)}<div className="muted small">{lineName}</div></>,names[d.metric_code],'自动建单已启用','按设备上报标准间隙（≤ 标准间隙）自动判定'];return [<>{deviceDisplayLabel(data, d.id)}<div className="muted small">{lineName}</div></>,names[d.metric_code],p?.enabled?'自动发现已启用':'手动模式',p?<>{specObj?specificationLabel(specObj):p.specification_id}<div>{p.recipe_version_id?(data.catalog.recipes.find(r=>r.id===p.recipe_version_id)?.name||p.recipe_version_id)+' · '+(data.catalog.recipes.find(r=>r.id===p.recipe_version_id)?.revision||''):'仅采集'}</div>{d.metric_code==='OVALITY'&&isMetricEnabled('SHEATH_THICKNESS')&&<div>护套：{p.sheath_recipe_version_id?(data.catalog.recipes.find(r=>r.id===p.sheath_recipe_version_id)?.name||p.sheath_recipe_version_id)+' · '+(data.catalog.recipes.find(r=>r.id===p.sheath_recipe_version_id)?.revision||''):'尚未配置该规格标准'}</div>}{p.recipe_version_id&&data.catalog.recipes.find(r=>r.id===p.recipe_version_id)?.enabled===false&&<strong className="text-red">配方已停用，请重新配置</strong>}</>:'未配置',user.permissions.includes('task:write')?<Button disabled={!value} onClick={()=>setSelected(d.id)}>配置</Button>:'只读'];})}/></Panel><Note>{wireGapOnly?"设备输入或扫码新任务单号后自动建单，并按设备当前上报的标准间隙判定合格与超限抓拍，无需在平台预置产品规格或判定规则。":"设备上报新任务单号时自动建立检测任务：已匹配启用规格时冻结对应配方限值；未匹配到规格时标记“规格待确认”，仅记录数值不作合格判定。"}</Note>
 {!wireGapOnly&&device&&<DiscoveryRecipeForm device={device} current={current} api={api} commands={commands} close={()=>setSelected('')} saved={()=>setRevision(x=>x+1)}/>}

 </>;
}
export function ScanExecution({task}:{task:Task}){
 const run=task.context_snapshot.scan_execution;
 if(task.data_environment!=='SIMULATED')return null;
 return <div className="muted small">第{run?.round||1}次采集{run&&<> · <HashLink route={'task?id='+run.source_task_id}>查看来源任务</HashLink></>}</div>;
}
export function TaskProcess({api,task,primaryNo,technicalDetails}: {api:ApiClient;task:Task;primaryNo?:string;technicalDetails?:ReactNode}){
 const wireGapOnly=isWireGapOnlyMode()&&task.metric_code==='WIRE_GAP';
 const exampleContext=primaryNo==null&&taskOrderLabel(task)===task.task_code?'任务 '+task.task_code:'任务单 '+(primaryNo||taskOrderLabel(task));
 const [preview,setPreview]=useState(false);useEffect(()=>setPreview(false),[task.id]);
 const [tick,setTick]=useState(0);
 const {value,error}=useRead<{plan:{id:string;name:string}|null;encounter:{encounter_id:string;enter_payload:{occurred_at:string};exit_payload:{occurred_at:string}|null}|null;transitions:{from_state:string;to_state:string;reason:string;occurred_at:string;actor_id:string;actor_name?:string|null}[];measurements:{total:number;valid:number;invalid:number;failed:number;unevaluated:number;quarantined:number;latest_sample_at:string|null;minimum:string|null;maximum:string|null;unit?:string|null;shopfloor_hints?:{meter_reset_count:number;stationary_repeat_count:number;stationary_position_count?:number;stationary_position_m:string|null;unconnected_meter:boolean}}}>(api,'/task-details/'+task.id,task.version+':'+tick);
 useEffect(()=>{if(task.state!=='RUNNING'||(!value&&!error))return;return startVisiblePolling(()=>setTick(n=>n+1),5000);},[task.state,value,error]);
 const unitStr = value?.measurements.unit || (task.metric_code === 'SHIELD_OVERLAP_RATE' || task.metric_code === 'OVALITY' ? '%' : 'mm');
 const doneSteps = task.state === 'ENDED' || task.state === 'CANCELLED' ? 3 : task.state === 'RUNNING' ? 2 : 1;
 const taskStages = [
  { step: 1, title: '任务创建', doneLabel: '已创建', pendingLabel: '待创建' },
  { step: 2, title: '启动采集', doneLabel: task.state === 'RUNNING' ? '采集中' : '已执行', pendingLabel: '待扫码/启动' },
  { step: 3, title: task.state === 'CANCELLED' ? '任务取消' : '检测结束', doneLabel: task.state === 'CANCELLED' ? '已取消' : '已结束', pendingLabel: '待结束归档' }
 ];
 // TASKNO03：建任务那条记录（无来源状态 → 待开始）已由下面的“任务创建”一行表示，不再列成“待开始 → 待开始”；
 // 状态没有变化的记录同样不列。
 const moves=(value?.transitions||[]).filter(t=>t.from_state&&t.from_state!==t.to_state);
 const plan=value?.plan;
 const hints=value?.measurements?.shopfloor_hints;
 const planLabel=plan?<HashLink route={`tasks?view=plans&plan=${plan.id}`}>{plan.name}</HashLink>:'独立任务';
 const sourceLabel=task.creation_source==='AUTO'?'自动发现':'手动 / 计划';
 const shopfloorAlerts=value&&<>
  {(hints?.meter_reset_count||0)>0&&<div className="shopfloor-alert-bar is-warn" role="status"><span>生产中途米数归零或回退 {hints!.meter_reset_count} 次，已自动分段记录（前后超限不会混成同一处）。若现场换了新收线盘，请核实盘号归属。</span><HashLink className="btn" route={`detection?metric=${shortCode(task.metric_code)}&task=${task.id}`}>查看分段记录</HashLink></div>}
  {(hints?.stationary_repeat_count||0)>0&&(()=>{
   const posCount=hints!.stationary_position_count||1;
   const posText=hints!.stationary_position_m!=null?(posCount>1?`${formatMeter(hints!.stationary_position_m)} m 等 ${posCount} 处共`:`${formatMeter(hints!.stationary_position_m)} m 处`):'同一位置';
   return <div className="shopfloor-alert-bar is-warn" role="status"><span>机台在 {posText}原地重拍 {hints!.stationary_repeat_count} 条（米数未动），疑似停车未关相机。</span><HashLink className="btn" route={`detection?metric=${shortCode(task.metric_code)}&task=${task.id}`}>查看停车记录</HashLink></div>;
  })()}
 </>;
 const timeline=value&&<>
<div className="alarm-stepper" style={{gridTemplateColumns:'repeat(3, 1fr)'}} aria-label="任务三阶段进度">
 {taskStages.map((st, idx) => {
  const isDone = idx < doneSteps && !(idx === 1 && task.state === 'RUNNING');
  const isCurrent = (idx === 1 && task.state === 'RUNNING') || (idx === doneSteps && doneSteps < 3);
  return <div key={st.step} className={`alarm-step ${isDone ? 'is-done' : isCurrent ? 'is-current' : 'is-upcoming'}`}>
   <div className="alarm-step-dot">{isDone ? '✓' : st.step}</div>
   <div className="alarm-step-body"><div className="alarm-step-title">{st.title}</div><div className="alarm-step-status">{isDone ? st.doneLabel : isCurrent ? (task.state === 'RUNNING' && idx === 1 ? '采集中' : '当前待办') : st.pendingLabel}</div></div>
  </div>;
 })}
</div>
<div className="alarm-timeline">
 <div className={`timeline-item is-occurred HANDLE${moves.length === 0 && doneSteps < 3 ? ' leads-to-pending' : ''}`}>
  <div className="timeline-header"><span><span className="timeline-stage-tag done">已记录</span>任务创建 · {task.creation_source === 'AUTO' ? '自动发现引擎' : '生产派工'}</span><span className="timeline-time" title={labelTime(task.created_at)}>{labelSecond(task.created_at)}</span></div>
  <div className="timeline-flow"><span>初始状态：</span><span className="badge amber">待开始</span></div>
  <div className="timeline-opinion">已建立检测任务，冻结规格与判定标准快照。</div>
 </div>
 {moves.map((t, idx) => {
  const leadsToPending = idx === moves.length - 1 && doneSteps < 3;
  const toneClass = t.to_state === 'ENDED' ? 'REVIEW' : t.to_state === 'CANCELLED' ? 'TRIGGER' : 'HANDLE';
  return <div key={idx} className={`timeline-item is-occurred ${toneClass}${leadsToPending ? ' leads-to-pending' : ''}`}>
   <div className="timeline-header"><span><span className="timeline-stage-tag done">已记录</span>{taskState[t.to_state] || '状态待确认'} · {formatAlarmActor(t.actor_name, t.actor_id, task.device_id)}</span><span className="timeline-time" title={labelTime(t.occurred_at)}>{labelSecond(t.occurred_at)}</span></div>
   <div className="timeline-flow"><span>状态流转：</span><span className="badge gray">{taskState[t.from_state] || (t.from_state?'状态待确认':'待开始')}</span><span>&rarr;</span><span className={`badge ${t.to_state === 'ENDED' ? 'green' : t.to_state === 'RUNNING' ? 'blue' : 'gray'}`}>{taskState[t.to_state] || '状态待确认'}</span></div>
   {t.reason && <div className="timeline-opinion">{taskEndReasonLabel(t.reason)}</div>}
  </div>;
 })}
 {task.state === 'CREATED' && <>
  <div className="timeline-item is-pending is-current-stage">
   <div className="timeline-header"><span><span className="timeline-stage-tag current">当前待办</span>启动检测采集 · 现场设备 / 操作员</span><span className="timeline-time">等待扫码或启动</span></div>
   <div className="timeline-flow"><span>预计流转：</span><span className="badge muted-badge">待开始</span><span>&rarr;</span><span className="badge muted-badge">任务运行中</span></div>
   <div className="timeline-pending-desc">扫码或在平台启动后开始接收数据。</div>
  </div>
  <div className="timeline-item is-pending is-upcoming-stage">
   <div className="timeline-header"><span><span className="timeline-stage-tag upcoming">后续环节</span>完成采集归档 · 系统 / 操作员</span><span className="timeline-time">尚未到达</span></div>
   <div className="timeline-flow"><span>预计流转：</span><span className="badge muted-badge">任务运行中</span><span>&rarr;</span><span className="badge muted-badge">已结束</span></div>
   <div className="timeline-pending-desc">检测完成或切换任务单后结束。</div>
  </div>
 </>}
 {task.state === 'RUNNING' && <div className="timeline-item is-pending is-current-stage">
  <div className="timeline-header"><span><span className="timeline-stage-tag current">当前待办</span>完成采集归档 · 系统 / 操作员</span><span className="timeline-time">采集中</span></div>
  <div className="timeline-flow"><span>预计流转：</span><span className="badge muted-badge">任务运行中</span><span>&rarr;</span><span className="badge muted-badge">已结束</span></div>
  <div className="timeline-pending-desc">采集中，停止送料或切换任务单后自动结束。</div>
 </div>}
</div>
{value.encounter&&<Note>过料进料时间：{labelSecond(value.encounter.enter_payload.occurred_at)} · 出料时间：{labelSecond(value.encounter.exit_payload?.occurred_at)}</Note>}
 </>;
 return <>{preview&&<DefectExampleViewer api={api} task={task} context={exampleContext} onClose={()=>setPreview(false)}/>} {error&&<Note>{error}</Note>}{value&&<>{shopfloorAlerts}<Panel core title="执行与采样摘要"><ScanExecution task={task}/><div className={wireGapOnly?"process-summary gap-process-summary":"process-summary"}>
{!wireGapOnly&&<div><span className="process-label">所属计划</span><span>{planLabel}</span><span className="muted small">创建方式：{sourceLabel}</span></div>}
<div><span className="process-label">样本数量</span><strong>{value.measurements.total}</strong><span>有效 {value.measurements.valid} · 无效 {value.measurements.invalid}</span></div>
<div><span className="process-label">样本判定</span><span>超限 <b className={Number(value.measurements.failed)?'text-red':''}>{value.measurements.failed}</b></span><span>隔离 {value.measurements.quarantined}</span></div>
<div><span className="process-label">上报长度</span><span>{task.reported_length_m != null ? `${formatMeter(task.reported_length_m)} m` : '未上报'}</span><span className="muted small">{task.length_status==='REPORTED_UNVERIFIED'?'未校准':task.length_status==='COUNTER_CHANGED'?'计数段改变 / 倒退':'待采集端上报'}</span></div>
<div className="process-wide"><span className="process-label">采样范围与时间</span><span>有效值范围：{value.measurements.minimum != null && value.measurements.maximum != null ? `${formatMeasuredValue(value.measurements.minimum, minDecimalsForUnit(unitStr))} ～ ${formatMeasuredValue(value.measurements.maximum, minDecimalsForUnit(unitStr))} ${formatDisplayUnit(unitStr)}` : '暂无有效采样'}</span><span title={labelTime(value.measurements.latest_sample_at)}>最近采样：{labelSecond(value.measurements.latest_sample_at)}</span></div>
</div><p className="muted small" style={{margin:'8px 0 0'}}>样本数含隔离记录（单列）。</p></Panel><DefectExamples api={api} task={task} key={task.id} failed={value.measurements.failed} total={value.measurements.total} context={exampleContext} onPreview={()=>setPreview(true)}/></>}
 {wireGapOnly ? <>
   <details className="panel task-fold ux-technical">
     <summary>技术详情</summary>
     <div className="panel-body">
       {value&&<p>所属计划：{planLabel}</p>}
       <p>创建方式：{sourceLabel}</p>
       {technicalDetails}
     </div>
   </details>
   <details className="panel task-fold">
     <summary>任务状态时间线</summary>
     <div className="panel-body">{timeline || (error?'时间线读取失败':'正在读取时间线…')}</div>
   </details>
 </> : value&&<Panel core title="任务状态生命周期（时间线）">{timeline}</Panel>}
 </>;
}
export function SpoolEditor({data,commands,refresh,user,id}:Pick<ProductionProps,'data'|'commands'|'refresh'|'user'>&{id:string}){
 const [open,setOpen]=useState(false);const s=data.spools.find(s=>s.id===id);if(!s)return null;
 return <>{user.permissions.includes('task:write')&&<Button onClick={()=>setOpen(true)}>修改盘号 / 同盘归并</Button>}{s.canonical_spool_id&&<HashLink route={`trace?spool=${s.canonical_spool_id}`}>查看归并主盘</HashLink>}{open&&<Modal title="维护线缆身份" open onClose={()=>setOpen(false)} onSubmit={async v=>{await commands.run('/spools/'+id+':edit',{spool_code:String(v.get('code')).trim(),canonical_spool_id:v.get('target')||null,reason:String(v.get('reason')).trim()},String(s.version||1));await refresh();}}><Field label="盘号"><TextInput name="code" value={s.spool_code} required maxLength={128}/></Field><Field label="同一物理线缆的主盘"><select name="target" defaultValue={s.canonical_spool_id||''}><option value="">独立盘 / 解除归并</option>{data.spools.filter(x=>x.id!==id&&!x.canonical_spool_id&&x.specification_id===s.specification_id).map(x=><option key={x.id} value={x.id}>{x.spool_code} · {data.orders.find(o=>o.id===x.work_order_id)?.external_code||'无工单'}</option>)}</select></Field><Field label="修改依据 / 原因"><TextInput name="reason" required maxLength={1000}/></Field><Note>仅同一物理盘可归并；检测中不能改。</Note></Modal>}</>;
}
