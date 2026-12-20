import {act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {afterEach,expect,test,vi} from 'vitest';
import {ApiClient,emptyWorkspace,type Task} from '../live/api';
import {Measurements} from '../live/Measurements';
import {readTaskTrend,type TrendSample} from '../live/taskTrend';

const chart=vi.hoisted(()=>({setOption:vi.fn(),on:vi.fn(),off:vi.fn(),resize:vi.fn(),dispose:vi.fn()}));
vi.mock('echarts',()=>({init:()=>chart}));
vi.mock('../live/ActivityStatus',()=>({TaskActivityPanel:()=>null}));
vi.mock('../live/OdmSource',()=>({useTaskOrderSource:()=>null}));
vi.mock('../live/DefectExamples',()=>({DefectExamples:({record}:{record:{has_image?:boolean}})=>record.has_image?<span>查看抓拍图片</span>:null}));
const task={id:'task',metric_code:'WIRE_GAP',state:'RUNNING',rule_snapshot:{comparison:null},context_snapshot:{}} as Task;
const point=(id:number)=>({id:String(id),ingest_order:String(id),metric_code:'WIRE_GAP',unit:'mm',
 value:'2.6000000001',quality_result:'FAIL',receipt_status:'STORED',evaluation_reason:'OUT_OF_TOLERANCE',
 received_at:'2026-12-01T12:00:00.000001Z',sample_time:new Date(1700000000000+id*1000).toISOString(),data_status:'VALID'});
const page=(ids:number[],total:number,cursor:string|null)=>({view:'trend',items:ids.map(point),total,has_more:!!cursor,next_cursor:cursor,as_of:'2026-12-01T12:00:00Z'});
test('DET07 loads all 13376 points in three pages, publishes progress and uses small incremental reads',async()=>{
 const api=new ApiClient(),progress=vi.fn();
 const request=vi.spyOn(api,'request').mockImplementation(async path=>{
  const q=new URLSearchParams(path.split('?')[1]);
  expect(q.get('view')).toBe('trend');expect(q.get('metric_code')).toBe('WIRE_GAP');
  const limit=Number(q.get('point_limit')),offset=Number(q.get('cursor')||0),total=13376;
  return page(Array.from({length:Math.min(limit,total-offset)},(_,i)=>total-offset-i),total,offset+limit<total?String(offset+limit):null);
 });
 const read=(rows:TrendSample[])=>readTaskTrend(api,'task',rows,new AbortController().signal,{metric:'WIRE_GAP',onProgress:progress});
 const first=await read([]);
 expect(first.rows).toHaveLength(13376);expect(first.rows[0].id).toBe('1');expect(first.rows.at(-1)?.id).toBe('13376');
 expect(request).toHaveBeenCalledTimes(3);
 expect(progress).toHaveBeenCalledWith(5000,13376);
 expect(progress).toHaveBeenCalledWith(10000,13376);
 const again=await read(first.rows);expect(again.rows).toBe(first.rows);
 expect(request).toHaveBeenCalledTimes(4);expect(request.mock.calls[3][0]).toContain('point_limit=100');
});
test('DET07 never advances a partial incremental snapshot and recovers a lower order committed late',async()=>{
 const api=new ApiClient(),read=(rows:TrendSample[])=>readTaskTrend(api,'task',rows,new AbortController().signal,{metric:'WIRE_GAP'});
 const request=vi.spyOn(api,'request')
  .mockResolvedValueOnce(page([4,3,1],3,null))
  .mockResolvedValueOnce(page([5],4,'next'))
  .mockResolvedValueOnce({...page([4,3,1],4,null),as_of:'2026-12-01T12:00:01Z'})
  .mockResolvedValueOnce(page([5,4,3],5,'older'))
  .mockResolvedValueOnce(page([5,4,3,2,1],5,null));
 const first=await read([]);
 await expect(read(first.rows)).rejects.toThrow('趋势快照已变化');
 expect(first.rows.map(r=>r.id)).toEqual(['1','3','4']);
 const recovered=await read(first.rows);
 expect(recovered.rows.map(r=>r.id)).toEqual(['1','2','3','4','5']);
 expect(request.mock.calls.at(-1)?.[0]).toContain('point_limit=5000');
 expect(request.mock.calls.at(-1)?.[0]).not.toContain('cursor=');
});
test('DET07 incremental batches over 100 points keep late samples, missing values and exact decimals',async()=>{
 const api=new ApiClient(),read=(rows:TrendSample[])=>readTaskTrend(api,'task',rows,new AbortController().signal,{metric:'WIRE_GAP'});
 const delta=page(Array.from({length:100},(_,i)=>102-i),102,'older');
 delta.items[0].sample_time='2020-01-01T00:00:00.000001Z';
 const older=page([2,1],102,null);
 const request=vi.spyOn(api,'request').mockResolvedValueOnce(page([1],1,null))
  .mockResolvedValueOnce(delta).mockResolvedValueOnce({...older,items:[{...older.items[0],value:null,data_status:'MISSING',quality_result:'NOT_EVALUATED'},older.items[1]]});
 const first=await read([]),next=await read(first.rows);
 expect(next.rows).toHaveLength(102);expect(next.rows[0].id).toBe('102');
 expect(next.rows[0].value).toBe('2.6000000001');
 expect(next.rows.find(r=>r.id==='2')?.value).toBeNull();
 expect(request.mock.calls[2][0]).toContain('cursor=older');
 expect(request.mock.calls[2][0]).toContain('point_limit=5000');
});
let root:Root|undefined;
afterEach(async()=>{if(root)await act(async()=>root?.unmount());root=undefined;document.body.replaceChildren();vi.clearAllMocks();});
async function render(api:ApiClient){
 const host=document.createElement('div');document.body.appendChild(host);root=createRoot(host);
 await act(async()=>root!.render(<Measurements data={emptyWorkspace} api={api} params={new URLSearchParams()} task={task} live/>));
 return host;
}
test('DET07 refresh keeps in-flight progress and failed refresh keeps the complete chart. Details load on click',async()=>{
 const api=new ApiClient();let finish!:(data:unknown)=>void;let fail=false;
 const request=vi.spyOn(api,'request').mockImplementation(async path=>{
  if(path==='/measurements/2')return {id:'2',task_id:'task',has_image:true,raw_payload:{task_id:'task',sample_time:point(2).sample_time,data_status:'VALID',position_m:'18.5',values:[]}};
  if(!path.includes('view=trend'))return {items:[],total:2,has_more:false};
  if(fail)throw Error('暂时无法连接');
  if(path.includes('cursor='))return new Promise(resolve=>{finish=resolve;});
  return page([2],2,'next');
 });
 const host=await render(api);
 expect(host.textContent).toContain('已读取 1 / 2 条');
 const refresh=[...host.querySelectorAll('button')].find(b=>b.textContent==='刷新')!;
 await act(async()=>refresh.click());
 expect(request.mock.calls.filter(([path])=>path.includes('view=trend'))).toHaveLength(2);
 await act(async()=>finish(page([1],2,null)));
 expect(host.textContent).toContain('完整任务趋势 · 2条');
 fail=true;await act(async()=>refresh.click());
 expect(host.textContent).toContain('显示上次结果');
 expect(chart.setOption.mock.calls.at(-1)?.[0].series[0].data).toHaveLength(2);
 expect(request.mock.calls.filter(([path])=>path==='/measurements/2')).toHaveLength(0);
 await act(async()=>host.querySelector<HTMLButtonElement>('.review-failure-record')!.click());
 expect(document.querySelector('[role="dialog"]')?.textContent).toContain('18.5 m');
 expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2.6000000001');
 expect(document.querySelector('[role="dialog"]')?.textContent).toContain('查看抓拍图片');
});
test('DET07 chart click reads the full record, rejects a mismatched task and does not reuse stale details',async()=>{
 const api=new ApiClient();
 vi.spyOn(api,'request').mockImplementation(async path=>{
  if(path==='/measurements/1')return {id:'1',task_id:'other',raw_payload:{position_m:'20'}};
  return path.includes('view=trend')?page([1],1,null):{items:[],total:1,has_more:false};
 });
 const host=await render(api);
 const select=chart.on.mock.calls.at(-1)![1];
 await act(async()=>select({componentType:'series',dataIndex:0}));
 expect(host.textContent).toContain('记录详情读取失败');
 expect(document.querySelector('[role="dialog"]')).toBeNull();
});
test('DET07 failed first page replaces the perpetual reading state and can be retried',async()=>{
 const api=new ApiClient();let fail=true;
 vi.spyOn(api,'request').mockImplementation(async path=>{
  if(path.includes('view=trend')&&fail)throw Error('暂时无法连接');
  return page([],0,null);
 });
 const host=await render(api);
 expect(host.textContent).toContain('暂时无法连接');expect(host.textContent).not.toContain('读取中…');
 expect(host.textContent).not.toContain('完整趋势载入中');
 fail=false;
 await act(async()=>[...host.querySelectorAll('button')].find(b=>b.textContent==='重新加载完整趋势')!.click());
 expect(host.textContent).toContain('暂无采样。');
});
