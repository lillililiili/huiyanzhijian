import {createRoot,type Root} from 'react-dom/client';
import {act,type ReactNode} from 'react';
import {afterEach,expect,test,vi} from 'vitest';
import {LivePages} from '../live/LivePages';
import {ApiClient,Commands,emptyWorkspace,type Task,type Workspace,type Person} from '../live/api';

let root:Root,container:HTMLDivElement;
async function render(node:ReactNode){container=document.createElement('div');document.body.append(container);root=createRoot(container);await act(async()=>root.render(node));}
afterEach(async()=>{if(root)await act(async()=>root.unmount());container?.remove();vi.restoreAllMocks();});

async function openTaskInfo(binding?:'direct'|'legacy'|'snapshot', differentCodes=false,pending=false) {
 const api=new ApiClient();
 const request=vi.spyOn(api,'request').mockImplementation(async path=>path.endsWith('/odm-source')?(binding==='legacy'?{line_id:' RW-09 '}:null):({
  changes:[],events:[],bindings:[],transitions:[],items:[],plan:null,encounter:null,
  measurements:{task_id:'t-jx',total:0,valid:0,invalid:0,passed:0,failed:0,unevaluated:0,quarantined:0,first_sample_at:null,latest_sample_at:null,minimum:null,maximum:null,mean:null,unit:'mm'}
 }));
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
 if(binding==='direct')jxTask.odm_line_id=' RW-09 ';
 if(binding==='snapshot')jxTask.context_snapshot.odm_line_id=' RW-09 ';
 if(differentCodes)jxTask.context_snapshot.external_code='GD-01';
 if(pending){jxTask.specification_id='spec-old';jxTask.context_snapshot.specification_pending={reason_code:'NO_MATCH',message:'待确认'};}
 const ws={
  ...emptyWorkspace,
  orders:[{id:'wo-1',external_code:jxTask.context_snapshot.external_code,specification_id:'spec-new',created_at:'2026-12-02T08:00:00Z'}],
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
 expect(container.textContent).not.toMatch(/SP220-1200|SP110-800|mm²|1芯/);
 expect(container.textContent).toContain('冻结规则');
 if(pending) expect(container.textContent).toContain('规格待确认');
 else expect(container.textContent).toContain('≤ 3 mm');

 expect(container.textContent).not.toMatch(/完善生产信息|换盘|所属工单|关联线缆盘|盘号关联更正|更正关联盘号/);
 expect(request.mock.calls.some(([path])=>path.startsWith('/task-associations/'))).toBe(false);
 expect(container.textContent).toContain('同一设备切换任务单前先结束当前任务。');
 const editBtn=[...container.querySelectorAll('button')].find(b=>b.textContent==='完善任务信息')!;
 expect(editBtn).toBeTruthy();
 await act(async()=>editBtn.click());
 const dialog=document.querySelector<HTMLElement>('[role="dialog"]')!;
 expect(dialog.querySelector('h2')?.textContent).toBe('完善任务信息');
 const form=dialog.querySelector('form')!;
 expect([...form.querySelectorAll('input,select')].map(input=>input.getAttribute('name'))).toEqual(['task_order_no','specification_id','planned_length_m','reason']);
 expect([...form.querySelectorAll('.field > span')].map(s=>s.textContent)).toEqual(['任务单号','产品规格','计划长度（m，选填）','补充或修改说明']);
 expect(form.querySelector<HTMLInputElement>('[name="reason"]')?.value).toBe(pending?'补齐任务单规格':'完善任务信息');
 const number=form.querySelector<HTMLInputElement>('[name="task_order_no"]')!;
 const length=form.querySelector<HTMLInputElement>('[name="planned_length_m"]')!;
 const spec=form.querySelector<HTMLSelectElement>('[name="specification_id"]')!;
 if(pending) expect(spec.closest('details')).toBeNull();
 else {
  const correction=spec.closest('details');
  expect(correction?.open).toBe(false);
  expect(spec.value).toBe('spec-new');
 }
 const save=()=>act(async()=>{form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
 return {dialog,run,refresh,number,length,spec,save};
}

test('手工任务可修改单号，一次同步两项关联值和产品规格、计划长度',async()=>{
 const {dialog,run,refresh,number,length,spec,save}=await openTaskInfo();
 expect(number.value).toBe('FLOW-01');
 expect(number.readOnly).toBe(false);
 expect(dialog.textContent).not.toContain('设备已上报绑定任务单号');
 number.value=' RW-20261213-09 ';
 await act(async()=>spec.closest('details')!.querySelector('summary')!.click());
 expect(spec.closest('details')?.open).toBe(true);
 spec.value='spec-old';
 length.value='1500';
 await save();
 expect(run).toHaveBeenCalledWith('/tasks/t-jx:production-info',{work_order_code:'RW-20261213-09',spool_code:'RW-20261213-09',specification_id:'spec-old',planned_length_m:'1500',reason:'完善任务信息'},'5');
 expect(refresh).toHaveBeenCalledOnce();
});

test.each(['direct','legacy','snapshot'] as const)('设备单号只读，保留已有的异名关联（%s）',async binding=>{
 const {dialog,run,number,length,save}=await openTaskInfo(binding,true);
 expect(number.value).toBe('RW-09');
 expect(number.readOnly).toBe(true);
 expect(dialog.textContent).toContain('设备已上报绑定任务单号');
 number.value='不应覆盖';
 length.value='';
 await save();
 expect(run).toHaveBeenCalledWith('/tasks/t-jx:production-info',{work_order_code:'GD-01',spool_code:'FLOW-01',specification_id:'spec-new',planned_length_m:null,reason:'完善任务信息'},'5');
});

test('手工任务保留异名关联，拦截空白单号与非正长度',async()=>{
 const {dialog,run,number,length,save}=await openTaskInfo(undefined,true);
 number.value='  ';
 await save();
 expect(dialog.textContent).toContain('请输入任务单号');
 number.value='FLOW-01';
 length.value='0';
 await save();
 expect(dialog.textContent).toContain('计划长度');
 expect(run).not.toHaveBeenCalled();
 length.value='123.45';
 await save();
 expect(run).toHaveBeenCalledWith('/tasks/t-jx:production-info',expect.objectContaining({work_order_code:'GD-01',spool_code:'FLOW-01',planned_length_m:'123.45'}),'5');
});

test('规格待确认时须主动指定适用的产品规格，未选不调用任务更新',async()=>{
 const {run,spec,save}=await openTaskInfo('direct',false,true);
 expect(spec.value).toBe('');
 expect(spec.required).toBe(true);
 expect([...spec.options].map(o=>o.value)).toEqual(['','spec-old','spec-new']);
 await save();
 expect(run).not.toHaveBeenCalled();
 spec.value='spec-new';
 await save();
 expect(run).toHaveBeenCalledWith('/tasks/t-jx:production-info',expect.objectContaining({specification_id:'spec-new'}),'5');
});
