import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { businessBreadcrumbTitle, businessDocumentTitle, parseHash } from "./hashRoute";
import { businessLinkActive, businessNavEntries, navEntries } from "./nav";
import { AppShell } from "./shell/AppShell";
import { LivePages } from "../live/LivePages";
import { LiveApp } from "../live/LiveApp";
import { ApiClient, Commands, emptyWorkspace, type Person, type Task, type Workspace } from "../live/api";

const chartMocks = vi.hoisted(() => ({
  setOption: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  dispatchAction: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("echarts", () => ({ init: () => chartMocks, format: { encodeHTML: (v: string) => v } }));

describe("UI15 workbench & operations monitor consolidation", () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalEnv = process.env.VITE_ENABLED_METRICS;

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(node);
    });
  }

  beforeEach(() => {
    process.env.VITE_ENABLED_METRICS = "";
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    if (originalEnv === undefined) delete process.env.VITE_ENABLED_METRICS;
    else process.env.VITE_ENABLED_METRICS = originalEnv;
    window.location.hash = "";
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const adminUser: Person = {
    id: "u-admin",
    username: "admin",
    name: "质量管理员",
    factory_id: "f1",
    permissions: ["data:read", "task:write", "catalog:write", "rules:write", "alarms:read", "alarms:write", "audit:read"],
  };

  function buildFixture() {
    const nowIso = new Date().toISOString();
    const runningTask: Task = {
      id: "task-run",
      task_code: "202612160001",
      odm_line_id: "OD-20261216-01",
      work_order_id: "wo-1",
      spool_id: "sp-1",
      specification_id: "spec-1",
      process_id: "proc-jx",
      device_id: "HY-JX-01",
      metric_code: "WIRE_GAP",
      recipe_version_id: "rec-1",
      planned_length_m: "500",
      state: "RUNNING",
      version: "1",
      data_environment: "SIMULATED",
      created_at: nowIso,
      started_at: nowIso,
      ended_at: null,
      rule_snapshot: { approval_state: "EFFECTIVE", method_id: "m1", method_version: "1", comparison: { operator: "LE", lower: null, upper: "3" } },
      context_snapshot: {
        odm_line_id: "OD-20261216-01",
        spool_code: "OD-20261216-01",
        external_code: "OD-20261216-01",
        specification: { id: "spec-1", code: "YJV-35", name: "高压铜芯", voltage_kv: "35", conductor_area_mm2: "400", core_count: 1, shield_structure: "wire", enabled: true },
        device: { id: "HY-JX-01", name: "一号铜丝间隙仪", model: "JX-200", metric_code: "WIRE_GAP", process_id: "proc-jx", line_id: "line-1", enabled: true, data_environment: "SIMULATED" },
      },
      activity: {
        as_of: nowIso,
        observation_seconds: 30,
        task_state: "RUNNING",
        communication: "ONLINE",
        last_heartbeat_at: nowIso,
        sampling: "RECENT_DATA",
        received_age_seconds: 1,
        sample_age_seconds: 1,
        latest: {
          record_id: "rec-100",
          received_at: nowIso,
          sample_time: nowIso,
          value: "1.85",
          unit: "mm",
          data_status: "VALID",
          receipt_status: "STORED",
          quality_result: "PASS",
        },
      },
    };
    const endedTodayTask: Task = {
      ...runningTask,
      id: "task-ended",
      task_code: "202612160002",
      odm_line_id: "OD-20261216-02",
      device_id: "HY-JX-02",
      state: "ENDED",
      ended_at: nowIso,
    };
    const oldEndedTask: Task = {
      ...runningTask,
      id: "task-old",
      task_code: "202501010001",
      odm_line_id: "OD-OLD",
      state: "ENDED",
      created_at: "2025-01-01T02:00:00Z",
      ended_at: "2025-01-01T03:00:00Z",
    };

    const workspace: Workspace = {
      ...emptyWorkspace,
      orders: [{ id: "wo-1", external_code: "OD-20261216-01", specification_id: "spec-1", created_at: nowIso }],
      spools: [{ id: "sp-1", spool_code: "OD-20261216-01", work_order_id: "wo-1", specification_id: "spec-1", created_at: nowIso }],
      tasks: [runningTask, endedTodayTask, oldEndedTask],
      devices: [
        { device_id: "HY-JX-01", online: true, last_heartbeat_at: nowIso, heartbeat_payload: {} },
        { device_id: "HY-JX-02", online: false, last_heartbeat_at: "2026-12-15T00:00:00Z", heartbeat_payload: {} },
      ],
      catalog: {
        ...emptyWorkspace.catalog,
        product_specification: [runningTask.context_snapshot.specification],
        inspection_process: [{ id: "proc-jx", name: "铜丝屏蔽工序" }],
        production_line: [{ id: "line-1", name: "铜丝屏蔽一线" }],
        device: [
          runningTask.context_snapshot.device,
          { id: "HY-JX-02", name: "二号铜丝间隙仪", model: "JX-200", metric_code: "WIRE_GAP", process_id: "proc-jx", line_id: "line-1", enabled: true, data_environment: "SIMULATED" },
        ],
        specification_applicability: [{ specification_id: "spec-1", process_id: "proc-jx", metric_code: "WIRE_GAP" }],
      },
    };
    return { nowIso, runningTask, workspace };
  }

  it("removes 工作台 from business sidebar, makes 综合监控 the primary entry, and preserves prototype nav", async () => {
    expect(businessNavEntries.some(e => e.type === "link" && e.route === "dashboard")).toBe(false);
    expect(businessNavEntries[0]).toEqual({ type: "link", route: "monitor", label: "综合监控", icon: "monitor" });
    expect(navEntries[0]).toEqual({ type: "link", route: "dashboard", label: "工作台", icon: "home" });

    expect(businessLinkActive("monitor", "monitor")).toBe(true);
    expect(businessLinkActive("monitor", "dashboard")).toBe(true);
    expect(businessLinkActive("monitor", "tasks")).toBe(false);

    expect(businessBreadcrumbTitle("monitor", new URLSearchParams())).toBe("综合监控");
    expect(businessBreadcrumbTitle("dashboard", new URLSearchParams())).toBe("综合监控");
    expect(businessDocumentTitle("monitor")).toBe("综合监控 · 慧眼智检");
    expect(businessDocumentTitle("dashboard")).toBe("综合监控 · 慧眼智检");

    await render(
      <AppShell
        application="business"
        session={{ id: "u1", username: "admin", name: "质量管理员", role: "admin" }}
        parsed={parseHash("#dashboard")}
        state={{ alarms: [], settings: { platformName: "线缆质量管控平台", demoTime: "2026-12-16 10:00:00" } }}
        onLogout={async () => {}}
      >
        <div>正文</div>
      </AppShell>
    );

    const nav = host.querySelector("#primary-navigation")!;
    expect(nav.textContent).not.toContain("工作台");
    expect(nav.querySelector("a.nav-item.active")?.textContent).toBe("综合监控");
    expect(nav.querySelector("a")?.getAttribute("href")).toBe("#monitor");
    expect(host.querySelector(".breadcrumb strong")?.textContent).toBe("综合监控");

    await render(
      <AppShell
        application="admin"
        session={{ id: "u1", username: "admin", name: "质量管理员", role: "admin" }}
        parsed={parseHash("#settings")}
        state={{ alarms: [], settings: { platformName: "线缆质量管控平台", demoTime: "2026-12-16 10:00:00" } }}
        onLogout={async () => {}}
      >
        <div>后台</div>
      </AppShell>
    );
    const backLink = [...host.querySelectorAll<HTMLAnchorElement>("#primary-navigation a")].find(a => a.textContent?.includes("返回业务平台"));
    expect(backLink?.href).toContain("#monitor");
  });

  it("renders unified 综合监控 page on #monitor and legacy #dashboard with 4 KPIs, full device table, 查看检测 action, and zero duplicate summary", async () => {
    const { nowIso, runningTask, workspace } = buildFixture();
    const api = new ApiClient();
    const refresh = vi.fn(async () => {});
    const reqSpy = vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path === "/operations/overview") {
        return {
          as_of: nowIso,
          tasks: [runningTask],
          connections: [
            { device_id: "HY-JX-01", online: true, last_heartbeat_at: nowIso },
            { device_id: "HY-JX-02", online: false, last_heartbeat_at: "2026-12-15T00:00:00Z" },
          ],
        };
      }
      return { items: [], total: 0, has_more: false };
    });

    for (const route of ["monitor", "dashboard"] as const) {
      await render(
        <LivePages
          workspaceStatus="ready"
          route={route}
          params={new URLSearchParams()}
          api={api}
          commands={new Commands(api)}
          data={workspace}
          user={adminUser}
          refresh={refresh}
        />
      );

      expect(host.querySelector("h1")?.textContent).toBe("综合监控");
      expect(host.querySelector(".execution-summary")).toBeNull();
      expect(host.textContent).not.toContain("当前执行摘要");

      // 4 KPI cards: 今日创建任务=2, 今日结束任务=1, 运行任务=1, 在线设备=1
      const kpis = [...host.querySelectorAll(".kpi")].map(el => ({
        label: el.querySelector(".kpi-label, .muted")?.textContent?.trim() || el.textContent || "",
        value: el.querySelector(".kpi-value")?.textContent?.trim(),
      }));
      expect(kpis).toHaveLength(4);
      expect(kpis[0].label).toContain("今日创建任务");
      expect(kpis[0].value).toBe("2");
      expect(kpis[1].label).toContain("今日结束任务");
      expect(kpis[1].value).toBe("1");
      expect(kpis[2].label).toContain("运行任务");
      expect(kpis[2].value).toBe("1");
      expect(kpis[3].label).toContain("在线设备");
      expect(kpis[3].value).toBe("1");
      expect(host.querySelectorAll(".kpi-note:not(:empty)")).toHaveLength(0);
      expect(host.querySelector(".b3r4-status-table th")?.textContent).toBe("设备");
      expect(host.querySelector(".b3r4-status-table tbody")?.textContent).not.toContain("铜丝屏蔽间隙");

      // Running task order appears once (no duplicate summary + table repetition)
      expect(host.textContent?.match(/OD-20261216-01/g)).toHaveLength(1);

      // Both running device and idle offline device are listed in the line table
      const rows = [...host.querySelectorAll("tbody tr")];
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain("一号铜丝间隙仪");
      expect(rows[0].textContent).toContain("1.85 mm");
      const detectLink = rows[0].querySelector<HTMLAnchorElement>('a[href="#detection?metric=jx&task=task-run&back=monitor"]');
      expect(detectLink?.textContent).toContain("查看检测");
      expect(rows[0].querySelector('a[href="#task?id=task-run&back=monitor"]')?.textContent).toBe("OD-20261216-01");
      expect(rows[0].querySelector('a[href="#devices?id=HY-JX-01&back=monitor"]')?.textContent).toBe("查看档案");

      expect(rows[1].textContent).toContain("二号铜丝间隙仪");
      expect(rows[1].textContent).toContain("空闲待命");
      expect(rows[1].textContent).not.toContain("查看检测");
      expect(rows[1].querySelector('a[href="#devices?id=HY-JX-02&back=monitor"]')?.textContent).toBe("查看档案");
    }

    // Single refresh button triggers both workspace refresh and /operations/overview reload
    const prevOverviewCalls = reqSpy.mock.calls.filter(([p]) => p === "/operations/overview").length;
    const refreshBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "刷新监控")!;
    await act(async () => {
      refreshBtn.click();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reqSpy.mock.calls.filter(([p]) => p === "/operations/overview").length).toBe(prevOverviewCalls + 1);

    // Partial failure does not fabricate 0 for today's task counts
    await render(
      <LivePages
        workspaceStatus="failed"
        route="monitor"
        params={new URLSearchParams()}
        api={api}
        commands={new Commands(api)}
        data={emptyWorkspace}
        user={adminUser}
        refresh={refresh}
      />
    );
    const failedValues = [...host.querySelectorAll(".kpi .kpi-value")].map(el => el.textContent?.trim());
    expect(failedValues[0]).toBe("—");
    expect(failedValues[1]).toBe("—");
  });

  it("多指标监控保留卡片说明和设备检测项", async () => {
    process.env.VITE_ENABLED_METRICS = "ALL";
    const { nowIso, runningTask, workspace } = buildFixture();
    const api = new ApiClient();
    vi.spyOn(api, "request").mockResolvedValue({ as_of: nowIso, tasks: [runningTask], connections: [] });
    await render(<LivePages route="monitor" params={new URLSearchParams()} api={api} commands={new Commands(api)}
      data={workspace} user={adminUser} refresh={async () => {}} />);
    expect(host.querySelectorAll(".kpi-note:not(:empty)")).toHaveLength(4);
    expect(host.querySelector(".b3r4-status-table th")?.textContent).toBe("设备 / 检测项");
    expect(host.querySelector(".b3r4-status-table tbody")?.textContent).toContain("铜丝屏蔽间隙");
  });

  it.each(["tasks", "detection"])("铜丝间隙 %s 列表保留来源筛选、历史手动标识与预传提示", async route => {
    const { runningTask, workspace } = buildFixture();
    const api = new ApiClient();
    const auto = { ...runningTask, state: "CREATED", creation_source: "AUTO" };
    const manual = { ...auto, id: "manual", creation_source: "MANUAL", state: "ENDED" };
    vi.spyOn(api, "request").mockResolvedValue({ items: [auto, manual], total: 2, page: 1, waiting: 1, running: 0, ended: 1 });
    await render(<LivePages route={route} params={new URLSearchParams("creation_source=AUTO")} api={api}
      commands={new Commands(api)} data={workspace} user={adminUser} refresh={async () => {}} />);
    const rows = host.querySelectorAll(".ux-task-table tbody tr");
    expect(rows[0].textContent).not.toContain("自动");
    expect(rows[0].textContent).toContain("已有预传采样");
    expect(rows[0].textContent).not.toContain("· 已有预传采样");
    expect(rows[1].textContent).toContain("手动");
    expect(host.querySelector<HTMLSelectElement>('select[name="creation_source"]')?.value).toBe("AUTO");
  });

  it.each([null, { id: "p1", name: "第一批" }])("铜丝间隙详情折叠计划归属、创建方式和时间线，保留采样及计划跳转 %o", async plan => {
    const { runningTask, workspace } = buildFixture();
    runningTask.creation_source = "AUTO";
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async path => path.startsWith("/task-details/")
      ? { plan, encounter: null, transitions: [], measurements: { total: 2, valid: 2, invalid: 0, failed: 0, quarantined: 0 } }
      : runningTask.activity);
    await render(<LivePages route="task" params={new URLSearchParams("id=task-run")} api={api}
      commands={new Commands(api)} data={workspace} user={adminUser} refresh={async () => {}} />);
    const summary = host.querySelector(".process-summary")!;
    expect(summary.textContent).toContain("样本数量2");
    expect(summary.textContent).not.toMatch(/所属计划|独立任务|创建方式/);
    const technical = host.querySelector<HTMLDetailsElement>("details.ux-technical")!;
    expect(technical.open).toBe(false);
    expect(technical.textContent).toContain("内部任务流水号");
    expect(technical.textContent).toContain("创建方式");
    expect(technical.textContent).toContain(plan?.name ?? "独立任务");
    if (plan) expect(technical.querySelector("a")?.getAttribute("href")).toBe("#tasks?view=plans&plan=p1");
    const timeline = host.querySelector(".alarm-timeline")?.closest("details");
    expect(timeline?.open).toBe(false);
    await act(async () => timeline!.querySelector("summary")!.click());
    expect(timeline?.open).toBe(true);
    expect(timeline?.textContent).toContain("已建立检测任务");
  });

  it("supports 返回综合监控 from detection, task detail, and device detail for both back=monitor and legacy back=dashboard", async () => {
    const { runningTask, workspace } = buildFixture();
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.startsWith("/task-details/")) return { plan: null, encounter: null, transitions: [], measurements: { total: 0, valid: 0, invalid: 0, failed: 0, unevaluated: 0, quarantined: 0, latest_sample_at: null, minimum: null, maximum: null } };
      if (path.startsWith("/task-associations/")) return { task: runningTask, changes: [] };
      if (path.includes("/odm-source")) return { line_id: "OD-20261216-01", device_id: "HY-JX-01", created_at: runningTask.created_at };
      if (path.includes("/revisions/")) return { items: [], page: 1, limit: 10, total: 0 };
      return { items: [], total: 0, has_more: false, next_cursor: null };
    });

    for (const back of ["monitor", "dashboard"]) {
      await render(
        <LivePages
          workspaceStatus="ready"
          route="task"
          params={new URLSearchParams(`id=task-run&back=${back}`)}
          api={api}
          commands={new Commands(api)}
          data={workspace}
          user={adminUser}
          refresh={async () => {}}
        />
      );
      const taskBack = [...host.querySelectorAll("a")].find(a => a.textContent === "返回综合监控");
      expect(taskBack?.getAttribute("href")).toBe("#monitor");

      await render(
        <LivePages
          workspaceStatus="ready"
          route="detection"
          params={new URLSearchParams(`metric=jx&task=task-run&back=${back}`)}
          api={api}
          commands={new Commands(api)}
          data={workspace}
          user={adminUser}
          refresh={async () => {}}
        />
      );
      const detectBack = [...host.querySelectorAll("a")].find(a => a.textContent === "返回综合监控");
      expect(detectBack?.getAttribute("href")).toBe("#monitor");
    }

    await render(
      <LivePages
        workspaceStatus="ready"
        route="devices"
        params={new URLSearchParams("id=HY-JX-01&back=monitor")}
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={adminUser}
        refresh={async () => {}}
      />
    );
    const deviceBack = [...host.querySelectorAll("a")].find(a => a.textContent === "返回综合监控");
    expect(deviceBack?.getAttribute("href")).toBe("#monitor");
  });

  it("lands on #monitor after login and refreshes tasks/devices on #monitor without downloading all spools or work-orders", async () => {
    vi.useFakeTimers();
    const { workspace } = buildFixture();
    vi.spyOn(ApiClient.prototype, "request").mockImplementation(async (path: string) => {
      if (path === "/auth/me") return { user: adminUser, csrf_token: "csrf-1" } as any;
      if (path === "/catalog") return workspace.catalog as any;
      if (path === "/device-status") return workspace.devices as any;
      if (path === "/health/ready") return { database: "UP", analysis_worker: { healthy: true } } as any;
      if (path === "/admin/settings") return {} as any;
      if (path === "/operations/overview") return { as_of: new Date().toISOString(), tasks: [], connections: [] } as any;
      return { items: [], total: 0, has_more: false } as any;
    });
    const allSpy = vi.spyOn(ApiClient.prototype, "all").mockImplementation(async (path: string) => {
      if (path === "/tasks") return workspace.tasks as any;
      return [] as any;
    });

    window.location.hash = "#login";
    await render(<LiveApp />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(window.location.hash).toBe("#monitor");
    expect(allSpy.mock.calls.map(([p]) => p).every(p => p === "/tasks")).toBe(true);
    expect(allSpy.mock.calls.some(([p]) => p === "/spools" || p === "/work-orders")).toBe(false);
  });
});
