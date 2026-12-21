import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiClient, Commands, emptyWorkspace, taskOrderLabel, type Person, type Task, type Workspace } from "../live/api";
import { LivePages } from "../live/LivePages";

vi.mock("echarts", () => ({
  init: () => ({
    setOption: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    isDisposed: () => false,
    dispatchAction: vi.fn(),
  }),
}));

const spec = {
  id: "spec-1",
  code: "YJV-35",
  name: "铜芯电缆",
  voltage_kv: "35",
  conductor_area_mm2: "400",
  core_count: 1,
  shield_structure: "wire",
  enabled: true,
};
const device = {
  id: "HY-JX-01",
  name: "铜丝间隙检测仪",
  line_id: "line-1",
  process_id: "proc-1",
  model: "WIE-TS",
  metric_code: "WIRE_GAP",
  enabled: true,
  data_environment: "SIMULATED",
};
const rule = {
  method_id: "inspur-gap-http.v1",
  method_version: "1",
  approval_state: "APPROVED",
  parameters: { source: "DEVICE_PROCESS_WIDTH", unit: "mm" },
  comparison: null,
};
const baseTask: Task = {
  id: "task-shop-1",
  task_code: "202612200001",
  odm_line_id: "RW-TYPO-9",
  effective_task_order_no: "RW-TYPO-9",
  current_spool_code: "SP-CUSTOM-01",
  current_order_code: "RW-TYPO-9",
  work_order_id: "wo-1",
  original_work_order_id: "wo-1",
  spool_id: "sp-1",
  original_spool_id: "sp-1",
  association_version: "1",
  specification_id: spec.id,
  metric_code: "WIRE_GAP",
  process_id: "proc-1",
  device_id: "HY-JX-01",
  recipe_version_id: null,
  planned_length_m: "500",
  state: "ENDED",
  version: "3",
  data_environment: "SIMULATED",
  rule_snapshot: rule,
  created_at: "2026-12-20T01:00:00Z",
  started_at: "2026-12-20T01:00:00Z",
  ended_at: "2026-12-20T01:10:00Z",
  context_snapshot: {
    odm_line_id: "RW-TYPO-9",
    device,
    specification: spec,
    spool_code: "RW-TYPO-9",
    external_code: "RW-TYPO-9",
  },
};

function makeWorkspace(tasks: Task[] = [baseTask], devEnabled = true): Workspace {
  return {
    ...emptyWorkspace,
    tasks,
    orders: [{ id: "wo-1", external_code: "RW-TYPO-9", specification_id: spec.id, created_at: baseTask.created_at }],
    spools: [{ id: "sp-1", spool_code: "SP-CUSTOM-01", work_order_id: "wo-1", specification_id: spec.id, created_at: baseTask.created_at }],
    catalog: {
      product_specification: [spec],
      device: [{ ...device, enabled: devEnabled }],
      production_line: [{ id: "line-1", name: "一号屏蔽产线" }],
      inspection_process: [{ id: "proc-1", name: "铜丝屏蔽工序" }],
      specification_applicability: [{ specification_id: spec.id, process_id: "proc-1", metric_code: "WIRE_GAP" }],
      recipes: [],
    },
  };
}

const writer: Person = {
  id: "u-1",
  username: "quality",
  name: "质检员",
  factory_id: "F01",
  permissions: ["task:write", "data:read", "reports:read", "reports:write", "alarms:read", "alarms:write"],
};

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubEnv("VITE_ENABLED_METRICS", "WIRE_GAP");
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

test("taskOrderLabel 在同工单换盘时保留设备单号，跨工单改单号后优先显示新工单号", () => {
  // 1. 同工单仅换盘（work_order_id === original_work_order_id，association_version 升至 2）
  const spoolOnlyChanged: Partial<Task> = {
    ...baseTask,
    association_version: "2",
    work_order_id: "wo-1",
    original_work_order_id: "wo-1",
    odm_line_id: "RW-ORDER-01",
    effective_task_order_no: "RW-ORDER-01",
    current_spool_code: "SPOOL-B",
    current_order_code: "WO-DISPATCH-01",
  };
  expect(taskOrderLabel(spoolOnlyChanged)).toBe("RW-ORDER-01");

  // 2. 跨工单更正单号（work_order_id !== original_work_order_id），即使盘号不同也优先显示更正后的单号
  const orderCorrected: Partial<Task> = {
    ...baseTask,
    association_version: "2",
    work_order_id: "wo-2",
    original_work_order_id: "wo-1",
    odm_line_id: "RW-TYPO-9",
    effective_task_order_no: "RW-RIGHT-0",
    current_spool_code: "SP-CUSTOM-01",
    current_order_code: "RW-RIGHT-0",
  };
  expect(taskOrderLabel(orderCorrected)).toBe("RW-RIGHT-0");
});

test("检测页展示停车原地重拍与计米清零人话提醒，且未接计米器恒 0 不误报停车", async () => {
  const api = new ApiClient();
  vi.spyOn(api, "request").mockImplementation(async (path: string) => {
    if (path.includes("view=trend")) {
      return {
        view: "trend",
        total: 4,
        has_more: false,
        next_cursor: null,
        as_of: "2026-12-20T01:10:00Z",
        summary: {
          task_id: baseTask.id,
          total: 4,
          valid: 4,
          invalid: 0,
          quarantined: 0,
          failed: 2,
          passed: 2,
          unevaluated: 0,
          minimum: "1.8000000000",
          maximum: "3.5800000000",
          unit: "mm",
        },
        items: [
          {
            id: "rec-4",
            ingest_order: "4",
            sample_time: "2026-12-20T01:04:00.000000Z",
            received_at: "2026-12-20T01:04:01.000000Z",
            receipt_status: "STORED",
            data_status: "VALID",
            position_m: "0",
            frame_key: "f-4",
            motion_state: null,
            position_event: "METER_RESET",
            meter_state: "MOVING",
            value: "1.80",
            unit: "mm",
            quality_result: "PASS",
            evaluation_reason: null,
          },
          {
            id: "rec-3",
            ingest_order: "3",
            sample_time: "2026-12-20T01:03:00.000000Z",
            received_at: "2026-12-20T01:03:01.000000Z",
            receipt_status: "STORED",
            data_status: "VALID",
            position_m: "120",
            frame_key: "f-3",
            motion_state: "STATIONARY_REPEAT",
            position_event: null,
            meter_state: "MOVING",
            value: "3.58",
            unit: "mm",
            quality_result: "FAIL",
            evaluation_reason: "ABOVE_UPPER",
          },
          {
            id: "rec-2",
            ingest_order: "2",
            sample_time: "2026-12-20T01:02:00.000000Z",
            received_at: "2026-12-20T01:02:01.000000Z",
            receipt_status: "STORED",
            data_status: "VALID",
            position_m: "120",
            frame_key: "f-2",
            motion_state: "STATIONARY_REPEAT",
            position_event: null,
            meter_state: "MOVING",
            value: "3.58",
            unit: "mm",
            quality_result: "FAIL",
            evaluation_reason: "ABOVE_UPPER",
          },
          {
            id: "rec-1",
            ingest_order: "1",
            sample_time: "2026-12-20T01:01:00.000000Z",
            received_at: "2026-12-20T01:01:01.000000Z",
            receipt_status: "STORED",
            data_status: "VALID",
            position_m: null,
            frame_key: "f-1",
            motion_state: "STATIONARY_REPEAT",
            position_event: null,
            meter_state: "UNCONNECTED_ZERO",
            value: "1.90",
            unit: "mm",
            quality_result: "PASS",
            evaluation_reason: null,
          },
        ],
      };
    }
    if (path.startsWith("/measurements?")) {
      return { items: [], total: 4, has_more: false, next_cursor: null, as_of: "2026-12-20T01:10:00Z" };
    }
    return { observation_seconds: 30, task_state: "ENDED", communication: "ONLINE", sampling: "IDLE", latest: null };
  });

  await render(
    <LivePages
      api={api}
      commands={new Commands(api)}
      data={makeWorkspace()}
      user={writer}
      refresh={async () => {}}
      route="detection"
      params={new URLSearchParams(`metric=jx&task=${baseTask.id}`)}
    />
  );

  // 仅统计真实停车重拍 2 条（UNCONNECTED_ZERO 不计入停车）
  expect(host.textContent).toContain("机台在 120 m 处原地重拍 2 条（米数未动），疑似停车未关相机");
  expect(host.textContent).toContain("生产中途米数归零或回退 1 次，已自动分段记录");

  const viewBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "查看这批停车记录")!;
  expect(viewBtn).toBeTruthy();
  await act(async () => viewBtn.click());
  expect(document.body.textContent).toContain("停车原地重拍记录");
  expect(document.body.textContent).toContain("共识别出 2 条同米数位置原地重拍记录");
});

test("已结束铜丝间隙任务支持更正单号并保留异名盘号，同时展示计米清零分段提醒", async () => {
  const api = new ApiClient();
  vi.spyOn(api, "request").mockImplementation(async (path: string) => {
    if (path.startsWith("/task-details/")) {
      return {
        plan: null,
        encounter: null,
        transitions: [],
        measurements: {
          total: 6,
          valid: 6,
          invalid: 0,
          failed: 1,
          unevaluated: 0,
          quarantined: 0,
          latest_sample_at: "2026-12-20T01:09:00Z",
          minimum: "1.80",
          maximum: "3.50",
          unit: "mm",
          shopfloor_hints: {
            meter_reset_count: 2,
            stationary_repeat_count: 4,
            stationary_position_count: 2,
            stationary_position_m: "180",
            unconnected_meter: false,
          },
        },
      };
    }
    return null;
  });
  const commands = new Commands(api);
  const run = vi.spyOn(commands, "run").mockResolvedValue({});

  await render(
    <LivePages
      api={api}
      commands={commands}
      data={makeWorkspace()}
      user={writer}
      refresh={async () => {}}
      route="task"
      params={new URLSearchParams(`id=${baseTask.id}`)}
    />
  );

  expect(host.textContent).toContain("生产中途米数归零或回退 2 次，已自动分段记录");
  expect(host.textContent).toContain("机台在 180 m 等 2 处共原地重拍 4 条（米数未动），疑似停车未关相机。");
  const fixBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "更正单号")!;
  expect(fixBtn).toBeTruthy();
  await act(async () => fixBtn.click());

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("更正任务单号");
  const input = dialog.querySelector<HTMLInputElement>('[name="correct_task_order_no"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "RW-RIGHT-0");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  // 保留异名盘号 SP-CUSTOM-01，仅更正工单号为 RW-RIGHT-0
  expect(run).toHaveBeenCalledWith(
    `/tasks/${baseTask.id}:production-info`,
    {
      work_order_code: "RW-RIGHT-0",
      spool_code: "SP-CUSTOM-01",
      specification_id: spec.id,
      planned_length_m: "500",
      reason: "现场单号录入纠错",
      correct_task_order: true,
    },
    "3"
  );
});

test("综合监控在设备误停用时展示暂存提醒，质量报告归档后补入超限展示重出提醒", async () => {
  const api = new ApiClient();
  vi.spyOn(api, "request").mockImplementation(async (path: string) => {
    if (path.startsWith("/operations/overview")) {
      return { as_of: "2026-12-20T01:10:00Z", connections: [], tasks: [] };
    }
    if (path.startsWith("/reporting/reports/")) {
      return {
        id: "11111111-2222-3333-4444-555555555555",
        report_code: "HY-TO-20261220-11111111",
        schema: "REP04.2",
        scope: {
          kind: "TASK_ORDER",
          anchor: "2026-12-20",
          order_id: "",
          line_id: "RW-POST-01",
          environment: "SIMULATED",
          from: null,
          to: null,
          label: "任务单 RW-POST-01",
          bucket: "hour",
        },
        presentation: { supplier: "", recipient: "", title: "", trends: false, details: false },
        captured_at: "2026-12-20T01:05:00Z",
        generated_by: "质检员",
        factory_id: "F01",
        totals: { total: 2, valid: 2, passed: 2, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0 },
        metrics: [],
        taskStats: [],
        timeline: [],
        tasks: [],
        orders: [],
        spools: [],
        exceptions: [],
        trace: { high_watermark: "10", last_sample: "2026-12-20T01:04:00Z" },
        task_order: { line_id: "RW-POST-01", specifications: [], specification_pending_tasks: [] },
        post_report_updates: {
          check_failed: false,
          has_updates: true,
          added_records: 2,
          added_fail_records: 1,
          needs_recheck: true,
          added_task_count: 0,
        },
      };
    }
    return null;
  });

  await render(
    <LivePages
      api={api}
      commands={new Commands(api)}
      data={makeWorkspace([baseTask], false)}
      user={writer}
      refresh={async () => {}}
      route="monitor"
      params={new URLSearchParams()}
    />
  );
  expect(host.textContent).toContain("铜丝间隙检测仪（HY-JX-01） 当前已停用。请重新启用设备后核对待补传记录。");

  await render(
    <LivePages
      api={api}
      commands={new Commands(api)}
      data={makeWorkspace()}
      user={writer}
      refresh={async () => {}}
      route="report"
      params={new URLSearchParams("periodic=11111111-2222-3333-4444-555555555555")}
    />
  );
  expect(host.textContent).toContain("本报告生成后，该范围新补入 2 条记录（含超限 1 条）（旧报告未包含）");
  const reopenLink = [...host.querySelectorAll("a")].find(a => a.textContent === "重新统计并出新版")!;
  expect(reopenLink?.getAttribute("href")).toContain("kind=TASK_ORDER");
  expect(reopenLink?.getAttribute("href")).toContain("line_id=RW-POST-01");
});

test("报警抓拍原图尚在归档补拉中（has_image=false 且含 vendor_pic_path）时拦截无备注盲结案", async () => {
  const api = new ApiClient();
  const handleCalls: unknown[] = [];
  vi.spyOn(api, "request").mockImplementation(async (path: string, body?: unknown) => {
    if (path.startsWith("/alarms?")) {
      return {
        items: [{
          id: "alarm-pending-pic",
          factory_id: "factory-local",
          device_id: "HY-JX-01",
          task_id: baseTask.id,
          spool_id: "sp-1",
          work_order_id: "wo-1",
          source_alarm_key: "ALARM:PIC",
          alarm_type: "QUALITY",
          metric_code: "WIRE_GAP",
          severity: "CRITICAL",
          lifecycle: "ACTIVE",
          handling_state: "PENDING",
          sample_count: 1,
          start_position_m: "18.00",
          end_position_m: "18.00",
          peak_value: "3.65",
          unit: "mm",
          acknowledged_at: null,
          acknowledged_by: null,
          triggered_at: "2026-12-20T01:05:00.000Z",
          recovered_at: null,
          version: 1,
          created_at: "2026-12-20T01:05:00.000Z",
        }],
        total: 1,
        summary: { pending: 1, processing: 0, reviewed: 0, open: 1, total: 1 },
        has_more: false,
        next_cursor: null,
      };
    }
    if (path === "/alarms/alarm-pending-pic") {
      return {
        id: "alarm-pending-pic",
        factory_id: "factory-local",
        device_id: "HY-JX-01",
        task_id: baseTask.id,
        spool_id: "sp-1",
        work_order_id: "wo-1",
        source_alarm_key: "ALARM:PIC",
        alarm_type: "QUALITY",
        metric_code: "WIRE_GAP",
        severity: "CRITICAL",
        lifecycle: "ACTIVE",
        handling_state: "PENDING",
        sample_count: 1,
        start_position_m: "18.00",
        end_position_m: "18.00",
        peak_value: "3.65",
        unit: "mm",
        acknowledged_at: null,
        acknowledged_by: null,
        triggered_at: "2026-12-20T01:05:00.000Z",
        recovered_at: null,
        version: 1,
        created_at: "2026-12-20T01:05:00.000Z",
        actions: [],
      };
    }
    if (path.startsWith("/measurements?")) {
      return {
        items: [{
          id: "rec-pending-pic",
          ingest_order: "10",
          has_image: false,
          vendor_pic_path: "/sys/copperStrip/pic/910099.png",
          value: "3.65",
          unit: "mm",
          metric_code: "WIRE_GAP",
          quality_result: "FAIL",
          evaluation_reason: "ABOVE_UPPER",
          receipt_status: "STORED",
          eligibility: "EFFECTIVE",
          position_eligibility: "VERIFIED",
          received_at: "2026-12-20T01:05:00.000Z",
          raw_payload: {
            task_id: baseTask.id,
            device_id: "HY-JX-01",
            record_id: "910099",
            sample_time: "2026-12-20T01:05:00.000Z",
            position_m: "18.00",
            position_quality: "KNOWN",
            data_status: "VALID",
            data_environment: "SIMULATED",
            capture_sequence: "1",
            recipe_version_id: null,
            values: [{ metric_code: "WIRE_GAP", value: "3.65", unit: "mm", data_status: "VALID", reason_code: null }],
          },
        }],
        total: 1,
        has_more: false,
        next_cursor: null,
      };
    }
    if (path === "/alarms/alarm-pending-pic:handle") {
      handleCalls.push(body);
      return { id: "alarm-pending-pic", handling_state: "REVIEWED", disposition: "FALSE_ALARM" };
    }
    return {};
  });

  await render(
    <LivePages
      api={api}
      commands={new Commands(api)}
      data={makeWorkspace()}
      user={writer}
      refresh={async () => {}}
      route="alarms"
      params={new URLSearchParams()}
    />
  );

  const handleBtn = [...host.querySelectorAll<HTMLButtonElement>("tbody button")].find(b => b.textContent === "处理")!;
  await act(async () => handleBtn.click());
  const drawer = document.querySelector(".drawer")!;
  expect(drawer.textContent).toContain("抓拍原图归档补拉中");

  await act(async () => {
    drawer.querySelector<HTMLInputElement>("input[name=disposition][value=FALSE_ALARM]")!.click();
  });
  await act(async () => {
    drawer.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(handleCalls.length).toBe(0);
  expect(drawer.textContent).toContain("设备抓拍原图尚在归档补拉中；请稍后刷新查看原图，或在备注说明现场人工复查依据");

  const quickChip = [...drawer.querySelectorAll("button")].find(b => b.textContent?.includes("+ 水珠反光"))!;
  await act(async () => quickChip.click());
  await act(async () => {
    drawer.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(handleCalls.length).toBe(1);
});
