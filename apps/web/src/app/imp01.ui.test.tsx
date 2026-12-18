import {act} from 'react';import {createRoot} from 'react-dom/client';import {afterEach,it,expect,vi} from 'vitest';import {ImportConfiguration} from '../live/ImportConfiguration';import {getVisibleBusinessImportKinds} from '../live/importBusiness';import {csvText,importTemplate} from '../live/importCsv';import {ApiClient,ApiError} from '../shared/api';
import * as importCsv from '../live/importCsv';
let root:ReturnType<typeof createRoot>,host:HTMLDivElement;
afterEach(async()=>{if(root)await act(async()=>root.unmount());host?.remove();vi.restoreAllMocks();});
const user={id:'u',name:'u',username:'u',factory_id:'f',permissions:['data:read','task:write']};
const catalog={
 product_specification:[{id:'s',code:'S',enabled:true}],
 device:[{id:'d',code:'D',metric_code:'WIRE_GAP',process_id:'p',enabled:true}],
 recipes:[{id:'r',code:'R',metric_code:'WIRE_GAP',revision:'V1.0',enabled:true,approval_state:'APPROVED'}],
 specification_applicability:[{specification_id:'s',process_id:'p',metric_code:'WIRE_GAP'}]
};
const button=(text:string)=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent?.includes(text))!;
async function mount(api:ApiClient){host=document.createElement('div');document.body.append(host);root=createRoot(host);await act(async()=>root.render(<ImportConfiguration api={api} user={user}/>));}
async function click(text:string){await act(async()=>button(text).click());}
const kind=getVisibleBusinessImportKinds().find(k=>k.id==='task')!;
const values:Record<string,string>={'任务单号':'RW-01','规格编号':'S','设备编号':'D','检测标准编号':'R','标准版本':'V1.0','计划长度m':'100'};
const taskCsv=csvText([kind.fields.map(f=>f.label),kind.fields.map(f=>values[f.label]||'')]);
async function upload(text:string){const file=new File([text],'任务单.csv',{type:'text/csv'});Object.defineProperty(file,'arrayBuffer',{value:async()=>new TextEncoder().encode(text).buffer});const input=host.querySelector('input[type=file]')!;Object.defineProperty(input,'files',{value:[file],configurable:true});await act(async()=>input.dispatchEvent(new Event('change',{bubbles:true})));}
it('IMP01 offers four categories and rejects the retained task example before reading references',async()=>{
 const api=new ApiClient(),request=vi.spyOn(api,'request');
 await mount(api);
 expect((host.querySelector('input[type=file]') as HTMLInputElement).disabled).toBe(true);
 expect(host.querySelectorAll('.import-categories button')).toHaveLength(4);
 expect(host.textContent).toContain('规格、检测标准、任务单批量导入');
 expect(host.textContent).toContain('建议顺序：线缆规格 → 检测标准 → 检测任务补录。');
 await click('检测任务补录');
 expect(host.textContent).not.toMatch(/工单与订单规格|线缆登记|线缆编号与归组|批量检测计划|工单编号|线缆编号|行类型/);
 expect(host.querySelector('.import-guide')?.textContent).toContain('任务单号');
 await upload(importTemplate(kind));
 expect(host.querySelector('[role=alert]')?.textContent).toContain('删除示例');
 expect(request).not.toHaveBeenCalled();
});
async function runImport(failure:'order-write'|'spool-read'|'task-read'){
 const api=new ApiClient(),writes:{path:string;body:unknown;key:string}[]=[];
 let failed=false;
 const order={id:'w',external_code:'RW-01',specification_ids:['s']};
 const spool={id:'sp',work_order_id:'w',spool_code:'RW-01',specification_id:'s'};
 const task={id:'t',work_order_id:'w',spool_id:'sp',specification_id:'s',device_id:'d',process_id:'p',metric_code:'WIRE_GAP',recipe_version_id:'r',planned_length_m:'100'};
 const request=vi.spyOn(api,'request').mockImplementation(async(path,body,headers)=>{
  if(path==='/catalog')return catalog;
  if((path.startsWith('/work-orders')||path.startsWith('/spools'))&&!body)return {items:[],has_more:false};
  if(body)writes.push({path,body,key:headers!['Idempotency-Key']});
  if(!failed&&(failure==='order-write'&&body&&path==='/work-orders'||failure==='spool-read'&&path.startsWith('/production/spools?')||failure==='task-read'&&path==='/tasks/t')){
   failed=true;throw new ApiError('超时',0,'NETWORK_ERROR');
  }
  if(path==='/work-orders'||path==='/work-order-summaries/w')return order;
  if(path==='/spools')return spool;
  if(path.startsWith('/production/spools?'))return {total:1,items:[spool]};
  if(path==='/tasks'||path==='/tasks/t')return task;
  throw Error(path);
 });
 await mount(api);await click('检测任务补录');await upload(taskCsv);await click('校验并预览');
 expect(host.querySelector('[role=alert]')).toBeNull();
 expect(writes).toHaveLength(0);
 expect(host.querySelectorAll('.import-table tbody tr')).toHaveLength(1);
 await click('确认导入 1 项');
 expect(host.textContent).toContain('结果待确认');
 expect(button('校验并预览').disabled).toBe(true);
 await click('重试确认结果');
 expect(host.textContent).toContain('已保存并回读1/1项');
 expect(button('继续导入未保存项').disabled).toBe(true);
 expect(request).toHaveBeenCalledWith('/work-order-summaries/w');
 expect(request).toHaveBeenCalledWith('/tasks/t');
 expect(host.querySelector('.import-table a')?.getAttribute('href')).toBe('#task?id=t');
 expect(host.textContent).not.toMatch(/工单|线缆编号|线缆登记|前置登记/);
 expect(writes.at(-1)?.body).toMatchObject({work_order_id:'w',spool_id:'sp',recipe_version_id:'r',planned_length_m:'100'});
 return writes;
}
it('IMP01 retries an unknown prerequisite with the same key before creating the task',async()=>{
 const writes=await runImport('order-write');
 expect(writes.map(w=>w.path)).toEqual(['/work-orders','/work-orders','/spools','/tasks']);
 expect(writes[0]).toEqual(writes[1]);
 expect(new Set(writes.map(w=>w.key)).size).toBe(3);
});
it.each(['spool-read','task-read'] as const)('IMP01 retries %s without repeating a confirmed write',async failure=>{
 const writes=await runImport(failure);
 expect(writes.map(w=>w.path)).toEqual(['/work-orders','/spools','/tasks']);
});
it('下载结果只包含业务字段，重试使用的请求键和内部编号不导出',async()=>{
 const download=vi.spyOn(importCsv,'downloadText').mockImplementation(()=>{});
 await runImport('task-read');
 await click('下载结果');
 expect(download).toHaveBeenCalledWith(expect.stringContaining('导入结果.csv'),csvText([
  ['文件行','对象','状态','错误原因'],[2,'RW-01 / S / D','已保存并回读','']
 ]));
});
