import type { ApiClient, Measurement, Page, SampleSummary } from './api';
import {sortBySampleTime} from './sampleTime';

type SampleFields=Pick<Measurement['raw_payload'],'sample_time'|'data_status'> & {position_m?:string|null;raw?:{data?:{frame_key?:string|null;motion_state?:string|null;position_event?:string|null;meter_state?:string|null}}};
type TrendFields=Pick<Measurement,'id'|'ingest_order'|'unit'|'value'|'frame_avg_value'|'received_at'|'receipt_status'|'quality_result'|'evaluation_reason'>;
type TrendWireExtras={position_m?:string|null;frame_key?:string|null;motion_state?:string|null;position_event?:string|null;meter_state?:string|null};
type TrendPoint=TrendFields & {trendOnly:true;raw_payload:SampleFields};
export type TrendSample=Measurement|TrendPoint;
export type TrendSummary=Pick<SampleSummary,'task_id'|'total'|'passed'|'failed'|'unevaluated'|'valid'|'invalid'|'quarantined'|'minimum'|'maximum'|'unit'>;
type TrendOptions={
 metric:string;
 since?:string;
 onSummary?:(summary:TrendSummary)=>void;
 onProgress?:(loaded:number,total:number)=>void;
};
type Snapshot<T>={rows:T[];total:number;asOf?:string;summary?:TrendSummary;watermark?:string};
type TrendPage=(Page<TrendFields & SampleFields & TrendWireExtras> & {view:'trend';summary?:TrendSummary|null})|(Page<Measurement> & {view?:undefined});

function samples(page:TrendPage):TrendSample[]{
 if(page.view!=='trend')return page.items;
 return page.items.map(({sample_time,data_status,position_m,frame_key,motion_state,position_event,meter_state,...point})=>({
  ...point,
  trendOnly:true,
  raw_payload:{
   sample_time,
   data_status,
   position_m:position_m??null,
   ...(frame_key||motion_state||position_event||meter_state?{raw:{data:{frame_key,motion_state,position_event,meter_state}}}:{}),
  },
 }));
}

// Only the selected point needs its original payload and image metadata.
export async function readTrendDetail(api:ApiClient,taskId:string,point:TrendPoint,signal:AbortSignal):Promise<Measurement>{
 type Detail=Pick<Measurement,'id'|'task_id'|'raw_payload'|'has_image'|'vendor_pic_path'|'position_eligibility'> &
  {qualifications:{version:string|number;eligibility:string}[]};
 const detail=await api.request<Detail>('/measurements/'+encodeURIComponent(point.id),undefined,{},signal);
 if(detail.id!==point.id||detail.task_id!==taskId||!detail.raw_payload)throw Error('记录与当前任务不符，请刷新重试');
 const {trendOnly,raw_payload,...fields}=point;
 return {...fields,...detail,metric_code:'WIRE_GAP',eligibility:detail.qualifications?.find(q=>String(q.version)==='1')?.eligibility??''};
}

// M04 cursors fix the snapshot and sort by ingest_order, including late samples.
// Only publish after the whole new range succeeds; a failed page must not advance the watermark.
export function readTaskTrend(api:ApiClient,taskId:string,previous:Measurement[],signal:AbortSignal):Promise<Snapshot<Measurement>>;
export function readTaskTrend(api:ApiClient,taskId:string,previous:TrendSample[],signal:AbortSignal,options:TrendOptions):Promise<Snapshot<TrendSample>>;
export async function readTaskTrend(api:ApiClient,taskId:string,previous:TrendSample[],signal:AbortSignal,options?:TrendOptions):Promise<Snapshot<TrendSample>>{
 // Keep the regular limit for older servers which still return full records.
 const query=new URLSearchParams({limit:'100',order:'desc',task_id:taskId});
 if(options?.metric==='WIRE_GAP'){
  query.set('view','trend');query.set('metric_code',options.metric);
  query.set('point_limit',previous.length?'100':'5000');
  if(previous.length&&options.since)query.set('since',options.since);
 }
 const read=()=>api.request<TrendPage>('/measurements?'+query,undefined,{},signal);
 let page=await read();
 signal.throwIfAborted();
 const total=page.total,asOf=page.as_of;
 const summary=page.view==='trend'?page.summary??undefined:undefined;
 if(summary&&(summary.task_id!==taskId||summary.total!==total))throw Error('任务统计与趋势不一致，请刷新重试');
 // Only publish early on the first load. Refreshes keep the previous snapshot intact until complete.
 if(summary&&!previous.length&&page.has_more)options?.onSummary?.(summary);
 const watermark=summary?(page.items[0]?.ingest_order??options?.since):undefined;
 if(summary&&!page.items.length&&!page.has_more&&previous.length===total){
  return {rows:previous,total,asOf,summary,watermark};
 }
 const known=new Set(previous.map(r=>r.id)), added=new Map<string,TrendSample>(), cursors=new Set<string>();
 for(;;){
  signal.throwIfAborted();
  let reachedKnown=false;
  for(const row of samples(page)){if(known.has(row.id))reachedKnown=true;else added.set(row.id,row);}
  if(reachedKnown||!page.has_more)break;
  if(!previous.length&&total!==undefined)options?.onProgress?.(added.size,total);
  if(!page.next_cursor||cursors.has(page.next_cursor))throw new Error('完整趋势游标异常，请刷新重试');
  cursors.add(page.next_cursor);
  query.set('cursor',page.next_cursor);
  if(page.view==='trend')query.set('point_limit','5000');
  page=await read();
  if(page.view==='trend'&&(page.as_of!==asOf||page.total!==total))throw new Error('趋势快照已变化，请刷新重试');
 }
 const rows=added.size?sortBySampleTime([...previous,...added.values()]):previous;
 if(total!==undefined&&rows.length!==total){
  // A prior lower ingest order may only now have committed. Rebuild once, atomically.
  if(previous.length&&options?.metric==='WIRE_GAP')return readTaskTrend(api,taskId,[],signal,{...options,since:undefined,onSummary:undefined});
  throw new Error('完整趋势记录数与服务端快照不一致，请刷新重试');
 }
 return {rows,total:total??rows.length,asOf,summary,watermark};
}
