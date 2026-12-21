import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { businessLinkActive, businessNavEntries, navEntries } from "./nav";
import { taskOrderLabel, taskOrderOptions, ApiClient, Commands, emptyWorkspace, type Task, type Workspace } from "../live/api";
import { LivePages } from "../live/LivePages";
import { OdmSource } from "../live/OdmSource";
import { DiscoveryPage, ProductionTasks } from "../live/ProductionPages";
import { TaskSupplementForm, TaskForm, WorkOrderForm } from "../live/TaskForms";

import { Measurements } from "../live/Measurements";
import { SheathDetection } from "../live/SheathDetection";
import * as downloads from "../ui/download";

vi.mock("echarts", () => ({ init: () => ({ setOption: vi.fn(), on: vi.fn(), off: vi.fn(), dispose: vi.fn(), resize: vi.fn(), isDisposed: () => false }) }));

const spec = {
  id: "spec", code: "YJV-35", name: "铜芯电缆", voltage_kv: "35", conductor_area_mm2: "400",
  core_count: 1, shield_structure: "wire", enabled: true
};
const device = {
  id: "JX-01", name: "间隙检测仪", line_id: "line", process_id: "process", model: "JX",
  metric_code: "WIRE_GAP", enabled: true, data_environment: "REAL"
};
const rule = {
  method_id: null, method_version: null, approval_state: "APPROVED",
  comparison: { operator: "LE", lower: null, upper: "3" }
};
const task: Task = {
  id: "task-1", task_code: "T-01", odm_line_id: "  OD-01  ", current_spool_code: "OD-01",
  current_order_code: "OD-01", work_order_id: "wo", spool_id: "sp", specification_id: spec.id,
  metric_code: device.metric_code, process_id: device.process_id, device_id: device.id,
  recipe_version_id: "recipe", planned_length_m: "100", state: "CREATED", version: "1",
  data_environment: "REAL", rule_snapshot: rule, created_at: "2026-01-01T03:00:00Z",
  started_at: null, ended_at: null,
  context_snapshot: { device, specification: spec, spool_code: "OD-01", external_code: "OD-01" }
};
const order = { id: "wo", external_code: "WO-01", specification_id: "spec", specification_ids: ["spec"], created_at: task.created_at };
const spool = { id: "sp", work_order_id: "wo", spool_code: "SP-01", specification_id: "spec", created_at: task.created_at };
function props(tasks: Task[] = []) {
  const api = new ApiClient();
  const data: Workspace = {
    ...emptyWorkspace, tasks,
    catalog: {
      product_specification: [spec], device: [device],
      production_line: [{ id: "line", name: "产线一" }], inspection_process: [{ id: "process", name: "屏蔽" }],
      specification_applicability: [{ specification_id: "spec", process_id: "process", metric_code: "WIRE_GAP" }],
      recipes: [{ id: "recipe", name: "间隙配方", revision: "1", metric_code: "WIRE_GAP", approval_state: "APPROVED", rule_snapshot: rule }]
    }
  };
  const user = { id: "u", username: "u", name: "操作员", factory_id: "f", permissions: ["task:write", "data:read"] };
  return { api, commands: new Commands(api), data, user, refresh: vi.fn(async () => {}), params: new URLSearchParams() };
}

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
async function render(node: ReactNode) {
  await act(async () => root.render(node));
}
function checkBusinessView() {
  expect(host.querySelector('a[href^="#trace"],a[href^="#workorders"]')).toBeNull();
  expect(host.textContent).not.toMatch(/lineId|WIRE_GAP|TEST_ONLY|APPROVED|DISPATCH_NOT_FOUND|CREATED|RUNNING|ENDED|STORED|QUARANTINED|NO_DATA/);
}
function dialog() {
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  const element = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(element.textContent).not.toMatch(/新建工单|登记线缆|新建多盘检测任务|已登记/);
  return element;
}
async function click(label: string) {
  const button = [...dialog().querySelectorAll("button")].find(b => b.textContent === label);
  expect(button?.disabled, label).toBe(false);
  await act(async () => button!.click());
}
async function fill(selector: string, value: string) {
  const el = dialog().querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

test.each([
  ["tasks", "", "检测任务列表"],
  ["workorders", "", "工单管理"],
  ["orders", "id=wo", "工单详情"],
  ["spools", "", "查看线缆"],
  ["plans", "", "批量检测计划"],
  ["tasks", "view=plans", "批量检测计划"],
  ["connections", "view=auto", "设备档案"],
])("铜丝间隙单指标保留查询，移除手工建单和导入入口 #%s?%s", async (route, query, heading) => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  const p = props();
  vi.spyOn(p.api, "request").mockImplementation(async path => {
    if (path === "/work-order-summaries/wo") return { ...order, source_system: "PLATFORM" };
    const items = path.startsWith("/production/spools") ? [{ ...spool, metrics: [] }] : [];
    return { items, total: items.length, page: 1, limit: 20, as_of: task.created_at };
  });
  await render(<LivePages {...p} route={route} params={new URLSearchParams(query)}/>);
  expect(host.textContent).toContain(heading);
  expect(host.textContent).not.toMatch(/手工补录|分配检测任务|登记线缆|新建计划|数据导入配置|检测任务补录|计划长度/);
  expect([...host.querySelectorAll("button")].map(b => b.textContent)).not.toContain("分配任务");
  expect(host.querySelector('input[type="file"]')).toBeNull();
});

test("铜丝间隙旧工单缺失时不能从修改规格退回补录工单", async () => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  const p = props();
  await render(<WorkOrderForm {...p} initialOrder="missing" close={vi.fn()}/>);
  expect(dialog().textContent).not.toContain("补录");
  expect(dialog().querySelector("form")).toBeNull();
  expect(dialog().textContent).toContain("刷新");
});

test("铜丝间隙旧计划可以查看执行项，不能手动生成缺失任务", async () => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  const p = props();
  vi.spyOn(p.api, "request").mockResolvedValue({
    id: "pl", name: "历史计划", items: [{ id: "item", request: task, task: null }]
  });
  await render(<LivePages {...p} route="tasks" params={new URLSearchParams("view=plans&plan=pl")}/>);
  expect(host.textContent).toContain("历史计划");
  expect(host.textContent).toContain("逐盘执行矩阵");
  expect(host.textContent).not.toMatch(/生成此项|重试未生成项|计划长度/);
});

test("铜丝间隙追溯只显示设备上报长度，保留未校准说明", async () => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  const p = props();
  vi.spyOn(p.api, "request").mockResolvedValue({
    root_id: spool.id, members: [spool], tasks: [{ ...task, planned_length_m: "9876", reported_length_m: "123" }],
    measurements: [], as_of: task.created_at,
  });
  await render(<LivePages {...p} route="trace" params={new URLSearchParams("spool=sp")}/>);
  expect(host.textContent).toContain("上报长度");
  expect(host.textContent).toMatch(/123(\.0+)? m（未校准）/);
  expect(host.textContent).not.toMatch(/计划 \/ 上报长度|9876/);
});

test.each(["1250.1234567890", null])("铜丝间隙更正单号时不显示或改写计划长度 %s", async length => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  const p = props([{ ...task, odm_line_id: null, planned_length_m: length }]);
  vi.spyOn(p.api, "request").mockResolvedValue(null);
  const run = vi.spyOn(p.commands, "run").mockResolvedValue({});
  await render(<LivePages {...p} route="task" params={new URLSearchParams("id=task-1")}/>);
  expect(host.textContent).not.toMatch(/计划长度|1250/);
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "完善任务信息")!.click());
  expect(dialog().querySelector('[name="planned_length_m"]')).toBeNull();
  await fill('[name="task_order_no"]', "RW-02");
  await click("保存修改");
  expect(run).toHaveBeenCalledWith("/tasks/task-1:production-info",
    expect.objectContaining({ work_order_code: "RW-02", spool_code: "RW-02", planned_length_m: length }), "1");
});

test("设备已绑定单号且没有可改字段时不展示空编辑入口", async () => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  const p = props([task]);
  vi.spyOn(p.api, "request").mockResolvedValue(null);
  await render(<LivePages {...p} route="task" params={new URLSearchParams("id=task-1")}/>);
  expect(host.textContent).toContain("OD-01");
  expect(host.textContent).not.toMatch(/完善任务信息|计划长度/);
});

test("业务导航合并生产入口，保留原型导航和旧地址高亮", () => {
  const links = businessNavEntries.filter(e => e.type === "link");
  expect(links.filter(e => ["workorders", "tasks", "trace", "plans", "orders", "spools"].includes(e.route)))
    .toEqual([{ type: "link", route: "tasks", label: "检测任务", icon: "task" }]);
  expect(links.map(e => e.label)).toEqual(expect.arrayContaining(["历史数据", "统计与质量报告"]));
  expect(navEntries.map(e => e.type === "link" ? e.route : e.key)).toEqual([
    "dashboard", "monitor", "detection", "workorders", "tasks", "specs", "data", "alarms", "reports", "quality", "device", "system"
  ]);
  for (const route of ["tasks", "task", "workorders", "orders", "trace", "spools", "plans"]) {
    expect(businessLinkActive("tasks", route)).toBe(true);
  }
  expect(businessLinkActive("tasks", "history")).toBe(false);
});

test("主列表按任务单号去重，隐藏规格并显示冻结限值，待确认规格不显示占位限值", async () => {
  const p = props();
  const pending = { ...task, id: "t2", task_code: "T-02", odm_line_id: "OD-02", current_spool_code: "SP-02",
    current_order_code: "WO-02", context_snapshot: { ...task.context_snapshot, specification_pending: { reason_code: "DISPATCH_NOT_FOUND" } } };
  vi.spyOn(p.api, "request").mockResolvedValue({ items: [task, pending], total: 2, waiting: 2, running: 0, ended: 0, spools: 2, page: 1 });
  p.params.set("specification_id", "outdated");
  await render(<ProductionTasks {...p}/>);
  expect(vi.mocked(p.api.request).mock.calls[0][0]).not.toContain("specification_id");
  expect(host.querySelector('[name="specification_id"]')).toBeNull();
  expect(host.querySelector('[name="creation_source"]')).toBeTruthy();
  expect(host.textContent).not.toMatch(/批量计划|2 盘/);
  expect(host.querySelector('input[name="q"]')?.closest("label")?.textContent).toBe("任务单号");
  expect([...host.querySelectorAll("th")].map(th => th.textContent)).toEqual([
    "任务单号", "设备与限值", "执行状态", "通信与采样状态", "采样摘要", "操作"
  ]);
  const [a, b] = host.querySelectorAll("tbody tr");
  expect(a.querySelector("strong")?.textContent).toBe("OD-01");
  expect(a.textContent?.match(/OD-01/g)).toHaveLength(1);
  expect(host.textContent).not.toMatch(/任务编号|T-01|T-02/);
  expect(a.textContent).not.toMatch(/YJV-35|35kV|mm²|1芯/);
  expect(a.textContent).toContain("间隙检测仪（JX-01）");
  expect(a.textContent).toContain("限值：≤ 3 mm");
  expect(b.querySelector("strong")?.textContent).toBe("OD-02");
  expect(b.textContent).toContain("盘号：SP-02");
  expect(b.textContent).toContain("工单：WO-02");
  expect(b.querySelector(".badge.warn")?.textContent).toBe("规格待确认");
  expect(b.textContent).toContain("限值：待确认规格后判定");
  expect(b.textContent).not.toMatch(/YJV-35|≤ 3 mm/);
  checkBusinessView();
});

test("检测选择页保留五列，空白任务单号回退到快照盘号及任务编号", async () => {
  const p = props();
  const fallback = { ...task, odm_line_id: "  ", current_spool_code: null, current_order_code: null };
  vi.spyOn(p.api, "request").mockResolvedValue({ items: [fallback,
    { ...fallback, id: "two", task_code: "T-02", context_snapshot: { ...task.context_snapshot, spool_code: "", external_code: "" } }
  ], total: 2, page: 1 });
  await render(<ProductionTasks {...p} metric="WIRE_GAP"/>);
  expect(host.querySelectorAll("th")).toHaveLength(5);
  expect(host.querySelector("th:nth-child(2)")?.textContent).toBe("设备与限值");
  expect(host.textContent).not.toMatch(/YJV-35|35kV|mm²|1芯/);
  expect([...host.querySelectorAll("td:first-child strong")].map(e => e.textContent)).toEqual(["OD-01", "T-02"]);
  expect(host.textContent?.match(/T-02/g)).toHaveLength(1);
  checkBusinessView();
});

test("不依赖列表全量刷新，补录工单后回填、补录线盘，再提交任务", async () => {
  const p = props(), close = vi.fn();
  const run = vi.spyOn(p.commands, "run").mockResolvedValueOnce(order).mockResolvedValueOnce(spool).mockResolvedValueOnce(task);
  await render(<TaskForm {...p} close={close}/>);
  expect(dialog().querySelector("h2")?.textContent).toBe("手工补录任务");
  expect(dialog().textContent).toContain("请先选择工单");
  expect(dialog().textContent).not.toContain("尚无线缆");
  await click("补录工单");
  expect(dialog().querySelector("h2")?.textContent).toBe("手工补录工单");
  await fill('[name="code"]', order.external_code);
  await act(async () => dialog().querySelector<HTMLButtonElement>(".spec-picker-trigger")!.click());
  await act(async () => dialog().querySelector<HTMLInputElement>(".spec-picker-options input")!.click());
  await click("完成选择");
  await click("确认补录工单");
  expect(run).toHaveBeenNthCalledWith(1, "/work-orders", { external_code: "WO-01", specification_ids: ["spec"] });
  expect(dialog().querySelector<HTMLSelectElement>('select[name="order"]')?.value).toBe(order.id);
  await click("补录线缆");
  expect(dialog().querySelector("h2")?.textContent).toBe("手工补录线缆");
  expect(dialog().querySelector<HTMLSelectElement>('select[name="order"]')?.value).toBe(order.id);
  await fill("textarea", "SP-01\nSP-01");
  await click("补录1盘线缆");
  expect(run).toHaveBeenNthCalledWith(2, "/spools", { work_order_id: "wo", spool_code: "SP-01", specification_id: "spec" });
  expect(dialog().textContent).toContain("SP-01");
  const checks = dialog().querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]');
  expect(checks).toHaveLength(2);
  for (const box of checks) await act(async () => box.click());
  await fill('[name="recipe-JX-01"]', "recipe");
  await fill('[name="length"]', "222");
  await click("补录线缆");
  await click("取消");
  expect(close).not.toHaveBeenCalled();
  await click("补录1个任务");
  expect(run).toHaveBeenNthCalledWith(3, "/tasks", {
    work_order_id: "wo", spool_id: "sp", specification_id: "spec", device_id: "JX-01",
    process_id: "process", metric_code: "WIRE_GAP", recipe_version_id: "recipe", planned_length_m: "222"
  });
  expect(close).toHaveBeenCalledTimes(1);
  expect(p.refresh).toHaveBeenCalledTimes(3);
});

test("多规格工单沿用已选规格，线缆部分失败只重试失败的盘号", async () => {
  const p = props();
  p.data.orders = [{ ...order, specification_ids: ["spec", "another"] }];
  p.data.catalog.product_specification = [spec, { ...spec, id: "another", code: "YJV-110" }];
  const run = vi.spyOn(p.commands, "run")
    .mockResolvedValueOnce({ ...spool, specification_id: "another" })
    .mockRejectedValueOnce(new Error("请重试"))
    .mockResolvedValueOnce({ ...spool, id: "sp2", spool_code: "SP-02", specification_id: "another" });
  await render(<TaskForm {...p} initialOrder="wo" close={vi.fn()}/>);
  await fill("select:not([name])", "another");
  await click("补录线缆");
  expect(dialog().querySelector<HTMLSelectElement>("select:not([name])")?.value).toBe("another");
  await fill("textarea", "SP-01\nSP-02");
  await click("补录2盘线缆");
  expect(dialog().textContent).toContain("已补录");
  await click("重试1个失败盘号");
  expect(run.mock.calls.map(([, body]) => body)).toEqual(["SP-01", "SP-02", "SP-02"].map(spool_code =>
    ({ work_order_id: "wo", spool_code, specification_id: "another" })));
  expect(dialog().textContent).toContain("SP-01");
  expect(dialog().textContent).toContain("SP-02");
  await render(<WorkOrderForm {...p} initialOrder="wo" close={vi.fn()}/>);
  expect(dialog().textContent).toContain("修改订单规格");
  expect(dialog().textContent).toContain("保存规格");
});

test("部分补录后切换工单，返回任务时按本次确认的线盘回填", async () => {
  const p = props();
  p.data.orders = [order, { ...order, id: "wo2", external_code: "WO-02" }];
  const run = vi.spyOn(p.commands, "run")
    .mockResolvedValueOnce(spool).mockRejectedValueOnce(new Error("请重试"))
    .mockResolvedValueOnce({ ...spool, id: "sp2", work_order_id: "wo2" }).mockRejectedValueOnce(new Error("请重试"));
  await render(<TaskForm {...p} initialOrder="wo" close={vi.fn()}/>);
  await click("补录线缆");
  await fill("textarea", "SP-01\nSP-02");
  await click("补录2盘线缆");
  await fill('select[name="order"]', "wo2");
  await click("补录2盘线缆");
  await fill('select[name="order"]', "wo");
  await fill("textarea", "SP-01");
  await click("补录1盘线缆");
  expect(run).toHaveBeenCalledTimes(4);
  expect(dialog().querySelector("h2")?.textContent).toBe("手工补录任务");
  expect(dialog().querySelector<HTMLSelectElement>('select[name="order"]')?.value).toBe("wo");
});

test("综合监控（含旧工作台入口）按北京时间统计结束任务，产线设备表优先显示客户任务单号且不重复", async () => {
  const running = { ...task, state: "RUNNING" };
  const p = props([running, { ...task, id: "ended", state: "ENDED", ended_at: new Date().toISOString() },
    { ...task, id: "no-time", state: "ENDED" }, { ...task, id: "old", state: "ENDED", ended_at: "2000-01-01T12:00:00Z" },
    { ...task, id: "cancelled", state: "CANCELLED", ended_at: new Date().toISOString() }]);
  vi.spyOn(p.api, "request").mockResolvedValue({ as_of: task.created_at, tasks: [running], connections: [] });
  for (const route of ["dashboard", "monitor"] as const) {
    await render(<LivePages {...p} route={route}/>);
    const kpi = host.querySelectorAll(".kpi")[1];
    expect(kpi.textContent).toContain("今日结束任务");
    expect(kpi.querySelector(".kpi-value")?.textContent).toBe("1");
    expect(host.textContent).not.toContain("今日登记线缆");
    expect(host.textContent).toContain("当前任务单");
    expect(host.querySelector('a[href="#task?id=task-1&back=monitor"]')?.textContent).toBe("OD-01");
    expect(host.textContent?.match(/OD-01/g)).toHaveLength(1);
    expect(host.textContent).not.toContain("T-01");
    checkBusinessView();
  }
});

test("任务详情、原盘和更正履历为纯文本，任务单号使用现场术语", async () => {
  const p = props([task]);
  p.data.spools = [spool];
  p.data.orders = [order];
  vi.spyOn(p.api, "request").mockImplementation(async path => {
    if (path.endsWith("/odm-source")) return { line_id: "OD-01", device_id: device.id, created_at: task.created_at };
    if (path.startsWith("/task-details/")) return { transitions: [], measurements: { total: 0 } };
    if (path.startsWith("/task-associations/")) return { task, changes: [{
      before_context: task.context_snapshot, after_context: { ...spool, external_code: "WO-01" },
      request_id: "req", occurred_at: task.created_at, actor_id: "user", reason: "复核后更正"
    }] };
    return null;
  });
  await render(<LivePages {...p} route="task" params={new URLSearchParams("id=task-1")}/>);
  for (const text of ["任务单、判定限值、采样与状态", "任务单号", "创建时原盘", "SP-01", "WO-01", "复核后更正"]) {
    expect(host.textContent).toContain(text);
  }
  checkBusinessView();
  await render(<OdmSource api={p.api} task={task} inline/>);
  expect(host.textContent).toContain("客户任务单号");
  expect(host.textContent).toContain("OD-01");
  checkBusinessView();
  vi.mocked(p.api.request).mockResolvedValue(null);
  await render(<OdmSource api={p.api} task={{ ...task, id: "unbound", odm_line_id: null }}/>);
  expect(host.textContent).toContain("待上报任务单号");
  checkBusinessView();
});

test("单号按设备上报、盘号、工单顺序回退，重名查询项不显示流水号", () => {
  const t = { ...task, odm_line_id: " ", context_snapshot: { ...task.context_snapshot, odm_line_id: " SNAP " } };
  expect(taskOrderLabel(t, { odm_line_id: "CTX" })).toBe("SNAP");
  expect(taskOrderLabel({...task, odm_line_id:null}, { odm_line_id:" CTX " })).toBe("CTX");
  expect(taskOrderLabel({ current_spool_code:"LIVE" }, { spool_code:"CTX" })).toBe("CTX");
  expect(taskOrderLabel({ current_order_code:"WO" }, null, "SP")).toBe("SP");
  expect(taskOrderLabel({ task_code:"T" }, null, "—", "WO")).toBe("WO");
  expect(taskOrderLabel({ id:"12345678-0123-4567-bbbb-cccccccccccc" })).toBe("#12345678…");
  const options = taskOrderOptions([task, {...task,id:"two",task_code:"T-02"}], props().data, true);
  expect(new Set(options.map(o => o.label)).size).toBe(2);
  for (const option of options) {
    expect(option.label).toContain("OD-01 · 2026-01-01 11:00:00");
    expect(option.label).not.toMatch(/T-0|铜丝/);
  }
});

test("快照同号只显示一次，流水号只在默认折叠的排障区域", async () => {
  const p = props([task]);
  vi.spyOn(p.api, "request").mockImplementation(async path =>
    path.startsWith("/task-details/") ? { transitions: [], measurements: { total: 0 } } : { task, changes: [] });
  await render(<LivePages {...p} route="task" params={new URLSearchParams("id=task-1")}/>);
  const grid = host.querySelector(".detail-grid")!;
  expect(grid.firstElementChild?.textContent).toContain("任务单号OD-01");
  expect(grid.textContent?.match(/OD-01/g)).toHaveLength(1);
  expect(grid.textContent).not.toMatch(/任务编号|所属工单|关联线缆盘|T-01/);
  const tech = host.querySelector("details.ux-technical")!;
  expect(tech.hasAttribute("open")).toBe(false);
  expect(tech.textContent).toContain("内部任务流水号：T-01");
  expect(host.textContent?.match(/T-01/g)).toHaveLength(1);
  expect(host.textContent).toContain("已建立检测任务");
});

test("报警事件与轨迹详情用任务单号追溯，盘号与工单号仅在不同时附注", async () => {
  const different = { ...task, id: "task-2", task_code: "T-02", odm_line_id: "OD-02",
    current_spool_code: "SP-02", current_order_code: "WO-02", spool_id: "sp2", work_order_id: "wo2" };
  const p = props([task, different]);
  const alarms = p.data.tasks.map(t => ({
    id: "alarm-" + t.id, task_id: t.id, spool_id: t.spool_id, work_order_id: t.work_order_id,
    metric_code: t.metric_code, device_id: device.id, severity: "WARN", lifecycle: "ACTIVE",
    handling_state: "PENDING", sample_count: 2, peak_value: "3.15", unit: "mm", triggered_at: t.created_at
  }));
  const request = vi.spyOn(p.api, "request").mockImplementation(async path => {
    if (path.startsWith("/alarms?")) return { items: alarms, has_more: false };
    if (path === "/alarms/alarm-task-1") return { ...alarms[0], actions: [] };
    return { items: [], total: 0, has_more: false };
  });
  await render(<LivePages {...p} route="alarms"/>);
  expect(host.querySelector("th:nth-child(4)")?.textContent).toBe("任务单号");
  const [first, second] = host.querySelectorAll("tbody td:nth-child(4)");
  expect(first.textContent).toBe("OD-01");
  expect(first.querySelector('a[href^="#task?id=task-1&back="]')?.textContent).toBe("OD-01");
  expect(second.querySelector("a")?.textContent).toBe("OD-02");
  expect([...second.querySelectorAll(".muted")].map(el => el.textContent)).toEqual(["盘号：SP-02", "工单：WO-02"]);
  expect(host.textContent).not.toMatch(/T-01|T-02|任务编号|盘:|单:|PENDING|ACTIVE|WARN/);
  checkBusinessView();
  const details = [...host.querySelectorAll("button")].find(button => button.textContent === "处理" || button.textContent === "查看")!;
  await act(async () => details.click());
  expect(request).toHaveBeenCalledWith("/alarms/alarm-task-1", undefined, {}, expect.any(AbortSignal));
  const drawer = dialog();
  expect(drawer.textContent?.match(/OD-01/g)).toHaveLength(1);
  expect(drawer.textContent).not.toMatch(/任务编号|T-01|PENDING|ACTIVE|WARN/);
  expect(drawer.querySelector('a[href^="#task?id=task-1&back="]')?.textContent).toBe("OD-01");
  expect(drawer.querySelector('a[href^="#history?task_id=task-1&quality=FAIL"]')?.textContent).toBe("查看超限测点");
  expect(drawer.querySelector('a[href^="#history?task_id=task-1&quality=FAIL"]')?.getAttribute("href")).toContain("&alarm_id=alarm-task-1");
  expect(drawer.querySelector('a[href^="#trace"],a[href^="#workorders"]')).toBeNull();
});

test("超限采样明细按任务单号筛选，目录外任务使用测量业务上下文，保留旧盘号深链", async () => {
  const p = props([task]);
  const row = {
    id: "record", metric_code: device.metric_code, receipt_status: "STORED", quality_result: "FAIL",
    unit: "mm", value: "4", received_at: task.created_at,
    raw_payload: { task_id: task.id, sample_time: task.created_at, device_id: device.id },
    business_context: { task_code: task.task_code, spool_id: spool.id, spool_code: "OD-01", external_code: "OD-01" }
  };
  const other = { ...row, id: "record-2", raw_payload: { ...row.raw_payload, task_id: "archived" },
    business_context: { task_code: "T-03", odm_line_id: "OD-03", spool_code: "SP-03", external_code: "SP-03" } };
  const request = vi.spyOn(p.api, "request").mockResolvedValue({ items: [row, other], total: 2, has_more: false });
  await render(<LivePages {...p} route="alarms" params={new URLSearchParams("tab=raw_fails&spool_id=sp")}/>);
  expect(request.mock.calls.some(([url]) => url.startsWith("/measurements?") && url.includes("spool_id=sp"))).toBe(true);
  const filter = host.querySelector<HTMLSelectElement>('select[name="task_id"]')!;
  expect(filter.closest("label")?.textContent).toContain("任务单号");
  expect(filter.options[0].textContent).toBe("全部任务单");
  expect(filter.options[1].textContent).toContain("OD-01");
  expect(host.querySelector('select[name="spool_id"]')).toBeNull();
  expect(host.querySelector("th:nth-child(2)")?.textContent).toBe("任务单号");
  const [first, second] = host.querySelectorAll("tbody td:nth-child(2)");
  expect(first.textContent).toBe("OD-01");
  expect(first.querySelector('a[href^="#task?id=task-1&back="]')?.textContent).toBe("OD-01");
  expect(second.querySelector('a[href^="#task?id=archived&back="]')?.textContent).toBe("OD-03");
  expect(second.textContent?.match(/SP-03/g)).toHaveLength(1);
  expect(host.textContent).not.toMatch(/T-01|T-03|任务编号|线缆盘号/);
  expect(host.textContent).toContain("已存储");
  checkBusinessView();
});

test("在线汇总和 A4 清单保留任务单号，隐藏产品规格并兼容旧归档", async () => {
  const { planPages, renderPage } = await import("../live/reporting/render");
  const { reportOrderLabel } = await import("../live/reporting/model");
  const charts = await import("../live/AnalyticsCharts");
  vi.spyOn(charts, "AnalyticsChart").mockImplementation(() => <div/>);
  const p = props();
  const presentation = { supplier: "", recipient: "", title: "", details: true, trends: false };
  const totals = { total: 2, valid: 2, passed: 2, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0 };
  const metric = { ...totals, metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1" };
  const snapshot: import("../live/reporting/model").Snapshot = {
    schema: "REP04.1", captured_at: task.created_at, generated_by: "操作员", factory_id: "f",
    scope: { kind: "DAILY", anchor: "2026-01-01", label: "2026-01-01", bucket: "hour", environment: "", order_id: "", from: null, to: null, presentation },
    presentation, totals, metrics: [metric], timeline: [], exceptions: [], trace: { high_watermark: null, last_sample: null },
    orders: [{ ...order, external_code: "OD-01" }, { ...order, id: "wo2" }],
    spools: [{ ...spool, spool_code: "OD-01" }, { ...spool, id: "sp2", work_order_id: "wo2" }],
    tasks: [{ ...task, task_code: "202612130001" }, { ...task, id: "task-2", task_code: "202612130002", spool_id: "sp2",
      work_order_id: "wo2", odm_line_id: "OD-02", current_spool_code: spool.spool_code, current_order_code: order.external_code }],
    taskStats: [task.id, "task-2"].map(task_id => ({ ...metric, task_id, total: 1, valid: 1, passed: 1 }))
  };
  vi.spyOn(p.api, "all").mockResolvedValue(snapshot.orders);
  vi.spyOn(p.api, "request").mockImplementation(async path => path === "/reporting/preview" ? snapshot : { items: [], total: 0 });
  await render(<LivePages {...p} route="reports"/>);
  const table = host.querySelector(".rp-scroll table")!;
  expect(table.querySelector("th")?.textContent).toBe("任务单号");
  const cells = table.querySelectorAll("tbody td:first-child");
  expect(cells[0].textContent).toBe("OD-01");
  expect(cells[1].querySelector("strong")?.textContent).toBe("OD-02");
  expect(cells[1].textContent).toBe("OD-02");
  expect(table.textContent).not.toContain(spool.spool_code);
  expect(table.textContent).not.toContain(order.external_code);
  expect(table.querySelector("a")).toBeNull();
  expect(table.textContent).not.toMatch(/任务编号|20261213000[12]/);

  const drawn: string[] = [];
  const noop = () => {};
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    scale: noop, beginPath: noop, roundRect: noop, fill: noop, stroke: noop, moveTo: noop, lineTo: noop,
    measureText: (s: string) => ({ width: s.length * 5 }), fillText: (s: string) => drawn.push(s)
  } as unknown as CanvasRenderingContext2D);
  const pages = planPages(snapshot);
  const index = pages.findIndex(page => page.type === "tasks");
  renderPage(snapshot, pages[index], index, pages.length);
  expect(drawn).toEqual(expect.arrayContaining(["任务单号", "检测项", "OD-02"]));
  expect(drawn).not.toContain("产品规格");
  expect(drawn).not.toContain(spec.code);
  expect(drawn).not.toContain(spool.spool_code);
  expect(drawn).not.toContain(order.external_code);
  expect(drawn.filter(t => t === "OD-01")).toHaveLength(1);
  expect(drawn.join(" ")).not.toMatch(/任务编号|20261213000[12]/);
  const old = { ...snapshot, task_order: { line_id: "归档单号", specifications: [], specification_pending_tasks: [] } };
  expect(reportOrderLabel(old, { task_code: "202612130001" }, "SP-01")).toBe("归档单号");
  expect(reportOrderLabel(snapshot, { task_code: "202612130001" })).not.toContain("202612130001");
});

const historySample = {
  id: "r-1", metric_code: "WIRE_GAP", value: "2.4", unit: "mm", quality_result: "PASS",
  receipt_status: "STORED", received_at: task.created_at,
  raw_payload: { task_id: task.id, sample_time: task.created_at, data_status: "VALID", device_id: device.id },
  business_context: { task_id: task.id, task_code: task.task_code, odm_line_id: "OD-01", spool_code: "OD-01", external_code: "OD-01", original_spool_code: "OD-01" }
};

async function clickRecordButton(text: string) {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === text);
  expect(button?.disabled, text).toBe(false);
  await act(async () => button!.click());
}

test("检测与回看只显示一次任务单号，旧任务可回读上报单号，保留异名盘号与工单", async () => {
  const p = props([task]);
  const request = vi.spyOn(p.api, "request").mockImplementation(async path => {
    if (path.endsWith("/odm-source")) return { line_id: "OD-02" };
    return path.startsWith("/measurements?") ? { items: [], total: 0 } : null;
  });
  await render(<Measurements {...p} live task={{ ...task, state: "RUNNING" }}/>);
  const header = host.querySelector(".review-context")!;
  expect(header.textContent).not.toMatch(/线缆规格|YJV-35|mm²|芯数/);
  expect(header.querySelector(".review-context-heading strong")?.textContent).toBe("OD-01");
  expect(header.textContent?.match(/OD-01/g)).toHaveLength(1);
  expect(header.textContent).toContain("任务单号");
  expect(header.textContent).not.toMatch(/T-01|当前盘号|工单编号/);
  expect(request.mock.calls.some(([path]) => path.endsWith("/odm-source"))).toBe(false);

  const older = { ...task, id: "earlier", state: "ENDED", odm_line_id: null, current_spool_code: "SP-02", current_order_code: "WO-02" };
  await render(<Measurements {...p} live task={older}/>);
  expect(host.querySelector(".review-context-heading strong")?.textContent).toBe("OD-02");
  const facts = host.querySelector(".review-context-facts")?.textContent;
  expect(facts).toContain("SP-02");
  expect(facts).toContain("WO-02");
  expect(facts).not.toMatch(/OD-02|T-01/);
});

test("历史筛选透传旧盘号范围，列表、抽屉和 CSV 使用查询时任务单号，省去重复盘号", async () => {
  const p = props([task]);
  const download = vi.spyOn(downloads, "downloadFile").mockImplementation(() => {});
  const request = vi.spyOn(p.api, "request").mockResolvedValue({ items: [historySample], total: 1 });
  await render(<Measurements {...p} params={new URLSearchParams("spool=root&task_id=task-1")}/>);
  expect(request.mock.calls[0][0]).toContain("spool_id=root");
  expect(host.querySelector('select[name="spool"],a[href^="#trace"]')).toBeNull();
  const filter = host.querySelector<HTMLSelectElement>('select[name="task_id"]')!;
  expect(filter.closest("label")?.textContent).toContain("任务单号");
  expect(filter.options[0].text).toBe("全部任务单");
  expect(filter.selectedOptions[0].text).toContain("OD-01");
  expect(host.textContent).toContain("当前任务单：OD-01");
  expect(host.querySelectorAll("th")[1].textContent).toBe("任务单号");
  expect(host.querySelector("tbody td:nth-child(2)")?.textContent).toBe("OD-01");
  expect(host.textContent).not.toMatch(/T-01|任务编号/);
  await clickRecordButton("导出完整筛选CSV");
  const csv = download.mock.calls[0][1];
  expect(csv).toContain('"任务单号"');
  expect(csv).not.toMatch(/T-01|任务编号/);
  expect(String(csv).match(/OD-01/g)).toHaveLength(1);
  await clickRecordButton("详情");
  expect(dialog().querySelector('a[href^="#task?id=task-1"]')?.textContent).toBe("任务单 OD-01");
  expect(dialog().textContent).not.toContain("T-01");
  await click("关闭");
  const original = location.href;
  try {
    await clickRecordButton("查询");
    expect(new URLSearchParams(location.hash.split("?")[1]).get("spool")).toBe("root");
  } finally {
    history.replaceState(null, "", original);
  }
});

test("历史页任务未在工作集内时从测量业务上下文读取单号并附异名盘号", async () => {
  const p = props();
  const sample = { ...historySample, business_context: { ...historySample.business_context, spool_code: "SP-02" } };
  vi.spyOn(p.api, "request").mockResolvedValue({ items: [sample], total: 1 });
  await render(<Measurements {...p}/>);
  const cell = host.querySelector("tbody td:nth-child(2)")!;
  expect(cell.querySelector("a")?.textContent).toBe("OD-01");
  expect(cell.textContent).toContain("盘号：SP-02");
  expect(cell.textContent).not.toContain("T-01");
});

test("护套厚度的回看、抽屉和导出文件使用同一任务单号", async () => {
  const p = props();
  const sheath = { ...task, state: "ENDED", metric_code: "SHEATH_THICKNESS" };
  const download = vi.spyOn(downloads, "downloadFile").mockImplementation(() => {});
  vi.spyOn(p.api, "request").mockImplementation(async path => path.startsWith("/measurements?")
    ? { items: [{ ...historySample, metric_code: sheath.metric_code }], total: 1 } : null);
  await render(<SheathDetection api={p.api} task={sheath}/>);
  expect(host.querySelector(".review-context")?.textContent).not.toMatch(/线缆规格|YJV-35|mm²|芯数/);
  expect(host.querySelector(".review-context")?.textContent?.match(/OD-01/g)).toHaveLength(1);
  expect(host.querySelector(".review-context-heading")?.textContent).toContain("任务单号OD-01");
  await clickRecordButton("导出筛选记录 CSV");
  const [filename, csv] = download.mock.calls[0];
  expect(filename).toBe("护套厚度-OD-01.csv");
  expect(csv).toContain('"任务单号"');
  expect(csv).not.toMatch(/T-01|任务编号/);
  expect(String(csv).match(/OD-01/g)).toHaveLength(1);
  await clickRecordButton("详情");
  expect(dialog().textContent).toContain("任务单号：OD-01");
  expect(dialog().textContent?.match(/OD-01/g)).toHaveLength(1);
  expect(dialog().textContent).not.toContain("T-01");
});

test("异步回读的单号与异常图片入口一致，改挂后同号不重复", async () => {
  const older = { ...task, odm_line_id: null, original_spool_id: "previous" };
  const p = props([older]);
  p.data.spools = [{ ...spool, spool_code: "RW-NEW" }];
  vi.spyOn(p.api, "request").mockImplementation(async path => {
    if (path.endsWith("/odm-source")) return { line_id: " RW-NEW " };
    if (path.startsWith("/task-details/")) return { transitions: [], measurements: { total: 8, failed: 2 } };
    return { task: older, changes: [] };
  });
  await render(<LivePages {...p} route="task" params={new URLSearchParams("id=task-1")}/>);
  expect(host.querySelector(".defect-preview-link")?.getAttribute("aria-label")).toBe("查看异常图片：任务单 RW-NEW");
  const grid = host.querySelector(".detail-grid")!;
  expect(grid.textContent?.match(/RW-NEW/g)).toHaveLength(1);
  expect(grid.textContent).not.toContain("创建时原盘");
  const tech = host.querySelector("details.ux-technical")!;
  expect(tech.hasAttribute("open")).toBe(false);
  expect(tech.textContent).toContain("创建时原盘");
  expect(tech.textContent).toContain("OD-01");
});

test("任务列表直接打开单层补录，单规格、单设备和单配方自动就绪", async () => {
  const p = props();
  p.data.catalog.product_specification.push({ ...spec, id: "off", enabled: false }, { ...spec, id: "other" });
  p.data.catalog.device.push({ ...device, id: "off", enabled: false }, { ...device, id: "other", process_id: "another" });
  p.data.catalog.recipes.push({ ...p.data.catalog.recipes[0], id: "disabled", enabled: false });
  vi.spyOn(p.api, "request").mockResolvedValue({ items: [], total: 0, page: 1 });
  const prepare = vi.fn(async () => {});
  const run = vi.spyOn(p.commands, "run").mockResolvedValueOnce({ ...order, external_code: "RW-09" })
    .mockResolvedValueOnce({ ...spool, spool_code: "RW-09" }).mockResolvedValueOnce(task);
  await render(<ProductionTasks {...p} prepareForms={prepare}/>);
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "手工补录任务")!.click());
  const modal = dialog();
  expect(prepare).toHaveBeenCalledOnce();
  expect(modal.querySelector("h2")?.textContent).toBe("手工补录任务");
  expect(modal.textContent).not.toMatch(/工单|线缆|补录0个任务/);
  expect(modal.querySelector("[name=order]")).toBeNull();
  const input = modal.querySelector<HTMLInputElement>("[name=task_order_no]")!;
  expect(input.required).toBe(true);
  expect(input.maxLength).toBe(128);
  expect(input.placeholder).toBe("请输入现场任务单号，如 RW-20261213-09");
  expect(modal.querySelector<HTMLSelectElement>("[name=specification_id]")?.value).toBe("spec");
  expect(modal.querySelectorAll("input[type=checkbox]")).toHaveLength(1);
  expect(modal.querySelector<HTMLInputElement>("input[type=checkbox]")?.checked).toBe(true);
  expect(modal.querySelector<HTMLSelectElement>("[name=recipe-JX-01]")?.value).toBe("recipe");
  expect(modal.querySelector<HTMLInputElement>("[name=planned_length_m]")?.value).toBe("100");
  await fill("[name=task_order_no]", " RW-09 ");
  await click("确认补录");
  expect(run.mock.calls).toEqual([
    ["/work-orders", { external_code: "RW-09", specification_ids: ["spec"] }],
    ["/spools", { work_order_id: "wo", spool_code: "RW-09", specification_id: "spec" }],
    ["/tasks", { work_order_id: "wo", spool_id: "sp", specification_id: "spec", device_id: "JX-01",
      process_id: "process", metric_code: "WIRE_GAP", recipe_version_id: "recipe", planned_length_m: "100" }]
  ]);
  expect(p.refresh).toHaveBeenCalledOnce();
  expect(document.querySelector("[role=dialog]")).toBeNull();
});

test("多设备来源冲突在写入前阻断", async () => {
  const p = props();
  p.data.catalog.device.push({ ...device, id: "JX-02", data_environment: "SIMULATED" });
  const run = vi.spyOn(p.commands, "run");
  await render(<TaskSupplementForm {...p} close={vi.fn()}/>);
  await fill("[name=task_order_no]", "RW-01");
  for (const check of dialog().querySelectorAll<HTMLInputElement>("input[type=checkbox]")) {
    await act(async () => check.click());
  }
  await click("确认补录");
  expect(dialog().textContent).toContain("请分开补录或更换设备");
  expect(run).not.toHaveBeenCalled();
});

test("多设备部分成功，重试只补失败项，刷新失败重试也不重复建任务", async () => {
  const p = props(), close = vi.fn();
  p.data.catalog.device.push({ ...device, id: "JX-02" });
  const run = vi.spyOn(p.commands, "run").mockResolvedValueOnce(order).mockResolvedValueOnce({ ...spool, spool_code: "WO-01" })
    .mockResolvedValueOnce(task).mockRejectedValueOnce(Error("设备暂不可用")).mockResolvedValueOnce({ ...task, id: "t2" });
  p.refresh.mockRejectedValueOnce(Error("列表读取失败"));
  await render(<TaskSupplementForm {...p} close={close}/>);
  await fill("[name=task_order_no]", "WO-01");
  for (const check of dialog().querySelectorAll<HTMLInputElement>("input[type=checkbox]")) {
    expect(check.checked).toBe(false);
    await act(async () => check.click());
  }
  await click("确认补录");
  expect(dialog().textContent).toContain("设备暂不可用");
  expect(dialog().querySelectorAll("input:enabled, select:enabled")).toHaveLength(0);
  expect(close).not.toHaveBeenCalled();
  await click("确认补录");
  expect(dialog().textContent).toContain("列表读取失败");
  await click("确认补录");
  expect(run.mock.calls.map(([path]) => path)).toEqual(["/work-orders", "/spools", "/tasks", "/tasks", "/tasks"]);
  expect(run.mock.calls[4][1]).toEqual(run.mock.calls[3][1]);
  expect(run.mock.calls[4][1]).toMatchObject({ device_id: "JX-02" });
  expect(p.refresh).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
});

test("同号异规格保留已有规格，重试复用扩展结果与派生编号", async () => {
  const p = props(), close = vi.fn();
  p.data.orders = [{ ...order, specification_ids: ["old"] }];
  p.data.spools = [{ ...spool, specification_id: "old", spool_code: order.external_code }];
  const run = vi.spyOn(p.commands, "run").mockResolvedValueOnce({ ...order, specification_ids: ["old", spec.id] })
    .mockRejectedValueOnce(Error("保存失败")).mockResolvedValueOnce({ ...spool, id: "other", spool_code: "WO-01-YJV-35" })
    .mockResolvedValueOnce(task);
  await render(<TaskSupplementForm {...p} close={close}/>);
  await fill("[name=task_order_no]", order.external_code);
  await click("确认补录");
  expect(dialog().textContent).toContain("保存失败");
  await click("确认补录");
  expect(run.mock.calls.map(c => c[0])).toEqual(["/work-orders/wo/specifications", "/spools", "/spools", "/tasks"]);
  expect(run.mock.calls[0][1]).toEqual({ specification_ids: ["old", spec.id] });
  expect(run.mock.calls[1][1]).toEqual({ work_order_id: "wo", spool_code: "WO-01-YJV-35", specification_id: "spec" });
  expect(run.mock.calls[3][1]).toMatchObject({ spool_id: "other" });
  expect(close).toHaveBeenCalledOnce();
});

test("仅复用未归并的同规格主盘，校验单号和配方后才写入", async () => {
  const p = props();
  p.data.orders = [order];
  p.data.spools = [{ ...spool, spool_code: order.external_code, canonical_spool_id: "root" },
    { ...spool, id: "active", spool_code: "WO-01-YJV-35" }];
  p.data.catalog.recipes.push({ ...p.data.catalog.recipes[0], id: "another", name: "备选配方" });
  const run = vi.spyOn(p.commands, "run").mockResolvedValue(task);
  await render(<TaskSupplementForm {...p} close={vi.fn()}/>);
  await fill("[name=task_order_no]", "   ");
  await fill("[name=recipe-JX-01]", "another");
  expect(dialog().querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
  expect(run).not.toHaveBeenCalled();
  await fill("[name=task_order_no]", order.external_code);
  await fill("[name=planned_length_m]", "0");
  expect(dialog().querySelector<HTMLInputElement>("[name=planned_length_m]")!.checkValidity()).toBe(false);
  await fill("[name=planned_length_m]", "125.5");
  await click("确认补录");
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0][1]).toMatchObject({ spool_id: "active", recipe_version_id: "another", planned_length_m: "125.5" });
});

test("切换规格清除旧选择，双测径一次提交两种配方", async () => {
  vi.stubEnv("VITE_ENABLED_METRICS", "ALL");
  try {
    const p = props(), second = { ...spec, id: "dual", code: "DP" };
    p.data.catalog.product_specification.push(second);
    p.data.catalog.specification_applicability.push({ specification_id: "dual", process_id: "process", metric_code: "OVALITY" });
    p.data.catalog.device.push({ ...device, id: "D1", metric_code: "OVALITY" });
    p.data.catalog.recipes.push(...["OVALITY", "SHEATH_THICKNESS"].map(metric_code => ({
      ...p.data.catalog.recipes[0], metric_code, id: metric_code, specification_ids: ["dual"]
    })));
    const run = vi.spyOn(p.commands, "run").mockResolvedValueOnce({ ...order, specification_ids: ["dual"] })
      .mockResolvedValueOnce({ ...spool, specification_id: "dual" }).mockResolvedValueOnce(task);
    await render(<TaskSupplementForm {...p} close={vi.fn()}/>);
    expect(dialog().querySelector<HTMLSelectElement>("[name=specification_id]")!.value).toBe("");
    await fill("[name=task_order_no]", "WO-01");
    await fill("[name=specification_id]", spec.id);
    expect(dialog().querySelector("[name=recipe-JX-01]")).not.toBeNull();
    await fill("[name=specification_id]", second.id);
    expect(dialog().querySelector("[name=recipe-JX-01]")).toBeNull();
    expect(dialog().textContent).toContain("护套");
    await click("确认补录");
    expect(run.mock.calls[2][1]).toMatchObject({ recipe_version_id: "OVALITY", sheath_recipe_version_id: "SHEATH_THICKNESS", device_id: "D1" });
  } finally { vi.unstubAllEnvs(); }
});

test("自动发现只解释任务单匹配和规格待确认", async () => {
  const p = props();
  vi.spyOn(p.api, "request").mockResolvedValue([]);
  await render(<DiscoveryPage {...p}/>);
  expect(host.textContent).toContain("设备上报任务单号后自动建任务，按派工表匹配规格。");
  expect(host.textContent).toContain("仅记录数值不作合格判定");
  expect(host.textContent).not.toMatch(/临时盘|进出料信号/);
});
