import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach,expect,test,vi} from 'vitest';
import {Measurements} from '../live/Measurements';
import {ApiClient,emptyWorkspace,type Task} from '../live/api';

const chart=vi.hoisted(()=>({setOption:vi.fn(),on:vi.fn(),off:vi.fn(),dispose:vi.fn(),resize:vi.fn()}));
vi.mock('echarts',()=>({init:()=>chart}));
vi.mock('../live/ActivityStatus',()=>({TaskActivityPanel:()=>null}));
vi.mock('../live/DefectExamples',()=>({DefectExamples:()=>null,DefectExampleViewer:()=>null}));
const task={id:'t',odm_line_id:'TEST',state:'RUNNING',metric_code:'WIRE_GAP',context_snapshot:{},rule_snapshot:{comparison:null}} as unknown as Task;
const time='2026-01-01T10:00:00.123456Z';
const point={id:'p',ingest_order:'9007199254740993',value:'3.6600000000',unit:'mm',metric_code:'WIRE_GAP',quality_result:'FAIL',
  receipt_status:'STORED',received_at:time,evaluation_reason:null,sample_time:time,data_status:'VALID'};
const summary={task_id:'t',total:2,passed:1,failed:1,valid:2,invalid:0,quarantined:0,unevaluated:0,minimum:'1.3100000000',maximum:point.value,unit:'mm'};
const first={view:'trend',items:[point],total:2,has_more:true,next_cursor:'second',summary,as_of:time};
const last={view:'trend',items:[{...point,id:'q',ingest_order:'2',value:'1.31',quality_result:'PASS'}],total:2,has_more:false,next_cursor:null,as_of:time};
const table={items:[],total:2,has_more:false,next_cursor:null};
let host:HTMLDivElement,root:Root;
async function render(request:(path:string)=>Promise<unknown>){
  vi.useFakeTimers();
  const api=new ApiClient();
  const spy=vi.spyOn(api,'request').mockImplementation(request);
  host=document.createElement('div');document.body.append(host);root=createRoot(host);
  await act(async()=>root.render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live/>));
  return spy;
}
const text=(selector:string)=>host.querySelector(selector)?.textContent;
afterEach(async()=>{await act(async()=>root?.unmount());host?.remove();vi.useRealTimers();vi.clearAllMocks();});

test('全任务极值与判定先显示，下一页失败不清空统计或误报无超限',async()=>{
  let rejectPage!:(err:Error)=>void;
  const pending=new Promise((_,reject)=>{rejectPage=reject;});
  const spy=await render(async path=>path.includes('cursor=')?pending:path.includes('limit=100')?first:table);
  expect(text('.review-range')).toContain('1.31 — 3.66 mm');
  expect(text('.review-result-fail strong')).toContain('1 条');
  expect(text('.review-latest-failure')).not.toContain('无超限');
  expect(spy.mock.calls.some(([path])=>path.includes('view=trend')&&path.includes('point_limit=5000'))).toBe(true);
  await act(async()=>rejectPage(Error('第二页失败')));
  expect(host.textContent).toContain('第二页失败');
  expect(text('.review-range')).toContain('1.31 — 3.66 mm');
  expect(host.textContent).not.toContain('完整趋势载入中');
});

test('首包失败有明确状态，重试空任务不伪造零极值',async()=>{
  let fail=true;
  await render(async path=>{
    if(!path.includes('limit=100'))return table;
    if(fail)throw Error('读取超时');
    return {...table,view:'trend',total:0,summary:null};
  });
  expect(text('.review-range')).toContain('读取失败');
  fail=false;
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(text('.review-range')).toContain('暂无有效采样');
});

test('无新增只按入库序号取增量，曲线不重绘，点击最近超限才取原始记录',async()=>{
  const spy=await render(async path=>{
    if(path==='/measurements/p')return {...point,task_id:'t',raw_payload:{sample_time:time,data_status:'VALID',task_id:'t',device_id:'d',position_m:'123.45',values:[]}};
    if(path.includes('since='))return {...table,view:'trend',summary,as_of:time};
    return path.includes('cursor=')?last:path.includes('limit=100')?first:table;
  });
  expect(host.textContent).toContain('完整任务趋势 · 2条');
  const before=chart.setOption.mock.calls.length;
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(spy.mock.calls.filter(([p])=>p.includes('since='+point.ingest_order))).toHaveLength(1);
  expect(chart.setOption).toHaveBeenCalledTimes(before);
  expect(spy.mock.calls.some(([p])=>p==='/measurements/p')).toBe(false);
  await act(async()=>host.querySelector<HTMLButtonElement>('.review-failure-record')!.click());
  expect(spy.mock.calls.some(([p])=>p==='/measurements/p')).toBe(true);
  expect(document.body.textContent).toContain('123.45');
});

test('增量分页失败保留上次统计和水位，重试补齐迟到采样后一次更新',async()=>{
  let broken=true;
  const next={...first,total:4,items:[{...point,id:'more',ingest_order:'9007199254740995',value:'4.5'}],
    summary:{...summary,total:4,valid:4,failed:3,maximum:'4.5'}};
  const spy=await render(async path=>{
    if(!path.includes('view=trend'))return table;
    if(!path.includes('since='))return path.includes('cursor=')?last:first;
    if(!path.includes('cursor='))return next;
    if(broken)throw Error('增量失败');
    return {...last,total:4,items:[{...point,id:'late',ingest_order:'9007199254740994',sample_time:'2025-12-20T00:00:00Z'}]};
  });
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(text('.review-range')).toContain('1.31 — 3.66 mm');
  expect(host.textContent).toContain('显示上次结果');
  broken=false;
  await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(text('.review-range')).toContain('1.31 — 4.50 mm');
  expect(text('.review-result-fail strong')).toContain('3 条');
  expect(text('[aria-label="完整趋势采样范围"]')).toContain('2025-12-20');
  expect(spy.mock.calls.filter(([p])=>p.includes('since='+point.ingest_order))).toHaveLength(4);
});
