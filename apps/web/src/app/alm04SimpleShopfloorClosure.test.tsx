import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnomalyRecords } from "../live/AnomalyRecords";
import { ProductionTasks } from "../live/ProductionPages";
import { ApiClient, ApiError, Commands, emptyWorkspace, type Person, type Task } from "../live/api";

let root: Root;
let host: HTMLDivElement;

const qualityUser: Person = {
  id: "u-qa",
  username: "qa",
  name: "质检员",
  factory_id: "factory-local",
  permissions: ["data:read", "alarms:read", "alarms:write", "task:write", "reports:read"],
};

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  vi.restoreAllMocks();
});

describe("ALM04 minimal shopfloor alarm photo drawer, paging and task voiding", () => {
  it("displays real server summary KPIs (>100), supports cursor pagination, and renders embedded capture photos inside drawer", async () => {
    const api = new ApiClient();
    const page1Alarm = {
      id: "alarm-p1",
      factory_id: "factory-local",
      device_id: "HY-JX-01",
      task_id: "task-jx-1",
      spool_id: "spool-1",
      work_order_id: "wo-1",
      source_alarm_key: "ALARM:1",
      alarm_type: "QUALITY",
      metric_code: "WIRE_GAP",
      severity: "CRITICAL" as const,
      lifecycle: "ACTIVE" as const,
      handling_state: "PENDING" as const,
      sample_count: 2,
      start_position_m: "125.40",
      end_position_m: "125.60",
      peak_value: "4.20",
      unit: "mm",
      acknowledged_at: null,
      acknowledged_by: null,
      triggered_at: "2026-12-18T06:13:45.000Z",
      recovered_at: null,
      version: 1,
      created_at: "2026-12-18T06:13:45.000Z",
    };
    const page2Alarm = { ...page1Alarm, id: "alarm-p2", start_position_m: "10.00", end_position_m: "10.00" };

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-wire-photo");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(api, "requestBlob").mockResolvedValue(new Blob(["img"], { type: "image/jpeg" }));
    const reqSpy = vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path === "/alarms?limit=50") {
        return {
          items: [page1Alarm],
          total: 61,
          summary: { pending: 60, processing: 15, reviewed: 130, open: 75, total: 205 },
          has_more: true,
          next_cursor: "alarm-p1",
        };
      }
      if (path === "/alarms?limit=50&after_id=alarm-p1") {
        return {
          items: [page2Alarm],
          total: 61,
          summary: { pending: 60, processing: 15, reviewed: 130, open: 75, total: 205 },
          has_more: false,
          next_cursor: null,
        };
      }
      if (path === "/alarms/alarm-p1") {
        return {
          ...page1Alarm,
          actions: [],
          record_ids: ["rec-1", "rec-2"],
          peak_record_id: "rec-1",
          follow_up: {
            first_sample_time: "2026-12-18T06:13:40.000Z",
            last_sample_time: "2026-12-18T06:13:45.000Z",
            next_sample: {
              sample_time: "2026-12-18T06:16:13.000Z",
              gap_seconds: 148,
              position_m: "126.30",
              value: "2.10",
              unit: "mm",
              data_status: "VALID",
              quality_result: "PASS",
            },
          },
        };
      }
      if (path.startsWith("/measurements?")) {
        return {
          items: [
            {
              id: "rec-1",
              ingest_order: "1",
              has_image: true,
              value: "4.20",
              unit: "mm",
              metric_code: "WIRE_GAP",
              quality_result: "FAIL",
              evaluation_reason: null,
              receipt_status: "STORED",
              eligibility: "EFFECTIVE",
              position_eligibility: "VERIFIED",
              received_at: "2026-12-18T06:13:45.000Z",
              raw_payload: {
                task_id: "task-jx-1",
                device_id: "HY-JX-01",
                record_id: "src-1",
                sample_time: "2026-12-18T06:13:40.000Z",
                position_m: "125.40",
                position_quality: "KNOWN",
                data_status: "VALID",
                data_environment: "REAL",
                capture_sequence: "1",
                recipe_version_id: null,
                values: [{ metric_code: "WIRE_GAP", value: "4.20", unit: "mm", data_status: "VALID", reason_code: null }],
              },
            },
            {
              id: "rec-2",
              ingest_order: "2",
              has_image: true,
              value: "3.95",
              unit: "mm",
              metric_code: "WIRE_GAP",
              quality_result: "FAIL",
              evaluation_reason: null,
              receipt_status: "STORED",
              eligibility: "EFFECTIVE",
              position_eligibility: "VERIFIED",
              received_at: "2026-12-18T06:13:46.000Z",
              raw_payload: {
                task_id: "task-jx-1",
                device_id: "HY-JX-01",
                record_id: "src-2",
                sample_time: "2026-12-18T06:13:45.000Z",
                position_m: "125.60",
                position_quality: "KNOWN",
                data_status: "VALID",
                data_environment: "REAL",
                capture_sequence: "2",
                recipe_version_id: null,
                values: [{ metric_code: "WIRE_GAP", value: "3.95", unit: "mm", data_status: "VALID", reason_code: null }],
              },
            },
          ],
          total: 2,
          has_more: false,
          next_cursor: null,
        };
      }
      return {};
    });

    const data = {
      ...emptyWorkspace,
      catalog: {
        ...emptyWorkspace.catalog,
        device: [{ id: "HY-JX-01", name: "铜丝间隙设备", model: "M", metric_code: "WIRE_GAP", process_id: "P1", line_id: "L1", enabled: true, data_environment: "REAL" }],
      },
    };

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(<AnomalyRecords api={api} data={data} params={new URLSearchParams()} user={qualityUser} />);
    });

    // Uncapped server summary counts
    const kpiVals = [...host.querySelectorAll(".alarm-kpis .kpi-value")].map(n => n.textContent);
    expect(kpiVals).toEqual(["60", "15", "130"]);
    expect(host.textContent).toContain("共 61 起");

    // Open drawer -> embedded photo + multi-photo navigation + follow-up banner
    const handleBtn = [...host.querySelectorAll<HTMLButtonElement>("tbody button")].find(b => b.textContent === "处理")!;
    await act(async () => handleBtn.click());
    const drawer = document.querySelector(".drawer")!;
    expect(drawer.textContent).toContain("设备抓拍原图");
    expect(drawer.textContent).toContain("第 1 / 2 张");
    expect(drawer.textContent).toContain("125.4 m");
    expect(drawer.textContent).toContain("4.20 mm");
    expect(drawer.querySelector(".alarm-photo-stage img")?.getAttribute("src")).toBe("blob:mock-wire-photo");
    expect(drawer.textContent).toContain("下一条采样合格");
    expect(drawer.textContent).toContain("2 分 28 秒");
    const contextQuery = () => new URLSearchParams(drawer.querySelector<HTMLAnchorElement>(".alarm-followup-link a")!.hash.split("?")[1]);
    expect(contextQuery().get("focus_record_id")).toBe("rec-1");
    expect(contextQuery().get("task_id")).toBe("task-jx-1");
    expect(contextQuery().get("from")).toBe("2026-12-18T06:08:40.000Z");
    expect(contextQuery().get("to")).toBe("2026-12-18T06:21:14.000Z");
    expect(contextQuery().has("alarm_id")).toBe(false);

    // Quick-fill remark chip works in 1 click
    const quickTagBtn = [...drawer.querySelectorAll("button")].find(b => b.textContent?.includes("+ 水珠反光"))!;
    expect(quickTagBtn).toBeTruthy();
    await act(async () => quickTagBtn.click());
    expect(drawer.querySelector<HTMLTextAreaElement>("textarea[name=opinion]")?.value).toBe("水珠反光");

    const nextImgBtn = [...drawer.querySelectorAll("button")].find(b => b.textContent === "下一张")!;
    await act(async () => nextImgBtn.click());
    expect(drawer.textContent).toContain("第 2 / 2 张");
    expect(drawer.textContent).toContain("125.6 m");
    expect(drawer.textContent).toContain("3.95 mm");
    expect(contextQuery().get("focus_record_id")).toBe("rec-2");
    await act(async () => [...drawer.querySelectorAll("button")].find(b => b.textContent === "看峰值")!.click());
    expect(contextQuery().get("focus_record_id")).toBe("rec-1");

    // Close drawer and paginate to page 2
    const closeBtn = [...drawer.querySelectorAll("button")].find(b => b.textContent?.includes("关闭"))!;
    await act(async () => closeBtn.click());

    const nextPageBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "下一页")!;
    await act(async () => nextPageBtn.click());
    expect(reqSpy).toHaveBeenCalledWith("/alarms?limit=50&after_id=alarm-p1", undefined, {}, expect.any(AbortSignal));
    expect(host.textContent).toContain("10 m 处");
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it("allows voiding and restoring ended tasks on #tasks while hiding void button on running tasks", async () => {
    const api = new ApiClient();
    const commands = new Commands(api);
    const runSpy = vi.spyOn(commands, "run").mockResolvedValue({ ok: true });

    const endedTask: Task = {
      id: "t-ended",
      task_code: "202612180001",
      odm_line_id: "SIM-RW-01",
      work_order_id: "wo-1",
      spool_id: "sp-1",
      specification_id: "spec-1",
      process_id: "P1",
      device_id: "HY-JX-01",
      metric_code: "WIRE_GAP",
      recipe_version_id: null,
      planned_length_m: null,
      state: "ENDED",
      report_excluded: false,
      version: "3",
      rule_snapshot: { approval_state: "APPROVED", method_id: null, method_version: null, comparison: null, parameters: { source: "DEVICE_PROCESS_WIDTH" } },
      data_environment: "SIMULATED",
      created_at: "2026-12-18T05:00:00Z",
      started_at: "2026-12-18T05:01:00Z",
      ended_at: "2026-12-18T05:30:00Z",
      context_snapshot: {
        specification: { id: "spec-1", name: "测试规格", voltage_kv: "10", conductor_area_mm2: "120", core_count: 1, shield_structure: "wire", enabled: true },
        device: { id: "HY-JX-01", name: "铜丝间隙设备", model: "M", metric_code: "WIRE_GAP", process_id: "P1", line_id: "L1", enabled: true, data_environment: "SIMULATED" },
        spool_code: "SIM-RW-01",
        external_code: "SIM-RW-01",
      },
    };
    const runningTask: Task = { ...endedTask, id: "t-running", odm_line_id: "SIM-RW-02", state: "RUNNING", ended_at: null };
    const voidedTask: Task = { ...endedTask, id: "t-voided", odm_line_id: "SIM-RW-03", report_excluded: true, version: "4" };

    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.startsWith("/production/tasks?")) {
        return { items: [endedTask, runningTask, voidedTask], total: 3, waiting: 0, running: 1, ended: 2, page: 1, limit: 20 };
      }
      return {};
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(
        <ProductionTasks
          api={api}
          commands={commands}
          data={emptyWorkspace}
          user={qualityUser}
          refresh={async () => {}}
          params={new URLSearchParams()}
        />
      );
    });

    expect(host.textContent).toContain("已作废（不计入报告）");
    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows[0].textContent).toContain("作废");
    expect(rows[1].textContent).not.toContain("作废");
    expect(rows[2].textContent).toContain("恢复计入");

    // Void endedTask
    const voidBtn = [...rows[0].querySelectorAll("button")].find(b => b.textContent === "作废")!;
    await act(async () => voidBtn.click());
    const modal = document.querySelector(".modal")!;
    const reasonInput = modal.querySelector<HTMLInputElement>("input[name=reason]")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(reasonInput, "试机作废");
      reasonInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      modal.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(runSpy).toHaveBeenCalledWith("/tasks/t-ended:void", { reason: "试机作废" }, "3");

    // Restore voidedTask (re-query live row after reload)
    const liveRows = [...host.querySelectorAll("tbody tr")];
    const restoreBtn = [...liveRows[2].querySelectorAll("button")].find(b => b.textContent === "恢复计入")!;
    await act(async () => restoreBtn.click());
    expect(runSpy).toHaveBeenCalledWith("/tasks/t-voided:restore", {}, "4");
  });

  it("isolates drawer drafts across rapid alarm switches and refreshes photos on 412 version mismatch", async () => {
    const api = new ApiClient();
    const alarmA = {
      id: "alarm-A",
      factory_id: "factory-local",
      device_id: "HY-JX-01",
      task_id: "task-1",
      spool_id: "sp-1",
      work_order_id: "wo-1",
      source_alarm_key: "ALARM:A",
      alarm_type: "QUALITY",
      metric_code: "WIRE_GAP",
      severity: "CRITICAL" as const,
      lifecycle: "ACTIVE" as const,
      handling_state: "PENDING" as const,
      sample_count: 1,
      start_position_m: "10.00",
      end_position_m: "10.00",
      peak_value: "4.10",
      unit: "mm",
      acknowledged_at: null,
      acknowledged_by: null,
      triggered_at: "2026-12-18T06:00:00.000Z",
      recovered_at: null,
      version: 1,
      created_at: "2026-12-18T06:00:00.000Z",
    };
    const alarmB = { ...alarmA, id: "alarm-B", start_position_m: "50.00", end_position_m: "50.00", version: 2 };

    let resolveHandleA!: (v: any) => void;
    let resolveInitialDetailB!: (v: any) => void;
    let detailBCalls = 0;
    let detailBVersion = 2;
    let handleBAttempts = 0;

    vi.spyOn(api, "request").mockImplementation(async (path: string, _body?: unknown, headers?: Record<string, string>) => {
      if (path.startsWith("/alarms?")) {
        return { items: [alarmA, alarmB], total: 2, summary: { pending: 2, processing: 0, reviewed: 0, open: 2, total: 2 }, has_more: false, next_cursor: null };
      }
      if (path === "/alarms/alarm-A") {
        return { ...alarmA, actions: [] };
      }
      if (path === "/alarms/alarm-B") {
        detailBCalls++;
        if (detailBCalls === 1) {
          return new Promise(res => { resolveInitialDetailB = res; });
        }
        return { ...alarmB, version: detailBVersion, sample_count: detailBVersion >= 4 ? 3 : 2, actions: [] };
      }
      if (path === "/alarms/alarm-A:handle") {
        return new Promise(res => { resolveHandleA = res; });
      }
      if (path === "/alarms/alarm-B:handle") {
        handleBAttempts++;
        if (handleBAttempts === 1) {
          // Operator confirmed v3 after late initial detail refresh, then server advanced to v4 concurrently -> 412
          expect(headers?.["If-Match"]).toBe("3");
          detailBVersion = 4;
          throw new ApiError("报警在查看期间新增了超限测点", 412, "ALARM_VERSION_MISMATCH");
        }
        expect(headers?.["If-Match"]).toBe("4");
        return { id: "alarm-B", handling_state: "REVIEWED", disposition: "FALSE_ALARM", version: 5 };
      }
      if (path.startsWith("/measurements?")) {
        return { items: [], total: 0, has_more: false, next_cursor: null };
      }
      return {};
    });

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(<AnomalyRecords api={api} data={emptyWorkspace} params={new URLSearchParams()} user={qualityUser} />);
    });

    // Open Alarm A and submit (stays in-flight)
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("tbody button")].filter(b => b.textContent === "处理");
    await act(async () => buttons[0].click());
    let drawer = document.querySelector(".drawer")!;
    await act(async () => drawer.querySelector<HTMLInputElement>("input[name=disposition][value=REWORK]")!.click());
    await act(async () => {
      drawer.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    // Close drawer while A is still in-flight, immediately open Alarm B (list showed v2) and pick FALSE_ALARM before B's detail resolves
    const closeBtn = [...drawer.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes("关闭"))!;
    await act(async () => closeBtn.click());
    const buttonsAfter = [...host.querySelectorAll<HTMLButtonElement>("tbody button")].filter(b => b.textContent === "处理");
    await act(async () => buttonsAfter[1].click());
    drawer = document.querySelector(".drawer")!;
    await act(async () => drawer.querySelector<HTMLInputElement>("input[name=disposition][value=FALSE_ALARM]")!.click());
    const textarea = drawer.querySelector<HTMLTextAreaElement>("textarea[name=opinion]")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "B的水珠反光备注");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Now Alarm A finishes -> MUST NOT wipe Alarm B's draft or switch Alarm B's drawer!
    await act(async () => {
      resolveHandleA({ id: "alarm-A", handling_state: "REVIEWED", disposition: "REWORK", version: 2 });
    });
    expect(drawer.querySelector<HTMLTextAreaElement>("textarea[name=opinion]")!.value).toBe("B的水珠反光备注");
    expect(drawer.querySelector<HTMLInputElement>("input[name=disposition][value=FALSE_ALARM]")!.checked).toBe(true);

    // P0-01-B: In-flight detail B resolves with newer version 3 (2 samples) while form is dirty -> MUST NOT silently upgrade If-Match!
    await act(async () => {
      resolveInitialDetailB({ ...alarmB, version: 3, sample_count: 2, actions: [] });
    });
    expect(drawer.textContent).toContain("已核对最新抓拍");
    const submitBtn = [...drawer.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "确认结案")!;
    expect(submitBtn.disabled).toBe(true);

    // Operator explicitly confirms reviewing new photos -> unlocks v3
    const confirmNewPhotoBtn = [...drawer.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "已核对最新抓拍")!;
    await act(async () => confirmNewPhotoBtn.click());
    expect(submitBtn.disabled).toBe(false);

    // Submit Alarm B with If-Match: 3 -> server returns 412 (now v4, 3 samples), locking submit again until operator confirms v4!
    await act(async () => {
      drawer.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(drawer.textContent).toContain("报警在查看期间新增了超限测点");
    expect(drawer.querySelector<HTMLTextAreaElement>("textarea[name=opinion]")!.value).toBe("B的水珠反光备注");
    expect(drawer.textContent).toContain("共 3 点");
    expect(submitBtn.disabled).toBe(true);

    const confirmV4Btn = [...drawer.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "已核对最新抓拍")!;
    await act(async () => confirmV4Btn.click());
    await act(async () => {
      drawer.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(handleBAttempts).toBe(2);
  });
});
