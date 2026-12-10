import {AdvancedFilters,DateTimeField,ScopedOptions} from "./UxFields";
import {SpoolForm,TaskForm} from "./TaskForms";
import type {ProductionProps} from "./ProductionPages";
import {useState} from 'react';
import {Panel} from '../ui/Panel';
import {PageTitle} from '../ui/PageTitle';
import {DataTable} from '../ui/DataTable';
import {Field} from '../ui/Field';
import {Button} from '../ui/Button';
import {Note} from '../ui/Note';
import {HashLink} from '../ui/HashLink';
import {navigate} from '../app/hashRoute';
import {Badge} from '../ui/Badge';
import {names,labelTime,labelSecond,specificationLabel,deviceDisplayLabel,type ApiClient,type Workspace} from './api';
import {enabledMetricNames,isAllMetricsEnabled,isDeviceMetricEnabled,isMetricEnabled} from '../shared/metricScope';
import {OrderSpecs} from './SpecPending';

export {useRead} from '../shared/useRead';
import {useRead} from '../shared/useRead';
export const planStates:Record<string,string>={DRAFT:'待生成',READY:'待执行',RUNNING:'执行中',PARTIAL:'部分结束',COMPLETED:'执行完成',FAILED:'执行有失败项',EMPTY:'无有效项'};
export const cableStates:Record<string,string>={NO_TASK:'未分配任务',WAITING:'待检测',RUNNING:'有运行任务',PARTIAL:'部分结束',COMPLETED:'执行结束',CANCELLED:'全部取消'};
type ListResult={items:any[];total:number;page:number;limit:number;as_of:string;active_items?:number;failed_items?:number;tasks?:number;running_tasks?:number};
type Props={api:ApiClient;data:Workspace;params:URLSearchParams;revision?:number};
export function ServerList({api,data,params,revision=0,kind,context,onAssign,scopeSpec}:{kind:'plans'|'spools';scopeSpec?:string;onAssign?:(row:any)=>void;context?:{route:string;params:Record<string,string>}}&Props){
 const [tick,setTick]=useState(0),isPlan=kind==='plans',base=isPlan?'tasks?view=plans':'trace',route=context?.route||(isPlan?'tasks':'trace');
 const allowed=['q','state','specification_id','device_id','process_id','from','to','page','limit',...(isPlan?['has_errors']:['metric_code','line_id','work_order_id'])];
 const query=new URLSearchParams();for(const name of allowed)if(params.get(name))query.set(name,params.get(name)!);
 if(!query.has('limit'))query.set('limit','20');
 const {value,error}=useRead<ListResult>(api,`/production/${kind}?${query}`,revision+':'+tick);
 function go(q:URLSearchParams){if(context)for(const [k,v] of Object.entries(context.params))q.set(k,v);if(isPlan)q.set('view','plans');navigate(route+'?'+q);}
 const back=route+'?'+params.toString();
 const deviceOptions=data.catalog.device.filter(d=>isDeviceMetricEnabled(d.metric_code)&&(!scopeSpec||data.catalog.specification_applicability.some(a=>a.specification_id===scopeSpec&&a.process_id===d.process_id&&a.metric_code===d.metric_code))).map(d=>({id:d.id,label:deviceDisplayLabel(data,d.id)}));
 const processOptions=data.catalog.inspection_process.filter(p=>(isAllMetricsEnabled()||p.id===params.get("process_id")||data.catalog.device.some(d=>d.process_id===p.id&&isDeviceMetricEnabled(d.metric_code)))&&(!scopeSpec||p.id===params.get("process_id")||data.catalog.specification_applicability.some(a=>a.specification_id===scopeSpec&&a.process_id===p.id&&isMetricEnabled(a.metric_code))));
 const metricOptions=Object.entries(enabledMetricNames()).filter(([k])=>!scopeSpec||k===params.get("metric_code")||data.catalog.specification_applicability.some(a=>a.specification_id===scopeSpec&&a.metric_code===k));
 const lineOptions=data.catalog.production_line.filter(l=>(isAllMetricsEnabled()||l.id===params.get("line_id")||data.catalog.device.some(d=>d.line_id===l.id&&isDeviceMetricEnabled(d.metric_code)))&&(!scopeSpec||l.id===params.get("line_id")||data.catalog.device.some(d=>isDeviceMetricEnabled(d.metric_code)&&d.line_id===l.id&&data.catalog.specification_applicability.some(a=>a.specification_id===scopeSpec&&a.metric_code===d.metric_code&&a.process_id===d.process_id))));
 const showDeviceFilter=isAllMetricsEnabled()||deviceOptions.length>1||Boolean(params.get("device_id"));
 const showProcessFilter=isAllMetricsEnabled()||processOptions.length>1||Boolean(params.get("process_id"));
 const showMetricFilter=isAllMetricsEnabled()||metricOptions.length>1||Boolean(params.get("metric_code"));
 const showLineFilter=isAllMetricsEnabled()||lineOptions.length>1||Boolean(params.get("line_id"));
 return <>
  <form key={params.toString()} className="filters" onSubmit={e=>{e.preventDefault();const q=new URLSearchParams();if(params.get('work_order_id'))q.set('work_order_id',params.get('work_order_id')!);new FormData(e.currentTarget).forEach((v,k)=>{if(String(v))q.set(k,String(v));});go(q);}}>
   <Field label={isPlan?'计划 / 任务 / 盘号 / 工单':'任务单号 / 任务 / 盘号 / 工单'}><input name="q" defaultValue={params.get('q')||''} maxLength={128}/></Field>
   <Field label="执行状态"><select name="state" defaultValue={params.get('state')||''}><option value="">全部</option>{Object.entries(isPlan?planStates:cableStates).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></Field>
   <AdvancedFilters params={params} keys={["specification_id","device_id","process_id","from","to","metric_code","line_id","has_errors"]}><Field label="规格"><select name="specification_id" defaultValue={params.get('specification_id')||''}><option value="">全部规格</option>{data.catalog.product_specification.filter(s=>!scopeSpec||s.id===scopeSpec||s.id===params.get("specification_id")).map(s=><option key={s.id} value={s.id}>{specificationLabel(s)}</option>)}</select></Field>
   {showDeviceFilter&&<Field label="设备"><select name="device_id" defaultValue={params.get('device_id')||''}><option value="">全部设备</option><ScopedOptions selected={params.get("device_id")} options={deviceOptions}/></select></Field>}
   {showProcessFilter&&<Field label="工序"><select name="process_id" defaultValue={params.get('process_id')||''}><option value="">全部工序</option>{processOptions.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>}
   {!isPlan&&<>{showMetricFilter&&<Field label="检测项"><select name="metric_code" defaultValue={params.get('metric_code')||''}><option value="">全部检测项</option>{metricOptions.map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field>}{showLineFilter&&<Field label="产线"><select name="line_id" defaultValue={params.get('line_id')||''}><option value="">全部产线</option>{lineOptions.map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>}</>}
   {isPlan&&<Field label="失败项"><select name="has_errors" defaultValue={params.get('has_errors')||''}><option value="">全部</option><option value="true">有失败项</option><option value="false">无失败项</option></select></Field>}
   <DateTimeField name="from" label="创建起点（含）" value={params.get("from")}/><DateTimeField name="to" label="创建终点（不含）" value={params.get("to")}/>
   <Field label="每页条数"><select name="limit" defaultValue={params.get('limit')||'20'}>{['20','50','100'].map(v=><option key={v}>{v}</option>)}</select></Field>
   </AdvancedFilters><Button primary type="submit">查询</Button><HashLink route={context?context.route+'?'+new URLSearchParams(context.params):base}>重置</HashLink>
  </form>
  {error&&<Note><span role="alert">查询失败：{error}</span></Note>}
  <Panel core table title={isPlan?'批量计划列表':'线缆清单'} tools={!context?<Button onClick={()=>setTick(v=>v+1)}>{isPlan?"刷新计划列表":"刷新线缆列表"}</Button>:undefined}>
   {!value&&!error&&<Note>正在读取列表…</Note>}
   {value&&<><p>筛选内 {value.total} {isPlan?'个计划':'盘线缆'} · {isPlan?`有效执行项 ${value.active_items||0} · 失败项 ${value.failed_items||0}`:`关联任务 ${value.tasks||0} · 运行任务 ${value.running_tasks||0}`}</p>
    {value.items.length>0?<DataTable headers={isPlan?['计划','执行状态','申请盘 / 当前盘','有效项 / 移除','执行进度','失败项','创建时间','操作']:['线缆盘号','工单 / 规格','执行状态','任务进度','已分配检测项','创建时间','操作']} rows={value.items.map(r=>isPlan?
     (()=>{const pct=r.active_count?Math.min(100,Math.round(((r.ended_count||0)/r.active_count)*100)):0;return [<strong title={r.id}>{r.name}</strong>,<Badge tone={r.state==='COMPLETED'?'green':r.state==='FAILED'?'red':r.state==='RUNNING'?'blue':r.state==='EMPTY'?'gray':'amber'}>{planStates[r.state]||r.state}</Badge>,`${r.spool_count} / ${r.current_spool_count}`,`${r.active_count} / ${r.removed_count}`,r.active_count?<><div>结束 {r.ended_count||0} / {r.active_count}（{pct}%）</div><div className={`ux-micro-progress${pct===100?' is-done':''}`} aria-hidden="true"><span style={{width:`${pct}%`}}/></div><div className="small muted">待生成 {r.ungenerated_count||0} · 待开始 {r.waiting_count||0} · 运行 {r.running_count||0}</div></>:'无有效项',r.failed_count?<strong className="text-red">{r.failed_count}</strong>:'0',<span style={{whiteSpace:'nowrap'}} title={labelTime(r.created_at)}>{labelSecond(r.created_at)}</span>,<HashLink route={`tasks?view=plans&plan=${r.id}&back=${encodeURIComponent(back)}`}>计划详情</HashLink>];})():
     (()=>{const denom=Math.max(0,(r.task_count||0)-(r.cancelled_count||0)),pct=denom?Math.min(100,Math.round(((r.ended_count||0)/denom)*100)):0,assignedMetrics=r.metrics.filter((m:string)=>isMetricEnabled(m)).map((m:string)=>names[m]).join('、');return [<strong style={{whiteSpace:'nowrap'}} title={r.id}>{r.spool_code}</strong>,<>{r.external_code}<div className="small muted"><OrderSpecs ids={[r.specification_id]} hidden={r.spec_pending_count>0&&r.spec_pending_count===r.task_count?[r.specification_id]:null} pending={r.spec_pending_count} label={sid=>specificationLabel(data.catalog.product_specification.find(s=>s.id===sid))}/></div></>,<Badge tone={r.state==='COMPLETED'?'green':r.state==='RUNNING'?'blue':r.state==='WAITING'||r.state==='PARTIAL'?'amber':'gray'}>{cableStates[r.state]||r.state}</Badge>,r.task_count?<><div>共 {r.task_count} 项 · 结束 {r.ended_count||0}</div><div className={`ux-micro-progress${pct===100?' is-done':''}`} aria-hidden="true"><span style={{width:`${pct}%`}}/></div><div className="small muted">待开始 {r.waiting_count||0} · 运行 {r.running_count||0}{r.cancelled_count?` · 取消 ${r.cancelled_count}`:''}</div></>:<span className="muted">—</span>,<>{r.task_count?(assignedMetrics||<span className="muted">—</span>):<span className="muted">—</span>}{r.identity_count>1&&<div className="small muted">含 {r.identity_count} 个归并盘号</div>}</>,<span style={{whiteSpace:'nowrap'}} title={labelTime(r.created_at)}>{labelSecond(r.created_at)}</span>,<div className="ux-actions"><HashLink route={`trace?spool=${r.id}&back=${encodeURIComponent(back)}`}>查看线缆</HashLink>{onAssign&&<Button onClick={()=>onAssign(r)}>分配任务</Button>}</div>];})())}/>:<Note>{value.total?'本页无数据，请回到第一页。':'没有符合条件的记录。'}</Note>}
    <div className="row"><Button disabled={value.page<=1} onClick={()=>{query.set('page',String(value.page-1));go(query);}}>上一页</Button><span>第 {value.page} 页 / {Math.max(1,Math.ceil(value.total/value.limit))} 页</span><Button disabled={value.page*value.limit>=value.total} onClick={()=>{query.set('page',String(value.page+1));go(query);}}>下一页</Button>{value.page>1&&<Button onClick={()=>{query.delete('page');go(query);}}>第一页</Button>}<span className="muted small">查询时间：{labelSecond(value.as_of)}</span></div>
   </>}
  </Panel>
  <Note>{isPlan?'对象条件须在同一个有效执行项匹配。':'主盘与成员计为一盘。'}执行结束不代表质量合格。列表为实时分页，数据变更后请刷新。</Note>
 </>;
}
export function CableList(props:ProductionProps){
 const [modal,setModal]=useState(''),[selected,setSelected]=useState<{id:string;work_order_id:string}|null>(null),[revision,setRevision]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function open(kind:string,row?:any){setBusy(true);setError('');try{await (props.prepareForms||props.refresh)();setSelected(row||null);setModal(kind);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 async function reload(){await props.refresh();setRevision(v=>v+1);}
 const write=props.user.permissions.includes('task:write');
 return <><PageTitle title="线缆档案与追溯" subtitle="设备上报任务单号后自动登记；手工补录仅用于补漏或更正" actions={write&&<Button disabled={busy} onClick={()=>void open('spool')} title="正常自动登记；客户系统未下发时补录">手工补录线缆</Button>}/>{busy&&<Note>正在加载登记与任务表单…</Note>}{error&&<Note><span role="alert">{error}</span></Note>}<ServerList {...props} revision={revision} kind="spools" onAssign={write?r=>void open('task',r):undefined}/>
 {modal==='spool'&&<SpoolForm title="手工补录线缆" {...props} refresh={reload} close={()=>setModal('')}/>}{modal==='task'&&<TaskForm title="分配检测任务" {...props} initialOrder={selected?.work_order_id} initialSpool={selected?.id} refresh={reload} close={()=>setModal('')}/>}
 </>;
}
