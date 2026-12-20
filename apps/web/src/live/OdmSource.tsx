import {useRead} from './ServerLists';
import {Panel} from '../ui/Panel';
import {Note} from '../ui/Note';
import {ShortIdCopy} from './ShortIdCopy';
import {type ApiClient,type Task,labelTime,labelSecond} from './api';

export function useTaskOrderSource(api:ApiClient,task?:Task){
 const needsSource=task&&['WIRE_GAP','SHIELD_OVERLAP_RATE'].includes(task.metric_code)&&!task.odm_line_id?.trim()&&!task.context_snapshot?.odm_line_id?.trim();
 const {value}=useRead<{line_id?:string}|null>(api,needsSource?'/tasks/'+task.id+'/odm-source':null,task?.version);
 return needsSource?value?.line_id?.trim()||undefined:undefined;
}

export function OdmSource({api,task,inline=false,asMetaItem=false}:{api:ApiClient;task:Task;inline?:boolean;asMetaItem?:boolean}){
 const {value,error}=useRead<{line_id:string;device_id:string;created_at:string}|null>(api,'/tasks/'+task.id+'/odm-source',String(task.version));
 if(asMetaItem){
  return <div className="meta-item"><span className="muted small">客户任务单号</span><div>{error?<span className="muted">{error}</span>:value?<><ShortIdCopy value={value.line_id} prefix=""/><span className="muted small" title={labelTime(value.created_at)}> · {labelSecond(value.created_at)}</span></>:'待上报任务单号'}</div></div>;
 }
 if(inline){
  return <div><dt>客户任务单号</dt><dd>{error?<span className="muted">{error}</span>:value?<><ShortIdCopy value={value.line_id} prefix=""/><span className="muted small" title={labelTime(value.created_at)}> · {labelSecond(value.created_at)}</span></>:'待上报任务单号'}</dd></div>;
 }
 const deviceText=value?(task.context_snapshot?.device?.id===value.device_id&&task.context_snapshot?.device?.name?`${task.context_snapshot.device.name}（${value.device_id}）`:value.device_id):'—';
 return <Panel core title="任务单与采集来源">{error?<Note>{error}</Note>:value?<div className="detail-grid"><div className="meta-item"><span className="muted small">客户任务单号</span><div><ShortIdCopy value={value.line_id} prefix=""/></div></div><div className="meta-item"><span className="muted small">检测设备</span><span>{deviceText}</span></div><div className="meta-item"><span className="muted small">扫码绑定时间</span><span title={labelTime(value.created_at)}>{labelSecond(value.created_at)}</span></div></div>:<p className="muted">待上报任务单号</p>}<Note>设备经厂家接口接入；每次检测一个任务单号。</Note></Panel>;
}
