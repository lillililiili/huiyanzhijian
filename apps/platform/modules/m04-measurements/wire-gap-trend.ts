import {createHmac} from 'node:crypto';
import Decimal from 'decimal.js';
import type {PoolClient} from 'pg';
import {digest} from '../../infrastructure/canonical';
import {timestamp} from '../../infrastructure/db';
import {ApiError,idField,object,requireValue} from '../../infrastructure/errors';
import {currentMetricScope} from '../../infrastructure/metric-scope';
import {allow,type Actor} from '../m00-identity/api';

type TrendSummary={
 task_id:string;total:number;valid:number;invalid:number;quarantined:number;
 failed:number;passed:number;unevaluated:number;minimum:string|null;maximum:string|null;unit:string;
};
const maxOrder='9223372036854775807';

/** Compact read of an immutable task's ingest stream. Uses the caller's read-only snapshot. */
export async function readWireGapTrend(actor:Actor,params:Record<string,string>,db:Pick<PoolClient,'query'>){
 allow(actor,'data:read','USER');
 object(params,['view','task_id','metric_code','order'],['point_limit','limit','cursor','since']);
 const task=params.task_id;
 idField(task);
 requireValue(params.view==='trend'&&params.metric_code==='WIRE_GAP'&&params.order==='desc');
 const scope=currentMetricScope();
 requireValue(!scope||scope.includes('WIRE_GAP'),'ACCESS_DENIED','当前范围未启用铜丝屏蔽间隙',403);
 const limit=Number(params.point_limit??5000);
 requireValue(Number.isInteger(limit)&&limit>=1&&limit<=5000);
 const since=params.since??'0';
 requireValue(typeof since==='string'&&/^\d{1,19}$/.test(since)&&BigInt(since)<=BigInt(maxOrder));
 const secret=process.env.CURSOR_SECRET;
 requireValue(secret,'DEPENDENCY_UNAVAILABLE','缺少游标签名配置',503);
 const filter=digest({view:'trend',factory:actor.factory,task,scope,metric:params.metric_code,order:params.order,
  ...(params.since===undefined?{}:{since})});
 const sign=(s:string)=>createHmac('sha256',secret).update(s).digest('base64url');
 let after=maxOrder,total:number,asOf:string,summary:TrendSummary|null|undefined;
 if(params.cursor!==undefined){
  try{
   const [s,h,...extra]=params.cursor.split('.');
   requireValue(!extra.length&&h===sign(s));
   const saved=JSON.parse(Buffer.from(s,'base64url').toString());
   requireValue(saved.filter===filter&&/^\d+$/.test(saved.after)&&Number.isSafeInteger(saved.total));
   after=saved.after;total=saved.total;asOf=saved.as_of;
  }catch{throw new ApiError(400,'REQUEST_INVALID','趋势查询范围已变化，请刷新');}
 }else{
  // Task-wide counts include quarantined samples. Only valid stored values contribute to the extrema.
  const result=await db.query<TrendSummary>(`SELECT task_id,total::int,valid::int,invalid::int,quarantined::int,
   failed::int,passed::int,unevaluated::int,minimum::text,maximum::text,unit FROM m04.task_statistics
   WHERE factory_id=$1 AND task_id=$2 AND metric_code='WIRE_GAP'`,[actor.factory,task]);
  const row=result.rows[0];
  summary=row?{...row,minimum:row.minimum==null?null:new Decimal(row.minimum).toFixed(10),
   maximum:row.maximum==null?null:new Decimal(row.maximum).toFixed(10)}:null;
  total=summary?.total??0;
  asOf=new Date().toISOString();
 }
 // The first page establishes the upper bound. All following pages are strictly
 // below its last ingest order, so newer receipts stay out until the next poll.
 const {rows}=await db.query(`SELECT r.id,r.ingest_order::text,
  to_char(r.sample_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sample_time,
  ${timestamp('received_at')} AS received_at,r.receipt_status,r.data_status,
  r.position_m::text AS position_m,
  r.raw_payload->'raw'->'data'->>'frame_key' AS frame_key,
  r.raw_payload->'raw'->'data'->>'motion_state' AS motion_state,
  r.raw_payload->'raw'->'data'->>'position_event' AS position_event,
  r.raw_payload->'raw'->'data'->>'meter_state' AS meter_state,
  p.numeric_value::text AS value,p.frame_avg_value::text AS frame_avg_value,p.record_id IS NULL AS missing_projection,
  v.unit,e.quality_result,e.reason_code AS evaluation_reason
  FROM m04.measurement_record r
  JOIN m04.measurement_value v ON v.record_id=r.id AND v.metric_code='WIRE_GAP'
  JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
  LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
  WHERE r.factory_id=$1 AND r.task_id=$2 AND r.ingest_order${params.cursor===undefined?'<=':'<'}$3 AND r.ingest_order>$5
  ORDER BY r.ingest_order DESC LIMIT $4`,[actor.factory,task,after,limit+1,since]);
 requireValue(!rows.some(r=>r.missing_projection)&&(!rows.length||total>0),
  'PROJECTION_NOT_READY','计算结果未就绪，请联系管理员',503);
 const more=rows.length>limit;
 const items=rows.slice(0,limit).map(({missing_projection,...point})=>point);
 let cursor=null;
 if(more){
  const s=Buffer.from(JSON.stringify({filter,after:items.at(-1)!.ingest_order,total,as_of:asOf})).toString('base64url');
  cursor=s+'.'+sign(s);
 }
 return {view:'trend',items,total,has_more:more,next_cursor:cursor,as_of:asOf,...(summary===undefined?{}:{summary})};
}
