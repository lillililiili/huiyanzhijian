import {useRead} from './ServerLists';
import {Panel} from '../ui/Panel';
import {Note} from '../ui/Note';
import {ShortIdCopy} from './ShortIdCopy';
import {type ApiClient,type Task,labelTime,labelSecond} from './api';

export function OdmSource({api,task,inline=false,asMetaItem=false}:{api:ApiClient;task:Task;inline?:boolean;asMetaItem?:boolean}){
 const {value,error}=useRead<{line_id:string;device_id:string;created_at:string}|null>(api,'/tasks/'+task.id+'/odm-source',String(task.version));
 if(asMetaItem){
  return <div className="meta-item"><span className="muted small">任务单号</span><div>{error?<span className="muted">{error}</span>:value?<><ShortIdCopy value={value.line_id} prefix="" kind="任务单号"/><span className="muted small" title={labelTime(value.created_at)}> · {labelSecond(value.created_at)}</span></>:'设备还没上报'}</div></div>;
 }
 if(inline){
  return <div><dt>任务单号</dt><dd>{error?<span className="muted">{error}</span>:value?<><ShortIdCopy value={value.line_id} prefix="" kind="任务单号"/><span className="muted small" title={labelTime(value.created_at)}> · {labelSecond(value.created_at)}</span></>:'设备还没上报'}</dd></div>;
 }
 const deviceText=value?(task.context_snapshot?.device?.id===value.device_id&&task.context_snapshot?.device?.name?`${task.context_snapshot.device.name}（${value.device_id}）`:value.device_id):'—';
 return <Panel core title="整机订单与采集来源">{error?<Note>{error}</Note>:value?<div className="detail-grid"><div className="meta-item"><span className="muted small">设备订单号</span><div><ShortIdCopy value={value.line_id} prefix=""/></div></div><div className="meta-item"><span className="muted small">检测设备</span><span>{deviceText}</span></div><div className="meta-item"><span className="muted small">扫码绑定时间</span><span title={labelTime(value.created_at)}>{labelSecond(value.created_at)}</span></div></div>:<p className="muted">绑定后显示任务单号。</p>}<Note>设备经厂家接口接入；每次检测一个任务单号。</Note></Panel>;
}
