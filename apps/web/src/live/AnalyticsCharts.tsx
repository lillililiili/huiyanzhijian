import {useEffect,useRef} from 'react';
import * as echarts from 'echarts';
import type {EChartsOption} from 'echarts';
import type {Task} from './api';
import {labelTime} from './api';
import {formatStatMean,minDecimalsForUnit} from '../shared/numericFormat';
import {activeAnalyticsMetrics,analyticsMetrics,resultColors,resultNames,summarizeTasks} from './analyticsData';

export function AnalyticsChart({option,label,height=260,onDataZoom}:{option:EChartsOption;label:string;height?:number;onDataZoom?:(range:{start:number;end:number})=>void}){
  const host=useRef<HTMLDivElement>(null);
  const zoomCb=useRef(onDataZoom);
  zoomCb.current=onDataZoom;
  useEffect(()=>{
    if(!host.current)return;
    const chart=echarts.init(host.current,undefined,{renderer:'svg'});
    chart.setOption(option);
    zoomCb.current?.({start:0,end:100});
    const onZoom=(event:unknown)=>{
      if(!zoomCb.current)return;
      const e=event as {start?:number;end?:number;batch?:{start?:number;end?:number}[]};
      const range=e?.batch?.[0]??e;
      const current=(chart.getOption?.()?.dataZoom as {start?:number;end?:number}[]|undefined)?.[0];
      const start=typeof range?.start==='number'?range.start:typeof current?.start==='number'?current.start:0;
      const end=typeof range?.end==='number'?range.end:typeof current?.end==='number'?current.end:100;
      zoomCb.current({start,end});
    };
    chart.on('datazoom',onZoom);
    let raf=0;
    const resize=()=>{
      if(typeof requestAnimationFrame==='function'){
        if(raf)cancelAnimationFrame(raf);
        raf=requestAnimationFrame(()=>{raf=0;if(!chart.isDisposed())chart.resize();});
      }else{
        chart.resize();
      }
    };
    const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(resize);
    observer?.observe(host.current);window.addEventListener('resize',resize);
    return()=>{if(raf&&typeof cancelAnimationFrame==='function')cancelAnimationFrame(raf);chart.off('datazoom',onZoom);observer?.disconnect();window.removeEventListener('resize',resize);chart.dispose();};
  },[option]);
  return <div ref={host} role="img" aria-label={label} style={{height,width:'100%'}}/>;
}
export function distributionOption(tasks:Task[]):EChartsOption{
  const s=summarizeTasks(tasks);
  return {animation:false,color:resultColors,tooltip:{trigger:'item',formatter:'{b}<br/>{c} 条 · {d}%'},
    series:[{type:'pie',radius:['66%','84%'],center:['50%','50%'],avoidLabelOverlap:true,label:{show:false},
      itemStyle:{borderColor:'#fff',borderWidth:4,borderRadius:6},data:[s.passed,s.failed].map((value,i)=>({name:resultNames[i],value}))}]};
}
export function comparisonOption(tasks:Task[]):EChartsOption{
  const active=activeAnalyticsMetrics();
  const summaries=active.map(m=>summarizeTasks(tasks.filter(t=>t.metric_code===m.code)));
  return {animation:false,color:resultColors,tooltip:{trigger:'axis',axisPointer:{type:'shadow'}},legend:{bottom:0,icon:'circle',itemWidth:8,textStyle:{color:'#71829b'}},
    grid:{left:18,right:18,top:30,bottom:42,containLabel:true},xAxis:{type:'category',data:active.map(m=>m.short),axisLine:{show:false},axisTick:{show:false},axisLabel:{color:'#526582',margin:14}},
    yAxis:{type:'value',minInterval:1,name:'采样记录 / 条',nameTextStyle:{color:'#8998ae'},splitLine:{lineStyle:{color:'#edf1f7',type:'dashed'}}},
    series:(['passed','failed'] as const).map((key,i)=>({name:resultNames[i],type:'bar',stack:'quality',barMaxWidth:48,data:summaries.map(s=>s[key])}))};
}
export function trendTasks(tasks:Task[],metric:string){
  return tasks.filter(t=>t.metric_code===metric&&t.measurements?.latest_sample_at&&t.measurements?.mean!=null&&Number.isFinite(Number(t.measurements.mean)))
    .sort((a,b)=>Date.parse(a.measurements!.latest_sample_at!)-Date.parse(b.measurements!.latest_sample_at!)||a.id.localeCompare(b.id));
}
export function trendOption(tasks:Task[],metric:string):EChartsOption{
  const rows=trendTasks(tasks,metric),meta=analyticsMetrics.find(m=>m.code===metric)||activeAnalyticsMetrics()[0]||analyticsMetrics[0];
  return {animation:false,color:[meta.color],tooltip:{trigger:'axis',renderMode:'richText',formatter:(p:any)=>{
    const t=rows[p?.[0]?.dataIndex];if(!t)return '';
    return `${t.task_code}\n${labelTime(t.measurements!.latest_sample_at)}\n任务均值 ${formatStatMean(t.measurements!.mean,minDecimalsForUnit(meta.unit))} ${meta.unit}\n超限 ${t.measurements!.failed} 条`;
  }},grid:{left:18,right:24,top:26,bottom:68,containLabel:true},
    xAxis:{type:'category',boundaryGap:false,data:rows.map(t=>labelTime(t.measurements!.latest_sample_at).slice(5,16)),axisLine:{lineStyle:{color:'#dce5f0'}},axisTick:{show:false},axisLabel:{color:'#8290a6',hideOverlap:true}},
    yAxis:{type:'value',name:meta.unit,scale:true,splitLine:{lineStyle:{color:'#eaf0f7',type:'dashed'}},axisLabel:{color:'#8290a6'}},
    dataZoom:[{type:'inside'},{type:'slider',height:18,bottom:4,borderColor:'#e4ebf4',fillerColor:'#2468cc18',showDetail:false}],
    series:[{name:'任务均值',type:'line',smooth:false,showSymbol:true,symbolSize:7,lineStyle:{width:2.5},itemStyle:{borderColor:'#fff',borderWidth:2},areaStyle:{color:{type:'linear',x:0,y:0,x2:0,y2:1,colorStops:[{offset:0,color:meta.color+'38'},{offset:1,color:meta.color+'03'}]}},data:rows.map(t=>Number(t.measurements!.mean))}]};
}
