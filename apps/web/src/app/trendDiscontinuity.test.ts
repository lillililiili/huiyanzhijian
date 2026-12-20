import {expect,test,vi} from 'vitest';
import * as echarts from 'echarts';
import {detectionTrendOption} from '../live/detectionTrend';
import {bindDetectionTrend,sampleTrend} from '../live/trendSampling';
import type {TrendSample} from '../live/taskTrend';

echarts.setPlatformAPI({measureText:text=>({width:String(text).length*7})});
const before=Date.parse('2026-12-16T12:23:04.467+08:00');
const after=Date.parse('2026-12-16T13:11:14.305+08:00');
function point(time:number,i:number):TrendSample{
 return {id:String(i),ingest_order:String(i),trendOnly:true,unit:'mm',value:String(2+i%2),
  receipt_status:'STORED',received_at:'2026-12-16T13:11:22+08:00',quality_result:'PASS',evaluation_reason:null,
  raw_payload:{sample_time:new Date(time).toISOString(),data_status:'VALID'}};
}
const series=(rows:TrendSample[])=>detectionTrendOption(rows,'mm').series as any[];
test('separate a missing time span in both plots without creating samples or confusing normal slow frames',()=>{
 const rows=[before-2000,before,before,after,after,after+2000].map(point);
 rows[3].quality_result='FAIL';
 const [main,overview]=series(rows);
 const values=main.data.map((p:any)=>p.value);
 expect(values).toEqual(overview.data);
 expect(values.filter((v:any)=>v[1]===null)).toHaveLength(1);
 expect(values[3][0]).toBeGreaterThan(before);
 expect(values[3][0]).toBeLessThan(after);
 expect(values.filter((v:any)=>v[1]!==null)).toEqual(rows.map(r=>[Date.parse(r.raw_payload.sample_time),Number(r.value)]));
 expect(main.data[4].itemStyle.color).toBe('#df5966');
 expect(rows).toHaveLength(6);
 for(const spacing of [2000,30000,60000,2889838]){
  const regular=[0,1,1,2,3,3,4,5].map((n,i)=>point(before+n*spacing,i));
  expect(series(regular)[0].data).toHaveLength(regular.length);
 }
});
test('dense data: preserve both edges and resolve original clicks through zoom and resize',()=>{
 const chart=echarts.init(null,undefined,{renderer:'svg',ssr:true,width:350,height:350});
 const rows=Array.from({length:12000},(_,i)=>point(i<6000?before-Math.floor((5999-i)/8)*2000:after+Math.floor((i-6000)/8)*2000,i));
 rows[6000].quality_result='FAIL';
 const choose=vi.fn(),release=bindDetectionTrend(chart,rows,'mm',undefined,choose);
 const click=(dataIndex:number)=>({componentType:'series',seriesIndex:0,dataIndex}) as echarts.ECElementEvent;
 function verify(){
  const opts=chart.getOption(),[main,overview]=opts.series as any[];
  expect(overview.data).toHaveLength(rows.length+1);
  expect(overview.data[6000][1]).toBeNull();
  const data=main.data,blanks=data.map((p:any)=>p.value[1]).filter((v:any)=>v===null);
  expect(blanks).toEqual([null]);
  const i=data.findIndex((p:any)=>p.value[1]===null);
  expect(data[i-1].value[0]).toBe(before);expect(data[i+1].value[0]).toBe(after);
  choose.mockClear();
  chart.trigger('click',click(i));
  expect(choose).not.toHaveBeenCalled();
  const formatter=(opts.tooltip as any[])[0].formatter;
  expect(formatter([click(i)])).toBe('');
  chart.trigger('click',click(i+1));
  expect(choose.mock.calls[0][0]).toBe(rows[6000]);
  expect(formatter([click(i+1)])).toContain('超限');
 }
 try{
  verify();
  chart.dispatchAction({type:'dataZoom',start:40,end:60});verify();
  chart.dispatchAction({type:'dataZoom',start:0,end:100});verify();
  chart.resize({width:700,height:350});verify();
  const reduced=sampleTrend(rows,1);
  expect(reduced).toContain(rows[5999]);expect(reduced).toContain(rows[6000]);
 }finally{release();chart.dispose()}
});
test('pixel sampling must not manufacture empty intervals on an uninterrupted multi-hour run',()=>{
 const chart=echarts.init(null,undefined,{renderer:'svg',ssr:true,width:120,height:350});
 const rows=Array.from({length:5001},(_,i)=>point(before+i*12000,i));
 rows[1401].quality_result='FAIL';
 const release=bindDetectionTrend(chart,rows,'mm',undefined,vi.fn());
 try{
  const [main,overview]=chart.getOption().series as any[];
  expect(main.data.length).toBeLessThan(300);
  expect(main.data.every((p:any)=>p.value[1]!==null)).toBe(true);
  expect(overview.data.length).toBe(rows.length);
 }finally{release();chart.dispose()}
});
