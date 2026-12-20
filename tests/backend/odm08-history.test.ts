import assert from 'node:assert/strict';
import test from 'node:test';
import {MeasurementApi} from '../../apps/platform/modules/m04-measurements/api';
import {withMetricScope} from '../../apps/platform/infrastructure/metric-scope';
import {ipRateBucket} from '../../apps/platform/infrastructure/device-rate';

process.env.CURSOR_SECRET??='odm08-test-only';
const actor:any={factory:'factory',id:'viewer',kind:'USER',permissions:['data:read']};
const task={task_id:'task',order:'desc',limit:'1'};
const api=new MeasurementApi(null!,null!,{associationRevision:async()=>0,businessContexts:async()=>[]} as any,null!);
function fixture(){
 const log:string[]=[],bindings:any[][]=[];
 const db:any={query:async(sql:string,args:any[]=[])=>{
  log.push(sql);bindings.push(args);
  if(sql.includes('MAX(ingest_order)'))return {rows:[{upper:'2',inflight:['1234']}]};
  if(sql.includes('task_statistics'))return {rows:[{total:2,failed:2,passed:0,unevaluated:0,metric_code:'WIRE_GAP'}]};
  if(sql.includes('count(*)'))return {rows:[{total:2}]};
  if(sql.includes('SELECT r.id,r.task_id')){
   const rows=['2','1'].filter(id=>Number(id)<Number(args.at(-2))).map(id=>({id,raw_payload:{},ingest_order:id}));
   return {rows};
  }
  if(sql.includes('measurement_projection'))return {rows:args[1].map((record_id:string)=>({record_id,numeric_value:'2'}))};
  return {rows:[]};
 }};
 const read=(params:Record<string,string>={},scope?:any)=>api['querySnapshot'](actor,{...task,...params},db,scope) as Promise<any>;
 return {read,log,db,bindings};
}
test('ODM08 an earlier order committed after page one stays outside that signed snapshot',async()=>{
 const {read,log,bindings}=fixture();
 const first=await read();
 const watermark=log.find(sql=>sql.includes('MAX(ingest_order)'))!;
 assert.match(watermark,/pg_snapshot_xip/);
 await read({cursor:first.next_cursor,limit:'100'});
 const page=log.findLastIndex(sql=>sql.includes('SELECT r.id,r.task_id'));
 assert.match(log[page],/r\.xmin\s*<>\s*ALL/i);
 assert.deepEqual(bindings[page].at(-3),['1234']);
});
test('ODM08 task history uses its summary and signs the original total for all pages',async()=>{
 const {read,log}=fixture();
 await withMetricScope(['WIRE_GAP'],async()=>{
  const first=await read();
  assert.equal(first.total,2);
  assert.ok(log.some(sql=>sql.includes('task_statistics')));
  assert.ok(log.every(sql=>!sql.includes('count(*)')));
  log.length=0;
  const next=await read({cursor:first.next_cursor,limit:'100',export:'1'});
  assert.equal(next.total,2);assert.equal(next.items[0].id,'1');assert.equal(next.as_of,first.as_of);
  assert.ok(log.every(sql=>!sql.includes('count(*)')&&!sql.includes('task_statistics')));
  await assert.rejects(read({cursor:first.next_cursor,quality:'FAIL'}));
  await assert.rejects(read({cursor:first.next_cursor+'.extra'}));
 });
});
test('ODM08 time-bounded pages count the filter once, even during export',async()=>{
 const {read,log}=fixture();
 const q={from:'2026-12-16T12:00:00+08:00',quality:'FAIL'};
 const first=await read(q);
 await read({...q,cursor:first.next_cursor,limit:'100'});
 assert.equal(log.filter(sql=>sql.includes('count(*)')).length,1);
});
test('ODM08 an event filter must be resolved in the same snapshot and cannot silently broaden',async()=>{
 const {read,db}=fixture();
 const q={alarm_id:'ALR-1',quality:'FAIL'};
 await assert.rejects(read(q));
 await assert.rejects(read({...q,alarm_id:''}));
 await assert.rejects(read(q,async()=>({task_id:'other',record_ids:['1']})));
 const scope=async(tx:any,user:any,id:string)=>{
  assert.equal(tx,db);assert.equal(user,actor);assert.equal(id,q.alarm_id);
  return {task_id:'task',record_ids:['1','2']};
 };
 const first=await read(q,scope);
 await assert.rejects(read({cursor:first.next_cursor,quality:'FAIL'}));
 await assert.rejects(read({...q,cursor:first.next_cursor},async()=>({task_id:'task',record_ids:['1']})));
});
test('ODM08 export pagination and device calls have independent bounded IP quotas',()=>{
 const path='/api/v1/measurements';
 const user=ipRateBucket('a','GET',path,undefined,false);
 const device=ipRateBucket('a','POST',path+':ingest',undefined,true);
 const download=ipRateBucket('a','GET',path,'1',false);
 assert.equal(new Set([user,device,download]).size,3);
 assert.equal(ipRateBucket('a','GET',path,'attacker',false),user);
 assert.equal(ipRateBucket('a','POST','/api/v1/auth/login','1',false),user);
 assert.equal(ipRateBucket('a','GET','/api/v1/tasks','1',false),user);
 assert.notEqual(ipRateBucket('b','GET',path,'1',false),download);
});
