import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiClient, emptyWorkspace } from '../live/api';
import { ReportsLivePage } from '../live/ReportsLivePage';
import { ReportingReports } from '../live/reporting/ReportingPages';
import type { Snapshot } from '../live/reporting/model';
import { exportReport, planPages } from '../live/reporting/render';
import { save } from '../live/reporting/files';

vi.mock('../live/AnalyticsCharts', () => ({ AnalyticsChart: () => null }));
vi.mock('../live/reporting/files', async importOriginal => ({
  ...await importOriginal<typeof import('../live/reporting/files')>(),
  canvasBlob: async () => ({ arrayBuffer: async () => new ArrayBuffer(4) }),
  save: vi.fn()
}));
const user = { id: 'u1', name: '检验员', username: 'reader', factory_id: 'factory', permissions: ['reports:read'] };
const spec = { id: 's1', code: 'SP110-800', name: '110kV 1×800', cable_model: 'YJV', conductor_area_mm2: 800, core_count: 1 };
const hidden = /产品规格|规格待确认|规格：|SP110-800|110kV|YJV|截面积|芯数/;

function snapshot(count = 1): Snapshot {
  const presentation = { title: '', supplier: '', recipient: '', trends: false, details: true };
  const totals = { total: count, valid: count, passed: count, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0 };
  const metric = { ...totals, metric_code: 'WIRE_GAP', unit: 'mm', method_id: 'jx-v1' };
  const tasks = Array.from({ length: count }, (_, i) => ({
    id: 'task-' + i, odm_line_id: 'RW-' + i, metric_code: 'WIRE_GAP', device_id: 'HY-JX-01', state: 'ENDED',
    rule_snapshot: { comparison: { upper: '3', operator: 'LE' } }, context_snapshot: { specification: spec }
  }));
  return {
    schema: 'REP04.1', report_code: 'HY-16', captured_at: '2026-12-16T02:00:00Z', factory_id: 'factory', generated_by: '检验员',
    scope: { kind: 'TASK_ORDER', label: '任务单 RW-0 · 全周期', order_id: '', environment: '', anchor: '', from: null, to: null, bucket: 'interval', presentation },
    presentation, tasks, orders: [], spools: [], exceptions: [], trace: { high_watermark: null, last_sample: null },
    totals, metrics: [metric], taskStats: tasks.map(t => ({ ...metric, task_id: t.id, total: 1, valid: 1, passed: 1 })),
    task_order: { line_id: 'RW-0', specifications: [spec], specification_pending_tasks: [] }, timeline: []
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test('任务单号只在摘要中出现一次，未判定仍提示，旧快照保持原样', async () => {
  const s = snapshot();
  s.totals.passed = 0;
  s.totals.unevaluated = 1;
  s.task_order!.specification_pending_tasks = ['task-0'];
  const before = structuredClone(s);
  const api = new ApiClient(), host = document.createElement('div'), root = createRoot(host);
  vi.spyOn(api, 'request').mockImplementation(async path => path === '/reporting/preview' ? s : { items: [], total: 0 });
  try {
    await act(async () => root.render(<ReportingReports api={api} data={emptyWorkspace} user={user}
      params={new URLSearchParams('kind=TASK_ORDER&line_id=RW-0')}/>));
    const blocks = host.querySelectorAll('.rp-conclusion');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].textContent).toContain('任务单 RW-0');
    expect(blocks[0].textContent).toContain('均未判定');
    expect(host.textContent).not.toMatch(hidden);
    expect(s).toEqual(before);
  } finally { await act(async () => root.unmount()); }
});

test('旧版出具报告时盘号选项只带任务数', async () => {
  const api = new ApiClient(), host = document.createElement('div'), root = createRoot(host);
  const spool = { id: 'spool', spool_code: 'PL-16', work_order_id: 'wo', created_at: '', specification_name: spec.name };
  vi.spyOn(api, 'request').mockResolvedValue({ items: [] });
  document.body.appendChild(host);
  try {
    await act(async () => root.render(<ReportsLivePage api={api} data={{ ...emptyWorkspace, spools: [spool] }} user={user}
      params={new URLSearchParams()} refresh={async () => {}}/>));
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent?.includes('出具质量检验报告'))!.click());
    const option = document.querySelector('option[value="spool"]')!;
    expect(option.textContent).toContain('PL-16');
    expect(option.textContent).toContain('关联 0 个任务');
    expect(option.textContent).not.toMatch(hidden);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

function recordCanvas() {
  const text: string[] = [];
  const noop = () => {};
  vi.stubEnv('VITE_ENABLED_METRICS', 'WIRE_GAP');
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    scale: noop, beginPath: noop, roundRect: noop, fill: noop, stroke: noop, moveTo: noop, lineTo: noop, drawImage: noop,
    measureText: (s: string) => ({ width: s.length * 5 }), fillText: (s: string) => text.push(s)
  } as unknown as CanvasRenderingContext2D);
  return text;
}

test('周期报告的任务行与合并行均为六列，合并后指标不移位', () => {
  recordCanvas();
  const s = snapshot(20);
  s.scope = { ...s.scope, kind: 'WEEKLY', from: '2026-12-06T16:00:00Z', to: '2026-12-13T16:00:00Z' };
  delete s.task_order;
  const rows = planPages(s).filter(p => p.type === 'tasks').flatMap(p => p.rows!);
  expect(rows.every(r => r.length === 6)).toBe(true);
  expect(rows[0].slice(0, 4)).toEqual(['RW-0', '铜丝屏蔽间隙', 'HY-JX-01', '1']);
  expect(rows.at(-1)!.slice(1, 4)).toEqual(['同周期合格项', '—', '5']);
});

test.each(['pdf', 'png'] as const)('%s 导出保留任务单与判定限值，去掉规格，快照保持原样', async format => {
  const s = snapshot(), before = structuredClone(s), text = recordCanvas();
  vi.stubGlobal('Image', class { onerror?: () => void; set src(_url: string) { this.onerror?.(); } });
  const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  try {
    await exportReport(s, format, () => {});
    expect(save).toHaveBeenCalledOnce();
    expect(text).toEqual(expect.arrayContaining(['任务单号', 'RW-0', '检测项', '设备', '记录数', '超限', '状态']));
    expect(text.join('')).toMatch(/≤ 3(?:\.0+)? mm/);
    expect(text.join('')).not.toMatch(hidden);
    expect(s).toEqual(before);
  } finally {
    if (fonts) Object.defineProperty(document, 'fonts', fonts);
    else Reflect.deleteProperty(document, 'fonts');
  }
});
