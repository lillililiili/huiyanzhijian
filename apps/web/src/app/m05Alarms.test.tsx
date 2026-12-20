import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AnomalyRecords } from '../live/AnomalyRecords';
import { ApiClient, emptyWorkspace } from '../live/api';
import type { AlarmDetail, AlarmItem, AlarmListResponse } from '../live/alarmTypes';

let root: Root, container: HTMLDivElement;

const sampleAlarm: AlarmItem = {
  id: 'ALR-TEST-001',
  factory_id: 'factory-local',
  device_id: 'HY-DG-01',
  task_id: 'task-1001',
  spool_id: 'spool-2001',
  work_order_id: 'wo-3001',
  source_alarm_key: 'ALARM:HY-DG-01:task-1001:SHIELD_OVERLAP_RATE',
  alarm_type: 'QUALITY',
  metric_code: 'SHIELD_OVERLAP_RATE',
  severity: 'CRITICAL',
  lifecycle: 'ACTIVE',
  handling_state: 'PENDING',
  sample_count: 4,
  start_position_m: '2.0000000000',
  end_position_m: '3.5000000000',
  peak_value: '5.0000000000',
  unit: '%',
  acknowledged_at: null,
  acknowledged_by: null,
  triggered_at: '2026-10-28T02:00:00.000Z',
  recovered_at: null,
  version: 1,
  created_at: '2026-10-28T02:00:01.000Z'
};

const sampleDetail: AlarmDetail = {
  ...sampleAlarm,
  actions: [
    {
      id: 'act-1',
      action: 'TRIGGER',
      actor_id: 'SYSTEM',
      actor_name: '质量检测引擎',
      from_state: 'PENDING',
      to_state: 'PENDING',
      opinion: '连续4个测点超限，触发搭盖率报警',
      evidence_refs: null,
      occurred_at: '2026-10-28T02:00:00.000Z'
    }
  ]
};

function setup(query = '') {
  const api = new ApiClient();
  const data = {
    ...emptyWorkspace,
    catalog: {
      ...emptyWorkspace.catalog,
      device: [
        { id: 'HY-DG-01', name: '搭盖率检测仪', model: 'M1', metric_code: 'SHIELD_OVERLAP_RATE', process_id: 'P1', line_id: 'L1', enabled: true, data_environment: 'SIMULATED' }
      ]
    },
    tasks: [
      {
        id: 'task-1001',
        task_code: '20261028-TASK-01',
        spool_id: 'spool-2001',
        work_order_id: 'wo-3001',
        device_id: 'HY-DG-01',
        metric_code: 'SHIELD_OVERLAP_RATE',
        process_id: 'P1',
        specification_id: 'S1',
        planned_length_m: '20',
        data_environment: 'SIMULATED',
        state: 'RUNNING',
        version: 1,
        rule_snapshot: {} as any,
        context_snapshot: { spool_code: '盘-001', external_code: 'WO-001' } as any,
        created_at: '2026-10-28T02:00:00.000Z'
      } as any
    ],
    spools: [{ id: 'spool-2001', spool_code: '盘-001', work_order_id: 'wo-3001', created_at: '' }],
    orders: [{ id: 'wo-3001', external_code: 'WO-001', specification_id: 'S1', created_at: '' }]
  };

  return { api, data, params: new URLSearchParams(query) };
}

async function renderComponent(p: ReturnType<typeof setup>, alarmList = [sampleAlarm]) {
  const spy = vi.spyOn(p.api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/alarms?')) {
      return { items: alarmList, has_more: false, next_cursor: null } as AlarmListResponse;
    }
    if (path === '/alarms/ALR-TEST-001') {
      return sampleDetail;
    }
    if (path === '/alarms:aggregate') {
      return { total_fail_points: 4, created_alarms: 1, updated_alarms: 0 };
    }
    if (path.startsWith('/alarms/ALR-TEST-001:')) {
      return { id: 'ALR-TEST-001', handling_state: 'HANDLED' };
    }
    if (path === '/measurements?quality=FAIL' || path.startsWith('/measurements?')) {
      return { items: [], total: 0, has_more: false, next_cursor: null };
    }
    return {} as any;
  });

  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<AnomalyRecords {...p} />));
  return spy;
}

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  vi.restoreAllMocks();
});

test('WP4.2: renders M05 workbench tabs, KPIs and alarm item with defect meters', async () => {
  const p = setup();
  await renderComponent(p);

  // 1. 验证 Tabs 切换入口
  expect(container.textContent).toContain('报警事件（1）');
  expect(container.textContent).toContain('超限采样明细');
  expect(container.textContent).toContain('每 5 秒自动刷新');
  expect(container.textContent).not.toContain('后台轮询');

  // 2. 验证 KPI 卡片
  expect(container.textContent).toContain('待确认响应');
  expect(container.textContent).toContain('处理中');
  expect(container.textContent).toContain('已结案');
  // ALM02：不再有主管复核
  expect(container.textContent).not.toContain('主管复核');

  // 3. 验证报警表格中的关键字段（编号、缺陷区段米数、采样点数、峰值）
  expect(container.textContent).toContain('ALR-TEST-001');
  expect(container.textContent).toContain('2 m ~ 3.5 m');
  expect(container.textContent).toContain('共包含 4 个超限测点');
  expect(container.textContent).toContain('5.00 %');
});

test('ALM03: 报警状态卡每项独占一个等宽列，没有空列和重复状态说明', async () => {
  await renderComponent(setup(), [
    sampleAlarm,
    { ...sampleAlarm, id: 'processing', handling_state: 'PROCESSING' },
    { ...sampleAlarm, id: 'handled', handling_state: 'HANDLED' },
    { ...sampleAlarm, id: 'closed', handling_state: 'REVIEWED' },
  ]);
  const style = document.createElement('style');
  style.textContent = readFileSync(resolve(__dirname, '../live/alarms.css'), 'utf8');
  container.append(style);

  const row = container.querySelector('.alarm-kpis')!;
  const cards = Array.from(row.querySelectorAll('.kpi'));
  expect(cards.map(card => card.querySelector('.kpi-label')?.textContent)).toEqual(['待确认响应', '处理中', '已结案']);
  expect(cards.map(card => card.querySelector('.kpi-value')?.textContent)).toEqual(['1', '2', '1']);
  expect(getComputedStyle(row).gridTemplateColumns.replace(/\s/g, '')).toBe(`repeat(${cards.length},minmax(0,1fr))`);
  expect(Array.from(row.querySelectorAll('.kpi-note:not(:empty)'), note => note.textContent)).toEqual(['已确认，待结案']);
});

test('WP4.2: operator can acknowledge alarm via one-click Ack', async () => {
  const p = setup();
  const reqSpy = await renderComponent(p);

  const ackBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('一键确认'));
  expect(ackBtn).toBeDefined();

  await act(async () => ackBtn!.click());
  expect(reqSpy).toHaveBeenCalledWith('/alarms/ALR-TEST-001:ack', {});
});

test('ALM02: handling picks a conclusion and closes the alarm directly', async () => {
  const p = setup();
  const processingAlarm = { ...sampleAlarm, handling_state: 'PROCESSING' as const };
  const reqSpy = await renderComponent(p, [processingAlarm]);

  const handleBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('处理并结案'));
  expect(handleBtn).toBeDefined();
  expect(Array.from(container.querySelectorAll('button')).some(b => b.textContent?.includes('主管复核'))).toBe(false);

  await act(async () => handleBtn!.click());

  const modal = document.querySelector('.modal');
  expect(modal).not.toBeNull();
  expect(modal!.textContent).toContain('处理结论');
  expect(modal!.textContent).toContain('误报');
  expect(modal!.textContent).toContain('真实缺陷，已返工');
  expect(modal!.querySelector('input[name=evidence_name]')).toBeNull();
  // 单选项不能包在 label 里，否则点哪一项都会选中第一项
  expect(modal!.querySelector('label input[name=disposition]')?.closest('label')?.querySelectorAll('input[name=disposition]').length).toBe(1);

  modal!.querySelector<HTMLInputElement>('input[name=disposition][value=FALSE_ALARM]')!.checked = true;
  modal!.querySelector<HTMLTextAreaElement>('textarea[name=opinion]')!.value = '复查为铜丝反光';

  await act(async () => {
    modal!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  expect(reqSpy).toHaveBeenCalledWith('/alarms/ALR-TEST-001:handle', {
    disposition: 'FALSE_ALARM',
    opinion: '复查为铜丝反光',
    action_plan: undefined
  });
  expect(reqSpy).not.toHaveBeenCalledWith(expect.stringContaining(':review'), expect.anything());
});

test('ALM02: legacy alarm waiting for review can be closed the same way', async () => {
  const p = setup();
  const handledAlarm = { ...sampleAlarm, handling_state: 'HANDLED' as const };
  await renderComponent(p, [handledAlarm]);
  expect(container.textContent).toContain('待结案');
  expect(Array.from(container.querySelectorAll('button')).some(b => b.textContent?.includes('处理并结案'))).toBe(true);
});

test('WP4.2: clicking detail opens drawer with audit timeline', async () => {
  const p = setup();
  await renderComponent(p);

  const detailBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('轨迹详情'));
  expect(detailBtn).toBeDefined();

  await act(async () => detailBtn!.click());

  const drawer = document.querySelector('.drawer');
  expect(drawer).not.toBeNull();
  expect(drawer!.textContent).toContain('处置记录');
  expect(drawer!.textContent).toContain('质量检测引擎');
  expect(drawer!.textContent).toContain('连续4个测点超限，触发搭盖率报警');
  // 验证四阶生命周期总览与待办节点占位（含中文状态流转标签）
  expect(drawer!.textContent).toContain('监测触发');
  expect(drawer!.textContent).toContain('当前待办');
  expect(drawer!.textContent).toContain('确认 · 质量人员');
  expect(drawer!.textContent).toContain('处理并结案 · 质量人员');
  expect(drawer!.textContent).not.toContain('现场操作员');
  expect(drawer!.textContent).not.toContain('主管复核');
  expect(drawer!.querySelectorAll('.timeline-item').length).toBe(3);
});

test('WP4.2: acknowledging inside drawer immediately syncs state, stepper and next action button', async () => {
  const p = setup();
  let currentDetail: AlarmDetail = sampleDetail;
  vi.spyOn(p.api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/alarms?')) {
      return { items: [sampleAlarm], has_more: false, next_cursor: null } as AlarmListResponse;
    }
    if (path === '/alarms/ALR-TEST-001') {
      return currentDetail;
    }
    if (path === '/alarms/ALR-TEST-001:ack') {
      currentDetail = {
        ...sampleAlarm,
        handling_state: 'PROCESSING',
        acknowledged_at: '2026-10-28T02:05:00.000Z',
        acknowledged_by: '质量管理员（admin）',
        actions: [
          ...sampleDetail.actions,
          {
            id: 'act-2',
            action: 'ACKNOWLEDGE',
            actor_id: 'u-admin',
            actor_name: '质量管理员（admin）',
            from_state: 'PENDING',
            to_state: 'PROCESSING',
            opinion: '操作员已确认看到报警',
            evidence_refs: null,
            occurred_at: '2026-10-28T02:05:00.000Z'
          }
        ]
      };
      return { id: 'ALR-TEST-001', handling_state: 'PROCESSING', acknowledged_at: '2026-10-28T02:05:00.000Z', acknowledged_by: '质量管理员（admin）' };
    }
    if (path.startsWith('/measurements?')) {
      return { items: [], total: 0, has_more: false, next_cursor: null };
    }
    return {} as any;
  });

  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<AnomalyRecords {...p} />));

  const detailBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('轨迹详情'))!;
  await act(async () => detailBtn.click());

  const drawer = document.querySelector('.drawer')!;
  const drawerAckBtn = Array.from(drawer.querySelectorAll('button')).find(b => b.textContent?.includes('一键确认报警'));
  expect(drawerAckBtn).toBeDefined();

  await act(async () => drawerAckBtn!.click());

  // 抽屉无需关闭重开，按钮立即切换为「处理并结案」，已记录节点增至 2 条，待办剩 1 条
  expect(Array.from(drawer.querySelectorAll('button')).some(b => b.textContent?.includes('处理并结案'))).toBe(true);
  expect(drawer.querySelectorAll('.timeline-item.is-occurred').length).toBe(2);
  expect(drawer.querySelectorAll('.timeline-item.is-pending').length).toBe(1);
  expect(drawer.textContent).toContain('质量管理员（admin）');
});

test('WP4.2: user can switch to Tab 2 for raw measurement records', async () => {
  const p = setup();
  await renderComponent(p);

  const tab2Btn = Array.from(container.querySelectorAll<HTMLButtonElement>('.alarms-workbench-tabs button'))[1];
  await act(async () => tab2Btn.click());

  expect(container.textContent).toContain('筛选范围超限记录');
  expect(container.textContent).toContain('涉及任务（当前页）');
  expect(container.textContent).not.toContain('外部输入');
  expect(container.textContent).not.toContain('设备采集');
});
