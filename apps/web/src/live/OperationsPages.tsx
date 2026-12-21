import {runningTaskIdentity} from './ExecutionSummary';
import {useState} from 'react';
import {PageTitle} from '../ui/PageTitle';
import {Panel} from '../ui/Panel';
import {DataTable} from '../ui/DataTable';
import {HashLink} from '../ui/HashLink';
import {Note} from '../ui/Note';
import {Button} from '../ui/Button';
import {Field} from '../ui/Field';
import {Modal} from '../ui/Modal';
import {Badge} from '../ui/Badge';
import {Kpi} from '../ui/Kpi';
import {useActivityRead,type ActivityOverview} from './useActivityRead';
import {ActivityStatus,communicationNames,TaskExecutionStatus} from './ActivityStatus';
import {names,shortCode,labelSecond,type Workspace,type ApiClient,type Commands,type Person,type Specification} from './api';
import {trimNumber,deviceDisplayLabel} from '../shared/api';
import {formatMeasuredValue} from './detectionDisplay';
import {formatDisplayUnit,minDecimalsForUnit} from '../shared/numericFormat';
import {enabledMetricNames,isDeviceMetricEnabled,isMetricEnabled,isWireGapOnlyMode,metricsPageTitle} from '../shared/metricScope';
export function OperationsPage({api,data,refresh,workspaceStatus}:{api:ApiClient;data:Workspace;refresh?:()=>Promise<void>;workspaceStatus?:"loading"|"ready"|"failed"}){
 const [tick,setTick]=useState(0);
 const {value,error}=useActivityRead<ActivityOverview>(api,'/operations/overview',true,tick);
 const day=(v:string)=>new Date(v).toLocaleDateString("en-CA",{timeZone:"Asia/Shanghai"});
 const today=day(new Date().toISOString());
 const wireGapOnly=isWireGapOnlyMode();
 const scopedDevices=data.catalog.device.filter(d=>isDeviceMetricEnabled(d.metric_code));
 const scopedDeviceIds=new Set(scopedDevices.map(d=>d.id));
 const scopedTasks=(value?.tasks||[]).filter(t=>isMetricEnabled(t.metric_code));
 const scopedLines=scopedDevices.length?data.catalog.production_line.filter(line=>scopedDevices.some(d=>d.line_id===line.id)):data.catalog.production_line;

 const tasksLoading=workspaceStatus==="loading";
 const tasksFailed=workspaceStatus==="failed";
 const createdToday:number|string=tasksLoading?"…":tasksFailed?"—":data.tasks.filter(t=>day(t.created_at)===today).length;
 const endedToday:number|string=tasksLoading?"…":tasksFailed?"—":data.tasks.filter(t=>t.state==="ENDED"&&Boolean(t.ended_at)&&day(t.ended_at!)===today).length;
 const runningCount:number|string=value&&!error?scopedTasks.length:tasksLoading?"…":tasksFailed?"—":data.tasks.filter(t=>t.state==="RUNNING").length;
 const onlineDeviceIds=new Set<string>();
 for(const d of data.devices)if(d.online&&(!scopedDeviceIds.size||scopedDeviceIds.has(d.device_id)))onlineDeviceIds.add(d.device_id);
 if(value&&!error&&value.connections.length>0){
  onlineDeviceIds.clear();
  for(const c of value.connections)if(c.online&&(!scopedDeviceIds.size||scopedDeviceIds.has(c.device_id)))onlineDeviceIds.add(c.device_id);
 }
 const onlineCount:number|string=tasksLoading&&!value?"…":tasksFailed&&(!value||Boolean(error))?"—":onlineDeviceIds.size;
 const disabledScopedDevices=scopedDevices.filter(d=>d.enabled===false);

 return <><PageTitle title="综合监控" subtitle="今日任务概况、产线设备与实时采集状态" actions={<Button onClick={()=>{setTick(n=>n+1);if(refresh)void refresh();}}>刷新监控</Button>}/>
 {disabledScopedDevices.length>0&&<div className="shopfloor-alert-bar is-warn" role="status"><span>{disabledScopedDevices.map(d=>d.name?`${d.name}（${d.id}）`:d.id).join("、")} 当前已停用。请重新启用设备后核对待补传记录。</span><HashLink className="btn" route="devices">查看设备档案</HashLink></div>}
 <div className="grid cols-4"><Kpi label="今日创建任务" value={createdToday} note={wireGapOnly?undefined:"当日新建检测任务"} icon="clipboard"/><Kpi label="今日结束任务" value={endedToday} note={wireGapOnly?undefined:"当日已完成检测任务"} icon="task"/><Kpi label="运行任务" value={runningCount} note={wireGapOnly?undefined:"当前运行中的任务"} icon="activity"/><Kpi label="在线设备" value={onlineCount} note={wireGapOnly?undefined:"通信正常连接的设备"} icon="monitor"/></div>
 {tasksFailed&&<Note><span role="alert">今日任务概况读取失败，请点击“刷新监控”重试。</span></Note>}
 {error&&<Note><span role="alert">监控读取失败：{error}</span></Note>}
 {!value&&!error&&<Note>正在读取监控…</Note>}
 {value&&<><Note>更新于{labelSecond(value.as_of)} · 每5秒刷新；30秒观察窗不代表生产报警限值。通信在线不等于采样有效，运行任务不会因离线自动结束。</Note>
 {scopedLines.length?scopedLines.map(line=><Panel core table key={line.id} title={line.name}><DataTable className="b3r4-status-table" headers={[wireGapOnly?'设备':'设备 / 检测项','当前任务单','当前采集','通信与采样','末次接收的值 / 来源时间','操作']} rows={scopedDevices.filter(d=>d.line_id===line.id).map(d=>{const t=scopedTasks.find(t=>t.device_id===d.id&&t.metric_code===d.metric_code),c=value.connections.find(c=>c.device_id===d.id),last=t?.activity?.latest;
   const {primaryNo,secondary}=t?runningTaskIdentity(t,data):{primaryNo:'',secondary:''};
   const deviceTitle=d.name&&d.name!==d.id?`${d.name}（${d.id}）`:d.name||d.id;
   return [<>{deviceTitle}{!wireGapOnly&&<div className="muted small">{names[d.metric_code]}</div>}</>,t?<><HashLink route={'task?id='+t.id+'&back=monitor'}>{primaryNo}</HashLink>{secondary&&<div className="muted small">{secondary}</div>}</>:<span className="muted">空闲待命</span>,t?<TaskExecutionStatus state={t.state} activity={t.activity} error={error}/>:<span className="muted">{error?'状态待确认':c?.online?'待分配任务':'—'}</span>,t?<ActivityStatus activity={t.activity} error={error}/>:<><Badge tone={c?.online?'green':'gray'}>{communicationNames[c?c.online?'ONLINE':'OFFLINE':'UNKNOWN']}</Badge><div className="muted small">{c?.last_heartbeat_at?`心跳：${labelSecond(c.last_heartbeat_at)}`:'尚无心跳上报'}</div></>,last?<>{last.value!=null?`${formatMeasuredValue(last.value,minDecimalsForUnit(last.unit))} ${formatDisplayUnit(last.unit)}`:'无有效数值'}<div className="muted small">{labelSecond(last.sample_time)}</div></>:<span className="muted">—</span>,t?<div className="row" style={{gap:8,flexWrap:'nowrap',whiteSpace:'nowrap'}}><HashLink className="btn primary" route={`detection?metric=${shortCode(t.metric_code)}&task=${t.id}&back=monitor`}>查看检测</HashLink><HashLink route={'devices?id='+encodeURIComponent(d.id)+'&back=monitor'}>查看档案</HashLink></div>:<span style={{whiteSpace:'nowrap'}}><HashLink route={'devices?id='+encodeURIComponent(d.id)+'&back=monitor'}>查看档案</HashLink></span>];})}/></Panel>):<Panel core title="产线与设备状态"><Note>当前暂无已启用的检测设备。</Note></Panel>}
 </>}
 </>;
}
export function DeviceCatalog({data,id,back}:{data:Workspace;id?:string|null;back?:string|null}){
 const visibleDevices=data.catalog.device.filter(d=>isDeviceMetricEnabled(d.metric_code));
 const selected=id?visibleDevices.find(d=>d.id===id):undefined;
 const backMonitor=back==='monitor'||back==='dashboard';
 return <><PageTitle title={id?'设备档案详情':'设备档案'} subtitle="通信和采样状态见综合监控" actions={<>{id&&<HashLink route={backMonitor?'monitor':'devices'}>{backMonitor?'返回综合监控':'返回设备档案'}</HashLink>}{!isWireGapOnlyMode()&&<HashLink route="devices?view=auto">自动发现配置</HashLink>}</>}/>
 {id&&!selected?<Note>设备不存在或无权查看。</Note>:<Panel core table title="设备基础资料"><DataTable headers={['设备编号 / 名称','型号','检测项','产线 / 工序','启用状态',...(selected?[]:['操作'])]} rows={(selected?[selected]:visibleDevices).map(d=>{const lineName=data.catalog.production_line.find(l=>l.id===d.line_id)?.name||d.line_id,procName=data.catalog.inspection_process.find(p=>p.id===d.process_id)?.name||d.process_id;return [<>{d.id}<div>{d.name}</div></>,d.model,names[d.metric_code],<>{lineName}{procName&&procName!==lineName&&<div className="muted small">{procName}</div>}</>,<Badge tone={d.enabled?'ok':'neutral'}>{d.enabled?'启用':'停用'}</Badge>,...(selected?[]:[<HashLink route={'devices?id='+d.id}>设备详情</HashLink>])];})}/></Panel>}
 </>;
}
type MetricSpec=Specification&{version:string;cable_model?:string|null;customer_code?:string|null;product_type?:string|null;description?:string|null;applicability?:{process_id:string;metric_code:string}[]};
function MetricApplicabilityEditor({metric,name,data,api,commands,refresh,onClose}:{metric:string;name:string;data:Workspace;api:ApiClient;commands:Commands;refresh:()=>Promise<void>;onClose:()=>void}){
 const specs=data.catalog.product_specification;
 const processIds=[...new Set(data.catalog.device.filter(d=>d.metric_code===metric).map(d=>d.process_id))];
 const initiallySelected=new Set(data.catalog.specification_applicability.filter(a=>a.metric_code===metric).map(a=>a.specification_id));
 const [selected,setSelected]=useState(initiallySelected),[saving,setSaving]=useState(false);
 const selectAll=()=>setSelected(new Set(specs.map(s=>s.id)));
 const clear=()=>setSelected(new Set());
 return <Modal title={`${name} · 适用产品规格`} open onClose={onClose} onSubmit={async form=>{
  const changed=specs.filter(s=>selected.has(s.id)!==initiallySelected.has(s.id));
  if(!changed.length)return;
  if(selected.size&&!processIds.length)throw new Error(`没有${name}工序，请先在设备档案中配置。`);
  setSaving(true);
  const reason=String(form.get('reason')||'').trim();
  try{
   const details=await Promise.all(changed.map(s=>api.request<MetricSpec>(`/catalog/specifications/${encodeURIComponent(s.id)}`)));
   const plans=details.map(spec=>{
    const current=spec.applicability||[];
    const next=selected.has(spec.id)
     ? [...current,...processIds.filter(processId=>!current.some(a=>a.process_id===processId&&a.metric_code===metric)).map(process_id=>({process_id,metric_code:metric}))]
     : current.filter(a=>a.metric_code!==metric);
    const unique=[...new Map(next.map(a=>[`${a.process_id}|${a.metric_code}`,a])).values()];
    if(!unique.length)throw new Error(`${spec.code||spec.id}至少保留一个检测项。`);
    return {spec,applicability:unique};
   });
   let completed=0;
   try{
    for(const plan of plans){
     await commands.run(`/catalog/specifications/${encodeURIComponent(plan.spec.id)}`,{
      code:plan.spec.code||'',name:plan.spec.name,voltage_kv:plan.spec.voltage_kv,conductor_area_mm2:plan.spec.conductor_area_mm2,core_count:plan.spec.core_count,
      shield_structure:plan.spec.shield_structure,enabled:plan.spec.enabled,cable_model:plan.spec.cable_model||'',customer_code:plan.spec.customer_code||'',product_type:plan.spec.product_type||'',description:plan.spec.description||'',
      applicability:plan.applicability,reason
     },String(plan.spec.version));
     completed++;
    }
   }catch(error){
    await refresh();
    throw new Error(`${completed?`已保存 ${completed}/${plans.length} 项；`:'未保存任何项；'}请刷新后重试。${error instanceof Error?` ${error.message}`:''}`);
   }
   await refresh();
  }finally{setSaving(false);}
 }}>
  <Note>勾选即写入规格档案；每次修改生成规格新版本。</Note>
  <div className="row"><Button disabled={saving} onClick={selectAll}>全选规格</Button><Button disabled={saving} onClick={clear}>清空本项</Button><span>已选 {selected.size} / {specs.length}</span></div>
  {!specs.length?<Note>暂无规格。</Note>:<fieldset disabled={saving} className="metric-applicability-list"><legend>适用产品规格</legend>{specs.map(spec=><label key={spec.id} style={{display:'block',margin:'8px 0'}}><input type="checkbox" checked={selected.has(spec.id)} onChange={e=>setSelected(previous=>{const next=new Set(previous);if(e.target.checked)next.add(spec.id);else next.delete(spec.id);return next;})}/><strong>{spec.code||spec.id}</strong> · {spec.name} · {trimNumber(spec.voltage_kv)} kV · {trimNumber(spec.conductor_area_mm2)} mm² · {spec.core_count}芯{!spec.enabled?'（停用）':''}</label>)}</fieldset>}
  <Field label="修改原因"><input name="reason" required maxLength={500} placeholder={`例如：调整${name}的适用规格`}/></Field>
  <Note>每个规格至少保留一项。</Note>
 </Modal>;
}
export function MetricDefinitions({data,api,commands,user,refresh}:{data:Workspace;api?:ApiClient;commands?:Commands;user?:Person;refresh?:()=>Promise<void>}){
 const [editing,setEditing]=useState<{metric:string;name:string}|null>(null),write=Boolean(user?.permissions.includes('catalog:write')&&api&&commands&&refresh);
 const visibleMetrics=enabledMetricNames();
 return <><PageTitle title={metricsPageTitle()} subtitle="阈值在配方中设置"/>
 <Panel core table title="指标与适用关系"><DataTable headers={['检测项','当前接入单位','关联设备','适用规格','规则入口',...(write?['规格设置']:[])]} rows={Object.entries(visibleMetrics).map(([code,name])=>{
  const devices=data.catalog.device.filter(d=>d.metric_code===(code==='SHEATH_THICKNESS'?'OVALITY':code)).map(d=>deviceDisplayLabel(data,d.id));
  const specIds=[...new Set(data.catalog.specification_applicability.filter(a=>a.metric_code===(code==='SHEATH_THICKNESS'?'OVALITY':code)).map(a=>a.specification_id))];
  const specs=specIds.map(id=>data.catalog.product_specification.find(s=>s.id===id)?.code||id);
  return [name,['WIRE_GAP','SHEATH_THICKNESS'].includes(code)?'mm':'%' ,devices.join('、')||'未配置',specs.join('、')||'未配置',<HashLink route={`recipes?metric_code=${code}`}>配方与判定规则</HashLink>,...(write?[code==='SHEATH_THICKNESS'?'随双测径设备同时检测':<Button onClick={()=>setEditing({metric:code,name})}>选择产品规格</Button>]:[])];
 })}/></Panel>
 {isMetricEnabled('OVALITY')&&<Note>不圆度按百分比（%）计。</Note>}
 {write&&<Note>与规格档案同步；修改生成规格版本。</Note>}
 {editing&&api&&commands&&refresh&&<MetricApplicabilityEditor key={editing.metric} {...editing} data={data} api={api} commands={commands} refresh={refresh} onClose={()=>setEditing(null)}/>}
 </>;
}
