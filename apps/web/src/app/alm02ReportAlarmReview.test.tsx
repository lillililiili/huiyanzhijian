import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, emptyWorkspace, type Person } from "../live/api";
import { ReportingReports } from "../live/reporting/ReportingPages";
import { alarmReviewText, conclusion, type Snapshot } from "../live/reporting/model";

vi.mock("../live/AnalyticsCharts", () => ({
  AnalyticsChart: ({ label }: { label: string }) => <div data-chart={label}>{label}</div>,
}));
vi.mock("../live/reporting/render", () => ({
  loadReportAssets: () => Promise.resolve(),
  planPages: () => [{ type: "summary", title: "线缆质量检测报告" }],
  renderPage: () => document.createElement("div"),
  exportReport: () => Promise.resolve(),
}));

const base: Snapshot = {
  schema: "REP04.1",
  captured_at: "2026-12-10T08:00:00Z",
  generated_by: "admin",
  factory_id: "F1",
  scope: { kind: "DAILY", anchor: "2026-12-10", order_id: "", environment: "", from: "2026-12-09T16:00:00Z", to: "2026-12-10T16:00:00Z", label: "2026-12-10", bucket: "hour", presentation: { supplier: "", recipient: "", title: "", trends: true, details: true } },
  presentation: { supplier: "", recipient: "", title: "", trends: true, details: true },
  totals: { total: 50, valid: 50, passed: 46, failed: 4, invalid: 0, unevaluated: 0, quarantined: 0 },
  orders: [{ id: "o1", external_code: "WO-1" }],
  spools: [{ id: "s1", spool_code: "PAN-101", work_order_id: "o1" }],
  tasks: [{ id: "t1", task_code: "T-1", spool_id: "s1", metric_code: "WIRE_GAP", state: "ENDED" }],
  metrics: [], taskStats: [], timeline: [], exceptions: [],
  trace: { high_watermark: "50", last_sample: "2026-12-10T02:00:00Z" },
};

describe("ALM02 / ALM04 report shows alarm conclusions and auto-excludes false alarms", () => {
  it("auto-excludes confirmed false alarms so clean wire gets 100.00% compliance with honest note", () => {
    const cleanAfterExclude: Snapshot = {
      ...base,
      schema: "REP04.2",
      totals: { total: 48, valid: 48, passed: 48, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0 },
      alarm_review: { failed: 0, pending: 0, by: {}, false_alarm_excluded: 2 },
      excluded_task_count: 1,
    };
    // TASKNO03：没有超限时结论只说“全部符合。”，不再接“符合率 100.00%（按已判定 N 条计）”，符合率在指标卡里。
    expect(conclusion(cleanAfterExclude)).toBe(
      "共 48 条记录（1 个任务单）。全部符合。（已剔除确认误报 2 条、已排除作废 1 轮）"
    );
  });

  it("handles pass + unevaluated without contradictory 全部符合 wording", () => {
    const withUnevaluated: Snapshot = {
      ...base,
      totals: { total: 50, valid: 50, passed: 48, failed: 0, invalid: 0, unevaluated: 2, quarantined: 0 },
    };
    // TASKNO03：同上，不再接符合率；去掉后句里没有已判定条数了，所以写进这一句。
    expect(conclusion(withUnevaluated)).toBe(
      "共 50 条记录（1 个任务单）。已判定 48 条均符合，未判定 2 条。"
    );
  });

  it("explains clearly when all task rounds in scope were voided", () => {
    const allVoided: Snapshot = {
      ...base,
      tasks: [],
      totals: { total: 0, valid: 0, passed: 0, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0 },
      excluded_task_count: 2,
    };
    expect(conclusion(allVoided)).toBe("所选范围已排除作废 2 轮，无计入报告的记录。");
  });

  it("lists how remaining real over-limit records were handled (including historical snapshots)", () => {
    const s = { ...base, alarm_review: { failed: 4, pending: 1, by: { REWORK: 3 } } };
    expect(alarmReviewText(s)).toBe("现场已处理 3 条，待处理 1 条");
    expect(conclusion(s)).toBe("共 50 条记录（1 个任务单）。超限 4 条：现场已处理 3 条，待处理 1 条。符合率 92.00%（按已判定 50 条计）。");
  });

  it("all handled: no 需复核 wording", () => {
    const s = { ...base, alarm_review: { failed: 4, pending: 0, by: { REWORK: 3, CONCESSION: 1 } } };
    expect(conclusion(s)).toContain("超限 4 条：现场已处理 3 条，让步接收 1 条。");
    expect(conclusion(s)).not.toContain("需复核");
  });

  it("old archived reports without alarm data keep the old sentence", () => {
    expect(conclusion(base)).toContain("超限 4 条，需复核。");
    expect(alarmReviewText(base)).toBe("");
  });
});

describe("ALM02 report generation warns about unfinished tasks", () => {
  let host: HTMLDivElement;
  let root: Root;
  const writer: Person = { id: "u1", username: "admin", name: "质量员", factory_id: "F1", permissions: ["data:read", "reports:read", "reports:write"] };

  beforeEach(() => {
    window.matchMedia = (() => ({ matches: false, media: "", onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } })) as unknown as typeof window.matchMedia;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  async function open(tasks: Snapshot["tasks"]) {
    const api = new ApiClient();
    vi.spyOn(api, "all").mockResolvedValue([]);
    const spy = vi.spyOn(api, "request").mockImplementation(async (path, body) => {
      if (path === "/reporting/preview") return { ...base, tasks, scope: { ...base.scope, ...(body as any) } };
      if (path.startsWith("/reporting/reports?")) return { items: [], total: 0 };
      if (path === "/reporting/reports:generate") return { id: "rep-1" };
      return {};
    });
    await act(async () => root.render(<ReportingReports api={api} user={writer} data={emptyWorkspace} params={new URLSearchParams()} />));
    await act(async () => {});
    const toPaper = [...host.querySelectorAll("button")].find(b => b.textContent === "A4 报告编制与预览")!;
    await act(async () => toPaper.click());
    await act(async () => {});
    return spy;
  }
  const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text);
  const generated = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.some(([p]) => p === "/reporting/reports:generate");

  it("asks before archiving while a task is still running", async () => {
    const spy = await open([{ id: "t1", task_code: "T-1", spool_id: "s1", metric_code: "WIRE_GAP", state: "RUNNING" }]);
    await act(async () => button("生成并归档")!.click());
    expect(generated(spy)).toBe(false);
    expect(host.textContent).toContain("还有 1 个任务没检完，之后的数据不会进这份报告。");

    await act(async () => button("先不生成")!.click());
    expect(host.textContent).not.toContain("没检完");
    expect(generated(spy)).toBe(false);

    await act(async () => button("生成并归档")!.click());
    await act(async () => button("仍然生成")!.click());
    expect(generated(spy)).toBe(true);
  });

  it("archives directly when every task has ended", async () => {
    const spy = await open(base.tasks);
    await act(async () => button("生成并归档")!.click());
    expect(generated(spy)).toBe(true);
    expect(host.textContent).not.toContain("没检完");
  });
});
