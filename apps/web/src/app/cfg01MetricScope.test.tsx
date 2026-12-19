import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  enabledMetrics,
  isAllMetricsEnabled,
  isDualGaugeEnabled,
  isDeviceMetricEnabled,
  enabledDetectionNavItems,
  metricsPageTitle,
  sidebarMetricTagline,
  recipeStandardSummaryNote,
  filterCatalogByMetrics,
  filterWorkspaceByMetrics,
} from "../shared/metricScope";
import { ApiClient, reasonDisplayLabel } from "../shared/api";
import { extractMeasurementProcessWidth } from "../live/detectionDisplay";
import { businessGroupByKey } from "./nav";
import { businessBreadcrumbTitle, documentTitle, parseHash } from "./hashRoute";
import { AppShell } from "./shell/AppShell";
import { MetricDefinitions, DeviceCatalog } from "../live/OperationsPages";
import { getBusinessImportKinds } from "../live/importBusiness";
import { activeAnalyticsMetrics } from "../live/analyticsData";
import { activeReportMetrics, matrix, type Snapshot } from "../live/reporting/model";
import { planPages } from "../live/reporting/render";

describe("CFG01 metric scope & WIRE_GAP-only presentation", () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalEnv = process.env.VITE_ENABLED_METRICS;

  function setEnv(val: string | undefined) {
    if (val === undefined) {
      delete process.env.VITE_ENABLED_METRICS;
    } else {
      process.env.VITE_ENABLED_METRICS = val;
    }
  }

  beforeEach(() => {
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
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      font: "",
      measureText: (s: string) => ({ width: String(s).length * 8 }),
    } as any);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    setEnv(originalEnv ?? "ALL");
    vi.restoreAllMocks();
  });

  it("defaults to WIRE_GAP when VITE_ENABLED_METRICS is unset/empty and restores all 4 when ALL", () => {
    setEnv("");
    expect(enabledMetrics()).toEqual(["WIRE_GAP"]);
    expect(isAllMetricsEnabled()).toBe(false);
    expect(isDualGaugeEnabled()).toBe(false);
    expect(isDeviceMetricEnabled("WIRE_GAP")).toBe(true);
    expect(isDeviceMetricEnabled("OVALITY")).toBe(false);
    expect(isDeviceMetricEnabled("SHIELD_OVERLAP_RATE")).toBe(false);
    expect(enabledDetectionNavItems()).toEqual([["detection?metric=jx", "铜丝屏蔽相邻铜丝间隙检测"]]);
    expect(metricsPageTitle()).toBe("检测指标");
    expect(sidebarMetricTagline()).toBe("聚焦铜丝屏蔽间隙关键量测");
    expect(recipeStandardSummaryNote()).toContain("铜丝屏蔽间隙≤3 mm");
    expect(recipeStandardSummaryNote()).not.toContain("搭盖率");
    expect(recipeStandardSummaryNote()).not.toContain("不圆度");
    expect(recipeStandardSummaryNote()).not.toContain("护套");

    setEnv("ALL");
    expect(enabledMetrics()).toEqual([
      "SHIELD_OVERLAP_RATE",
      "WIRE_GAP",
      "OVALITY",
      "SHEATH_THICKNESS",
    ]);
    expect(isAllMetricsEnabled()).toBe(true);
    expect(isDualGaugeEnabled()).toBe(true);
    expect(metricsPageTitle()).toBe("四项检测指标");
  });

  it("supports sheath-only enabling OVALITY dual-gauge device while keeping OVALITY metric hidden", () => {
    expect(enabledMetrics("ht")).toEqual(["SHEATH_THICKNESS"]);
    expect(isDualGaugeEnabled("ht")).toBe(true);
    expect(isDeviceMetricEnabled("OVALITY", "ht")).toBe(true);
    expect(isDeviceMetricEnabled("WIRE_GAP", "ht")).toBe(false);
  });

  it("filters catalog, workspace, nav, breadcrumbs, and sends X-Enabled-Metrics header in WIRE_GAP mode", async () => {
    setEnv("");
    expect(businessGroupByKey("detection").items).toEqual([
      ["detection?metric=jx", "铜丝屏蔽相邻铜丝间隙检测"],
    ]);
    expect(businessGroupByKey("quality").items).toContainEqual(["metrics", "检测指标"]);
    expect(businessBreadcrumbTitle("detection", new URLSearchParams())).toContain("铜丝屏蔽");
    expect(businessBreadcrumbTitle("metrics", new URLSearchParams())).toBe("检测指标");
    expect(documentTitle("metrics")).toBe("检测指标 · 慧眼智检");

    const sampleWorkspace = {
      orders: [],
      spools: [],
      catalog: {
        device: [
          { id: "HY-BY-01", metric_code: "OVALITY", process_id: "process-by", line_id: "line-2" },
          { id: "HY-DG-01", metric_code: "SHIELD_OVERLAP_RATE", process_id: "process-dg", line_id: "line-1" },
          { id: "HY-JX-01", metric_code: "WIRE_GAP", process_id: "process-jx", line_id: "line-1" },
        ],
        recipes: [
          { id: "r1", metric_code: "WIRE_GAP" },
          { id: "r2", metric_code: "OVALITY" },
        ],
        inspection_process: [{ id: "process-jx" }, { id: "process-by" }],
        production_line: [{ id: "line-1" }, { id: "line-2" }],
        specification_applicability: [
          { specification_id: "s1", process_id: "process-jx", metric_code: "WIRE_GAP" },
          { specification_id: "s1", process_id: "process-by", metric_code: "OVALITY" },
        ],
        product_specification: [],
      },
      tasks: [
        { id: "t-jx", metric_code: "WIRE_GAP" },
        { id: "t-by", metric_code: "OVALITY" },
      ],
      devices: [
        { device_id: "HY-JX-01" },
        { device_id: "HY-BY-01" },
      ],
    };

    const filtered = filterWorkspaceByMetrics(sampleWorkspace);
    expect(filtered.catalog.device.map(d => d.id)).toEqual(["HY-JX-01"]);
    expect(filtered.catalog.recipes.map((r: any) => r.id)).toEqual(["r1"]);
    expect(filtered.catalog.inspection_process.map(p => p.id)).toEqual(["process-jx"]);
    expect(filtered.catalog.production_line.map(l => l.id)).toEqual(["line-1"]);
    expect(filtered.tasks.map((t: any) => t.id)).toEqual(["t-jx"]);
    expect(filtered.devices.map(d => d.device_id)).toEqual(["HY-JX-01"]);

    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ code: "OK", data: { ok: true } }), { status: 200 })
    );
    const api = new ApiClient(fetchSpy as any);
    await api.request("/catalog");
    const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(sentHeaders["X-Enabled-Metrics"]).toBe("WIRE_GAP");
  });

  it("renders business AppShell, MetricDefinitions, DeviceCatalog, Import kinds, Analytics & Report pages with only WIRE_GAP", () => {
    setEnv("");
    const session = {
      id: "u1",
      username: "admin",
      name: "管理员",
      role: "admin" as const,
      factory: "F1",
      permissions: ["catalog:write", "rules:write", "task:write", "reports:read"],
    };

    const catalog = filterCatalogByMetrics({
      device: [
        { id: "HY-BY-01", code: "HY-BY-01", name: "双向测径仪", model: "170A-2D", data_environment: "SIMULATED", metric_code: "OVALITY", process_id: "process-by", line_id: "line-2", enabled: true },
        { id: "HY-JX-01", code: "HY-JX-01", name: "铜丝间隙检测仪", model: "ODM-JX", data_environment: "REAL", metric_code: "WIRE_GAP", process_id: "process-jx", line_id: "line-1", enabled: true },
      ],
      recipes: [],
      inspection_process: [{ id: "process-jx", code: "JX", name: "铜丝屏蔽" }, { id: "process-by", code: "BY", name: "护套挤出" }],
      production_line: [{ id: "line-1", name: "屏蔽一线" }, { id: "line-2", name: "护套二线" }],
      specification_applicability: [{ specification_id: "sp1", process_id: "process-jx", metric_code: "WIRE_GAP" }],
      product_specification: [{ id: "sp1", code: "SP035-300", name: "35kV 300", voltage_kv: "35", conductor_area_mm2: "300", core_count: 1, shield_structure: "wire", enabled: true }],
    });
    const workspace = {
      orders: [],
      spools: [],
      catalog: catalog as any,
      tasks: [],
      devices: [{ device_id: "HY-JX-01", connection_state: "ONLINE" } as any],
    };

    act(() => {
      root.render(
        <AppShell
          application="business"
          session={session as any}
          parsed={parseHash("#metrics")}
          state={{ alarms: [], settings: { platformName: "慧眼智检", demoTime: "2026-11-29 10:00:00" } }}
          onLogout={async () => {}}
        >
          <MetricDefinitions data={workspace as any} />
        </AppShell>
      );
    });

    const text = host.textContent || "";
    const sidebarText = host.querySelector("#primary-navigation")?.textContent || "";
    expect(text).toContain("铜丝屏蔽相邻铜丝间隙检测");
    expect(host.querySelector('[data-key="detection"]')).toBeNull();
    expect(businessGroupByKey("device").items).toEqual([["devices", "设备档案"]]);
    expect(host.querySelector('#primary-navigation a[href="#devices"]')?.textContent).toBe("设备档案");
    expect(host.querySelector('#primary-navigation a[href="#connections"]')).toBeNull();
    expect(sidebarText).not.toContain("产品规格档案");
    expect(sidebarText).not.toContain("质量配置");
    expect(sidebarText).not.toContain("配方与判定规则");
    expect(text).toContain("铜丝屏蔽间隙");
    expect(text).toContain("检测指标");
    expect(text).not.toContain("35–220kV 高压电缆");
    expect(text).not.toContain("聚焦铜丝屏蔽间隙关键量测");
    expect(host.querySelector(".sidebar-bottom")?.children).toHaveLength(2);
    expect(text).not.toContain("金属屏蔽搭盖率检测");
    expect(text).not.toContain("电缆不圆度检测");
    expect(text).not.toContain("护套厚度检测");
    expect(text).not.toContain("四项检测指标");

    // Admin AppShell hides 初始化配置 when dual-gauge is disabled
    act(() => {
      root.render(
        <AppShell
          application="admin"
          session={session as any}
          parsed={parseHash("#settings")}
          state={{ alarms: [], settings: { platformName: "管理后台", demoTime: "2026-11-29 10:00:00" } }}
          onLogout={async () => {}}
        >
          <div>系统设置内容</div>
        </AppShell>
      );
    });
    expect(host.textContent || "").not.toContain("初始化配置");
    expect(host.textContent).not.toContain("35–220kV 高压电缆");
    expect(host.textContent).not.toContain("聚焦铜丝屏蔽间隙关键量测");
    expect(host.querySelector(".sidebar-bottom")?.children).toHaveLength(2);

    // DeviceCatalog shows only HY-JX-01
    act(() => {
      root.render(<DeviceCatalog data={workspace as any} />);
    });
    expect(host.textContent || "").toContain("HY-JX-01");
    expect(host.textContent || "").not.toContain("HY-BY-01");

    // Import kinds omit sheath fields and non-enabled metric hints
    const kinds = getBusinessImportKinds("");
    const recipeKind = kinds.find(k => k.id === "recipe")!;
    const taskKind = kinds.find(k => k.id === "task")!;
    expect(recipeKind.fields.map(f => f.label)).not.toContain("护套标准厚度mm");
    expect(recipeKind.description).not.toContain("护套下限");
    expect(taskKind.fields.map(f => f.label)).not.toContain("护套标准编号");
    expect(taskKind.fields.map(f => f.label)).not.toContain("护套标准版本");

    // Analytics & Periodic Report models adapt to 1 metric
    expect(activeAnalyticsMetrics("").map(m => m.code)).toEqual(["WIRE_GAP"]);
    expect(activeReportMetrics("")).toEqual({ WIRE_GAP: "铜丝屏蔽间隙" });

    const snap: Snapshot = {
      schema: "REP04.1",
      scope: {
        kind: "DAILY",
        anchor: "2026-11-29",
        order_id: "",
        environment: "",
        from: "2026-11-28T16:00:00Z",
        to: "2026-11-29T16:00:00Z",
        label: "2026-11-29 日报",
        bucket: "hour",
        presentation: { supplier: "宏亮电缆", recipient: "客户", title: "", trends: true, details: true },
      },
      presentation: { supplier: "宏亮电缆", recipient: "客户", title: "", trends: true, details: true },
      captured_at: "2026-11-29T08:00:00Z",
      generated_by: "admin",
      factory_id: "F1",
      totals: { total: 10, valid: 10, passed: 9, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0 },
      metrics: [{ metric_code: "WIRE_GAP", unit: "mm", method_id: "m1", total: 10, valid: 10, passed: 9, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0, minimum: 0.4, maximum: 3.2, average: 1.1 }],
      taskStats: [{ task_id: "t1", metric_code: "WIRE_GAP", unit: "mm", method_id: "m1", total: 10, valid: 10, passed: 9, failed: 1, invalid: 0, unevaluated: 0, quarantined: 0, minimum: 0.4, maximum: 3.2, average: 1.1 }],
      timeline: [],
      tasks: [{ id: "t1", task_code: "TK-01", spool_id: "sp1", metric_code: "WIRE_GAP", device_id: "HY-JX-01", state: "ENDED", data_environment: "REAL", rule_snapshot: { comparison: { upper: "3" }, unit: "mm" } }],
      orders: [{ id: "wo1", external_code: "WO-01" }],
      spools: [{ id: "sp1", spool_code: "SP-01", work_order_id: "wo1" }],
      exceptions: [],
      trace: { high_watermark: null, last_sample: "2026-11-29T07:55:00Z" },
    };
    expect(matrix(snap)[0].columns.map(c => c.metric)).toEqual(["WIRE_GAP"]);
    const pages = planPages(snap);
    expect(pages.map(p => p.title)).toContain("任务单 / 检测结果总览");
    expect(pages.map(p => p.title)).toContain("铜丝屏蔽间隙 / 检测结果分析");
    expect(pages.map(p => p.title).some(t => t.includes("四项") || t.includes("不圆度") || t.includes("搭盖率") || t.includes("护套"))).toBe(false);
  });

  it("maps vendor/missing evaluation reason codes to Chinese without raw ASCII enum leaks and shifts cm decimals cleanly", () => {
    expect(reasonDisplayLabel("VENDOR_REQUIRED_FIELDS_INVALID")).toBe("缺测或无效数据");
    expect(reasonDisplayLabel("VENDOR_NUMBER_PRECISION_UNSUPPORTED")).toBe("超出协议精度");
    expect(reasonDisplayLabel("DEVICE_PROCESS_WIDTH_MISSING")).toBe("设备未上报标准间隙");
    expect(reasonDisplayLabel("SOME_NEW_RAW_ENUM_CODE")).toBe("判定原因待核查");
    expect(
      extractMeasurementProcessWidth({
        raw: {
          data: {
            gap_unit: "cm",
            vendor_record_json: JSON.stringify({ processWidth: 0.07 }),
          },
        },
      })
    ).toBe("0.7");
  });
});
