import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Badge } from "../ui/Badge";
import { formatAlarmActor } from "../live/alarmTypes";
import { LivePages } from "../live/LivePages";
import { Specifications } from "../live/CatalogPages";
import { CableTrace } from "../live/CableTrace";
import { ApiClient, Commands, emptyWorkspace, type Person, type Workspace } from "../live/api";

const chartMocks = vi.hoisted(() => ({
  setOption: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  dispatchAction: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("echarts", () => ({ init: () => chartMocks, format: { encodeHTML: (v: string) => v } }));

describe("UI10 full-system list/detail deduplication & display improvements", () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalEnv = process.env.VITE_ENABLED_METRICS;

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(node);
    });
  }

  beforeEach(() => {
    process.env.VITE_ENABLED_METRICS = ""; // explicit WIRE_GAP mode even when CLI passes VITE_ENABLED_METRICS=ALL
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    if (originalEnv === undefined) delete process.env.VITE_ENABLED_METRICS;
    else process.env.VITE_ENABLED_METRICS = originalEnv;
    vi.restoreAllMocks();
  });

  const adminUser: Person = {
    id: "u-admin",
    username: "admin",
    name: "质量管理员",
    factory_id: "f1",
    permissions: ["data:read", "task:write", "catalog:write", "rules:write", "alarms:read", "alarms:write"],
  };

  it("maps semantic Badge tones (ok/danger/warn/info/neutral) to colored badge classes and filters unenabled device credentials", () => {
    act(() => {
      root.render(
        <div>
          <Badge tone="ok">正常</Badge>
          <Badge tone="danger">严重</Badge>
          <Badge tone="warn">待办</Badge>
          <Badge tone="info">提示</Badge>
        </div>
      );
    });
    const badges = [...host.querySelectorAll(".badge")];
    expect(badges[0].className).toContain("green");
    expect(badges[1].className).toContain("red");
    expect(badges[2].className).toContain("amber");
    expect(badges[3].className).toContain("blue");

    // P0 #13: hides unenabled HY-DG-01 and HY-BY-01 in single-metric WIRE_GAP mode
    expect(formatAlarmActor("设备凭据（HY-DG-01、HY-JX-01、HY-BY-01）", "cred-1")).toBe("设备凭据（HY-JX-01）");
    expect(formatAlarmActor("设备凭据（HY-DG-01、HY-JX-01、HY-BY-01）", "cred-1", "HY-JX-01")).toBe("设备凭据（HY-JX-01）");
  });

  it("deduplicates TaskDetail panels, appends rule unit, hides single-option filters, and marks CREATED tasks with pre-ingested samples", async () => {
    const api = new ApiClient();
    const task = {
      id: "task-001",
      task_code: "202611300008",
      spool_id: "sp-1",
      original_spool_id: "sp-1",
      work_order_id: "wo-1",
      specification_id: "spec-1",
      process_id: "proc-jx",
      device_id: "HY-JX-01",
      metric_code: "WIRE_GAP",
      state: "CREATED",
      creation_source: "MANUAL",
      data_environment: "SIMULATED",
      planned_length_m: "500",
      version: 1,
      created_at: "2026-11-30T01:00:00Z",
      rule_snapshot: { comparison: { operator: "LE", lower: null, upper: "3" } },
      context_snapshot: {
        spool_code: "SP-001",
        external_code: "WO-001",
        specification: { id: "spec-1", code: "YJV-35", name: "高压铜芯", voltage_kv: "35", conductor_area_mm2: "400", core_count: 1 },
      },
      measurements: { total: 5, valid: 5, invalid: 0, failed: 0, unevaluated: 0, quarantined: 0, minimum: "1.1", maximum: "2.2", average: "1.6", latest_sample_at: "2026-11-30T01:05:00Z" },
    } as any;

    const workspace: Workspace = {
      ...emptyWorkspace,
      orders: [{ id: "wo-1", external_code: "WO-001", specification_id: "spec-1", created_at: "" } as any],
      spools: [{ id: "sp-1", spool_code: "SP-001", work_order_id: "wo-1", specification_id: "spec-1", created_at: "" } as any],
      tasks: [task],
      catalog: {
        ...emptyWorkspace.catalog,
        product_specification: [{ id: "spec-1", code: "YJV-35", name: "高压铜芯", voltage_kv: "35", conductor_area_mm2: "400", core_count: 1, shield_structure: "WIRE", enabled: true } as any],
        inspection_process: [{ id: "proc-jx", code: "JX", name: "铜丝屏蔽" } as any],
        production_line: [{ id: "line-1", name: "屏蔽一线" } as any],
        device: [{ id: "HY-JX-01", name: "铜丝间隙检测仪", metric_code: "WIRE_GAP", process_id: "proc-jx", line_id: "line-1", enabled: true } as any],
        specification_applicability: [{ specification_id: "spec-1", process_id: "proc-jx", metric_code: "WIRE_GAP" } as any],
      },
    };

    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.startsWith("/production/tasks?")) {
        return { items: [{ ...task, current_spool_code: "SP-001", current_order_code: "WO-001" }], total: 1, spools: 1, waiting: 1, running: 0, ended: 0, page: 1 };
      }
      if (path.startsWith("/tasks/task-001/odm-source")) {
        return { line_id: "7f001122-3344-5566-7788-99aabbccdde0", device_id: "HY-JX-01", created_at: "2026-11-30T01:05:00Z" };
      }
      if (path.startsWith("/tasks/task-001/activity")) {
        return { task_id: "task-001", task_state: "CREATED", device_id: "HY-JX-01", connection_state: "OFFLINE", sampling_state: "HAS_RECENT_SAMPLES", latest: null };
      }
      if (path.startsWith("/task-details/task-001")) {
        return {
          plan: null,
          encounter: null,
          transitions: [{ from_state: "CREATED", to_state: "CREATED", reason: "", occurred_at: "2026-11-30T01:02:00Z", actor_id: "cred-1", actor_name: "设备凭据（HY-DG-01、HY-JX-01、HY-BY-01）" }],
          measurements: task.measurements,
        };
      }
      if (path.startsWith("/task-associations/task-001")) {
        return { task, changes: [] };
      }
      return { items: [], total: 0, has_more: false };
    });

    // 1. #tasks list: hides single-option 检测项目/设备/产线 filters & shows 已有预传采样 hint & inline sample count
    await render(
      <LivePages
        route="tasks"
        params={new URLSearchParams()}
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={adminUser}
        refresh={async () => {}}
      />
    );
    expect(host.querySelector('select[name="metric_code"]')).toBeNull();
    expect(host.querySelector('select[name="device_id"]')).toBeNull();
    expect(host.textContent).toContain("已有预传采样");
    expect(host.textContent).toContain("样本 5 · 有效 5");

    // 2. #task?id=task-001: deduplicated panels, unit appended ("≤ 3 mm"), compact ODM source, no 创建时原盘 when unchanged, no HY-DG-01 leak
    await render(
      <LivePages
        route="task"
        params={new URLSearchParams("id=task-001")}
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={adminUser}
        refresh={async () => {}}
      />
    );
    expect(host.textContent).toContain("≤ 3 mm");
    expect(host.textContent).toContain("7f001122…");
    expect(host.textContent).not.toContain("7f001122-3344-5566-7788-99aabbccdde0");
    expect(host.textContent).not.toContain("创建时原盘");
    expect(host.textContent).not.toContain("关联版本：1 · 创建时盘号");
    expect(host.textContent).not.toContain("HY-DG-01");

    // 3. #detection?metric=jx&task=task-001 with 0 valid samples: shows 暂无有效采样 & empty-chart Note instead of "— — — mm"
    vi.spyOn(api, "request").mockResolvedValue({ items: [], total: 0, has_more: false, next_cursor: null, as_of: "2026-11-30T01:05:00Z" });
    await render(
      <LivePages
        route="detection"
        params={new URLSearchParams("metric=jx&task=task-001")}
        api={api}
        commands={new Commands(api)}
        data={{ ...workspace, tasks: [{ ...task, measurements: { ...task.measurements, total: 0, valid: 0, minimum: null, maximum: null } }] }}
        user={adminUser}
        refresh={async () => {}}
      />
    );
    expect(host.textContent).toContain("暂无有效采样");
    expect(host.textContent).toContain("本任务当前尚无采样记录");
    expect(host.textContent).not.toContain("— — —");
    const headers = [...host.querySelectorAll(".detection-record-panel th")].map(th => th.textContent);
    expect(headers).toEqual(["采样时间", "米数位置", "接收时间", "值 / 单位", "有效性 / 判定", "操作"]);
  });

  it("replaces 未填写 / 未填写 spam in Specifications, diffs Revisions snapshots, and deduplicates empty CableTrace process cells", async () => {
    const api = new ApiClient();
    const specList = [
      {
        id: "spec-1",
        code: "YJV-110",
        name: "高压交联电缆",
        voltage_kv: "110",
        conductor_area_mm2: "800",
        core_count: 1,
        shield_structure: "WIRE",
        cable_model: "",
        customer_code: "",
        enabled: true,
        version: 2,
      },
    ];
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.startsWith("/catalog/specifications?")) {
        return { items: specList, total: 1, page: 1, limit: 20, as_of: "2026-11-30T01:00:00Z" };
      }
      if (path === "/catalog/specifications/spec-1") {
        return { ...specList[0], applicability: [{ process_id: "proc-jx", metric_code: "WIRE_GAP" }] };
      }
      if (path.includes("/revisions")) {
        return {
          items: [
            {
              version: 2,
              reason: "更新截面积",
              actor_id: "u-admin",
              actor_name: "管理员",
              recorded_at: "2026-11-30T02:00:00Z",
              snapshot: { code: "YJV-110", name: "高压交联电缆", conductor_area_mm2: "800", enabled: true },
            },
            {
              version: 1,
              reason: "初始建档",
              actor_id: "u-admin",
              actor_name: "管理员",
              recorded_at: "2026-11-30T01:00:00Z",
              snapshot: { code: "YJV-110", name: "高压交联电缆", conductor_area_mm2: "630", enabled: true },
            },
          ],
          page: 1,
          limit: 10,
          total: 2,
        };
      }
      if (path.startsWith("/spool-summaries/sp-empty")) {
        return {
          root_id: "sp-empty",
          members: [{ id: "sp-empty", spool_code: "SP-EMPTY", work_order_id: "wo-1", specification_id: "spec-1" }],
          tasks: [],
          measurements: [],
          reassociations: [],
        };
      }
      return { items: [], total: 0, has_more: false };
    });

    const workspace: Workspace = {
      ...emptyWorkspace,
      orders: [{ id: "wo-1", external_code: "WO-1", specification_id: "spec-1", created_at: "" } as any],
      spools: [{ id: "sp-empty", spool_code: "SP-EMPTY", work_order_id: "wo-1", specification_id: "spec-1", created_at: "" } as any],
      catalog: {
        ...emptyWorkspace.catalog,
        product_specification: specList as any,
        inspection_process: [{ id: "proc-jx", code: "JX", name: "铜丝屏蔽" } as any],
        specification_applicability: [{ specification_id: "spec-1", process_id: "proc-jx", metric_code: "WIRE_GAP" } as any],
      },
    };

    await render(
      <Specifications
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={adminUser}
        refresh={async () => {}}
        params={new URLSearchParams()}
      />
    );
    expect(host.textContent).not.toContain("未填写 / 未填写");

    // Render specification detail -> click 查看快照 on v2 -> highlights changed conductor_area_mm2 (630 -> 800)
    await render(
      <Specifications
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={adminUser}
        refresh={async () => {}}
        params={new URLSearchParams("id=spec-1")}
      />
    );
    const snapBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "查看版本")!;
    await act(async () => snapBtn.click());
    expect(document.body.textContent).toContain("相比 v1 的变更项");
    expect(document.body.textContent).toContain("630");
    expect(document.body.textContent).toContain("800");

    // Empty CableTrace process card shows single empty-task message without repeating "铜丝屏蔽间隙：未分配任务" or single-option metric select
    await render(
      <CableTrace
        api={api}
        commands={new Commands(api)}
        data={workspace}
        user={adminUser}
        refresh={async () => {}}
        id="sp-empty"
      />
    );
    expect(host.textContent).toContain("本盘尚未分配铜丝屏蔽间隙检测任务。");
    expect(host.textContent).not.toContain("铜丝屏蔽间隙：未分配任务");
    expect(host.querySelectorAll("select").length).toBe(1);
  });
});
