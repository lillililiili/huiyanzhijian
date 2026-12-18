import { createRoot, type Root } from 'react-dom/client';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ReportsLivePage, ReportLiveView } from '../live/ReportsLivePage';
import { ApiClient, emptyWorkspace, type Person, type Task } from '../live/api';
import type { QualityReportItem, ReportListResponse } from '../live/reportTypes';

let root: Root, container: HTMLDivElement;

async function render(node: ReactNode) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(node));
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

const mockTask: Task = {
  id: 'task-01',
  task_code: 'TASK-20261028-01',
  spool_id: 'spool-01',
  work_order_id: 'wo-01',
  specification_id: 'spec-01',
  process_id: 'proc-01',
  device_id: 'HY-JX-01',
  metric_code: 'WIRE_GAP',
  recipe_version_id: 'rec-01',
  state: 'ENDED',
  version: '1',
  planned_length_m: '2500',
  data_environment: 'REAL',
  created_at: '2026-10-28 08:00:00',
  started_at: '2026-10-28 08:10:00',
  ended_at: '2026-10-28 10:00:00',
  rule_snapshot: {
    approval_state: 'APPROVED',
    method_id: 'm1',
    method_version: '1',
    comparison: { operator: 'LE', lower: null, upper: '3' }
  },
  context_snapshot: {
    spool_code: 'P2026102801',
    external_code: 'WO2026102801',
    specification: {
      id: 'spec-01',
      name: '高压电缆 110kV',
      voltage_kv: '110',
      conductor_area_mm2: '800',
      core_count: 1,
      shield_structure: 'copper_wire',
      enabled: true
    },
    device: {
      id: 'HY-JX-01',
      name: '铜丝屏蔽相邻铜丝间隙检测设备',
      model: 'WIE-TS-3220',
      metric_code: 'WIRE_GAP',
      process_id: 'proc-01',
      line_id: 'line-01',
      enabled: true,
      data_environment: 'REAL'
    }
  },
  measurements: {
    task_id: 'task-01',
    total: 1000,
    valid: 990,
    invalid: 10,
    passed: 990,
    failed: 0,
    unevaluated: 0,
    quarantined: 0,
    first_sample_at: '2026-10-28 08:15:00',
    latest_sample_at: '2026-10-28 09:55:00',
    minimum: '1.22',
    maximum: '2.48',
    mean: '1.81',
    unit: 'mm'
  }
};

const seededReport: QualityReportItem = {
  id: 'RP-20261028-001',
  factory_id: 'f1',
  report_code: 'RP-20261028-001',
  revision: 1,
  report_kind: 'SPOOL_SUMMARY',
  data_environment: 'REAL',
  spool_id: 'spool-01',
  work_order_id: 'wo-01',
  task_ids: ['task-01'],
  state: 'GENERATED',
  final_result: 'PASS',
  snapshot_hash: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b',
  coverage_snapshot: {
    start_position_m: '0.000',
    end_position_m: '2500.000',
    total_covered_meters: '2500.000',
    total_records: 1000,
    quarantined_records: 0,
    valid_records: 990,
    coverage_completeness: 'COMPLETE'
  },
  statistics: {
    WIRE_GAP: {
      metric_code: 'WIRE_GAP',
      unit: 'mm',
      total_samples: 1000,
      valid_samples: 990,
      passed_samples: 990,
      failed_samples: 0,
      min_value: '1.22',
      max_value: '2.48',
      avg_value: '1.81',
      compliance_rate: 100,
      verdict: 'PASS'
    }
  },
  query_cutoff: '2026-10-28T10:00:00Z',
  generated_by: '质量工程师',
  published_by: null,
  published_at: null,
  created_at: '2026-10-28 10:05:00'
};

function createMockReportApi() {
  const store: QualityReportItem[] = [structuredClone(seededReport)];
  const api = new ApiClient();
  vi.spyOn(api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/reports?')) {
      return { items: [...store], has_more: false, next_cursor: null } as ReportListResponse;
    }
    if (path === '/reports:generate') {
      const next: QualityReportItem = {
        ...structuredClone(seededReport),
        id: `RP-20261028-00${store.length + 1}`,
        report_code: `RP-20261028-00${store.length + 1}`
      };
      store.unshift(next);
      return next;
    }
    if (path.startsWith('/reports/')) {
      const id = decodeURIComponent(path.slice('/reports/'.length));
      const hit = store.find(r => r.id === id || r.report_code === id);
      if (hit) return structuredClone(hit);
    }
    throw new Error('unexpected path: ' + path);
  });
  return api;
}

const user: Person = {
  id: 'u1',
  username: 'quality_admin',
  name: '质量工程师',
  factory_id: 'f1',
  permissions: ['data:read', 'quality:write', 'reports:read', 'reports:write']
};

test('reports list page renders seeded reports and KPIs', async () => {
  const data = structuredClone(emptyWorkspace);
  data.tasks = [mockTask];
  const api = createMockReportApi();

  await render(
    <ReportsLivePage
      api={api}
      data={data}
      user={user}
      params={new URLSearchParams()}
      refresh={vi.fn(async () => {})}
    />
  );

  expect(container.textContent).toContain('质量报告管理');
  expect(container.textContent).toContain('RP-20261028-001');
  expect(container.textContent).toContain('出厂最终检验报告');
  expect(container.textContent).toContain('TASK-20261028-01');
});

test('opening create modal and generating report appends to report list', async () => {
  const data = structuredClone(emptyWorkspace);
  data.spools = [{ id: 'spool-01', spool_code: 'P2026102801', work_order_id: 'wo-01', created_at: mockTask.created_at }];
  data.tasks = [mockTask];
  const api = createMockReportApi();

  await render(
    <ReportsLivePage
      api={api}
      data={data}
      user={user}
      params={new URLSearchParams()}
      refresh={vi.fn(async () => {})}
    />
  );

  const createBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b =>
    b.textContent?.includes('出具质量检验报告')
  )!;
  await act(async () => createBtn.click());

  expect(document.body.textContent).toContain('出厂最终质量检验报告');
  expect(document.querySelector('.modal option')?.textContent).toBe('P2026102801（关联 1 个任务）');
  expect(document.querySelector<HTMLInputElement>('.modal input[name="tpl"]')?.value).toBe('线缆质量检测报告标准模板 · V1.0');

  const submitBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b =>
    b.textContent === '确认生成并归档'
  )!;
  await act(async () => submitBtn.click());

  expect(container.textContent).toContain('已归档质量报告');
  expect(container.querySelectorAll('tbody tr').length).toBeGreaterThanOrEqual(2);
});

test('report detail preview renders paper layout, header, and metadata', async () => {
  const data = structuredClone(emptyWorkspace);
  data.tasks = [mockTask];
  const api = createMockReportApi();

  await render(
    <ReportLiveView
      api={api}
      data={data}
      user={user}
      params={new URLSearchParams('id=RP-20261028-001')}
      refresh={vi.fn(async () => {})}
    />
  );

  expect(container.textContent).toContain('报告预览与导出');
  expect(container.textContent).toContain('RP-20261028-001');
  expect(container.querySelector('.report-main-title')?.textContent).toBe('线缆出厂质量检测报告');
  expect(container.textContent).toContain('慧眼智检 · 质见未来');
  expect(container.textContent).toContain('打印 / 保存 PDF');
});

test('report preview preserves the archived template title when provided', async () => {
  const api = new ApiClient();
  const title = '高压电缆出厂质量检测报告';
  vi.spyOn(api, 'request').mockResolvedValue({ ...seededReport, template_snapshot: { title } });
  await render(
    <ReportLiveView api={api} data={emptyWorkspace} user={user}
      params={new URLSearchParams('id=RP-20261028-001')} refresh={vi.fn(async () => {})} />
  );
  expect(container.querySelector('.report-main-title')?.textContent).toBe(title);
});
