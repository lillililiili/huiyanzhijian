import {type Snapshot,type MetricStats,metrics,metricShortLabels,activeReportMetrics,kinds,num,rate,time,groupKey,conclusion,ruleText,alarmReviewText,reportTasks,reportOrderCount,reportTaskCountLabel,unit,type Stats} from './model';
import {formatNominal} from '../../shared/numericFormat';
import {formatAlarmActor} from '../alarmTypes';
import {canvasBlob,pdfFile,save,zipFile} from './files';
const W=595,H=842,M=32,CW=W-2*M,FONT='"Microsoft YaHei","Noto Sans CJK SC",sans-serif';
const C={navy:'#123354',blue:'#1966B5',ink:'#243C53',muted:'#63788D',line:'#D6E3EF',pale:'#F2F6FB',red:'#C53549',green:'#087E6A',amber:'#9B650C',gray:'#718193'};
const tint=(color:string)=>color===C.red?'#FFF0F2':color===C.green?'#EDF8F4':color===C.amber?'#FFF6E7':color===C.gray?'#F2F4F6':'#F1F6FC';
type Cell={text:string;color:string;bg?:string;bold?:boolean};
const display=(v:unknown)=>v&&typeof v==='object'&&'text' in v?String((v as Cell).text):String(v??'—');
function stateOf(s:Stats){return s.failed?{color:C.red,label:'存在超限'}:s.invalid+s.unevaluated?{color:C.amber,label:'需核查'}:s.passed?{color:C.green,label:'记录符合'}:{color:C.gray,label:'无有效记录'};}
function extremeColor(value:number|null|undefined,tasks:any[],stats?:Pick<Stats,'failed'|'min_failed_value'|'max_failed_value'|'min_is_failed'|'max_is_failed'>,which?:'min'|'max'){
 if(value==null||!Number.isFinite(value))return C.ink;
 if(stats!==undefined){
  if(!stats.failed)return C.ink;
  if(which==='max'&&stats.max_is_failed!==undefined)return stats.max_is_failed?C.red:C.ink;
  if(which==='min'&&stats.min_is_failed!==undefined)return stats.min_is_failed?C.red:C.ink;
  if(which==='max'&&stats.max_failed_value!==undefined)return stats.max_failed_value!=null&&Math.abs(value-stats.max_failed_value)<=1e-9?C.red:C.ink;
  if(which==='min'&&stats.min_failed_value!==undefined)return stats.min_failed_value!=null&&Math.abs(value-stats.min_failed_value)<=1e-9?C.red:C.ink;
 }
 const r=commonRule(tasks);return r&&((r.lower!=null&&value<Number(r.lower))||(r.upper!=null&&value>Number(r.upper)))?C.red:C.ink;
}
function formatExtreme(value:number|null|undefined,tasks:any[],stats?:Pick<Stats,'failed'|'min_failed_value'|'max_failed_value'|'min_is_failed'|'max_is_failed'|'min_limit_upper'|'max_limit_upper'>,which?:'min'|'max'){
 if(value==null||!Number.isFinite(value))return '—';
 const base=num(value,3);
 if(extremeColor(value,tasks,stats,which)===C.red){
  const r=commonRule(tasks,stats);
  if((r?.lower!=null&&num(Number(r.lower),3)===base)||(r?.upper!=null&&num(Number(r.upper),3)===base))return num(value,6);
 }
 return base;
}
type Panel={tasks:any[];stats:MetricStats;series:NonNullable<Snapshot['taskSeries']>;label:string};
type PeriodSlot={key:string;tick:string;label:string;total:number;valid:number;passed:number;failed:number;invalid:number;unevaluated:number;minimum:number|null;maximum:number|null;average:number|null;min_failed_value?:number|null;max_failed_value?:number|null;min_is_failed?:boolean;max_is_failed?:boolean};
export type Page={type:'summary'|'matrix'|'metric'|'issues'|'tasks'|'sign';title:string;rows?:any[][];panels?:Panel[];rowPanels?:Panel[];periodSlots?:PeriodSlot[];showPeriodTrend?:boolean;metric?:MetricStats;first?:boolean;sign?:boolean;focus?:Panel;issueNote?:boolean;issueChartTotal?:number};
const isPeriodicKind=(k:string)=>k==='WEEKLY'||k==='MONTHLY'||k==='QUARTERLY'||k==='YEARLY';
let measure:CanvasRenderingContext2D|null=null;
function lines(value:unknown,width:number,size=8.5,bold=false){measure||=document.createElement('canvas').getContext('2d')!;measure.font=`${bold?600:400} ${size}px ${FONT}`;const out:string[]=[];let row='';for(const ch of display(value)){if(ch==='\n'||measure.measureText(row+ch).width>width){out.push(row);row=ch==='\n'?'':ch;}else row+=ch;}out.push(row);return out;}
function rowHeight(row:any[],widths:number[],min=27,size=8){return Math.max(min,...row.map((v,i)=>lines(v,widths[i]-12,size,!!(v && typeof v === 'object' && v.bold)).length*size*1.5+13));}
function tableHeight(rows:any[][],widths:number[],min=27,size=8){return 26+rows.reduce((n,r)=>n+rowHeight(r,widths,min,size),0);}
function chunks(rows:any[][],widths:number[],height:number,min=27,size=8){const out:any[][][]=[];let page:any[][]=[],used=26;for(const r of rows){const h=rowHeight(r,widths,min,size);if(page.length&&used+h>height){out.push(page);page=[];used=26;}page.push(r);used+=h;}if(page.length)out.push(page);return out;}
const metricWidths=[150,73,73,73,68,94],periodWidths=[105,70,70,70,62,74,80],issueWidths=[113,79,100,66,90,83],taskWidths=[148,104,106,63,52,58];
function matrixWidthsFor(count:number):number[]{if(count===4)return [135,99,99,99,99];if(count===1)return [231,300];if(count===2)return [171,180,180];if(count===3)return [141,130,130,130];const col=Math.floor((CW-135)/Math.max(1,count));return [CW-col*count,...Array(count).fill(col)];}
function combined(list:MetricStats[],metric:MetricStats):MetricStats{
 const hasFailExtrema=list.length>0&&list.every(r=>r.max_failed_value!==undefined||r.failed===0);
 const hasExactFlags=list.length>0&&list.every(r=>(r.max_is_failed!==undefined&&r.min_is_failed!==undefined)||r.failed===0);
 const s:MetricStats={...metric,total:0,valid:0,passed:0,failed:0,invalid:0,unevaluated:0,quarantined:0,minimum:null,maximum:null,average:null,sum:0,min_limit_upper:null,max_limit_upper:null,...(hasFailExtrema?{min_failed_value:null,max_failed_value:null}:{min_failed_value:undefined,max_failed_value:undefined}),...(hasExactFlags?{min_is_failed:false,max_is_failed:false}:{min_is_failed:undefined,max_is_failed:undefined})};
 for(const r of list){
  for(const k of ['total','valid','passed','failed','invalid','unevaluated','quarantined'] as const)s[k]+=r[k];
  s.sum!+=r.sum??(r.average??0)*r.valid;
  if(r.minimum!=null){
   if(s.minimum==null||r.minimum<s.minimum){s.minimum=r.minimum;if(hasExactFlags)s.min_is_failed=Boolean(r.min_is_failed);}
   else if(r.minimum===s.minimum&&hasExactFlags)s.min_is_failed=Boolean(s.min_is_failed||r.min_is_failed);
  }
  if(r.maximum!=null){
   if(s.maximum==null||r.maximum>s.maximum){s.maximum=r.maximum;if(hasExactFlags)s.max_is_failed=Boolean(r.max_is_failed);}
   else if(r.maximum===s.maximum&&hasExactFlags)s.max_is_failed=Boolean(s.max_is_failed||r.max_is_failed);
  }
  if(r.min_limit_upper!=null)s.min_limit_upper=s.min_limit_upper==null?r.min_limit_upper:Math.min(s.min_limit_upper,r.min_limit_upper);
  if(r.max_limit_upper!=null)s.max_limit_upper=s.max_limit_upper==null?r.max_limit_upper:Math.max(s.max_limit_upper,r.max_limit_upper);
  if(hasFailExtrema){
   if(r.min_failed_value!=null)s.min_failed_value=s.min_failed_value==null?r.min_failed_value:Math.min(s.min_failed_value,r.min_failed_value);
   if(r.max_failed_value!=null)s.max_failed_value=s.max_failed_value==null?r.max_failed_value:Math.max(s.max_failed_value,r.max_failed_value);
  }
 }
 s.average=s.valid?s.sum!/s.valid:null;
 return s;
}
function panelsFor(s:Snapshot,m:MetricStats){
 const key=groupKey(m),series=new Map<string,Panel['series']>();
 for(const item of s.taskSeries||[]){
  if(groupKey(item as any)!==key)continue;
  if(!series.has(item.task_id))series.set(item.task_id,[]);
  series.get(item.task_id)!.push(item);
 }
 return reportTasks(s).flatMap(({task,label,stats})=>{
  if(task.metric_code!==m.metric_code)return [];
  const values=stats.filter(r=>groupKey(r)===key);
  if(stats.length&&!values.length)return [];
  return [{tasks:[task],label,stats:combined(values,m),series:series.get(task.id)||[]}];
 });
}
const panelHeight=(p:Panel)=>147+Math.max(0,lines(p.label,239,10,true).length-1)*14;
const panelRows=(p:Panel[])=>p.map(p=>[p.label,{text:formatExtreme(p.stats.minimum,p.tasks,p.stats,'min'),color:extremeColor(p.stats.minimum,p.tasks,p.stats,'min'),bold:extremeColor(p.stats.minimum,p.tasks,p.stats,'min')===C.red},{text:num(p.stats.average,3),color:C.ink},{text:formatExtreme(p.stats.maximum,p.tasks,p.stats,'max'),color:extremeColor(p.stats.maximum,p.tasks,p.stats,'max'),bold:extremeColor(p.stats.maximum,p.tasks,p.stats,'max')===C.red},{text:num(p.stats.failed,0),color:p.stats.failed?C.red:p.stats.total?C.green:C.gray,bg:p.stats.failed?tint(C.red):undefined,bold:true},num(p.stats.total,0)]);
function panelsHeight(p:Panel[]){let h=0;for(let i=0;i<p.length;i+=2)h+=Math.max(...p.slice(i,i+2).map(panelHeight))+(i?12:0);return h;}
function commonRule(tasks:any[],stats?:Pick<Stats,'min_limit_upper'|'max_limit_upper'>){
 if(stats?.min_limit_upper!=null&&stats?.max_limit_upper!=null){
  if(Math.abs(stats.max_limit_upper-stats.min_limit_upper)>1e-9)return null;
  const rules=tasks.map(t=>t.rule_snapshot?.comparison);
  const allLowerNull=!rules.length||rules.every(r=>!r||r.lower==null);
  if(allLowerNull)return {operator:'LE',lower:null,upper:String(stats.max_limit_upper)};
 }
 const rules=tasks.map(t=>t.rule_snapshot?.comparison);if(!rules.length||rules.some(r=>!r))return null;const norm=(c:any)=>JSON.stringify({op:c.operator||'',lo:c.lower==null?null:Number(c.lower),hi:c.upper==null?null:Number(c.upper)});const key=norm(rules[0]);return rules.every(r=>norm(r)===key)?rules[0]:null;
}
function limits(tasks:any[],u:string,stats?:Pick<Stats,'min_limit_upper'|'max_limit_upper'>){
 if(stats?.min_limit_upper!=null&&stats?.max_limit_upper!=null){
  const uText=unit(u);
  if(Math.abs(stats.max_limit_upper-stats.min_limit_upper)>1e-9){
   return `≤ ${formatNominal(String(stats.min_limit_upper))}～${formatNominal(String(stats.max_limit_upper))} ${uText}（动态标准）`.trim();
  }
  const r=commonRule(tasks,stats);
  if(r)return ruleText({comparison:r,approval_state:tasks.some(t=>t.rule_snapshot?.approval_state==='TEST_ONLY')?'TEST_ONLY':undefined},u);
  return `≤ ${formatNominal(String(stats.max_limit_upper))} ${uText}`.trim();
 }
 const r=commonRule(tasks,stats);return r?ruleText({comparison:r,approval_state:tasks.some(t=>t.rule_snapshot?.approval_state==='TEST_ONLY')?'TEST_ONLY':undefined},u):tasks.some(t=>t.rule_snapshot?.comparison)?'按任务冻结限值':tasks.some(t=>t.rule_snapshot?.parameters?.source==='DEVICE_PROCESS_WIDTH')?'按设备标准间隙判定':'缺少判定规则';
}
function metricGroups(s:Snapshot){return Object.keys(activeReportMetrics()).flatMap(code=>{const groups=s.metrics.filter(m=>m.metric_code===code);return groups.length?groups:[{metric_code:code,unit:code==='SHIELD_OVERLAP_RATE'||code==='OVALITY'?'%':'mm',method_id:'',total:0,valid:0,passed:0,failed:0,invalid:0,unevaluated:0,quarantined:0} as MetricStats];});}
function matrixRows(s:Snapshot){
 const groups=metricGroups(s),templates=Object.keys(activeReportMetrics()).map(code=>groups.find(m=>m.metric_code===code)!);
 const entries=reportTasks(s).map(({label,stats})=>{
  const perCode=templates.map(m=>combined(stats.filter(t=>t.metric_code===m.metric_code),m));
  return {label,perCode,clean:perCode.some(r=>r.passed>0)&&perCode.every(r=>r.total===r.passed)};
 });
 const cellOf=(r:MetricStats)=>{
  const state=stateOf(r);
  const text=!r.total?'无记录':rate(r)+'\n超限 '+num(r.failed,0)+(r.invalid+r.unevaluated?' / 待核 '+num(r.invalid+r.unevaluated,0):'');
  return {text,color:state.color,bg:tint(state.color),bold:true};
 };
 const row=(e:typeof entries[number])=>[e.label,...e.perCode.map(cellOf)];
 if(!isPeriodicKind(s.scope.kind)||entries.length<=8)return entries.map(row);
 // 超限、未判定、无记录的任务单保留明细，只合并全部符合的任务单。
 const flagged=entries.filter(e=>!e.clean),clean=entries.filter(e=>e.clean);
 const keepClean=Math.max(0,7-flagged.length),rest=clean.slice(keepClean);
 const out=[...flagged,...clean.slice(0,keepClean)].map(row);
 if(rest.length)out.push(['其余 '+rest.length+(reportOrderCount(s)<s.tasks.length?' 次检测均符合':' 个全符合任务单'),...templates.map((m,idx)=>cellOf(combined(rest.map(e=>e.perCode[idx]),m)))]);
 return out;
}
function periodSlotsFor(s:Snapshot,m:MetricStats):PeriodSlot[]{
 const monthly=s.scope.kind==='QUARTERLY'||s.scope.kind==='YEARLY';
 const matching=(s.timeline||[]).filter(r=>r.metric_code===m.metric_code&&((!m.total&&!m.method_id)||groupKey(r)===groupKey(m)));
 const byKey=new Map<string,MetricStats[]>();
 for(const r of matching){if(!r.bucket)continue;const k=monthly?r.bucket.slice(0,7):r.bucket.slice(0,10);byKey.set(k,[...(byKey.get(k)||[]),r]);}
 const keys:string[]=[];
 if(s.scope.from&&s.scope.to&&Number.isFinite(Date.parse(s.scope.from))&&Number.isFinite(Date.parse(s.scope.to))){
  const cur=new Date(Date.parse(s.scope.from)+28800000),end=new Date(Date.parse(s.scope.to)+28800000);
  let guard=0;
  while(cur<end&&guard++<400){
   const iso=cur.toISOString();
   keys.push(monthly?iso.slice(0,7):iso.slice(0,10));
   if(monthly)cur.setUTCMonth(cur.getUTCMonth()+1,1);else cur.setUTCDate(cur.getUTCDate()+1);
  }
 }
 for(const k of [...byKey.keys()].sort())if(!keys.includes(k))keys.push(k);
 return keys.map(key=>{
  const agg=combined(byKey.get(key)||[],m);
  const tick=monthly?`${key.slice(5,7)}月`:s.scope.kind==='WEEKLY'?key.slice(5,10):`${key.slice(8,10)}日`;
  const label=monthly?`${key.slice(0,4)}年${key.slice(5,7)}月`:key;
  return {key,tick,label,total:agg.total,valid:agg.valid,passed:agg.passed,failed:agg.failed,invalid:agg.invalid,unevaluated:agg.unevaluated,minimum:agg.minimum??null,maximum:agg.maximum??null,average:agg.average??null,min_failed_value:agg.min_failed_value,max_failed_value:agg.max_failed_value,min_is_failed:agg.min_is_failed,max_is_failed:agg.max_is_failed};
 });
}
function periodRowsFor(slots:PeriodSlot[],tasks:any[]):any[][]{
 const active=slots.filter(sl=>sl.total>0);
 if(!active.length)return [['本周期无有效采样时段','—','—','—','0','0','—']];
 return active.map(sl=>[
  sl.label,
  {text:formatExtreme(sl.minimum,tasks,sl,'min'),color:extremeColor(sl.minimum,tasks,sl,'min'),bold:extremeColor(sl.minimum,tasks,sl,'min')===C.red},
  {text:num(sl.average,3),color:C.ink},
  {text:formatExtreme(sl.maximum,tasks,sl,'max'),color:extremeColor(sl.maximum,tasks,sl,'max'),bold:extremeColor(sl.maximum,tasks,sl,'max')===C.red},
  {text:num(sl.failed,0),color:sl.failed?C.red:C.green,bg:sl.failed?tint(C.red):undefined,bold:true},
  num(sl.valid,0),
  {text:rate({total:sl.total,valid:sl.valid,passed:sl.passed,failed:sl.failed,invalid:sl.invalid,unevaluated:sl.unevaluated,quarantined:0}),color:sl.failed?C.red:C.green,bold:!!sl.failed}
 ]);
}
function taskRowsFor(s:Snapshot):any[][]{
 const items=reportTasks(s).map(({task:t,label,stats})=>{
  const failed=stats.reduce((n,r)=>n+r.failed,0),other=stats.reduce((n,r)=>n+r.invalid+r.unevaluated,0),total=stats.reduce((n,r)=>n+r.total,0);
  const devCode=typeof t.context_snapshot?.device?.code==='string'&&t.context_snapshot.device.code.trim()?t.context_snapshot.device.code.trim():t.device_id;
  const devName=typeof t.context_snapshot?.device?.name==='string'?t.context_snapshot.device.name.trim():'';
  const deviceLabel=devName&&devName!==devCode?`${devName}（${devCode}）`:devCode;
  return {failed,other,total,row:[label,metrics[t.metric_code],deviceLabel,num(total,0),{text:num(failed,0),color:failed?C.red:C.gray,bold:Boolean(failed)},t.state==='ENDED'?'已结束':t.state==='RUNNING'?'进行中':'待开始']};
 });
 if(!isPeriodicKind(s.scope.kind)||items.length<=16)return items.map(i=>i.row);
 const flagged=items.filter(i=>!i.total||i.failed+i.other>0),clean=items.filter(i=>i.total&&i.failed+i.other===0);
 const keepClean=Math.max(0,15-flagged.length),shown=[...flagged,...clean.slice(0,keepClean)],rest=clean.slice(keepClean);
 const rows=shown.map(i=>i.row);
 if(rest.length){
  const restRecords=rest.reduce((n,i)=>n+i.total,0);
  rows.push([`其余 ${rest.length} ${reportOrderCount(s)<s.tasks.length?"次检测":"个任务单"}`,'同周期合格项','—',num(restRecords,0),{text:'0',color:C.green,bold:false},'均无超限']);
 }
 return rows;
}
function taskSheets(rows:any[][]){const sheets=chunks(rows,taskWidths,620,27,7.5);if(sheets.length&&tableHeight(sheets.at(-1)!,taskWidths,27,7.5)>385)sheets.push([]);const limit=(i:number)=>i===sheets.length-1?385:620;for(let pass=0;pass<rows.length;pass++){let moved=false;for(let i=sheets.length-2;i>=0;i--){const left=sheets[i],right=sheets[i+1];if(left.length<2)continue;const row=left.at(-1)!,h=rowHeight(row,taskWidths,27,7.5),a=tableHeight(left,taskWidths,27,7.5),b=tableHeight(right,taskWidths,27,7.5);if(b+h<=limit(i+1)&&Math.abs((a-h)/limit(i)-(b+h)/limit(i+1))<Math.abs(a/limit(i)-b/limit(i+1))){right.unshift(left.pop()!);moved=true;}}if(!moved)break;}return sheets.filter(p=>p.length);}
export function planPages(s:Snapshot):Page[]{
 const periodic=isPeriodicKind(s.scope.kind),activeCodes=Object.keys(activeReportMetrics()),mw=matrixWidthsFor(activeCodes.length);
 const matrixTitle=activeCodes.length===4?'任务单 / 四项检测总览':'任务单 / 检测结果总览';
 const pages:Page[]=[{type:'summary',title:'线缆质量检测报告'}];const mr=matrixRows(s),first:any[][]=[];while(mr.length&&tableHeight([...first,mr[0]],mw,43)<=385)first.push(mr.shift()!);if(first.length)pages.push({type:'matrix',title:matrixTitle,rows:first,first:true});for(const rows of chunks(mr,mw,590,43))pages.push({type:'matrix',title:matrixTitle,rows});
 const matrixPages=pages.filter(p=>p.type==='matrix');for(let i=0;i<matrixPages.length-1;i++){const a=matrixPages[i].rows!,b=matrixPages[i+1].rows!;while(a.length>1){const row=a.at(-1)!,h=rowHeight(row,mw,43),ha=tableHeight(a,mw,43)+(i===0?228:0),hb=tableHeight(b,mw,43);if(hb+h>590||Math.abs(ha-h-(hb+h))>=Math.abs(ha-hb))break;b.unshift(a.pop()!);}}
 for(const metric of metricGroups(s)){
  if(periodic){
   const taskIds=new Set(s.taskStats.filter(r=>groupKey(r)===groupKey(metric)).map(r=>r.task_id)),metricTasks=s.tasks.filter(t=>taskIds.has(t.id));
   const slots=periodSlotsFor(s,metric),allRows=periodRowsFor(slots,metricTasks);
   const firstMax=s.presentation.trends?326:470,headRows:any[][]=[];
   while(allRows.length&&tableHeight([...headRows,allRows[0]],periodWidths,24.5,7.6)<=firstMax)headRows.push(allRows.shift()!);
   if(!headRows.length&&allRows.length)headRows.push(allRows.shift()!);
   pages.push({type:'metric',title:metrics[metric.metric_code]+' / 检测结果分析',metric,periodSlots:slots,showPeriodTrend:s.presentation.trends,rows:headRows});
   for(const rows of chunks(allRows,periodWidths,470,24.5,7.6))pages.push({type:'metric',title:metrics[metric.metric_code]+' / 检测结果分析',metric,periodSlots:slots,showPeriodTrend:false,rows});
   continue;
  }
  const metricStart=pages.length;
  const linked=panelsFor(s,metric).filter(p=>p.tasks.length||p.stats.total),real=linked.filter(p=>p.stats.valid>0),empty=linked.filter(p=>!p.stats.valid);
  const fits=(charts:Panel[],rows:Panel[])=>(s.presentation.trends?panelsHeight(charts)+20:0)+tableHeight(panelRows(rows),metricWidths)+24<=485;
  while(real.length){let n=Math.min(s.presentation.trends?4:20,real.length);while(n>1&&!fits(real.slice(0,n),real.slice(0,n)))n--;const panels=real.splice(0,n),rows=[...panels];while(empty.length&&fits(panels,[...rows,empty[0]]))rows.push(empty.shift()!);pages.push({type:'metric',title:metrics[metric.metric_code]+' / 检测结果分析',metric,panels,rowPanels:rows,rows:panelRows(rows)});}
  if(!linked.length)empty.push({label:'本范围无关联检测任务',tasks:[],stats:metric,series:[]});
  while(empty.length){const rows=[empty.shift()!];while(empty.length&&fits([],rows.concat(empty[0])))rows.push(empty.shift()!);pages.push({type:'metric',title:metrics[metric.metric_code]+' / 检测结果分析',metric,panels:[],rowPanels:rows,rows:panelRows(rows)});}
  const last=pages.at(-1)!,prev=pages.at(-2);if(s.presentation.trends&&pages.length-metricStart>1&&last.type==='metric'&&!last.panels?.length&&prev?.type==='metric'&&(prev.panels?.length||0)>1){let n=Math.min(2,prev.panels!.length-1);while(n>0&&!fits(prev.panels!.slice(-n),[...prev.panels!.slice(-n),...last.rowPanels!]))n--;if(n){const moved=prev.panels!.splice(-n);prev.rowPanels=prev.rowPanels!.filter(p=>!moved.includes(p));prev.rows=panelRows(prev.rowPanels);last.panels=moved;last.rowPanels=[...moved,...last.rowPanels!];last.rows=panelRows(last.rowPanels);}}
 }
 const affected=metricGroups(s).flatMap(m=>panelsFor(s,m)).filter(p=>p.stats.failed+p.stats.invalid+p.stats.unevaluated>0);
 const issues=affected.map(p=>{const ids=new Set(p.tasks.map(t=>t.id)),stats=s.taskStats.filter(r=>ids.has(r.task_id)&&groupKey(r)===groupKey(p.stats)) as any[];const start=stats.map(t=>t.first_failed_at).filter(Boolean).sort()[0],end=stats.map(t=>t.last_failed_at).filter(Boolean).sort().at(-1);return [p.label,metrics[p.stats.metric_code],start?`${time(start)}\n${time(end)}`:p.stats.failed?'见任务记录':'待核查',{text:`${num(p.stats.failed,0)} / ${num(p.stats.invalid+p.stats.unevaluated,0)}`,color:stateOf(p.stats).color,bg:tint(stateOf(p.stats).color),bold:true},`${formatExtreme(p.stats.minimum,p.tasks,p.stats,'min')} – ${formatExtreme(p.stats.maximum,p.tasks,p.stats,'max')} ${p.stats.unit==='1'?'比值':p.stats.unit}`,limits(p.tasks,p.stats.unit,p.stats)];});
 const allFailedPanels=s.presentation.trends?affected.filter(p=>p.stats.failed>0):[];
 const chartQueue=(allFailedPanels.length<=8?allFailedPanels:[...allFailedPanels].sort((a,b)=>b.stats.failed-a.stats.failed||(b.stats.maximum??0)-(a.stats.maximum??0)).slice(0,8)).slice();
 const issueRowCardH=(pair:Panel[])=>Math.max(...pair.map(p=>142+Math.max(0,lines(p.label,239,10,true).length-1)*14));
 const issueChartsH=(list:Panel[])=>{let h=0;for(let i=0;i<list.length;i+=2)h+=issueRowCardH(list.slice(i,i+2))+(i?10:0);return h;};
 const issueChunks=chunks(issues,issueWidths,540,38,7.7);
 issueChunks.forEach((rows,idx)=>{
  const isLastTable=idx===issueChunks.length-1;
  const pagePanels:Panel[]=[];
  if(isLastTable&&chartQueue.length){
   const baseY=145+tableHeight(rows,issueWidths,38,7.7)+34;
   while(chartQueue.length){
    const next=chartQueue.slice(0,Math.min(2,chartQueue.length)),cand=[...pagePanels,...next];
    const reserveNote=chartQueue.length===next.length?66:10;
    if(baseY+issueChartsH(cand)+reserveNote<=788)pagePanels.push(...chartQueue.splice(0,next.length));
    else break;
   }
  }
  pages.push({type:'issues',title:'异常汇总 / 质量复核',rows,panels:pagePanels,issueChartTotal:allFailedPanels.length,issueNote:isLastTable&&!chartQueue.length});
 });
 while(chartQueue.length){
  const pagePanels:Panel[]=[];
  while(chartQueue.length&&pagePanels.length<6){
   const next=chartQueue.slice(0,Math.min(2,chartQueue.length)),cand=[...pagePanels,...next];
   const reserveNote=chartQueue.length===next.length?66:10;
   if(142+issueChartsH(cand)+reserveNote<=788)pagePanels.push(...chartQueue.splice(0,next.length));
   else break;
  }
  if(!pagePanels.length)pagePanels.push(...chartQueue.splice(0,Math.min(2,chartQueue.length)));
  pages.push({type:'issues',title:'异常汇总 / 质量复核',panels:pagePanels,issueChartTotal:allFailedPanels.length,issueNote:!chartQueue.length});
 }
 if(s.presentation.details){const rows=taskRowsFor(s);const sheets=taskSheets(rows);sheets.forEach((rows,i)=>pages.push({type:'tasks',title:'检测任务清单 / 追溯与签审',rows,sign:i===sheets.length-1&&tableHeight(rows,taskWidths,27,7.5)<=385}));}
 if(!pages.at(-1)?.sign)pages.push({type:'sign',title:'报告范围 / 追溯与签审',sign:true});return pages;
}
let logo:HTMLImageElement|undefined,hero:HTMLImageElement|undefined;
export async function loadReportAssets(){await document.fonts.ready;const load=(src:string)=>new Promise<HTMLImageElement|undefined>(resolve=>{const i=new Image();i.onload=()=>resolve(i);i.onerror=()=>resolve(undefined);i.src=src;});[logo,hero]=await Promise.all([load('/assets/images/logo.png'),load('/assets/images/login-background.png')]);}
export function renderPage(s:Snapshot,p:Page,index:number,total:number,scale=2.4){
 const canvas=document.createElement('canvas');canvas.width=Math.round(W*scale);canvas.height=Math.round(H*scale);const g=canvas.getContext('2d')!;g.scale(scale,scale);
 const rect=(x:number,y:number,w:number,h:number,color:string,border='',r=0)=>{g.beginPath();g.roundRect(x,y,w,h,r);g.fillStyle=color;g.fill();if(border){g.strokeStyle=border;g.lineWidth=.6;g.stroke();}};
 const line=(x:number,y:number,w:number,color=C.line)=>{g.strokeStyle=color;g.lineWidth=.6;g.beginPath();g.moveTo(x,y);g.lineTo(x+w,y);g.stroke();};
 const text=(v:unknown,x:number,y:number,size=9,color=C.ink,bold=false,align:CanvasTextAlign='left')=>{g.font=`${bold?600:400} ${size}px ${FONT}`;g.fillStyle=color;g.textAlign=align;g.fillText(String(v??'—'),x,y);g.textAlign='left';};
 const wrap=(v:unknown,x:number,y:number,width:number,size=9,color=C.ink,bold=false)=>{const rows=lines(v,width,size,bold);rows.forEach((r,i)=>text(r,x,y+i*size*1.5,size,color,bold));return y+rows.length*size*1.5;};
 const section=(y:number,n:string,title:string,sub='')=>{rect(M,y,CW,30,C.pale,'',5);rect(M,y,38,30,C.navy,'',5);rect(M+38,y+7,2,16,C.blue);text(n,M+10,y+21,15,'#fff',true);text(title,M+49,y+21,12,C.navy,true);if(sub)text(sub,W-M-10,y+20,7,C.muted,false,'right');};
 const kpi=(x:number,y:number,w:number,label:string,value:string,u:string,note:string,color=C.blue,emphasis=false)=>{const ink=emphasis?'#FFFFFF':color,muted=emphasis?'#FFE5EA':C.muted;rect(x,y,w,87,emphasis?C.red:tint(color),emphasis?C.red:C.line,8);rect(x+12,y+12,18,3,emphasis?'#F9AAB8':color,'',1);text(label,x+12,y+29,8,muted);text(u,x+w-12,y+29,7,muted,false,'right');let size=26;g.font=`600 ${size}px ${FONT}`;while(size>13&&g.measureText(value).width>w-24){size--;g.font=`600 ${size}px ${FONT}`;}text(value,x+12,y+58,size,ink,true);wrap(note,x+12,y+75,w-24,6.5,muted);};
 const table=(y:number,headers:string[],widths:number[],rows:any[][],min=27,size=8)=>{rect(M,y,CW,26,C.navy,'',4);let x=M;headers.forEach((h,i)=>{text(h,x+6,y+17,size,'#fff',true);x+=widths[i];});y+=26;rows.forEach((r,j)=>{const h=rowHeight(r,widths,min,size);if(y+h>788)throw Error('表格超出页面，请检查分页布局');rect(M,y,CW,h,j%2?'#fff':C.pale);let x=M;r.forEach((v,i)=>{const cell=v&&typeof v==='object'?v as Cell:null;if(cell?.bg)rect(x+2,y+3,widths[i]-4,h-6,cell.bg,'',3);wrap(display(v),x+6,y+size+7,widths[i]-12,size,cell?.color||C.ink,!!cell?.bold);x+=widths[i];});y+=h;line(M,y,CW);});return y;};
 const note=(y:number,title:string,body:string,color=C.blue,h=57)=>{rect(M,y,CW,h,tint(color),'',6);rect(M,y,3,h,color);text(title,M+12,y+19,10,color,true);wrap(body,M+12,y+37,CW-24,8,C.ink);};
 const seriesPlot=(panel:Panel,x:number,y:number,w:number,h:number,all?:MetricStats)=>{
  const state=stateOf(panel.stats);rect(x,y,w,h,panel.stats.total?'#fff':tint(C.gray),C.line,7);rect(x+12,y,24,3,state.color,'',1);const titleEnd=wrap(panel.label,x+12,y+19,w-24,10,C.navy,true);text(`${panel.tasks.length} 次检测 · ${num(panel.stats.total,0)} 条`,x+12,titleEnd+7,6.8,C.muted);text(panel.stats.failed?`超限 ${num(panel.stats.failed,0)} 条`:state.label,x+w-12,titleEnd+7,6.8,state.color,true,'right');const left=x+34,right=x+w-13,top=titleEnd+23,bottom=y+h-25,valid=panel.series.flatMap(t=>t.points.filter(p=>p.value!=null)),rule=commonRule(panel.tasks,panel.stats);
  const pointUppers=panel.series.flatMap(t=>t.points.map(p=>p.upper).filter((u):u is number=>u!=null&&Number.isFinite(u)));
  const minPtUpper=pointUppers.length?Math.min(...pointUppers):panel.stats.min_limit_upper??null;
  const maxPtUpper=pointUppers.length?Math.max(...pointUppers):panel.stats.max_limit_upper??null;
  const hasDynamicUpper=minPtUpper!=null&&maxPtUpper!=null&&Math.abs(maxPtUpper-minPtUpper)>1e-9;
  const effectiveRule=rule||(!hasDynamicUpper&&maxPtUpper!=null?{lower:null,upper:maxPtUpper}:null);
  if(!valid.length){if(panel.stats.valid){text('归档统计范围',x+12,top+20,9,C.muted);text(`${num(panel.stats.minimum,3)} / ${num(panel.stats.average,3)} / ${num(panel.stats.maximum,3)} ${panel.stats.unit}`,x+12,top+43,10,C.blue,true);text('最小 / 平均 / 最大',x+12,top+60,7,C.muted);}else text('本范围无有效数值',x+12,top+35,10,C.muted);return;}
  let lo=all?.minimum??panel.stats.minimum??0,hi=all?.maximum??panel.stats.maximum??1;for(const v of [effectiveRule?.lower,effectiveRule?.upper,minPtUpper,maxPtUpper])if(v!=null&&Number.isFinite(Number(v))){lo=Math.min(lo,Number(v));hi=Math.max(hi,Number(v));}const pad=(hi-lo||Math.abs(hi)*.1||1)*.16;lo=lo>=0?Math.max(0,lo-pad):lo-pad;hi+=pad;const times=[...new Set(panel.series.flatMap(t=>t.points.map(p=>p.at)))].sort(),rank=new Map(times.map((t,i)=>[t,i])),start=Date.parse(times[0]),end=Date.parse(times.at(-1)!),px=(t:string)=>left+(right-left)*(times.length===1?.5:rank.get(t)!/(times.length-1)),py=(v:number)=>bottom-(v-lo)/(hi-lo)*(bottom-top);
  for(const [key,bound] of [['lower',effectiveRule?.lower],['upper',effectiveRule?.upper]] as const){if(bound==null)continue;const yy=py(Number(bound));if(yy>=top&&yy<=bottom)rect(left,key==='upper'?top:yy,right-left,key==='upper'?yy-top:bottom-yy,'#FFF1F3');}for(let i=0;i<4;i++){const v=lo+(hi-lo)*i/3,yy=py(v);line(left,yy,right-left);text(num(v,2),left-5,yy+2,6,C.muted,false,'right');}text(panel.stats.unit,x+12,top-4,6,C.muted);
  if(hasDynamicUpper){
   g.save();g.setLineDash([3,3]);g.strokeStyle=C.red;g.lineWidth=.8;
   panel.series.forEach(({points})=>{
    g.beginPath();let pen=false,prevY=0;
    for(const point of points){
     if(point.upper==null||!Number.isFinite(point.upper)){pen=false;continue;}
     const xPos=px(point.at),yPos=py(point.upper);
     if(pen){if(Math.abs(yPos-prevY)>0.5)g.lineTo(xPos,prevY);g.lineTo(xPos,yPos);}else g.moveTo(xPos,yPos);
     prevY=yPos;pen=true;
    }
    g.stroke();
   });
   g.restore();
   text(`动态上限 ${num(minPtUpper,3)}–${num(maxPtUpper,3)}${panel.stats.unit}`,right,top+8,6,C.red,false,'right');
  }else{
   for(const [key,label] of [['lower','下限'],['upper','上限']] as const){if(effectiveRule?.[key]==null)continue;const value=Number(effectiveRule[key]);g.setLineDash([3,3]);line(left,py(value),right-left,C.red);g.setLineDash([]);text(`${label} ${num(value,3)}${panel.stats.unit}`,right,py(value)-4,6,C.red,false,'right');}
  }
  panel.series.forEach(({points})=>{
   const color=panel.stats.metric_code==='SHEATH_THICKNESS'?'#139DA4':C.blue;
   g.beginPath();g.strokeStyle=color;g.lineWidth=.85;
   let pen=false;
   for(const point of points){
    if(point.value==null){pen=false;continue;}
    if(pen)g.lineTo(px(point.at),py(point.value));else g.moveTo(px(point.at),py(point.value));
    pen=true;
   }
   g.stroke();
   points.forEach((point,i)=>{
    if(point.value==null)return;
    // 单点以及两段缺测之间的有效点没有线段，单独落点，不能把缺测连起来。
    const isolated=points[i-1]?.value==null&&points[i+1]?.value==null;
    if(!isolated&&point.result!=='FAIL')return;
    g.fillStyle=point.result==='FAIL'?C.red:point.result==='NOT_EVALUATED'?C.amber:color;
    g.beginPath();g.arc(px(point.at),py(point.value),isolated?2.5:1.35,0,Math.PI*2);g.fill();
   });
  });
  [start,(start+end)/2,end].forEach((t,i)=>{const val=i===1?'采样顺序 · 非等时距':time(new Date(t).toISOString()).split(' ').at(-1)||'';text(val,left+(right-left)*i/2,bottom+15,6,C.muted,false,i===0?'left':i===2?'right':'center');});
 };
 const periodPlot=(slots:PeriodSlot[],m:MetricStats,tasks:any[],x:number,y:number,w:number,h:number)=>{
  const monthly=s.scope.kind==='QUARTERLY'||s.scope.kind==='YEARLY',state=stateOf(m),activeCount=slots.filter(sl=>sl.valid>0).length;
  rect(x,y,w,h,m.valid?'#fff':tint(C.gray),C.line,7);rect(x+14,y,28,3,state.color,'',1);
  text(`${monthly?'按月':'按日'}均值与极值`,x+14,y+19,10,C.navy,true);
  text(`${activeCount} / ${slots.length} 个${monthly?'月份':'日期'}有采样 · 共 ${num(m.valid,0)} 条有效记录`,x+14,y+32,6.8,C.muted);
  rect(x+w-192,y+13,8,4,'#CFE2FA','#8EB8EE',1);text('最小–最大区间',x+w-180,y+18,6.5,C.muted);
  line(x+w-122,y+15,12,C.blue);g.fillStyle=C.blue;g.beginPath();g.arc(x+w-116,y+15,2,0,Math.PI*2);g.fill();text('均值',x+w-106,y+18,6.5,C.muted);
  g.fillStyle=C.red;g.beginPath();g.arc(x+w-68,y+15,2.3,0,Math.PI*2);g.fill();text('存在超限',x+w-62,y+18,6.5,C.red);
  const left=x+38,right=x+w-16,top=y+46,bottom=y+h-24,rule=commonRule(tasks);
  if(!activeCount){text('本周期暂无有效检测数值',x+14,top+45,10,C.muted);return;}
  let lo=m.minimum??0,hi=m.maximum??1;
  for(const sl of slots)if(sl.valid>0){if(sl.minimum!=null)lo=Math.min(lo,sl.minimum);if(sl.maximum!=null)hi=Math.max(hi,sl.maximum);}
  for(const v of [rule?.lower,rule?.upper])if(v!=null&&Number.isFinite(Number(v))){lo=Math.min(lo,Number(v));hi=Math.max(hi,Number(v));}
  const pad=(hi-lo||Math.abs(hi)*.1||1)*.16;lo=lo>=0?Math.max(0,lo-pad):lo-pad;hi+=pad;
  const n=slots.length,innerL=left+14,innerR=right-14,px=(i:number)=>n<=1?(innerL+innerR)/2:innerL+(innerR-innerL)*(i/(n-1)),py=(v:number)=>bottom-(v-lo)/(hi-lo)*(bottom-top);
  for(const [key,bound] of [['lower',rule?.lower],['upper',rule?.upper]] as const){if(bound==null)continue;const yy=py(Number(bound));if(yy>=top&&yy<=bottom)rect(left,key==='upper'?top:yy,right-left,key==='upper'?yy-top:bottom-yy,'#FFF1F3');}
  for(let i=0;i<4;i++){const v=lo+(hi-lo)*i/3,yy=py(v);line(left,yy,right-left);text(num(v,2),left-5,yy+2,6,C.muted,false,'right');}
  text(m.unit,x+14,top-4,6,C.muted);
  const bw=n<=7?12:n<=12?9:5;
  slots.forEach((sl,i)=>{
   const cx=px(i);
   if(n<=14||i===0||i===n-1||(i%5===0&&i<n-2))text(sl.tick,cx,bottom+14,6,C.muted,false,'center');
   if(sl.valid>0&&sl.minimum!=null&&sl.maximum!=null){
    const yTop=py(sl.maximum),yBot=py(sl.minimum),bh=Math.max(3,yBot-yTop);
    rect(cx-bw/2,yTop,bw,bh,sl.failed?'#FAD4DC':'#CFE2FA',sl.failed?'#E58FA0':'#8EB8EE',2);
   }
  });
  for(const [key,label] of [['lower','下限'],['upper','上限']] as const){if(rule?.[key]==null)continue;const value=Number(rule[key]),yy=py(value),tag=`${label} ${num(value,3)}${m.unit}`;g.setLineDash([3,3]);line(left,yy,right-left,C.red);g.setLineDash([]);g.font=`600 6px ${FONT}`;const tw=g.measureText(tag).width;rect(right-tw-6,yy-11,tw+6,9,'#FFF5F6','',2);text(tag,right-3,yy-4,6,C.red,true,'right');}
  g.beginPath();g.strokeStyle=m.metric_code==='SHEATH_THICKNESS'?'#139DA4':C.blue;g.lineWidth=1.5;let pen=false;
  slots.forEach((sl,i)=>{if(!sl.valid||sl.average==null)return;const cx=px(i),cy=py(sl.average);if(pen)g.lineTo(cx,cy);else g.moveTo(cx,cy);pen=true;});
  g.stroke();
  slots.forEach((sl,i)=>{
   if(!sl.valid||sl.average==null)return;
   const cx=px(i),cy=py(sl.average);
   g.fillStyle=m.metric_code==='SHEATH_THICKNESS'?'#139DA4':C.blue;g.beginPath();g.arc(cx,cy,2.3,0,Math.PI*2);g.fill();
   const failPeak=sl.max_failed_value!==undefined?sl.max_failed_value:sl.maximum;
   if(sl.failed>0&&failPeak!=null){g.fillStyle=C.red;g.beginPath();g.arc(cx,py(failPeak),2.6,0,Math.PI*2);g.fill();}
  });
 };
 rect(0,0,W,H,'#fff');rect(0,0,W,5,C.navy);
 if(p.type!=='summary'){text('慧眼智检  /  线缆质量管控平台',M,33,10,C.navy,true);text(kinds[s.scope.kind]+' · 综合检测报告',W-M,33,8,C.muted,false,'right');line(M,47,CW);wrap(p.title,M,84,CW,22,C.navy,true);const subtitle=p.metric?`${s.scope.label} · 方法分组 ${metricGroups(s).filter(m=>m.metric_code===p.metric!.metric_code).findIndex(m=>groupKey(m)===groupKey(p.metric!))+1} · 单位 ${p.metric.unit}`:s.scope.label;wrap(subtitle,M,105,CW,lines(subtitle,CW,8).length>2?6.5:8,C.muted);}
 if(p.type==='summary'){
  const active=activeReportMetrics(),activeCodes=Object.keys(active),summaryTag=activeCodes.length===4?'四项质量结果汇总':activeCodes.length===1?`${active[activeCodes[0]]}结果汇总`:`${activeCodes.length}项质量结果汇总`;
  if(hero)g.drawImage(hero,0,5,W,245);else rect(0,5,W,245,C.pale);if(logo)g.drawImage(logo,M,18,126,41.6);text('慧眼智检 · 质量数据报告',W-M,36,9,C.navy,true,'right');const completed=s.tasks.filter(t=>t.state==='ENDED').length;rect(M,78,240,20,'#EAF2FD','',3);text(`${kinds[s.scope.kind]}综合检测  /  ${summaryTag}`,M+8,92,8,C.blue,true);
  const coverTitle=s.presentation.title||'线缆质量检测报告';let titleSize=27;while(titleSize>16&&lines(coverTitle,CW,titleSize,true).length>2)titleSize--;const titleLines=lines(coverTitle,CW,titleSize,true).length;wrap(coverTitle,M,titleLines>1?121:137,CW,titleSize,C.navy,true);text(activeCodes.length===4?'金属屏蔽搭盖率 · 铜丝间隙 · 不圆度 · 护套厚度':Object.values(active).join(' · '),M,178,10,C.blue,true);wrap(s.scope.kind==='WORK_ORDER'?`订单：${s.orders[0]?.external_code||s.scope.order_id}`:`统计范围：${s.scope.label}`,M,196,CW,8.5,C.navy,true);text(`报告编号 ${s.report_code||'生成后分配'} · 编制日期 ${time(s.captured_at).split(' ')[0]}`,M,223,7.5,C.muted);
  if(s.presentation.supplier||s.presentation.recipient){wrap(`出具：${s.presentation.supplier||'—'}`,M,235,(CW-16)/2,7,C.muted);wrap(`接收：${s.presentation.recipient||'—'}`,M+(CW+16)/2,235,(CW-16)/2,7,C.muted);}else text(`数据截止 ${time(s.captured_at)}`,M,239,7.5,C.muted);
  const width=(CW-30)/4;[
   [num(reportOrderCount(s),0),'检测任务单','单',completed+' 次检测已结束',C.blue],
   [num(s.totals.total,0),'检测记录','条',num(s.totals.valid,0)+' 条有效记录',C.blue],
   [rate(s.totals),'记录符合率','',num(s.totals.passed,0)+' 条符合规则',stateOf(s.totals).color],
   [num(s.totals.failed,0),'超限记录','条','按冻结限值判定',C.red]
  ].forEach(([v,l,u,n,c],i)=>kpi(M+i*(width+10),269,width,l,v,u,n,c,l==='超限记录'&&s.totals.failed>0));
  section(377,'01','质量结论','检测结果 · 问题追溯');wrap(conclusion(s),M+3,422,CW-6,9.5);let barX=M+3;const breakdown=[[s.totals.passed,C.green,'符合'],[s.totals.failed,C.red,'超限'],[s.totals.unevaluated,C.amber,'未判定'],[s.totals.invalid,C.gray,'无效 / 隔离']] as const;breakdown.forEach(([count,color,label],i)=>{const width=(CW-6)*count/Math.max(1,s.totals.total);if(width)rect(barX,467,width,5,color);barX+=width;rect(M+3+i*CW/4,480,5,5,color,'',1);text(`${label} ${num(count,0)}`,M+12+i*CW/4,485,6.5,C.muted);});{const pend=s.alarm_review?s.alarm_review.pending:s.totals.failed;if(pend||s.totals.unevaluated)wrap(s.alarm_review?'待处理的超限和未判定项需复核。':'超限和未判定项需复核。',M+3,501,CW-6,8.5,pend?C.red:C.blue);}
  activeCodes.forEach((code,i)=>{const m=combined(s.metrics.filter(m=>m.metric_code===code),metricGroups(s).find(m=>m.metric_code===code)!);const single=activeCodes.length===1,x=single?M:M+i%2*(CW+12)/2,y=535+Math.floor(i/2)*100,w=single?CW:(CW-12)/2,h=single?96:88,state=stateOf(m);rect(x,y,w,h,tint(state.color),C.line,7);rect(x,y+12,3,20,state.color,'',1);text(`0${i+1}  ${metrics[code]}`,x+13,y+18,9,C.navy,true);rect(x+w-65,y+9,53,15,state.color,'',4);text(state.label,x+w-38.5,y+19,6.5,'#FFFFFF',true,'center');text(rate(m),x+13,y+48,22,state.color,true);text(`记录符合率 / 超限 ${num(m.failed,0)} 条${m.invalid+m.unevaluated?` / 待核 ${num(m.invalid+m.unevaluated,0)}`:''}`,x+13,y+64,7.5,C.muted);text(`检测限值：${limits(s.tasks.filter(t=>t.metric_code===code),m.unit,m)}`,x+13,y+79,7,C.muted);});const dirText=isPeriodicKind(s.scope.kind)?(activeCodes.length===4?'报告目录：任务单总览 ｜ 四项周期趋势 ｜ 异常复核 ｜ 追溯签审':'报告目录：任务单总览 ｜ 周期趋势分析 ｜ 异常复核 ｜ 追溯签审'):(activeCodes.length===4?'报告目录：任务单总览 ｜ 四项检测分析 ｜ 异常复核 ｜ 追溯签审':'报告目录：任务单总览 ｜ 检测结果分析 ｜ 异常复核 ｜ 追溯签审');text(dirText,M,760,8,C.muted);text('交付结论由出具单位质量审核确认。',M,783,7.5,C.muted);
 }
 if(p.type==='matrix'){
  const periodic=isPeriodicKind(s.scope.kind),activeCodes=Object.keys(activeReportMetrics()),mw=matrixWidthsFor(activeCodes.length);
  section(130,'02','任务单检测结果总览','记录符合率 / 超限数');text(periodic&&s.tasks.length>8?'超限和待核查任务单优先列示，部分全符合任务单合并展示。':'各项分开统计。',M,170,6.3,C.muted);const end=table(175,['任务单号',...activeCodes.map(c=>metricShortLabels[c])],mw,p.rows||[],43);if(p.first){const y=end+32;section(y,'03','判定界限与质量关注点','各任务冻结规则');const rows=activeCodes.map(code=>{const ms=s.metrics.filter(m=>m.metric_code===code),agg=ms.length?combined(ms,ms[0]):undefined,count=ms.reduce((n,m)=>n+m.failed,0);return [metrics[code],limits(s.tasks.filter(t=>t.metric_code===code),ms[0]?.unit||'',agg),{text:num(count,0),color:count?C.red:C.gray,bold:count>0},count?{text:'详见异常汇总',color:C.red}:ms.some(m=>m.invalid+m.unevaluated)?{text:'有未判定或无效记录',color:C.amber}:'保留完整检测追溯'];});table(y+42,['检测项目','检测限值','超限记录','质量关注'],[145,174,70,142],rows,32,8);}
 }
 if(p.type==='metric'){
  const m=p.metric!,w=(CW-30)/4,taskIds=new Set(s.taskStats.filter(r=>groupKey(r)===groupKey(m)).map(r=>r.task_id)),metricTasks=s.tasks.filter(t=>taskIds.has(t.id)),state=stateOf(m);[[num(m.minimum,3),'最小值',m.unit,`${num(m.valid,0)} 条有效记录`,extremeColor(m.minimum,metricTasks,m,'min')===C.red?C.red:C.blue],[num(m.average,3),'平均值',m.unit,'按有效记录数加权统计',C.blue],[num(m.maximum,3),'最大值',m.unit,`${num(m.total,0)} 条完整统计`,extremeColor(m.maximum,metricTasks,m,'max')===C.red?C.red:C.blue],[rate(m),'记录符合率','',`超限 ${num(m.failed,0)} 条`,state.color]].forEach(([v,l,u,n,c],i)=>kpi(M+i*(w+10),130,w,l,v,u,n,c));
  if(isPeriodicKind(s.scope.kind)){
   let y=226;if(p.showPeriodTrend&&p.periodSlots){periodPlot(p.periodSlots,m,metricTasks,M,y,CW,160);y+=171;}
   const monthly=s.scope.kind==='QUARTERLY'||s.scope.kind==='YEARLY';
   text(monthly?'分月统计明细':'分日统计明细',M,y+8,10,C.navy,true);text('仅列示有检测记录的时段  ·  红色：超限',W-M,y+8,6.8,C.muted,false,'right');
   const end=table(y+16,['统计时段','最小值','平均值','最大值','超限数','有效记录','符合率'],periodWidths,p.rows||[],24.5,7.6);
   note(end+8,`${metrics[m.metric_code]}周期趋势说明`,'折线为均值，竖线为最小至最大值，红点为超限。',C.blue,48);
  }else{
   let y=235;const panels=p.panels||[];if(s.presentation.trends){for(let i=0;i<panels.length;i+=2){const pair=panels.slice(i,i+2),extra=Math.max(0,Math.min(130,(485-tableHeight(p.rows||[],metricWidths)-44-panelsHeight(panels))/Math.ceil(panels.length/2))),h=Math.max(...pair.map(panelHeight))+extra;pair.forEach((panel,j)=>seriesPlot(panel,M+j*(CW+12)/2,y,pair.length===1?CW:(CW-12)/2,h,m));y+=h+12;}}text('分任务单统计',M,y+12,10,C.navy,true);text('红色：超限  ·  琥珀色：待核查',W-M,y+12,6.8,C.muted,false,'right');const end=table(y+28,['任务单号','最小值','平均值','最大值','超限数','记录数'],metricWidths,p.rows||[]);note(end+18,`${metrics[m.metric_code]}结果复核`,s.taskSeries?'横轴按采样顺序（非等时距），红点为超限。':'旧版报告仅含极值与均值。',C.blue,55);
  }
 }
 if(p.type==='issues'){
  let y=122;
  if(p.rows?.length){
   wrap(`超限 ${num(s.totals.failed,0)} 条，需核查 ${num(s.totals.invalid+s.totals.unevaluated,0)} 条。`,M,122,CW,8,C.muted);
   const end=table(145,['任务单号','检测项','首末超限采样','超限 / 待核','有效值范围','检测界限'],issueWidths,p.rows,38,7.7);
   text('首末超限时间仅表示跨度，不代表连续缺陷。',M,end+15,7,C.muted);
   y=end+28;
  }
  const panels=p.panels||[];
  if(panels.length){
   const totalFailed=p.issueChartTotal||panels.length;
   text('超限任务单曲线复核',M,y+8,10,C.navy,true);
   const countLabel=reportOrderCount(s)<s.tasks.length
    ?(totalFailed>8?`超限最多的前 8 次检测（共 ${totalFailed} 次）`:`共 ${totalFailed} 次检测超限 · 红点标识超限采样`)
    :(totalFailed>8?`超限最多的前 8 个任务单（共 ${totalFailed} 个）`:`共 ${totalFailed} 个超限任务单 · 红点标识超限采样`);
   text(countLabel,W-M,y+8,6.8,C.muted,false,'right');
   y+=16;
   for(let i=0;i<panels.length;i+=2){
    const pair=panels.slice(i,i+2),h=Math.max(...pair.map(pl=>142+Math.max(0,lines(pl.label,239,10,true).length-1)*14));
    pair.forEach((pl,j)=>seriesPlot(pl,M+j*(CW+12)/2,y,pair.length===1?CW:(CW-12)/2,h));
    y+=h+10;
   }
  }
  if(p.issueNote!==false){const rv=alarmReviewText(s);if(s.alarm_review&&rv)note(y+4,'报警处理结果',`${rv}。${s.alarm_review.pending?'待处理的超限请到“报警事件”处理，再重新生成报告。':''}`,s.alarm_review.pending?C.red:C.green,52);else note(y+4,'质量处置要求','登记原因、责任人和处置措施，经质量审核确认。',C.red,52);}
 }
 const sign=(y:number)=>{text('报告范围与统计说明',M,y,10,C.navy,true);let yy=wrap(`${s.scope.label}；共 ${reportTaskCountLabel(s)}，${num(s.totals.total,0)} 条记录；符合率 ${rate(s.totals)}（按已判定记录计）。`,M,y+22,CW,8.5);yy=wrap(`数据截止 ${time(s.captured_at)}；生成账号 ${formatAlarmActor((s as any).generated_by_name,s.generated_by)}。`,M,yy+8,CW,8);yy=wrap(`内容校验值：${s.snapshot_hash||'归档生成后保存'}`,M,yy+9,CW,6.5,C.muted);yy+=19;text('审核意见：_________________________________________________________',M,yy,9);yy+=22;rect(M,yy,CW,74,C.pale,C.line,7);for(let i=1;i<3;i++){g.strokeStyle=C.line;g.beginPath();g.moveTo(M+i*CW/3,yy+13);g.lineTo(M+i*CW/3,yy+61);g.stroke();}['编制','审核','批准'].forEach((label,i)=>{const x=M+18+i*CW/3;text(label,x,yy+21,10,C.navy,true);line(x+34,yy+25,CW/3-65);text('日期：',x,yy+51,8,C.muted);line(x+32,yy+58,CW/3-63);});};
 if(p.type==='tasks'){const end=table(130,['任务单号','检测项','设备','记录数','超限','状态'],taskWidths,p.rows||[],27,7.5);if(p.sign)sign(end+30);else text('任务清单续上页。',M,end+20,7.5,C.muted);}
 if(p.type==='sign'){section(132,'04','报告追溯与质量签审');const rows=[['报告编号',s.report_code||'生成后分配'],['报告范围',s.scope.label],['最近采样',time(s.trace.last_sample||'')]];const end=table(179,['追溯项目','内容'],[135,CW-135],rows,34,9);sign(end+38);}
 line(M,800,CW);text(`${s.report_code||'预览'}  |  V2.2  |  慧眼智检线缆质量管控平台`,M,817,7,C.muted);rect(W-M-56,805,56,18,C.navy,'',4);text(`${String(index+1).padStart(2,'0')} / ${String(total).padStart(2,'0')}`,W-M-28,817,8,'#FFFFFF',true,'center');return canvas;
}
export async function exportReport(s:Snapshot,format:'pdf'|'png',progress:(s:string)=>void){
 await loadReportAssets();const pages=planPages(s),name=s.report_code||`慧眼智检_${kinds[s.scope.kind]}`;
 if(format==='pdf'){const volumes:{name:string;bytes:Uint8Array}[]=[];for(let start=0;start<pages.length;start+=100){const images=[];for(let i=start;i<Math.min(start+100,pages.length);i++){progress(`生成 PDF ${i+1}/${pages.length}`);const c=renderPage(s,pages[i],i,pages.length),b=await canvasBlob(c,'image/jpeg');images.push({bytes:new Uint8Array(await b.arrayBuffer()),width:c.width,height:c.height});c.width=0;await new Promise(r=>setTimeout(r,0));}const pdf=pdfFile(images);if(pages.length<=100){save(pdf,name+'.pdf');return;}volumes.push({name:`${name}_${String(volumes.length+1).padStart(2,'0')}.pdf`,bytes:new Uint8Array(await pdf.arrayBuffer())});}save(zipFile(volumes),name+'_PDF分卷.zip');}
 else{const files=[];for(let start=0;start<pages.length;start+=5){const size=Math.min(5,pages.length-start),c=document.createElement('canvas');c.width=W*2;c.height=H*2*size;const g=c.getContext('2d')!;for(let j=0;j<size;j++){progress(`拼接长图 ${start+j+1}/${pages.length}`);const page=renderPage(s,pages[start+j],start+j,pages.length,2);g.drawImage(page,0,j*H*2);page.width=0;await new Promise(r=>setTimeout(r,0));}files.push({name:`${name}_${String(files.length+1).padStart(2,'0')}.png`,bytes:new Uint8Array(await(await canvasBlob(c)).arrayBuffer())});c.width=0;}save(files.length===1?new Blob([files[0].bytes],{type:'image/png'}):zipFile(files),name+(files.length===1?'.png':'_长图.zip'));}
}



