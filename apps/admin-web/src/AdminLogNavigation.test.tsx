import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ApiClient } from '../../web/src/shared/api';
import { AdminApp } from './AdminApp';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openPage(hash: string, permissions = ['logs:read']) {
  const read = vi.spyOn(ApiClient.prototype, 'request').mockImplementation(async path => {
    if (path === '/auth/me') return { user: { name: '管理员', permissions } };
    if (path === '/admin/settings') return {};
    return { items: [], total: 42, page: 1, limit: 20 };
  });
  window.history.replaceState(null, '', hash);
  await act(async () => root.render(<AdminApp />));
  return read;
}

test.each([
  ['logs', '系统运行日志'],
  ['diagnostics', '数据接收记录'],
])('运行日志共用一个菜单，旧链接 %s 选中对应页签并保留请求号', async (view, label) => {
  const read = await openPage('#audit?view=' + view + '&request_id=req-1');
  expect(host.querySelector('.nav-scroll')?.textContent).not.toMatch(/采集诊断|数据接收记录/);
  expect([...host.querySelectorAll('.nav-item.active')].map(a => a.textContent)).toEqual(['运行日志']);
  expect(host.querySelector('.breadcrumb strong')?.textContent).toBe('运行日志');
  expect(host.querySelector('h1')?.textContent).toBe('运行日志');
  const tabs = [...host.querySelectorAll<HTMLAnchorElement>('nav[aria-label="日志分类"] a')];
  expect(tabs.map(a => a.textContent)).toEqual(['系统运行日志', '数据接收记录']);
  const current = tabs.find(a => a.getAttribute('aria-current') === 'page');
  expect(current?.textContent).toBe(label);
  expect(current?.hash).toBe(window.location.hash);
  expect(tabs.find(a => a !== current)?.hash).toBe(
    view === 'logs' ? '#audit?view=diagnostics' : '#audit?view=logs'
  );
  expect(read.mock.calls.map(([path]) => path).filter(path => /^\/admin\/(logs|diagnostics)\?/.test(path)))
    .toEqual([`/admin/${view}?request_id=req-1&limit=20`]);
});

test('数据接收记录查询、翻页和重置保持当前页签', async () => {
  await openPage('#audit?view=diagnostics');
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
  host.querySelector<HTMLSelectElement>('select[name="state"]')!.value = 'COMPLETED';
  await act(async () => button('查询').click());
  expect(window.location.hash).toContain('view=diagnostics&state=COMPLETED');
  await act(async () => button('下一页').click());
  expect(window.location.hash).toContain('state=COMPLETED&limit=20&page=2');
  await act(async () => button('重置').click());
  expect(window.location.hash).toBe('#audit?view=diagnostics');
  expect(host.querySelector('nav [aria-current="page"]')?.textContent).toBe('数据接收记录');
});

test('操作审计独立展示，仅有审计权限时不能读取接收记录', async () => {
  const read = await openPage('#audit', ['audit:read']);
  expect(host.querySelector('h1')?.textContent).toBe('操作审计');
  expect(host.querySelector('nav[aria-label="日志分类"]')).toBeNull();
  await act(async () => {
    window.location.hash = '#audit?view=diagnostics';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(host.textContent).toContain('无权查看');
  expect(read.mock.calls.some(([path]) => path.startsWith('/admin/diagnostics'))).toBe(false);
});
