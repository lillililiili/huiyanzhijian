import {useEffect,useState} from 'react';
import {Badge} from '../ui/Badge';
import {Button} from '../ui/Button';
import {Modal} from '../ui/Modal';
import {Field,TextInput} from '../ui/Field';
import {Note} from '../ui/Note';
import {useRead} from '../shared/useRead';
import {names,ruleText,specificationLabel,trimNumber,type ApiClient,type Commands,type Task,type Workspace} from './api';

/** TASKNO02：任务单号没有对上规格的原因，用办公室同事看得懂的话说。 */
export function specPendingReason(task:Pick<Task,'context_snapshot'|'metric_code'>):string{
 const p=task.context_snapshot?.specification_pending;
 if(!p)return '';
 const size=p.voltage_kv&&p.conductor_area_mm2?`${trimNumber(p.voltage_kv)}kV ${p.core_count||1}×${trimNumber(p.conductor_area_mm2)}`:'这个型号';
 switch(p.detail_code){
  case 'TASK_ORDER_NOT_FOUND':return '客户系统里没有这个任务单号。';
  case 'SPEC_CODE_UNKNOWN':return `客户下发的规格“${p.specification_code}”，平台里没有。`;
  case 'SPEC_DISABLED':return `客户下发的规格 ${p.specification_code} 已停用。`;
  case 'SPEC_NOT_APPLICABLE':return `客户下发的规格 ${p.specification_code} 不能用于${names[task.metric_code]||'这项'}检测。`;
  case 'MODEL_NO_MATCH':return `按 ${size} 没找到已启用的规格。`;
  case 'MODEL_AMBIGUOUS':{const list=p.candidates||[];return `按 ${size} 找到${list.length>5?'多':` ${list.length} `}个规格（${list.slice(0,5).join('、')}${list.length>5?' 等':''}），要人来选。`;}
  case 'SPEC_INFO_MISSING':return '客户下发的任务单里没写规格。';
 }
 return p.reason_code==='DISPATCH_NOT_FOUND'?'客户系统里没有这个任务单号。':'客户下发的任务单没有对上可用的规格。';
}
export const isSpecPending=(task:Pick<Task,'specification_pending'>)=>task.specification_pending===true;
export function SpecPendingBadge(){return <Badge tone="warn">规格待确认</Badge>;}
/**
 * 工单 / 线缆上的规格。系统给待确认任务临时挂的规格（hidden）没人选过，不显示；
 * 还有任务待确认时用标记说明，避免各页面说法不一样。
 */
export function OrderSpecs({ids,hidden,pending,label}:{ids:string[];hidden?:string[]|null;pending?:number|null;label:(id:string)=>string}){
 const shown=ids.filter(id=>!(hidden||[]).includes(id));
 if(!pending)return <>{shown.map(label).join('；')||'—'}</>;
 return <>{shown.length>0&&<div>{shown.map(label).join('；')}</div>}<div><SpecPendingBadge/> <span className="muted small">{pending} 个任务</span></div></>;
}

type Reevaluated={reevaluated:number;passed:number;failed:number;unchanged:number;alarm_pending?:boolean};
/**
 * 规格确认前收到的数据没有算过是否超限。这里告诉用户还有几条，并让他确认后重算。
 * prompt 变化时（刚保存完规格）直接弹出确认框，省得再找按钮。
 */
export function SpecReevaluation({api,commands,task,data,write,refresh,prompt,onDone}:{api:ApiClient;commands:Commands;task:Task;data:Workspace;write:boolean;refresh:()=>Promise<void>;prompt:number;onDone?:()=>void}){
 const [tick,setTick]=useState(0),[open,setOpen]=useState(false),[done,setDone]=useState<Reevaluated|null>(null);
 const confirmed=task.specification_confirmation;
 const {value}=useRead<{reevaluable_count:number}>(api,confirmed?`/tasks/${task.id}/reevaluation`:null,`${task.version}:${tick}:${prompt}`);
 useEffect(()=>{setDone(null);setOpen(false);},[task.id]);
 useEffect(()=>{if(prompt>0)setOpen(true);},[prompt]);
 // 没有可重算的数据时不留着“待弹出”的状态。
 useEffect(()=>{if(value&&!value.reevaluable_count)setOpen(false);},[value]);
 if(!confirmed)return null;
 const n=value?.reevaluable_count||0,spec=data.catalog.product_specification.find(s=>s.id===task.specification_id);
 const unit=["WIRE_GAP","SHEATH_THICKNESS"].includes(task.metric_code)?'mm':'%';
 return <>
  {!confirmed.rule_available&&<Note tone="amber">规格 {spec?.code||task.specification_id} 还没有可用的检测标准，数据暂不算超限。先在“配方与判定规则”里启用，再回这里点“完善生产信息”保存一次。</Note>}
  {done&&<Note tone={done.failed?'amber':'green'}><span role="status">已重算 {done.reevaluated} 条：符合 {done.passed} 条，超限 {done.failed} 条。{done.failed?(done.alarm_pending?'报警没生成出来，请到“报警事件”页点“重新合并报警”。':'超限的已报警。'):''}</span></Note>}
  {confirmed.rule_available&&n>0&&<Note tone="amber">有 {n} 条数据是规格确认前收到的，还没算是否超限。{write&&<> <Button onClick={()=>setOpen(true)}>按现在的规格重算</Button></>}</Note>}
  {open&&confirmed.rule_available&&n>0&&<Modal title="重算规格确认前的数据" open onClose={()=>setOpen(false)} submitLabel="确认重算" onSubmit={async v=>{
   const result=await commands.run<Reevaluated>(`/tasks/${task.id}:reevaluate`,{reason:String(v.get('reason')||'').trim()});
   setDone(result);setTick(t=>t+1);onDone?.();
   try{await refresh();}catch{/* 结果已保存；列表稍后自动刷新 */}
  }}>
   <p>按规格 {specificationLabel(spec)}（{ruleText(task.rule_snapshot,unit)}）重算 {n} 条数据。超限的会报警。</p>
   <Field label="重算说明"><TextInput name="reason" value="规格确认后重算" required maxLength={1000}/></Field>
   <Note>只重算还没算过的数据，已有结果的不变。</Note>
  </Modal>}
 </>;
}
