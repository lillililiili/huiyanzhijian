import assert from 'node:assert/strict';
import test from 'node:test';
import {MeasurementApi} from '../../apps/platform/modules/m04-measurements/api';
import {withMetricScope} from '../../apps/platform/infrastructure/metric-scope';

const actor={kind:'USER',id:'u',factory:'factory-1',permissions:['data:read']} as const;
const request={view:'trend',order:'desc',task_id:'task-1',metric_code:'WIRE_GAP',point_limit:'2',limit:'100'};
const point=(n:number)=>({id:'p'+n,ingest_order:String(n),sample_time:'2026-12-01T12:00:00.000001Z',
 data_status:n===1?'MISSING':'VALID',value:n===1?null:n===2?'2.6000000000':'2.6000000001',
 quality_result:n===1?'NOT_EVALUATED':n===2?'PASS':'FAIL',receipt_status:'STORED'});
function fixture(count=3,missingProjection=false){
 const queries:string[]=[];
 const db={query:async(sql:string,params:unknown[])=>{
  queries.push(sql);
  assert.doesNotMatch(sql,/count\s*\(|raw_payload|evidence|SELECT \*/i);
  assert.deepEqual(params.slice(0,2),['factory-1','task-1']);
  if(sql.includes('task_statistics'))return {rows:count?[{total:count}]:[]};
  assert.match(sql,/v\.metric_code\s*=\s*'WIRE_GAP'/i);
  assert.match(sql,/e\.version\s*=\s*1/);
  assert.match(sql,/ORDER BY r\.ingest_order DESC/i);
  assert.match(sql,/LIMIT \$4/);
  const after=Number(params[2]),limit=Number(params[3]);
  return {rows:Array.from({length:count},(_,i)=>({...point(count-i),missing_projection:missingProjection}))
   .filter(r=>Number(r.ingest_order)<after).slice(0,limit)};
 }};
 const api=new MeasurementApi(null!,null!,null!,null!);
 const read=(params:Record<string,string>={},who:unknown=actor)=>api['querySnapshot'](who as never,{...request,...params},db as never);
 return {queries,read};
}
test('DET07 trend reads bounded point columns, signs the last position and pins the original total',async t=>{
 const previous=process.env.CURSOR_SECRET;
 process.env.CURSOR_SECRET='test-only-det07';
 t.after(()=>{if(previous===undefined)delete process.env.CURSOR_SECRET;else process.env.CURSOR_SECRET=previous;});
 const {read,queries}=fixture(),first=await read();
 assert.equal(first.total,3);assert.equal(first.has_more,true);
 assert.deepEqual(first.items.map(row=>row.id),['p3','p2']);
 assert.equal(first.items[0].value,'2.6000000001');
 assert.equal(first.items[0].quality_result,'FAIL');
 assert.equal(first.items[1].value,'2.6000000000');
 assert.equal(first.items[1].quality_result,'PASS');
 assert.equal('missing_projection' in first.items[0],false);
 const cursor=first.next_cursor!;
 const last=await read({cursor});
 assert.deepEqual(await read({cursor}),last);
 assert.equal(last.as_of,first.as_of);
 assert.equal(last.total,first.total);assert.equal(last.has_more,false);
 assert.equal(last.items[0].id,'p1');assert.equal(last.items[0].value,null);
 assert.equal(queries.filter(q=>q.includes('task_statistics')).length,1);
 for(const change of [{cursor:cursor+'x'},{cursor,task_id:'task-2'}]){
  await assert.rejects(read(change),{status:400});
 }
 await assert.rejects(read({cursor},{...actor,factory:'factory-2'}),{status:400});
 await assert.rejects(withMetricScope(['WIRE_GAP'],()=>read({cursor})),{status:400});
 const empty=await fixture(0).read();
 assert.equal(empty.total,0);assert.deepEqual(empty.items,[]);
 await assert.rejects(fixture(3,true).read(),{status:503,code:'PROJECTION_NOT_READY'});
});
test('DET07 trend cannot be widened to other metrics, unbounded pages, devices or general filters',async()=>{
 const {queries,read}=fixture();
 for(const change of [{task_id:''},{point_limit:'5001'},{point_limit:'0'},{order:'asc'},{metric_code:'OVALITY'},{quality:'FAIL'},{task_ids:'task-1,task-2'}]){
  await assert.rejects(read(change),{status:400});
 }
 await assert.rejects(read({},{...actor,kind:'DEVICE'}),{status:403});
 await assert.rejects(read({},{...actor,permissions:[]}),{status:403});
 await assert.rejects(withMetricScope(['OVALITY'],()=>read()),{status:403});
 assert.equal(queries.length,0);
});
