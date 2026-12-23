import { expect, test, vi } from 'vitest';
import * as echarts from 'echarts';
import type { TrendSample } from '../live/taskTrend';
import { bindDetectionTrend, sampleTrend } from '../live/trendSampling';

echarts.setPlatformAPI({measureText: text => ({width: String(text).length * 7})});
function sample(i: number, value: string | null = '1'): TrendSample {
  return {
    id: String(i), ingest_order: String(i), trendOnly: true, unit: 'mm', value,
    receipt_status: 'STORED', received_at: '2026-12-01T00:00:00Z',
    raw_payload: {sample_time: new Date(1700000000000 + i * 10).toISOString(), data_status: value === null ? 'MISSING' : 'VALID'},
    quality_result: 'PASS', evaluation_reason: null
  };
}

test('time buckets retain original endpoints, exact local extrema, gaps and every server failure', () => {
  const rows = Array.from({length: 3000}, (_, i) => sample(i));
  rows[5] = sample(5, '1.00000000000000001');
  rows[9] = sample(9, '0.99999999999999999');
  rows[10] = sample(10, null);
  rows[23].raw_payload.data_status = 'INVALID';
  rows[43].quality_result = rows[44].quality_result = 'FAIL';
  rows[44].raw_payload.sample_time = rows[43].raw_payload.sample_time;
  rows[800] = sample(800, '2');
  rows[850] = sample(850, '-1');
  const result = sampleTrend(rows, 30);
  expect(result.length).toBeLessThan(130);
  expect(result).toEqual([...new Set(result)].sort((a,b) => +a.id - +b.id));
  for(const i of [0, 5, 9, 10, 11, 22, 23, 24, 43, 44, 99, 100, 800, 850, 2999]) expect(result).toContain(rows[i]);
  expect(sampleTrend(rows, 1000)).toBe(rows);
  const small = rows.slice(0,2500);
  expect(sampleTrend(small, 50)).toBe(small);
  expect(sampleTrend([], 300)).toEqual([]);
});

test('real ECharts zoom restores local samples, keeps the global plot and selects the original record', () => {
  const chart = echarts.init(null, undefined, {renderer:'svg', ssr:true, width:320, height:350});
  const rows = Array.from({length: 5001}, (_,i) => sample(i));
  rows[2222].quality_result = 'FAIL';
  const choose = vi.fn();
  const release = bindDetectionTrend(chart, rows, 'mm', undefined, choose);
  const series = () => chart.getOption().series as any[];
  try {
    const full = series();
    expect(full[0].data.length).toBeLessThan(rows.length);
    expect(full[1].data).toEqual(rows.map(row=>[Date.parse(row.raw_payload.sample_time), Number(row.value)]));
    const failTime = Date.parse(rows[2222].raw_payload.sample_time);
    const sampledIndex = full[0].data.findIndex((p:any) => p.value[0] === failTime);
    expect(sampledIndex).toBeGreaterThan(0);
    expect(sampledIndex).not.toBe(2222);
    expect(full[0].data[sampledIndex].itemStyle).toBeUndefined();
    chart.trigger('click',{componentType:'series', seriesIndex:0, dataIndex:sampledIndex} as echarts.ECElementEvent);
    expect(choose.mock.calls[0][0]).toBe(rows[2222]);
    choose.mockClear();
    chart.dispatchAction({type:'dataZoom', start:44, end:45});
    const zoomed = series();
    expect(zoomed[1].data).toEqual(full[1].data);
    const times = zoomed[0].data.map((p:any)=>p.value[0]);
    for(let i=2200;i<=2250;++i) expect(times).toContain(Date.parse(rows[i].raw_payload.sample_time));
    const index = times.indexOf(Date.parse(rows[2222].raw_payload.sample_time));
    expect(zoomed[0].data[index].itemStyle).toBeUndefined();
    const event = {componentType:'series', seriesIndex:0, dataIndex:index} as echarts.ECElementEvent;
    chart.trigger('click',event);
    expect(choose.mock.calls[0][0]).toBe(rows[2222]);
    expect((chart.getOption().tooltip as any[])[0].formatter([event])).toContain('超限');
    chart.dispatchAction({type:'dataZoom',start:0,end:100});
    expect(series()[0].data).toEqual(full[0].data);
    chart.resize({width: 800, height:350});
    expect(series()[0].data.length).toBeGreaterThan(full[0].data.length);
    release();
    chart.trigger('click',event);
    expect(choose).toHaveBeenCalledTimes(1);
  } finally {chart.dispose();}
});

test('a new snapshot preserves zoom and retains every gap and every visible point after a batched zoom', () => {
  const chart = echarts.init(null, undefined, {renderer:'svg', ssr:true, width:640, height:350});
  const rows = Array.from({length: 5001}, (_,i) => sample(i, i===2055 ? null : '1'));
  let release = bindDetectionTrend(chart, rows, 'mm', undefined, vi.fn());
  try {
    chart.dispatchAction({type:'dataZoom',batch:[{start:41,end:42}]});
    release();
    release = bindDetectionTrend(chart,[...rows,sample(5001)], 'mm', undefined, vi.fn());
    const options = chart.getOption();
    expect((options.dataZoom as any[])[0].start).toBe(41);
    const [main,overview] = options.series as any[];
    expect(overview.data.length).toBe(5002);
    expect(overview.data[2055][1]).toBeNull();
    const visible = main.data.map((p:any)=>p.value);
    expect(visible).toContainEqual([Date.parse(rows[2055].raw_payload.sample_time),null]);
    expect(visible.length).toBeGreaterThanOrEqual(50);
    expect(visible.length).toBeLessThan(60);
  } finally {release();chart.dispose();}
});
