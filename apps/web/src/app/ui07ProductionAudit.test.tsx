import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiClient,
  Commands,
  eligibilityLabel,
  emptyWorkspace,
  ruleText,
  type Measurement,
  type Person,
  type Recipe,
  type Task,
  type Workspace,
} from "../shared/api";
import { recipeStandardSummaryNote } from "../shared/metricScope";
import { businessGroupByKey } from "./nav";
import { formatAlarmActor } from "../live/alarmTypes";
import { recordGraphic } from "../live/DefectRecordGraphic";
import { TaskLabels } from "../live/TaskLabels";
import { RecipesPage } from "../live/RecipesPage";
import { ImportConfiguration } from "../live/ImportConfiguration";
import { LivePages } from "../live/LivePages";
import { methodDisplayLabel, ruleText as reportRuleText } from "../live/reporting/model";

describe("UI07 production readiness audit across pages, modals, and drawers", () => {
  let host: HTMLDivElement;
  let root: Root | undefined;

  const adminUser: Person = {
    id: "u1",
    name: "张管理",
    username: "admin",
    factory_id: "f1",
    permissions: ["data:read", "task:write", "catalog:write", "rules:write", "reports:write"],
  };

  const viewerUser: Person = {
    ...adminUser,
    id: "u2",
    username: "viewer",
    permissions: ["data:read"],
  };

  async function render(node: ReactNode) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(node);
    });
  }

  beforeEach(() => {
    vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    host?.remove();
    document.querySelectorAll(".overlay").forEach(el => el.remove());
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("formats rule limits, eligibility, and simulator actors cleanly without dev tags", () => {
    const text = ruleText({
      approval_state: "TEST_ONLY",
      method_id: "test-jx",
      method_version: "1",
      comparison: { operator: "LE", lower: null, upper: "3.0000" },
    });
    expect(text).toBe("≤ 3");
    expect(text).not.toContain("未批准规则");
    expect(text).not.toContain("· 1");

    expect(eligibilityLabel("TEST_ONLY")).toBe("有效记录");
    expect(eligibilityLabel("EFFECTIVE")).toBe("正式有效");
    expect(recipeStandardSummaryNote()).not.toContain("未批准规则");
    expect(formatAlarmActor(null, "b1-simulator")).toBe("采集端自动同步");
    expect(methodDisplayLabel("test-jx")).toBe("铜丝间隙在线量测方法");
    expect(
      reportRuleText(
        { approval_state: "TEST_ONLY", comparison: { lower: null, upper: "3" } },
        "mm"
      )
    ).toBe("≤ 3 mm");
  });

  it("removes SIM02 internal code from defect geometry captions", () => {
    const task = {
      id: "t1",
      task_code: "202611300001",
      state: "ENDED",
      version: "1",
      metric_code: "WIRE_GAP",
      rule_snapshot: {
        approval_state: "TEST_ONLY",
        method_id: "test-jx",
        method_version: "1",
        comparison: { operator: "LE", lower: null, upper: "3" },
      },
      context_snapshot: { specification: { id: "s1", code: "SP-110" } },
    } as unknown as Task;
    const rec = {
      id: "r1",
      metric_code: "WIRE_GAP",
      value: "3.5",
      unit: "mm",
      quality_result: "FAIL",
      receipt_status: "STORED",
      raw_payload: {
        task_id: "t1",
        sample_time: "2026-11-30T01:00:00.000Z",
        position_m: "10",
        data_status: "VALID",
        data_environment: "SIMULATED",
        device_id: "HY-JX-01",
        raw: {
          data: {
            simulation_model: "SIM02",
            algorithm: "sim-wire-gap-direct.v1",
            observation: { wire_gap_mm: "3.5" },
          },
        },
      },
    } as unknown as Measurement;
    const graphic = recordGraphic(rec, task);
    expect(graphic.geometry).toEqual({ kind: "gap", gap: "3.5" });
    expect(graphic.geometryReason).not.toContain("SIM02");
  });

  it("cleans simulator and validation memos in TaskDetail, OdmSource, DiscoveryPage, and Metrics", async () => {
    const spec = {
      id: "spec-1",
      code: "SP-110",
      name: "110kV测试缆",
      voltage_kv: "110",
      conductor_area_mm2: "800",
      core_count: 1,
      shield_structure: "wire",
      enabled: true,
    };
    const dev = {
      id: "HY-JX-01",
      name: "铜丝间隙检测仪",
      model: "HY-JX",
      metric_code: "WIRE_GAP",
      process_id: "proc-jx",
      line_id: "line-jx",
      enabled: true,
      data_environment: "SIMULATED",
    };
    const task: Task = {
      id: "task-1",
      task_code: "202611300001",
      work_order_id: "wo-1",
      spool_id: "sp-1",
      specification_id: "spec-1",
      process_id: "proc-jx",
      device_id: "HY-JX-01",
      metric_code: "WIRE_GAP",
      recipe_version_id: "rcp-1",
      planned_length_m: "100",
      state: "ENDED",
      version: "1",
      data_environment: "SIMULATED",
      created_at: "2026-11-30T01:00:00Z",
      started_at: "2026-11-30T01:01:00Z",
      ended_at: "2026-11-30T01:10:00Z",
      end_reason: "done",
      rule_snapshot: {
        approval_state: "TEST_ONLY",
        method_id: "test-jx",
        method_version: "1",
        comparison: { operator: "LE", lower: null, upper: "3" },
      },
      context_snapshot: {
        specification: spec,
        device: dev,
        spool_code: "SP-001",
        external_code: "WO-001",
      },
    };
    const ws: Workspace = {
      ...structuredClone(emptyWorkspace),
      catalog: {
        product_specification: [spec],
        device: [dev],
        recipes: [],
        inspection_process: [{ id: "proc-jx", name: "铜丝屏蔽工位" }],
        production_line: [{ id: "line-jx", name: "铜丝屏蔽产线A" }],
        specification_applicability: [{ specification_id: "spec-1", process_id: "proc-jx", metric_code: "WIRE_GAP" }],
      },
      tasks: [task],
      spools: [{ id: "sp-1", spool_code: "SP-001", work_order_id: "wo-1", specification_id: "spec-1", created_at: "2026-11-30T00:00:00Z" }],
      orders: [{ id: "wo-1", external_code: "WO-001", specification_id: "spec-1", created_at: "2026-11-30T00:00:00Z" }],
    };

    const api = new ApiClient();
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/odm-source")) {
        return { line_id: "ORD-20261130-01", device_id: "HY-JX-01", created_at: "2026-11-30T01:01:00Z" };
      }
      if (path.startsWith("/task-details/")) {
        return {
          plan: null,
          encounter: null,
          transitions: [
            {
              from_state: "CREATED",
              to_state: "RUNNING",
              reason: "",
              occurred_at: "2026-11-30T01:01:00Z",
              actor_id: "b1-simulator",
            },
          ],
          measurements: { total: 0, valid: 0, invalid: 0, failed: 0, unevaluated: 0, quarantined: 0, latest_sample_at: null, minimum: null, maximum: null },
        };
      }
      if (path.startsWith("/task-associations/")) {
        return { task, changes: [] };
      }
      if (path.startsWith("/discovery-profiles")) {
        return [{ device_id: "HY-JX-01", enabled: true, specification_id: "spec-1", recipe_version_id: null, version: "1" }];
      }
      return null as any;
    });

    await render(
      <LivePages
        route="task"
        params={new URLSearchParams("id=task-1")}
        api={api}
        commands={new Commands(api)}
        data={ws}
        user={adminUser}
        refresh={async () => {}}
      />
    );
    expect(host.textContent).not.toContain("打开接入工具");
    expect(host.textContent).not.toContain("接入工具");
    expect(host.textContent).not.toContain("lineId");
    expect(host.textContent).not.toContain("b1-simulator");
    expect(host.textContent).toContain("采集端自动同步");
    expect(host.textContent).toContain("采集完成正常结束");

    await act(async () => {
      root!.render(
        <LivePages
          route="devices"
          params={new URLSearchParams("view=auto")}
          api={api}
          commands={new Commands(api)}
          data={ws}
          user={adminUser}
          refresh={async () => {}}
        />
      );
    });
    expect(host.textContent).toContain("铜丝屏蔽产线A");
    expect(host.textContent).not.toContain("尚待核实");

    await act(async () => {
      root!.render(
        <LivePages
          route="metrics"
          params={new URLSearchParams()}
          api={api}
          commands={new Commands(api)}
          data={ws}
          user={adminUser}
          refresh={async () => {}}
        />
      );
    });
    expect(host.textContent).not.toContain("本地参考资料");
    expect(host.textContent).not.toContain("生产适用性");
    expect(host.textContent).not.toContain("未批准规则");
  });

  it("cleans TaskLabels modal, RecipesPage new modal default, ImportConfiguration, and keeps reserved MES/Sync entries", async () => {
    const api = new ApiClient();
    const recipe: Recipe = {
      id: "r1",
      code: "JX-V1.0",
      name: "铜丝间隙标准配方",
      revision: "V1.0",
      version: "1",
      enabled: true,
      metric_code: "WIRE_GAP",
      approval_state: "TEST_ONLY",
      unit: "mm",
      specification_ids: [],
      standard_reference: "企业内控标准",
      rule_snapshot: {
        approval_state: "TEST_ONLY",
        method_id: "test-jx",
        method_version: "1",
        comparison: { operator: "LE", lower: null, upper: "3" },
      },
    };
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/task-labels")) {
        return {
          order: { id: "wo-1", external_code: "WO-001" },
          as_of: "2026-11-30T02:00:00Z",
          items: [
            {
              task_id: "t1",
              task_code: "202611300001",
              state: "CREATED",
              spool_id: "sp-1",
              spool_code: "SP-001",
              work_order_id: "wo-1",
              external_code: "WO-001",
              process_id: "proc-jx",
              metric_code: "WIRE_GAP",
              device_id: "HY-JX-01",
              data_environment: "SIMULATED",
              barcode: "HYT1:202611300001",
            },
          ],
        };
      }
      if (path === "/recipes") return [recipe];
      return [] as any;
    });

    await render(
      <TaskLabels api={api} data={structuredClone(emptyWorkspace)} orderId="wo-1" close={() => {}} />
    );
    const labelModalText = document.body.textContent || "";
    expect(labelModalText).not.toContain("扫码台");
    expect(labelModalText).not.toContain("尚待现场验证");
    await act(async () => root!.unmount());
    root = undefined;

    await render(
      <RecipesPage
        api={api}
        commands={new Commands(api)}
        data={structuredClone(emptyWorkspace)}
        user={adminUser}
        refresh={async () => {}}
        params={new URLSearchParams()}
      />
    );
    expect(host.textContent).not.toContain("规则待批准");
    expect(host.textContent).not.toContain("未批准规则");
    const newBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "新增配方")!;
    await act(async () => newBtn.click());
    const textarea = document.querySelector("textarea")!;
    expect(textarea.value).toBe("");
    expect(textarea.value).not.toContain("用户确认配置标准");
    await act(async () => root!.unmount());
    root = undefined;

    expect(businessGroupByKey("device").items).toEqual([["devices", "设备档案"]]);
    vi.stubEnv("VITE_ENABLED_METRICS", "ALL");
    await render(<ImportConfiguration api={api} user={viewerUser} />);
    expect(host.textContent).not.toContain("catalog:write");

    const deviceNavItems = businessGroupByKey("device").items.map(([r]) => r);
    expect(deviceNavItems).toEqual(["devices", "connections"]);
    expect(deviceNavItems).not.toContain("mes");
    expect(deviceNavItems).not.toContain("sync");
  });
});
