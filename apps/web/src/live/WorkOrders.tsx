import {TaskLabels} from './TaskLabels';
import {useState} from 'react';
import {WorkOrderDelete} from './WorkOrderDelete';
import {PageTitle} from '../ui/PageTitle';
import {Panel} from '../ui/Panel';
import {DataTable} from '../ui/DataTable';
import {Field} from '../ui/Field';
import {Button} from '../ui/Button';
import {Note} from '../ui/Note';
import {HashLink} from '../ui/HashLink';
import {navigate} from '../app/hashRoute';
import {useRead,ServerList,cableStates} from './ServerLists';
import {ProductionTasks,type ProductionProps} from './ProductionPages';
import {WorkOrderForm,SpoolForm,TaskForm} from './TaskForms';
import {Badge} from '../ui/Badge';
import {OrderSpecs} from './SpecPending';
import {labelTime,labelSecond,specificationLabel} from './api';
const stateBadgeTone=(s:string)=>s==='COMPLETED'?'green':s==='RUNNING'?'blue':s==='WAITING'||s==='PARTIAL'?'amber':'gray';
// 来源只显示中文；认不出的来源不把英文代码露给用户。
export const sourceLabel=(s?:string)=>!s||s==='PLATFORM'?'平台录入':s==='DEVICE_DISCOVERY'?'设备自动建立':s==='AUTO'?'自动发现':s==='MES'?'MES同步':'其他来源';
export function WorkOrders(props:ProductionProps){
 const {api,data,params,commands,user,refresh}=props,id=params.get('id'),[tick,setTick]=useState(0),[modal,setModal]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const q=new URLSearchParams();for(const k of ['q','state','specification_id','from','to','page','limit'])if(params.get(k))q.set(k,params.get(k)!);
 const {value,error:readError}=useRead<any>(api,id?'/work-order-summaries/'+id:'/production/work-orders?'+q,tick);
 async function reload(){await refresh();setTick(n=>n+1);}
 async function open(name:string){setBusy(true);setError('');try{if(name!=='order')await (props.prepareForms||refresh)();setModal(name);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 const write=user.permissions.includes('task:write'),back='workorders?'+params,detailParams=new URLSearchParams(params);if(id)detailParams.set('work_order_id',id);
 const specName=(sid:string)=>specificationLabel(data.catalog.product_specification.find(s=>s.id===sid));
 function page(n:number){q.set('page',String(n));navigate('workorders?'+q);}
 async function deleted(){
  setNotice('工单已删除。');setError('');
  if(id)navigate(params.get('back')||'workorders');
  else if(value?.items.length===1&&value.page>1)page(value.page-1);
  setTick(n=>n+1);
  try{await refresh();}catch{setError('工单已删除，列表刷新失败，请刷新页面。');}
 }

 return <><PageTitle title={id?'工单详情':'工单管理'} subtitle={id?"一个订单一个工单，可含多种规格":"设备上报任务单号后自动建工单；手工补录仅用于补漏或更正"} actions={<><Button onClick={()=>setTick(n=>n+1)}>刷新工单</Button>{id?<HashLink route={params.get('back')||'workorders'}>返回工单列表</HashLink>:write&&<Button onClick={()=>void open('order')} title="正常自动建立；客户系统未下发时补录">手工补录工单</Button>}</>}/>
 {notice&&<Note><span role="status">{notice}</span></Note>}
 {busy&&<Note>正在加载表单资料…</Note>}{(error||readError)&&<Note><span role="alert">{error||readError}</span></Note>}
 {!id&&<form key={params.toString()} className="filters" onSubmit={e=>{e.preventDefault();const q=new URLSearchParams();new FormData(e.currentTarget).forEach((v,k)=>{if(String(v))q.set(k,String(v));});navigate('workorders?'+q);}}><Field label="工单编号 / 任务单号"><input name="q" defaultValue={params.get('q')||''} maxLength={128}/></Field><Field label="执行状态"><select name="state" defaultValue={params.get('state')||''}><option value="">全部</option>{Object.entries(cableStates).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field><Field label="规格"><select name="specification_id" defaultValue={params.get('specification_id')||''}><option value="">全部规格</option>{data.catalog.product_specification.map(s=><option key={s.id} value={s.id}>{specificationLabel(s)}</option>)}</select></Field><Field label="每页"><select name="limit" defaultValue={params.get('limit')||'20'}>{[20,50,100].map(n=><option key={n}>{n}</option>)}</select></Field><Button primary type="submit">查询</Button><HashLink route="workorders">重置</HashLink></form>}
 {!value&&!readError&&<Note>正在读取工单…</Note>}
 {value&&!id&&<Panel core table title={`工单列表 · 筛选内${value.total}单`}><DataTable headers={['工单 / 来源','规格','物理盘 / 登记盘','任务进度','执行状态','创建时间','操作']} rows={value.items.map((w:any)=>{const denom=Math.max(0,(w.task_count||0)-(w.cancelled_count||0)),pct=denom?Math.min(100,Math.round(((w.ended_count||0)/denom)*100)):0;return [<><strong>{w.external_code}</strong><div className="muted small">{sourceLabel(w.source_system)}</div></>,<OrderSpecs ids={w.specification_ids||[w.specification_id]} hidden={w.placeholder_specification_ids} pending={w.spec_pending_count} label={specName}/>,`${w.physical_spools ?? 0} 盘${w.registered_spools !== w.physical_spools ? `（含归并共 ${w.registered_spools}）` : ''}`,w.task_count?<><div>共 {w.task_count} 项 · 结束 {w.ended_count||0}</div><div className={`ux-micro-progress${pct===100?' is-done':''}`} aria-hidden="true"><span style={{width:`${pct}%`}}/></div><div className="small muted">待开始 {w.waiting_count||0} · 运行 {w.running_count||0}{w.cancelled_count?` · 取消 ${w.cancelled_count}`:''}</div></>:'暂无任务',<Badge tone={stateBadgeTone(w.state)}>{cableStates[w.state]||w.state}</Badge>,<span style={{whiteSpace:'nowrap'}} title={labelTime(w.created_at)}>{labelSecond(w.created_at)}</span>,<div className="work-order-actions"><HashLink route={`workorders?id=${w.id}&back=${encodeURIComponent(back)}`}>工单详情</HashLink>{write&&<WorkOrderDelete order={w} commands={commands} disabled={Boolean(readError)} onDeleted={deleted}/>}</div>];})}/><div className="row"><Button disabled={value.page<=1} onClick={()=>page(value.page-1)}>上一页</Button><span>第{value.page}页 / {Math.max(1,Math.ceil(value.total/value.limit))}页</span><Button disabled={value.page*value.limit>=value.total} onClick={()=>page(value.page+1)}>下一页</Button></div></Panel>}
 {value&&id&&<><Panel core title={value.external_code} tools={<Badge tone={stateBadgeTone(value.state)}>{cableStates[value.state]||value.state}</Badge>}><div className="detail-grid"><div className="meta-item"><span className="muted small">适用规格</span><div><OrderSpecs ids={value.specification_ids||[value.specification_id]} hidden={value.placeholder_specification_ids} pending={value.spec_pending_count} label={specName}/></div></div><div className="meta-item"><span className="muted small">订单来源</span><div>{sourceLabel(value.source_system)}</div></div><div className="meta-item"><span className="muted small">创建时间</span><div title={labelTime(value.created_at)}>{labelSecond(value.created_at)}</div></div><div className="meta-item"><span className="muted small">线缆盘数</span><div>物理盘 {value.physical_spools ?? 0} 盘 · 登记记录 {value.registered_spools ?? 0}</div></div><div className="meta-item"><span className="muted small">任务执行概况</span><div>共 {value.task_count ?? 0} 项（待开始 {value.waiting_count ?? 0} · 运行 {value.running_count ?? 0} · 结束 {value.ended_count ?? 0}{value.cancelled_count ? ` · 取消 ${value.cancelled_count}` : ''}）</div></div><div className="meta-item"><span className="muted small">完成进度</span><div>{value.task_count ? (()=>{const denom=Math.max(1,(value.task_count||0)-(value.cancelled_count||0)),pct=Math.min(100,Math.round(((value.ended_count||0)/denom)*100));return <>{pct}%（{value.ended_count||0}/{Math.max(0,(value.task_count||0)-(value.cancelled_count||0))}）<div className={`ux-micro-progress${pct===100?' is-done':''}`} aria-hidden="true"><span style={{width:`${pct}%`}}/></div></>;})() : '尚未分配任务'}</div></div></div><div className="work-order-toolbar" role="group" aria-label="工单操作"><div className="work-order-toolbar-main">{write&&<><Button primary disabled={busy} onClick={()=>void open('task')}>分配检测任务</Button><Button disabled={busy} onClick={()=>void open('spool')}>登记线缆</Button>{value.source_system==='PLATFORM'&&<Button disabled={busy} onClick={()=>void open('specs')}>修改订单规格</Button>}</>}<Button icon="download" disabled={Boolean(readError)} onClick={()=>setModal('labels')}>下载任务条码</Button></div>{write&&<div className="work-order-toolbar-danger"><WorkOrderDelete order={value} commands={commands} disabled={Boolean(readError)} onDeleted={deleted}/></div>}</div><Note>执行结束不等于质量合格。</Note></Panel><div className="row b3-tabs"><HashLink aria-current={params.get("tab")!=="tasks"?"page":undefined} route={`workorders?id=${id}&tab=spools&back=${encodeURIComponent(params.get('back')||'workorders')}`}>关联线缆</HashLink><HashLink aria-current={params.get("tab")==="tasks"?"page":undefined} route={`workorders?id=${id}&tab=tasks&back=${encodeURIComponent(params.get('back')||'workorders')}`}>检测任务</HashLink></div>
 {params.get('tab')==='tasks'?<ProductionTasks {...props} externalRevision={tick} scopeSpec={value.specification_ids?.length>1?undefined:value.specification_id} params={detailParams} embedded context={{route:'workorders',params:{id,tab:'tasks',work_order_id:id,back:params.get('back')||'workorders'}}}/>:<ServerList scopeSpec={value.specification_ids?.length>1?undefined:value.specification_id} api={api} data={data} params={detailParams} kind="spools" revision={tick} context={{route:'workorders',params:{id,tab:'spools',work_order_id:id,back:params.get('back')||'workorders'}}}/>}</>}
 {modal==='labels'&&id&&<TaskLabels api={api} data={data} orderId={id} close={()=>setModal('')}/>}
 {modal==='order'&&<WorkOrderForm title="手工补录工单" {...{data,commands}} close={()=>setModal('')} refresh={reload} onCreated={w=>navigate('workorders?id='+w.id)}/>}
 {modal==='specs'&&<WorkOrderForm {...{data,commands}} initialOrder={id||undefined} close={()=>setModal('')} refresh={reload}/>}
 {modal==='spool'&&<SpoolForm title="登记线缆" {...{data,commands}} initialOrder={id||undefined} close={()=>setModal('')} refresh={reload}/>}
 {modal==='task'&&<TaskForm title="分配检测任务" {...{data,commands}} initialOrder={id||undefined} close={()=>setModal('')} refresh={reload}/>}
 </>;
}

