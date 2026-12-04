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
  expect(modal.querySelector('details.tech-raw-details summary')!.textContent).toContain('展开技术排障原始记录');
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

test('UI10: deduplicates audit/log modals, filters unenabled device credentials, deduplicates resource_type options, and shows HTTP route on generic logs', async () => {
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
              level: 'INFO',
              event_code: 'HTTP_REQUEST',
              message: '请求处理完成',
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

    // Open audit detail with empty details -> auto-expands raw JSON and avoids repeating actor/result cards
    await act(async () => {
      [...container.querySelectorAll('button')].find(b => b.textContent === '查看详情')!.click();
    });
    const auditModal = document.querySelector('.admin-read-modal')!;
    expect(auditModal.querySelector('details.tech-raw-details')?.hasAttribute('open')).toBe(true);
    expect(auditModal.textContent).not.toContain('执行结果');

    // Switch to runtime logs view -> shows GET /api/v1/catalog under generic 请求处理完成 and deduplicates LogDetail
    await render(<AdminEvents {...props} params={new URLSearchParams('view=logs')} />);
    expect(container.textContent).toContain('GET /api/v1/catalog');
    await act(async () => {
      [...container.querySelectorAll('button')].find(b => b.textContent === '查看详情')!.click();
    });
    const logModal = document.querySelector('.admin-read-modal')!;
    expect(logModal.textContent).toContain('调用接口 / 事件源');
    expect(logModal.textContent).toContain('GET /api/v1/catalog');
    expect(logModal.textContent).not.toContain('服务模块');
  } finally {
    if (prevEnv === undefined) delete process.env.VITE_ENABLED_METRICS;
    else process.env.VITE_ENABLED_METRICS = prevEnv;
  }
});
