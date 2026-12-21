import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, emptyWorkspace, type Person, type Task, type TaskActivity } from "../live/api";
import { ActivityStatus, TaskExecutionStatus } from "../live/ActivityStatus";
import { TaskProcess } from "../live/ProductionPages";
import { ReportingReports } from "../live/reporting/ReportingPages";
import { conclusion, lineIdTooLong, LINE_ID_MAX, type Snapshot } from "../live/reporting/model";

vi.mock("../live/AnalyticsCharts", () => ({
  AnalyticsChart: ({ label }: { label: string }) => <div data-chart={label}>{label}</div>,
}));
vi.mock("../live/reporting/render", () => ({
  loadReportAssets: () => Promise.resolve(),
  planPages: () => [{ type: "summary", title: "线缆质量检测报告" }],
  renderPage: () => document.createElement("div"),
  exportReport: () => Promise.resolve(),
}));

const totals = (passed: number, failed = 0, unevaluated = 0, invalid = 0) => ({
  total: passed + failed + unevaluated + invalid, valid: passed + failed + unevaluated, passed, failed, invalid, unevaluated, quarantined: 0,
});
const base: Snapshot = {
  schema: "REP04.1",
  captured_at: "2026-12-20T08:00:00Z",
  generated_by: "admin",
  factory_id: "F1",
  scope: { kind: "TASK_ORDER", anchor: "", order_id: "", line_id: "R5-B-001", environment: "", from: null, to: null, label: "任务单 R5-B-001 · 全周期", bucket: "interval", presentation: { supplier: "", recipient: "", title: "", trends: true, details: true } },
  presentation: { supplier: "", recipient: "", title: "", trends: true, details: true },
  totals: totals(8),
  orders: [{ id: "o1", external_code: "R5-B-001" }],
  spools: [{ id: "s1", spool_code: "R5-B-001", work_order_id: "o1" }],
  tasks: [{ id: "t1", task_code: "202612200001", spool_id: "s1", metric_code: "WIRE_GAP", state: "ENDED", odm_line_id: "R5-B-001" }],
  metrics: [], taskStats: [], timeline: [], exceptions: [],
  trace: { high_watermark: "8", last_sample: "2026-12-20T02:00:00Z" },
} as unknown as Snapshot;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  window.matchMedia = (() => ({ matches: false, media: "", onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("TASKNO03 报告结论一事一说", () => {
  it("全部符合时只说一遍，不再接“符合率 100.00%”", () => {
    expect(conclusion(base)).toBe("共 8 条记录（1 个任务单）。全部符合。");
  });

  it("有未判定时说清已判定几条、未判定几条", () => {
    expect(conclusion({ ...base, totals: totals(8, 0, 2) })).toBe("共 10 条记录（1 个任务单）。已判定 8 条，全部符合。未判定 2 条。");
    expect(conclusion({ ...base, totals: totals(8, 0, 1, 1) })).toBe("共 10 条记录（1 个任务单）。已判定 8 条，全部符合。未判定 2 条。");
  });

  it("有超限、全部未判定、无记录三种写法不变", () => {
    expect(conclusion({ ...base, totals: totals(7, 3) })).toBe("共 10 条记录（1 个任务单）。超限 3 条，需复核。符合率 70.00%（按已判定 10 条计）。");
    expect(conclusion({ ...base, totals: totals(7, 3), alarm_review: { failed: 3, pending: 1, by: { FALSE_ALARM: 2 } } } as Snapshot)).toBe("共 10 条记录（1 个任务单）。超限 3 条：误报 2 条，待处理 1 条。符合率 70.00%（按已判定 10 条计）。");
    expect(conclusion({ ...base, totals: totals(6, 2, 2) })).toBe("共 10 条记录（1 个任务单）。超限 2 条，需复核。未判定 2 条。符合率 75.00%（按已判定 8 条计）。");
    expect(conclusion({ ...base, totals: totals(0, 0, 5) })).toBe("共 5 条记录（1 个任务单）。均未判定，不计算符合率。");
    expect(conclusion({ ...base, totals: totals(0) })).toBe("无检测记录。");
  });

  it("在线统计视图里的结论同样只说一遍", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path === "/reporting/preview") return base;
      if (path.startsWith("/reporting/reports?")) return { items: [], total: 0 };
      throw Error(path);
    });
    const user: Person = { id: "u1", username: "quality", name: "质量员", factory_id: "F1", permissions: ["data:read", "reports:read", "reports:write"] };
    await act(async () => root.render(<ReportingReports api={api} user={user} data={emptyWorkspace} params={new URLSearchParams("kind=TASK_ORDER&line_id=R5-B-001")} />));
    await act(async () => {});
    const text = host.querySelector(".rp-conclusion p")?.textContent || host.textContent || "";
    expect(text).toContain("共 8 条记录（1 个任务单）。全部符合。");
    expect(host.textContent).not.toContain("全部符合。符合率");
    // 符合率仍在指标卡里，只是不在结论句里重复。
    expect(host.textContent).toContain("已判定符合率");
    expect(host.textContent).toContain("100.00%");
  });
});

describe("TASKNO03 任务单报：任务单号超过 128 个字要提示，不悄悄截掉", () => {
  const user: Person = { id: "u1", username: "quality", name: "质量员", factory_id: "F1", permissions: ["data:read", "reports:read", "reports:write"] };
  const type = async (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  async function open(query = "kind=TASK_ORDER") {
    const api = new ApiClient();
    const request = vi.spyOn(api, "request").mockImplementation(async (path, body) => {
      if (path === "/reporting/preview") return { ...base, scope: { ...base.scope, ...(body as object) } };
      if (path.startsWith("/reporting/reports?")) return { items: [], total: 0 };
      throw Error(path);
    });
    await act(async () => root.render(<ReportingReports api={api} user={user} data={emptyWorkspace} params={new URLSearchParams(query)} />));
    await act(async () => {});
    const input = host.querySelector<HTMLInputElement>('input[aria-label="任务单号"]')!;
    const button = () => [...host.querySelectorAll("button")].find(b => b.textContent === "查询统计")!;
    const previews = () => request.mock.calls.filter(([p]) => p === "/reporting/preview");
    return { input, button, previews };
  }

  it("规则：去掉首尾空格后超过 128 个字才算超长，只管任务单报", () => {
    expect(LINE_ID_MAX).toBe(128);
    expect(lineIdTooLong({ kind: "TASK_ORDER", line_id: "A".repeat(128) })).toBe(false);
    expect(lineIdTooLong({ kind: "TASK_ORDER", line_id: "  " + "A".repeat(128) + "  " })).toBe(false);
    expect(lineIdTooLong({ kind: "TASK_ORDER", line_id: "A".repeat(129) })).toBe(true);
    expect(lineIdTooLong({ kind: "DAILY", line_id: "A".repeat(129) })).toBe(false);
    expect(lineIdTooLong({ kind: "TASK_ORDER", line_id: "" })).toBe(false);
  });

  it("输入 129 个字：原样留在框里，提示字数，查询按钮不可点，也不会发出查询", async () => {
    const { input, button, previews } = await open();
    expect(input.hasAttribute("maxlength")).toBe(false);
    const long = "R5-LONG-" + "9".repeat(121);
    expect(long).toHaveLength(129);
    await type(input, long);
    expect(input.value).toBe(long);
    const hint = host.querySelector('.rp-controls [role="alert"]');
    expect(hint?.textContent).toBe("任务单号最多 128 个字，现在 129 个，请核对。");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).not.toContain("汇总该单号在各设备的检测");
    expect(host.textContent).not.toContain("范围已改");
    expect(button().disabled).toBe(true);
    await act(async () => { button().click(); });
    expect(previews()).toHaveLength(0);
  });

  it("删到 128 个字：提示消失，可以查询，查的是完整的 128 个字", async () => {
    const { input, button, previews } = await open();
    const long = "R5-LONG-" + "9".repeat(121);
    await type(input, long);
    expect(button().disabled).toBe(true);
    const exact = long.slice(0, 128);
    await type(input, exact);
    expect(host.querySelector('.rp-controls [role="alert"]')).toBeNull();
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(host.textContent).toContain("汇总该单号在各设备的检测");
    expect(button().disabled).toBe(false);
    await act(async () => { button().click(); });
    await act(async () => {});
    expect(previews()).toHaveLength(1);
    expect((previews()[0][1] as { line_id: string }).line_id).toBe(exact);
  });

  it("超长提示是红色：不能被报告页小字的灰色盖住", () => {
    // 提示是 <small class="rp-bad">；`.rp small`（灰）比单独的 `.rp-bad`（红）更具体，需要一条更具体的红色规则。
    const css = readFileSync(resolve(__dirname, "../live/reporting/reporting.css"), "utf8");
    expect(css).toContain(".rp small{color:#8296ae;font-size:12px}");
    expect(css).toContain(".rp small.rp-bad{color:#d5465e}");
  });

  it("从链接带进来的超长任务单号不会自动查询", async () => {
    const { input, button, previews } = await open("kind=TASK_ORDER&line_id=" + "Z".repeat(130));
    expect(input.value).toHaveLength(130);
    expect(host.querySelector('.rp-controls [role="alert"]')?.textContent).toBe("任务单号最多 128 个字，现在 130 个，请核对。");
    expect(button().disabled).toBe(true);
    expect(previews()).toHaveLength(0);
  });
});

describe("TASKNO03 任务状态时间线不出现“待开始 → 待开始”", () => {
  const task = {
    id: "t1", task_code: "202612200001", state: "ENDED", version: "3", metric_code: "WIRE_GAP", device_id: "HY-JX-01",
    creation_source: "AUTO", created_at: "2026-12-20T09:15:48.434Z", data_environment: "SIMULATED",
    rule_snapshot: { method_id: "device-process-width", comparison: { operator: "LE", lower: null, upper: "3" } },
    context_snapshot: { odm_line_id: "R5-A-001", odm_auto_discovered: true },
  } as unknown as Task;
  const transitions = [
    { from_state: null, to_state: "CREATED", reason: "按设备上报任务单号自动建任务（跟随设备标准间隙判定）", occurred_at: "2026-12-20T09:15:48.434Z", actor_id: "device:HY-JX-01", actor_name: null },
    { from_state: "CREATED", to_state: "RUNNING", reason: "", occurred_at: "2026-12-20T09:15:48.434Z", actor_id: "device:HY-JX-01", actor_name: null },
    { from_state: "RUNNING", to_state: "ENDED", reason: "设备切换新生产单号（R5-B-001）自动收尾", occurred_at: "2026-12-20T09:18:43.811Z", actor_id: "device:HY-JX-01", actor_name: null },
  ];
  const details = (rows: unknown[]) => ({ plan: null, encounter: null, transitions: rows, measurements: { total: 10, valid: 10, invalid: 0, failed: 3, unevaluated: 0, quarantined: 0, latest_sample_at: "2026-12-20T09:18:40Z", minimum: "2.5", maximum: "3.6", unit: "mm" } });
  async function show(rows: unknown[], t: Task = task) {
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.startsWith("/task-details/")) return details(rows);
      return { items: [], has_more: false, next_cursor: null };
    });
    await act(async () => root.render(<TaskProcess api={api} task={t} />));
    await act(async () => {});
    return [...host.querySelectorAll(".alarm-timeline .timeline-item")];
  }

  it("自动建任务的那条记录不再单独列一行，创建只出现一次", async () => {
    const items = await show(transitions);
    const flows = items.map(i => i.querySelector(".timeline-flow")?.textContent?.replace(/\s+/g, "") || "");
    expect(flows).toEqual(["初始状态：待开始", "状态流转：待开始→任务运行中", "状态流转：任务运行中→已结束"]);
    expect(host.textContent).not.toMatch(/待开始\s*→\s*待开始/);
    expect(items[0].textContent).toContain("任务创建");
    expect(items[2].textContent).toContain("设备切换新生产单号（R5-B-001）自动收尾");
  });

  it("重复写入的同状态记录（任务运行中 → 任务运行中）同样不列", async () => {
    const items = await show([...transitions.slice(0, 2), { ...transitions[1], from_state: "RUNNING", to_state: "RUNNING" }, transitions[2]]);
    expect(items).toHaveLength(3);
    expect(host.textContent).not.toMatch(/任务运行中\s*→\s*任务运行中/);
  });

  it("只有创建记录的待开始任务：创建那一行直接连到“当前待办”", async () => {
    const items = await show(transitions.slice(0, 1), { ...task, state: "CREATED", version: "1" } as Task);
    expect(items[0].className).toContain("leads-to-pending");
    expect(items.filter(i => i.className.includes("is-occurred"))).toHaveLength(1);
    expect(host.textContent).not.toMatch(/状态流转：\s*待开始\s*→\s*待开始/);
  });

  it("运行中的任务：最后一条真实流转连到“当前待办”", async () => {
    const items = await show(transitions.slice(0, 2), { ...task, state: "RUNNING", version: "2" } as Task);
    const occurred = items.filter(i => i.className.includes("is-occurred"));
    expect(occurred).toHaveLength(2);
    expect(occurred[0].className).not.toContain("leads-to-pending");
    expect(occurred[1].className).toContain("leads-to-pending");
  });
});

describe("TASKNO03 补传数据只用一个说法", () => {
  const activity = (patch: Partial<TaskActivity>): TaskActivity => ({
    as_of: "2026-12-20T09:20:00Z", observation_seconds: 30, task_state: "RUNNING", communication: "ONLINE", last_heartbeat_at: "2026-12-20T09:19:58Z",
    sampling: "RECENT_DATA", received_age_seconds: 2, sample_age_seconds: 3,
    latest: { record_id: "r1", received_at: "2026-12-20T09:19:58.123456Z", sample_time: "2026-12-20T09:19:57Z", value: "2.5", unit: "mm", data_status: "VALID", receipt_status: "STORED", quality_result: "PASS" },
    ...patch,
  } as TaskActivity);

  it("补传时两个状态标签用同一个词，不再出现“迟到数据”", async () => {
    const a = activity({ sampling: "DELAYED_DATA", received_age_seconds: 1, sample_age_seconds: 600 });
    await act(async () => root.render(<><TaskExecutionStatus state="RUNNING" activity={a} /><ActivityStatus activity={a} /></>));
    expect(host.querySelector(".collection-status")?.textContent).toContain("接收补传数据");
    expect(host.querySelector(".b3r4-sampling-pill")?.textContent).toBe("接收补传数据");
    expect(host.textContent).not.toContain("迟到");
  });

  it("正常进数据时不显示补传", async () => {
    const a = activity({});
    await act(async () => root.render(<><TaskExecutionStatus state="RUNNING" activity={a} /><ActivityStatus activity={a} /></>));
    expect(host.querySelector(".collection-status")?.textContent).toContain("采集中");
    expect(host.querySelector(".b3r4-sampling-pill")?.textContent).toBe("近期收到数据");
    expect(host.textContent).not.toContain("补传");
  });
});

describe("TASKNO03 任务单报下面不留别的报告的数字", () => {
  const user: Person = { id: "u1", username: "quality", name: "质量员", factory_id: "F1", permissions: ["data:read", "reports:read", "reports:write"] };
  const daily = { ...base, totals: totals(41, 5), scope: { ...base.scope, kind: "DAILY", line_id: "", label: "2026-12-20" } } as unknown as Snapshot;
  const type = async (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const kindTab = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".rp-tabs button")].find(b => b.textContent === label)!;
  const lineInput = () => host.querySelector<HTMLInputElement>('input[aria-label="任务单号"]')!;
  const queryButton = () => [...host.querySelectorAll("button")].find(b => b.textContent === "查询统计")!;
  const click = async (b: HTMLButtonElement) => { await act(async () => { b.click(); }); await act(async () => {}); };
  /** 打开报告页：先自动出当天日报（46 条），再点“任务单报”。 */
  async function openTaskTabAfterDaily() {
    const api = new ApiClient();
    const request = vi.spyOn(api, "request").mockImplementation(async (path, body) => {
      if (path === "/reporting/preview") {
        const scope = body as { kind: string; line_id?: string };
        if (scope.kind !== "TASK_ORDER") return { ...daily, scope: { ...daily.scope, ...scope } };
        if (scope.line_id === "NO-SUCH-001") throw Error("未找到该任务单号的检测任务");
        return { ...base, scope: { ...base.scope, ...scope } };
      }
      if (path.startsWith("/reporting/reports?")) return { items: [], total: 0 };
      throw Error(path);
    });
    await act(async () => root.render(<ReportingReports api={api} user={user} data={emptyWorkspace} params={new URLSearchParams("")} />));
    await act(async () => {});
    expect(host.querySelector(".rp-kpis")).not.toBeNull();
    expect(host.textContent).toContain("共 46 条记录");
    await click(kindTab("任务单报"));
    return { previews: () => request.mock.calls.filter(([p]) => p === "/reporting/preview") };
  }

  it("看过日报再点任务单报、还没填任务单号：日报的数字不留在页面上，只提示请填写任务单号", async () => {
    const { previews } = await openTaskTabAfterDaily();
    expect(host.querySelector(".rp-kpis")).toBeNull();
    expect(host.textContent).not.toContain("共 46 条记录");
    expect([...host.querySelectorAll(".rp-notice")].map(p => p.textContent)).toEqual(["请填写任务单号。"]);
    expect(queryButton().disabled).toBe(true);
    expect(previews()).toHaveLength(1);
  });

  it("填了任务单号还没查：仍不显示日报的数字，提示点查询统计；查完显示这个任务单的结果", async () => {
    const { previews } = await openTaskTabAfterDaily();
    await type(lineInput(), "R5-B-001");
    expect(host.querySelector(".rp-kpis")).toBeNull();
    expect([...host.querySelectorAll(".rp-notice")].map(p => p.textContent)).toEqual(["范围已改，请点“查询统计”。"]);
    expect(queryButton().disabled).toBe(false);
    await click(queryButton());
    expect(previews()).toHaveLength(2);
    expect(host.querySelector(".rp-conclusion p")?.textContent).toBe("共 8 条记录（1 个任务单）。全部符合。");
    expect(host.querySelectorAll(".rp-notice")).toHaveLength(0);
  });

  it("看完任务单报把任务单号清空：结果收起，只提示请填写任务单号；改成别的任务单号时沿用原来的提示", async () => {
    await openTaskTabAfterDaily();
    await type(lineInput(), "R5-B-001");
    await click(queryButton());
    expect(host.querySelector(".rp-kpis")).not.toBeNull();
    await type(lineInput(), "");
    expect(host.querySelector(".rp-kpis")).toBeNull();
    expect([...host.querySelectorAll(".rp-notice")].map(p => p.textContent)).toEqual(["请填写任务单号。"]);
    await type(lineInput(), "R5-B-002");
    expect(host.querySelector(".rp-kpis")).not.toBeNull();
    expect([...host.querySelectorAll(".rp-notice")].map(p => p.textContent)).toEqual(["范围已改，请点“查询统计”。"]);
  });

  it("任务单号超过 128 个字时同样不留日报的数字", async () => {
    await openTaskTabAfterDaily();
    await type(lineInput(), "R5-LONG-" + "9".repeat(121));
    expect(host.querySelector(".rp-kpis")).toBeNull();
    expect(host.querySelector('.rp-controls [role="alert"]')?.textContent).toBe("任务单号最多 128 个字，现在 129 个，请核对。");
    expect(host.querySelectorAll(".rp-notice")).toHaveLength(0);
  });

  it("从任务单报点回日报：日报的数字还在，照旧提示点查询统计", async () => {
    await openTaskTabAfterDaily();
    await click(kindTab("日报"));
    expect(host.querySelector(".rp-kpis")).not.toBeNull();
    expect(host.textContent).toContain("共 46 条记录");
    expect([...host.querySelectorAll(".rp-notice")].map(p => p.textContent)).toEqual(["范围已改，请点“查询统计”。"]);
  });

  it("查不到任务单号：只提示未找到，下面不再多一句“范围已改”；再改任务单号才提示", async () => {
    await openTaskTabAfterDaily();
    await type(lineInput(), "NO-SUCH-001");
    await click(queryButton());
    expect(host.querySelector(".rp-error")?.textContent).toBe("未找到该任务单号的检测任务");
    expect(host.querySelector(".rp-kpis")).toBeNull();
    expect(host.querySelectorAll(".rp-notice")).toHaveLength(0);
    await type(lineInput(), "NO-SUCH-002");
    expect([...host.querySelectorAll(".rp-notice")].map(p => p.textContent)).toEqual(["范围已改，请点“查询统计”。"]);
  });
});
