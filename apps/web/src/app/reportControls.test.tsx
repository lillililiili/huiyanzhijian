import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiClient, emptyWorkspace, type Task, type Workspace } from '../live/api';
import { ReportingReports } from '../live/reporting/ReportingPages';
import {
  dateToIsoWeek,
  isoWeekToMonday,
  isoWeekRangeLabel,
  dateToMonth,
  monthToAnchor,
  dateToQuarter,
  quarterToAnchor,
  yearOptions,
} from '../live/reporting/model';

vi.mock('../live/AnalyticsCharts', () => ({ AnalyticsChart: () => null }));

const user = { id: 'u1', name: '管理员', username: 'admin', factory_id: 'f1', permissions: ['data:read', 'reports:read', 'reports:write'] };

function setInputValue(el: HTMLInputElement | HTMLSelectElement, val: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, val);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeWorkspace(): Workspace {
  const tasks = [
    {
      id: 't1',
      task_code: '202612220001',
      odm_line_id: '33334',
      effective_task_order_no: '33334',
      metric_code: 'WIRE_GAP',
      state: 'ENDED',
      created_at: '2026-12-22T07:00:00Z',
      started_at: '2026-12-22T07:00:00Z',
      device_id: 'HY-JX-REAL-01',
      work_order_id: 'wo1',
      spool_id: 'sp1',
      version: '1',
    },
    {
      id: 't2',
      task_code: '202612230001',
      odm_line_id: '33334',
      effective_task_order_no: '33334',
      metric_code: 'WIRE_GAP',
      state: 'ENDED',
      created_at: '2026-12-23T00:10:00Z',
      started_at: '2026-12-23T00:10:00Z',
      device_id: 'HY-JX-REAL-01',
      work_order_id: 'wo1',
      spool_id: 'sp1',
      version: '1',
    },
    {
      id: 't3',
      task_code: '202612230002',
      odm_line_id: 'NA-20261222-9991',
      effective_task_order_no: 'NA-20261222-9991',
      metric_code: 'WIRE_GAP',
      state: 'RUNNING',
      created_at: '2026-12-23T00:30:00Z',
      started_at: '2026-12-23T00:30:00Z',
      device_id: 'HY-JX-REAL-01',
      work_order_id: 'wo2',
      spool_id: 'sp2',
      version: '1',
    },
  ] as unknown as Task[];
  return { ...emptyWorkspace, tasks };
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('ISO week, month, quarter, and year conversion helpers round-trip cleanly', () => {
  expect(dateToIsoWeek('2026-12-23')).toBe('2026-W52');
  expect(isoWeekToMonday('2026-W52')).toBe('2026-12-21');
  expect(isoWeekRangeLabel('2026-12-23')).toBe('2026-12-21 至 2026-12-27（周一至周日）');
  expect(dateToIsoWeek('2026-01-01')).toBe('2026-W01');
  expect(isoWeekToMonday('2026-W01')).toBe('2025-12-29');
  expect(isoWeekToMonday('invalid')).toBe('');

  expect(dateToMonth('2026-12-23')).toBe('2026-12');
  expect(monthToAnchor('2026-11')).toBe('2026-11-01');
  expect(monthToAnchor('2026-13')).toBe('');

  expect(dateToQuarter('2026-12-23')).toEqual({ year: 2026, quarter: 4 });
  expect(quarterToAnchor(2026, 2)).toBe('2026-04-01');
  expect(quarterToAnchor(2026, 5)).toBe('');

  const years = yearOptions('2026-12-23', [2021]);
  expect(years).toContain(2026);
  expect(years).toContain(2021);
  expect(years[0]).toBeGreaterThanOrEqual(years[years.length - 1]);
});

test('Task order combobox lists deduplicated options, filters with autocomplete, and fills selection', async () => {
  const api = new ApiClient();
  const req = vi.spyOn(api, 'request').mockImplementation(async (path) => {
    if (path.startsWith('/reporting/reports?')) return { items: [], total: 0 };
    return {
      schema: 'REP04.2',
      captured_at: '2026-12-23T01:00:00Z',
      generated_by: 'admin',
      scope: { kind: 'TASK_ORDER', label: '任务单 33334 · 全周期', order_id: '', line_id: '33334', environment: '', anchor: '', from: null, to: null, bucket: 'interval' },
      presentation: { supplier: '', recipient: '', title: '', trends: true, details: true },
      totals: { total: 0, valid: 0, passed: 0, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0 },
      metrics: [], taskStats: [], tasks: [], orders: [], spools: [], trace: { last_sample: null },
    };
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<ReportingReports api={api} user={user} data={makeWorkspace()} params={new URLSearchParams('kind=TASK_ORDER')} />);
    });

    const input = host.querySelector<HTMLInputElement>('input[aria-label="任务单号"]')!;
    expect(input).toBeTruthy();

    await act(async () => { input.focus(); });
    const allOpts = [...host.querySelectorAll('.rp-combo-item')];
    expect(allOpts).toHaveLength(2);
    expect(allOpts[0].textContent).toContain('NA-20261222-9991');
    expect(allOpts[0].textContent).toContain('运行中');
    expect(allOpts[1].textContent).toContain('33334');
    expect(allOpts[1].textContent).toContain('2 次检测');

    // Type keyword -> smart filter + highlight
    await act(async () => { setInputValue(input, '333'); });
    const filtered = [...host.querySelectorAll('.rp-combo-item')];
    expect(filtered).toHaveLength(1);
    expect(filtered[0].querySelector('mark.rp-combo-hit')?.textContent).toBe('333');

    // Click option -> fills input and closes dropdown
    await act(async () => { (filtered[0] as HTMLButtonElement).click(); });
    expect(input.value).toBe('33334');
    expect(host.querySelector('.rp-combo-menu')).toBeNull();

    // Query sends exact line_id
    const queryBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '查询统计')!;
    await act(async () => { queryBtn.click(); });
    const previewCall = req.mock.calls.find(([p]) => p === '/reporting/preview');
    expect(previewCall?.[1]).toMatchObject({ kind: 'TASK_ORDER', line_id: '33334' });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test('Weekly, monthly, quarterly, and yearly tabs render matching period pickers and map to anchor dates', async () => {
  const api = new ApiClient();
  const req = vi.spyOn(api, 'request').mockImplementation(async (path) => {
    if (path.startsWith('/reporting/reports?')) return { items: [], total: 0 };
    return {
      schema: 'REP04.2',
      captured_at: '2026-12-23T01:00:00Z',
      generated_by: 'admin',
      scope: { kind: 'DAILY', label: '2026-12-23', order_id: '', environment: '', anchor: '2026-12-23', from: null, to: null, bucket: 'hour' },
      presentation: { supplier: '', recipient: '', title: '', trends: true, details: true },
      totals: { total: 0, valid: 0, passed: 0, failed: 0, invalid: 0, unevaluated: 0, quarantined: 0 },
      metrics: [], taskStats: [], tasks: [], orders: [], spools: [], trace: { last_sample: null },
    };
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<ReportingReports api={api} user={user} data={makeWorkspace()} params={new URLSearchParams('kind=WEEKLY&anchor=2026-12-23')} />);
    });

    const weekInput = host.querySelector<HTMLInputElement>('input[type="week"][aria-label="统计周次"]')!;
    expect(weekInput.value).toBe('2026-W52');
    await act(async () => { setInputValue(weekInput, '2026-W50'); });
    expect(host.textContent).toContain('2026-12-07 至 2026-12-13（周一至周日）');

    // Switch to MONTHLY
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.rp-tabs button')].find(b => b.textContent === '月报')!.click(); });
    const monthInput = host.querySelector<HTMLInputElement>('input[type="month"][aria-label="统计月份"]')!;
    expect(monthInput).toBeTruthy();
    await act(async () => { setInputValue(monthInput, '2026-10'); });
    expect(host.textContent).toContain('2026年10月');

    // Switch to QUARTERLY
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.rp-tabs button')].find(b => b.textContent === '季报')!.click(); });
    const qSelect = host.querySelector<HTMLSelectElement>('select[aria-label="统计季度"]')!;
    expect(qSelect).toBeTruthy();
    await act(async () => { setInputValue(qSelect, '2'); });
    expect(host.textContent).toContain('2026 年第 2 季度');

    // Switch to YEARLY
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.rp-tabs button')].find(b => b.textContent === '年报')!.click(); });
    const ySelect = host.querySelector<HTMLSelectElement>('select[aria-label="统计年份"]')!;
    expect(ySelect).toBeTruthy();
    await act(async () => { setInputValue(ySelect, '2025'); });
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === '查询统计')!.click(); });
    const lastPreview = [...req.mock.calls].reverse().find(([p]) => p === '/reporting/preview');
    expect(lastPreview?.[1]).toMatchObject({ kind: 'YEARLY', anchor: '2025-01-01' });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
