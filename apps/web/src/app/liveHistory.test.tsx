import { createRoot, type Root } from "react-dom/client";
import { act, type ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { Measurements } from "../live/Measurements";
import { ApiClient, emptyWorkspace, type Measurement } from "../live/api";
import { downloadFile } from "../ui/download";
const chartMocks=vi.hoisted(()=>({setOption:vi.fn(),on:vi.fn(),off:vi.fn(),dispatchAction:vi.fn(),resize:vi.fn(),dispose:vi.fn()}));
vi.mock("echarts",()=>({init:()=>chartMocks,format:{encodeHTML:(value:string)=>value}}));
vi.mock("../live/ActivityStatus",()=>({TaskActivityPanel:()=>null}));
vi.mock("../live/DefectExamples",()=>({DefectExamples:({failed}:{failed?:number})=>failed? <button type="button">查看异常图片：{failed}条超限</button>:null,DefectExampleViewer:()=> <div role="dialog">异常记录图片预览</div>}));
vi.mock("../ui/download", async importOriginal => ({...await importOriginal<typeof import("../ui/download")>(), downloadFile: vi.fn()}));
let root: Root; let container: HTMLDivElement;
async function render(node: ReactNode){container=document.createElement("div");document.body.append(container);root=createRoot(container);await act(async()=>root.render(node));}
async function click(name:string){const button=[...container.querySelectorAll("button")].find(b=>b.textContent===name)!;expect(button).toBeTruthy();await act(async()=>button.click());}
afterEach(async () => { if(root)await act(async()=>root.unmount()); container?.remove(); vi.clearAllMocks(); vi.useRealTimers(); });
const row = (id: string, position="1.0"): Measurement => ({id,ingest_order:id,value:"8.0000000001",unit:"%",metric_code:"OVALITY",quality_result:"FAIL",evaluation_reason:null,receipt_status:"STORED",eligibility:"TEST_ONLY",position_eligibility:"UNVERIFIED",received_at:"2026-10-26T00:00:00.123456Z",raw_payload:{task_id:"task",device_id:"HY-BY-01",record_id:id,sample_time:"2026-10-26T00:00:00.123456Z",position_m:position,position_quality:"UNKNOWN",data_status:"VALID",data_environment:"SIMULATED",capture_sequence:id,recipe_version_id:null,values:[]}});
test("history paging shows filtered totals and exports all frozen pages without losing decimals", async () => {
  const api = new ApiClient();
  const request = vi.spyOn(api,"request").mockImplementation(async path => path.includes("cursor=") ? {items:[row("1")],total:26,has_more:false,next_cursor:null,as_of:"cutoff"} : {items:Array.from({length:25}, (_,i)=>row(String(26-i))),total:26,has_more:true,next_cursor:"signed-cursor",as_of:"cutoff"});
  await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams("quality=FAIL")}/>);
  expect(container.textContent).toContain("第1页 · 25条");
  expect(container.textContent).toContain("第 1 / 2 页 · 共 26 条");
  await click("下一页");
  expect(container.textContent).toContain("第2页 · 1条");
  expect(container.textContent).toContain("第 2 / 2 页 · 共 26 条");
  await click("导出原始JSON");
  expect(downloadFile).toHaveBeenCalledOnce();
  const payload=JSON.parse(String(vi.mocked(downloadFile).mock.calls[0][1]));
  expect(payload.records.map((r:Measurement)=>r.id)).toEqual(Array.from({length:26}, (_,i)=>String(26-i)));
  expect(payload.records[0].value).toBe("8.0000000001");
  expect(payload.records[0].raw_payload.sample_time).toBe("2026-10-26T00:00:00.123456Z");
  expect(payload.filters.quality).toBe("FAIL");
  expect(request.mock.calls.slice(1).every(([path])=>path.includes("cursor=signed-cursor"))).toBe(true);
});
test("history page size can be changed and restarts the query from its first page", async () => {
  const api=new ApiClient(),request=vi.spyOn(api,"request").mockResolvedValue({items:[row("2")],total:26,has_more:true,next_cursor:"signed-cursor",as_of:"cutoff"});
  await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams("quality=FAIL")}/>);
  const select=container.querySelector<HTMLSelectElement>('select[aria-label="每页显示条数"]')!;
  await act(async()=>{select.value="50";select.dispatchEvent(new Event("change",{bubbles:true}));});
  expect(request.mock.calls.some(([path])=>path.includes("limit=50"))).toBe(true);
  expect(container.textContent).toContain("第 1 / 1 页 · 共 26 条");
});
test("ended task chart loads every cursor page while detection rows remain paginated", async () => {
  const api=new ApiClient();
  const ascending=Array.from({length:200},(_,i)=>row(String(i+1),(i*.5).toFixed(1)));
  const descending=[...ascending].reverse();
  const request=vi.spyOn(api,"request").mockImplementation(async path=>{
    if(path.includes("cursor=chart-cursor"))return {items:descending.slice(100),total:200,has_more:false,next_cursor:null,as_of:"cutoff"};
    if(path.includes("limit=100"))return {items:descending.slice(0,100),total:200,has_more:true,next_cursor:"chart-cursor",as_of:"cutoff"};
    if(path.includes("cursor=table-cursor"))return {items:descending.slice(25,50),total:200,has_more:true,next_cursor:"table-cursor-2",as_of:"cutoff"};
    return {items:descending.slice(0,25),total:200,has_more:true,next_cursor:"table-cursor",as_of:"cutoff"};
  });
  const task={id:"task",task_code:"T-1",state:"ENDED",metric_code:"OVALITY",device_id:"HY-BY-01",spool_id:"spool",context_snapshot:{spool_code:"线缆1号"},rule_snapshot:{comparison:null},data_environment:"SIMULATED"} as any;
  await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live/>);
  await act(async()=>{await Promise.resolve();});
  expect(container.textContent).not.toContain("米数轴");
  const option=chartMocks.setOption.mock.calls.at(-1)?.[0];
  expect(option.series[0].data).toHaveLength(200);
  expect(option.xAxis[0].type).toBe("time");
  expect(container.querySelector("table")?.textContent).not.toContain("来源米数");
  expect(container.textContent).toContain("第 1 / 8 页 · 共 200 条");
  expect(request.mock.calls.some(([path])=>path.includes("limit=25")&&path.includes("task_id=task"))).toBe(true);
  expect(request.mock.calls.some(([path])=>path.includes("cursor=chart-cursor"))).toBe(true);
  expect(option.dataZoom.some((z:any)=>z.type==='slider')).toBe(true);
  expect(option.series[0].areaStyle).toBeTruthy();
  await click('恢复全局');
  expect(chartMocks.dispatchAction).toHaveBeenCalledWith({type:'dataZoom',start:0,end:100});
});
test("ended task summary uses complete records and focuses the latest server failure", async()=>{
  const api=new ApiClient();
  const samples=[
    {...row("old","10"),value:"2.4",quality_result:"PASS",raw_payload:{...row("old").raw_payload,sample_time:"2026-10-26T00:00:00Z"}},
    {...row("pending","11"),value:"8.8",quality_result:"NOT_EVALUATED",raw_payload:{...row("pending").raw_payload,sample_time:"2026-10-26T00:00:01Z"}},
    {...row("failure","12"),value:"7.6",quality_result:"FAIL",raw_payload:{...row("failure","12").raw_payload,sample_time:"2026-10-26T00:00:02Z"}},
  ] as Measurement[];
  const request=vi.spyOn(api,"request").mockImplementation(async path=>path.includes("limit=100")?{items:samples,total:3,has_more:false,next_cursor:null,as_of:"cutoff"}:path.includes("cursor=")?{items:[samples[1]],total:30,has_more:false,next_cursor:null,as_of:"cutoff"}:{items:[samples[0]],total:30,has_more:true,next_cursor:"table-cursor",as_of:"cutoff"});
  const task={id:"task",task_code:"202610270001",state:"ENDED",metric_code:"OVALITY",device_id:"HY-BY-01",spool_id:"spool",context_snapshot:{spool_code:"线缆1号"},rule_snapshot:{comparison:null},data_environment:"SIMULATED"} as any;
  await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live/>);
  await act(async()=>{await Promise.resolve();});
  const cards=container.querySelectorAll(".review-kpi");
  expect(cards).toHaveLength(4);
  expect(cards[1].querySelector('strong')?.textContent).toBe('30');
  expect(container.querySelector('.review-sampling-line')?.textContent).toContain('有效 3');
  expect(container.querySelector('.review-result-pass strong')?.textContent).toBe('1 条');
  expect(container.querySelector('.review-result-fail strong')?.textContent).toBe('1 条');
  expect(container.querySelector('.review-result-not_evaluated')).toBeNull();expect((container.textContent||'').replace(container.querySelector('.review-data-help')?.textContent||'','')).not.toContain('未判定');
  expect(container.querySelector('.review-latest-failure')?.textContent).toContain('7.60 %');
  expect(container.querySelector('.review-latest-failure')?.textContent).toContain('接收：');
  await click("下一页");
  expect(container.textContent).toContain("第 2 / 2 页");
  expect(cards[1].querySelector('strong')?.textContent).toBe('30');
  expect(container.querySelector('.review-result-fail strong')?.textContent).toBe('1 条');
  await act(async()=>container.querySelector<HTMLButtonElement>('.review-failure-record')!.click());
  expect(document.body.textContent).toContain("原始测量记录");
  expect(document.body.textContent).not.toContain("来源米数：");
  expect(request.mock.calls.some(([path])=>path.includes("limit=100")&&path.includes("task_id=task"))).toBe(true);
});
test("pending records remain separate and an unjudged high value is not shown as a failure",async()=>{
  const api=new ApiClient();
  const pending={...row("pending","22"),value:"8.8",quality_result:"NOT_EVALUATED"} as Measurement;
  const pass={...row("pass","20"),value:"2.4",quality_result:"PASS"} as Measurement;
  vi.spyOn(api,"request").mockImplementation(async path=>path.includes("limit=100")?{items:[pending,pass],total:2,has_more:false,next_cursor:null,as_of:"cutoff"}:{items:[pending],total:2,has_more:true,next_cursor:"table-cursor",as_of:"cutoff"});
  const task={id:"task",task_code:"202610270001",state:"ENDED",metric_code:"OVALITY",device_id:"HY-BY-01",spool_id:"spool",context_snapshot:{spool_code:"线缆1号"},rule_snapshot:{comparison:null},data_environment:"SIMULATED"} as any;
  await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live/>);
  await act(async()=>{await Promise.resolve();});
  expect(container.querySelector('.review-result-not_evaluated')).toBeNull();expect(container.textContent).toContain('未判定，见详情');
  expect(container.querySelector('.review-result-fail strong')?.textContent).toBe('0 条');
  expect(container.querySelector('.review-latest-failure')?.textContent).toContain('无超限记录');
  expect(container.querySelector('.review-range')?.textContent).toContain('8.80 %');
  expect(container.querySelector('.review-latest-failure button')).toBeNull();
});
test("running task chart and breakdown use all records independently of the table page",async()=>{
  const api=new ApiClient();
  vi.spyOn(api,"request").mockImplementation(async path=>path.includes('limit=100')?{items:Array.from({length:40},(_,i)=>row(String(i))),total:40,has_more:false,next_cursor:null,as_of:"cutoff"}:{items:[row("live")],total:40,has_more:true,next_cursor:"table-cursor",as_of:"cutoff"});
  const task={id:"task",task_code:"202610270001",state:"RUNNING",metric_code:"OVALITY",device_id:"HY-BY-01",spool_id:"spool",context_snapshot:{spool_code:"线缆1号"},rule_snapshot:{comparison:null},data_environment:"SIMULATED"} as any;
  await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live/>);
  const cards=container.querySelectorAll(".review-kpi");
  expect(cards[1].textContent).toContain('接收记录总数');
  expect(cards[1].querySelector('strong')?.textContent).toBe('40');
  expect(cards[2].textContent).toContain('本任务完整记录');
  expect(container.querySelector('.review-sampling-line')?.textContent).toContain('有效 40');
  expect(chartMocks.setOption.mock.calls.at(-1)?.[0].series[0].data).toHaveLength(40);
  expect(container.textContent).not.toContain('查看超限记录与图片');
  expect(container.querySelector('.review-object-help')).toBeNull();
  expect(container.querySelector('[role=dialog]')).toBeNull();
});

test.each(['OVALITY','WIRE_GAP','SHIELD_OVERLAP_RATE'])('DET06 %s live full trend survives filter, pause, failed update, resume and task switch',async(metric)=>{
 vi.useFakeTimers();const api=new ApiClient();let count=140,broken=false;
 const request=vi.spyOn(api,'request').mockImplementation(async path=>{
  const q=new URLSearchParams(path.split('?')[1]);const total=q.get('task_id')==='other'?1:count;
  const all=Array.from({length:total},(_,i)=>({...row(String(i+1)),metric_code:metric,raw_payload:{...row(String(i+1)).raw_payload,sample_time:new Date(1700000000000+i*1000).toISOString()}})).reverse();
  if(q.get('limit')==='100'){
   if(broken)throw Error('offline');const offset=Number(q.get('cursor')||0);
   return {items:all.slice(offset,offset+100),total,has_more:offset+100<total,next_cursor:offset+100<total?String(offset+100):null};
  }
  return {items:all.slice(0,25),total,has_more:false,next_cursor:null};
 });
 const task={id:'task',state:'RUNNING',metric_code:metric,context_snapshot:{},rule_snapshot:{comparison:null}} as any;
 await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live/>);
 const size=()=>chartMocks.setOption.mock.calls.at(-1)?.[0].series[0].data.length;
 expect(size()).toBe(140);
 await act(async()=>container.querySelector<HTMLButtonElement>('.filter-fail')!.click());expect(size()).toBe(140);
 count=260;await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});expect(size()).toBe(260);
 await click('暂停自动刷新');count=270;const reads=request.mock.calls.filter(([p])=>p.includes('limit=100')).length;
 await act(async()=>{await vi.advanceTimersByTimeAsync(6000);});expect(size()).toBe(260);expect(request.mock.calls.filter(([p])=>p.includes('limit=100'))).toHaveLength(reads);
 broken=true;await click('继续自动刷新');await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});expect(size()).toBe(260);expect(container.textContent).toContain('显示上次结果');
 broken=false;await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});expect(size()).toBe(270);
 await act(async()=>root.render(<Measurements api={api} data={emptyWorkspace} task={{...task,id:'other'}} params={new URLSearchParams()} live/>));expect(size()).toBe(1);
});
test("an empty spool never falls through to all measurement records", async () => {
  const api=new ApiClient(),request=vi.spyOn(api,"request").mockRejectedValue(new Error("线缆不存在或无权访问"));
  await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams("spool=empty")}/>);
  expect(container.textContent).toContain("线缆不存在或无权访问");
  expect(request).toHaveBeenCalledOnce();expect(String(request.mock.calls[0][0])).toContain("spool_id=empty");
});

test("history display and CSV keep query-time association when the workspace has newer ownership", async () => {
 const api=new ApiClient();const record={...row('3'),business_context:{task_id:'task',task_code:'202610260003',spool_id:'a',spool_code:'查询时盘A',work_order_id:'wa',external_code:'工单A',original_spool_id:'origin',original_work_order_id:'wo',original_spool_code:'创建盘',association_version:'2'}};
 vi.spyOn(api,'request').mockResolvedValue({items:[record],has_more:false,next_cursor:null,as_of:'cutoff'});
 const data={...emptyWorkspace,tasks:[{id:'task',spool_id:'b',task_code:'202610260003',context_snapshot:{spool_code:'创建盘'}}],spools:[{id:'b',spool_code:'后改盘B',work_order_id:'wb'}]} as any;
 await render(<Measurements api={api} data={data} params={new URLSearchParams()}/>);
 expect(container.textContent).toContain('查询时盘A');await click('导出完整筛选CSV');
 const csv=String(vi.mocked(downloadFile).mock.calls[0][1]);expect(csv).toContain('查询时盘A');expect(csv).not.toMatch(/创建盘|后改盘B|工单A|关联盘号/);
 const [header,values]=csv.replace(/^\uFEFF/,'').split('\r\n');
 expect(header).toBe('"采样时间（北京时间）","任务单号","设备","指标","来源米数(m)","当时线速度(m/min)","实测值","单位","标准间隙上限(mm)","数据有效性","判定结论","判定说明","接收时间（北京时间）","查询截止（北京时间）","记录编号"');
 expect(values.split(',')).toHaveLength(15);
 expect(values.split(',')[1]).toBe('"查询时盘A"');
});

test("旧范围链接继续按原范围查询，只提示关联任务数量", async()=>{
 const api=new ApiClient();
 const request=vi.spyOn(api,'request').mockResolvedValue({items:[],has_more:false,scope:{root_id:'a',members:[{id:'a',spool_code:'盘-A'}],task_count:3}});
 await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams('spool=a')}/>);
 expect(request.mock.calls[0][0]).toContain('spool_id=a');
 expect(container.textContent).toContain('3 个关联任务');
 expect(container.textContent).not.toMatch(/主盘|归并|盘-A|个身份/);
});


test("ovality detection removes sheath box and illustration, and drawer shows real 170A-2D two-point axis data without fabrication", async () => {
  const api = new ApiClient();
  const sampleObserved = {
    ...row("s1", "15.0"),
    value: "9.5238095238",
    quality_result: "FAIL",
    raw_payload: {
      ...row("s1", "15.0").raw_payload,
      sample_time: "2026-10-26T00:00:01Z",
      raw: {
        data: {
          algorithm: "sim-legacy-percent-mean.v1",
          observation: {
            diameter_x_mm: "40.000000",
            diameter_y_mm: "44.000000",
            major_axis_mm: "44.000000",
            minor_axis_mm: "40.000000",
            average_diameter_mm: "42.000000",
            ovality_difference_mm: "4.000000",
            axis1_position_pct: 17,
            axis2_position_pct: 26,
            registers: {
              tx_frame_hex: "test-tx",
              rx_frame_hex: "test-rx",
              "0x0200_status_word": "0x0002",
              "0x0201_avg_diameter_001mm": 4200,
              "0x0202_axis1_diameter_001mm": 4000,
              "0x0204_axis2_diameter_001mm": 4400
            }
          }
        }
      }
    } as any
  } as Measurement;
  const sampleScalarOnly = {
    ...row("s2", "30.0"),
    value: "2.0",
    quality_result: "PASS",
    raw_payload: {
      ...row("s2", "30.0").raw_payload,
      sample_time: "2026-10-26T00:00:05Z"
    } as any
  } as Measurement;
  vi.spyOn(api, "request").mockResolvedValue({ items: [sampleObserved, sampleScalarOnly], total: 2, has_more: false, next_cursor: null, as_of: "cutoff" });
  const task = { id: "task", task_code: "202610280001", state: "RUNNING", metric_code: "OVALITY", device_id: "HY-BY-01", spool_id: "spool", context_snapshot: { spool_code: "线缆1号" }, rule_snapshot: { comparison: null }, data_environment: "SIMULATED" } as any;
  await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live />);
  expect(container.querySelector('[data-testid="sheath-thickness-module"]')).toBeNull();
  expect(container.textContent).not.toContain("外护套薄厚检测（最薄点记录 · 平均厚度计算）");
  const detailButtons = [...container.querySelectorAll("button")].filter(b => b.textContent === "详情");
  await act(async () => detailButtons[0].click());
  expect(document.body.textContent).not.toContain("线缆不圆度示意图");
  const drawerCard = document.body.querySelector('[data-testid="ovality-drawer-card"]');
  expect(drawerCard).toBeTruthy();
  expect(drawerCard?.textContent).toContain("双向测径仪观测明细");
  expect(drawerCard?.textContent).not.toMatch(/实报解析|面板状态|Alm\+|Norm|Opmac-170AL2-2D/);
  expect(drawerCard?.textContent).toContain("44 / 40");
  expect(drawerCard?.textContent).toContain("42");
  expect(drawerCard?.textContent).toContain("光束位置偏移 17%");
  expect(drawerCard?.textContent).toContain("光束位置偏移 26%");
  expect(drawerCard?.textContent).not.toMatch(/寄存器|Modbus|TX:|RX:|20[0-5]H|4[123]H/);
  const technical = document.querySelector<HTMLDetailsElement>('.drawer details.ux-technical')!;
  expect(technical.open).toBe(false);
  await act(async () => technical.querySelector('summary')!.click());
  expect(technical.open).toBe(true);
  expect(technical.textContent).toContain("202H X径:4000");
  expect(technical.textContent).toContain("TX: test-tx");
  expect(technical.textContent).toContain("RX: test-rx");
  await act(async () => detailButtons[1].click());
  const scalarCard = document.body.querySelector('[data-testid="ovality-drawer-card"]');
  expect(scalarCard?.textContent).toContain("未记录 X/Y 轴直径");
  expect(scalarCard?.textContent).not.toMatch(/前端|服务端/);
  expect(document.querySelector('.drawer details.ux-technical')?.hasAttribute('open')).toBe(false);
  expect(document.querySelector('.drawer')?.textContent).not.toMatch(/test-tx|test-rx/);
});

test("观测摘要不把未上报的状态、光束位置或缺失轴径显示为实测值", async () => {
  const api = new ApiClient();
  const samples = ["41.0", null].map((x, i) => {
    const sample = row(String(i + 1));
    return { ...sample, raw_payload: { ...sample.raw_payload, raw: { data: { observation: {
      diameter_x_mm: x, diameter_y_mm: "42.0", axis2_position_pct: 0, registers: {},
    } } } } };
  });
  vi.spyOn(api, "request").mockResolvedValue({ items: samples, total: 2, has_more: false, next_cursor: null, as_of: "cutoff" });
  await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams()} />);
  const buttons = [...container.querySelectorAll("button")].filter(b => b.textContent === "详情");
  await act(async () => buttons[0].click());
  const card = () => document.querySelector('[data-testid="ovality-drawer-card"]')!.textContent!;
  expect(card()).toContain("X 轴 · 光束位置未上报");
  expect(card()).toContain("Y 轴 · 光束位置偏移 0%");
  expect(document.querySelector('.drawer details.ux-technical')?.textContent).not.toContain("0x0002");
  await act(async () => buttons[1].click());
  expect(card()).toContain("未记录 X/Y 轴直径");
  expect(card()).not.toContain("NaN");
});


test("measurement filter switch toggles between all records, anomalies (FAIL), and passing records", async () => {
  const api = new ApiClient();
  const passRow = { ...row("r1", "10"), value: "2.1", quality_result: "PASS" } as Measurement;
  const failRow = { ...row("r2", "11"), value: "8.5", quality_result: "FAIL" } as Measurement;
  const requests: string[] = [];
  vi.spyOn(api, "request").mockImplementation(async (path: string) => {
    requests.push(path);
    if (path.includes("limit=100")) return { items: [passRow, failRow], total: 2, has_more: false, next_cursor: null, as_of: "cutoff" };
    if (path.includes("quality=FAIL")) return { items: [failRow], total: 1, has_more: false, next_cursor: null, as_of: "cutoff" };
    if (path.includes("quality=PASS")) return { items: [passRow], total: 1, has_more: false, next_cursor: null, as_of: "cutoff" };
    return { items: [passRow, failRow], total: 2, has_more: false, next_cursor: null, as_of: "cutoff" };
  });
  const task = { id: "task-001", task_code: "202610280018", state: "ENDED", metric_code: "OVALITY", device_id: "HY-BY-01", spool_id: "spool", context_snapshot: { spool_code: "线缆1号" }, rule_snapshot: { comparison: null }, data_environment: "SIMULATED" } as any;
  await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live />);
  await act(async () => { await Promise.resolve(); });

  const filterSwitch = container.querySelector(".review-filter-switch");
  expect(filterSwitch).toBeTruthy();
  const buttons = filterSwitch!.querySelectorAll("button");
  expect(buttons).toHaveLength(3);
  expect(buttons[0].textContent).toBe("全部记录");
  expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
  expect(buttons[1].textContent).toContain("仅超限项");
  expect(buttons[1].textContent).toContain("1");
  expect(buttons[2].textContent).toBe("符合规则");

  // Click 仅超限项
  await act(async () => buttons[1].click());
  expect(requests.some(r => r.includes("task_id=task-001") && r.includes("quality=FAIL"))).toBe(true);
  expect(buttons[1].getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).toContain("已筛选：仅显示超限记录");
  expect(container.querySelectorAll('.review-kpi')[1].querySelector('strong')?.textContent).toBe('2');
  expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(container.querySelector('tbody')?.textContent).toContain('8.5');

  // Click 符合规则
  await act(async () => buttons[2].click());
  expect(requests.some(r => r.includes("task_id=task-001") && r.includes("quality=PASS"))).toBe(true);
  expect(buttons[2].getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).toContain("仅显示符合记录");

  // Click 全部记录
  await act(async () => buttons[0].click());
  expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
});

test("zero failures and failed filter requests are distinct, and receipt totals stay unfiltered", async () => {
  const api=new ApiClient();
  let failRequest=false;
  const pass={...row('pass'),value:'5.1282051282',quality_result:'PASS'} as Measurement;
  const request=vi.spyOn(api,'request').mockImplementation(async path=>{
    if(path.includes('quality=FAIL')) {
      if(failRequest) throw new Error('服务暂不可用');
      return {items:[],total:0,has_more:false,next_cursor:null,as_of:'cutoff'};
    }
    return {items:[pass],total:200,has_more:false,next_cursor:null,as_of:'cutoff'};
  });
  const task={id:'task',task_code:'202610280021',state:'ENDED',metric_code:'OVALITY',device_id:'HY-BY-01',spool_id:'spool',context_snapshot:{},rule_snapshot:{comparison:null},data_environment:'SIMULATED'} as any;
  await render(<Measurements api={api} data={emptyWorkspace} task={task} params={new URLSearchParams()} live/>);
  await act(async()=>container.querySelector<HTMLButtonElement>('.filter-fail')!.click());
  expect(container.textContent).toContain('当前范围没有超限记录');
  expect(container.querySelectorAll('.review-kpi')[1].querySelector('strong')?.textContent).toBe('200');
  expect(request.mock.calls.some(([path])=>path.includes('limit=1&')&&!path.includes('quality='))).toBe(true);
  failRequest=true;
  await click('刷新');
  expect(container.textContent).toContain('查询失败');
  expect(container.textContent).not.toContain('当前范围没有超限记录');
});

test("history drawer deduplicates list fields, opens raw JSON by default, and shows original spool only when re-associated", async () => {
  const api = new ApiClient();
  const normalPass: Measurement = {
    ...row("rec-pass", "5"),
    value: "3.0000000000",
    unit: "mm",
    metric_code: "WIRE_GAP",
    quality_result: "PASS",
    evaluation_reason: "WITHIN_TOLERANCE",
    business_context: {
      task_id: "task-jx",
      task_code: "202611300001",
      spool_id: "sp-1",
      spool_code: "SP-SEG-UKUCM",
      work_order_id: "wo-1",
      external_code: "WO-1",
      original_spool_id: "sp-1",
      original_work_order_id: "wo-1",
      original_spool_code: "SP-SEG-UKUCM",
      association_version: "1",
    },
    raw_payload: {
      ...row("rec-pass", "5").raw_payload,
      sample_time: "2026-11-30T05:48:40.773Z",
      task_id: "task-jx",
      device_id: "HY-JX-01",
    },
  };
  const reassociatedFail: Measurement = {
    ...normalPass,
    id: "rec-reassoc",
    quality_result: "FAIL",
    evaluation_reason: "OUT_OF_TOLERANCE",
    business_context: {
      ...normalPass.business_context!,
      spool_code: "SP-NEW-02",
      original_spool_code: "SP-OLD-01",
      association_version: "2",
    },
  };
  vi.spyOn(api, "request").mockResolvedValue({ items: [normalPass, reassociatedFail], total: 2, has_more: false, next_cursor: null, as_of: "cutoff" });
  const data = {
    ...emptyWorkspace,
    tasks: [{
      id: "task-jx",
      task_code: "202611300001",
      spool_id: "sp-1",
      metric_code: "WIRE_GAP",
      device_id: "HY-JX-01",
      state: "ENDED",
      data_environment: "SIMULATED",
      rule_snapshot: { approval_state: "TEST_ONLY", comparison: { operator: "LE", lower: null, upper: "3" } },
      context_snapshot: { spool_code: "SP-SEG-UKUCM" },
    }],
  } as any;
  await render(<Measurements api={api} data={data} params={new URLSearchParams()} />);
  expect(container.querySelector("tbody")?.textContent).toContain("13:48:40.773");
  expect(container.querySelector("tbody")?.textContent).toContain("3.00 mm");
  const detailButtons = [...container.querySelectorAll("button")].filter(b => b.textContent === "详情");
  await act(async () => detailButtons[0].click());
  const drawer = document.body.querySelector('[role="dialog"]')!;
  expect(drawer.querySelector(".measurement-drawer-title")?.textContent).toContain("3.00 mm");
  expect(drawer.querySelector(".measurement-drawer-title")?.textContent).toContain("13:48:40.773");
  expect(drawer.textContent).toContain("3.0000000000 mm");
  expect(drawer.textContent).toContain("接收时间");
  expect(drawer.textContent).toContain("已存储 · 位置未验证");
  expect(drawer.textContent).toContain("任务冻结限值");
  expect(drawer.textContent).toContain("≤ 3 mm");
  expect(drawer.textContent).not.toContain("设备：");
  expect(drawer.textContent).not.toContain("来源米数：");
  expect(drawer.textContent).not.toContain("符合当前规则 · —");
  expect(drawer.textContent).not.toContain("查询时关联盘号");
  expect(drawer.textContent).not.toContain("创建时盘号");
  expect(drawer.querySelector("details.ux-technical")?.hasAttribute("open")).toBe(false);
  expect(drawer.textContent).toContain("记录编号rec-pass");
  expect(drawer.textContent).not.toContain("记录ID：");

  await act(async () => detailButtons[1].click());
  const drawer2 = document.body.querySelector('[role="dialog"]')!;
  expect(drawer2.textContent).toContain("创建时盘号");
  expect(drawer2.textContent).toContain("SP-OLD-01 · 关联版本 2");
  expect(drawer2.textContent).toContain("判定原因");
  expect(drawer2.textContent).toContain("超出判定界限");
});

test("wire gap live table, defect modal, detail drawer, and CSV export expose meter position and line speed while keeping vendor noise collapsed", async () => {
  vi.mocked(downloadFile).mockClear();
  const api = new ApiClient();
  const gapFail = {
    ...row("gap-fail-1", "18.50"),
    metric_code: "WIRE_GAP",
    value: "3.42",
    unit: "mm",
    quality_result: "FAIL",
    evaluation_reason: "OUT_OF_TOLERANCE",
    raw_payload: {
      ...row("gap-fail-1", "18.50").raw_payload,
      task_id: "task-jx-live",
      device_id: "HY-JX-01",
      position_m: "18.50",
      raw: {
        schema_version: "inspur-gap-http.v1",
        data: {
          vendor_record_json: JSON.stringify({
            id: "8ac810e78f601957018f6020989f0000",
            dataType: "GAP",
            workTableTeam: "admin",
            customerNames: "1",
            seat: 18.5,
            buildWidth: 3.42,
            coreSpeed: 24.6,
            x0: 880,
            y0: 1127,
            x1: 1880,
            y1: 1115,
            horspace: null,
          }),
        },
      },
    } as any,
  } as Measurement;

  vi.spyOn(api, "request").mockResolvedValue({
    items: [gapFail],
    total: 1,
    has_more: false,
    next_cursor: null,
    as_of: "2026-12-08T02:05:00Z",
  });

  const jxTask = {
    id: "task-jx-live",
    task_code: "202612090001",
    spool_id: "sp-jx",
    metric_code: "WIRE_GAP",
    device_id: "HY-JX-01",
    state: "ENDED",
    data_environment: "REAL",
    rule_snapshot: { approval_state: "APPROVED", comparison: { operator: "LE", lower: null, upper: "3" } },
    context_snapshot: { spool_code: "SP-JX-001" },
  } as any;
  const data = { ...emptyWorkspace, tasks: [jxTask] } as any;

  // 1. Live detection view shows 米数位置 column in table and meter position + line speed in drawer
  await render(<Measurements api={api} data={data} task={jxTask} params={new URLSearchParams()} live />);
  await act(async () => { await Promise.resolve(); });
  expect(container.querySelector("table")?.textContent).toContain("米数位置");
  expect(container.querySelector("tbody")?.textContent).toContain("18.5 m");

  const detailBtn = [...container.querySelectorAll("button")].find(b => b.textContent === "详情")!;
  await act(async () => detailBtn.click());
  const drawer = document.body.querySelector('[role="dialog"]')!;
  const metaText = drawer.querySelector(".measurement-drawer-meta")?.textContent || "";
  expect(metaText).toContain("米数位置18.5 m");
  expect(metaText).toContain("当时线速度24.6 m/min");
  expect(metaText).not.toContain("admin");
  expect(metaText).not.toContain("1880");

  // 2. History CSV export includes 当时线速度(m/min) column with 24.6
  await render(<Measurements api={api} data={data} params={new URLSearchParams()} />);
  await click("导出完整筛选CSV");
  const csv = String(vi.mocked(downloadFile).mock.calls[0][1]);
  expect(csv).toContain('"来源米数(m)","当时线速度(m/min)","实测值"');
  expect(csv).toContain('"18.5","24.6","3.42"');
});

const alarmWindow = (id:string) => new URLSearchParams({
  task_id:"task", from:"2026-10-25T23:55:00Z", to:"2026-10-26T00:05:00Z", focus_record_id:id, return_to:"alarms"
});

test("alarm context opens the exact record across cursors, scrolls once and preserves neighbours, paging and export", async () => {
  const api=new ApiClient();
  const first=Array.from({length:25},(_,i)=>row(String(51-i)));
  const second=Array.from({length:25},(_,i)=>row(String(26-i),String(26-i)));
  second[10]={...second[10],quality_result:"PASS"};
  const request=vi.spyOn(api,"request").mockImplementation(async path=>{
    const query=new URLSearchParams(path.split("?")[1]);
    const cursor=query.get("cursor");
    if(query.has("export") && cursor==="second+") {
      return {items:[...second,row("1")],total:51,has_more:false,next_cursor:null,as_of:"cutoff"};
    }
    const items=cursor==="second+"?second:cursor==="third"?[row("1")]:first;
    return {items,total:51,has_more:cursor!=="third",next_cursor:cursor==="third"?null:cursor?"third":"second+",as_of:"cutoff"};
  });
  const scrolled:Element[]=[];
  const original=HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView=function(){scrolled.push(this);};
  try {
    await render(<Measurements api={api} data={emptyWorkspace} params={alarmWindow("15")}/>);
    expect(container.textContent).toContain("第 2 / 3 页 · 共 51 条");
    expect(request).toHaveBeenCalledTimes(2);
    expect(scrolled).toHaveLength(1);
    const target=scrolled[0].closest("tr")!;
    expect(target.textContent).toContain("15 m");
    expect(target.textContent).toContain("本次报警");
    expect(target.previousElementSibling?.textContent).toContain("符合");
    expect(target.nextElementSibling?.textContent).not.toContain("本次报警");
    expect(container.querySelector('a[href="#alarms"]')).toBeTruthy();
    await click("上一页");
    expect(container.textContent).toContain("第 1 / 3 页");
    expect(container.textContent).not.toContain("本次报警");
    await click("下一页");
    expect(container.textContent).toContain("本次报警");
    expect(request).toHaveBeenCalledTimes(2);
    expect(scrolled).toHaveLength(1);
    await click("导出原始JSON");
    const exported=JSON.parse(String(vi.mocked(downloadFile).mock.calls[0][1]));
    expect(exported.records).toHaveLength(51);
    expect(exported.records[0].id).toBe("51");
    expect(request.mock.calls.every(([url])=>url.includes("task_id=task")&&!/alarm_id=|focus_record_id=|quality=/.test(url))).toBe(true);
    await click("符合规则");
    expect(container.textContent).not.toContain("本次报警");
    expect(request.mock.calls.at(-1)![0]).toContain("quality=PASS");
    expect(scrolled).toHaveLength(1);
  } finally {
    if(original) HTMLElement.prototype.scrollIntoView=original;
    else Reflect.deleteProperty(HTMLElement.prototype,"scrollIntoView");
  }
});

test("alarm context never marks another failure at the same time when the selected record is missing",async()=>{
  const api=new ApiClient();
  vi.spyOn(api,"request").mockResolvedValue({items:[row("other")],total:1,has_more:false,next_cursor:null,as_of:"cutoff"});
  await render(<Measurements api={api} data={emptyWorkspace} params={alarmWindow("missing")}/>);
  expect(container.querySelector("tbody")?.textContent).not.toContain("本次报警");
  expect(container.textContent).toContain("当前时段未找到该报警记录");
});

test("dense alarm windows use 100-row cursor reads while keeping 25-row pages and the next signed cursor",async()=>{
  const api=new ApiClient();
  const request=vi.spyOn(api,"request").mockImplementation(async path=>{
    const query=new URLSearchParams(path.split("?")[1]);
    const start=Number(query.get("cursor")||0);
    const end=Math.min(246,start+Number(query.get("limit")));
    return {items:Array.from({length:end-start},(_,i)=>row(String(start+i))),total:246,has_more:end<246,next_cursor:end<246?String(end):null,as_of:"cutoff"};
  });
  await render(<Measurements api={api} data={emptyWorkspace} params={alarmWindow("186")}/>);
  expect(container.textContent).toContain("第 8 / 10 页 · 共 246 条");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(25);
  expect(request).toHaveBeenCalledTimes(3);
  await click("下一页");
  expect(container.textContent).toContain("第 9 / 10 页");
  expect(request).toHaveBeenCalledTimes(3);
  await click("下一页");
  expect(container.textContent).toContain("第 10 / 10 页");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(21);
  expect(request.mock.calls.at(-1)![0]).toContain("cursor=225");
});

test("capped totals still allow alarm location past the displayed count and retain false alarm badges",async()=>{
  const api=new ApiClient();
  vi.spyOn(api,"request").mockImplementation(async path=>{
    const query=new URLSearchParams(path.split("?")[1]);
    const start=Number(query.get("cursor")||0);
    const end=Math.min(10030,start+Number(query.get("limit")));
    const items=Array.from({length:end-start},(_,i)=>({...row(String(start+i)),false_alarm:start+i===10029}));
    return {items,total:10000,total_capped:true,has_more:end<10030,next_cursor:end<10030?String(end):null,as_of:"cutoff"};
  });
  await render(<Measurements api={api} data={emptyWorkspace} params={alarmWindow("10029")}/>);
  expect(container.textContent).toContain("第 402 页 · 超过 10000 条");
  expect(container.querySelector(".alarm-record-marker")?.closest("tr")?.textContent).toContain("已判误报");
});

test("a failed cursor keeps the first history page usable and retry locates the alarm",async()=>{
  const api=new ApiClient();
  const first={items:[row("other")],total:2,has_more:true,next_cursor:"next",as_of:"cutoff"};
  vi.spyOn(api,"request").mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce(first).mockResolvedValueOnce({...first,items:[row("alarm")],has_more:false,next_cursor:null});
  await render(<Measurements api={api} data={emptyWorkspace} params={alarmWindow("alarm")}/>);
  expect(container.querySelector("tbody")?.textContent).toContain("详情");
  expect(container.querySelector("tbody")?.textContent).not.toContain("本次报警");
  await click("重新定位");
  expect(container.querySelector("tbody")?.textContent).toContain("本次报警");
});

test("alarm history and export retain the event scope on every page",async()=>{
  const api=new ApiClient();
  const request=vi.spyOn(api,"request").mockImplementation(async path=>path.includes("cursor=")
    ? {items:[row("1")],total:2,has_more:false,next_cursor:null,as_of:"cutoff"}
    : {items:[row("2")],total:2,has_more:true,next_cursor:"first",as_of:"cutoff"});
  await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams("task_id=task&quality=FAIL&alarm_id=event-1")}/>);
  await click("下一页");
  await click("导出原始JSON");
  const queries=request.mock.calls.map(([path])=>new URLSearchParams(path.split("?")[1]));
  expect(queries.map(q=>q.get("alarm_id"))).toEqual(["event-1","event-1","event-1"]);
  expect(queries.map(q=>q.get("export"))).toEqual([null,null,"1"]);
  expect(queries.at(-1)!.get("limit")).toBe("100");
  expect(container.textContent).toContain("本次报警");
  expect(container.querySelector("details.ux-advanced summary")?.textContent).toBe("高级筛选");
  expect(container.textContent).not.toContain("仅显示超限记录");
  expect(container.textContent).not.toContain("符合规则");
  expect(JSON.parse(String(vi.mocked(downloadFile).mock.calls[0][1])).filters.alarm_id).toBe("event-1");
});

test("export paces cursor reads, honours Retry-After and retries the same cursor exactly once",async()=>{
  vi.useFakeTimers();
  const page=(id:string,next:string|null)=>new Response(JSON.stringify({code:"OK",data:{items:[row(id)],total:3,has_more:!!next,next_cursor:next,as_of:"cutoff"}}));
  const send=vi.fn().mockResolvedValueOnce(page("3","a"))
    .mockResolvedValueOnce(new Response("busy",{status:429,headers:{"Retry-After":"2"}}))
    .mockResolvedValueOnce(page("2","b")).mockResolvedValueOnce(page("1",null));
  await render(<Measurements api={new ApiClient(send)} data={emptyWorkspace} params={new URLSearchParams()}/>);
  await click("导出完整筛选CSV");
  await act(async()=>vi.advanceTimersByTimeAsync(1999).then(()=>{}));
  expect(send).toHaveBeenCalledTimes(2);
  await act(async()=>vi.advanceTimersByTimeAsync(1).then(()=>{}));
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[1][0]).toBe(send.mock.calls[2][0]);
  expect(downloadFile).not.toHaveBeenCalled();
  await act(async()=>vi.advanceTimersByTimeAsync(1000).then(()=>{}));
  expect(send).toHaveBeenCalledTimes(4);
  expect(String(vi.mocked(downloadFile).mock.calls[0][1]).split("\r\n")).toHaveLength(4);
  expect(container.querySelector("table")).toBeTruthy();
});

test("cancel export aborts an outstanding page without hiding the table or saving a file",async()=>{
  const api=new ApiClient();
  let signal:AbortSignal|undefined;
  vi.spyOn(api,"request").mockImplementation(async (path,_body,_headers,s)=>{
    if(!path.includes("cursor="))return {items:[row("1")],total:2,has_more:true,next_cursor:"next"};
    signal=s;
    return new Promise((_,reject)=>s?.addEventListener("abort",()=>reject(Error("cancelled"))));
  });
  await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams()}/>);
  await click("导出原始JSON");
  await click("取消导出");
  expect(signal?.aborted).toBe(true);
  expect(downloadFile).not.toHaveBeenCalled();
  expect(container.querySelector("table")).toBeTruthy();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

test("never download a truncated or duplicated export",async()=>{
  const api=new ApiClient();
  const request=vi.spyOn(api,"request").mockResolvedValueOnce({items:[row("2")],total:2,has_more:true,next_cursor:"a",as_of:"cutoff"});
  await render(<Measurements api={api} data={emptyWorkspace} params={new URLSearchParams()}/>);
  for(const items of [[],[row("2")]]){
    request.mockResolvedValueOnce({items,total:2,has_more:false,next_cursor:null,as_of:"cutoff"});
    await click("导出原始JSON");
    expect(downloadFile).not.toHaveBeenCalled();
    expect(container.querySelector("table")).toBeTruthy();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("导出失败");
  }
});

test("persistent rate limits stop after three retries, then allow manual retry on the same table",async()=>{
  vi.useFakeTimers();
  const next={items:[row("1")],total:2,has_more:false,next_cursor:null,as_of:"cutoff"};
  const busy=()=>new Response("busy",{status:429});
  const send=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({code:"OK",data:{...next,items:[row("2")],has_more:true,next_cursor:"a"}})))
    .mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy()).mockResolvedValueOnce(busy())
    .mockResolvedValueOnce(new Response(JSON.stringify({code:"OK",data:next})));
  await render(<Measurements api={new ApiClient(send)} data={emptyWorkspace} params={new URLSearchParams()}/>);
  await click("导出原始JSON");
  await act(async()=>{await vi.advanceTimersByTimeAsync(60000);});
  expect(send).toHaveBeenCalledTimes(5);
  expect(downloadFile).not.toHaveBeenCalled();
  expect(container.querySelector("table")).toBeTruthy();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("导出失败");
  await click("导出原始JSON");
  expect(send).toHaveBeenCalledTimes(6);
  expect(downloadFile).toHaveBeenCalledOnce();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
