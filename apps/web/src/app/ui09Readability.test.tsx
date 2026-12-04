import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnomalyRecords } from "../live/AnomalyRecords";
import { Specifications } from "../live/CatalogPages";
import { Measurements } from "../live/Measurements";
import { RecipesPage } from "../live/RecipesPage";
import { SheathResult } from "../live/SheathResult";
import { ShortIdCopy, shortIdText } from "../live/ShortIdCopy";
import { TemplatesConfigPage } from "../live/TemplatesConfigPage";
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

describe("UI09 full-site page, modal, and drawer operator readability", () => {
  let host: HTMLDivElement;
  let root: Root;

  const user: Person = {
    id: "u1",
    username: "admin",
    name: "质量管理员",
    factory_id: "F1",
    permissions: ["data:read", "task:write", "catalog:write", "rules:write", "alarms:write", "reports:write", "quality:write"],
  };

  const uuidAlarmId = "a38f91c2-4d19-4b88-9021-f8e1a2b3c4d5";
  const uuidRecordId = "807ba1a6-f213-3e33-9a1b-0090bff366db";
  const uuidTaskId = "8e36d238-f23f-4693-8e2d-f2d55e93c0b6";

  const spec = {
    id: "spec-1",
    code: "SP-110",
    name: "110kV单芯",
    voltage_kv: "110",
    conductor_area_mm2: "800",
    core_count: 1,
    shield_structure: "wire",
    enabled: true,
  };

  const device = {
    id: "HY-JX-01",
    name: "铜丝间隙检测仪",
    model: "ODM-JX",
    metric_code: "WIRE_GAP",
    process_id: "proc-jx",
    line_id: "line-1",
    enabled: true,
    data_environment: "SIMULATED",
  };

  const task: Task = {
    id: uuidTaskId,
    task_code: "202611300001",
    work_order_id: "wo-1",
    spool_id: "spool-1",
    canonical_spool_id: "spool-1",
    current_spool_code: "P-20261130-01",
    current_order_code: "WO-20261130-01",
    specification_id: "spec-1",
    process_id: "proc-jx",
    device_id: "HY-JX-01",
    metric_code: "WIRE_GAP",
    recipe_version_id: "rec-1",
    planned_length_m: "500",
    state: "ENDED",
    version: "1",
    data_environment: "SIMULATED",
    created_at: "2026-11-30T00:00:00Z",
    started_at: "2026-11-30T00:01:00Z",
    ended_at: "2026-11-30T00:10:00Z",
    rule_snapshot: {
      approval_state: "TEST_ONLY",
      method_id: "sim-wire-gap-direct.v1",
      method_version: "1",
      comparison: { operator: "LE", lower: null, upper: "3" },
    },
    context_snapshot: {
      specification: spec,
      device,
      spool_code: "P-20261130-01",
      external_code: "WO-20261130-01",
    },
  };

  const workspace: Workspace = {
    ...emptyWorkspace,
    orders: [{ id: "wo-1", external_code: "WO-20261130-01", specification_id: "spec-1", created_at: "2026-11-30T00:00:00Z" }],
    spools: [{ id: "spool-1", spool_code: "P-20261130-01", work_order_id: "wo-1", specification_id: "spec-1", version: "1", created_at: "2026-11-30T00:00:00Z" }],
    tasks: [task],
    catalog: {
      product_specification: [spec],
      device: [device],
      recipes: [],
      inspection_process: [{ id: "proc-jx", name: "铜丝屏蔽工序" }],
      production_line: [{ id: "line-1", name: "一号产线" }],
      specification_applicability: [{ specification_id: "spec-1", process_id: "proc-jx", metric_code: "WIRE_GAP" }],
    },
  };

  async function render(node: ReactNode) {
    await act(async () => {
      root.render(node);
    });
  }

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.querySelectorAll(".overlay, .drawer-overlay").forEach(el => el.remove());
    vi.restoreAllMocks();
  });

  it("formats 36-char UUIDs as #8-char short codes with one-click copy while preserving human business codes", async () => {
    expect(shortIdText("ALR-TEST-001")).toBe("ALR-TEST-001");
    expect(shortIdText(uuidAlarmId)).toBe("#a38f91c2…");

    await render(
      <div>
        <ShortIdCopy value="ALR-TEST-001" />
        <ShortIdCopy value={uuidAlarmId} />
      </div>
    );
    expect(host.textContent).toContain("ALR-TEST-001");
    expect(host.textContent).toContain("#a38f91c2…");
    expect(host.textContent).not.toContain(uuidAlarmId);
    expect(host.querySelectorAll("button.short-id-copy")).toHaveLength(1);
  });

  it("replaces raw 36-char UUIDs and device codes in Alarms table, drawer, and modals with short codes and Chinese device names", async () => {
    const api = new ApiClient();
    const uuidAlarm = {
      id: uuidAlarmId,
      factory_id: "F1",
      device_id: "HY-JX-01",
      task_id: uuidTaskId,
      spool_id: "spool-1",
      work_order_id: "wo-1",
      source_alarm_key: "ALARM:HY-JX-01",
      alarm_type: "QUALITY",
      metric_code: "WIRE_GAP",
      severity: "CRITICAL" as const,
      lifecycle: "ACTIVE" as const,
      handling_state: "PROCESSING" as const,
      sample_count: 5,
      start_position_m: "10.0",
      end_position_m: "12.5",
      peak_value: "3.85",
      unit: "mm",
      acknowledged_at: "2026-11-30T01:02:00Z",
      acknowledged_by: "质量管理员（admin）",
      triggered_at: "2026-11-30T01:00:00Z",
      recovered_at: null,
      version: 1,
      created_at: "2026-11-30T01:00:00Z",
    };
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.startsWith("/alarms?")) return { items: [uuidAlarm], has_more: false, next_cursor: null };
      if (path === `/alarms/${uuidAlarmId}`) {
        return {
          ...uuidAlarm,
          actions: [
            {
              id: "act-1",
              action: "TRIGGER",
              actor_id: "SYSTEM",
              actor_name: "质量检测引擎",
              from_state: "PENDING",
              to_state: "PENDING",
              opinion: "连续超限采样毛刺防抖聚合，触发质量报警",
              evidence_refs: null,
              occurred_at: "2026-11-30T01:00:00Z",
            },
          ],
        };
      }
      return { items: [], total: 0, has_more: false, next_cursor: null };
    });

    await render(<AnomalyRecords api={api} data={workspace} params={new URLSearchParams()} user={user} />);
    expect(host.textContent).toContain("#a38f91c2…");
    expect(host.textContent).not.toContain(uuidAlarmId);
    expect(host.textContent).toContain("铜丝间隙检测仪（HY-JX-01）");

    // Open drawer -> title uses short code, no raw 36-char UUID in visible text
    const detailBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("轨迹详情"))!;
    await act(async () => detailBtn.click());
    const drawer = document.querySelector(".drawer")!;
    expect(drawer.querySelector("h2")?.textContent).toBe("报警事件详情 · #a38f91c2…");
    expect(drawer.textContent).not.toContain(uuidAlarmId);
    expect(drawer.textContent).not.toContain("毛刺防抖");

    // Open handle modal -> title uses short code
    const handleBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("登记处置"))!;
    await act(async () => handleBtn.click());
    const modal = document.querySelector(".modal")!;
    expect(modal.querySelector("#modal-title")?.textContent).toBe("登记报警处置意见与整改方案 · #a38f91c2…");
  });

  it("keeps raw JSON collapsed by default in History measurement drawer while showing copyable short ID and Chinese device name", async () => {
    const api = new ApiClient();
    const m: Measurement = {
      id: uuidRecordId,
      ingest_order: "1",
      value: "2.45",
      unit: "mm",
      metric_code: "WIRE_GAP",
      quality_result: "PASS",
      evaluation_reason: "WITHIN_TOLERANCE",
      receipt_status: "STORED",
      eligibility: "TEST_ONLY",
      position_eligibility: "UNVERIFIED",
      received_at: "2026-11-30T01:00:02Z",
      raw_payload: {
        task_id: uuidTaskId,
        device_id: "HY-JX-01",
        record_id: uuidRecordId,
        sample_time: "2026-11-30T01:00:01Z",
        position_m: "15",
        position_quality: "UNKNOWN",
        data_status: "VALID",
        data_environment: "SIMULATED",
        capture_sequence: "1",
        recipe_version_id: null,
        values: [],
      },
    };
    vi.spyOn(api, "request").mockResolvedValue({ items: [m], total: 1, has_more: false, next_cursor: null, as_of: "2026-11-30T01:05:00Z" });

    await render(<Measurements api={api} data={workspace} params={new URLSearchParams()} />);
    expect(host.textContent).toContain("铜丝间隙检测仪（HY-JX-01）");

    const btn = [...host.querySelectorAll("button")].find(b => b.textContent === "详情")!;
    await act(async () => btn.click());
    const drawer = document.querySelector(".drawer")!;
    expect(drawer.textContent).toContain("记录编号");
    expect(drawer.textContent).toContain("#807ba1a6…");
    expect(drawer.querySelector("details.ux-technical")?.hasAttribute("open")).toBe(false);
  });

  it("formats SheathResult pairing timestamps to Beijing time, shortens sample UUIDs, and translates method names", async () => {
    await render(
      <SheathResult
        result={{
          status: "VERIFIED",
          value: "3.12",
          unit: "mm",
          method: "sheath-a-mean-minus-b-mean.meter-time.v3",
          validation_version: "v3",
          reason: "中心核对一致",
          pair: {
            aMean: "46.24",
            bMean: "40.00",
            delayMs: 1200,
            syncRevision: 2,
            aAt: "2026-11-30T05:48:40.994809Z",
            bAt: "2026-11-30T05:48:39.794809Z",
            aId: uuidRecordId,
            bId: uuidAlarmId,
          },
        }}
      />
    );
    expect(host.textContent).toContain("2026-11-30 13:48:40.994809");
    expect(host.textContent).not.toContain("2026-11-30T05:48:40.994809Z");
    expect(host.textContent).toContain("前后双测径差值核算法");
    expect(host.textContent).not.toContain("sheath-a-mean-minus-b-mean");
    expect(host.textContent).toContain("#807ba1a6…");
  });

  it("renders catalog snapshot, recipe history, and template history modals with modal-wide and single close button", async () => {
    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/revisions/")) {
        return { items: [{ version: "1", recorded_at: "2026-11-30T00:00:00Z", actor_id: "u1", actor_name: "管理员", reason: "初始化", request_id: uuidAlarmId, snapshot: spec }], total: 1, page: 1, limit: 10 };
      }
      if (path.endsWith("/versions")) return { versions: [], events: [] };
      if (path === "/recipes") {
        return [{ id: "rec-1", code: "R-JX", name: "铜丝间隙标准", revision: "V1.0", version: "1", metric_code: "WIRE_GAP", unit: "mm", enabled: true, approval_state: "TEST_ONLY", specification_ids: ["spec-1"], standard_reference: "依据", rule_snapshot: task.rule_snapshot }];
      }
      return { ...spec, version: "1", cable_model: "", customer_code: "", product_type: "", description: "", applicability: [{ process_id: "proc-jx", metric_code: "WIRE_GAP" }] };
    });

    await render(<Specifications api={api} commands={new Commands(api)} data={workspace} user={user} params={new URLSearchParams("id=spec-1")} refresh={async () => {}} />);
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "查看版本")!.click());
    expect(document.querySelector(".modal.modal-wide")).not.toBeNull();
    expect(document.querySelector(".modal .modal-footer")).toBeNull();
    expect(document.querySelector(".modal")?.textContent).toContain("#a38f91c2…");

    await render(<RecipesPage api={api} commands={new Commands(api)} data={workspace} user={user} params={new URLSearchParams()} refresh={async () => {}} />);
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "版本履历")!.click());
    expect(document.querySelector(".modal.modal-wide")).not.toBeNull();
    expect(document.querySelector(".modal .modal-footer")).toBeNull();

    await render(<TemplatesConfigPage api={api} commands={new Commands(api)} data={workspace} user={user} refresh={async () => {}} />);
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent?.includes("版本履历"))!.click());
    expect(document.querySelector(".modal.modal-wide")).not.toBeNull();
    expect(document.querySelector(".modal .modal-footer")).toBeNull();
  });
});
