import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AdminEvents } from './AdminPages';
import { ApiClient, Commands, type Person } from '../../web/src/shared/api';

const adminUser: Person = {
  id: 'u-admin',
  username: 'admin',
  name: '管理员',
  factory_id: 'F01',
  permissions: ['logs:read', 'audit:read'],
};

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

test('4182 数据接收记录展示隔离/暂拒汇总提醒、保持页签筛选异常批次并显示暂拒后已补传状态', async () => {
  const api = new ApiClient();
  vi.spyOn(api, 'request').mockImplementation(async (path: string) => {
    if (path.includes('id=batch-1')) {
      return {
        items: [
          {
            id: 'batch-1',
            request_id: '12345678-aaaa-bbbb-cccc-1234567890ab',
            state: 'COMPLETED',
            total: 1,
            stored: 0,
            duplicate: 0,
            quarantined: 0,
            rejected: 1,
            recovered_rejected: 1,
            received_at: '2026-12-20T01:05:00.000000Z',
          },
        ],
        total: 1,
        page: 1,
        limit: 20,
        receipts: [
          {
            input_index: 0,
            source_id: '910001-0',
            receipt_status: 'REJECTED',
            error_code: 'ACCESS_DENIED',
            field_errors: [],
            stored_id: null,
            recovered_later: true,
            recovered_stored_id: 'abcdef12-3456-7890-abcd-ef1234567890',
            retryable: true,
            task_id: 'task-1',
            task_code: '202612200008',
            spool_code: 'SIM-DRILL-01',
            work_order_code: 'SIM-DRILL-01',
            device_id: 'HY-JX-01',
            device_name: '铜丝间隙检测仪',
          },
        ],
      };
    }
    return {
      items: [
        {
          id: 'batch-1',
          request_id: '12345678-aaaa-bbbb-cccc-1234567890ab',
          state: 'COMPLETED',
          total: 1,
          stored: 0,
          duplicate: 0,
          quarantined: 0,
          rejected: 1,
          recovered_rejected: 1,
          received_at: '2026-12-20T01:05:00.000000Z',
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
      devices: [{ id: 'HY-JX-01', name: '铜丝间隙检测仪', metric_code: 'WIRE_GAP' }],
      anomaly_summary: {
        anomaly_batches: 1,
        quarantined_total: 0,
        rejected_total: 1,
        recovered_total: 1,
        pending_retry_total: 0,
      },
    };
  });

  await render(
    <AdminEvents
      api={api}
      commands={new Commands(api)}
      user={adminUser}
      params={new URLSearchParams('view=diagnostics')}
    />
  );

  expect(host.textContent).toContain('当前查询范围有 1 批存在隔离或暂拒记录');
  expect(host.textContent).toContain('1 条已在恢复后自动补传');
  expect(host.textContent).toContain('已补传 1');
  expect(host.textContent).not.toMatch(/COMPLETED|ACCESS_DENIED|REJECTED/);

  const detailBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '查看回执')!;
  await act(async () => detailBtn.click());

  expect(document.body.textContent).toContain('暂拒后已补传');
  expect(document.body.textContent).toContain('恢复后已自动补传');
  expect(document.body.textContent).toContain('#abcdef12…');
});
