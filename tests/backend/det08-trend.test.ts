import assert from 'node:assert/strict';
import test from 'node:test';
import {MeasurementApi} from '../../apps/platform/modules/m04-measurements/api';
import {withMetricScope} from '../../apps/platform/infrastructure/metric-scope';

const actor={kind:'USER',id:'reader',factory:'f1',permissions:['data:read']} as const;
const request={view:'trend',task_id:'task-1',metric_code:'WIRE_GAP',order:'desc',limit:'100',point_limit:'2'};
const sample='2026-12-01T18:01:00.123456Z';
const head=9007199254740995n; // adjacent bigint positions cannot be represented safely by Number
function fixture(empty=false){
 const sqlLog:string[]=[];
 const records=Array.from({length:empty?0:3},(_,index)=>({
  id:'r'+index,ingest_order:String(head-BigInt(index)),sample_time:sample,received_at:sample,
  receipt_status:index===0?'QUARANTINED':'STORED',data_status:index===2?'MISSING':'VALID',
  value:index===2?null:index===0?'99.0000000000':'2.0000000001',unit:'mm',quality_result:index===1?'PASS':'NOT_EVALUATED',
  evaluation_reason:index===1?null:'UNAVAILABLE',missing_projection:false,
 }));
 const summary={task_id:'task-1',total:3,unit:'mm',minimum:'2.0000000001',maximum:'2.0000000001',
  passed:1,failed:0,valid:2,invalid:1,quarantined:1,unevaluated:2};
 const db={query:async(sql:string,p:string[])=>{
  sqlLog.push(sql);
  assert.doesNotMatch(sql,/count\s*\(|raw_payload|evidence|measurement_qualification|NOT EXISTS/i);
  assert.deepEqual(p.slice(0,2),['f1','task-1']);
  if(sql.includes('task_statistics')){
   assert.match(sql,/metric_code\s*=\s*'WIRE_GAP'/);
   assert.doesNotMatch(sql,/all_minimum|all_maximum|measurement_record/);
   for(const field of ['total','passed','failed','valid','invalid','quarantined','unevaluated']){
    assert.ok(sql.includes(field+'::int'),field+' must be returned as a number');
   }
   assert.match(sql,/minimum::text/);
   assert.match(sql,/maximum::text/);
   return {rows:empty?[]:[{...summary}]};
  }
  assert.match(sql,/ORDER BY r\.ingest_order DESC/i);
  assert.match(sql,/e\.version\s*=\s*1/);
  assert.match(sql,/LEFT JOIN m04\.measurement_projection/i);
  assert.match(sql,/LIMIT \$4/);
  assert.match(sql,/r\.ingest_order\s*>\s*\$5/);
  return {rows:records.filter(r=>BigInt(r.ingest_order)<BigInt(p[2])&&BigInt(r.ingest_order)>BigInt(p[4])).slice(0,Number(p[3]))};
 }};
 const api=new MeasurementApi(null!,null!,null!,null!);
 const read=(params:Record<string,string>={},who:unknown=actor)=>api['querySnapshot'](who as never,{...request,...params},db as never) as Promise<any>;
 return {records,read,sqlLog,summary};
}

const previous=process.env.CURSOR_SECRET;
test.before(()=>{process.env.CURSOR_SECRET='det08-unit-tests-only';});
test.after(()=>{if(previous===undefined)delete process.env.CURSOR_SECRET;else process.env.CURSOR_SECRET=previous;});

test('DET08 first page carries stored extrema and pins the total, precision and original judgments',async()=>{
 const {read,sqlLog,records,summary}=fixture();
 const page=await read();
 assert.deepEqual(page.summary,summary);
 assert.equal(page.total,3);
 assert.equal(page.items.length,2);
 assert.deepEqual(page.items[1],{id:'r1',ingest_order:String(head-1n),value:'2.0000000001',unit:'mm',
  receipt_status:'STORED',quality_result:'PASS',evaluation_reason:null,
  received_at:sample,sample_time:sample,data_status:'VALID'});
 assert.equal(page.has_more,true);
 records.unshift({...records[0],id:'later',ingest_order:String(head+1n)});summary.total++;
 const last=await read({cursor:page.next_cursor,point_limit:'5000'});
 assert.equal(last.as_of,page.as_of);
 assert.equal(last.total,3);
 assert.equal(last.summary,undefined);
 assert.equal(last.has_more,false);
 assert.equal(last.next_cursor,null);
 assert.equal(last.items[0].id,'r2');
 assert.equal(last.items[0].value,null);
 assert.equal(last.items[0].data_status,'MISSING');
 assert.equal(sqlLog.filter(s=>s.includes('task_statistics')).length,1);
});

test('DET08 incremental reads use a strict bigint bound and retain task-wide totals without loading older points',async()=>{
 const {read,summary}=fixture();
 const since=String(head-2n);
 const delta=await read({since,point_limit:'1'});
 assert.deepEqual(delta.summary,summary);
 assert.equal(delta.total,3);
 assert.deepEqual(delta.items.map((p:any)=>p.id),['r0']);
 const last=await read({since,cursor:delta.next_cursor});
 assert.deepEqual(last.items.map((p:any)=>p.id),['r1']);
 assert.equal(last.has_more,false);
 const idle=await read({since:String(head)});
 assert.deepEqual(idle.items,[]);
 assert.equal(idle.total,3);
 assert.deepEqual(idle.summary,summary);
 const empty=await fixture(true).read();
 assert.equal(empty.total,0);
 assert.equal(empty.summary,null);
 assert.deepEqual(empty.items,[]);
});

test('DET08 cursor binds since, factory and metric scope, unsafe lower bounds are rejected',async()=>{
 const {read}=fixture();
 const since=String(head-2n);
 const cursor=(await read({since,point_limit:'1'})).next_cursor;
 for(const change of [{since:'-1'},{since:'1e1'},{since:'2.5'},{since:''},{since:'9223372036854775808'},
  {cursor,since:since+'0'},{cursor},{cursor,since:'1'},{cursor,since,task_id:'task-2'}]){
  await assert.rejects(read(change),{status:400});
 }
 await assert.rejects(read({cursor,since},{...actor,factory:'f2'}),{status:400});
 await assert.rejects(withMetricScope(['WIRE_GAP'],()=>read({cursor,since})),{status:400});
});

test('DET08 missing projections cannot be reported as a healthy range',async()=>{
 const {read,records}=fixture();
 records[0].missing_projection=true;
 await assert.rejects(read(),{code:'PROJECTION_NOT_READY'});
 await assert.rejects(read({since:String(head-1n)}),{code:'PROJECTION_NOT_READY'});
});
