import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { planPages, renderPage } from "../live/reporting/render";
import { conclusion, type Snapshot, type MetricStats } from "../live/reporting/model";

describe("Periodic report (WEEKLY / MONTHLY / QUARTERLY / YEARLY) trend & summary layout", () => {
  const dots: number[][] = [];
  const drawnTexts: string[] = [];

  const originalEnv = process.env.VITE_ENABLED_METRICS;

  beforeEach(() => {
    process.env.VITE_ENABLED_METRICS = "WIRE_GAP";
    dots.length = 0;
    drawnTexts.length = 0;
    HTMLCanvasElement.prototype.getContext = (() => ({
      scale: () => {},
      beginPath: () => {},
      roundRect: () => {},
      fill: () => {},
      stroke: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arc: (x:number,y:number,r:number) => dots.push([x,y,r]),
      setLineDash: () => {},
      drawImage: () => {},
      measureText: (txt: string) => ({ width: String(txt).length * 7 }),
      fillText: (txt: string) => {
        drawnTexts.push(String(txt));
      },
      font: "",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      textAlign: "left",
    })) as any;
  });

  afterEach(() => {
    process.env.VITE_ENABLED_METRICS = originalEnv;
  });

  function makeYearlySnapshot(spoolCount = 120): Snapshot {
    const orders = Array.from({ length: 30 }, (_, i) => ({
      id: `wo-${i + 1}`,
      external_code: `GD-2026-${String(i + 1).padStart(3, "0")}`,
    }));
    const spools = Array.from({ length: spoolCount }, (_, i) => ({
      id: `sp-${i + 1}`,
      spool_code: `LP-2026-${String(i + 1).padStart(4, "0")}`,
      work_order_id: orders[i % orders.length].id,
    }));
    const tasks = spools.map((sp, i) => ({
      id: `tk-${i + 1}`,
      task_code: `2026${String(i + 1).padStart(6, "0")}`,
      spool_id: sp.id,
      metric_code: "WIRE_GAP",
      device_id: "HY-JX-01",
      state: "ENDED",
      rule_snapshot: { comparison: { lower: null, upper: "3", operator: "LE" }, unit: "mm" },
    }));
    const taskStats: MetricStats[] = tasks.map((t, i) => {
      const failed = i === 12 || i === 58 ? 3 : 0;
      return {
        task_id: t.id,
        metric_code: "WIRE_GAP",
        unit: "mm",
        method_id: "jx-v1",
        total: 100,
        valid: 100,
        passed: 100 - failed,
        failed,
        invalid: 0,
        unevaluated: 0,
        quarantined: 0,
        minimum: 1.05,
        maximum: failed ? 3.26 : 2.35,
        average: 1.62,
      };
    });
    const timeline: MetricStats[] = Array.from({ length: 12 }, (_, m) => {
      const month = String(m + 1).padStart(2, "0");
      const failed = m === 1 || m === 10 ? 3 : 0;
      return {
        metric_code: "WIRE_GAP",
        unit: "mm",
        method_id: "jx-v1",
        bucket: `2026-${month}-01 00:00:00`,
        total: 1000,
        valid: 1000,
        passed: 1000 - failed,
        failed,
        invalid: 0,
        unevaluated: 0,
        quarantined: 0,
        minimum: 1.02 + m * 0.01,
        maximum: failed ? 3.26 : 2.32,
        average: 1.58 + (m % 3) * 0.05,
      };
    });
    return {
      schema: "REP04.1",
      report_code: "HY-Y-20261201-TESTYEAR",
      captured_at: "2026-12-01T02:00:00Z",
      generated_by: "admin",
      factory_id: "factory-local",
      scope: {
        kind: "YEARLY",
        anchor: "2026-11-30",
        order_id: "",
        environment: "",
        from: "2025-12-31T16:00:00.000Z",
        to: "2026-12-31T16:00:00.000Z",
        label: "2026-01-01 — 2026-12-31",
        bucket: "month",
        presentation: { supplier: "测试厂", recipient: "质检部", title: "年度铜丝间隙质量报告", trends: true, details: true },
      },
      presentation: { supplier: "测试厂", recipient: "质检部", title: "年度铜丝间隙质量报告", trends: true, details: true },
      totals: { total: spoolCount * 100, valid: spoolCount * 100, passed: spoolCount * 100 - 6, failed: 6, invalid: 0, unevaluated: 0, quarantined: 0 },
      metrics: [
        {
          metric_code: "WIRE_GAP",
          unit: "mm",
          method_id: "jx-v1",
          total: spoolCount * 100,
          valid: spoolCount * 100,
          passed: spoolCount * 100 - 6,
          failed: 6,
          invalid: 0,
          unevaluated: 0,
          quarantined: 0,
          minimum: 1.02,
          maximum: 3.26,
          average: 1.61,
        },
      ],
      taskStats,
      timeline,
      orders,
      spools,
      tasks,
      exceptions: [],
      trace: { high_watermark: "12000", last_sample: "2026-11-30T10:00:00Z" },
    };
  }

  it("renders a 120-spool YEARLY report concisely using full-width monthly trend chart and monthly summary without per-spool card spam", () => {
    const snap = makeYearlySnapshot(120);
    const pages = planPages(snap);

    // Compact executive report instead of 40+ per-spool pages
    expect(pages.length).toBeLessThanOrEqual(7);
    expect(pages.map(p => p.title)).toContain("任务单 / 检测结果总览");
    expect(pages.map(p => p.title)).toContain("铜丝屏蔽间隙 / 检测结果分析");

    pages.forEach((p, idx) => {
      expect(() => renderPage(snap, p, idx, pages.length)).not.toThrow();
    });

    const allText = drawnTexts.join(" ");
    expect(allText).toContain("按月均值与极值");
    expect(allText).toContain("分月统计明细");
    expect(allText).toContain("01月");
    expect(allText).toContain("12月");
    expect(allText).toContain("2026年11月");
    expect(allText).toContain("其余 113 个全符合任务单");
    expect(allText).toContain("超限任务单曲线复核");
    expect(allText).toContain("共 2 个超限任务单");
    expect(allText).not.toContain("分任务单统计");
  });

  it("labels repeated order rounds from frozen execution data, even when rows are reversed", () => {
    const snap = makeYearlySnapshot(2);
    snap.scope.kind = "TASK_ORDER";
    snap.tasks.forEach(t => { t.odm_line_id = "A-01"; });
    snap.tasks[1].context_snapshot = {scan_execution:{source_task_id:snap.tasks[0].id,round:2}};
    snap.tasks.reverse();
    snap.taskStats.forEach(t=>{t.failed=3;t.passed=97;});
    expect(conclusion(snap)).toContain("1 个任务单，2 次检测");
    const pages = planPages(snap);
    const labels = ["A-01 · 第 2 轮", "A-01 · 第 1 轮"];
    expect(pages.find(p=>p.type==="matrix")!.rows!.map(r=>r[0])).toEqual(labels);
    expect(pages.find(p=>p.type==="tasks")!.rows!.map(r=>r[0])).toEqual(labels);
    pages.forEach((p,i)=>renderPage(snap,p,i,pages.length));
    labels.forEach(label=>expect(drawnTexts).toContain(label));
    expect(drawnTexts.join('')).toContain('共 2 次检测超限');
    expect(drawnTexts.join('')).not.toContain('2 个超限任务单');
  });

  it("marks isolated measured values including unjudged points, without drawing missing samples", () => {
    const snap = makeYearlySnapshot(3);
    snap.scope.kind = "TASK_ORDER";
    snap.taskSeries = snap.tasks.map((t,i)=>({
      task_id:t.id,metric_code:"WIRE_GAP",unit:"mm",method_id:"jx-v1",
      points:[{id:t.id,at:"2026-11-30T00:00:00Z",value:i===2?null:1.5,result:i===0?"PASS":"NOT_EVALUATED"}],
    }));
    const pages=planPages(snap);
    pages.forEach((p,i)=>{ if(p.type==="metric")renderPage(snap,p,i,pages.length); });
    expect(dots).toHaveLength(2);
    dots.forEach(dot=>expect(dot.every(v=>Number.isFinite(v)&&v>0)).toBe(true));
  });

  it("keeps separate task orders and unmatched results on a shared spool without product details", () => {
    const snap = makeYearlySnapshot(3);
    snap.scope.kind = "DAILY";
    snap.tasks.forEach((t, index) => {
      t.spool_id = snap.spools[0].id;
      t.odm_line_id = "RW-20261213-0" + (index + 1);
      t.context_snapshot = { specification: {code: "SP110-800"}, specification_pending: index === 2 };
    });
    snap.taskStats.pop();
    const pages = planPages(snap);
    const rows = pages.find(p => p.type === "matrix")!.rows!;
    expect(rows.map(r=>r[0])).toEqual(snap.tasks.map(t=>t.odm_line_id));
    expect(rows[2][1].text).toBe("无记录");
    const list=pages.find(p=>p.type==="tasks")!.rows!;
    expect(list.map(row=>row[1])).toEqual(Array(3).fill("铜丝屏蔽间隙"));
    pages.forEach((p, i) => renderPage(snap, p, i, pages.length));
    const rendered = drawnTexts.join("");
    for (const label of ["检测任务单","记录符合率","任务单检测结果总览","分任务单统计","共 3 个任务单"]) expect(rendered).toContain(label);
    expect(rendered).not.toMatch(/产品规格|规格待确认|SP110-800/);
    expect(rendered).not.toMatch(/根线缆|个工单|规格 \/ 盘号|LP-2026|2026000001/);
  });

  it("renders MONTHLY / WEEKLY reports with daily trend chart and daily summary table", () => {
    const snap = makeYearlySnapshot(12);
    snap.scope = {
      ...snap.scope,
      kind: "MONTHLY",
      from: "2026-10-31T16:00:00.000Z",
      to: "2026-11-30T16:00:00.000Z",
      label: "2026-11-01 — 2026-11-30",
      bucket: "day",
    };
    snap.timeline = [
      { metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1", bucket: "2026-11-05 00:00:00", total: 600, valid: 600, passed: 600, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0, minimum: 1.1, maximum: 2.2, average: 1.55 },
      { metric_code: "WIRE_GAP", unit: "mm", method_id: "jx-v1", bucket: "2026-11-28 00:00:00", total: 600, valid: 600, passed: 594, failed: 6, invalid: 0, unevaluated: 0, quarantined: 0, minimum: 1.12, maximum: 3.26, average: 1.66 },
    ];

    const pages = planPages(snap);
    pages.forEach((p, idx) => {
      expect(() => renderPage(snap, p, idx, pages.length)).not.toThrow();
    });
    const allText = drawnTexts.join(" ");
    expect(allText).toContain("按日均值与极值");
    expect(allText).toContain("分日统计明细");
    expect(allText).toContain("2026-11-05");
    expect(allText).toContain("2026-11-28");
  });

  it("retains historical WORK_ORDER reports with task order labels on charts and tables", () => {
    const snap = makeYearlySnapshot(2);
    snap.scope = {
      ...snap.scope,
      kind: "WORK_ORDER",
      order_id: "wo-1",
      from: null,
      to: null,
      label: "GD-2026-001 · 全周期",
      bucket: "interval",
    };
    const pages = planPages(snap);
    expect(pages.map(p => p.title)).toContain("任务单 / 检测结果总览");
    pages.forEach((p, idx) => {
      expect(() => renderPage(snap, p, idx, pages.length)).not.toThrow();
    });
    const allText = drawnTexts.join(" ");
    expect(allText).toContain("分任务单统计");
    expect(allText).toContain("工单报");
    expect(allText).not.toContain("按月均值与极值");
  });
});
