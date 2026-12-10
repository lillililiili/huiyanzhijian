import {useRunningActivities} from './useActivityRead';
import {TaskExecutionStatus} from './ActivityStatus';
import {useEffect,useState} from 'react';
import {PageTitle} from '../ui/PageTitle';
import {Panel} from '../ui/Panel';
import {DataTable} from '../ui/DataTable';
import {Button} from '../ui/Button';
import {Field} from '../ui/Field';
import {Note} from '../ui/Note';
import {HashLink} from '../ui/HashLink';
import {SpoolEditor,type ProductionProps} from './ProductionPages';
import {names,taskState,labelTime,labelSecond,shieldStructureLabel,specificationLabel,deviceDisplayLabel,ruleText,type Spool,type Task} from './api';
import {formatMeasuredValue} from './detectionDisplay';
import {formatDisplayUnit,formatMeter,formatStatMean,minDecimalsForUnit} from '../shared/numericFormat';
import {enabledMetricNames,isMetricEnabled} from '../shared/metricScope';
import {OrderSpecs,SpecPendingBadge,isSpecPending} from './SpecPending';

export type SampleSummary={task_id:string;total:number;valid:number;invalid:number;passed:number;failed:number;unevaluated:number;quarantined:number;first_sample_at:string|null;latest_sample_at:string|null;minimum:string|null;maximum:string|null;mean:string|null;unit:string|null};
export type SpoolSummary={root_id:string;requested_id:string;members:(Spool&{external_code:string;specification_id:string})[];tasks:Task[];measurements:SampleSummary[];as_of:string;scope_hash:string};
const counts=(rows:SampleSummary[],key:'total'|'valid'|'invalid'|'passed'|'failed'|'unevaluated'|'quarantined')=>rows.reduce((sum,r)=>sum+r[key],0);

export function CableTrace({api,data,commands,refresh,user,id,listBack}:Pick<ProductionProps,'api'|'data'|'commands'|'refresh'|'user'>&{id:string;listBack?:string}){
 const [result,setResult]=useState<SpoolSummary|null>(null),[error,setError]=useState(''),[revision,setRevision]=useState(0);
 const [metric,setMetric]=useState(''),[state,setState]=useState(''),[page,setPage]=useState(0);
 useEffect(()=>{let active=true;const controller=new AbortController();setResult(null);setError('');
  api.request<SpoolSummary>('/spool-summaries/'+encodeURIComponent(id),undefined,{},controller.signal).then(r=>{if(active)setResult(r);}).catch(e=>{if(active)setError(e.message);});
  return()=>{active=false;controller.abort();};
 },[api,id,revision]);
 async function reload(){await refresh();setRevision(x=>x+1);}
 const activityFor=useRunningActivities(api,(result?.tasks||[]).filter(t=>isMetricEnabled(t.metric_code)));
 if(error)return <><PageTitle title="线缆档案与追溯"/><Note><span role="alert">{error}</span></Note><Button onClick={()=>setRevision(x=>x+1)}>重新查询</Button><HashLink route={listBack||"trace"}>{listBack?.startsWith("workorders?")?"返回工单详情":"返回线缆列表"}</HashLink></>;
 if(!result)return <Note>加载中…</Note>;
 const visibleTasks=result.tasks.filter(t=>isMetricEnabled(t.metric_code)),visibleTaskIds=new Set(visibleTasks.map(t=>t.id)),visibleMeasurements=result.measurements.filter(m=>visibleTaskIds.has(m.task_id));
 const activeNames=enabledMetricNames();
 const root=result.members.find(s=>s.id===result.root_id)!,spec=data.catalog.product_specification.find(s=>s.id===root.specification_id);
 // 这盘线上的任务全都还在等人确认规格时，线缆上挂的规格是系统临时放的，不当成真规格显示。
 const pendingTasks=result.tasks.filter(isSpecPending).length,specStandIn=pendingTasks>0&&pendingTasks===result.tasks.length;
 const byTask=new Map(visibleMeasurements.map(m=>[m.task_id,m])),back=`trace?spool=${id}${listBack?"&back="+encodeURIComponent(listBack):""}`;
 const history=(extra='')=>`history?spool=${id}${extra}`;
 const groups=new Map<string,{metric:string;process:string;tasks:Task[]}>();
 for(const t of visibleTasks){const key=[t.process_id,t.metric_code].join('|');if(!groups.has(key))groups.set(key,{metric:t.metric_code,process:t.process_id,tasks:[]});groups.get(key)!.tasks.push(t);}
 const filtered=visibleTasks.filter(t=>(!metric||t.metric_code===metric)&&(!state||t.state===state));
 const current=Math.min(page,Math.max(0,Math.ceil(filtered.length/20)-1));
 return <><PageTitle title={`线缆详情 · ${root.spool_code}`} subtitle={`汇总截止 ${labelSecond(result.as_of)}`} actions={<><HashLink route={listBack||"trace"}>{listBack?.startsWith("workorders?")?"返回工单详情":"返回线缆列表"}</HashLink><Button onClick={()=>void reload()}>刷新汇总</Button><SpoolEditor {...{data,commands,user}} refresh={reload} id={id}/></>}/>
  {id!==root.id&&<Note>从成员盘进入，汇总含主盘及全部成员。</Note>}
  <Panel core title="线缆档案"><div className="detail-grid"><div className="meta-item"><span className="muted small">所属工单</span><div>{root.external_code}</div></div><div className="meta-item"><span className="muted small">线缆规格</span><div><OrderSpecs ids={[root.specification_id]} hidden={specStandIn?[root.specification_id]:null} pending={pendingTasks} label={()=>specificationLabel(spec)}/></div></div><div className="meta-item"><span className="muted small">屏蔽结构</span><div>{specStandIn?'—':shieldStructureLabel(spec?.shield_structure)}</div></div><div className="meta-item"><span className="muted small">关联盘号 / 物理汇总</span><div>身份数：{result.members.length} · 物理盘汇总：1盘</div></div><div className="meta-item"><span className="muted small">任务统计</span><div>任务：{visibleTasks.length} · 结束 {visibleTasks.filter(t=>t.state==='ENDED').length} · 取消 {visibleTasks.filter(t=>t.state==='CANCELLED').length}</div></div><div className="meta-item"><span className="muted small">样本统计</span><div>样本：{counts(visibleMeasurements,'total')} · 有效 {counts(visibleMeasurements,'valid')} · 无效/缺测 {counts(visibleMeasurements,'invalid')}</div></div><div className="meta-item"><span className="muted small">符合规则样本</span><div>符合：{counts(visibleMeasurements,'passed')}{counts(visibleMeasurements,'unevaluated')?` · 待核查 ${counts(visibleMeasurements,'unevaluated')}`:''}</div></div><div className="meta-item"><span className="muted small">超限与隔离</span><div>超限：<strong className={counts(visibleMeasurements,'failed')?'text-red':''}>{counts(visibleMeasurements,'failed')}</strong> · 隔离 {counts(visibleMeasurements,'quarantined')}</div></div></div></Panel>
  <Panel core table title="分工序检测全景" tools={<HashLink route={history()}>查询本盘全部历史</HashLink>}>{groups.size>0?<DataTable headers={['工序 / 指标','任务执行','样本 / 有效 / 无效','超限','最近采样','追溯']} rows={[...groups.values()].map(g=>{const rows=g.tasks.flatMap(t=>byTask.has(t.id)?[byTask.get(t.id)!]:[]),last=rows.map(s=>s.latest_sample_at).filter(Boolean).sort().at(-1);return [<>{data.catalog.inspection_process.find(p=>p.id===g.process)?.name||g.process}<div>{names[g.metric]}</div></>,`${g.tasks.length}次 · 待开始 ${g.tasks.filter(t=>t.state==='CREATED').length} / 运行 ${g.tasks.filter(t=>t.state==='RUNNING').length} / 结束 ${g.tasks.filter(t=>t.state==='ENDED').length} / 取消 ${g.tasks.filter(t=>t.state==='CANCELLED').length}`,`${counts(rows,'total')} / ${counts(rows,'valid')} / ${counts(rows,'invalid')}`,`${counts(rows,'failed')}`,<span title={labelTime(last)}>{labelSecond(last)}</span>,<HashLink route={history('&metric_code='+g.metric+'&process_id='+encodeURIComponent(g.process))}>本项历史</HashLink>];})}/>:Object.keys(activeNames).length<=1?<p className="muted">本盘尚未分配{Object.values(activeNames)[0]||''}检测任务。</p>:<p className="muted">本盘尚未分配检测任务。</p>}
   {(groups.size>0||Object.keys(activeNames).length>1)&&<div className="row">{Object.entries(activeNames).filter(([code])=>!visibleTasks.some(t=>t.metric_code===code)).map(([code,name])=><span key={code}>{name}：{data.catalog.specification_applicability.some(a=>a.specification_id===spec?.id&&a.metric_code===code)?'未分配任务':'不适用'}</span>)}</div>}
   <p className="muted small" style={{margin:'8px 0 0'}}>同项多次检测均保留；不同任务长度不相加。</p>
  </Panel>
  <Panel core table title="逐任务检测与采样"><div className="filters">{(Object.keys(activeNames).length>1||Boolean(metric))&&<Field label="检测项"><select value={metric} onChange={e=>{setMetric(e.target.value);setPage(0);}}><option value="">全部项目</option>{Object.entries(activeNames).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field>}<Field label="执行状态"><select value={state} onChange={e=>{setState(e.target.value);setPage(0);}}><option value="">全部状态</option>{Object.entries(taskState).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field></div>
   <DataTable className="b3r1-task-table" headers={['任务 / 来源盘','检测项 / 设备 / 规则','状态','计划 / 上报长度','样本 / 有效 / 无效','超限','有效值 最小 / 最大 / 均值','首末采样','操作']} rows={filtered.slice(current*20,current*20+20).map(t=>{const m=byTask.get(t.id),spool=result.members.find(s=>s.id===t.spool_id);const metricUnit=m?.unit||(['WIRE_GAP','SHEATH_THICKNESS'].includes(t.metric_code)?'mm':'%'),minDec=minDecimalsForUnit(metricUnit),u=formatDisplayUnit(metricUnit);const planLen=t.planned_length_m!=null?`${formatMeter(t.planned_length_m)} m`:'未设';const repLen=t.reported_length_m!=null?`${formatMeter(t.reported_length_m)} m（未校准）`:'未上报';const origDiff=Boolean(t.context_snapshot?.spool_code&&t.context_snapshot.spool_code!==spool?.spool_code);const memberDiff=t.spool_id!==root.id||origDiff;return [<><HashLink route={`task?id=${t.id}&back=${encodeURIComponent(back)}`}>{t.task_code}</HashLink>{memberDiff&&spool?.spool_code&&<div>当前：{spool.spool_code}</div>}{origDiff&&<div className="muted small">创建时：{t.context_snapshot.spool_code}</div>}</>,<>{names[t.metric_code]} · {deviceDisplayLabel(data,t.device_id)}<div className="small muted">{isSpecPending(t)?<SpecPendingBadge/>:ruleText(t.rule_snapshot,metricUnit)}</div></>,<TaskExecutionStatus state={t.state} {...activityFor(t)}/>,`${planLen} / ${repLen}`,`${m?.total||0} / ${m?.valid||0} / ${m?.invalid||0}`,`${m?.failed||0}`,m&&m.valid>0?<span>{formatMeasuredValue(m.minimum,minDec)} / {formatMeasuredValue(m.maximum,minDec)} / {formatStatMean(m.mean,3,minDec)} {u}</span>:'无采样',<><span title={labelTime(m?.first_sample_at)}>{labelSecond(m?.first_sample_at)}</span><br/><span title={labelTime(m?.latest_sample_at)}>{labelSecond(m?.latest_sample_at)}</span></>,<HashLink route={history('&task_id='+t.id)}>测量历史</HashLink>];})}/>
   <div className="row"><Button disabled={!current} onClick={()=>setPage(current-1)}>上一页</Button><span>共 {filtered.length} 项 · 第 {current+1} 页</span><Button disabled={(current+1)*20>=filtered.length} onClick={()=>setPage(current+1)}>下一页</Button></div>
  </Panel>
  <Panel core table title="线缆盘号归并范围"><DataTable headers={['角色','当前盘号','所属工单','档案版本','操作']} rows={result.members.map(s=>[s.id===root.id?'主盘':'归并成员盘',<strong title={s.id}>{s.spool_code}</strong>,s.external_code,`v${s.version||'1'}`,s.id===id?<span className="muted">当前查看</span>:<HashLink route={`trace?spool=${s.id}${listBack?'&back='+encodeURIComponent(listBack):''}`}>查看此盘</HashLink>])}/><Note>归并可解除；单个任务可在任务详情更正。</Note></Panel>
 </>;
}
