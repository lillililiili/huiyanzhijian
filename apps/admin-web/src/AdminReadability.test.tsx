import { createRoot, type Root } from 'react-dom/client';
import { act, type ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminEvents } from './AdminPages';
import { ApiClient, Commands } from '../../web/src/shared/api';

let root: Root;
let container: HTMLDivElement;

async function render(node: ReactNode) {
  if (root) await act(async () => root.unmount());
  container?.remove();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(node));
}

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  vi.restoreAllMocks();
});

const adminUser = {
  id: 'u-admin-uuid-1234567890',
  name: '管理员',
  username: 'admin',
  factory_id: 'factory-local',
  permissions: ['data:read', 'users:manage', 'audit:read', 'logs:read', 'settings:write'],
};

const makeProps = () => {
  const api = new ApiClient();
  return { api, commands: new Commands(api), user: adminUser, params: new URLSearchParams() };
};

test('diagnostics receipt dialog renders Beijing time, Chinese statuses, 1-based index, business task/device labels, short ID copy and abnormal filter', async () => {
  const props = makeProps();
  const fullReqId = 'ec6b48a9-2a37-4a21-bf7f-0090bff366db';
  const fullTaskId = '8e36d238-f23f-4693-8e2d-f2d55e93c0b6';
  const fullStored1 = '807ba1a6-f213-4e33-9a00-112233445566';
  const fullStored2 = '7ab08a20-6630-4043-b111-223344556677';
  const fullStored3 = '2bf5b0dd-4bbe-4dbb-8222-334455667788';

  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });

  vi.spyOn(props.api, 'request').mockImplementation(async (path: string) => {
    if (path.includes('id=batch-1')) {
      return {
        items: [{ id: 'batch-1' }],
        total: 1,
        page: 1,
        limit: 20,
        devices: [{ id: 'HY-JX-01', name: '1号铜丝间隙仪', metric_code: 'WIRE_GAP' }],
        receipts: [
          {
            input_index: 0,
            receipt_status: 'STORED',
            error_code: null,
            task_id: fullTaskId,
            task_code: '202611300003',
            spool_code: 'P-2026-01',
            work_order_code: 'WO-2026-09',
            device_id: 'HY-JX-01',
            device_name: '1号铜丝间隙仪',
            stored_id: fullStored1,
          },
          {
            input_index: 1,
            receipt_status: 'DUPLICATE',
            error_code: null,
            task_id: fullTaskId,
            task_code: '202611300003',
            spool_code: 'P-2026-01',
            work_order_code: 'WO-2026-09',
            device_id: 'HY-JX-01',
            device_name: '1号铜丝间隙仪',
            stored_id: fullStored2,
          },
          {
            input_index: 2,
            receipt_status: 'QUARANTINED',
            error_code: 'TASK_BINDING_UNVERIFIED',
            task_id: null,
            task_code: null,
            spool_code: null,
            device_id: 'HY-JX-01',
            device_name: '1号铜丝间隙仪',
            stored_id: fullStored3,
          },
        ],
      };
    }
    return {
      items: [
        {
          id: 'batch-1',
          request_id: fullReqId,
          state: 'COMPLETED',
          total: 3,
          stored: 1,
          duplicate: 1,
          quarantined: 1,
          rejected: 0,
          received_at: '2026-11-30T05:48:40.994809Z',
        },
      ],
      devices: [{ id: 'HY-JX-01', name: '1号铜丝间隙仪', metric_code: 'WIRE_GAP' }],
      total: 1,
      page: 1,
      limit: 20,
    };
  });

  await render(<AdminEvents {...props} params={new URLSearchParams('view=diagnostics')} />);

  // List displays Beijing time, Chinese status, device dropdown, and short request ID
  expect(container.textContent).toContain('2026-11-30 13:48:40');
  expect(container.textContent).toContain('已完成');
  expect(container.textContent).toContain('#ec6b48a9…');
  const deviceSelect = container.querySelector<HTMLSelectElement>('select[name="device_id"]');
  expect(deviceSelect).not.toBeNull();
  expect(deviceSelect!.textContent).toContain('1号铜丝间隙仪（HY-JX-01）');

  // Open receipt detail dialog
  await act(async () => {
    [...container.querySelectorAll('button')].find(b => b.textContent === '查看回执')!.click();
  });

  const modal = document.querySelector('.admin-read-modal')!;
  expect(modal).not.toBeNull();
  expect(modal.querySelector('h2')!.textContent).toBe('数据接收详情');
  // Read-only dialog has no bottom form footer or duplicate cancel/submit buttons
  expect(modal.querySelector('.modal-footer')).toBeNull();

  // Check overview card & table content (excluding collapsed raw JSON block)
  const overviewText = modal.querySelector('.receipt-overview-card')!.textContent!;
  expect(overviewText).toContain('2026-11-30 13:48:40');
  expect(overviewText).toContain('已完成');
  expect(overviewText).not.toContain('COMPLETED');
  expect(overviewText).toContain('共接收 3 条');
  expect(overviewText).toContain('正常入库 1');
  expect(overviewText).toContain('重复跳过 1');
  expect(overviewText).toContain('异常隔离 1');

  const tableText = modal.querySelector('table')!.textContent!;
  expect(tableText).toContain('第 1 条');
  expect(tableText).toContain('第 2 条');
  expect(tableText).toContain('第 3 条');
  expect(tableText).toContain('正常入库');
  expect(tableText).toContain('重复跳过');
  expect(tableText).not.toContain('重复幂等');
  expect(tableText).toContain('任务 202611300003');
  expect(tableText).toContain('盘号 P-2026-01');
  expect(tableText).toContain('1号铜丝间隙仪');
  expect(tableText).toContain('任务绑定未核实');
  expect(tableText).not.toContain(fullTaskId);
  expect(tableText).toContain('#807ba1a6…');

  // Copy full UUID button copies exact 36-char ID
  const copyBtn = modal.querySelector<HTMLButtonElement>(`button[aria-label="复制完整编号 ${fullReqId}"]`)!;
  expect(copyBtn).not.toBeNull();
  await act(async () => copyBtn.click());
  expect(writeText).toHaveBeenCalledWith(fullReqId);

  // Filter to non-STORED rows only
  const abnormalTab = [...modal.querySelectorAll('button')].find(b => b.textContent?.includes('非正常入库（2）'))!;
  await act(async () => abnormalTab.click());
  const filteredTableText = modal.querySelector('table')!.textContent!;
  expect(filteredTableText).not.toContain('第 1 条');
  expect(filteredTableText).toContain('第 2 条');
  expect(filteredTableText).toContain('第 3 条');

  // Collapsed raw technical section is at the bottom with clear label
  expect(modal.querySelector('details.tech-raw-details summary')!.textContent).toContain('原始记录（运维用）');
});

test('audit view translates action/resource codes, resolves resource and factory names, and converts datetime-local filter to +08:00 ISO', async () => {
  const props = makeProps();
  vi.spyOn(props.api, 'request').mockResolvedValue({
    items: [
      {
        id: 'audit-1',
        actor_type: 'USER',
        actor_id: '7f112233-4455-6677-8899-aabbccddeeff',
        actor_name: '王质检（wang_qc）',
        action: 'USER_UPDATE',
        resource_type: 'USER',
        resource_id: '9a112233-4455-6677-8899-aabbccddeeff',
        resource_label: '张操作（zhang_op）',
        result: 'SUCCESS',
        request_id: '12345678-aaaa-bbbb-cccc-1234567890ab',
        occurred_at: '2026-11-30T06:00:00Z',
        details: {
          reason: '岗位轮换授权',
          before: { status: 'ACTIVE', roles: [{ factory_id: 'factory-local', role_code: 'viewer' }] },
          after: { status: 'ACTIVE', roles: [{ factory_id: 'factory-local', role_code: 'quality' }] },
        },
      },
    ],
    factory_names: { 'factory-local': '华东示范工厂' },
    total: 1,
    page: 1,
    limit: 20,
  });

  await render(<AdminEvents {...props} params={new URLSearchParams()} />);

  expect(container.textContent).toContain('王质检（wang_qc）');
  expect(container.textContent).toContain('修改账号资料与权限');
  expect(container.textContent).toContain('用户账号 · 张操作（zhang_op）');

  // Open audit detail dialog and verify factory + role Chinese translation
  await act(async () => {
    [...container.querySelectorAll('button')].find(b => b.textContent === '查看详情')!.click();
  });
  const modal = document.querySelector('.admin-read-modal')!;
  expect(modal.textContent).toContain('华东示范工厂：只读用户');
  expect(modal.textContent).toContain('华东示范工厂：操作员');
  expect(modal.textContent).toContain('岗位轮换授权');

  // Verify datetime-local input converts to +08:00 ISO string on form submit
  const fromInput = container.querySelector<HTMLInputElement>('input[name="from"]')!;
  expect(fromInput.type).toBe('datetime-local');
  fromInput.value = '2026-11-30T14:30:00';
  const form = container.querySelector<HTMLFormElement>('form.filters')!;
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(window.location.hash).toContain(encodeURIComponent('2026-11-30T14:30:00+08:00'));
});

test('LOG02: 审计与运行详情默认收起原文，慢请求列表只展示中文说明，保留设备范围和对象去重', async () => {
  const prevEnv = process.env.VITE_ENABLED_METRICS;
  delete process.env.VITE_ENABLED_METRICS; // default WIRE_GAP mode
  try {
    const props = makeProps();
    vi.spyOn(props.api, 'request').mockImplementation(async (path: string) => {
      if (path.startsWith('/admin/logs?')) {
        return {
          items: [
            {
              id: 'log-1',
              service: 'platform-api',
              level: 'WARN',
              event: 'HTTP_SLOW',
              message: '请求处理耗时较长',
              duration_ms: 1200,
              status: 200,
              code: 'OK',
              request_id: 'abcd1234-5678-90ab-cdef-112233445566',
              context: { method: 'GET', route: '/api/v1/catalog' },
              occurred_at: '2026-11-30T06:00:00Z',
            },
          ],
          total: 1,
          page: 1,
          limit: 20,
        };
      }
      return {
        items: [
          {
            id: 'audit-dev',
            actor_type: 'DEVICE',
            actor_id: 'cred-uuid-1234',
            actor_name: '设备凭据（HY-DG-01、HY-JX-01、HY-BY-01）',
            action: 'MEASUREMENT_BATCH_INGEST',
            resource_type: 'MEASUREMENT_BATCH',
            resource_id: 'batch-uuid-12345678',
            result: 'SUCCESS',
            request_id: 'req-uuid-12345678-aaaa-bbbb-ccccddddeeee',
            occurred_at: '2026-11-30T06:00:00Z',
            details: {},
          },
        ],
        total: 1,
        page: 1,
        limit: 20,
      };
    });

    await render(<AdminEvents {...props} params={new URLSearchParams()} />);
    // No duplicate top tab bar in AdminEvents
    expect(container.querySelector('.b3-tabs')).toBeNull();
    // Filters out unenabled HY-DG-01 and HY-BY-01 in WIRE_GAP mode
    expect(container.textContent).toContain('设备凭据（HY-JX-01）');
    expect(container.textContent).not.toContain('HY-DG-01');
    expect(container.textContent).not.toContain('HY-BY-01');

    // Resource type select has no duplicate label "产品规格档案" and hides dual-gauge "边缘初始化配置"
    const resOptions = [...container.querySelectorAll<HTMLOptionElement>('select[name="resource_type"] option')].map(o => o.textContent);
    expect(resOptions.filter(t => t === '产品规格档案')).toHaveLength(1);
    expect(resOptions).not.toContain('边缘初始化配置');

    // Even a login or audit entry without a field diff has a readable summary.
    await act(async () => {
      [...container.querySelectorAll('button')].find(b => b.textContent === '查看详情')!.click();
    });
    const auditModal = document.querySelector('.admin-read-modal')!;
    expect(auditModal.querySelector('details.tech-raw-details')?.hasAttribute('open')).toBe(false);
    expect(auditModal.querySelector('.admin-modal-subtitle')?.textContent).toContain('成功');
    expect(auditModal.textContent).not.toContain('执行结果');

    await render(<AdminEvents {...props} params={new URLSearchParams('view=logs')} />);
    expect(container.querySelector('tbody')?.textContent).toContain('耗时较长');
    expect(container.querySelector('tbody')?.textContent).toContain('处理成功');
    expect(container.textContent).not.toMatch(/GET |\/api\/|（200）|常规请求完成|不落库/);
    expect(container.querySelector('select[name="event"] option[value="HTTP_REQUEST"]')).toBeNull();
    await act(async () => {
      [...container.querySelectorAll('button')].find(b => b.textContent === '查看详情')!.click();
    });
    const logModal = document.querySelector('.admin-read-modal')!;
    const raw = logModal.querySelector('details.tech-raw-details')!;
    expect(raw.hasAttribute('open')).toBe(false);
    expect(raw.textContent).toContain('GET /api/v1/catalog');
    expect(raw.textContent).toContain('200');
    expect(logModal.querySelector('.receipt-overview-card')?.textContent).not.toContain('/api/');
    expect(logModal.textContent).not.toContain('服务模块');
  } finally {
    if (prevEnv === undefined) delete process.env.VITE_ENABLED_METRICS;
    else process.env.VITE_ENABLED_METRICS = prevEnv;
  }
});

test('LOG02: 审计原文折叠时仍能读到处置意见、结论与状态变化', async () => {
  const props = makeProps();
  const base = { result: 'SUCCESS', occurred_at: '2026-12-14T01:02:03Z', request_id: 'r-1' };
  vi.spyOn(props.api, 'request').mockResolvedValue({
    items: [
      { ...base, action: 'ALARM_VERIFIED_CLOSED', resource_type: 'ALARM',
        details: { previous_state: 'PROCESSING', target_state: 'REVIEWED', disposition: 'REWORK', opinion: '已完成返工并复测' } },
      { ...base, action: 'HISTORICAL_ASSIGNMENT_CORRECTED', resource_type: 'TASK', details: {} },
    ], total: 2, page: 1, limit: 20,
  });
  await render(<AdminEvents {...props} params={new URLSearchParams()} />);
  await act(async () => container.querySelector<HTMLButtonElement>('tbody tr td:last-child button')!.click());
  const modal = document.querySelector('.admin-read-modal')!;
  const overview = modal.querySelector('.receipt-overview-card')!.textContent!;
  expect(overview).toContain('真实缺陷，已返工');
  expect(overview).toContain('已完成返工并复测');
  expect(overview).toMatch(/处理中.*已结案/);
  expect(overview).not.toMatch(/PROCESSING|REVIEWED|REWORK/);
  expect(modal.querySelector('details.tech-raw-details')?.hasAttribute('open')).toBe(false);
  expect(container.querySelector('tbody')?.textContent).toContain('更正历史采样归属');
});

test('LOG02: 限流、服务失败和历史异常可读，排障字段只保留在原文', async () => {
  const props = makeProps();
  const base = {
    level: 'WARN', module: 'M04', route: '/api/v1/measurements:ingest', method: 'POST',
    duration_ms: 31, occurred_at: '2026-12-14T01:02:03Z', request_id: 'r-1',
  };
  vi.spyOn(props.api, 'request').mockResolvedValue({
    items: [
      { ...base, event: 'HTTP_REJECTED', status: 429, code: 'RATE_LIMITED' },
      { ...base, event: 'HTTP_REQUEST', message: '历史请求记录', status: 503, code: 'SOME_UNKNOWN_ERROR',
        module: 'M99', context: { task_ids: ['T01'], device_ids: ['HY-JX-01'], debug_field: 'INTERNAL_VALUE' },
        error: { type: 'Error', code: 'EFAIL', frames: ['file.ts:8:1'] } },
    ], total: 2, page: 1, limit: 20, devices: [{ id: 'HY-JX-01', name: '铜丝间隙检测设备' }],
  });
  await render(<AdminEvents {...props} params={new URLSearchParams('view=logs')} />);
  const rows = container.querySelectorAll('tbody tr');
  expect(rows[0].textContent).toContain('测量数据上报');
  expect(rows[0].textContent).toContain('请求过于频繁');
  expect(rows[1].textContent).toContain('失败');
  expect(container.querySelector('tbody')?.textContent).not.toMatch(/POST|\/api\/|HTTP|M99|SOME_UNKNOWN_ERROR|429|503/);
  await act(async () => rows[1].querySelector<HTMLButtonElement>('td:last-child button')!.click());
  const modal = document.querySelector('.admin-read-modal')!;
  const raw = modal.querySelector('details.tech-raw-details')!;
  expect(raw.textContent).toContain('file.ts:8:1');
  const visible = modal.cloneNode(true) as HTMLElement;
  visible.querySelector('details')!.remove();
  expect(visible.textContent).toContain('关联任务');
  expect(visible.textContent).toContain('铜丝间隙检测设备（HY-JX-01）');
  expect(visible.textContent).not.toMatch(/SOME_UNKNOWN_ERROR|task_ids|debug_field|EFAIL|file.ts|INTERNAL_VALUE/);
});

test('LOG02: 未识别的诊断状态和拒收原因不显示内部代码，也不误报正常', async () => {
  const props = makeProps();
  vi.spyOn(props.api, 'request').mockResolvedValue({
    items: [{ id: 'batch-test', state: 'NEW_STATE', total: 1, stored: 0, duplicate: 0, rejected: 1,
      quarantined: 0, received_at: '2026-12-14T01:02:03Z' }],
    receipts: [{ input_index: 0, receipt_status: 'FUTURE_STATE', error_code: 'NEW_REASON' }],
    total: 1, page: 1, limit: 20,
  });
  await render(<AdminEvents {...props} params={new URLSearchParams('view=diagnostics')} />);
  expect(container.querySelector('tbody')?.textContent).not.toContain('NEW_STATE');
  await act(async () => container.querySelector<HTMLButtonElement>('tbody td:last-child button')!.click());
  const detail = document.querySelector('.admin-read-modal')!;
  expect(detail.querySelector('tbody')?.textContent).not.toMatch(/NEW_REASON|FUTURE_STATE|正常/);
  expect(detail.querySelector('tbody')?.textContent).toContain('待核实');
  expect(detail.querySelector('details')?.textContent).toContain('NEW_REASON');
});

test('UI12: places .log-advanced before .filter-actions so action buttons stay grouped without order inversion', async () => {
  const props = makeProps();
  vi.spyOn(props.api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/admin/users/options')) {
      return { factories: [{ id: 'f1', name: '华东示范工厂' }], roles: [{ code: 'admin', name: '管理员' }] };
    }
    return { items: [], total: 0, page: 1, limit: 20 };
  });

  await render(<AdminEvents {...props} params={new URLSearchParams()} />);
  const form = container.querySelector<HTMLFormElement>('form.filters')!;
  const advanced = form.querySelector('details.log-advanced')!;
  const actions = form.querySelector('.filter-actions')!;
  expect(advanced).not.toBeNull();
  expect(actions).not.toBeNull();
  // Ensure .log-advanced precedes .filter-actions in DOM order
  expect(advanced.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(actions.querySelectorAll('button').length).toBe(3); // 查询 + 重置 + 导出当前页
});

test('NUM01: AuditEventDialog formats decimal fields with units and Chinese labels, and internal non-HTTP logs show 内部事件 instead of 0 ms', async () => {
  const props = makeProps();
  vi.spyOn(props.api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/admin/logs?')) {
      return {
        items: [
          {
            id: 'log-internal-1',
            service: 'platform-api',
            level: 'INFO',
            event: 'API_READY',
            message: '服务启动就绪',
            status: 0,
            duration_ms: 0,
            request_id: 'aaaa1111-2222-3333-4444-555566667777',
            context: { exit_code: 0 },
            occurred_at: '2026-12-08T02:00:00Z',
          },
        ],
        total: 1,
        page: 1,
        limit: 20,
      };
    }
    return {
      items: [
        {
          id: 'audit-spec-1',
          actor_type: 'USER',
          actor_id: 'u-1',
          actor_name: '管理员（admin）',
          action: 'SPECIFICATION_UPDATE',
          resource_type: 'SPECIFICATION',
          resource_id: 'SP110-800',
          resource_label: 'SP110-800 · 高压单芯电缆',
          result: 'SUCCESS',
          request_id: 'bbbb1111-2222-3333-4444-555566667777',
          occurred_at: '2026-12-08T02:00:00Z',
          details: {
            reason: '校准规格参数',
            before: {
              voltage_kv: '110.000',
              conductor_area_mm2: '630.0000',
              core_count: 1,
              shield_structure: 'wire',
              planned_length_m: '1000.0000000000',
            },
            after: {
              voltage_kv: '110.000',
              conductor_area_mm2: '800.0000',
              core_count: 1,
              shield_structure: 'wire',
              planned_length_m: '1250.5000000000',
            },
          },
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
    };
  });

  await render(<AdminEvents {...props} params={new URLSearchParams()} />);
  await act(async () => {
    [...container.querySelectorAll('button')].find(b => b.textContent === '查看详情')!.click();
  });
  const auditModal = document.querySelector('.admin-read-modal')!;
  const diffTableText = auditModal.querySelector('table')!.textContent!;
  expect(diffTableText).toContain('额定电压');
  expect(diffTableText).toContain('110 kV');
  expect(diffTableText).not.toContain('110.000');
  expect(diffTableText).toContain('导体截面积');
  expect(diffTableText).toContain('800 mm²');
  expect(diffTableText).not.toContain('800.0000');
  expect(diffTableText).toContain('铜丝疏绕屏蔽');
  expect(diffTableText).toContain('1250.5 m');

  await render(<AdminEvents {...props} params={new URLSearchParams('view=logs')} />);
  expect(container.textContent).toContain('内部事件');
  expect(container.textContent).not.toContain('耗时 0 ms');
});

test('audit list and detail dialog translate TASK_PRODUCTION_INFO_UPDATED, ODM_ORDER_AUTO_BOUND and task relation fields without leaking raw snake_case keys', async () => {
  const props = makeProps();
  vi.spyOn(props.api, 'request').mockResolvedValue({
    items: [
      {
        id: 'audit-prod-1',
        actor_type: 'USER',
        actor_id: 'u-1',
        actor_name: '管理员（admin）',
        action: 'TASK_PRODUCTION_INFO_UPDATED',
        resource_type: 'TASK',
        resource_id: '742a7c77-30c6-4b0c-973d-a25e6cce123e',
        resource_label: '任务 202612020003',
        result: 'SUCCESS',
        request_id: 'cccc1111-2222-3333-4444-555566667777',
        occurred_at: '2026-12-02T10:13:16Z',
        details: {
          before: {
            spool_id: null,
            work_order_id: null,
            external_code: null,
            specification_id: 'SP110-800',
          },
          after: {
            spool_id: '99998888-7777-6666-5555-444433332222',
            work_order_id: '11112222-3333-4444-5555-666677778888',
            external_code: 'WO-20261202-01',
            specification_id: 'SP110-800',
            extra_debug: { trace_type: 'DIAGNOSTIC' },
            rule_snapshot: { method_version: 'TEST_METHOD' },
            state: 'UNMAPPED_STATUS',
          },
        },
      },
      {
        id: 'audit-odm-1',
        actor_type: 'SYSTEM',
        actor_id: 'SYSTEM',
        actor_name: '系统自动执行',
        action: 'ODM_ORDER_AUTO_BOUND',
        resource_type: 'TASK',
        resource_id: '742a7c77-30c6-4b0c-973d-a25e6cce123e',
        resource_label: '任务 202612020003',
        result: 'SUCCESS',
        request_id: 'dddd1111-2222-3333-4444-555566667777',
        occurred_at: '2026-12-02T10:13:15Z',
        details: {},
      },
    ],
    total: 2,
    page: 1,
    limit: 20,
  });

  await render(<AdminEvents {...props} params={new URLSearchParams()} />);
  expect(container.textContent).toContain('补录任务生产与规格信息');
  expect(container.textContent).toContain('设备工单自动绑定任务');
  expect(container.textContent).not.toContain('TASK_PRODUCTION_INFO_UPDATED');
  expect(container.textContent).not.toContain('ODM_ORDER_AUTO_BOUND');

  await act(async () => {
    [...container.querySelectorAll('button')].find(b => b.textContent === '查看详情')!.click();
  });
  const modal = document.querySelector('.admin-read-modal')!;
  const diffTable = modal.querySelector('table')!.textContent!;
  expect(diffTable).toContain('关联线盘编号');
  expect(diffTable).toContain('关联工单编号');
  expect(diffTable).toContain('工单号');
  expect(diffTable).toContain('产品规格编号');
  expect(diffTable).toContain('#99998888…');
  expect(diffTable).not.toContain('spool_id');
  expect(diffTable).not.toContain('work_order_id');
  expect(diffTable).not.toContain('external_code');
  expect(diffTable).not.toMatch(/extra_debug|trace_type|DIAGNOSTIC|method_version|TEST_METHOD|UNMAPPED_STATUS/);
  expect(modal.querySelector('details:not([open])')?.textContent).toContain('TEST_METHOD');
});
