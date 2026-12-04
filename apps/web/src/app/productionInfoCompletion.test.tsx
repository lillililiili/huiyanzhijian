import {createRoot,type Root} from 'react-dom/client';
import {act,type ReactNode} from 'react';
import {afterEach,expect,test,vi} from 'vitest';
import {LivePages} from '../live/LivePages';
import {ApiClient,Commands,emptyWorkspace,type Task,type Workspace,type Person} from '../live/api';

let root:Root,container:HTMLDivElement;
async function render(node:ReactNode){container=document.createElement('div');document.body.append(container);root=createRoot(container);await act(async()=>root.render(node));}
afterEach(async()=>{if(root)await act(async()=>root.unmount());container?.remove();vi.restoreAllMocks();});

test('task detail supports post-hoc production info and cable specification completion',async()=>{
 const api=new ApiClient();
 vi.spyOn(api,'request').mockResolvedValue({
  changes:[],events:[],bindings:[],transitions:[],items:[],plan:null,encounter:null,
  measurements:{task_id:'t-jx',total:0,valid:0,invalid:0,passed:0,failed:0,unevaluated:0,quarantined:0,first_sample_at:null,latest_sample_at:null,minimum:null,maximum:null,mean:null,unit:'mm'}
 });
 const commands=new Commands(api),run=vi.spyOn(commands,'run').mockResolvedValue({}),refresh=vi.fn().mockResolvedValue(undefined);
 const specOld={id:'spec-old',code:'SP110-800',name:'交联聚乙烯绝缘电缆',voltage_kv:'110',conductor_area_mm2:'800',core_count:1,shield_structure:'wire',enabled:true};
 const specNew={id:'spec-new',code:'SP220-1200',name:'超高压交联电缆',voltage_kv:'220',conductor_area_mm2:'1200',core_count:1,shield_structure:'wire',enabled:true};
 const jxTask={
  id:'t-jx',task_code:'202612020001',spool_id:'s-1',work_order_id:'wo-1',original_spool_id:'s-1',association_version:'1',
  device_id:'HY-JX-01',process_id:'proc-jx',metric_code:'WIRE_GAP',specification_id:'spec-new',planned_length_m:'1250',
  state:'ENDED',version:'5',data_environment:'REAL',created_at:'2026-12-02T08:00:00Z',started_at:'2026-12-02T08:01:00Z',ended_at:'2026-12-02T09:00:00Z',
  recipe_version_id:'r-1',
  rule_snapshot:{approval_state:'APPROVED',method_id:'m1',method_version:'1',comparison:{operator:'LE',lower:null,upper:'3'}},
  context_snapshot:{spool_code:'FLOW-01',external_code:'FLOW-01',specification:specOld,device:{id:'HY-JX-01',name:'铜丝屏蔽相邻铜丝间隙检测设备',model:'WIE-TS-3220',metric_code:'WIRE_GAP',process_id:'proc-jx',line_id:'l1',enabled:true,data_environment:'REAL'}}
 } as Task;
 const ws={
  ...emptyWorkspace,
  orders:[{id:'wo-1',external_code:'FLOW-01',specification_id:'spec-new',created_at:'2026-12-02T08:00:00Z'}],
  spools:[{id:'s-1',spool_code:'FLOW-01',work_order_id:'wo-1',specification_id:'spec-new',version:'1',created_at:'2026-12-02T08:00:00Z'}],
  tasks:[jxTask],
  catalog:{
   ...emptyWorkspace.catalog,
   product_specification:[specOld,specNew],
   device:[jxTask.context_snapshot.device],
   inspection_process:[{id:'proc-jx',name:'铜丝屏蔽工序'}],
   specification_applicability:[{specification_id:'spec-old',process_id:'proc-jx',metric_code:'WIRE_GAP'},{specification_id:'spec-new',process_id:'proc-jx',metric_code:'WIRE_GAP'}]
  }
 } as Workspace;
 const user={id:'u1',name:'质检员',username:'quality',factory_id:'f1',permissions:['task:write','data:read']} as Person;

 await render(<LivePages api={api} commands={commands} data={ws} user={user} refresh={refresh} route="task" params={new URLSearchParams('id=t-jx')}/>);
 expect(container.textContent).toContain('SP220-1200 · 220kV · 1200mm² · 1芯');

 const editBtn=[...container.querySelectorAll('button')].find(b=>b.textContent==='完善生产信息')!;
 expect(editBtn).toBeTruthy();
 await act(async()=>editBtn.click());

 const woInput=document.querySelector<HTMLInputElement>('input[name="work_order_code"]')!;
 const spInput=document.querySelector<HTMLInputElement>('input[name="spool_code"]')!;
 const lenInput=document.querySelector<HTMLInputElement>('input[name="planned_length_m"]')!;
 woInput.value='GD-202612-09';
 spInput.value='P20261202-09';
 lenInput.value='1500';
 await act(async()=>document.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));

 expect(run).toHaveBeenCalledWith('/tasks/t-jx:production-info',{work_order_code:'GD-202612-09',spool_code:'P20261202-09',specification_id:'spec-new',planned_length_m:'1500',reason:'补齐车间实际规格与工单信息'},'5');
 expect(refresh).toHaveBeenCalledOnce();
});
