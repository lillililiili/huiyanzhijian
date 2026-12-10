import {labelSecond} from '../displayTime';
import {isMetricEnabled} from '../../shared/metricScope';
import {formatNominal,formatPassRate} from '../../shared/numericFormat';
export const kinds={TASK_ORDER:'任务单报',DAILY:'日报',WEEKLY:'周报',MONTHLY:'月报',QUARTERLY:'季报',YEARLY:'年报',WORK_ORDER:'工单报'};
export type Kind=keyof typeof kinds;
export const metrics:Record<string,string>={SHIELD_OVERLAP_RATE:'金属屏蔽搭盖率',WIRE_GAP:'铜丝屏蔽间隙',OVALITY:'电缆不圆度',SHEATH_THICKNESS:'护套厚度'};
export const metricShortLabels:Record<string,string>={SHIELD_OVERLAP_RATE:'搭盖率',WIRE_GAP:'铜丝间隙',OVALITY:'不圆度',SHEATH_THICKNESS:'护套厚度'};
export function activeReportMetrics(raw?:string):Record<string,string>{
 return Object.fromEntries(Object.entries(metrics).filter(([k])=>isMetricEnabled(k,raw)));
}
export type ScopeInput={kind:Kind;anchor:string;order_id:string;line_id?:string;environment:string;presentation:{supplier:string;recipient:string;title:string;trends:boolean;details:boolean}};
export type Stats={total:number;valid:number;passed:number;failed:number;invalid:number;unevaluated:number;quarantined:number;minimum?:number|null;maximum?:number|null;average?:number|null;sum?:number|null};
export type MetricStats=Stats&{metric_code:string;unit:string;method_id:string;task_id?:string;bucket?:string};
export type Snapshot={id?:string;report_code?:string;snapshot_hash?:string;schema:string;scope:ScopeInput&{from:string|null;to:string|null;label:string;bucket:string};presentation:ScopeInput['presentation'];captured_at:string;generated_by:string;factory_id:string;totals:Stats;metrics:MetricStats[];taskStats:MetricStats[];timeline:MetricStats[];tasks:any[];orders:any[];spools:any[];exceptions:any[];trace:{high_watermark:string|null;last_sample:string|null};taskSeries?:{task_id:string;metric_code:string;unit:string;method_id:string;points:{id:string;at:string;value:number|null;result:string}[]}[];series_method?:string;task_order?:{line_id:string;specifications:{id:string;code:string;name:string}[];specification_pending_tasks:string[]};alarm_review?:AlarmReview};
/** ALM02：超限记录按报警处理结论分类；旧报告没有此项。 */
export type AlarmReview={failed:number;pending:number;by:Record<string,number>};
const conclusionLabels:[string,string][]=[['FALSE_ALARM','误报'],['REWORK','已返工'],['CONCESSION','让步放行'],['OTHER','其他处理'],['UNSPECIFIED','已处理']];
/** 例：“误报 3 条，待处理 1 条”。没有处理数据（旧报告）时返回空串。 */
export function alarmReviewText(s:Pick<Snapshot,'alarm_review'>):string{const r=s.alarm_review;if(!r||!r.failed)return '';const parts=conclusionLabels.filter(([k])=>r.by?.[k]).map(([k,label])=>`${label} ${num(r.by[k],0)} 条`);if(r.pending)parts.push(`待处理 ${num(r.pending,0)} 条`);return parts.join('，');}
export const num=(v:unknown,d=2)=>{if(v===null||v===undefined)return '—';if(typeof v==='string'&&v.trim()==='')return '—';const parsed=Number(v);if(!Number.isFinite(parsed))return '—';const clean=Object.is(parsed,-0)||parsed===0?0:parsed;return clean.toLocaleString('zh-CN',{maximumFractionDigits:d});};
export const rate=(s:Stats)=>formatPassRate(s.passed,s.failed,2);
export const unit=(u:string)=>u==='1'?'比值':u;
export const time=(s:string)=>s?labelSecond(s):'—';
export function methodDisplayLabel(id?:string|null):string{
 if(!id)return '标准量测方法';
 const map:Record<string,string>={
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
 return map[id]||id;
}
export const groupKey=(s:MetricStats)=>[s.metric_code,s.unit,s.method_id].join('|');
export function ruleText(r:any,u=''):string{if(!r?.comparison)return '缺少判定规则';const b=r.comparison;const bounds=[b.lower!=null?`≥ ${formatNominal(String(b.lower))}`:'',b.upper!=null?`≤ ${formatNominal(String(b.upper))}`:''].filter(Boolean).join('，');return `${bounds} ${unit(u||r.unit||'')}`.trim();}
export function matrix(s:Snapshot){const active=activeReportMetrics();return s.spools.map(sp=>({spool:sp,columns:Object.keys(active).map(metric=>{const tasks=s.tasks.filter(t=>t.spool_id===sp.id&&t.metric_code===metric);const stats=s.taskStats.filter(t=>tasks.some(x=>x.id===t.task_id));const total=stats.reduce((n,x)=>n+x.total,0),failed=stats.reduce((n,x)=>n+x.failed,0),other=stats.reduce((n,x)=>n+x.invalid+x.unevaluated,0);return {metric,total,failed,other,label:!total?'无记录':failed?`${num(failed,0)} 条超限`:other?'需核查':'记录符合'};})}));}
export function conclusion(s:Snapshot){const t=s.totals;if(!t.total)return '无检测记录。';const judged=t.passed+t.failed,review=t.invalid+t.unevaluated;
 // 说人话：短句、一事一说，只给数字和要做的事。
 const head=`共 ${num(t.total,0)} 条记录（${s.spools.length} 根线缆、${s.tasks.length} 个任务）。`;
 if(!judged)return head+'均未判定，不计算符合率。';
 // 没有超限时“全部符合”就是结论，不再写一遍“符合率 100%”。
 if(!t.failed)return head+(review?`已判定 ${num(judged,0)} 条，全部符合。未判定 ${num(review,0)} 条。`:'全部符合。');
 const review_=alarmReviewText(s);
 return head+(review_?`超限 ${num(t.failed,0)} 条：${review_}。`:`超限 ${num(t.failed,0)} 条，需复核。`)+(review?`未判定 ${num(review,0)} 条。`:'')+`符合率 ${rate(t)}（按已判定 ${num(judged,0)} 条计）。`;
}
/** 任务单报里的规格。例：“SP110-800（110kV 1×800）”“SP110-800；另有 1 个任务待确认”“待确认”。 */
export function taskOrderSpecText(o:NonNullable<Snapshot['task_order']>):string{
 const specs=o.specifications.map(x=>x.name&&x.name!==x.code?`${x.code}（${x.name}）`:x.code).join('、'),pending=o.specification_pending_tasks.length;
 if(!specs)return pending?'待确认':'—';
 return pending?`${specs}；另有 ${num(pending,0)} 个任务待确认`:specs;
}
export const LINE_ID_MAX=128;
/** 任务单号超过上限：要明说，不能悄悄截掉。 */
export function lineIdTooLong(s:Pick<ScopeInput,'kind'|'line_id'>):boolean{return s.kind==='TASK_ORDER'&&(s.line_id||'').trim().length>LINE_ID_MAX;}

export function missingScope(s:ScopeInput):boolean{return s.kind==='WORK_ORDER'?!s.order_id:s.kind==='TASK_ORDER'?!(s.line_id||'').trim():false;}
