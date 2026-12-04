import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Measurements } from "../live/Measurements";
import { SheathDetection } from "../live/SheathDetection";
import { ProductionTasks } from "../live/ProductionPages";
import { LivePages } from "../live/LivePages";
import { ServerList } from "../live/ServerLists";
import { CableTrace, type SpoolSummary } from "../live/CableTrace";
import { OperationsPage, DeviceCatalog } from "../live/OperationsPages";
import { TaskForm } from "../live/TaskForms";
import { labelPng, type TaskLabel } from "../live/taskLabelFiles";
import { ReportingAnalytics, ReportingReports } from "../live/reporting/ReportingPages";
import { planPages, renderPage } from "../live/reporting/render";
import type { Snapshot } from "../live/reporting/model";
import { ApiClient, Commands, emptyWorkspace, type Measurement, type Person, type Task, type Workspace } from "../live/api";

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

describe("UI04 removal of data source / environment labels across 4181 frontend", () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalEnv = process.env.VITE_ENABLED_METRICS;
  const drawnTexts: string[] = [];

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(node);
    });
  }

  function assertNoSourceLabels(text: string) {
    expect(text).not.toContain("外部输入");
    expect(text).not.toContain("设备采集");
    expect(text).not.toContain("数据环境");
    expect(text).not.toContain("数据来源");
  }

  const user: Person = {
    id: "u1",
    username: "admin",
    name: "管理员",
    factory_id: "F1",
    permissions: ["data:read", "task:write", "catalog:write", "reports:write"],
  };

  const spec = {
    id: "spec-1",
    code: "S-35",
    name: "35kV单芯",
    voltage_kv: "35",
    conductor_area_mm2: "300",
    core_count: 1,
    shield_structure: "wire",
    enabled: true,
  };

  const device = {
    id: "HY-JX-01",
    name: "铜丝间隙仪",
    model: "JX-1",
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
    measurements: {
      task_id: "task-1",
      total: 2,
      valid: 2,
      invalid: 0,
      passed: 1,
      failed: 1,
      unevaluated: 0,
      quarantined: 0,
      first_sample_at: "2026-11-30T00:01:00Z",
      latest_sample_at: "2026-11-30T00:05:00Z",
      minimum: "1.2",
      maximum: "3.4",
      mean: "2.3",
      unit: "mm",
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
      recipes: [
        {
          id: "rec-1",
          code: "R-JX",
          name: "铜丝间隙标准",
          revision: "V1.0",
          metric_code: "WIRE_GAP",
          unit: "mm",
          enabled: true,
          approval_state: "TEST_ONLY",
          specification_ids: ["spec-1"],
          rule_snapshot: task.rule_snapshot,
        } as any,
      ],
      inspection_process: [{ id: "proc-jx", name: "铜丝屏蔽" }],
      production_line: [{ id: "line-1", name: "一号产线" }],
      specification_applicability: [{ specification_id: "spec-1", process_id: "proc-jx", metric_code: "WIRE_GAP" }],
    },
  };

  const sampleRow = (id: string, env?: string): Measurement => ({
    id,
    ingest_order: id,
    value: "2.10",
    unit: "mm",
    metric_code: "WIRE_GAP",
    quality_result: "PASS",
    evaluation_reason: null,
    receipt_status: "STORED",
    eligibility: "EFFECTIVE",
    position_eligibility: "UNVERIFIED",
    received_at: "2026-11-30T00:02:00Z",
    raw_payload: {
      task_id: "task-1",
      device_id: "HY-JX-01",
      record_id: id,
      sample_time: "2026-11-30T00:02:00Z",
      position_m: "12.5",
      position_quality: "UNKNOWN",
      data_status: "VALID",
      data_environment: env as any,
      capture_sequence: id,
      recipe_version_id: "rec-1",
      values: [],
    },
  });

  beforeEach(() => {
    process.env.VITE_ENABLED_METRICS = "ALL";
    drawnTexts.length = 0;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      font: "",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      textAlign: "left",
      measureText: (s: string) => ({ width: String(s).length * 7 }),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      roundRect: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      arc: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      clip: vi.fn(),
      setLineDash: vi.fn(),
      drawImage: vi.fn(),
      scale: vi.fn(),
      fillText: (text: string) => {
        drawnTexts.push(String(text));
      },
    }) as any);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => {
      cb(new Blob(["png"], { type: "image/png" }));
    });
    (window as any).JsBarcode = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    process.env.VITE_ENABLED_METRICS = originalEnv ?? "ALL";
    vi.restoreAllMocks();
  });

  it("removes source column, badge, and filter from detection & history measurement views", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "request").mockResolvedValue({
      items: [sampleRow("1", "SIMULATED"), sampleRow("2", undefined)],
      total: 2,
      has_more: false,
      next_cursor: null,
      as_of: "2026-11-30T00:10:00Z",
    });

    await render(<Measurements api={api} data={workspace} params={new URLSearchParams()} />);
    const historyHeaders = [...host.querySelectorAll("th")].map(th => th.textContent);
    expect(historyHeaders).not.toContain("来源");
    assertNoSourceLabels(host.textContent || "");

    await render(<Measurements api={api} data={workspace} task={task} params={new URLSearchParams("metric=jx&task=task-1")} live />);
    const liveHeaders = [...host.querySelectorAll("th")].map(th => th.textContent);
    expect(liveHeaders).not.toContain("来源");
    assertNoSourceLabels(host.textContent || "");
  });

  it("removes source column and badge from sheath detection view", async () => {
    const api = new ApiClient();
    const sheathTask = { ...task, metric_code: "SHEATH_THICKNESS" };
    vi.spyOn(api, "request").mockResolvedValue({
      items: [
        {
          ...sampleRow("1", "SIMULATED"),
          metric_code: "OVALITY",
          sheath_result: { status: "VERIFIED", value: "2.15", unit: "mm", method: "sheath-v3", validation_version: "1", reason: "ok", pair: { aMean: "40", bMean: "37.85", delayMs: 100 } },
        },
      ],
      total: 1,
      has_more: false,
      next_cursor: null,
      as_of: "2026-11-30T00:10:00Z",
    });

    await render(<SheathDetection api={api} task={sheathTask} />);
    const headers = [...host.querySelectorAll("th")].map(th => th.textContent);
    expect(headers).not.toContain("数据来源");
    assertNoSourceLabels(host.textContent || "");
  });

  it("removes source labels from tasks, grouped work-order tasks, task detail, task form, and barcode PNG", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.startsWith("/production/tasks")) {
        return { items: [task], total: 1, spools: 1, page: 1, running: 0, waiting: 0, ended: 1 };
      }
      if (path.includes("/odm-source")) return null;
      if (path.startsWith("/task-associations/")) return { task, changes: [] };
      if (path.startsWith("/task-details/")) {
        return { plan: null, encounter: null, transitions: [], measurements: task.measurements };
      }
      return { items: [], tasks: [], connections: [], as_of: "2026-11-30T00:10:00Z" };
    });

    await render(
      <ProductionTasks
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={user}
        refresh={async () => {}}
        params={new URLSearchParams()}
      />
    );
    assertNoSourceLabels(host.textContent || "");

    await render(
      <ProductionTasks
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={user}
        refresh={async () => {}}
        params={new URLSearchParams("id=wo-1&tab=tasks&work_order_id=wo-1")}
        embedded
        context={{ route: "workorders", params: { id: "wo-1", tab: "tasks", work_order_id: "wo-1" } }}
      />
    );
    assertNoSourceLabels(host.textContent || "");

    await render(
      <LivePages
        route="task"
        params={new URLSearchParams("id=task-1")}
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={user}
        refresh={async () => {}}
      />
    );
    assertNoSourceLabels(host.textContent || "");

    await render(
      <TaskForm
        commands={new Commands(api)}
        data={workspace}
        initialOrder="wo-1"
        initialSpool="spool-1"
        refresh={async () => {}}
        close={() => {}}
      />
    );
    assertNoSourceLabels(document.body.textContent || "");

    drawnTexts.length = 0;
    const labelItem: TaskLabel = {
      barcode: "HYT1-202611300001",
      task_id: "task-1",
      task_code: "202611300001",
      work_order_id: "wo-1",
      order_code: "WO-001",
      spool_code: "P-001",
      process_id: "proc-jx",
      metric_code: "WIRE_GAP",
      device_id: "HY-JX-01",
      state: "CREATED",
      data_environment: "SIMULATED",
      association_version: "1",
      specification: spec,
    };
    await labelPng(labelItem, "铜丝屏蔽");
    assertNoSourceLabels(drawnTexts.join(" "));
    expect(drawnTexts.join(" ")).not.toContain("来源：");
  });

  it("removes source labels from cable list, cable trace, operations monitor, and device catalog", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.startsWith("/production/spools")) {
        return {
          items: [
            {
              id: "spool-1",
              spool_code: "P-001",
              external_code: "WO-001",
              specification_id: "spec-1",
              state: "COMPLETED",
              environments: ["SIMULATED"],
              metrics: ["WIRE_GAP"],
              identity_count: 1,
              task_count: 1,
              waiting_count: 0,
              running_count: 0,
              ended_count: 1,
              cancelled_count: 0,
              created_at: "2026-11-30T00:00:00Z",
            },
          ],
          total: 1,
          page: 1,
          limit: 20,
          tasks: 1,
          running_tasks: 0,
          as_of: "2026-11-30T00:10:00Z",
        };
      }
      if (path.startsWith("/spool-summaries/")) {
        const summary: SpoolSummary = {
          root_id: "spool-1",
          requested_id: "spool-1",
          as_of: "2026-11-30T00:10:00Z",
          scope_hash: "h1",
          members: [{ id: "spool-1", spool_code: "P-001", version: "1", work_order_id: "wo-1", external_code: "WO-001", specification_id: "spec-1", created_at: "" }],
          tasks: [task],
          measurements: [task.measurements! as any],
        };
        return summary;
      }
      return { tasks: [task], connections: [{ device_id: "HY-JX-01", online: true, last_heartbeat_at: "2026-11-30T00:09:00Z" }], as_of: "2026-11-30T00:10:00Z" };
    });

    await render(<ServerList kind="spools" api={api} data={workspace} params={new URLSearchParams()} />);
    assertNoSourceLabels(host.textContent || "");

    await render(<CableTrace api={api} data={workspace} commands={new Commands(api)} refresh={async () => {}} user={user} id="spool-1" />);
    assertNoSourceLabels(host.textContent || "");

    await render(<OperationsPage api={api} data={workspace} />);
    assertNoSourceLabels(host.textContent || "");

    await render(<DeviceCatalog data={workspace} />);
    assertNoSourceLabels(host.textContent || "");
  });

  it("removes source filter from analytics/reports controls and omits source row on A4 sign page", async () => {
    const snapshot = {
      report_code: "RPT-20261130-01",
      captured_at: "2026-11-30T01:00:00Z",
      generated_by: "admin",
      snapshot_hash: "abc123",
      scope: { kind: "DAILY", anchor: "2026-11-30", label: "2026-11-30 日报", from: "2026-11-29T16:00:00Z", to: "2026-11-30T16:00:00Z", bucket: "HOUR", order_id: "", environment: "", presentation: { supplier: "测试厂家", recipient: "客户单位", title: "质量检测报告", trends: false, details: false } },
      presentation: { supplier: "测试厂家", recipient: "客户单位", title: "质量检测报告", trends: false, details: false },
      totals: { total: 10, valid: 10, invalid: 0, passed: 10, failed: 0, unevaluated: 0, quarantined: 0 },
      orders: workspace.orders as any,
      spools: workspace.spools as any,
      tasks: [task as any],
      metrics: [{ metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1", total: 10, valid: 10, invalid: 0, passed: 10, failed: 0, unevaluated: 0, quarantined: 0, minimum: 1.1, maximum: 2.4, average: 1.8 }],
      spoolMetrics: [{ spool_id: "spool-1", metric_code: "WIRE_GAP", unit: "mm", total: 10, valid: 10, invalid: 0, passed: 10, failed: 0, unevaluated: 0, quarantined: 0, minimum: 1.1, maximum: 2.4, average: 1.8 }],
      taskStats: [{ task_id: "task-1", metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1", total: 10, valid: 10, invalid: 0, passed: 10, failed: 0, unevaluated: 0, quarantined: 0, minimum: 1.1, maximum: 2.4, average: 1.8, first_sample_at: "2026-11-30T00:01:00Z", latest_sample_at: "2026-11-30T00:05:00Z" }],
      issues: [],
      trace: { high_watermark: "10", last_sample: "2026-11-30T00:05:00Z" },
    } as unknown as Snapshot;

    const api = new ApiClient();
    vi.spyOn(api, "all").mockResolvedValue([]);
    vi.spyOn(api, "request").mockImplementation(async path => {
      if (path.startsWith("/reporting/preview")) return snapshot;
      return { items: [], total: 0 };
    });

    await render(<ReportingAnalytics api={api} user={user} data={workspace} />);
    assertNoSourceLabels(host.textContent || "");
    expect(host.querySelector('select[aria-label="数据来源"]')).toBeNull();

    await render(<ReportingReports api={api} user={user} data={workspace} params={new URLSearchParams()} />);
    assertNoSourceLabels(host.textContent || "");
    expect(host.querySelector('select[aria-label="数据来源"]')).toBeNull();

    drawnTexts.length = 0;
    const pages = planPages(snapshot);
    pages.forEach((p, idx) => {
      renderPage(snapshot, p, idx, pages.length);
    });
    assertNoSourceLabels(drawnTexts.join(" "));
  });
});
