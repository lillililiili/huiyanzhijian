import { createRoot, type Root } from "react-dom/client";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./shell/AppShell";
import { LoginPage } from "./shell/LoginPage";
import { parseHash } from "./hashRoute";
import { LivePages } from "../live/LivePages";
import { CableTrace, type SpoolSummary } from "../live/CableTrace";
import { AnomalyRecords } from "../live/AnomalyRecords";
import { Measurements } from "../live/Measurements";
import { Specifications } from "../live/CatalogPages";
import { RecipesPage } from "../live/RecipesPage";
import { ApiClient, Commands, emptyWorkspace, type Person, type Task, type Workspace } from "../live/api";

vi.mock("echarts", () => ({
  init: () => ({
    setOption: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
    dispatchAction: vi.fn(),
  }),
}));

describe("UI06 audit of redundant navigation, no-op buttons, modals, and drawers", () => {
  let host: HTMLDivElement;
  let root: Root;

  function installMatchMedia() {
    const query = {
      matches: false,
      media: "(max-width: 1023px)",
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
    };
    window.matchMedia = () => query as unknown as MediaQueryList;
  }

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(node);
    });
  }

  const user: Person = {
    id: "u1",
    username: "admin",
    name: "质量管理员",
    factory_id: "F1",
    permissions: ["data:read", "task:write", "catalog:write", "rules:write", "alarms:write", "reports:write"],
  };

  const spec = {
    id: "spec-1",
    code: "SP-35",
    name: "35kV单芯",
    voltage_kv: "35",
    conductor_area_mm2: "300",
    core_count: 1,
    shield_structure: "wire",
    enabled: true,
  };

  const device = {
    id: "HY-JX-01",
    code: "HY-JX-01",
    name: "铜丝间隙检测仪",
    model: "ODM-JX",
    metric_code: "WIRE_GAP",
    process_id: "proc-jx",
    line_id: "line-1",
    enabled: true,
    data_environment: "SIMULATED",
  };

  const task: Task = {
    id: "task-1",
    task_code: "202611300001",
    work_order_id: "wo-1",
    spool_id: "spool-1",
    canonical_spool_id: "spool-1",
    current_spool_code: "P-001",
    current_order_code: "WO-001",
    specification_id: "spec-1",
    process_id: "proc-jx",
    device_id: "HY-JX-01",
    metric_code: "WIRE_GAP",
    recipe_version_id: "rec-1",
    planned_length_m: "500",
    state: "ENDED",
    version: "1",
    data_environment: "SIMULATED",
    creation_source: "MANUAL",
    created_at: "2026-11-30T00:00:00Z",
    started_at: "2026-11-30T00:01:00Z",
    ended_at: "2026-11-30T00:10:00Z",
    rule_snapshot: {
      approval_state: "TEST_ONLY",
      method_id: "jx-v1",
      method_version: "1",
      comparison: { operator: "LE", lower: null, upper: "3" },
    },
    context_snapshot: {
      specification: spec,
      device,
      spool_code: "P-001",
      external_code: "WO-001",
    },
  };

  const workspace: Workspace = {
    ...emptyWorkspace,
    orders: [{ id: "wo-1", external_code: "WO-001", specification_id: "spec-1", specification_ids: ["spec-1"], source_system: "PLATFORM", created_at: "2026-11-30T00:00:00Z" }],
    spools: [{ id: "spool-1", spool_code: "P-001", work_order_id: "wo-1", specification_id: "spec-1", version: "1", created_at: "2026-11-30T00:00:00Z" }],
    tasks: [task],
    devices: [{ device_id: "HY-JX-01", online: true, last_heartbeat_at: "2026-11-30T00:05:00Z", heartbeat_payload: {} }],
    catalog: {
      product_specification: [spec],
      device: [device],
      recipes: [],
      inspection_process: [{ id: "proc-jx", name: "铜丝屏蔽" }],
      production_line: [{ id: "line-1", name: "一号产线" }],
      specification_applicability: [{ specification_id: "spec-1", process_id: "proc-jx", metric_code: "WIRE_GAP" }],
    },
  };

  beforeEach(() => {
    installMatchMedia();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    window.location.hash = "";
  });

  it("renders topbar status pill as read-only span in business and admin AppShell", async () => {
    for (const application of ["business", "admin"] as const) {
      await render(
        <AppShell
          application={application}
          session={{ id: "u1", username: "admin", name: "质量管理员", role: "admin" }}
          parsed={parseHash("#dashboard")}
          state={{ settings: { platformName: "线缆质量管控平台", demoTime: "2026-11-30 10:00:00" } }}
          connectionLabel="平台运行正常"
          onLogout={async () => {}}
        >
          <div>正文</div>
        </AppShell>
      );
      const pill = host.querySelector(".top-tools .demo-pill");
      expect(pill).not.toBeNull();
      expect(pill?.tagName).toBe("SPAN");
      expect(pill?.getAttribute("href")).toBeNull();
    }
  });

  it("removes redundant sidebar-duplicate header links across dashboard, detection selector, devices, metrics, task detail, import, and placeholder pages", async () => {
    const api = new ApiClient();
    const refresh = vi.fn(async () => {});
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path === "/operations/overview") return { tasks: [], connections: [], as_of: "2026-11-30T00:10:00Z" };
      if (path.startsWith("/production/tasks")) return { items: [task], total: 1, spools: 1, page: 1, running: 0, waiting: 0, ended: 1 };
      if (path.startsWith("/task-details/")) return { plan: null, encounter: null, transitions: [], measurements: { total: 0, valid: 0, invalid: 0, failed: 0, unevaluated: 0, quarantined: 0, latest_sample_at: null, minimum: null, maximum: null } };
      if (path.startsWith("/task-associations/")) return { task, changes: [] };
      if (path.includes("/odm-source")) return null;
      return { items: [], total: 0, page: 1, limit: 20 };
    });

    // Consolidated monitor / legacy dashboard: has 刷新监控, omits 4 sidebar duplicate links and 查看完整采集监控
    await render(<LivePages workspaceStatus="ready" route="dashboard" params={new URLSearchParams()} api={api} commands={new Commands(api)} data={workspace} user={user} refresh={refresh} />);
    expect(host.textContent).toContain("刷新监控");
    expect(host.textContent).not.toContain("登记 / 查找线缆");
    expect(host.textContent).not.toContain("查询 / 导出数据");
    expect(host.textContent).not.toContain("查看完整采集监控");

    // Detection task selector: omits 检测任务管理
    await render(<LivePages workspaceStatus="ready" route="detection" params={new URLSearchParams("metric=jx")} api={api} commands={new Commands(api)} data={workspace} user={user} refresh={refresh} />);
    expect(host.textContent).not.toContain("检测任务管理");

    // Devices: keeps 自动发现配置, omits 查看采集监控
    await render(<LivePages workspaceStatus="ready" route="devices" params={new URLSearchParams()} api={api} commands={new Commands(api)} data={workspace} user={user} refresh={refresh} />);
    expect(host.textContent).toContain("自动发现配置");
    expect(host.textContent).not.toContain("查看采集监控");

    // Metrics: omits top-right 查看配方与规则 while keeping table row link
    await render(<LivePages workspaceStatus="ready" route="metrics" params={new URLSearchParams()} api={api} commands={new Commands(api)} data={workspace} user={user} refresh={refresh} />);
    expect(host.textContent).not.toContain("查看配方与规则");
    expect(host.textContent).toContain("配方与判定规则");

    // Task detail: omits :4196 打开接入工具
    await render(<LivePages workspaceStatus="ready" route="task" params={new URLSearchParams("id=task-1")} api={api} commands={new Commands(api)} data={workspace} user={user} refresh={refresh} />);
    expect(host.textContent).not.toContain("打开接入工具");

    // Import page: omits top-right 查看线缆规格 →
    await render(<LivePages workspaceStatus="ready" route="connections" params={new URLSearchParams()} api={api} commands={new Commands(api)} data={workspace} user={user} refresh={refresh} />);
    expect(host.textContent).not.toContain("查看线缆规格 →");

    // MES placeholder: omits 查看设备档案
    await render(<LivePages workspaceStatus="ready" route="mes" params={new URLSearchParams()} api={api} commands={new Commands(api)} data={workspace} user={user} refresh={refresh} />);
    expect(host.textContent).not.toContain("查看设备档案");
  });

  it("replaces no-op self-link on current spool in CableTrace with 当前查看 while keeping links to other merged spools", async () => {
    const api = new ApiClient();
    const summary: SpoolSummary = {
      root_id: "spool-1",
      requested_id: "spool-1",
      as_of: "2026-11-30T00:10:00Z",
      scope_hash: "h1",
      members: [
        { id: "spool-1", spool_code: "P-001", version: "1", work_order_id: "wo-1", external_code: "WO-001", specification_id: "spec-1", created_at: "" },
        { id: "spool-2", canonical_spool_id: "spool-1", spool_code: "P-001-B", version: "1", work_order_id: "wo-1", external_code: "WO-001", specification_id: "spec-1", created_at: "" },
      ],
      tasks: [task],
      measurements: [],
    };
    vi.spyOn(api, "request").mockResolvedValue(summary);

    await render(<CableTrace api={api} data={workspace} commands={new Commands(api)} refresh={async () => {}} user={user} id="spool-1" />);
    expect(host.textContent).toContain("当前查看");
    expect(host.querySelector("a[href='#trace?spool=spool-1']")).toBeNull();
    expect(host.querySelector("a[href='#trace?spool=spool-2']")).not.toBeNull();
  });

  it("removes no-op 应用筛选 on Alarms Tab 1, keeps Tab 2 active across filter submit/reset, and wires history return_to alarms", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.startsWith("/alarms?")) return { items: [], has_more: false, next_cursor: null };
      return { items: [], total: 0, has_more: false, next_cursor: null };
    });

    await render(<AnomalyRecords api={api} data={workspace} params={new URLSearchParams()} user={user} />);
    expect(host.textContent).not.toContain("应用筛选");
    const resetBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "重置筛选")!;
    expect(resetBtn.disabled).toBe(true);

    // Tab 2 mounted from URL ?tab=raw_fails&task_id=task-1 stays on Tab 2 and enables 重置筛选 -> #alarms?tab=raw_fails
    await render(<AnomalyRecords api={api} data={workspace} params={new URLSearchParams("tab=raw_fails&task_id=task-1")} user={user} />);
    expect(host.textContent).toContain("筛选范围超限记录");
    const rawReset = [...host.querySelectorAll("button")].find(b => b.textContent === "重置筛选")!;
    expect(rawReset.disabled).toBe(false);
    await act(async () => rawReset.click());
    expect(window.location.hash).toBe("#alarms?tab=raw_fails");

    // Measurements renders 返回报警事件 when return_to starts with alarms
    await render(<Measurements api={api} data={workspace} params={new URLSearchParams("task_id=task-1&quality=FAIL&return_to=" + encodeURIComponent("alarms?tab=raw_fails"))} />);
    const backLink = [...host.querySelectorAll("a")].find(a => a.textContent === "返回报警事件");
    expect(backLink).not.toBeUndefined();
    expect(backLink?.getAttribute("href")).toBe("#alarms?tab=raw_fails");
  });

  it("eliminates duplicate close/cancel buttons on Login contact modal and read-only catalog/recipe history modals", async () => {
    // 1. Login contact modal: no 取消 button next to 知道了
    await render(<LoginPage authenticate={async () => {}} />);
    const contactTrigger = [...host.querySelectorAll("button")].find(b => b.textContent === "联系管理员")!;
    await act(async () => contactTrigger.click());
    const contactModal = document.querySelector(".modal")!;
    const footerButtons = [...contactModal.querySelectorAll(".modal-footer button")].map(b => b.textContent);
    expect(footerButtons).toEqual(["知道了"]);

    await render(<div />);

    // 2. Specifications revision snapshot modal: hideFooter -> single header close button, no .modal-footer
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.includes("/revisions/")) {
        return { items: [{ version: "1", recorded_at: "2026-11-30T00:00:00Z", actor_id: "u1", actor_name: "管理员", reason: "初始化", request_id: "req-1", snapshot: spec }], total: 1, page: 1, limit: 10 };
      }
      return { ...spec, version: "1", cable_model: "", customer_code: "", product_type: "", description: "", applicability: [{ process_id: "proc-jx", metric_code: "WIRE_GAP" }] };
    });
    await render(<Specifications api={api} commands={new Commands(api)} data={workspace} user={user} params={new URLSearchParams("id=spec-1")} refresh={async () => {}} />);
    const viewRevBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "查看版本")!;
    await act(async () => viewRevBtn.click());
    expect(document.querySelector(".modal .modal-footer")).toBeNull();
    expect(document.querySelectorAll(".modal button[aria-label='关闭']")).toHaveLength(1);

    await render(<div />);

    // 3. Recipes version history modal: hideFooter -> single header close button, no .modal-footer
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.endsWith("/versions")) return { versions: [], events: [] };
      return [{ id: "rec-1", code: "R-JX", name: "铜丝间隙标准", revision: "V1.0", version: "1", metric_code: "WIRE_GAP", unit: "mm", enabled: true, approval_state: "TEST_ONLY", specification_ids: ["spec-1"], standard_reference: "依据", rule_snapshot: task.rule_snapshot }];
    });
    await render(<RecipesPage api={api} commands={new Commands(api)} data={workspace} user={user} params={new URLSearchParams()} refresh={async () => {}} />);
    const histBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "版本履历")!;
    await act(async () => histBtn.click());
    expect(document.querySelector(".modal .modal-footer")).toBeNull();
    expect(document.querySelectorAll(".modal button[aria-label='关闭']")).toHaveLength(1);
  });
});
