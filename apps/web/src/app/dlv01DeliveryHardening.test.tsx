import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeRandomUUID } from "../shared/uuid";
import { AnomalyRecords } from "../live/AnomalyRecords";
import { Measurements } from "../live/Measurements";
import { planPages } from "../live/reporting/render";
import type { Snapshot } from "../live/reporting/model";
import { ApiClient, emptyWorkspace, type Measurement, type Person } from "../live/api";
import { downloadFile } from "../ui/download";

const chartMocks = vi.hoisted(() => ({
  setOption: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
  dispatchAction: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("echarts", () => ({ init: () => chartMocks, format: { encodeHTML: (v: string) => v } }));
vi.mock("../live/ActivityStatus", () => ({ TaskActivityPanel: () => null }));
vi.mock("../ui/download", async importOriginal => ({
  ...(await importOriginal<typeof import("../ui/download")>()),
  downloadFile: vi.fn(),
}));

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const qualityUser: Person = {
  id: "u-qa",
  username: "qa",
  name: "质检员",
  factory_id: "factory-local",
  permissions: ["data:read", "alarms:read", "alarms:write", "task:write", "reports:read"],
};

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("DLV01 customer delivery hardening regressions", () => {
  it("safeRandomUUID generates valid RFC 4122 v4 UUIDs even when crypto.randomUUID is unavailable on plain LAN HTTP", () => {
    const direct = safeRandomUUID();
    expect(direct).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const origRandomUUID = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const seen = new Set<string>();
      for (let i = 0; i < 16; i++) {
        const id = safeRandomUUID();
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        seen.add(id);
      }
      expect(seen.size).toBe(16);
    } finally {
      Object.defineProperty(globalThis.crypto, "randomUUID", {
        value: origRandomUUID,
        configurable: true,
        writable: true,
      });
    }
  });

  it("AnomalyRecords drawer uses signed cursor (never after_id) when prefetching >50 capture photos", async () => {
    const api = new ApiClient();
    const makePhotoRow = (idx: number): Measurement => ({
      id: `rec-${idx}`,
      ingest_order: String(idx),
      value: "3.60",
      unit: "mm",
      metric_code: "WIRE_GAP",
      quality_result: "FAIL",
      evaluation_reason: null,
      receipt_status: "STORED",
      eligibility: "EFFECTIVE",
      position_eligibility: "VERIFIED",
      received_at: "2026-12-19T08:00:00.000Z",
      rule_snapshot: { comparison: { operator: "LTE", upper: "3.0" } },
      raw_payload: {
        task_id: "task-jx-55",
        device_id: "HY-JX-01",
        record_id: `rec-${idx}`,
        sample_time: "2026-12-19T08:00:00.000Z",
        position_m: String(idx),
        position_quality: "KNOWN",
        data_status: "VALID",
        data_environment: "REAL",
        capture_sequence: String(idx),
        recipe_version_id: null,
        values: [],
      },
    });

    const page1 = Array.from({ length: 50 }, (_, i) => makePhotoRow(i + 1));
    const page2 = Array.from({ length: 12 }, (_, i) => makePhotoRow(i + 51));
    const alarm = {
      id: "alarm-62",
      factory_id: "factory-local",
      device_id: "HY-JX-01",
      task_id: "task-jx-55",
      spool_id: "sp-1",
      work_order_id: "wo-1",
      source_alarm_key: "ALARM:62",
      alarm_type: "QUALITY",
      metric_code: "WIRE_GAP",
      severity: "CRITICAL" as const,
      lifecycle: "ACTIVE" as const,
      handling_state: "PENDING" as const,
      sample_count: 62,
      start_position_m: "1.0",
      end_position_m: "62.0",
      peak_value: "3.80",
      unit: "mm",
      acknowledged_at: null,
      acknowledged_by: null,
      triggered_at: "2026-12-19T08:00:00.000Z",
      recovered_at: null,
      version: 1,
      created_at: "2026-12-19T08:00:00.000Z",
    };

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-photo");
    URL.revokeObjectURL = vi.fn();

    try {
      vi.spyOn(api, "requestBlob").mockResolvedValue(new Blob(["img"], { type: "image/jpeg" }));
      const requestedPaths: string[] = [];
      vi.spyOn(api, "request").mockImplementation(async (path: string) => {
        requestedPaths.push(path);
        if (path.startsWith("/alarms?")) {
          return {
            items: [alarm],
            total: 1,
            summary: { pending: 1, processing: 0, reviewed: 0, open: 1, total: 1 },
            has_more: false,
            next_cursor: null,
          };
        }
        if (path === "/alarms/alarm-62") {
          return { ...alarm, actions: [], follow_up: null };
        }
        if (path.startsWith("/measurements?")) {
          if (path.includes("after_id=")) {
            throw new Error("Backend rejects signed cursor passed via after_id");
          }
          if (path.includes("cursor=signed-page-2-token")) {
            return { items: page2, total: 62, has_more: false, next_cursor: null, as_of: "cutoff" };
          }
          return { items: page1, total: 62, has_more: true, next_cursor: "signed-page-2-token", as_of: "cutoff" };
        }
        return {};
      });

      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => {
        root!.render(
          <AnomalyRecords
            api={api}
            data={{
              ...emptyWorkspace,
              catalog: {
                ...emptyWorkspace.catalog,
                device: [
                  {
                    id: "HY-JX-01",
                    name: "铜丝间隙视觉检测机",
                    model: "WIE-TS-3220",
                    metric_code: "WIRE_GAP",
                    process_id: "P1",
                    line_id: "L1",
                    enabled: true,
                    data_environment: "REAL",
                  },
                ],
              },
            }}
            user={qualityUser}
            params={new URLSearchParams()}
          />
        );
      });

      const handleBtn = [...host.querySelectorAll<HTMLButtonElement>("tbody button")].find(
        b => b.textContent === "处理"
      );
      expect(handleBtn).toBeTruthy();
      await act(async () => {
        handleBtn!.click();
      });
      await act(async () => {
        await Promise.resolve();
      });

      const measCalls = requestedPaths.filter(
        p => p.startsWith("/measurements?") && p.includes("alarm_id=alarm-62")
      );
      expect(measCalls.length).toBe(2);
      expect(measCalls[1]).toContain("cursor=signed-page-2-token");
      expect(measCalls.some(p => p.includes("after_id="))).toBe(false);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("Measurements CSV export includes 标准间隙上限(mm) column and uses human-readable task order filename", async () => {
    const api = new ApiClient();
    // Ensure CSV prefers persisted evaluation limit_upper (3.0) even if raw vendor JSON carried a different processWidth (5.0)
    const wireRow: Measurement = {
      id: "rec-gap-1",
      ingest_order: "1",
      value: "2.45",
      unit: "mm",
      metric_code: "WIRE_GAP",
      quality_result: "PASS",
      evaluation_reason: null,
      receipt_status: "STORED",
      eligibility: "EFFECTIVE",
      position_eligibility: "VERIFIED",
      received_at: "2026-12-19T08:10:00.000Z",
      limit_upper: "3.0000",
      raw_payload: {
        task_id: "01941234-5678-7abc-8def-1234567890ab",
        device_id: "HY-JX-01",
        record_id: "rec-gap-1",
        sample_time: "2026-12-19T08:10:00.000Z",
        position_m: "18.5",
        position_quality: "KNOWN",
        data_status: "VALID",
        data_environment: "REAL",
        capture_sequence: "1",
        recipe_version_id: null,
        raw: { data: { vendor_record_json: JSON.stringify({ processWidth: 5.0 }) } },
        values: [],
      },
    };

    vi.spyOn(api, "request").mockResolvedValue({
      items: [wireRow],
      total: 1,
      has_more: false,
      next_cursor: null,
      as_of: "cutoff",
    });

    const task = {
      id: "01941234-5678-7abc-8def-1234567890ab",
      task_code: "RW-20261219-008",
      state: "ENDED",
      metric_code: "WIRE_GAP",
      device_id: "HY-JX-01",
      spool_id: "sp-1",
      context_snapshot: { spool_code: "P-20261219-01", external_code: "WO-20261219-01" },
      rule_snapshot: { comparison: { operator: "LTE", upper: "3.0" } },
      data_environment: "REAL",
    } as any;

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <Measurements
          api={api}
          data={{ ...emptyWorkspace, tasks: [task] }}
          task={task}
          params={new URLSearchParams()}
        />
      );
    });

    const csvBtn = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("导出完整筛选CSV"));
    expect(csvBtn).toBeTruthy();
    await act(async () => {
      csvBtn!.click();
    });

    expect(downloadFile).toHaveBeenCalledOnce();
    const [filename, csvContent] = vi.mocked(downloadFile).mock.calls[0];
    expect(filename).toContain("P-20261219-01");
    expect(filename).not.toContain("01941234-5678-7abc");
    const lines = String(csvContent).replace(/^\uFEFF/, "").trim().split("\r\n");
    expect(lines[0]).toContain('"标准间隙上限(mm)"');
    expect(lines[1]).toContain('"mm","3"');
  });

  it("A4 report planPages displays Chinese device name + code and avoids coloring passing maximum red under dynamic processWidth", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (txt: string) => ({ width: txt.length * 8 }),
    } as any);
    const snap: Snapshot = {
      report_code: "RPT-20261219-01",
      captured_at: "2026-12-19T10:00:00.000Z",
      generated_by: "u-qa",
      snapshot_hash: "sha256:test",
      presentation: { title: "铜丝屏蔽间隙质量检测报告", trends: true, details: true } as any,
      scope: { kind: "SPOOL", label: "盘具 P-01", spool_id: "sp-1" } as any,
      orders: [{ id: "wo-1", external_code: "WO-01" }] as any,
      spools: [{ id: "sp-1", spool_code: "P-01" }] as any,
      tasks: [
        {
          id: "t-1",
          task_code: "RW-001",
          spool_id: "sp-1",
          work_order_id: "wo-1",
          metric_code: "WIRE_GAP",
          device_id: "HY-JX-01",
          state: "ENDED",
          rule_snapshot: { comparison: null },
          context_snapshot: {
            spool_code: "P-01",
            device: { id: "HY-JX-01", code: "HY-JX-01", name: "铜丝间隙视觉一体机" },
          },
        },
      ] as any,
      totals: {
        total: 10,
        valid: 10,
        passed: 9,
        failed: 1,
        invalid: 0,
        unevaluated: 0,
        quarantined: 0,
      },
      metrics: [
        {
          metric_code: "WIRE_GAP",
          unit: "mm",
          method_id: "inspur-gap-http.v1",
          eligibility: "EFFECTIVE",
          data_environment: "REAL",
          total: 10,
          valid: 10,
          passed: 9,
          failed: 1,
          invalid: 0,
          unevaluated: 0,
          quarantined: 0,
          minimum: 1.2,
          maximum: 4.5,
          average: 2.3,
          sum: 23,
          min_limit_upper: 3.0,
          max_limit_upper: 5.0,
          min_failed_value: 3.2,
          max_failed_value: 3.2,
        } as any,
      ],
      taskStats: [
        {
          task_id: "t-1",
          metric_code: "WIRE_GAP",
          unit: "mm",
          method_id: "inspur-gap-http.v1",
          eligibility: "EFFECTIVE",
          data_environment: "REAL",
          total: 10,
          valid: 10,
          passed: 9,
          failed: 1,
          invalid: 0,
          unevaluated: 0,
          quarantined: 0,
          minimum: 1.2,
          maximum: 4.5,
          average: 2.3,
          sum: 23,
          min_limit_upper: 3.0,
          max_limit_upper: 5.0,
          min_failed_value: 3.2,
          max_failed_value: 3.2,
        } as any,
      ],
      taskSeries: [
        {
          task_id: "t-1",
          metric_code: "WIRE_GAP",
          unit: "mm",
          method_id: "inspur-gap-http.v1",
          eligibility: "EFFECTIVE",
          data_environment: "REAL",
          points: [
            { at: "2026-12-19T09:00:00.000Z", value: 3.2, result: "FAIL", upper: 3.0 },
            { at: "2026-12-19T09:05:00.000Z", value: 4.5, result: "PASS", upper: 5.0 },
          ],
        } as any,
      ],
      exceptions: [],
      timeline: [],
      schema: "quality-report.v1",
      factory_id: "factory-local",
      trace: { high_watermark: "10", last_sample: "2026-12-19T09:05:00.000Z" },
    };

    const pages = planPages(snap);
    const tasksPage = pages.find(p => p.type === "tasks");
    expect(tasksPage).toBeTruthy();
    expect(tasksPage!.rows?.[0]?.[2]).toBe("铜丝间隙视觉一体机（HY-JX-01）");

    const metricPage = pages.find(p => p.type === "metric" && p.metric?.metric_code === "WIRE_GAP");
    expect(metricPage).toBeTruthy();
    const maxCell = metricPage!.rows?.[0]?.[3] as { text: string; color: string };
    expect(maxCell.text).toBe("4.5");
    // 4.5 passed under raised processWidth=5.0 (only 3.2 failed under processWidth=3.0), so max cell must NOT be colored red (#C53549)
    expect(maxCell.color).not.toBe("#C53549");
  });
});
