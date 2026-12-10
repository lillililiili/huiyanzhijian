import {createRoot,type Root} from 'react-dom/client';
import {act,type ReactNode} from 'react';
import {afterEach,describe,expect,test,vi} from 'vitest';
import {ApiClient,type Task} from '../live/api';
import {OrderSpecs,specPendingReason} from '../live/SpecPending';
import {TaskProcess} from '../live/ProductionPages';
import {sourceLabel} from '../live/WorkOrders';
import {queryErrorText} from '../live/reporting/ReportingPages';
import {conclusion,lineIdTooLong,taskOrderSpecText,type Snapshot} from '../live/reporting/model';
import {Modal} from '../ui/Modal';
import {Field,TextInput} from '../ui/Field';

vi.mock('../live/AnalyticsCharts',()=>({AnalyticsChart:({label}:{label:string})=><div data-chart={label}>{label}</div>}));

let root:Root,container:HTMLDivElement;
async function render(node:ReactNode){container=document.createElement('div');document.body.append(container);root=createRoot(container);await act(async()=>root.render(node));}
afterEach(async()=>{if(root)await act(async()=>root.unmount());container?.remove();vi.restoreAllMocks();});

const pending=(detail:Record<string,unknown>,metric='WIRE_GAP')=>({metric_code:metric,context_snapshot:{specification_pending:{reason_code:'DISPATCH_SPEC_UNMATCHED',...detail}}}) as unknown as Task;

describe('TASKNO02 规格待确认的原因',()=>{
 test('每种原因一句大白话，不露代码',()=>{
  expect(specPendingReason(pending({detail_code:'TASK_ORDER_NOT_FOUND'}))).toBe('客户系统里没有这个任务单号。');
  expect(specPendingReason(pending({detail_code:'SPEC_CODE_UNKNOWN',specification_code:'SP999-1'}))).toBe('客户下发的规格“SP999-1”，平台里没有。');
  expect(specPendingReason(pending({detail_code:'SPEC_DISABLED',specification_code:'SP110-1000'}))).toBe('客户下发的规格 SP110-1000 已停用。');
  expect(specPendingReason(pending({detail_code:'SPEC_NOT_APPLICABLE',specification_code:'SP035-300'}))).toBe('客户下发的规格 SP035-300 不能用于铜丝屏蔽间隙检测。');
  expect(specPendingReason(pending({detail_code:'MODEL_NO_MATCH',voltage_kv:'110.00',conductor_area_mm2:'500.00',core_count:1}))).toBe('按 110kV 1×500 没找到已启用的规格。');
  expect(specPendingReason(pending({detail_code:'MODEL_AMBIGUOUS',voltage_kv:'110',conductor_area_mm2:'800',core_count:1,candidates:['SP110-800','SP110-800B']}))).toBe('按 110kV 1×800 找到 2 个规格（SP110-800、SP110-800B），要人来选。');
  expect(specPendingReason(pending({detail_code:'SPEC_INFO_MISSING'}))).toBe('客户下发的任务单里没写规格。');
 });
 test('旧任务没有细分原因时也说得清；不是待确认的任务不说话',()=>{
  expect(specPendingReason(pending({reason_code:'DISPATCH_NOT_FOUND'}))).toBe('客户系统里没有这个任务单号。');
  expect(specPendingReason(pending({}))).toBe('客户下发的任务单没有对上可用的规格。');
  expect(specPendingReason({metric_code:'WIRE_GAP',context_snapshot:{}} as unknown as Task)).toBe('');
 });
 test('候选规格很多时只列前 5 个',()=>{
  const text=specPendingReason(pending({detail_code:'MODEL_AMBIGUOUS',voltage_kv:'35',conductor_area_mm2:'300',core_count:3,candidates:['A','B','C','D','E','F','G']}));
  expect(text).toBe('按 35kV 3×300 找到多个规格（A、B、C、D、E 等），要人来选。');
 });
});

describe('TASKNO02 工单和线缆上的规格',()=>{
 const label=(id:string)=>({s1:'SP110-800',s2:'SP066-630'} as Record<string,string>)[id]||id;
 test('系统临时挂的规格不显示，改用“规格待确认”标记',async()=>{
  await render(<OrderSpecs ids={['s1','s2']} hidden={['s2']} pending={1} label={label}/>);
  expect(container.textContent).toContain('SP110-800');
  expect(container.textContent).not.toContain('SP066-630');
  expect(container.textContent).toContain('规格待确认');
  expect(container.textContent).toContain('1 个任务');
 });
 test('只有待确认任务时只显示标记',async()=>{
  await render(<OrderSpecs ids={['s2']} hidden={['s2']} pending={2} label={label}/>);
  expect(container.textContent?.replace(/\s+/g,' ').trim()).toBe('规格待确认 2 个任务');
 });
 test('没有待确认任务时照常显示规格',async()=>{
  await render(<OrderSpecs ids={['s1','s2']} hidden={[]} pending={0} label={label}/>);
  expect(container.textContent).toBe('SP110-800；SP066-630');
  expect(container.textContent).not.toContain('规格待确认');
 });
});

const snapshot=(totals:Partial<Snapshot['totals']>,extra:Partial<Snapshot>={})=>({
 totals:{total:0,valid:0,passed:0,failed:0,invalid:0,unevaluated:0,quarantined:0,...totals},
 spools:[{id:'sp'}],tasks:[{id:'t'}],...extra
}) as unknown as Snapshot;

describe('TASKNO02 报告文字',()=>{
 test('没有超限时只说一次“全部符合”',()=>{
  const text=conclusion(snapshot({total:40,valid:40,passed:40}));
  expect(text).toBe('共 40 条记录（1 根线缆、1 个任务）。全部符合。');
  expect(text).not.toContain('符合率');
 });
 test('空、全部未判定、部分未判定、有超限四种情况',()=>{
  expect(conclusion(snapshot({}))).toBe('无检测记录。');
  expect(conclusion(snapshot({total:4,valid:4,unevaluated:4}))).toBe('共 4 条记录（1 根线缆、1 个任务）。均未判定，不计算符合率。');
  expect(conclusion(snapshot({total:6,valid:6,passed:4,unevaluated:2}))).toBe('共 6 条记录（1 根线缆、1 个任务）。已判定 4 条，全部符合。未判定 2 条。');
  expect(conclusion(snapshot({total:40,valid:40,passed:38,failed:2}))).toBe('共 40 条记录（1 根线缆、1 个任务）。超限 2 条，需复核。符合率 95.00%（按已判定 40 条计）。');
 });
 test('任务单报的规格：已确定、部分待确认、全部待确认',()=>{
  const spec={id:'s1',code:'SP110-800',name:'110kV 1×800'};
  expect(taskOrderSpecText({line_id:'T-1',specifications:[spec],specification_pending_tasks:[]})).toBe('SP110-800（110kV 1×800）');
  expect(taskOrderSpecText({line_id:'T-1',specifications:[spec],specification_pending_tasks:['t2']})).toBe('SP110-800（110kV 1×800）；另有 1 个任务待确认');
  expect(taskOrderSpecText({line_id:'T-1',specifications:[],specification_pending_tasks:['t1']})).toBe('待确认');
  expect(taskOrderSpecText({line_id:'T-1',specifications:[{id:'s2',code:'SP066-630',name:'SP066-630'}],specification_pending_tasks:[]})).toBe('SP066-630');
  expect(taskOrderSpecText({line_id:'T-1',specifications:[],specification_pending_tasks:[]})).toBe('—');
 });
 test('任务单号超过 128 个字要明说，不悄悄截掉',()=>{
  expect(lineIdTooLong({kind:'TASK_ORDER',line_id:'A'.repeat(128)})).toBe(false);
  expect(lineIdTooLong({kind:'TASK_ORDER',line_id:'A'.repeat(129)})).toBe(true);
  expect(lineIdTooLong({kind:'TASK_ORDER',line_id:'  '+'A'.repeat(128)+'  '})).toBe(false);
  expect(lineIdTooLong({kind:'DAILY',line_id:'A'.repeat(200)})).toBe(false);
 });
 test('查不到任务单时只说一句话，不带一长串编号',()=>{
  const notFound=Object.assign(new Error('任务单 T-NO-SUCH 没有数据（请求 0b6c1c4e-1111-2222-3333-444455556666）'),{status:404,code:'NOT_FOUND',requestId:'0b6c1c4e-1111-2222-3333-444455556666'});
  expect(queryErrorText(notFound,{kind:'TASK_ORDER'})).toBe('没有这个任务单的数据，请核对单号。');
  const invalid=Object.assign(new Error('任务单号最多 128 个字（请求 abc-1）'),{status:400,code:'REQUEST_INVALID',requestId:'abc-1'});
  expect(queryErrorText(invalid,{kind:'TASK_ORDER'})).toBe('任务单号最多 128 个字');
  // 系统故障时留着请求编号，方便报给管理员。
  const broken=Object.assign(new Error('服务暂时不可用（请求 abc-2）'),{status:503,code:'UNAVAILABLE',requestId:'abc-2'});
  expect(queryErrorText(broken,{kind:'TASK_ORDER'})).toBe('服务暂时不可用（请求 abc-2）');
  expect(queryErrorText(new Error(''),{kind:'DAILY'})).toBe('查询失败，请重试');
 });
});

describe('TASKNO02 来源、弹窗和状态记录',()=>{
 test('工单来源只显示中文',()=>{
  expect(sourceLabel('DEVICE_DISCOVERY')).toBe('设备自动建立');
  expect(sourceLabel('PLATFORM')).toBe('平台录入');
  expect(sourceLabel(undefined)).toBe('平台录入');
  expect(sourceLabel('MES')).toBe('MES同步');
  expect(sourceLabel('SOMETHING_NEW')).toBe('其他来源');
 });

 test('必填项没填就点保存：说清缺哪一项，填好后能保存',async()=>{
  const onSubmit=vi.fn(),onClose=vi.fn();
  await render(<Modal title="编辑规格" open onClose={onClose} onSubmit={onSubmit}>
   <Field label="规格名称"><TextInput name="name" value="交联聚乙烯绝缘电缆" required/></Field>
   <Field label="修改原因"><TextInput name="reason" required/></Field>
  </Modal>);
  const form=document.querySelector<HTMLFormElement>('#active-modal-form')!;
  // 浏览器不再自己拦提交（否则这句提示永远出不来）。
  expect(form.noValidate).toBe(true);
  await act(async()=>{form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
  expect(document.querySelector('.form-error')?.textContent).toBe('请先填写“修改原因”。');
  expect(onSubmit).not.toHaveBeenCalled();

  const reason=form.querySelector<HTMLInputElement>('input[name="reason"]')!;
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!;
  await act(async()=>{setter.call(reason,'名称写错');reason.dispatchEvent(new Event('input',{bubbles:true}));});
  await act(async()=>{form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
 });

 test('状态记录里不再出现“待开始 → 待开始”',async()=>{
  const api=new ApiClient();
  vi.spyOn(api,'request').mockResolvedValue({
   plan:null,encounter:null,items:[],total:0,
   transitions:[
    {from_state:'CREATED',to_state:'CREATED',reason:'ODM_AUTO_DISCOVERY',occurred_at:'2026-12-10T01:00:00Z',actor_id:'HY-JX-01'},
    {from_state:'',to_state:'CREATED',reason:'',occurred_at:'2026-12-10T01:00:00Z',actor_id:'HY-JX-01'},
    {from_state:'CREATED',to_state:'RUNNING',reason:'ODM_AUTO_DISCOVERY',occurred_at:'2026-12-10T01:00:01Z',actor_id:'HY-JX-01'}
   ],
   measurements:{total:0,valid:0,invalid:0,failed:0,unevaluated:0,quarantined:0,latest_sample_at:null,minimum:null,maximum:null,unit:'mm'}
  });
  const task={id:'t1',task_code:'202612100001',state:'RUNNING',version:'2',metric_code:'WIRE_GAP',device_id:'HY-JX-01',creation_source:'AUTO',data_environment:'REAL',created_at:'2026-12-10T01:00:00Z',
   context_snapshot:{specification_pending:{reason_code:'DISPATCH_NOT_FOUND',detail_code:'TASK_ORDER_NOT_FOUND'}}} as unknown as Task;
  await render(<TaskProcess api={api} task={task}/>);
  const flows=[...container.querySelectorAll('.timeline-item.is-occurred .timeline-flow')].map(el=>el.textContent?.replace(/\s+/g,''));
  expect(flows).toEqual(['初始状态：待开始','状态流转：待开始→任务运行中']);
  expect(container.textContent).toContain('任务单号没有对上规格，等人确认。');
  expect(container.textContent).not.toContain('冻结规格与判定标准快照');
 });
});

describe('TASKNO02 重算后页面数字跟着变',()=>{
 test('重算完成后重新读取任务的采样摘要（任务版本没变也要读）',async()=>{
  const api=new ApiClient();
  const summary=(failed:number)=>({plan:null,encounter:null,transitions:[],measurements:{total:2,valid:2,invalid:0,failed,unevaluated:failed?0:2,quarantined:0,latest_sample_at:null,minimum:'2',maximum:'3.5',unit:'mm'}});
  const request=vi.spyOn(api,'request').mockImplementation(async(path:string)=>{
   if(String(path).startsWith('/task-details/'))return summary(request.mock.calls.filter(c=>String(c[0]).startsWith('/task-details/')).length>1?1:0) as never;
   return {items:[],total:0} as never;
  });
  const task={id:'t9',task_code:'202612100026',state:'ENDED',version:'7',metric_code:'WIRE_GAP',device_id:'HY-JX-01',creation_source:'AUTO',data_environment:'REAL',created_at:'2026-12-10T01:00:00Z',context_snapshot:{}} as unknown as Task;
  await render(<TaskProcess api={api} task={task} revision={0}/>);
  const judged=()=>[...container.querySelectorAll('.process-summary > div')].find(d=>d.textContent?.includes('样本判定'))?.textContent?.replace(/\s+/g,'');
  expect(judged()).toContain('超限0');
  await act(async()=>root.render(<TaskProcess api={api} task={task} revision={1}/>));
  await act(async()=>{await Promise.resolve();});
  expect(judged()).toContain('超限1');
 });
});
