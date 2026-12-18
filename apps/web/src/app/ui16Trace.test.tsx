import {act,type ReactNode} from "react";
import {createRoot,type Root} from "react-dom/client";
import {afterEach,expect,test,vi} from "vitest";
import {ApiClient,Commands,emptyWorkspace} from "../live/api";
import {WorkOrders} from "../live/WorkOrders";
import {ServerList} from "../live/ServerLists";
import {CableTrace} from "../live/CableTrace";
import {AnalyticsLivePage} from "../live/AnalyticsLivePage";
import {TaskLabels} from "../live/TaskLabels";
import {labelPng,type TaskLabel} from "../live/taskLabelFiles";

const exportsMock=vi.hoisted(()=>({
  save:vi.fn(), zip:vi.fn((_files:{name:string;data:Uint8Array}[])=>new Blob())
}));
vi.mock("../live/taskLabelFiles",async original=>({
  ...await original<typeof import("../live/taskLabelFiles")>(),
  saveLabelFile:exportsMock.save,zipLabels:exportsMock.zip
}));
vi.mock("echarts",()=>({init:()=>({setOption:vi.fn(),resize:vi.fn(),dispose:vi.fn()})}));

const spec={id:"spec-private",code:"YJV-TEST",name:"交联电力电缆",cable_model:"YJV-TEST",voltage_kv:"110",
  conductor_area_mm2:"630",core_count:3,shield_structure:"WIRE",enabled:true};
const data={...emptyWorkspace,catalog:{...emptyWorkspace.catalog,product_specification:[spec]}};
const order={id:"wo",external_code:"GD-42",specification_id:spec.id,state:"NO_TASK",task_count:0};
const spool={...order,id:"s1",work_order_id:order.id,spool_code:"P-99",metrics:["WIRE_GAP"]};
const label:TaskLabel={barcode:"HYT1DATA",task_id:"t",task_code:"T-42",work_order_id:order.id,order_code:order.external_code,
  spool_code:spool.spool_code,process_id:"p",metric_code:"WIRE_GAP",device_id:"JX-01",state:"ENDED",
  association_version:"3",data_environment:"SIMULATED",specification:spec};
const asOf="2026-12-16T01:05:01Z";
const forbidden=/规格|YJV-TEST|交联电力电缆|630\s*mm²|3芯|导体截面积|芯数/;
let root:Root,host:HTMLDivElement;
function setup(query=""){
  const api=new ApiClient();
  return {api,data,commands:new Commands(api),params:new URLSearchParams(query),refresh:async()=>{},
    user:{username:"reader",id:"u",name:"读者",factory_id:"f",permissions:["data:read"]}};
}
async function render(view:ReactNode){
  host=document.createElement("div");
  document.body.append(host);
  root=createRoot(host);
  await act(async()=>root.render(view));
}
afterEach(async()=>{
  if(host?.isConnected){await act(async()=>root.unmount());host.remove();}
  delete window.JsBarcode;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test("工单清单移除规格列和旧过滤条件，保留工单编号搜索与分页",async()=>{
  const props=setup("specification_id=spec-private&q=GD&page=2");
  const read=vi.spyOn(props.api,"request").mockResolvedValue({items:[order],total:21,page:2,limit:20});
  await render(<WorkOrders {...props}/>);
  expect(host.textContent).toContain(order.external_code);
  expect(host.textContent).not.toMatch(forbidden);
  expect(read.mock.calls[0][0]).toBe("/production/work-orders?q=GD&page=2");
  expect(host.querySelectorAll("th")).toHaveLength(host.querySelectorAll("tbody td").length);
  expect(decodeURIComponent(host.querySelector<HTMLAnchorElement>("a[href*='workorders?id=']")!.hash)).not.toContain("specification_id");
});

test("工单详情及关联线缆按工单取数，保留盘号和所属工单",async()=>{
  const props=setup("id=wo&specification_id=spec-private");
  const read=vi.spyOn(props.api,"request").mockImplementation(async path=>
    path==="/work-order-summaries/wo"?order:{items:[spool],total:1,page:1,limit:20,as_of:asOf});
  await render(<WorkOrders {...props}/>);
  expect(host.textContent).toContain(spool.spool_code);
  expect(host.textContent).toContain(order.external_code);
  expect(host.textContent).not.toMatch(forbidden);
  expect(read.mock.calls[1][0]).toContain("work_order_id=wo");
  expect(read.mock.calls[1][0]).not.toContain("specification_id");
});

test.each(["spools","plans"] as const)("%s 旧链接保留有效筛选，移除隐藏的规格限制",async kind=>{
  const props=setup("specification_id=spec-private&q=abc&limit=50");
  const read=vi.spyOn(props.api,"request").mockResolvedValue({items:[],total:0,page:1,limit:50,as_of:asOf});
  await render(<ServerList {...props} kind={kind}/>);
  expect(read.mock.calls[0][0]).toBe("/production/"+kind+"?q=abc&limit=50");
  expect(host.querySelector("[name=specification_id]")).toBeNull();
});

test("线缆详情保留工单、统计和历史入口，不显示规格档案",async()=>{
  const props=setup();
  vi.spyOn(props.api,"request").mockResolvedValue({root_id:"s1",members:[spool],tasks:[],measurements:[],as_of:asOf});
  await render(<CableTrace {...props} id="s1"/>);
  expect(host.textContent).toContain("所属工单GD-42");
  expect(host.textContent).toContain("样本：0");
  expect(host.querySelector("a[href='#history?spool=s1']")).not.toBeNull();
  expect(host.textContent).not.toMatch(forbidden);
});

test("统计分析移除规格筛选，保留任务状态与编号搜索",async()=>{
  const props=setup();
  vi.spyOn(props.api,"request").mockResolvedValue({items:[],total:0,as_of:asOf});
  await render(<AnalyticsLivePage {...props}/>);
  const filters=host.querySelector(".analytics-filter-grid")!;
  expect(filters.textContent).toContain("任务状态");
  expect(filters.querySelector("input")).not.toBeNull();
  expect(filters.textContent).not.toMatch(forbidden);
});

function mockCanvas(){
  const barcode=vi.fn(),draw=vi.fn();
  window.JsBarcode=barcode;
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue({
    fillRect:vi.fn(),fillText:draw,drawImage:vi.fn(),measureText:()=>({width:10})
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype,"toBlob").mockImplementation(callback=>
    callback({arrayBuffer:async()=>new Uint8Array([1]).buffer} as Blob));
  return {barcode,draw};
}
test("条码 PNG 保留原始扫码串、工单、盘号和任务，移除规格行",async()=>{
  const {barcode,draw}=mockCanvas();
  await labelPng(label,"屏蔽");
  expect(barcode).toHaveBeenCalledWith(expect.anything(),label.barcode,expect.objectContaining({format:"CODE128"}));
  const caption=draw.mock.calls.map(([text])=>text).join(" ");
  for(const expected of ["GD-42","P-99","T-42","JX-01"])expect(caption).toContain(expected);
  expect(caption).not.toMatch(forbidden);
});

test("批量条码清单不携带规格快照，保留条码及关联版本",async()=>{
  mockCanvas();
  const {api}=setup();
  vi.spyOn(api,"request").mockResolvedValue({as_of:asOf,order:{id:order.id,external_code:order.external_code},items:[label]});
  await render(<TaskLabels api={api} data={data} orderId="wo" close={()=>{}}/>);
  expect(document.querySelector(".task-label-list")!.textContent).not.toMatch(forbidden);
  await act(async()=>{
    document.querySelector<HTMLButtonElement>("[role=dialog] button[type=submit]")!.click();
    await vi.waitFor(()=>expect(exportsMock.save).toHaveBeenCalledOnce());
  });
  const file=exportsMock.zip.mock.calls[0][0].find(f=>f.name==="任务清单.json")!;
  const manifest=JSON.parse(new TextDecoder().decode(file.data));
  expect(manifest.items[0]).toMatchObject({barcode:label.barcode,association_version:"3",spool_code:"P-99"});
  expect(manifest.items[0]).not.toHaveProperty("specification");
  expect(label.specification).toEqual(spec);
});
