import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AnomalyRecords } from '../live/AnomalyRecords';
import { ApiClient, emptyWorkspace } from '../live/api';
import type { AlarmDetail, AlarmItem, AlarmListResponse, Reinspection } from '../live/alarmTypes';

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

async function renderComponent(p: ReturnType<typeof setup>, alarmList = [sampleAlarm], detail = sampleDetail) {
  const spy = vi.spyOn(p.api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/alarms?')) {
      return { items: alarmList, has_more: false, next_cursor: null } as AlarmListResponse;
    }
    if (path === '/alarms/ALR-TEST-001') {
      return { ...detail };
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
  vi.useRealTimers();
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

test('ALM04: pending alarm opens unified drawer and closes in one step without second modal', async () => {
  const p = setup();
  const reqSpy = await renderComponent(p);

  // 列表精简：无“生命周期”筛选项、无“活动中”重复红牌、单行只留 1 个“处理”主按钮
  expect(container.textContent).not.toContain('全部生命周期');
  expect(container.textContent).not.toContain('活动中');
  const handleBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button')).find(b => b.textContent === '处理');
  expect(handleBtn).toBeDefined();
  expect(Array.from(container.querySelectorAll('tbody button')).length).toBe(1);

  await act(async () => handleBtn!.click());

  const drawer = document.querySelector('.drawer');
  expect(drawer).not.toBeNull();
  expect(document.querySelector('.modal')).toBeNull();
  expect(drawer!.textContent).toContain('处理结论');
  expect(drawer!.textContent).toContain('误报');
  expect(drawer!.textContent).toContain('报告自动剔除');
  expect(drawer!.textContent).toContain('现场已处理');

  const falseAlarmRadio = drawer!.querySelector<HTMLInputElement>('input[name=disposition][value=FALSE_ALARM]')!;
  await act(async () => {
    falseAlarmRadio.click();
  });
  const opinionBox = drawer!.querySelector<HTMLTextAreaElement>('textarea[name=opinion]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(opinionBox, '复查为铜丝反光');
    opinionBox.dispatchEvent(new Event('input', { bubbles: true }));
    opinionBox.dispatchEvent(new Event('change', { bubbles: true }));
  });

  await act(async () => {
    drawer!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  expect(reqSpy).toHaveBeenCalledWith(
    '/alarms/ALR-TEST-001:handle',
    {
      disposition: 'FALSE_ALARM',
      opinion: '复查为铜丝反光'
    },
    expect.objectContaining({
      'Idempotency-Key': expect.any(String),
      'If-Match': '1'
    })
  );
  expect(reqSpy).not.toHaveBeenCalledWith(expect.stringContaining(':review'), expect.anything());
});

test('ALM02 / ALM04: processing alarm picks a conclusion and closes inside drawer directly', async () => {
  const p = setup();
  const processingAlarm = { ...sampleAlarm, handling_state: 'PROCESSING' as const };
  const reqSpy = await renderComponent(p, [processingAlarm]);

  const handleBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button')).find(b => b.textContent === '处理');
  expect(handleBtn).toBeDefined();
  expect(Array.from(container.querySelectorAll('button')).some(b => b.textContent?.includes('主管复核'))).toBe(false);

  await act(async () => handleBtn!.click());

  const drawer = document.querySelector('.drawer')!;
  expect(drawer.querySelector('.alarm-followup-link a')?.textContent).toContain('查看该时段记录');
  expect(drawer.querySelector('label input[name=disposition]')?.closest('label')?.querySelectorAll('input[name=disposition]').length).toBe(1);

  await act(async () => {
    drawer.querySelector<HTMLInputElement>('input[name=disposition][value=REWORK]')!.click();
  });

  await act(async () => {
    drawer.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  expect(reqSpy).toHaveBeenCalledWith(
    '/alarms/ALR-TEST-001:handle',
    {
      disposition: 'REWORK',
      opinion: undefined
    },
    expect.objectContaining({
      'Idempotency-Key': expect.any(String),
      'If-Match': '1'
    })
  );
});

test('ALM02: legacy alarm waiting for review can be closed the same way', async () => {
  const p = setup();
  const handledAlarm = { ...sampleAlarm, handling_state: 'HANDLED' as const };
  await renderComponent(p, [handledAlarm]);
  expect(container.textContent).toContain('待结案');
  expect(Array.from(container.querySelectorAll('tbody button')).some(b => b.textContent === '处理')).toBe(true);
});

test('WP4.2: clicking handle opens drawer with follow-up status and audit timeline', async () => {
  const p = setup();
  const detailWithFollowUp: AlarmDetail = {
    ...sampleDetail,
    record_ids: ['first-record', 'peak-record'],
    peak_record_id: 'peak-record',
    follow_up: {
      first_sample_time: '2026-10-28T02:00:00.000Z',
      last_sample_time: '2026-10-28T02:00:10.000Z',
      next_sample: {
        sample_time: '2026-10-28T02:02:38.000Z',
        gap_seconds: 148,
        position_m: '126.30',
        value: '21.50',
        unit: '%',
        data_status: 'VALID',
        quality_result: 'PASS'
      }
    }
  };
  await renderComponent(p, [sampleAlarm], detailWithFollowUp);

  const detailBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button')).find(b => b.textContent === '处理');
  expect(detailBtn).toBeDefined();

  await act(async () => detailBtn!.click());

  const drawer = document.querySelector('.drawer');
  expect(drawer).not.toBeNull();
  expect(drawer!.textContent).toContain('下一条采样合格');
  expect(drawer!.textContent).toContain('2 分 28 秒');
  expect(drawer!.textContent).toContain('126.3 m');
  expect(drawer!.textContent).toContain('查看前后记录');
  expect(drawer!.querySelector('.alarm-followup-link a')?.getAttribute('href')).toContain('focus_record_id=peak-record');
  expect(drawer!.textContent).toContain('处置记录');
  expect(drawer!.textContent).toContain('质量检测引擎');
  expect(drawer!.textContent).toContain('连续4个测点超限，触发搭盖率报警');
  expect(drawer!.textContent).toContain('监测触发');
  expect(drawer!.textContent).toContain('当前待办');
  expect(drawer!.textContent).not.toContain('主管复核');
  expect(drawer!.querySelectorAll('.timeline-item').length).toBe(3);
});

test('ALM04: handling inside drawer immediately syncs closed state and summary view', async () => {
  const p = setup();
  let currentDetail: AlarmDetail = sampleDetail;
  vi.spyOn(p.api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/alarms?')) {
      return { items: [sampleAlarm], has_more: false, next_cursor: null } as AlarmListResponse;
    }
    if (path === '/alarms/ALR-TEST-001') {
      return currentDetail;
    }
    if (path === '/alarms/ALR-TEST-001:handle') {
      currentDetail = {
        ...sampleAlarm,
        handling_state: 'REVIEWED',
        lifecycle: 'RECOVERED',
        disposition: 'REWORK',
        acknowledged_at: '2026-10-28T02:05:00.000Z',
        acknowledged_by: '质量管理员（admin）',
        recovered_at: '2026-10-28T02:05:00.000Z',
        actions: [
          ...sampleDetail.actions,
          {
            id: 'act-2',
            action: 'HANDLE',
            actor_id: 'u-admin',
            actor_name: '质量管理员（admin）',
            from_state: 'PENDING',
            to_state: 'REVIEWED',
            opinion: '【现场已处理】停机调整铜丝',
            evidence_refs: null,
            occurred_at: '2026-10-28T02:05:00.000Z'
          }
        ]
      };
      return { id: 'ALR-TEST-001', handling_state: 'REVIEWED', disposition: 'REWORK' };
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

  const detailBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button')).find(b => b.textContent === '处理')!;
  await act(async () => detailBtn.click());

  const drawer = document.querySelector('.drawer')!;
  await act(async () => {
    drawer.querySelector<HTMLInputElement>('input[name=disposition][value=REWORK]')!.click();
  });
  await act(async () => {
    drawer.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

  // FT01 (rose 2026-12-21): with nothing else to handle the drawer closes and the page says so.
  expect(document.querySelector('.drawer.open, .drawer[open]')).toBeNull();
  expect(container.textContent).toContain('已结案：现场已处理。列表里没有待处理的报警了。');
});

test('FT01: closing an alarm opens the next unhandled one in the list', async () => {
  const p = setup();
  const second = { ...sampleAlarm, id: 'ALR-TEST-002' };
  let closed = false;
  vi.spyOn(p.api, 'request').mockImplementation(async (path: string) => {
    if (path.startsWith('/alarms?')) return { items: closed ? [{ ...sampleAlarm, handling_state: 'REVIEWED', disposition: 'FALSE_ALARM' }, second] : [sampleAlarm, second], has_more: false, next_cursor: null } as AlarmListResponse;
    if (path === '/alarms/ALR-TEST-001') return sampleDetail;
    if (path === '/alarms/ALR-TEST-002') return { ...sampleDetail, id: 'ALR-TEST-002', record_ids: ['second-point'] };
    if (path.startsWith('/measurements?') && path.includes('alarm_id=ALR-TEST-001')) {
      return { items: [{id: 'first-point', raw_payload: {sample_time: sampleAlarm.triggered_at}}], total: 1, has_more: false, next_cursor: null };
    }
    if (path === '/alarms/ALR-TEST-001:handle') { closed = true; return { id: 'ALR-TEST-001', handling_state: 'REVIEWED', disposition: 'FALSE_ALARM' }; }
    if (path.startsWith('/measurements?')) return { items: [], total: 0, has_more: false, next_cursor: null };
    return {} as any;
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<AnomalyRecords {...p} />));
  const first = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button')).find(b => b.textContent === '处理')!;
  await act(async () => first.click());
  const drawer = document.querySelector('.drawer')!;
  expect(drawer.querySelector('.alarm-followup-link a')?.getAttribute('href')).toContain('focus_record_id=first-point');
  await act(async () => { drawer.querySelector<HTMLInputElement>('input[name=disposition][value=FALSE_ALARM]')!.click(); });
  await act(async () => { drawer.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(container.textContent).toContain('已打开下一条');
  expect(document.querySelector('.drawer')!.textContent).toContain('ALR-TEST-002');
  expect(document.querySelector('.alarm-followup-link a')?.getAttribute('href')).toContain('focus_record_id=second-point');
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

const retest: Reinspection = {
  state: 'PASSED', reason: 'MATCHED', round: 3, task_id: 'task-round-3',
  started_at: '2026-10-28T03:05:00.000Z', ended_at: '2026-10-28T03:15:00.000Z',
};
const failed: Reinspection = {
  ...retest, state: 'FAILED', reason: 'LIMIT_EXCEEDED', round: 2, task_id: 'task-round-2',
  started_at: '2026-10-28T02:20:00.000Z', ended_at: '2026-10-28T02:35:00.000Z',
};
async function openAlarm() {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('tbody button')).find(b => b.textContent === '处理' || b.textContent === '查看')!;
  await act(async () => button.click());
  return document.querySelector('.drawer')!;
}

test('复检通过仍需人工确认和结案，可追溯原报警与历次复检', async () => {
  const detail = { ...sampleDetail, reinspection: retest, reinspection_history: [failed, retest] };
  const calls = await renderComponent(setup(), [detail], detail);
  const row = container.querySelector('tbody tr')!;
  expect(row.textContent).toContain('第 3 轮');
  expect(row.textContent).toContain('复检通过，待结案');
  expect(row.textContent).toContain('处理');
  const drawer = await openAlarm();
  expect(drawer.textContent).toContain('第 2 轮');
  expect(drawer.textContent).toContain('复检未通过');
  expect(drawer.textContent).toContain('复检通过，待结案');
  expect(drawer.textContent).toContain('按设备上报米数核对，原超限点的复测值均合格。请核实线缆位置后结案。');
  expect(drawer.textContent).toContain('2026-10-28 11:15:00');
  expect(drawer.querySelector('a[href*="task_id=task-round-2"]')).toBeTruthy();
  expect(drawer.querySelector('a[href*="task_id=task-round-3"]')).toBeTruthy();
  expect(drawer.querySelector('a[href*="alarm_id=ALR-TEST-001"]')).toBeTruthy();
  expect(drawer.querySelector('.alarm-step.is-current')?.textContent).toContain('确认');
  expect(calls.mock.calls.some(([path]) => path.includes(':handle') || path.includes(':ack'))).toBe(false);
});

test('复检期间自动更新结果，未自动结案且不影响处理按钮', async () => {
  vi.useFakeTimers();
  const detail: AlarmDetail = {
    ...sampleDetail, handling_state: 'PROCESSING',
    reinspection: { ...retest, state: 'RUNNING', reason: 'IN_PROGRESS', ended_at: null },
  };
  await renderComponent(setup(), [detail], detail);
  const drawer = await openAlarm();
  expect(drawer.textContent).toContain('复检中');
  detail.reinspection = { ...retest, state: 'FAILED', reason: 'LIMIT_EXCEEDED' };
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  expect(drawer.textContent).toContain('复检未通过');
  expect(drawer.textContent).toContain('确认结案');
  expect(drawer.textContent).not.toContain('复检通过，待结案');
});

test('已结案优先，复检记录仍可查看，后续不标为待结案', async () => {
  vi.useFakeTimers();
  const detail: AlarmDetail = { ...sampleDetail, handling_state: 'REVIEWED', lifecycle: 'RECOVERED', reinspection: retest, reinspection_history: [retest] };
  const calls = await renderComponent(setup(), [detail], detail);
  const row = container.querySelector('tbody tr')!;
  expect(row.textContent).toContain('已结案');
  expect(row.textContent).not.toContain('待结案');
  const drawer = await openAlarm();
  expect(drawer.textContent).toContain('复检通过');
  expect(drawer.textContent).not.toContain('待结案');
  expect(drawer.textContent).toContain('结案时复检进度');
  expect(drawer.textContent).not.toContain('请核实线缆位置后结案');
  expect(drawer.querySelector('.alarm-step.is-current')).toBeNull();
  calls.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  expect(calls).not.toHaveBeenCalled();
});

test('复检进度在页面隐藏、填写处理结论时暂停更新', async () => {
  vi.useFakeTimers();
  const detail: AlarmDetail = { ...sampleDetail, handling_state: 'PROCESSING', reinspection: retest };
  const calls = await renderComponent(setup(), [detail], detail);
  const drawer = await openAlarm();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  calls.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  expect(calls).not.toHaveBeenCalled();
  visibility.mockReturnValue('visible');
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(calls.mock.calls.map(([path]) => path)).toEqual(['/alarms/ALR-TEST-001']);
  await act(async () => {
    drawer.querySelector<HTMLInputElement>('input[name=disposition][value=REWORK]')!.click();
  });
  calls.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  expect(calls).not.toHaveBeenCalled();
});

test.each([
  ['NO_DATA','暂无复检数据'],
  ['POSITION_UNKNOWN','位置无法确认'],
  ['RANGE_NOT_COVERED','未覆盖原异常区段'],
  ['INVALID_DATA','存在无效或未判定数据'],
] as const)('无法判定复检时显示原因 %s', async (reason, text) => {
  const detail: AlarmDetail = { ...sampleDetail, reinspection: { ...retest, state: 'INCOMPLETE', reason } };
  await renderComponent(setup(), [detail], detail);
  expect(container.querySelector('tbody tr')!.textContent).toContain('复检待核实');
  const drawer = await openAlarm();
  expect(drawer.textContent).toContain(text);
  expect(drawer.textContent).not.toContain(reason);
  expect(drawer.textContent).not.toContain('复检通过');
});
