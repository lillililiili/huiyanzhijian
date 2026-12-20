import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { businessBreadcrumbTitle, businessDocumentTitle, parseHash } from "./hashRoute";
import { businessLinkActive, businessNavEntries, navEntries } from "./nav";
import { AppShell } from "./shell/AppShell";
import { ApiClient, emptyWorkspace, type Person } from "../live/api";
import { ReportingReports, ReportingView } from "../live/reporting/ReportingPages";
import { DeviceCatalog } from "../live/OperationsPages";
import { ProductionTasks } from "../live/ProductionPages";
import { CableList } from "../live/ServerLists";
import { CableTrace } from "../live/CableTrace";
import { Commands } from "../live/api";
import type { Snapshot } from "../live/reporting/model";

vi.mock("../live/AnalyticsCharts", () => ({
  AnalyticsChart: ({ label }: { label: string }) => <div data-chart={label}>{label}</div>,
}));

vi.mock("../live/reporting/render", () => ({
  loadReportAssets: () => Promise.resolve(),
  planPages: (s: Snapshot) => [
    { type: "summary", title: "线缆质量检测报告" },
    ...(s.presentation.details ? [{ type: "tasks", title: "检测任务清单" }] : []),
  ],
  renderPage: (s: Snapshot, p: { title: string }, idx: number, total: number) => {
    const div = document.createElement("div");
    div.textContent = `[A4:${idx + 1}/${total}:${p.title}:${s.presentation.recipient || "未填接收单位"}:trends=${String(s.presentation.trends)}]`;
    return div;
  },
  exportReport: () => Promise.resolve(),
}));

const sampleSnapshot: Snapshot = {
  schema: "REP04.1",
  report_code: "HY-D-20261204-ABCD1234",
  captured_at: "2026-12-04T08:00:00Z",
  generated_by: "admin",
  factory_id: "F1",
  snapshot_hash: "hash-001",
  scope: {
    kind: "DAILY",
    anchor: "2026-12-04",
    order_id: "",
    environment: "",
    from: "2026-12-03T16:00:00Z",
    to: "2026-12-04T16:00:00Z",
    label: "2026-12-04 日报",
    bucket: "hour",
    presentation: { supplier: "", recipient: "", title: "", trends: true, details: true },
  },
  presentation: { supplier: "", recipient: "", title: "", trends: true, details: true },
  totals: { total: 20, valid: 20, passed: 19, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0 },
  orders: [{ id: "ord-1", external_code: "WO-20261204-01" }],
  spools: [{ id: "sp-1", spool_code: "SP-001", work_order_id: "ord-1" }],
  tasks: [{ id: "t-1", task_code: "TSK-001", spool_id: "sp-1", metric_code: "WIRE_GAP" }],
  metrics: [{ metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1", total: 20, valid: 20, passed: 19, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0, minimum: 1.2, average: 1.9, maximum: 3.2 }],
  taskStats: [{ task_id: "t-1", metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1", total: 20, valid: 20, passed: 19, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0, minimum: 1.2, average: 1.9, maximum: 3.2 }],
  timeline: [{ metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1", bucket: "2026-12-04 10:00:00", total: 20, valid: 20, passed: 19, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0 }],
  exceptions: [],
  trace: { high_watermark: "20", last_sample: "2026-12-04T02:10:00Z" },
};

const writerUser: Person = {
  id: "u1",
  username: "admin",
  name: "质量主管",
  factory_id: "F1",
  permissions: ["data:read", "reports:read", "reports:write", "audit:read"],
};

describe("UI11 reporting & analytics entry consolidation", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.matchMedia = (() => ({
      matches: false,
      media: "(max-width: 1023px)",
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    })) as unknown as typeof window.matchMedia;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  describe("UI18 铜丝间隙报告精简", () => {
    beforeEach(() => { vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP"); });
    afterEach(() => { vi.unstubAllEnvs(); });

    const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label);
    async function openReport(count = 1, archiveTotal = 0, query = "kind=TASK_ORDER&line_id=RW-1") {
      const api = new ApiClient();
      const tasks = Array.from({length: count}, (_, i) => ({
        ...sampleSnapshot.tasks[0], id: "t-" + (i + 1), odm_line_id: "RW-1",
        context_snapshot: {scan_execution: {round: i + 1}},
      }));
      const request = vi.spyOn(api, "request").mockImplementation(async (path, body) => {
        if (path === "/reporting/preview") return {
          ...sampleSnapshot, tasks,
          scope: {...sampleSnapshot.scope, ...(body as object), label: query.includes("line_id") ? "任务单 RW-1" : "日报"},
          taskStats: tasks.map(t => ({...sampleSnapshot.taskStats[0], task_id: t.id})),
        };
        if (path.startsWith("/reporting/reports?")) return {
          items: archiveTotal ? [{...sampleSnapshot, id: "archived", kind: "DAILY", created_at: sampleSnapshot.captured_at}] : [],
          total: archiveTotal,
        };
        throw Error(path);
      });
      await act(async () => root.render(<ReportingReports api={api} user={writerUser} data={emptyWorkspace} params={new URLSearchParams(query)} />));
      return request;
    }

    it("单次任务单报保留结论和数值，不重复展示任务单汇总", async () => {
      await openReport();
      expect(host.textContent).toContain("任务单 RW-1");
      expect(host.textContent).toContain("指标数值统计");
      expect(host.textContent).not.toContain("任务单检测结果汇总");
    });

    it("同一任务单多轮检测保留每一轮，恰好 10 项不显示翻页", async () => {
      await openReport(10);
      expect(host.textContent).toContain("RW-1 · 第 1 轮");
      expect(host.textContent).toContain("RW-1 · 第 10 轮");
      expect(host.textContent).not.toMatch(/每页 10 项|上一页|下一页|1 \/ 1/);
    });

    it("周期报告仍可追溯唯一任务单", async () => {
      await openReport(1, 0, "kind=DAILY");
      expect(host.textContent).toContain("任务单检测结果汇总");
      expect(host.textContent).toContain("RW-1");
      expect(button("下一页")).toBeUndefined();
    });

    it("任务汇总和归档可以翻页，归档翻页按 20 条请求", async () => {
      const request = await openReport(11, 21);
      await act(async () => button("下一页")!.click());
      expect(host.textContent).toContain("RW-1 · 第 11 轮");
      expect(host.textContent).toContain("2 / 2");
      await act(async () => button("已归档报告（21）")!.click());
      await act(async () => button("下一页")!.click());
      expect(request.mock.calls.some(([path]) => path.startsWith("/reporting/reports?page=2&"))).toBe(true);
      expect(host.textContent).toContain("2 / 2");
    });

    it.each([0, 20])("归档列表共 %i 条隐藏单页控件，保留空态或详情", async total => {
      await openReport(1, total, "tab=archived");
      expect(host.textContent).toContain(total ? "查看与导出" : "暂无归档报告");
      expect(host.textContent).not.toMatch(/上一页|下一页|1 \/ 1/);
    });

    it("A4 预览从第二页缩减到一页，仍显示报告并隐藏页码，恢复多页后可翻页", async () => {
      await openReport();
      await act(async () => button("A4 报告编制与预览")!.click());
      await act(async () => button("下一页")!.click());
      expect(host.textContent).toContain("[A4:2/2");
      const details = host.querySelector<HTMLInputElement>(".rp-check-secondary input")!;
      await act(async () => details.click());
      expect(host.textContent).toContain("[A4:1/1");
      expect(host.querySelector(".rp-preview")?.textContent).not.toMatch(/共 1 页|上一页|下一页/);
      expect(host.querySelector('[aria-label="预览页码"]')).toBeNull();
      expect(button("生成并归档")).toBeDefined();
      await act(async () => details.click());
      expect(host.querySelectorAll('[aria-label="预览页码"] option')).toHaveLength(2);
    });

    it("多指标单任务仍按原样显示汇总和分页", async () => {
      vi.stubEnv("VITE_ENABLED_METRICS", "ALL");
      await openReport();
      expect(host.textContent).toContain("任务单检测结果汇总");
      expect(host.textContent).toContain("1 / 1");
    });
  });

  it("TASKNO01 task-number report requires a task number and previews by line_id without product details", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "all").mockResolvedValue([]);
    const reqSpy = vi.spyOn(api, "request").mockImplementation(async (path, body) => {
      if (path === "/reporting/preview") return {
        ...sampleSnapshot,
        scope: { ...sampleSnapshot.scope, ...(body as any), label: "任务单 RW-0001 · 全周期" },
        task_order: { line_id: "RW-0001", specifications: [{ id: "SP110-1000", code: "SP110-1000", name: "110kV 1×1000" }], specification_pending_tasks: ["TSK-009"] },
      };
      if (path.startsWith("/reporting/reports?")) return { items: [], total: 0 };
      return {};
    });
    await act(async () => {
      root.render(<ReportingReports api={api} user={writerUser} data={emptyWorkspace} params={new URLSearchParams("kind=TASK_ORDER")} />);
    });
    await act(async () => {});
    expect(reqSpy.mock.calls.filter(([p]) => p === "/reporting/preview").length).toBe(0);
    expect(host.textContent).toContain("请填写任务单号");
    expect(host.querySelector('[aria-label="工单范围"]')).toBeNull();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="任务单号"]')!;
    const queryBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "查询统计")!;
    expect(queryBtn.disabled).toBe(true);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "RW-0001");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(queryBtn.disabled).toBe(false);
    await act(async () => { queryBtn.click(); });
    await act(async () => {});
    const call = reqSpy.mock.calls.find(([p]) => p === "/reporting/preview")!;
    expect((call[1] as any).kind).toBe("TASK_ORDER");
    expect((call[1] as any).line_id).toBe("RW-0001");
    expect(host.textContent).toContain("任务单 RW-0001");
    expect(host.textContent).not.toMatch(/规格：|SP110-1000|110kV 1×1000/);
    expect(host.querySelectorAll(".rp-conclusion")).toHaveLength(1);
    const monthly = [...host.querySelectorAll("button")].find(b => b.textContent === "月报")!;
    await act(async () => { monthly.click(); });
    expect(host.querySelector('[aria-label="任务单号"]')).toBeNull();
    expect(host.querySelector('[aria-label="工单范围"]')).toBeNull();
    await act(async () => { queryBtn.click(); });
    const monthRequest = reqSpy.mock.calls.filter(([path])=>path==="/reporting/preview").at(-1)!;
    expect(monthRequest[1]).toMatchObject({kind:"MONTHLY", order_id:"", line_id:""});
    expect(api.all).not.toHaveBeenCalled();
  });

  it("replaces two-item reports group in business sidebar with a single direct link while keeping prototype nav intact", () => {
    expect(businessNavEntries.some(e => e.type === "group" && e.key === "reports")).toBe(false);
    expect(businessNavEntries.some(e => e.type === "link" && e.route === "reports" && e.label === "统计与质量报告")).toBe(true);
    expect(navEntries.some(e => e.type === "group" && e.key === "reports")).toBe(true);

    expect(businessLinkActive("reports", "reports")).toBe(true);
    expect(businessLinkActive("reports", "analytics")).toBe(true);
    expect(businessLinkActive("reports", "report")).toBe(true);
    expect(businessLinkActive("reports", "tasks")).toBe(false);

    expect(businessBreadcrumbTitle("reports", new URLSearchParams())).toBe("统计与质量报告");
    expect(businessBreadcrumbTitle("analytics", new URLSearchParams())).toBe("统计与质量报告");
    expect(businessDocumentTitle("reports")).toBe("统计与质量报告 · 慧眼智检");
    expect(businessDocumentTitle("analytics")).toBe("统计与质量报告 · 慧眼智检");

    act(() => {
      root.render(
        <AppShell
          application="business"
          session={{ id: "u1", username: "admin", name: "质量主管", role: "admin" }}
          parsed={parseHash("#analytics")}
          state={{ alarms: [], settings: { platformName: "线缆质量管控平台", demoTime: "2026-12-04 16:00:00" } }}
          onLogout={async () => {}}
        >
          <div>content</div>
        </AppShell>
      );
    });

    const sidebarText = host.querySelector("#primary-navigation")?.textContent || "";
    expect(sidebarText).toContain("统计与质量报告");
    expect(sidebarText).not.toContain("分析与质量报告");
    expect(sidebarText).not.toContain("质量统计分析");
    expect(sidebarText).not.toContain("质量报告管理");
    const activeLink = host.querySelector("#primary-navigation a.nav-item.active");
    expect(activeLink?.textContent).toContain("统计与质量报告");
  });

  it("shares a single preview snapshot between web statistics and A4 report preview without duplicate preview requests", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "all").mockResolvedValue([{ id: "ord-1", external_code: "WO-20261204-01" }]);
    const reqSpy = vi.spyOn(api, "request").mockImplementation(async (path, body) => {
      if (path === "/reporting/preview") return { ...sampleSnapshot, scope: { ...sampleSnapshot.scope, ...(body as any) } };
      if (path.startsWith("/reporting/reports?")) {
        return {
          items: [{ id: "rep-001", report_code: "HY-D-20261204-0001", kind: "DAILY", scope: { label: "2026-12-04 日报" }, totals: { total: 20, failed: 1 }, presentation: { recipient: "国网物资" }, created_at: "2026-12-04T08:30:00Z" }],
          total: 1,
        };
      }
      if (path === "/reporting/reports:generate") return { id: "rep-new-99" };
      return {};
    });

    await act(async () => {
      root.render(<ReportingReports api={api} user={writerUser} data={emptyWorkspace} params={new URLSearchParams()} />);
    });
    await act(async () => {});

    const previewCallsAfterMount = reqSpy.mock.calls.filter(([p]) => p === "/reporting/preview").length;
    expect(previewCallsAfterMount).toBe(1);
    expect(host.textContent).toContain("统计分析与报告编制");
    expect(host.textContent).toContain("已归档报告（1）");
    expect(host.textContent).toContain("在线统计视图");
    expect(host.textContent).toContain("任务单检测结果汇总");
    expect(host.textContent).toContain("按任务单或周期统计，生成质量报告。");
    expect([...host.querySelectorAll('.rp-tabs button')].map(b => b.textContent)).toEqual(["任务单报","日报","周报","月报","季报","年报"]);
    expect(host.querySelector('.rp-filter-row select')).toBeNull();
    expect(host.querySelector('.rp-filter-row input[type="date"]')).toBeTruthy();
    expect(api.all).not.toHaveBeenCalled();
    expect(host.textContent).toContain("指标数值统计");

    // Mode bar keeps only the two-mode switcher without duplicate right-hand button
    expect([...host.querySelectorAll("button")].some(b => b.textContent?.includes("编制 A4 报告"))).toBe(false);
    const toPaperBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "A4 报告编制与预览");
    expect(toPaperBtn).toBeTruthy();
    await act(async () => {
      toPaperBtn!.click();
    });
    await act(async () => {});

    expect(reqSpy.mock.calls.filter(([p]) => p === "/reporting/preview").length).toBe(1);
    expect(host.textContent).toContain("报告抬头与版式设置");
    expect(host.textContent).toContain("A4 共 2 页");

    // Update recipient & toggle details checkbox -> live re-renders A4 preview without re-querying /reporting/preview
    const recipientInput = host.querySelector<HTMLInputElement>('input[aria-label="接收单位"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(recipientInput, "江苏电力公司");
      recipientInput.dispatchEvent(new Event("input", { bubbles: true }));
      recipientInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {});
    expect(host.textContent).toContain("江苏电力公司");
    expect(reqSpy.mock.calls.filter(([p]) => p === "/reporting/preview").length).toBe(1);

    // Generate & archive sends updated presentation
    const genBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "生成并归档")!;
    expect(genBtn.disabled).toBe(false);
    await act(async () => {
      genBtn.click();
    });
    const genCall = reqSpy.mock.calls.find(([p]) => p === "/reporting/reports:generate");
    expect(genCall).toBeTruthy();
    expect((genCall![1] as any).presentation.recipient).toBe("江苏电力公司");

    // Changing scope date marks scopeDirty and disables archive until re-queried
    const dateInput = host.querySelector<HTMLInputElement>('input[aria-label="统计日期"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(dateInput, "2026-12-03");
      dateInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain("范围已改");
    expect(genBtn.disabled).toBe(true);

    // Switch to Archived Reports tab
    const archivedTab = [...host.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(b => b.textContent?.includes("已归档报告"))!;
    await act(async () => {
      archivedTab.click();
    });
    expect(host.textContent).toContain("HY-D-20261204-0001");
    expect(host.textContent).toContain("国网物资");
  });

  it("opens archived tab directly via ?tab=archived and links back from FrozenView", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "all").mockResolvedValue([]);
    const reqSpy = vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.startsWith("/reporting/reports?")) return { items: [], total: 0 };
      if (path === "/reporting/reports/rep-frozen-1") return sampleSnapshot;
      return sampleSnapshot;
    });

    await act(async () => {
      root.render(<ReportingReports api={api} user={writerUser} data={emptyWorkspace} params={new URLSearchParams("tab=archived")} />);
    });
    await act(async () => {});
    expect(reqSpy.mock.calls.filter(([p]) => p === "/reporting/preview").length).toBe(0);
    expect(host.textContent).toContain("暂无归档报告");

    await act(async () => {
      root.render(<ReportingView api={api} user={writerUser} data={emptyWorkspace} params={new URLSearchParams("periodic=rep-frozen-1")} />);
    });
    await act(async () => {});
    const backLink = host.querySelector('a[href="#reports?tab=archived"]');
    expect(backLink?.textContent).toBe("返回已归档报告");
  });

  it("cleans up duplicate cross-module creation buttons, device detail note, and unchanged spool labels", async () => {
    const api = new ApiClient();
    const commands = new Commands(api);
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.startsWith("/spool-summaries/")) {
        return {
          root_id: "sp-main",
          requested_id: "sp-main",
          scope_hash: "h",
          as_of: "2026-12-04T08:00:00Z",
          members: [{ id: "sp-main", spool_code: "SP-MAIN-01", version: "1", work_order_id: "wo-1", external_code: "WO-01", specification_id: "spec-1", created_at: "" }],
          tasks: [{ id: "t-same", task_code: "TSK-SAME", spool_id: "sp-main", process_id: "p1", metric_code: "WIRE_GAP", device_id: "HY-JX-01", data_environment: "SIMULATED", state: "ENDED", planned_length_m: "100", reported_length_m: null, rule_snapshot: { comparison: null }, context_snapshot: { spool_code: "SP-MAIN-01" } }],
          measurements: [],
        };
      }
      return { items: [], total: 0, page: 1, limit: 20, spools: 0, waiting: 0, running: 0, ended: 0, as_of: "2026-12-04T08:00:00Z" };
    });

    const taskWriter: Person = { ...writerUser, permissions: ["data:read", "task:write", "catalog:write"] };
    const ws = {
      ...emptyWorkspace,
      catalog: {
        ...emptyWorkspace.catalog,
        device: [{ id: "HY-JX-01", code: "HY-JX-01", name: "铜丝间隙仪", model: "M1", metric_code: "WIRE_GAP", process_id: "p1", line_id: "l1", enabled: true }],
      } as any,
    };

    // #tasks omits 新建工单 and 登记线缆, keeping 手工补录任务
    await act(async () => {
      root.render(<ProductionTasks api={api} commands={commands} data={ws} user={taskWriter} refresh={async () => {}} params={new URLSearchParams()} />);
    });
    expect(host.textContent).toContain("手工补录任务");
    expect(host.textContent).not.toContain("新建工单");
    expect(host.textContent).not.toContain("登记线缆");

    // #trace omits top-bar 创建检测任务, keeping 手工补录线缆
    await act(async () => {
      root.render(<CableList api={api} commands={commands} data={ws} user={taskWriter} refresh={async () => {}} params={new URLSearchParams()} />);
    });
    expect(host.textContent).toContain("手工补录线缆");
    expect(host.textContent).not.toContain("创建检测任务");

    // #devices?id=HY-JX-01 omits list-only note
    await act(async () => {
      root.render(<DeviceCatalog data={ws} id="HY-JX-01" />);
    });
    expect(host.textContent).not.toContain("设备基础资料可在设备详情中编辑维护");

    // #trace?spool=sp-main omits redundant 当前：SP-MAIN-01 / 创建时：SP-MAIN-01 when unchanged
    await act(async () => {
      root.render(<CableTrace api={api} commands={commands} data={ws} user={taskWriter} refresh={async () => {}} id="sp-main" />);
    });
    await act(async () => {});
    expect(host.textContent).toContain("TSK-SAME");
    expect(host.textContent).not.toContain("当前：SP-MAIN-01");
    expect(host.textContent).not.toContain("创建时：SP-MAIN-01");
  });
});
