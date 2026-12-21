import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {compareAlarmPoints} from '../../apps/platform/modules/m06-quality/reinspection';

const complete={key:0,has_samples:true,ambiguous_position:false,failed:false,
  unusable:false,original_points:3,both_ends:true,missing:false};
test('RP01 running and missing samples cannot be reported as passed',()=>{
  assert.equal(compareAlarmPoints('RUNNING',3,complete).state,'RUNNING');
  assert.equal(compareAlarmPoints('ENDED',3).reason,'POSITION_UNKNOWN');
  assert.equal(compareAlarmPoints('ENDED',3,{...complete,has_samples:false}).reason,'NO_DATA');
});
test('RP01 endpoints alone or an ambiguous segment cannot establish a match',()=>{
  assert.equal(compareAlarmPoints('ENDED',3,{...complete,missing:true}).reason,'RANGE_NOT_COVERED');
  assert.equal(compareAlarmPoints('ENDED',3,{...complete,both_ends:false}).reason,'RANGE_NOT_COVERED');
  assert.equal(compareAlarmPoints('ENDED',3,{...complete,ambiguous_position:true}).reason,'POSITION_UNKNOWN');
  assert.equal(compareAlarmPoints('ENDED',3,{...complete,unusable:true}).reason,'INVALID_DATA');
  assert.equal(compareAlarmPoints('ENDED',4,complete).state,'INCOMPLETE');
  assert.equal(compareAlarmPoints('ENDED',3,complete).state,'PASSED');
});
test('RP01 a failing point in the previous range takes priority over matching points',()=>{
  assert.equal(compareAlarmPoints('ENDED',3,{...complete,failed:true}).state,'FAILED');
});

// Only a dedicated, migrated, SIMULATED lab may switch the test device.
const url=process.env.RP01_DATABASE_URL;
test('RP01 same order, multiple physical runs, unchanged measurements and human closure',
 {skip:!url&&'RP01_DATABASE_URL not set',timeout:60000},async()=>{
  assert.match(new URL(url!).pathname,/^\/hy_(?:det07|rp01)_(lab|test)_rp01_\w+$/);
  process.env.DATABASE_URL=url;
  const {pool}=await import('../../apps/platform/infrastructure/db');
  const {IdentityApi}=await import('../../apps/platform/modules/m00-identity/api');
  const {CatalogApi}=await import('../../apps/platform/modules/m01-catalog/api');
  const {RuleApi}=await import('../../apps/platform/modules/m03-rules/api');
  const {TaskApi}=await import('../../apps/platform/modules/m02-tasks/api');
  const {OdmAutoBinding}=await import('../../apps/platform/modules/m02-tasks/odm-auto');
  const {MeasurementApi}=await import('../../apps/platform/modules/m04-measurements/api');
  const {AlarmService}=await import('../../apps/platform/modules/m05-alarms/service');
  const {alarmReinspections}=await import('../../apps/platform/modules/m05-alarms/reinspection');
  const {GAP,mapRecord,testConfig}=require('../../adapters/inspur/http/contract.cjs');
  const identity=new IdentityApi(),catalog=new CatalogApi(),rules=new RuleApi();
  const tasks=new TaskApi(identity,catalog,rules),odm=new OdmAutoBinding(tasks,identity,catalog,rules);
  const measurements=new MeasurementApi(identity,catalog,tasks,rules),alarms=new AlarmService();
  const factory='factory-local',device='HY-JX-01',connection_id=randomUUID();
  const ctx={actor:{id:'rp01-test',kind:'DEVICE' as const,factory,permissions:['device:ingest'],devices:[device],environment:'SIMULATED'},requestId:randomUUID()};
  const user={id:'rp01-user',kind:'USER' as const,factory,permissions:['alarms:read','alarms:write'],devices:[],environment:'SIMULATED'};
  const start=Date.now()-30000,stamp=(i:number)=>new Date(start+i*1000).toISOString();
  const order='RP01-'+start;
  const bind=(line_id:string,i:number)=>odm.bind(ctx,device,{connection_id,line_id,first_sample_time:stamp(i),process_width_mm:'4'});
  const points=async(run:any,i:number,rows:[number|null,number|null][])=>{
    const records=rows.map(([seat,buildWidth],k)=>mapRecord({
      id:randomUUID(),lineId:order,dataCreateTime:String(start+i*1000+k),dataType:'GAP',
      processWidth:4,seat,buildWidth,coreSpeed:15
    },{...run,metric:GAP,lineId:order,capture_sequence:String(k+1)},testConfig(GAP)));
    const b={batch_id:randomUUID(),schema_version:'1.0',sent_at:new Date().toISOString(),records};
    const result=await measurements.ingest({...ctx,requestId:randomUUID()},b);
    assert.equal(result.counts.stored,records.length,JSON.stringify(result.items));
    await alarms.aggregateFailMeasurements(user,run.task_id);
  };
  const next=(i:number)=>bind(order+'-switch',i);
  try {
    const first=await bind(order,0);
    await points(first,0,[[10,5],[11,4.001],[12,6]]);
    assert.equal((await bind(order,1)).task_id,first.task_id);
    const original=(await alarms.list(user,{task_id:first.task_id})).items[0];
    assert.equal(original.sample_count,3);
    const detail=()=>alarms.detail(user,original.id);
    const originalSamples=async()=> (await pool.query(`SELECT r.id,r.payload_hash,e.quality_result,r.task_id
      FROM m04.measurement_record r JOIN m04.measurement_evaluation e ON e.record_id=r.id
      WHERE task_id=$1 ORDER BY r.id`,[first.task_id])).rows;
    const before=await originalSamples();
    assert.equal(before.length,3);
    await next(2);
    assert.equal((await detail()).reinspection,undefined,'another order must not affect this one');
    const partial=await bind(order,3);
    assert.notEqual(partial.task_id,first.task_id);
    assert.equal((await detail()).reinspection.state,'RUNNING');
    await points(partial,3,[[10,3],[12,3]]);
    await next(4);
    assert.equal((await detail()).reinspection.reason,'RANGE_NOT_COVERED');
    const bad=await bind(order,5);
    await points(bad,5,[[10,2],[11,4.0001],[12,3]]);
    await next(6);
    assert.equal((await detail()).reinspection.state,'FAILED');
    const uncertain=await bind(order,7);
    await points(uncertain,7,[[10,3],[11,null],[12,3]]);
    await next(8);
    assert.equal((await detail()).reinspection.reason,'INVALID_DATA');
    const unknown=await bind(order,9);
    await points(unknown,9,[[10,3],[11,3],[12,3],[null,2]]);
    await next(10);
    assert.equal((await detail()).reinspection.reason,'POSITION_UNKNOWN');
    const good=await bind(order,11);
    await points(good,11,[[10,3],[11,4],[12,2]]);
    assert.equal((await detail()).reinspection.state,'RUNNING');
    await next(12);
    const after=await detail();
    assert.equal(after.handling_state,'PENDING');
    assert.equal(after.reinspection.state,'PASSED');
    assert.deepEqual(after.reinspection_history.map((v:any)=>v.round),[2,3,4,5,6]);
    assert.deepEqual((await alarms.list(user,{task_id:first.task_id})).items[0].reinspection,after.reinspection);
    for(const k of ['spool_id','work_order_id','device_id','metric_code']) {
      assert.equal((await alarmReinspections(pool,factory,[{...original,[k]:'different'}])).size,0,k);
    }
    assert.equal((await alarmReinspections(pool,'other-factory',[original])).size,0);
    await alarms.acknowledge(user,original.id,randomUUID());
    assert.equal((await detail()).handling_state,'PROCESSING');
    await alarms.handle(user,original.id,{disposition:'REWORK'},randomUUID(),String((await detail()).version));
    await bind(order,13);
    const closed=await detail();
    assert.equal(closed.handling_state,'REVIEWED');
    assert.deepEqual(closed.reinspection_history,after.reinspection_history,'closed progress must stay frozen');
    assert.deepEqual(await originalSamples(),before);
    assert.deepEqual(closed.trigger_snapshot,after.trigger_snapshot);
    await next(14);
    assert.equal((await alarms.list(user,{task_id:bad.task_id})).items[0].reinspection.reason,'NO_DATA');
    const last=await bind(order,15);
    await points(last,15,[[10,3],[11,2],[12,2]]);
    await next(16);
    const reads=await Promise.all(Array.from({length:12},()=>alarms.list(user,{task_id:bad.task_id})));
    assert.ok(reads.every(v=>v.items[0].reinspection.state==='PASSED'));
    assert.equal((await detail()).reinspection.round,6);
  } finally { await pool.end(); }
});
