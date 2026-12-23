import {labelSecond} from '../displayTime';
import {taskOrderLabel,type Task} from '../../shared/api';
import {isMetricEnabled} from '../../shared/metricScope';
import {formatNominal,formatPassRate} from '../../shared/numericFormat';
export const kinds={TASK_ORDER:'任务单报',DAILY:'日报',WEEKLY:'周报',MONTHLY:'月报',QUARTERLY:'季报',YEARLY:'年报',WORK_ORDER:'工单报'};
export type Kind=keyof typeof kinds;
export const workbenchKinds:readonly Kind[]=['TASK_ORDER','DAILY','WEEKLY','MONTHLY','QUARTERLY','YEARLY'];
export const metrics:Record<string,string>={SHIELD_OVERLAP_RATE:'金属屏蔽搭盖率',WIRE_GAP:'铜丝屏蔽间隙',OVALITY:'电缆不圆度',SHEATH_THICKNESS:'护套厚度'};
export const metricShortLabels:Record<string,string>={SHIELD_OVERLAP_RATE:'搭盖率',WIRE_GAP:'铜丝间隙',OVALITY:'不圆度',SHEATH_THICKNESS:'护套厚度'};
export function activeReportMetrics(raw?:string):Record<string,string>{
 return Object.fromEntries(Object.entries(metrics).filter(([k])=>isMetricEnabled(k,raw)));
}
export type ScopeInput={kind:Kind;anchor:string;order_id:string;line_id?:string;environment:string;presentation:{supplier:string;recipient:string;title:string;trends:boolean;details:boolean}};
export type Stats={total:number;valid:number;passed:number;failed:number;invalid:number;unevaluated:number;quarantined:number;minimum?:number|null;maximum?:number|null;average?:number|null;sum?:number|null;min_limit_upper?:number|null;max_limit_upper?:number|null;min_failed_value?:number|null;max_failed_value?:number|null;min_is_failed?:boolean;max_is_failed?:boolean};
export type MetricStats=Stats&{metric_code:string;unit:string;method_id:string;task_id?:string;bucket?:string};
export type PostReportUpdates={check_failed:boolean;has_updates:boolean;added_records:number;added_fail_records:number;needs_recheck:boolean;added_task_count?:number;removed_task_count?:number;false_alarm_changed?:boolean;error_code?:string};
export type Snapshot={id?:string;report_code?:string;snapshot_hash?:string;schema?:string;scope:ScopeInput&{from:string|null;to:string|null;label:string;bucket:string};presentation:ScopeInput['presentation'];captured_at:string;generated_by:string;factory_id?:string;totals:Stats;metrics:MetricStats[];taskStats:MetricStats[];timeline?:MetricStats[];tasks:any[];orders:any[];spools:any[];exceptions?:any[];issues?:any[];trace:{high_watermark?:string|null;first_sample?:string|null;last_sample:string|null};taskSeries?:{task_id:string;metric_code:string;unit:string;method_id:string;points:{id:string;at:string;value:number|null;result:string;upper?:number|null}[]}[];series_method?:string;task_order?:{line_id:string;specifications:{id:string;code:string;name:string}[];specification_pending_tasks:string[]};alarm_review?:AlarmReview;excluded_task_count?:number;post_report_updates?:PostReportUpdates};
/** 旧任务单报可能只在报告层冻结单号。对外报告不以内部流水号或 ID 兜底。 */
export function reportOrderLabel(s:Snapshot,task?:Partial<Task>,spoolCode?:string,orderCode?:string){
 const {effective_task_order_no,odm_line_id,work_order_id,original_work_order_id,context_snapshot,current_spool_code,current_order_code}=task||{};
 return taskOrderLabel({effective_task_order_no,odm_line_id,work_order_id,original_work_order_id,context_snapshot,current_spool_code,current_order_code},
  {odm_line_id:s.task_order?.line_id},spoolCode,orderCode);
}
/** ALM02 / ALM04：超限记录按报警处理结论分类（新报告已自动剔除确认误报）；旧报告没有此项。 */
export type AlarmReview={failed:number;pending:number;by:Record<string,number>;false_alarm_excluded?:number;false_alarm_by_task?:Record<string,number>};
const conclusionLabels:[string,string][]=[['FALSE_ALARM','误报'],['REWORK','现场已处理'],['CONCESSION','让步接收'],['OTHER','其他处理'],['UNSPECIFIED','已处理']];
/** 例：“误报 3 条，待处理 1 条”。没有处理数据（旧报告）时返回空串。 */
export function alarmReviewText(s:Pick<Snapshot,'alarm_review'>):string{const r=s.alarm_review;if(!r||!r.failed)return '';const parts=conclusionLabels.filter(([k])=>r.by?.[k]).map(([k,label])=>`${label} ${num(r.by[k],0)} 条`);if(r.pending)parts.push(`待处理 ${num(r.pending,0)} 条`);return parts.join('，');}
export const num=(v:unknown,d=2)=>{if(v===null||v===undefined)return '—';if(typeof v==='string'&&v.trim()==='')return '—';const parsed=Number(v);if(!Number.isFinite(parsed))return '—';const clean=Object.is(parsed,-0)||parsed===0?0:parsed;return clean.toLocaleString('zh-CN',{maximumFractionDigits:d});};
export const rate=(s:Stats)=>formatPassRate(s.passed,s.failed,2);
export const unit=(u:string)=>u==='1'?'比值':u;
export const time=(s:string)=>s?labelSecond(s):'—';
export function methodDisplayLabel(id?:string|null):string{
 if(!id)return '标准量测方法';
 const map:Record<string,string>={
 'device-process-width':'按设备上报标准间隙判定',
  'test-jx':'铜丝间隙在线量测方法',
  'jx-v1':'铜丝间隙在线量测方法',
  'sim-wire-gap-direct.v1':'铜丝间隙直接量测法',
  'inspur-gap-http.v1':'整机视觉在线量测 v1',
  'test-dg':'铜带搭盖率量测方法',
  'dg-v1':'铜带搭盖率量测方法',
  'sim-overlap-width-ratio.v1':'铜带搭盖宽比值量测法',
  'inspur-overlap-http.v1':'整机搭盖率在线量测 v1',
  'test-by':'双轴激光测径方法',
  'by-v1':'双轴激光测径方法',
  'sim-legacy-percent-mean.v1':'双轴均值百分比不圆度法',
  'sheath-a-mean-minus-b-mean.meter-time.v3':'前后双测径差值核算法',
  'sheath-paired-mean-diff.v1':'前后双测径差值核算法'
 };
 return map[id]||(/^[A-Za-z0-9_.:-]+$/.test(id)?'测量方法待确认':id);
}
export const groupKey=(s:MetricStats)=>[s.metric_code,s.unit,s.method_id].join('|');
export function ruleText(r:any,u=''):string{if(!r?.comparison)return r?.parameters?.source==='DEVICE_PROCESS_WIDTH'?'按设备标准间隙判定':'缺少判定规则';const b=r.comparison;const bounds=[b.lower!=null?`≥ ${formatNominal(String(b.lower))}`:'',b.upper!=null?`≤ ${formatNominal(String(b.upper))}`:''].filter(Boolean).join('，');return `${bounds} ${unit(u||r.unit||'')}`.trim();}
/** 只读冻结快照。一个盘可覆盖多张任务单，统计必须按任务 ID 关联。 */
export function reportOrderCount(s:Snapshot) {
 const ids = new Set(s.tasks.map(task => task.effective_task_order_no?.trim() || task.odm_line_id?.trim() || task.context_snapshot?.odm_line_id?.trim()
  || s.task_order?.line_id?.trim() || task.context_snapshot?.scan_execution?.source_task_id || task.id || task));
 return ids.size;
}
export function reportTaskCountLabel(s:Snapshot) {
 const count = reportOrderCount(s);
 return count + ' 个任务单' + (count < s.tasks.length ? '，' + s.tasks.length + ' 次检测' : '');
}
export function reportTasks(s:Snapshot){
 const repeated = new Set(s.tasks.map(t=>t.context_snapshot?.scan_execution?.source_task_id).filter(Boolean));
 const spools=new Map(s.spools.map(sp=>[sp.id,sp])),orders=new Map(s.orders.map(o=>[o.id,o.external_code]));
 const stats=new Map<string,MetricStats[]>();
 for(const row of s.taskStats){
  if(!row.task_id)continue;
  if(!stats.has(row.task_id))stats.set(row.task_id,[]);
  stats.get(row.task_id)!.push(row);
 }
 return s.tasks.map(task=>{
  const spool=spools.get(task.spool_id);
  const number=reportOrderLabel(s,task,spool?.spool_code,orders.get(task.work_order_id||spool?.work_order_id));
  const round = task.context_snapshot?.scan_execution?.round ?? (repeated.has(task.id) ? 1 : undefined);
  const label = Number.isSafeInteger(round) && round > 0 ? number + ' · 第 ' + round + ' 轮' : number;
  return {task,label,stats:stats.get(task.id)||[]};
 });
}
export function matrix(s:Snapshot){
 const codes=Object.keys(activeReportMetrics());
 return reportTasks(s).map(({task,label,stats})=>({
  id:task.id,label,columns:codes.map(metric=>{
   const rows=stats.filter(r=>r.metric_code===metric);
   const total=rows.reduce((n,x)=>n+x.total,0),failed=rows.reduce((n,x)=>n+x.failed,0),other=rows.reduce((n,x)=>n+x.invalid+x.unevaluated,0);
   const falseExclForTask=Number(s.alarm_review?.false_alarm_by_task?.[task.id]||0);
   const emptyLabel=falseExclForTask>0&&(!task.metric_code||task.metric_code===metric)?`已剔除误报 ${num(falseExclForTask,0)} 条`:'无记录';
   return {metric,total,failed,other,label:!total?emptyLabel:failed?num(failed,0)+' 条超限':other?'需核查':'记录符合'};
  })
 }));
}
export function conclusion(s:Snapshot){
 const t=s.totals;
 const falseExcl=Number(s.alarm_review?.false_alarm_excluded||0);
 const taskExcl=Number(s.excluded_task_count||0);
 const exclParts=[falseExcl>0?`已剔除确认误报 ${num(falseExcl,0)} 条`:'',taskExcl>0?`已排除作废 ${num(taskExcl,0)} 轮`:''].filter(Boolean);
 const exclSuffix=exclParts.length?`（${exclParts.join('、')}）`:'';
 if(!t.total){
  if(taskExcl>0&&!falseExcl)return `所选范围已排除作废 ${num(taskExcl,0)} 轮，无计入报告的记录。`;
  return '无检测记录。'+exclSuffix;
 }
 const judged=t.passed+t.failed,review=t.invalid+t.unevaluated;
 // 说人话：短句、一事一说，只给数字和要做的事。
 const head=`共 ${num(t.total,0)} 条记录（${reportTaskCountLabel(s)}）。`;
 if(!judged)return head+'均未判定，不计算符合率。'+exclSuffix;
 const review_=alarmReviewText(s);
 const verdictText=t.failed
  ?(review_?`超限 ${num(t.failed,0)} 条：${review_}。`:`超限 ${num(t.failed,0)} 条，需复核。`)+(review?`未判定 ${num(review,0)} 条。`:'')
  :(review?`已判定 ${num(judged,0)} 条均符合，未判定 ${num(review,0)} 条。`:'全部符合。');
 // TASKNO03：没有超限时结论到“符合”为止，不再接一句“符合率 100.00%”（符合率在指标卡里）；有未判定时说清已判定几条。
 return head+verdictText+(t.failed?`符合率 ${rate(t)}（按已判定 ${num(judged,0)} 条计）。`:'')+exclSuffix;
}

export function missingScope(s:ScopeInput):boolean{return s.kind==='WORK_ORDER'?!s.order_id:s.kind==='TASK_ORDER'?!(s.line_id||'').trim():false;}
/** 任务单号最长 128 个字（与设备上报、后端校验一致）。 */
export const LINE_ID_MAX=128;
/** TASKNO03：任务单报里填的任务单号超长。输入框不再悄悄截断，由页面提示并停用查询。 */
export function lineIdTooLong(s:Pick<ScopeInput,'kind'|'line_id'>):boolean{return s.kind==='TASK_ORDER'&&(s.line_id||'').trim().length>LINE_ID_MAX;}

const pad2=(n:number)=>String(n).padStart(2,'0');
const parseYmd=(ymd:string):Date|null=>{
 if(!/^\d{4}-\d{2}-\d{2}$/.test(ymd))return null;
 const d=new Date(ymd+'T00:00:00Z');
 if(!Number.isFinite(+d)||d.toISOString().slice(0,10)!==ymd)return null;
 return d;
};
const formatYmd=(d:Date)=>d.toISOString().slice(0,10);

/** YYYY-MM-DD -> ISO-8601 week string (YYYY-Www, Monday–Sunday). */
export function dateToIsoWeek(ymd:string):string{
 const d=parseYmd(ymd);if(!d)return '';
 const thursday=new Date(d);
 const dayNum=(d.getUTCDay()+6)%7; // Monday=0 .. Sunday=6
 thursday.setUTCDate(thursday.getUTCDate()-dayNum+3);
 const weekYear=thursday.getUTCFullYear();
 const jan4=new Date(Date.UTC(weekYear,0,4));
 const jan4Day=(jan4.getUTCDay()+6)%7;
 const week1Monday=new Date(jan4);
 week1Monday.setUTCDate(jan4.getUTCDate()-jan4Day);
 const monday=new Date(d);
 monday.setUTCDate(d.getUTCDate()-dayNum);
 const week=Math.round((+monday-+week1Monday)/604800000)+1;
 return `${weekYear}-W${pad2(week)}`;
}

/** ISO-8601 week string (YYYY-Www) -> Monday YYYY-MM-DD. */
export function isoWeekToMonday(weekStr:string):string{
 const m=weekStr.match(/^(\d{4})-W(\d{2})$/);if(!m)return '';
 const year=Number(m[1]),week=Number(m[2]);
 if(year<2000||year>2100||week<1||week>53)return '';
 const jan4=new Date(Date.UTC(year,0,4));
 const jan4Day=(jan4.getUTCDay()+6)%7;
 const monday=new Date(jan4);
 monday.setUTCDate(jan4.getUTCDate()-jan4Day+(week-1)*7);
 if(dateToIsoWeek(formatYmd(monday))!==`${year}-W${pad2(week)}`)return '';
 return formatYmd(monday);
}

export function isoWeekRangeLabel(ymd:string):string{
 const d=parseYmd(ymd);if(!d)return '按所在周，周一至周日';
 const monday=new Date(d);
 monday.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));
 const sunday=new Date(monday);
 sunday.setUTCDate(monday.getUTCDate()+6);
 return `${formatYmd(monday)} 至 ${formatYmd(sunday)}（周一至周日）`;
}

export function dateToMonth(ymd:string):string{
 return /^\d{4}-\d{2}-\d{2}$/.test(ymd)?ymd.slice(0,7):'';
}

export function monthToAnchor(ym:string):string{
 const m=ym.match(/^(\d{4})-(\d{2})$/);if(!m)return '';
 const y=Number(m[1]),mo=Number(m[2]);
 if(y<2000||y>2100||mo<1||mo>12)return '';
 return `${m[1]}-${m[2]}-01`;
}

export function dateToQuarter(ymd:string):{year:number;quarter:1|2|3|4}{
 const d=parseYmd(ymd);
 const year=d?d.getUTCFullYear():new Date().getUTCFullYear();
 const quarter=((d?Math.floor(d.getUTCMonth()/3):Math.floor(new Date().getUTCMonth()/3))+1) as 1|2|3|4;
 return {year,quarter};
}

export function quarterToAnchor(year:number,quarter:number):string{
 if(!Number.isInteger(year)||year<2000||year>2100||quarter<1||quarter>4)return '';
 return `${year}-${pad2((quarter-1)*3+1)}-01`;
}

export function yearOptions(anchorYmd:string,taskYears:number[]=[]):number[]{
 const cur=Number(new Date(Date.now()+28800000).toISOString().slice(0,4));
 const anchorYear=parseYmd(anchorYmd)?.getUTCFullYear();
 const set=new Set<number>();
 for(let y=cur;y>=cur-9;y--)if(y>=2000&&y<=2100)set.add(y);
 if(anchorYear&&anchorYear>=2000&&anchorYear<=2100)set.add(anchorYear);
 for(const y of taskYears)if(Number.isInteger(y)&&y>=2000&&y<=2100)set.add(y);
 return [...set].sort((a,b)=>b-a);
}
