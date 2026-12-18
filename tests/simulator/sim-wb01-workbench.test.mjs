import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';

process.env.CONTRACT_ROOT=resolve('contracts');
process.env.INSPUR_ADAPTER_ROOT=resolve('adapters/inspur/http');

const require=createRequire(import.meta.url);
const {Queue}=require('../../tools/simulator/dist/queue.js');
const {DeviceClient}=require('../../tools/simulator/dist/client.js');
const {WorkbenchManager}=require('../../tools/simulator/dist/workbench.js');
const {validId}=require('../../tools/simulator/dist/web-manager.js');
const {vendorContract,vendorQuery,vendorMetric,vendorPictureRoute,readVendorPicture,prepareVendorSample}=require('../../tools/simulator/dist/vendor-http.js');
const {AutoCollector}=require('../../adapters/inspur/http/auto-collector.cjs');
const {DatabaseSync}=require('node:sqlite');
const LONG_DEV_ID='HY-JX-LONG-'+'A'.repeat(109); // 120 chars (>90 chars, within 128-char Id contract)

function evaluateIngestedRecord(rec){
 const v=rec.values?.[0];
 if(!v||v.data_status!=='VALID'||v.value===null||v.value===''){
  return {
   quality_result:'NOT_EVALUATED',
   evaluation_reason:v?.data_status==='MISSING'?'DATA_MISSING':'DATA_INVALID',
  };
 }
 if(v.metric_code==='WIRE_GAP'&&rec.raw?.data&&Object.prototype.hasOwnProperty.call(rec.raw.data,'process_width')){
  const pw=rec.raw.data.process_width;
  if(pw===null||pw===undefined||pw===''){
   return {quality_result:'NOT_EVALUATED',evaluation_reason:'DEVICE_PROCESS_WIDTH_MISSING'};
  }
  return Number(v.value)<=Number(pw)
   ?{quality_result:'PASS',evaluation_reason:null}
   :{quality_result:'FAIL',evaluation_reason:'ABOVE_UPPER'};
 }
 if(rec.task_id==='task-unmatched-99'){
  return {quality_result:'NOT_EVALUATED',evaluation_reason:'DEVICE_PROCESS_WIDTH_MISSING'};
 }
 if(v.metric_code==='OVALITY'&&v.method_id==='roundness-min-max.v1'){
  return Number(v.value)>=0.92
   ?{quality_result:'PASS',evaluation_reason:null}
   :{quality_result:'FAIL',evaluation_reason:'BELOW_LOWER'};
 }
 return Number(v.value)<=3.0
  ?{quality_result:'PASS',evaluation_reason:null}
  :{quality_result:'FAIL',evaluation_reason:'ABOVE_UPPER'};
}

function startMockServers(getDb){
 const vendorToken='wb-test-vendor-token-123456';
 const deviceToken='wb-test-device-token-123456';
 const state={
  authorizedDevices:['HY-JX-01','HY-DG-01','HY-BY-01'],
  evaluationsEnabled:true,
  dispatches:new Map([
   ['SIM-EXT-SYNC-001',{line_id:'SIM-EXT-SYNC-001',work_order_code:'WO-EXT-01',spool_code:'P-EXT',specification_code:'SP110-800',cable_model:'YJLW03-64/110kV-1×800',planned_length_m:'600',real_protected:false}],
  ]),
  simOwners:new Map(), // line_id -> { op, updated_at }
  upsertCalls:[],
  ingested:new Map(), // source_id -> record
  evidenceUploads:[],
  autoBinds:[],
  profileOffline:false,
  acks:[],
  edgeReachable:true,
  edgeState:{
   state:'RUNNING',
   run:{
    id:'edge-run-01',
    taskId:'task-ova-01',
    bindingId:'bind-ova-01',
    order:{code:'WO-OVA-01',spool:'P-OVA-01',taskCode:'202612110088'},
    config:{deviceId:'HY-BY-01',sync:{distanceMm:250,revision:'rev-2'}},
   },
  },
  edgeAccepted:[],
  edgeAcceptBatches:[],
  edgeAcceptCallCount:0,
  edgeCenterConfirmed:false,
  edgeConfirmedIds:null,
  poisonRecordIds:new Set(),
  meterInvalidRecordIds:new Set(),
  transientBboltFailOnce:false,
  onVendorPictureRead:null,
  onEvidenceUpload:null,
  byAssignment:{
   bindingId:'bind-ova-01',
   bindingVersion:'1',
   taskId:'task-ova-01',
  },
 };

 const vendorServer=createServer(async(req,res)=>{
  const url=new URL(req.url||'/','http://127.0.0.1');
  const picId=vendorPictureRoute(url.pathname);
  if(picId&&req.method==='GET'){
   if(req.headers.authorization!=='Bearer '+vendorToken){res.writeHead(401);res.end();return;}
   const png=readVendorPicture(getDb(),picId);
   if(!png){res.writeHead(404);res.end();return;}
   if(typeof state.onVendorPictureRead==='function')state.onVendorPictureRead(picId);
   res.writeHead(200,{'Content-Type':'image/png','Content-Length':String(png.length)});
   res.end(png);
   return;
  }
  const metric=vendorMetric(url.pathname);
  if(metric&&req.method==='POST'){
   if(req.headers.authorization!=='Bearer '+vendorToken){res.writeHead(401);res.end();return;}
   const device=req.headers['x-sim-device-id'];
   // Enforce exact production web-server.ts:58 validId(device) check so >90..128 char device IDs traverse real validation!
   if(typeof device!=='string'||!validId(device)){res.writeHead(400);res.end(JSON.stringify({code:400,msg:'DEVICE_REQUIRED'}));return;}
   let body='';for await(const chunk of req)body+=chunk;
   const poolOnly=req.headers['x-sim-vendor-source']==='pool';
   const out=vendorQuery(getDb(),metric,device,JSON.parse(body),poolOnly);
   res.writeHead(200,{'Content-Type':'application/json'});
   res.end(JSON.stringify(out));
   return;
  }
  res.writeHead(404);res.end();
 });

 const edgeServer=createServer(async(req,res)=>{
  if(!state.edgeReachable){req.socket.destroy();return;}
  const url=new URL(req.url||'/','http://127.0.0.1');
  const send=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
  if(url.pathname==='/edge/v1/scanner-state'&&req.method==='GET'){
   send(200,state.edgeState);
   return;
  }
  if(url.pathname==='/edge/v1/measurements:accept'&&req.method==='POST'){
   state.edgeAcceptCallCount++;
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   if(state.transientBboltFailOnce){
    state.transientBboltFailOnce=false;
    send(400,{error:'write /data/edge.db: input/output error'});
    return;
   }
   const bindingKeys=new Set(b.records.map(r=>`${r.task_id}|${r.binding_id}|${r.binding_version}|${r.capture_session_id}`));
   if(bindingKeys.size>1){
    send(400,{error:'single batch cannot span multiple bindings'});
    return;
   }
   if(b.records.some(r=>state.poisonRecordIds.has(r.record_id))){
    send(400,{error:'旧任务仅接收切换前已采样的迟到记录'});
    return;
   }
   if(b.records.some(r=>state.meterInvalidRecordIds.has(r.record_id))){
    send(400,{error:'模拟计米器需要有效整数毫秒、毫米间距、版本及对应采样时间'});
    return;
   }
   state.edgeAcceptBatches.push(b.records.map(r=>r.record_id));
   state.edgeAccepted.push(...b.records);
   send(200,{
    schema_version:'edge-local.1',
    batch_id:b.batch_id,
    items:b.records.map((r,i)=>({
     status:'LOCAL_DURABLE',
     source_id:r.record_id,
     device_id:r.device_id,
     sample_id:100+i,
    })),
   });
   return;
  }
  if(url.pathname==='/edge/v1/measurement-receipts'&&req.method==='POST'){
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   send(200,{
    schema_version:'edge-receipts.1',
    items:b.records.map(r=>{
     const confirmedForRow=state.edgeConfirmedIds?state.edgeConfirmedIds.has(r.record_id):state.edgeCenterConfirmed;
     if(!confirmedForRow){
      return {source_id:r.record_id,device_id:r.device_id,local_durable:true,receipt:null};
     }
     const found=state.edgeAccepted.find(x=>x.record_id===r.record_id);
     if(found)state.ingested.set(found.record_id,found);
     return {
      source_id:r.record_id,
      device_id:r.device_id,
      local_durable:true,
      receipt:{
       input_index:0,
       source_id:r.record_id,
       receipt_status:'STORED',
       stored_id:'stored-edge-'+r.record_id.slice(-12),
       initial_status:'STORED',
       first_received_at:new Date().toISOString(),
       error_code:null,
       retryable:false,
       retry_after_ms:null,
       field_errors:[],
      },
     };
    }),
   });
   return;
  }
  send(404,{error:'not_found'});
 });

 const platformServer=createServer(async(req,res)=>{
  const url=new URL(req.url||'/','http://127.0.0.1');
  const send=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
  if(req.headers.authorization!=='Bearer '+deviceToken){send(401,{code:'AUTH_REQUIRED',message:'unauthorized'});return;}

  if(url.pathname==='/api/v1/ingestion/profile'&&req.method==='GET'){
   if(state.profileOffline){send(503,{code:'UNAVAILABLE',message:'down'});return;}
   const allDevs=[
    {device_id:'HY-JX-01',metric_codes:['WIRE_GAP'],raw_schema_versions:['inspur-gap-http.v1','wire-gap-sim.v1'],source_identification:'SAMPLE_ID',position_supported:true,image_supported:true,source_alarm_supported:false,offline_replay_supported:true},
    {device_id:'HY:JX:01',metric_codes:['WIRE_GAP'],raw_schema_versions:['inspur-gap-http.v1','wire-gap-sim.v1'],source_identification:'SAMPLE_ID',position_supported:true,image_supported:true,source_alarm_supported:false,offline_replay_supported:true},
    {device_id:'HY_JX_01',metric_codes:['WIRE_GAP'],raw_schema_versions:['inspur-gap-http.v1','wire-gap-sim.v1'],source_identification:'SAMPLE_ID',position_supported:true,image_supported:true,source_alarm_supported:false,offline_replay_supported:true},
    {device_id:LONG_DEV_ID,metric_codes:['WIRE_GAP'],raw_schema_versions:['inspur-gap-http.v1','wire-gap-sim.v1'],source_identification:'SAMPLE_ID',position_supported:true,image_supported:true,source_alarm_supported:false,offline_replay_supported:true},
    {device_id:'HY-DG-01',metric_codes:['SHIELD_OVERLAP_RATE'],raw_schema_versions:['inspur-overlap-http.v1'],source_identification:'SAMPLE_ID',position_supported:true,image_supported:true,source_alarm_supported:false,offline_replay_supported:true},
    {device_id:'HY-BY-01',metric_codes:['OVALITY'],raw_schema_versions:['diameter-aux-sim.v1'],source_identification:'SAMPLE_ID',position_supported:true,image_supported:false,source_alarm_supported:false,offline_replay_supported:true},
   ];
   send(200,{
    code:'OK',message:'ok',request_id:'req-prof',
    data:{
     schema_versions:['1.0'],
     server_time:new Date().toISOString(),
     factory_id:'factory-local',
     data_environment:'SIMULATED',
     devices:allDevs.filter(d=>state.authorizedDevices.includes(d.device_id)),
     limits:{measurements_per_batch:500,alarms_per_batch:100,json_body_bytes:1048576,evidence_bytes:8388608,heartbeat_interval_seconds:10,offline_after_seconds:30,heartbeat_max_age_seconds:15,clock_skew_seconds:5},
     rate_limit_policy_id:'b1-device-120-per-minute',
     retention_policy_id:'b1-no-auto-purge',
    },
   });
   return;
  }

  if(url.pathname==='/api/v1/devices/HY-BY-01/assignment'&&req.method==='GET'){
   const body={
    binding_id:state.byAssignment.bindingId,
    binding_version:state.byAssignment.bindingVersion,
    task_id:state.byAssignment.taskId,
    task_version:'1',
    task_state:'RUNNING',
    factory_id:'factory-local',
    spool_id:'sp-ova-01',
    process_id:'proc-by',
    specification_id:'SP110-800',
    metric_code:'OVALITY',
    unit:'1',
    recipe_version_id:'BY-V2.0',
    evaluation_policy:'EVALUATE_APPROVED',
    rule_snapshot:{
     schema_version:'rule-snapshot.v1',
     method_id:'roundness-min-max.v1',
     method_version:'1',
     approval_state:'APPROVED',
     comparison:{operator:'GE',lower:'0.92',upper:null},
     parameters:{unit:'1'},
    },
   };
   const canon=v=>Array.isArray(v)?v.map(canon):(v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v);
   const snapshot_hash=createHash('sha256').update(JSON.stringify(canon(body))).digest('hex');
   send(200,{code:'OK',message:'ok',request_id:'req-assign',data:{device_id:'HY-BY-01',server_time:new Date().toISOString(),assignment:{...body,snapshot_hash}}});
   return;
  }

  if(url.pathname==='/api/v1/device-sessions'&&req.method==='POST'){
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw||'{}');
   send(200,{code:'OK',message:'ok',request_id:'req-sess',data:{connection_id:'conn-wb-01',device_id:b.device_id||'HY-JX-01',client_session_id:b.client_session_id||'sess-1',active:true,server_time:new Date().toISOString()}});
   return;
  }

  const ackMatch=url.pathname.match(/^\/api\/v1\/devices\/([^/]+)\/assignment-acks$/);
  if(ackMatch&&req.method==='POST'){
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   state.acks.push({device_id:ackMatch[1],...b});
   send(200,{
    code:'OK',
    message:'ok',
    request_id:'req-ack',
    data:{
     ack_id:b.ack_id,
     binding_id:b.binding_id,
     binding_version:String(b.binding_version),
     result:b.result,
     recorded_at:new Date().toISOString(),
     duplicate:false,
    },
   });
   return;
  }

  if(url.pathname==='/api/v1/device-status:heartbeat'&&req.method==='POST'){
   send(200,{code:'OK',message:'ok',request_id:'req-hb',data:{accepted:true,reason_code:null,server_time:new Date().toISOString(),online_until:new Date(Date.now()+30000).toISOString()}});
   return;
  }

  if(url.pathname==='/api/v1/simulator/dispatch-orders'&&req.method==='GET'){
   const visibleOrders=[...state.dispatches.values()].filter(o=>state.simOwners.has(o.line_id));
   send(200,{
    code:'OK',message:'ok',request_id:'req-disp-get',
    data:{
     dispatch_table_ready:true,
     factory_id:'factory-local',
     total_orders:visibleOrders.length,
     truncated:false,
     devices:[
      {id:'HY-JX-01',code:'HY-JX-01',name:'铜丝间隙检测仪',model:'WIE-TS-3220',metric_code:'WIRE_GAP',process_id:'proc-jx',enabled:true},
      {id:'HY-DG-01',code:'HY-DG-01',name:'铜带搭盖率检测仪',model:'WIE-TS-3210',metric_code:'SHIELD_OVERLAP_RATE',process_id:'proc-dg',enabled:true},
      {id:'HY-BY-01',code:'HY-BY-01',name:'双轴激光测径仪',model:'Opmac-170AL2-2D',metric_code:'OVALITY',process_id:'proc-by',enabled:true},
     ].filter(d=>state.authorizedDevices.includes(d.id)),
     specifications:[{id:'SP110-800',code:'SP110-800',name:'110kV 1×800mm²',voltage_kv:'110',conductor_area_mm2:'800',core_count:1,applicable_metrics:['WIRE_GAP'],rules_by_metric:{WIRE_GAP:'≤ 3 mm'}}],
     orders:visibleOrders.map(o=>({
      ...o,
      simulator_owned:true,
      matches:[{
       device_id:'HY-JX-01',
       metric_code:'WIRE_GAP',
       status:o.specification_code==='SP110-800'?'MATCHED':'UNMATCHED',
       specification_id:o.specification_code==='SP110-800'?'SP110-800':null,
       specification_code:o.specification_code==='SP110-800'?'SP110-800':null,
       specification_name:o.specification_code==='SP110-800'?'110kV 1×800mm²':null,
       predicted_rule_summary:o.specification_code==='SP110-800'?'≤ 3 mm':null,
       frozen_rule_summary:null,
       rule_source:'PREDICTED',
       rule_summary:o.specification_code==='SP110-800'?'≤ 3 mm':null,
      }],
      tasks:[],
     })),
     unbound_auto_tasks:[],
     as_of:new Date().toISOString(),
    },
   });
   return;
  }

  if(url.pathname==='/api/v1/simulator/dispatch-orders'&&req.method==='POST'){
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   state.upsertCalls.push(b);
   assert.equal(b.allow_overwrite,undefined,'client must never send allow_overwrite');
   const mode=b.mode||'create';
   const existing=state.dispatches.get(b.line_id);
   const own=state.simOwners.get(b.line_id);
   if(mode==='create'){
    if(existing){
     send(409,{code:'DISPATCH_ALREADY_EXISTS',message:'该任务单号已存在，请更换单号或在列表中点击编辑'});
     return;
    }
    const now=new Date().toISOString();
    const saved={...b,real_protected:false,simulator_owned:true,updated_at:now};
    state.dispatches.set(b.line_id,saved);
    state.simOwners.set(b.line_id,{op:'CREATE',updated_at:now});
    send(200,{code:'OK',message:'ok',request_id:'req-disp-post',data:saved});
    return;
   }
   if(mode==='seed'){
    if(!existing){
     const now=new Date().toISOString();
     const saved={...b,real_protected:false,simulator_owned:true,updated_at:now};
     state.dispatches.set(b.line_id,saved);
     state.simOwners.set(b.line_id,{op:'SEED',updated_at:now});
     send(200,{code:'OK',message:'ok',request_id:'req-disp-seed',data:saved});
     return;
    }
    if(!own){
     send(200,{code:'OK',message:'ok',request_id:'req-disp-seed-skip',data:{line_id:b.line_id,simulator_owned:false,skipped_external:true}});
     return;
    }
    if(own.op!=='SEED'){
     send(200,{code:'OK',message:'ok',request_id:'req-disp-seed-keep',data:{...existing,simulator_owned:true,preserved_user_edit:true}});
     return;
    }
   }
   if(!existing){
    send(404,{code:'DISPATCH_NOT_FOUND',message:'该模拟任务单不存在'});
    return;
   }
   if(!own||own.updated_at!==existing.updated_at){
    send(403,{code:'EXTERNAL_DISPATCH_READONLY',message:'仅允许修改本工厂模拟环境创建的任务单，禁止覆盖外部同步单据'});
    return;
   }
   const now=new Date().toISOString();
   const saved={...b,real_protected:false,simulator_owned:true,updated_at:now};
   state.dispatches.set(b.line_id,saved);
   state.simOwners.set(b.line_id,{op:mode==='seed'?'SEED':'UPDATE',updated_at:now});
   send(200,{code:'OK',message:'ok',request_id:'req-disp-upd',data:saved});
   return;
  }

  if(url.pathname==='/api/v1/simulator/dispatch-orders:delete'&&req.method==='POST'){
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   const existing=state.dispatches.get(b.line_id);
   const own=state.simOwners.get(b.line_id);
   if(existing&&(!own||own.updated_at!==existing.updated_at)){
    send(403,{code:'EXTERNAL_DISPATCH_READONLY',message:'仅允许删除本工厂模拟环境创建的任务单，禁止删除外部同步单据'});
    return;
   }
   const existed=state.dispatches.delete(b.line_id);
   state.simOwners.delete(b.line_id);
   send(200,{code:'OK',message:'ok',request_id:'req-disp-del',data:{deleted:existed,line_id:b.line_id}});
   return;
  }

  if((url.pathname==='/api/v1/simulator/measurement-evaluations'||url.pathname==='/api/v1/measurements:evaluations')&&req.method==='POST'){
   if(!state.evaluationsEnabled){
    send(503,{code:'TEMP_UNAVAILABLE',message:'temporary delay'});
    return;
   }
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   const items=b.source_ids.map(id=>{
    const rec=state.ingested.get(id);
    if(!rec)return {found:false,source_id:id};
    const ev=evaluateIngestedRecord(rec);
    return {
     found:true,
     source_id:id,
     stored_id:'stored-'+id.slice(0,24),
     task_id:rec.task_id,
     receipt_status:'STORED',
     data_status:rec.data_status,
     isolation_reason:null,
     quality_result:ev.quality_result,
     evaluation_reason:ev.evaluation_reason,
     eligibility:'EFFECTIVE',
     evaluated_value:rec.values?.[0]?.value??null,
     sheath_result:null,
    };
   });
   send(200,{code:'OK',message:'ok',request_id:'req-eval',data:{device_id:b.device_id,as_of:new Date().toISOString(),items}});
   return;
  }

  const bindMatch=url.pathname.match(/^\/api\/v1\/devices\/([^/]+)\/odm-auto-bind$/);
  if(bindMatch&&req.method==='POST'){
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   state.autoBinds.push(b);
   const disp=state.dispatches.get(b.line_id);
   const pw=b.process_width_mm!==undefined&&b.process_width_mm!==null&&String(b.process_width_mm).trim()!==''
    ?String(b.process_width_mm).trim()
    :null;
   const hasRule=Boolean(pw||(disp&&disp.specification_code==='SP110-800'));
   const upperBound=pw||'3';
   send(200,{
    code:'OK',message:'ok',request_id:'req-bind',
    data:{
     reused:false,
     device_id:decodeURIComponent(bindMatch[1]),
     line_id:b.line_id,
     data_environment:'SIMULATED',
     metric_code:'WIRE_GAP',
     task_id:hasRule?'task-matched-01':'task-unmatched-99',
     task_code:hasRule?'202612110001':'202612110099',
     work_order_id:'wo-1',
     external_code:disp?.work_order_code||b.line_id,
     spool_id:'sp-1',
     spool_code:disp?.spool_code||b.line_id,
     binding_id:hasRule?'bind-matched-01':'bind-unmatched-99',
     binding_version:'1',
     snapshot_hash:'a'.repeat(64),
     recipe_version_id:null,
     method_id:'device-process-width',
     rule_snapshot:{
      schema_version:'rule-snapshot.v1',
      method_id:'device-process-width',
      method_version:'1',
      approval_state:'TEST_ONLY',
      comparison:hasRule?{operator:'LE',lower:null,upper:upperBound}:null,
      parameters:{unit:'mm',source:'DEVICE_PROCESS_WIDTH'},
     },
     capture_session_id:hasRule?'cap-matched-01':'cap-unmatched-99',
     effective_at:new Date(Date.now()-60000).toISOString(),
     next_capture_sequence:'1',
     ended_task_id:null,
    },
   });
   return;
  }

  if(url.pathname==='/api/v1/measurements:ingest'&&req.method==='POST'){
   let raw='';for await(const c of req)raw+=c;
   const b=JSON.parse(raw);
   for(const r of b.records)state.ingested.set(r.record_id,r);
   const items=b.records.map((r,idx)=>({
    input_index:idx,
    source_id:r.record_id,
    receipt_status:'STORED',
    stored_id:'stored-'+r.record_id.slice(0,24),
    initial_status:'STORED',
    first_received_at:new Date().toISOString(),
    error_code:null,
    retryable:false,
    retry_after_ms:null,
    field_errors:[],
   }));
   send(200,{
    code:'OK',message:'ok',request_id:'req-ingest',
    data:{schema_version:'1.0',batch_id:b.batch_id,counts:{total:items.length,stored:items.length,duplicate:0,quarantined:0,rejected:0},items},
   });
   return;
  }

  if((url.pathname==='/api/v1/evidence'||url.pathname==='/api/v1/device-evidence')&&req.method==='POST'){
   const chunks=[];for await(const c of req)chunks.push(Buffer.from(c));
   const buf=Buffer.concat(chunks);
   state.evidenceUploads.push({bytes:buf.length,rawPreview:buf.subarray(0,512).toString('utf8')});
   if(typeof state.onEvidenceUpload==='function')state.onEvidenceUpload(state.evidenceUploads.length);
   send(200,{code:'OK',message:'ok',request_id:'req-ev',data:{evidence_id:'ev-'+state.evidenceUploads.length,status:'AVAILABLE'}});
   return;
  }

  send(404,{code:'NOT_FOUND',message:url.pathname});
 });

 return {vendorServer,platformServer,edgeServer,vendorToken,deviceToken,state};
}

test('SIM-WB01 workbench: server-side ownership, real HTTP M08 polling, center verdict truth, edge two-phase custody, lease & scope guards, and seeded physics',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sim-wb01-'));
 let queue=null,wb=null,wb2=null,queue2=null;
 let activeDb=null;
 const mock=startMockServers(()=>activeDb);
 await new Promise(r=>mock.vendorServer.listen(0,'127.0.0.1',r));
 await new Promise(r=>mock.platformServer.listen(0,'127.0.0.1',r));
 await new Promise(r=>mock.edgeServer.listen(0,'127.0.0.1',r));
 const vendorUrl='http://127.0.0.1:'+mock.vendorServer.address().port;
 const platformUrl='http://127.0.0.1:'+mock.platformServer.address().port;
 const edgeUrl='http://127.0.0.1:'+mock.edgeServer.address().port;
 process.env.SIM_VENDOR_BASE_URL=vendorUrl;
 process.env.SIM_VENDOR_TOKEN=mock.vendorToken;
 process.env.OVALITY_EDGE_URL=edgeUrl;
 process.env.OVALITY_EDGE_INBOUND_TOKEN='wb-edge-test-token';

 try{
  const dbPath=join(dir,'sim.sqlite');
  queue=new Queue(dbPath);
  activeDb=queue.db;
  const client=new DeviceClient(platformUrl,mock.deviceToken,queue);
  wb=new WorkbenchManager(queue,client,dbPath,platformUrl,mock.deviceToken);

  // 1. P0 Server-side dispatch ownership, SIM- prefix, create conflict, seed preservation, and external scoping
  await assert.rejects(()=>wb.saveDispatchOrder({line_id:'RW-NON-SIM-01',work_order_code:'WO-1'}),/须以 SIM- 开头/);
  await assert.rejects(()=>wb.removeDispatchOrder({line_id:'SIM-EXT-SYNC-001'}),/禁止删除外部同步单据/);
  await assert.rejects(()=>wb.saveDispatchOrder({mode:'update',line_id:'SIM-EXT-SYNC-001',work_order_code:'WO-HACK'}),/禁止覆盖外部同步单据/);
  await assert.rejects(()=>wb.saveDispatchOrder({mode:'create',line_id:'SIM-EXT-SYNC-001',work_order_code:'WO-HACK'}),/该任务单号已存在/);

  const created=await wb.saveDispatchOrder({
   mode:'create',
   line_id:'SIM-RW-20261211-01',
   work_order_code:'WO-1211-01',
   spool_code:'P-01',
   specification_code:'SP110-800',
   cable_model:'110kV 1×800mm²',
   planned_length_m:'500',
  });
  assert.equal(created.simulator_owned,true);
  await assert.rejects(
   ()=>wb.saveDispatchOrder({mode:'create',line_id:'SIM-RW-20261211-01',work_order_code:'WO-DUP'}),
   /该任务单号已存在/
  );

  const updated=await wb.saveDispatchOrder({
   mode:'update',
   line_id:'SIM-RW-20261211-01',
   work_order_code:'WO-1211-01',
   spool_code:'P-01B',
   specification_code:'SP110-800',
   cable_model:'110kV 1×800mm²',
   planned_length_m:'600',
  });
  assert.equal(updated.spool_code,'P-01B');

  // Seed mode must NEVER clobber a user-created or user-edited order
  const seedAttempt=await wb.saveDispatchOrder({
   mode:'seed',
   line_id:'SIM-RW-20261211-01',
   work_order_code:'WO-SEED-CLOBBER',
   spool_code:'P-CLOBBER',
   specification_code:'SP110-800',
  });
  assert.equal(seedAttempt.preserved_user_edit,true);
  assert.equal(seedAttempt.spool_code,'P-01B');

  // P1-1a: External dispatch SIM-EXT-SYNC-001 is not leaked into dispatchOverview
  const overview=await wb.dispatchOverview();
  assert.equal(overview.connected,true);
  assert.equal(overview.orders.some(o=>o.line_id==='SIM-EXT-SYNC-001'),false);
  assert.equal(overview.orders.find(o=>o.line_id==='SIM-RW-20261211-01').simulator_owned,true);

  // 2. Pause AutoCollector -> emit records (including 3-day-old backlog & >4-decimal M08 precision overflow!)
  wb.setCollectorControl({paused:true});
  const threeDaysAgoMs=Date.now()-3*86400000;
  const eOldBacklog=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',selected_customer_line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.28,seat_m:5,speed_m_min:18.5,jitter:false,sample_ms:threeDaysAgoMs});
  const eNormal=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',selected_customer_line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.35,seat_m:10,speed_m_min:18.5,jitter:false});
  const eOver=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',selected_customer_line_id:'SIM-RW-20261211-01',kind:'OVER',over_value:3.62,seat_m:15,speed_m_min:18.4,jitter:false});
  const ePrecisionOverflow=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',selected_customer_line_id:'SIM-RW-20261211-01',kind:'OVER',over_value:100000000000000,seat_m:18,speed_m_min:18.4,jitter:false});
  const eMissing=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',selected_customer_line_id:'SIM-RW-20261211-01',kind:'MISSING_VALUE',seat_m:20,speed_m_min:18.4,jitter:false});
  const eNoSeat=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',selected_customer_line_id:'SIM-RW-20261211-01',kind:'MISSING_SEAT',normal_value:1.42,speed_m_min:18.3,jitter:false});
  const eWarmup=await wb.emitSingle({metric:'WIRE_GAP',line_id:'',selected_customer_line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.30,seat_m:0,speed_m_min:5.0,jitter:false});
  const eUnlisted=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-UNLISTED-999',process_width_mm:null,selected_customer_line_id:'SIM-RW-20261211-01',kind:'OVER',over_value:3.88,seat_m:25,speed_m_min:18.2,jitter:false});

  // P1-2: Legacy vendorQuery (poolOnly=false) and Workbench pool (poolOnly=true) are strictly disjoint
  prepareVendorSample(queue.db,{
   record_id:'legacy-rec-01',
   device_id:'HY-JX-01',
   capture_session_id:'SIM-RW-20261211-01',
   capture_sequence:'1',
   task_id:'task-1',
   binding_id:'bind-1',
   binding_version:'1',
   recipe_version_id:'JX-V1.0',
   position_m:'1.0',
   position_segment_id:'seg-1',
   sample_time:new Date().toISOString(),
   values:[{metric_code:'WIRE_GAP',value:'1.11',unit:'mm',data_status:'VALID',source_quality_result:'PASS',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null}}],
   raw:{schema_version:'wire-gap-sim.v1',data:{}},
  });
  const windowQuery={
   lineId:'',
   startTime:'2020-01-01 00:00:00',
   endTime:'2035-01-01 00:00:00',
   page:1,
   limit:50,
   dataType:'GAP',
  };
  assert.equal(vendorQuery(queue.db,'WIRE_GAP','HY-JX-01',windowQuery,false).count,1,'legacy query sees only legacy sample');
  assert.equal(vendorQuery(queue.db,'WIRE_GAP','HY-JX-01',windowQuery,true).count,8,'pool query sees only workbench samples');

  const beforePoll=await wb.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01'});
  assert.equal(beforePoll.samples.length,8);
  assert.ok(beforePoll.samples.every(s=>s.chain_code==='VENDOR_QUEUED'));

  // P1-2: Atomic producer_lease blocks pollNow while CLI holds lease
  queue.lease('HY-JX-01','external-cli-producer');
  const blockedPoll=await wb.pollNow('HY-JX-01','WIRE_GAP');
  assert.equal(blockedPoll.polled,false);
  assert.equal(blockedPoll.reason,'LEGACY_RUN_ACTIVE');
  queue.release('HY-JX-01','external-cli-producer');

  // 3. P1-5 Pending verdict state before center evaluation confirms, then exact center verdict sync
  mock.state.evaluationsEnabled=false;
  wb.setCollectorControl({paused:false});
  const pollRes=await wb.pollNow('HY-JX-01','WIRE_GAP');
  assert.equal(pollRes.polled,true);

  const pendingEvalState=await wb.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01'});
  const pendingNormal=pendingEvalState.samples.find(s=>s.record_id===eNormal.record_id);
  assert.equal(pendingNormal.chain_code,'STORED');
  assert.equal(pendingNormal.verdict,'PENDING_CONFIRM');
  assert.equal(pendingNormal.verdict_label,'已入库，判定待确认');

  // Re-enable center evaluations -> verify 3-day backlog + M08 precision-overflow INVALID -> NOT_EVALUATED (never FAIL!)
  mock.state.evaluationsEnabled=true;
  const settledState=await wb.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01'});
  const byId=new Map(settledState.samples.map(s=>[s.record_id,s]));
  assert.equal(byId.get(eOldBacklog.record_id).chain_code,'STORED','3-day-old sample recovered via earliest-unpolled lookback');
  assert.equal(byId.get(eOldBacklog.record_id).verdict,'PASS');
  assert.equal(byId.get(eWarmup.record_id).chain_code,'SKIPPED_EMPTY_LINE');
  assert.equal(byId.get(eNormal.record_id).verdict,'PASS');
  assert.equal(byId.get(eNoSeat.record_id).verdict,'PASS');
  assert.equal(byId.get(eMissing.record_id).verdict,'NOT_EVALUATED');
  assert.equal(byId.get(eMissing.record_id).verdict_label,'数据无效，未判定');
  assert.equal(byId.get(ePrecisionOverflow.record_id).chain_code,'STORED');
  assert.equal(byId.get(ePrecisionOverflow.record_id).verdict,'NOT_EVALUATED','M08 precision overflow INVALID must NEVER show as FAIL');
  assert.equal(byId.get(ePrecisionOverflow.record_id).verdict_label,'数据无效，未判定');
  assert.equal(byId.get(eOver.record_id).verdict,'FAIL');
  assert.equal(byId.get(eOver.record_id).evidence_state,'UPLOADED');
  assert.equal(byId.get(eUnlisted.record_id).verdict,'NOT_EVALUATED');
  assert.equal(byId.get(eUnlisted.record_id).verdict_label,'设备未上报标准间隙，未判定');
  assert.equal(mock.state.evidenceUploads.length,1,'ONLY true platform-evaluated FAIL uploads defect PNG');

  // Direct unlisted lineId with explicit device processWidth=4.0 evaluates buildWidth <= processWidth without any customer dispatch row!
  wb.setCollectorControl({paused:true});
  const eCustomPwPass=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-DIRECT-PW4',process_width_mm:4.0,kind:'NORMAL',normal_value:3.62,seat_m:26,speed_m_min:18.5,jitter:false});
  const eCustomPwFail=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-DIRECT-PW4',process_width_mm:4.0,kind:'OVER',over_value:4.35,seat_m:28,speed_m_min:18.5,jitter:false});
  wb.setCollectorControl({paused:false});
  await wb.pollNow('HY-JX-01','WIRE_GAP');
  const customPwState=await wb.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01'});
  assert.equal(customPwState.samples.find(s=>s.record_id===eCustomPwPass.record_id).verdict,'PASS','3.62 <= processWidth 4.0 evaluates PASS without dispatch order');
  assert.equal(customPwState.samples.find(s=>s.record_id===eCustomPwFail.record_id).verdict,'FAIL','4.35 > processWidth 4.0 evaluates FAIL without dispatch order');
  assert.equal(mock.state.evidenceUploads.length,2,'4.35 > 4.0 FAIL uploads defect PNG while 3.62 <= 4.0 PASS skips upload');

  const det=await wb.sampleDetail(eOver.record_id);
  assert.equal(det.vendor_wire_json.buildWidth,3.62);
  assert.equal(det.center_evaluation.quality_result,'FAIL');
  assert.ok(settledState.vendor_http_preview.last_actual_collector_poll,'stores actual last AutoCollector HTTP poll summary');

  // Double idle poll keeps line_binding and center verdict intact
  const eResume=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',selected_customer_line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.40,seat_m:30,speed_m_min:18.5,jitter:false});
  await wb.pollNow('HY-JX-01','WIRE_GAP');
  await wb.pollNow('HY-JX-01','WIRE_GAP');
  const resumedRow=(await wb.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01'})).samples.find(s=>s.record_id===eResume.record_id);
  assert.equal(resumedRow.verdict,'PASS');
  assert.equal(resumedRow.task_code,'202612110001');

  // 4. P1-3 & P1-4: OVALITY APPLIED ack handshake, roundness-min-max.v1 unit='1', sheath edge_simulation, strict taskCode check, transient disconnect replay, and two-phase EDGE_LOCAL_DURABLE vs STORED
  await assert.rejects(
   ()=>wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'WO-OVA-01',kind:'NORMAL',normal_value:2.0}),
   /与指定任务号“WO-OVA-01”不一致/,
   'work order code must never be accepted as OVALITY taskCode'
  );
  mock.state.edgeCenterConfirmed=false;
  const ovaEmitted=await wb.emitSingle({
   metric:'OVALITY',
   device_id:'HY-BY-01',
   line_id:'',
   kind:'NORMAL',
   normal_value:2.0,
   seat_m:12.5,
   speed_m_min:20,
   b_diameter_mm:34.2,
   meter_delay_ms:1200,
   jitter:false,
  });
  assert.equal(mock.state.acks.length,1,'OVALITY submits APPLIED binding ack before ingesting');
  assert.equal(mock.state.acks[0].result,'APPLIED');
  assert.equal(mock.state.edgeAccepted.length,1);
  const acceptedPayload=mock.state.edgeAccepted[0];
  assert.equal(acceptedPayload.capture_session_id,mock.state.acks[0].capture_session_id);
  assert.equal(acceptedPayload.capture_sequence,'1');
  assert.equal(acceptedPayload.values[0].method_id,'roundness-min-max.v1');
  assert.equal(acceptedPayload.values[0].unit,'1');
  assert.ok(Number(acceptedPayload.values[0].value)>0.95);
  assert.equal(acceptedPayload.raw.data.edge_simulation.meter.distance_mm,250);
  assert.equal(acceptedPayload.raw.data.edge_simulation.gauge_b.values.length,2);

  // Transient Go Edge disconnect during an active bound session STILL queues into sim_workbench_edge_outbox for automatic replay!
  mock.state.edgeReachable=false;
  const ovaDuringOutage=await wb.emitSingle({
   metric:'OVALITY',
   device_id:'HY-BY-01',
   line_id:'',
   kind:'NORMAL',
   normal_value:2.2,
   seat_m:15.0,
   speed_m_min:20,
   jitter:false,
  });
  const outageState=await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'});
  assert.equal(outageState.samples.find(s=>s.record_id===ovaDuringOutage.record_id).chain_code,'EDGE_SENDING');
  assert.equal(outageState.counts.stored,0);

  // Reconnect Go Edge -> queued outage sample automatically flushes to LOCAL_DURABLE with capture_sequence='2', then STORED!
  mock.state.edgeReachable=true;
  await wb.flushEdgeOutbox('HY-BY-01');
  assert.equal(mock.state.edgeAccepted.length,2);
  assert.equal(mock.state.edgeAccepted[1].capture_sequence,'2');

  const ovaLocalState=await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'});
  assert.equal(ovaLocalState.samples[0].chain_code,'EDGE_LOCAL_DURABLE');
  assert.equal(ovaLocalState.counts.stored,0,'EDGE_LOCAL_DURABLE must NEVER be counted as center STORED');
  assert.equal(ovaLocalState.counts.edge_durable,2);

  mock.state.edgeCenterConfirmed=true;
  await wb.flushEdgeOutbox('HY-BY-01');
  const ovaStoredState=await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'});
  assert.equal(ovaStoredState.counts.stored,2);
  assert.equal(ovaStoredState.samples.find(s=>s.record_id===ovaEmitted.record_id).verdict,'PASS');
  assert.equal(ovaStoredState.samples.find(s=>s.record_id===ovaDuringOutage.record_id).verdict,'PASS');

  // 4b. OVALITY PAUSED -> RUNNING same-run sequence continuity (must continue at '3', NEVER reset to '1')
  mock.state.edgeState.state='PAUSED';
  const ovaWhilePaused=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:16,speed_m_min:20,jitter:false});
  const pausedRow=(await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'})).samples.find(s=>s.record_id===ovaWhilePaused.record_id);
  assert.equal(pausedRow.chain_code,'EDGE_WAITING_SCAN');
  mock.state.edgeState.state='RUNNING';
  const ovaAfterResume=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:17,speed_m_min:20,jitter:false});
  const acceptedAfterResume=mock.state.edgeAccepted.find(r=>r.record_id===ovaAfterResume.record_id);
  assert.equal(acceptedAfterResume.capture_sequence,'3','PAUSED -> RUNNING on same edge_run_id preserves monotonic capture_sequence=3');

  // 4c. Mixed-binding offline outbox + concurrent first-sample emits on a new edge_run_id:
  // Queue one unaccepted outage record on edge-run-01, then switch to edge-run-02 and fire 2 concurrent first-sample emits!
  mock.state.edgeReachable=false;
  const ovaOldRunOutage=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.1,seat_m:18,speed_m_min:20,jitter:false});
  mock.state.edgeReachable=true;
  mock.state.byAssignment={bindingId:'bind-ova-02',bindingVersion:'1',taskId:'task-ova-02'};
  mock.state.edgeState={
   state:'RUNNING',
   run:{
    id:'edge-run-02',
    taskId:'task-ova-02',
    bindingId:'bind-ova-02',
    order:{code:'WO-OVA-02',spool:'P-OVA-02',taskCode:'202612110089'},
    config:{deviceId:'HY-BY-01',sync:{distanceMm:250,revision:'rev-2'}},
   },
  };
  const batchesBefore=mock.state.edgeAcceptBatches.length;
  const [concA,concB]=await Promise.all([
   wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:1,speed_m_min:20,jitter:false}),
   wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.1,seat_m:2,speed_m_min:20,jitter:false}),
  ]);
  const recOld=mock.state.edgeAccepted.find(r=>r.record_id===ovaOldRunOutage.record_id);
  const recConcA=mock.state.edgeAccepted.find(r=>r.record_id===concA.record_id);
  const recConcB=mock.state.edgeAccepted.find(r=>r.record_id===concB.record_id);
  assert.equal(recOld.capture_sequence,'4','unaccepted outage record from run-01 flushed cleanly without mixed-binding rejection');
  assert.deepEqual([recConcA.capture_sequence,recConcB.capture_sequence].sort(),['1','2'],'concurrent first-sample emits get distinct sequences 1 and 2');
  assert.ok(mock.state.edgeAcceptBatches.length>=batchesBefore+2,'mixed-binding outbox records are split into separate single-binding batches');

  // 4d. Collision-free collector SQLite filenames for HY:JX:01 vs HY_JX_01
  mock.state.authorizedDevices=['HY-JX-01','HY:JX:01','HY_JX_01','HY-DG-01','HY-BY-01'];
  wb.setCollectorControl({paused:true});
  await wb.emitSingle({metric:'WIRE_GAP',device_id:'HY:JX:01',line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.25,seat_m:1,speed_m_min:10,jitter:false});
  await wb.emitSingle({metric:'WIRE_GAP',device_id:'HY_JX_01',line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.30,seat_m:2,speed_m_min:10,jitter:false});
  const colRes1=await wb.pollNow('HY:JX:01','WIRE_GAP',{requireAuth:true});
  const colRes2=await wb.pollNow('HY_JX_01','WIRE_GAP',{requireAuth:true});
  assert.equal(colRes1.polled,true);
  assert.equal(colRes2.polled,true);
  assert.equal(colRes1.summary.enqueued,1,'HY:JX:01 collector isolated in its own hashed SQLite DB');
  assert.equal(colRes2.summary.enqueued,1,'HY_JX_01 collector isolated in its own hashed SQLite DB');
  mock.state.authorizedDevices=['HY-JX-01','HY-DG-01','HY-BY-01'];

  // 5. P1-1b: Instant 0s live revocation on sampleDetail & readAuthorizedPicture (WITHOUT clearing private cache!) + fail-closed when profile unreachable + no stream leakage
  await wb.controlStream({action:'start',metric:'WIRE_GAP',device_id:'HY-JX-01',line_id:'SIM-RW-20261211-01',interval_ms:1000,seat_m:10,speed_m_min:6});
  const streamAfterOne=wb.streamStatus();
  assert.equal(streamAfterOne.emitted_in_stream,1);
  assert.equal(streamAfterOne.seat_m,10.1,'6 m/min * 1s advances exact 0.1m without 0.5m floor');
  const byDeviceState=await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'});
  assert.equal(byDeviceState.stream.active,false,'other device state must never expose HY-JX-01 stream');
  assert.equal(byDeviceState.stream.line_id,'');

  mock.state.authorizedDevices=['HY-BY-01'];
  // Zero auth cache window: workbenchState, controlStream(stop), sampleDetail, and readAuthorizedPicture all reject revoked HY-JX-01 immediately!
  await assert.rejects(()=>wb.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01'}),/未授权访问设备“HY-JX-01”/);
  await assert.rejects(()=>wb.controlStream({action:'stop',metric:'WIRE_GAP',device_id:'HY-JX-01'}),/未授权访问设备“HY-JX-01”/);
  await assert.rejects(()=>wb.sampleDetail(eOver.record_id),/未授权访问设备“HY-JX-01”/);
  await assert.rejects(()=>wb.readAuthorizedPicture(eOver.record_id),/未授权访问设备“HY-JX-01”/);
  assert.equal(wb.streamStatus().active,false,'revoking HY-JX-01 automatically stops active stream on HY-JX-01');
  assert.equal(wb.streamStatus().line_id,'','revoked stream scrubs line_id so no field leaks');
  assert.equal(wb.streamStatus().seat_m,0,'revoked stream scrubs seat_m');

  mock.state.profileOffline=true;
  await assert.rejects(()=>wb.sampleDetail(ovaEmitted.record_id),/无法向主平台（4192）核验模拟设备授权范围/);
  mock.state.profileOffline=false;
  mock.state.authorizedDevices=['HY-JX-01','HY-DG-01','HY-BY-01'];

  // 5b. 210 warm-up empty-line rows must NEVER block historical evaluation fetch
  wb.setCollectorControl({paused:true});
  const eBeforeWarmupFlood=await wb.emitSingle({metric:'WIRE_GAP',line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.22,seat_m:40,speed_m_min:18,jitter:false});
  for(let i=0;i<205;i++){
   await wb.emitSingle({metric:'WIRE_GAP',line_id:'',kind:'NORMAL',normal_value:1.3,seat_m:0,speed_m_min:5,jitter:false});
  }
  mock.state.evaluationsEnabled=false;
  wb.setCollectorControl({paused:false});
  await wb.pollNow('HY-JX-01','WIRE_GAP');
  mock.state.evaluationsEnabled=true;
  const detAfterFlood=await wb.sampleDetail(eBeforeWarmupFlood.record_id);
  assert.equal(detAfterFlood.reconciliation.verdict,'PASS','205 warm-up rows did not starve older stored evaluation');

  // 6. P2 Physics >200 cap protection, exact interval_ms timestamp spacing, and seeded narrow-defect miss
  wb.setCollectorControl({paused:true});
  await assert.rejects(
   ()=>wb.emitPhysicsBatch({
    metric:'WIRE_GAP',device_id:'HY-JX-01',line_id:'SIM-RW-20261211-01',
    length_m:100,speed_m_min:30,sampling_interval_ms:1000, // 201 points > 200 cap!
    defect_start_m:80,defect_length_m:5,defect_value:3.9,normal_value:1.35,seed:170,
   }),
   /超出单批 200 点上限/
  );

  const missBatch=await wb.emitPhysicsBatch({
   metric:'WIRE_GAP',
   device_id:'HY-JX-01',
   line_id:'SIM-RW-20261211-01',
   length_m:4,
   speed_m_min:30,
   sampling_interval_ms:1000,
   defect_start_m:2.15,
   defect_length_m:0.12,
   defect_value:3.9,
   normal_value:1.35,
   seed:170,
  });
  assert.equal(missBatch.missed_narrow_defect,true);
  assert.equal(missBatch.hit_defect_points,0);

  const phyRows=(await wb.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01',limit:50})).samples.slice(0,missBatch.generated);
  assert.equal(phyRows[0].sample_ms-phyRows[1].sample_ms,1000,'adjacent physics timestamps match sampling_interval_ms=1000ms');

  const dbPath2=join(dir,'sim2.sqlite');
  queue2=new Queue(dbPath2);
  wb2=new WorkbenchManager(queue2,new DeviceClient(platformUrl,mock.deviceToken,queue2),dbPath2,platformUrl,mock.deviceToken);
  wb2.setCollectorControl({paused:true});
  await wb2.emitPhysicsBatch({
   metric:'WIRE_GAP',device_id:'HY-JX-01',line_id:'SIM-RW-20261211-01',
   length_m:4,speed_m_min:30,sampling_interval_ms:1000,
   defect_start_m:2.15,defect_length_m:0.12,defect_value:3.9,normal_value:1.35,seed:170,
  });
  const vals1=phyRows.map(s=>s.value_text);
  const vals2=(await wb2.workbenchState({metric:'WIRE_GAP',device_id:'HY-JX-01',limit:50})).samples.map(s=>s.value_text);
  assert.deepEqual(vals1,vals2,'same fixed seed reproduces identical physical values');

  // 7. P1 Upgrade & Edge Resilience Suites:
  // (a) 120-char contract device_id (>90 chars, <=128 chars) works end-to-end across emit, pollNow, and workbenchState!
  mock.state.authorizedDevices=['HY-JX-01',LONG_DEV_ID,'HY-DG-01','HY-BY-01'];
  wb.setCollectorControl({paused:true});
  const longEmit=await wb.emitSingle({metric:'WIRE_GAP',device_id:LONG_DEV_ID,line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.26,seat_m:8,speed_m_min:15,jitter:false});
  const longPoll=await wb.pollNow(LONG_DEV_ID,'WIRE_GAP',{requireAuth:true});
  assert.equal(longPoll.polled,true,'120-char authorized ODM device_id polls cleanly');
  const longState=await wb.workbenchState({metric:'WIRE_GAP',device_id:LONG_DEV_ID});
  assert.equal(longState.device_id,LONG_DEV_ID,'workbenchState preserves 120-char device_id without falling back to default');
  assert.equal(longState.samples.find(s=>s.record_id===longEmit.record_id).verdict,'PASS');

  // (b) Lease lost DURING vendor image download (BEFORE platform /api/v1/evidence upload) blocks even image #1 from uploading to platform!
  wb.setCollectorControl({paused:true});
  await wb.emitSingle({metric:'WIRE_GAP',device_id:'HY-JX-01',line_id:'SIM-RW-20261211-01',kind:'OVER',over_value:3.70,seat_m:50,speed_m_min:18,jitter:false});
  const uploadsBeforeLeaseSteal=mock.state.evidenceUploads.length;
  mock.state.onVendorPictureRead=()=>{
   // Lease transfers to external CLI DURING vendor picture download, right BEFORE /api/v1/evidence POST!
   queue.db.prepare("UPDATE producer_lease SET owner='external-cli-takeover',expires_at=? WHERE device_id='HY-JX-01'").run(Date.now()+30000);
  };
  const abortedImgPoll=await wb.pollNow('HY-JX-01','WIRE_GAP');
  mock.state.onVendorPictureRead=null;
  assert.equal(abortedImgPoll.polled,false,'pollNow aborts when producer_lease is lost during vendor picture download');
  assert.equal(mock.state.evidenceUploads.length,uploadsBeforeLeaseSteal,'0 platform /api/v1/evidence uploads occur after mid-download lease loss');
  queue.release('HY-JX-01','external-cli-takeover');

  // (c) OVALITY same-binding poison isolation (labeled EDGE_REJECTED, never mislabeled as center REJECTED), meter.go validation rejection, and NO 1-by-1 retry on network outage!
  mock.state.edgeReachable=false;
  const validPreCut=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:10,speed_m_min:20,jitter:false});
  const poisonPostCut=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:11,speed_m_min:20,jitter:false});
  const poisonMeter=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:11.5,speed_m_min:20,jitter:false});
  // While edgeReachable=false, flushEdgeOutbox must NOT fan out into 1-by-1 network retries!
  const callsBeforeOutageFlush=mock.state.edgeAcceptCallCount;
  await wb.flushEdgeOutbox('HY-BY-01');
  assert.equal(mock.state.edgeAcceptCallCount,callsBeforeOutageFlush,'network disconnect never triggers 1-by-1 accept retry loop');

  mock.state.poisonRecordIds.add(poisonPostCut.record_id);
  mock.state.meterInvalidRecordIds.add(poisonMeter.record_id);
  mock.state.edgeReachable=true;
  await wb.flushEdgeOutbox('HY-BY-01');
  mock.state.poisonRecordIds.delete(poisonPostCut.record_id);
  mock.state.meterInvalidRecordIds.delete(poisonMeter.record_id);
  const afterPoisonState=await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'});
  assert.equal(afterPoisonState.samples.find(s=>s.record_id===validPreCut.record_id).chain_code,'STORED','valid sample in same-binding batch delivered via 1-by-1 fallback');
  const poisonSample=afterPoisonState.samples.find(s=>s.record_id===poisonPostCut.record_id);
  assert.equal(poisonSample.chain_code,'EDGE_REJECTED','Go Edge local rejection is marked EDGE_REJECTED, never center REJECTED');
  assert.equal(poisonSample.chain_label,'边缘端已拒收（未上送平台）');
  assert.equal(afterPoisonState.samples.find(s=>s.record_id===poisonMeter.record_id).chain_code,'EDGE_REJECTED','meter.go 4xx parameter rejection also marked EDGE_REJECTED');

  // Transient Go Edge HTTP 400 bbolt IO error must NEVER mark a valid sample EDGE_REJECTED — it stays EDGE_SENDING and delivers on retry!
  mock.state.transientBboltFailOnce=true;
  const bboltSample=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:12,speed_m_min:20,jitter:false});
  const afterBboltFail=(await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'})).samples.find(s=>s.record_id===bboltSample.record_id);
  assert.equal(afterBboltFail.chain_code,'EDGE_SENDING','Go Edge HTTP 400 bbolt IO error remains retryable EDGE_SENDING');
  await wb.flushEdgeOutbox('HY-BY-01');
  const afterBboltRecover=(await wb.workbenchState({metric:'OVALITY',device_id:'HY-BY-01'})).samples.find(s=>s.record_id===bboltSample.record_id);
  assert.equal(afterBboltRecover.chain_code,'STORED','sample recovers cleanly to STORED after transient Go Edge HTTP 400 bbolt IO fault');

  // (c2) Direct >200 (205 records) OVALITY /measurement-receipts fair rotation check!
  mock.state.edgeConfirmedIds=new Set();
  const rotIds=[];
  for(let i=0;i<205;i++){
   const em=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:20+i*0.1,speed_m_min:20,jitter:false});
   rotIds.push(em.record_id);
  }
  const tail205Id=rotIds[204];
  mock.state.edgeConfirmedIds.add(tail205Id); // First 200 remain unconfirmed (receipt: null), #205 IS confirmed at center!
  await wb.flushEdgeOutbox('HY-BY-01');
  await wb.flushEdgeOutbox('HY-BY-01');
  const tail205Det=await wb.sampleDetail(tail205Id);
  assert.equal(tail205Det.reconciliation.chain_code,'STORED','record #205 rotates into LIMIT 200 receipt polling even while first 200 remain pending');
  mock.state.edgeConfirmedIds=null;
  mock.state.edgeCenterConfirmed=true;
  await wb.flushEdgeOutbox('HY-BY-01');
  await wb.flushEdgeOutbox('HY-BY-01');

  // (d) OVALITY upgrade from old PAUSED state (where old session row was absent): allocates a fresh UUID-suffixed capture_session_id so seq=1 never collides!
  const prevCaptureSessionId=mock.state.edgeAccepted.find(r=>r.record_id===validPreCut.record_id).capture_session_id;
  queue.db.prepare("DELETE FROM sim_workbench_edge_session_v2 WHERE device_id='HY-BY-01'").run();
  const afterPausedUpgrade=await wb.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:12,speed_m_min:20,jitter:false});
  const afterUpgRec=mock.state.edgeAccepted.find(r=>r.record_id===afterPausedUpgrade.record_id);
  assert.notEqual(afterUpgRec.capture_session_id,prevCaptureSessionId,'absent session on upgrade allocates fresh UUID-suffixed capture_session_id');
  assert.ok(afterUpgRec.capture_session_id.length<=128);
  assert.equal(afterUpgRec.capture_sequence,'1');

  // (e) Legacy unhashed .autocollector-*.sqlite upgrade migration with placeholder first row, pre-next_retry_ms evidence_sync schema, AND mixed collided HY:JX:01 + HY_JX_01 file!
  const dbPathUpg=join(dir,'sim-upg.sqlite');
  const legacyCollectorPath=`${dbPathUpg}.autocollector-HY-JX-01.sqlite`;
  const legDb=new DatabaseSync(legacyCollectorPath);
  legDb.exec(`
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE line_binding(line_id TEXT PRIMARY KEY,binding_json TEXT NOT NULL,next_sequence INTEGER NOT NULL,last_sample_ms INTEGER NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
   CREATE TABLE evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,updated_at TEXT NOT NULL);
  `);
  // Row 1: device_id-less placeholder row (auto-collector.cjs:390 format)!
  legDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-placeholder-000','SIM-RW-20261211-01',Date.now()-5000,'{"id":"wb-placeholder-000"}',
   JSON.stringify({record_id:vendorContract.stableId('HY-JX-01','wb-placeholder-000'),sample_time:new Date().toISOString()}),
   'STORED','{"receipt_status":"STORED"}'
  );
  legDb.prepare('INSERT INTO evidence_sync(id,state,detail,updated_at) VALUES(?,?,?,?)').run('wb-placeholder-000','SKIPPED','PASS_RECORD_SKIPPED',new Date().toISOString());
  const makeLegacyPayload=(devId,recId,srcId)=>({
   record_id:recId,
   device_id:devId,
   capture_session_id:'cap-matched-01',
   capture_sequence:'99',
   source_record_id:srcId,
   source_session_id:null,
   source_sequence:'99',
   sample_kind:'NEW_SAMPLE',
   task_id:'task-matched-01',
   binding_id:'bind-matched-01',
   binding_version:'1',
   sample_time:new Date().toISOString(),
   time_source:'SIMULATOR',
   position_m:'12',
   position_quality:'KNOWN',
   position_segment_id:'cap-matched-01',
   source_type:'DEVICE',
   data_environment:'SIMULATED',
   data_status:'VALID',
   recipe_version_id:'JX-V1.0',
   values:[{metric_code:'WIRE_GAP',value:'1.31',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
   raw:{schema_version:'inspur-gap-http.v1',data:{vendor_record_json:`{"id":"${srcId}"}`}},
   evidence_refs:[],
  });
  legDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,NULL)').run(
   'wb-legacy-001','SIM-RW-20261211-01',Date.now(),'{"id":"wb-legacy-001"}',JSON.stringify(makeLegacyPayload('HY-JX-01','odm-legacy-pending-001','wb-legacy-001')),'PENDING'
  );
  legDb.close();

  // Mixed collided legacy file shared by HY:JX:01 and HY_JX_01 before upgrade (including HY:JX:01's line_binding with a permissive upper=99 rule that MUST NOT leak to HY_JX_01)!
  const collidedLegacyPath=`${dbPathUpg}.autocollector-HY_JX_01.sqlite`;
  const colDb=new DatabaseSync(collidedLegacyPath);
  colDb.exec(`
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE line_binding(line_id TEXT PRIMARY KEY,binding_json TEXT NOT NULL,next_sequence INTEGER NOT NULL,last_sample_ms INTEGER NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
  `);
  colDb.prepare('INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)').run(
   'SIM-RW-20261211-01',
   JSON.stringify({
    device_id:'HY:JX:01',
    line_id:'SIM-RW-20261211-01',
    task_id:'task-colon-foreign',
    binding_id:'bind-colon-foreign',
    binding_version:'1',
    capture_session_id:'cap-colon-foreign',
    rule_snapshot:{schema_version:'rule-snapshot.v1',method_id:'test-jx',method_version:'1',approval_state:'TEST_ONLY',comparison:{operator:'LE',lower:null,upper:'99'},parameters:{unit:'mm'}},
   }),
   5,Date.now(),new Date().toISOString()
  );
  colDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,NULL)').run(
   'wb-col-colon','SIM-RW-20261211-01',Date.now(),'{"id":"wb-col-colon"}',JSON.stringify(makeLegacyPayload('HY:JX:01','odm-col-colon-01','wb-col-colon')),'PENDING'
  );
  colDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,NULL)').run(
   'wb-col-under','SIM-RW-20261211-01',Date.now(),'{"id":"wb-col-under"}',JSON.stringify(makeLegacyPayload('HY_JX_01','odm-col-under-01','wb-col-under')),'PENDING'
  );
  // Also simulate a target DB that previously ran migrated_v2 with a foreign HY:JX:01 line_binding AND a measurement-less placeholder row for an unarchived STORED 3.85mm defect image!
  const underHash=createHash('sha256').update('HY_JX_01').digest('hex').slice(0,12);
  const preSeededTargetPath=`${dbPathUpg}.autocollector-HY_JX_01-${underHash}.sqlite`;
  const preTarget=new DatabaseSync(preSeededTargetPath);
  preTarget.exec(`
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE line_binding(line_id TEXT PRIMARY KEY,binding_json TEXT NOT NULL,next_sequence INTEGER NOT NULL,last_sample_ms INTEGER NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
   CREATE TABLE evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
  `);
  preTarget.prepare('INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)').run(
   'SIM-RW-20261211-01',
   JSON.stringify({
    device_id:'HY:JX:01',
    line_id:'SIM-RW-20261211-01',
    task_id:'task-colon-foreign',
    binding_id:'bind-colon-foreign',
    binding_version:'1',
    capture_session_id:'cap-colon-foreign',
    rule_snapshot:{schema_version:'rule-snapshot.v1',method_id:'test-jx',method_version:'1',approval_state:'TEST_ONLY',comparison:{operator:'LE',lower:null,upper:'99'},parameters:{unit:'mm'}},
   }),
   5,Date.now(),new Date().toISOString()
  );
  preTarget.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-placeholder-upgrade-pic','SIM-RW-20261211-01',Date.now(),'{"id":"wb-placeholder-upgrade-pic"}',
   JSON.stringify({record_id:vendorContract.stableId('HY_JX_01','wb-placeholder-upgrade-pic'),sample_time:new Date().toISOString()}),
   'STORED','{"receipt_status":"STORED"}'
  );
  // Seed stale SKIPPED / MISSING_VALUE_SKIPPED in target evidence_sync (as left behind by v2 on a placeholder row)!
  preTarget.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run(
   'wb-placeholder-upgrade-pic','SKIPPED','MISSING_VALUE_SKIPPED',new Date().toISOString()
  );
  preTarget.close();
  // Legacy DB holds the FULL 3.85mm defect payload for wb-placeholder-upgrade-pic AND already had migrated_v2='1' set!
  const picSampleMs=Date.now()-2000;
  const picWireJson=JSON.stringify({id:'wb-placeholder-upgrade-pic',lineId:'SIM-RW-20261211-01',buildWidth:3.85,buildPicPath:'/sys/copperStrip/pic/wb-placeholder-upgrade-pic.png',dataType:'GAP',dataCreateTime:String(picSampleMs)});
  const fullDefectPayload={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-placeholder-upgrade-pic'),'wb-placeholder-upgrade-pic'),
   values:[{metric_code:'WIRE_GAP',value:'3.85',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  colDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-placeholder-upgrade-pic','SIM-RW-20261211-01',picSampleMs,
   picWireJson,
   JSON.stringify(fullDefectPayload),'STORED','{"receipt_status":"STORED"}'
  );
  colDb.prepare('INSERT INTO meta(k,v) VALUES(?,?)').run('migrated_v2:'+createHash('sha256').update('HY_JX_01').digest('hex').slice(0,16),'1');
  colDb.close();

  mock.state.authorizedDevices=['HY-JX-01','HY:JX:01','HY_JX_01','HY-DG-01','HY-BY-01'];
  const queueUpg=new Queue(dbPathUpg);
  // Seed vendor picture row for wb-placeholder-upgrade-pic so readVendorPicture serves a real PNG!
  queueUpg.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
   'wb-placeholder-upgrade-pic','HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',picSampleMs,
   picWireJson,
   JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
  );
  const prevActiveDb=activeDb;
  activeDb=queueUpg.db;
  const wbUpg=new WorkbenchManager(queueUpg,new DeviceClient(platformUrl,mock.deviceToken,queueUpg),dbPathUpg,platformUrl,mock.deviceToken);
  try{
   const upgPoll=await wbUpg.pollNow('HY-JX-01','WIRE_GAP');
   assert.equal(upgPoll.polled,true);
   assert.equal(mock.state.ingested.has('odm-legacy-pending-001'),true,'legacy M08 PENDING row migrated past placeholder row & pre-next_retry_ms evidence_sync');
   await wbUpg.pollNow('HY:JX:01','WIRE_GAP');
   assert.equal(mock.state.ingested.has('odm-col-colon-01'),true,'HY:JX:01 migrated its own row from mixed legacy file');
   assert.equal(mock.state.ingested.has('odm-col-under-01'),false,'HY:JX:01 did NOT steal HY_JX_01 row from mixed legacy file');
   // Both the newly emitted 3.72mm sample AND the upgraded placeholder->full 3.85mm sample must upload defect images (proving foreign migrated_v2 line_binding was purged AND placeholder upgraded to full values)!
   const evBeforeUnder=mock.state.evidenceUploads.length;
   wbUpg.setCollectorControl({paused:true});
   await wbUpg.emitSingle({metric:'WIRE_GAP',device_id:'HY_JX_01',line_id:'SIM-RW-20261211-01',kind:'OVER',over_value:3.72,seat_m:60,speed_m_min:18,jitter:false});
   await wbUpg.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(mock.state.ingested.has('odm-col-under-01'),true,'HY_JX_01 also migrated its own row from mixed legacy file');
   assert.equal(mock.state.evidenceUploads.length,evBeforeUnder+2,'both new 3.72mm defect AND upgraded placeholder->full 3.85mm defect uploaded images after foreign migrated_v2 binding purge');
  }finally{
   activeDb=prevActiveDb;
   await wbUpg.close();
   queueUpg.db.close();
  }

  // (f1) Post-v3 already-corrected line_binding with stale PASS_RECORD_SKIPPED + Reverse merge where targetDb ALREADY has RETRYABLE / VENDOR_IMAGE_HTTP_503 while legacyDb has placeholder + SKIPPED / MISSING_VALUE_SKIPPED!
  const dbPathRev=join(dir,'sim-rev.sqlite');
  const revTargetPath=`${dbPathRev}.autocollector-HY_JX_01-${underHash}.sqlite`;
  const revLegacyPath=`${dbPathRev}.autocollector-HY_JX_01.sqlite`;
  const revSampleMs=Date.now()-1500;
  const wirePostV3=JSON.stringify({id:'wb-post-v3-pass-skip',lineId:'SIM-RW-20261211-01',buildWidth:3.85,buildPicPath:'/sys/copperStrip/pic/wb-post-v3-pass-skip.png',dataType:'GAP',dataCreateTime:String(revSampleMs)});
  const wireRevMerge=JSON.stringify({id:'wb-rev-merge-pic',lineId:'SIM-RW-20261211-01',buildWidth:3.85,buildPicPath:'/sys/copperStrip/pic/wb-rev-merge-pic.png',dataType:'GAP',dataCreateTime:String(revSampleMs+10)});
  const payloadPostV3={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-post-v3-pass-skip'),'wb-post-v3-pass-skip'),
   values:[{metric_code:'WIRE_GAP',value:'3.85',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  const payloadRevMerge={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-rev-merge-pic'),'wb-rev-merge-pic'),
   values:[{metric_code:'WIRE_GAP',value:'3.85',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  const revTargetDb=new DatabaseSync(revTargetPath);
  revTargetDb.exec(`
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE line_binding(line_id TEXT PRIMARY KEY,binding_json TEXT NOT NULL,next_sequence INTEGER NOT NULL,last_sample_ms INTEGER NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
   CREATE TABLE evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
  `);
  // Target ALREADY has rightful HY_JX_01 upper='3' binding (as after v3 replaced foreign binding), YET stale PASS_RECORD_SKIPPED remained!
  revTargetDb.prepare('INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)').run(
   'SIM-RW-20261211-01',
   JSON.stringify({
    device_id:'HY_JX_01',
    line_id:'SIM-RW-20261211-01',
    task_id:payloadPostV3.task_id,
    task_code:'202612110001',
    binding_id:payloadPostV3.binding_id,
    binding_version:'1',
    capture_session_id:payloadPostV3.capture_session_id,
    effective_at:'2020-01-01T00:00:00.000Z',
    rule_snapshot:{schema_version:'rule-snapshot.v1',method_id:'test-jx',method_version:'1',approval_state:'APPROVED',comparison:{operator:'LE',lower:null,upper:'3'},parameters:{unit:'mm'}},
   }),
   10,revSampleMs,new Date().toISOString()
  );
  revTargetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-post-v3-pass-skip','SIM-RW-20261211-01',revSampleMs,wirePostV3,JSON.stringify(payloadPostV3),'STORED','{"receipt_status":"STORED"}'
  );
  revTargetDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run(
   'wb-post-v3-pass-skip','SKIPPED','PASS_RECORD_SKIPPED',new Date().toISOString()
  );
  // Target ALSO has full 3.85mm payload + prior RETRYABLE / VENDOR_IMAGE_HTTP_503 for wb-rev-merge-pic (must NEVER become SKIPPED / VENDOR_IMAGE_HTTP_503!):
  revTargetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-rev-merge-pic','SIM-RW-20261211-01',revSampleMs+10,wireRevMerge,JSON.stringify(payloadRevMerge),'STORED','{"receipt_status":"STORED"}'
  );
  revTargetDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run(
   'wb-rev-merge-pic','RETRYABLE','VENDOR_IMAGE_HTTP_503',new Date().toISOString()
  );
  revTargetDb.close();

  const revLegDb=new DatabaseSync(revLegacyPath);
  revLegDb.exec(`
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
  `);
  // Legacy DB only has measurement-less placeholder + SKIPPED / MISSING_VALUE_SKIPPED for wb-rev-merge-pic (reverse merge over RETRYABLE!)
  revLegDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-rev-merge-pic','SIM-RW-20261211-01',revSampleMs+10,wireRevMerge,
   JSON.stringify({record_id:vendorContract.stableId('HY_JX_01','wb-rev-merge-pic'),sample_time:new Date(revSampleMs+10).toISOString()}),
   'STORED','{"receipt_status":"STORED"}'
  );
  revLegDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run(
   'wb-rev-merge-pic','SKIPPED','MISSING_VALUE_SKIPPED',new Date().toISOString()
  );
  revLegDb.close();

  const queueRev=new Queue(dbPathRev);
  queueRev.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
   'wb-post-v3-pass-skip','HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',revSampleMs,wirePostV3,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
  );
  queueRev.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
   'wb-rev-merge-pic','HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',revSampleMs+10,wireRevMerge,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
  );
  const prevActiveRev=activeDb;
  activeDb=queueRev.db;
  const wbRev=new WorkbenchManager(queueRev,new DeviceClient(platformUrl,mock.deviceToken,queueRev),dbPathRev,platformUrl,mock.deviceToken);
  try{
   const evBeforeRev=mock.state.evidenceUploads.length;
   const revPoll=await wbRev.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(revPoll.polled,true);
   assert.equal(mock.state.evidenceUploads.length,evBeforeRev+2,'both post-v3 stale PASS_RECORD_SKIPPED and RETRYABLE reverse-merged with MISSING_VALUE_SKIPPED uploaded defect images');
  }finally{
   activeDb=prevActiveRev;
   await wbRev.close();
   queueRev.db.close();
  }

  // (f1b) Purged foreign line_binding leaving NO local rule_snapshot: 2.00mm PASS must NEVER upload image, while 3.85mm FAIL MUST upload image (verified read-only via center /simulator/measurement-evaluations)!
  const dbPathNoRule=join(dir,'sim-norule.sqlite');
  const nrTargetPath=`${dbPathNoRule}.autocollector-HY_JX_01-${underHash}.sqlite`;
  const wirePass200=JSON.stringify({id:'wb-norule-pass-200',lineId:'SIM-RW-20261211-01',buildWidth:2.0,buildPicPath:'/sys/copperStrip/pic/wb-norule-pass-200.png',dataType:'GAP',dataCreateTime:String(revSampleMs+20)});
  const wireFail385=JSON.stringify({id:'wb-norule-fail-385',lineId:'SIM-RW-20261211-01',buildWidth:3.85,buildPicPath:'/sys/copperStrip/pic/wb-norule-fail-385.png',dataType:'GAP',dataCreateTime:String(revSampleMs+30)});
  const payloadPass200={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-norule-pass-200'),'wb-norule-pass-200'),
   values:[{metric_code:'WIRE_GAP',value:'2',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  const payloadFail385={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-norule-fail-385'),'wb-norule-fail-385'),
   values:[{metric_code:'WIRE_GAP',value:'3.85',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  mock.state.ingested.set(payloadPass200.record_id,payloadPass200);
  mock.state.ingested.set(payloadFail385.record_id,payloadFail385);
  const nrDb=new DatabaseSync(nrTargetPath);
  nrDb.exec(`
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE line_binding(line_id TEXT PRIMARY KEY,binding_json TEXT NOT NULL,next_sequence INTEGER NOT NULL,last_sample_ms INTEGER NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
   CREATE TABLE evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
  `);
  // Seed FOREIGN HY:JX:01 upper='99' binding + PASS_RECORD_SKIPPED on both 2.00mm and 3.85mm STORED rows (with NO new vendor rows to trigger odm-auto-bind):
  nrDb.prepare('INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)').run(
   'SIM-RW-20261211-01',
   JSON.stringify({
    device_id:'HY:JX:01',
    line_id:'SIM-RW-20261211-01',
    task_id:'task-colon-99',
    binding_id:'bind-colon-99',
    binding_version:'1',
    capture_session_id:'cap-colon-99',
    rule_snapshot:{schema_version:'rule-snapshot.v1',method_id:'test-jx',method_version:'1',approval_state:'APPROVED',comparison:{operator:'LE',lower:null,upper:'99'},parameters:{unit:'mm'}},
   }),
   5,revSampleMs,new Date().toISOString()
  );
  nrDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-norule-pass-200','SIM-RW-20261211-01',revSampleMs+20,wirePass200,JSON.stringify(payloadPass200),'STORED','{"receipt_status":"STORED"}'
  );
  nrDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-norule-fail-385','SIM-RW-20261211-01',revSampleMs+30,wireFail385,JSON.stringify(payloadFail385),'STORED','{"receipt_status":"STORED"}'
  );
  nrDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run('wb-norule-pass-200','SKIPPED','PASS_RECORD_SKIPPED',new Date().toISOString());
  nrDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run('wb-norule-fail-385','SKIPPED','PASS_RECORD_SKIPPED',new Date().toISOString());
  nrDb.close();

  const queueNr=new Queue(dbPathNoRule);
  queueNr.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
   'wb-norule-pass-200','HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',revSampleMs+20,wirePass200,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
  );
  queueNr.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
   'wb-norule-fail-385','HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',revSampleMs+30,wireFail385,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
  );
  const prevActiveNr=activeDb;
  activeDb=queueNr.db;
  const wbNr=new WorkbenchManager(queueNr,new DeviceClient(platformUrl,mock.deviceToken,queueNr),dbPathNoRule,platformUrl,mock.deviceToken);
  try{
   const evBeforeNr=mock.state.evidenceUploads.length;
   await wbNr.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(mock.state.evidenceUploads.length,evBeforeNr+1,'ONLY 3.85mm FAIL uploaded; 2.00mm PASS was NEVER uploaded despite absent local line_binding');
   const nrCheckDb=new DatabaseSync(nrTargetPath);
   const passEv=nrCheckDb.prepare("SELECT state,detail FROM evidence_sync WHERE id='wb-norule-pass-200'").get();
   const failEv=nrCheckDb.prepare("SELECT state,detail FROM evidence_sync WHERE id='wb-norule-fail-385'").get();
   nrCheckDb.close();
   assert.equal(passEv.state,'SKIPPED');
   assert.equal(passEv.detail,'CENTER_PASS_RECORD_SKIPPED');
   assert.equal(failEv.state,'UPLOADED');
  }finally{
   activeDb=prevActiveNr;
   await wbNr.close();
   queueNr.db.close();
  }

  // (f2) Fail-closed on write-blocked targetDb (including device_id-less binding + backgroundReconcile + handled_in_collector guard) AND fail-closed when legacyFile migration has a conflict (migratedLegacy=false blocks sequence allocation)!
  const dbPathRo=join(dir,'sim-ro.sqlite');
  const roTargetPath=`${dbPathRo}.autocollector-HY_JX_01-${underHash}.sqlite`;
  const roLegacyPath=`${dbPathRo}.autocollector-HY_JX_01.sqlite`;
  const roTargetDb=new DatabaseSync(roTargetPath);
  roTargetDb.exec(`
   PRAGMA journal_mode=WAL;
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE line_binding(line_id TEXT PRIMARY KEY,binding_json TEXT NOT NULL,next_sequence INTEGER NOT NULL,last_sample_ms INTEGER NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
   CREATE TABLE evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
  `);
  // Seed a line_binding WITHOUT device_id (must NOT be accepted as owned by HY_JX_01!):
  roTargetDb.prepare('INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)').run(
   'SIM-RW-20261211-01',
   JSON.stringify({
    line_id:'SIM-RW-20261211-01',
    task_id:'task-missing-devid-leak',
    task_code:'999999999999',
    binding_id:'bind-missing-devid-leak',
    binding_version:'1',
    capture_session_id:'cap-missing-devid-leak',
   }),
   50,Date.now(),new Date().toISOString()
  );
  roTargetDb.exec("CREATE TRIGGER block_heal_writes BEFORE DELETE ON line_binding BEGIN SELECT RAISE(ABORT,'READONLY_SIMULATED'); END;");
  roTargetDb.close();

  const queueRo=new Queue(dbPathRo);
  const prevActiveRo=activeDb;
  activeDb=queueRo.db;
  const wbRo=new WorkbenchManager(queueRo,new DeviceClient(platformUrl,mock.deviceToken,queueRo),dbPathRo,platformUrl,mock.deviceToken);
  wbRo.setCollectorControl({paused:true});
  try{
   const roSample=await wbRo.emitSingle({metric:'WIRE_GAP',device_id:'HY_JX_01',line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.28,seat_m:5,speed_m_min:15,jitter:false});
   // Inject a foreign outbox row with the exact same sample ID while write-block trigger is active:
   const injectDb=new DatabaseSync(roTargetPath);
   injectDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
    roSample.record_id,'SIM-RW-20261211-01',Date.now(),'{"id":"foreign"}',
    JSON.stringify(makeLegacyPayload('HY:JX:01','odm-foreign-ro-01',roSample.record_id)),'STORED','{"receipt_status":"STORED"}'
   );
   injectDb.close();

   // Even if backgroundReconcile runs while unpaused, foreign outbox row MUST NOT mark handled_in_collector=1!
   wbRo.setCollectorControl({paused:false});
   await wbRo.backgroundReconcile();
   wbRo.setCollectorControl({paused:true});
   const handledWhileBlocked=queueRo.db.prepare('SELECT handled_in_collector FROM sim_workbench_sample WHERE record_id=?').get(roSample.record_id);
   assert.equal(handledWhileBlocked.handled_in_collector,0,'foreign outbox row never marks local sample handled_in_collector=1');

   const roPollWhileBlocked=await wbRo.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(roPollWhileBlocked.polled,false,'pollNow fails closed while targetDb self-heal cannot write');
   assert.equal(roPollWhileBlocked.reason,'VENDOR_HTTP_NOT_ACTIVE');
   const roDetWhileBlocked=await wbRo.sampleDetail(roSample.record_id);
   assert.equal(roDetWhileBlocked.platform_binding,null,'zero missing-device_id platform_binding leak');
   assert.equal(roDetWhileBlocked.mapped_platform_payload,null,'zero foreign outbox payload leak');
   assert.equal(roDetWhileBlocked.reconciliation.task_id,null,'zero task_id leak in reconciliation');

   // Also test legacyFile migration failure (conflicting corrupt outbox row -> migratedLegacy=false): must STILL block pollNow so new capture_sequence cannot collide!
   const unblockDb=new DatabaseSync(roTargetPath);
   unblockDb.exec('DROP TRIGGER block_heal_writes;');
   unblockDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
    'wb-conflict-seq','SIM-RW-20261211-01',Date.now(),'{"id":"wb-conflict-seq"}',
    JSON.stringify(makeLegacyPayload('HY_JX_01','odm-conflict-a','wb-conflict-seq')),'PENDING',null
   );
   unblockDb.close();
   const conflictLegDb=new DatabaseSync(roLegacyPath);
   conflictLegDb.exec(`
    CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
    CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   `);
   conflictLegDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,NULL)').run(
    'wb-conflict-seq','SIM-RW-20261211-01',Date.now(),'{"id":"wb-conflict-seq"}',
    JSON.stringify(makeLegacyPayload('HY_JX_01','odm-conflict-b','wb-conflict-seq')),'PENDING'
   );
   conflictLegDb.close();
   const pollWhileLegacyBlocked=await wbRo.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(pollWhileLegacyBlocked.polled,false,'migratedLegacy=false fails closed so new capture_sequence cannot pre-empt unmigrated legacy session');

   // Resolve legacy conflict -> pollNow immediately migrates, heals, and ingests roSample cleanly!
   rmSync(roLegacyPath,{force:true});
   const roPollRecovered=await wbRo.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(roPollRecovered.polled,true,'pollNow recovers automatically once self-heal and legacy migration succeed');
   const roDetRecovered=await wbRo.sampleDetail(roSample.record_id);
   assert.equal(roDetRecovered.reconciliation.chain_code,'STORED');
   assert.equal(roDetRecovered.mapped_platform_payload.device_id,'HY_JX_01');
   assert.equal(roDetRecovered.platform_binding.device_id,'HY_JX_01');

   // (f3) Large clean history (25,000 collector outbox + evidence_sync rows): workbenchState(limit=25) must respond in <250ms (O(1) PRAGMA data_version cache)!
   const perfDb=new DatabaseSync(roTargetPath);
   const perfSrc=JSON.stringify({id:'p',lineId:'SIM-RW-20261211-01',buildWidth:1.35,buildPicPath:'',dataType:'GAP'});
   const perfPay=JSON.stringify(makeLegacyPayload('HY_JX_01','odm-perf','p'));
   perfDb.exec('BEGIN');
   const insPo=perfDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)');
   const insPe=perfDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)');
   for(let i=0;i<25000;i++){
    const pid='perf-row-'+i;
    insPo.run(pid,'SIM-RW-20261211-01',revSampleMs,perfSrc,perfPay,'STORED','{"receipt_status":"STORED"}');
    insPe.run(pid,'SKIPPED',i%2===0?'EMPTY':'PASS_RECORD_SKIPPED','2026-12-11T00:00:00.000Z');
   }
   perfDb.exec('COMMIT');
   perfDb.close();
   // First call detects external data_version bump & heals once; second call is warm O(1):
   await wbRo.workbenchState({metric:'WIRE_GAP',device_id:'HY_JX_01',limit:'25'});
   const tWarm0=performance.now();
   await wbRo.workbenchState({metric:'WIRE_GAP',device_id:'HY_JX_01',limit:'25'});
   const warmElapsedMs=performance.now()-tWarm0;
   assert.ok(warmElapsedMs<250,`warm workbenchState on 25k collector history took ${warmElapsedMs.toFixed(1)}ms (<250ms)`);
  }finally{
   activeDb=prevActiveRo;
   await wbRo.close();
   queueRo.db.close();
  }

  // (f4) All 6 v7 micro-invariants:
  //   1) evidence_sync.state='PENDING' + EMPTY where buildPicPath lives only in payload.raw.data.vendor_record_json
  //   2) owned line_binding lacking rule_snapshot still queries center evaluations (2.00mm PASS skipped, 3.85mm FAIL uploaded)
  //   3) foreign skipped_unlabeled row never masks a labeled local sample
  //   4) >50 foreign placeholder rows at head of outbox never block owned defect image #56
  //   5) data_version race mid-heal re-scans instead of caching unscanned version
  const dbPathV7=join(dir,'sim-v7.sqlite');
  const v7TargetPath=`${dbPathV7}.autocollector-HY_JX_01-${underHash}.sqlite`;
  const v7LegacyPath=`${dbPathV7}.autocollector-HY_JX_01.sqlite`;
  const v7Ms=Date.now()-1000;
  const v7SevenDaysMs=Date.now()-7*86400000;
  const wirePendingImg=JSON.stringify({id:'wb-v7-ev-pending',lineId:'SIM-RW-20261211-01',buildWidth:3.81,buildPicPath:'/sys/copperStrip/pic/wb-v7-ev-pending.png',dataType:'GAP',dataCreateTime:String(v7Ms),createTime:vendorContract.dateText(v7Ms,480)});
  const wireRawOnlyPic=JSON.stringify({id:'wb-v7-rawonly-pic',lineId:'SIM-RW-20261211-01',buildWidth:3.82,buildPicPath:'/sys/copperStrip/pic/wb-v7-rawonly-pic.png',dataType:'GAP',dataCreateTime:String(v7Ms+10),createTime:vendorContract.dateText(v7Ms+10,480)});
  const wireBindNoSnapPass=JSON.stringify({id:'wb-v7-nosnap-pass',lineId:'SIM-RW-20261211-01',buildWidth:2.0,buildPicPath:'/sys/copperStrip/pic/wb-v7-nosnap-pass.png',dataType:'GAP',dataCreateTime:String(v7Ms+20),createTime:vendorContract.dateText(v7Ms+20,480)});
  const wireBindNoSnapFail=JSON.stringify({id:'wb-v7-nosnap-fail',lineId:'SIM-RW-20261211-01',buildWidth:3.88,buildPicPath:'/sys/copperStrip/pic/wb-v7-nosnap-fail.png',dataType:'GAP',dataCreateTime:String(v7Ms+30),createTime:vendorContract.dateText(v7Ms+30,480)});
  const payPendingImg={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-v7-ev-pending'),'wb-v7-ev-pending'),
   values:[{metric_code:'WIRE_GAP',value:'3.81',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  const payRawOnlyPic={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-v7-rawonly-pic'),'wb-v7-rawonly-pic'),
   values:[{metric_code:'WIRE_GAP',value:'3.82',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
   raw:{schema_version:'inspur-gap-http.v1',data:{vendor_record_json:wireRawOnlyPic}},
  };
  const payNoSnapPass={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-v7-nosnap-pass'),'wb-v7-nosnap-pass'),
   values:[{metric_code:'WIRE_GAP',value:'2',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  const payNoSnapFail={
   ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-v7-nosnap-fail'),'wb-v7-nosnap-fail'),
   values:[{metric_code:'WIRE_GAP',value:'3.88',unit:'mm',data_status:'VALID',source_quality_result:'NOT_EVALUATED',method_id:'test-jx',window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},reason_code:null}],
  };
  mock.state.ingested.set(payPendingImg.record_id,payPendingImg);
  mock.state.ingested.set(payRawOnlyPic.record_id,payRawOnlyPic);
  mock.state.ingested.set(payNoSnapPass.record_id,payNoSnapPass);
  mock.state.ingested.set(payNoSnapFail.record_id,payNoSnapFail);

  const v7TargetDb=new DatabaseSync(v7TargetPath);
  v7TargetDb.exec(`
   PRAGMA journal_mode=WAL;
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE line_binding(line_id TEXT PRIMARY KEY,binding_json TEXT NOT NULL,next_sequence INTEGER NOT NULL,last_sample_ms INTEGER NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
   CREATE TABLE evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
  `);
  // Owned line_binding PRESENT, but WITHOUT rule_snapshot field!
  v7TargetDb.prepare('INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)').run(
   'SIM-RW-20261211-01',
   JSON.stringify({
    device_id:'HY_JX_01',
    line_id:'SIM-RW-20261211-01',
    task_id:'task-matched-01',
    task_code:'202612110001',
    binding_id:'bind-matched-01',
    binding_version:'1',
    capture_session_id:'cap-matched-01',
    effective_at:'2020-01-01T00:00:00.000Z',
   }),
   10,v7Ms,new Date().toISOString()
  );
  // Seed 55 foreign placeholder rows at rowid 1..55 (ahead of owned rows!) to verify cursor pagination in syncPendingImages!
  for(let i=0;i<55;i++){
   const fid=`foreign-ph-${i}`;
   v7TargetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
    fid,'SIM-RW-20261211-01',v7Ms,'{"id":"x"}',
    JSON.stringify({record_id:vendorContract.stableId('HY:JX:01',fid),sample_time:new Date(v7Ms).toISOString()}),
    'STORED','{"receipt_status":"STORED"}'
   );
  }
  v7TargetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-v7-ev-pending','SIM-RW-20261211-01',v7Ms,wirePendingImg,JSON.stringify(payPendingImg),'STORED','{"receipt_status":"STORED"}'
  );
  v7TargetDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run(
   'wb-v7-ev-pending','PENDING',null,new Date().toISOString()
  );
  // source_json omits buildPicPath while payload.raw.data.vendor_record_json HAS buildPicPath (AND record IS inside active lookback window!):
  v7TargetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-v7-rawonly-pic','SIM-RW-20261211-01',v7Ms+10,'{"id":"wb-v7-rawonly-pic"}',JSON.stringify(payRawOnlyPic),'STORED','{"receipt_status":"STORED"}'
  );
  v7TargetDb.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?)').run(
   'wb-v7-rawonly-pic','SKIPPED','EMPTY',new Date().toISOString()
  );
  v7TargetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-v7-nosnap-pass','SIM-RW-20261211-01',v7Ms+20,wireBindNoSnapPass,JSON.stringify(payNoSnapPass),'STORED','{"receipt_status":"STORED"}'
  );
  v7TargetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
   'wb-v7-nosnap-fail','SIM-RW-20261211-01',v7Ms+30,wireBindNoSnapFail,JSON.stringify(payNoSnapFail),'STORED','{"receipt_status":"STORED"}'
  );
  v7TargetDb.close();

  // Legacy DB contains a foreign device's skipped_unlabeled row whose ID collides with HY_JX_01's labeled sample!
  const v7LegDb=new DatabaseSync(v7LegacyPath);
  v7LegDb.exec(`
   CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE outbox(id TEXT PRIMARY KEY,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',receipt TEXT);
   CREATE TABLE skipped_unlabeled(id TEXT PRIMARY KEY,create_time TEXT,source_json TEXT NOT NULL,reason TEXT NOT NULL,recorded_at TEXT NOT NULL);
  `);
  v7LegDb.prepare('INSERT INTO skipped_unlabeled(id,create_time,source_json,reason,recorded_at) VALUES(?,?,?,?,?)').run(
   'wb-v7-labeled-collision','2026-12-11 10:00:00','{"id":"wb-v7-labeled-collision","lineId":""}','EMPTY_LINE_ID',new Date().toISOString()
  );
  v7LegDb.close();

  const queueV7=new Queue(dbPathV7);
  for(const [rid,wjson,ms] of [
   ['wb-v7-ev-pending',wirePendingImg,v7Ms],
   ['wb-v7-rawonly-pic',wireRawOnlyPic,v7Ms+10],
   ['wb-v7-nosnap-pass',wireBindNoSnapPass,v7Ms+20],
   ['wb-v7-nosnap-fail',wireBindNoSnapFail,v7Ms+30],
  ]){
   queueV7.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
    rid,'HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',ms,wjson,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
   );
  }
  const labeledCollisionWire=JSON.stringify({id:'wb-v7-labeled-collision',workTableTeam:'甲班',customerNames:'测试',lineId:'SIM-RW-20261211-01',dataDate:'2026-12-11',dataTime:'10:00:00',seat:15,buildWidth:1.33,createTime:vendorContract.dateText(v7Ms+40,480),buildPicPath:'',dataCreateTime:String(v7Ms+40),coreSpeed:18,dataType:'GAP'});
  const sevenDayWire=JSON.stringify({id:'wb-v7-7day-mismarked',workTableTeam:'甲班',customerNames:'测试',lineId:'SIM-RW-20261211-01',dataDate:vendorContract.dateText(v7SevenDaysMs,480).slice(0,10),dataTime:vendorContract.dateText(v7SevenDaysMs,480).slice(11),seat:16,buildWidth:1.34,createTime:vendorContract.dateText(v7SevenDaysMs,480),buildPicPath:'',dataCreateTime:String(v7SevenDaysMs),coreSpeed:18,dataType:'GAP'});
  queueV7.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
   'wb-v7-labeled-collision','HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',v7Ms+40,labeledCollisionWire,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
  );
  queueV7.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
   'wb-v7-7day-mismarked','HY_JX_01','SIM-RW-20261211-01','WIRE_GAP',v7SevenDaysMs,sevenDayWire,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
  );
  // Pre-seed sim_workbench_sample BEFORE constructing WorkbenchManager so constructor self-heal encounters pre-upgrade handled_in_collector=1!
  queueV7.db.exec(`CREATE TABLE IF NOT EXISTS sim_workbench_sample(record_id TEXT PRIMARY KEY,seq INTEGER NOT NULL,device_id TEXT NOT NULL,metric TEXT NOT NULL,line_id TEXT NOT NULL,selected_customer_line_id TEXT,sample_ms INTEGER NOT NULL,value_text TEXT,unit TEXT NOT NULL,data_status TEXT NOT NULL,position_m TEXT,core_speed TEXT,has_pic INTEGER NOT NULL DEFAULT 0,handled_in_collector INTEGER NOT NULL DEFAULT 0,wire_json TEXT NOT NULL,extra_json TEXT,created_at TEXT NOT NULL)`);
  queueV7.db.prepare(`INSERT INTO sim_workbench_sample(record_id,seq,device_id,metric,line_id,selected_customer_line_id,sample_ms,value_text,unit,data_status,position_m,core_speed,has_pic,handled_in_collector,wire_json,extra_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
   'wb-v7-7day-mismarked',1,'HY_JX_01','WIRE_GAP','SIM-RW-20261211-01','SIM-RW-20261211-01',v7SevenDaysMs,'1.34','mm','VALID','16','18',0,1,sevenDayWire,'{}',new Date().toISOString()
  );
  queueV7.db.prepare(`INSERT INTO sim_workbench_sample(record_id,seq,device_id,metric,line_id,selected_customer_line_id,sample_ms,value_text,unit,data_status,position_m,core_speed,has_pic,handled_in_collector,wire_json,extra_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
   'wb-v7-labeled-collision',2,'HY_JX_01','WIRE_GAP','SIM-RW-20261211-01','SIM-RW-20261211-01',v7Ms+40,'1.33','mm','VALID','15','18',0,1,labeledCollisionWire,'{}',new Date().toISOString()
  );
  const prevActiveV7=activeDb;
  activeDb=queueV7.db;
  const wbV7=new WorkbenchManager(queueV7,new DeviceClient(platformUrl,mock.deviceToken,queueV7),dbPathV7,platformUrl,mock.deviceToken);
  wbV7.setCollectorControl({paused:true});
  try{
   const evBeforeV7=mock.state.evidenceUploads.length;
   const v7Poll=await wbV7.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(v7Poll.polled,true,'active-window truncated source_json self-heals from payload.raw without VENDOR_SOURCE_CONTENT_CONFLICT');
   assert.equal(v7Poll.summary.enqueued,2,'BOTH 7-day-old pre-mismarked handled_in_collector=1 sample AND labeled collision sample were reset & ingested');
   // Exactly 3 defect images uploaded: wb-v7-ev-pending + wb-v7-rawonly-pic + wb-v7-nosnap-fail (wb-v7-nosnap-pass 2.00mm skipped via center truth!)
   assert.equal(mock.state.evidenceUploads.length,evBeforeV7+3,'PENDING evidence + active-window raw-only buildPicPath + nosnap FAIL uploaded; 2.00mm nosnap PASS never uploaded');
   const v7State=await wbV7.workbenchState({metric:'WIRE_GAP',device_id:'HY_JX_01'});
   assert.equal(v7State.samples.find(s=>s.record_id==='wb-v7-labeled-collision').chain_code,'STORED');
   assert.equal(v7State.samples.find(s=>s.record_id==='wb-v7-7day-mismarked').chain_code,'STORED');

   // Standalone M08 AutoCollector reading a mixed DB with 99 foreign placeholder rows + row #100 persistent 404/failure + row #101 uploadable owned defect:
   const standaloneDbPath=join(dir,'standalone-m08-mixed.sqlite');
   const standaloneCol=new AutoCollector({
    ...vendorContract.testConfig('WIRE_GAP'),
    deviceId:'HY_JX_01',
    baseUrl:vendorUrl,
    headers:{Authorization:'Bearer '+mock.vendorToken,'X-Sim-Device-Id':'HY_JX_01','X-Sim-Vendor-Source':'pool'},
    platformUrl,
    platformToken:mock.deviceToken,
    queueFile:standaloneDbPath,
    syncImages:true,
   });
   try{
    standaloneCol.imageSupported=true;
    for(let i=0;i<99;i++){
     const fid=`st-foreign-${i}`;
     standaloneCol.db.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
      fid,'SIM-RW-20261211-01',v7Ms,'{"id":"x"}',
      JSON.stringify({record_id:vendorContract.stableId('HY:JX:01',fid),sample_time:new Date(v7Ms).toISOString()}),
      'STORED','{"receipt_status":"STORED"}'
     );
    }
    standaloneCol.db.prepare('INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)').run(
     'SIM-RW-20261211-01',
     JSON.stringify({
      device_id:'HY_JX_01',
      line_id:'SIM-RW-20261211-01',
      task_id:'task-matched-01',
      rule_snapshot:{schema_version:'rule-snapshot.v1',method_id:'test-jx',method_version:'1',approval_state:'APPROVED',comparison:{operator:'LE',lower:null,upper:'3'},parameters:{unit:'mm'}},
     }),
     2,v7Ms,new Date().toISOString()
    );
    // Row #100: owned failing image (broken URL -> throws error, does NOT starve row #101!)
    const brokenPay={...payPendingImg,record_id:vendorContract.stableId('HY_JX_01','wb-v7-broken-100')};
    standaloneCol.db.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
     'wb-v7-broken-100','SIM-RW-20261211-01',v7Ms,'{"id":"wb-v7-broken-100","buildPicPath":"/sys/copperStrip/pic/nonexistent-100.png"}',JSON.stringify(brokenPay),'STORED','{"receipt_status":"STORED"}'
    );
    // Row #101: owned valid defect image!
    standaloneCol.db.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
     'wb-v7-ev-pending','SIM-RW-20261211-01',v7Ms,wirePendingImg,JSON.stringify(payPendingImg),'STORED','{"receipt_status":"STORED"}'
    );
    const evBeforeStandalone=mock.state.evidenceUploads.length;
    await standaloneCol.syncPendingImages({maxBatches:1});
    assert.equal(mock.state.evidenceUploads.length,evBeforeStandalone+1,'standalone AutoCollector processes past 99 foreign placeholders + failing row #100 to upload row #101 in 1 batch');
   }finally{
    standaloneCol.close();
   }

   // (f5) Padded vendor lineId (" SIM-RW-20261211-01 ") with truncated source_json + atomic 100,000 capacity under concurrent OVALITY emitSingle + fail-closed capacity on collector SQLite read error:
   const paddedWireRaw=JSON.stringify({id:'wb-v8-padded-line',lineId:' SIM-RW-20261211-01 ',buildWidth:1.31,buildPicPath:'',dataType:'GAP',dataCreateTime:String(v7Ms+50),createTime:vendorContract.dateText(v7Ms+50,480)});
   const trimmedWireInPayload=JSON.stringify({id:'wb-v8-padded-line',lineId:'SIM-RW-20261211-01',buildWidth:1.31,buildPicPath:'',dataType:'GAP',dataCreateTime:String(v7Ms+50),createTime:vendorContract.dateText(v7Ms+50,480)});
   const paddedPayload={
    ...makeLegacyPayload('HY_JX_01',vendorContract.stableId('HY_JX_01','wb-v8-padded-line'),'wb-v8-padded-line'),
    raw:{schema_version:'inspur-gap-http.v1',data:{vendor_record_json:trimmedWireInPayload}},
   };
   queueV7.db.prepare('INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)').run(
    'wb-v8-padded-line','HY_JX_01',' SIM-RW-20261211-01 ','WIRE_GAP',v7Ms+50,paddedWireRaw,JSON.stringify({source_mode:'WORKBENCH_POOL',metric:'WIRE_GAP',device_id:'HY_JX_01'})
   );
   const padDb=new DatabaseSync(v7TargetPath);
   padDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)').run(
    'wb-v8-padded-line','SIM-RW-20261211-01',v7Ms+50,'{"id":"wb-v8-padded-line"}',JSON.stringify(paddedPayload),'STORED','{"receipt_status":"STORED"}'
   );
   padDb.close();
   const paddedPoll=await wbV7.pollNow('HY_JX_01','WIRE_GAP');
   assert.equal(paddedPoll.polled,true,'whitespace-padded vendor lineId matches trimmed payload.raw.data.vendor_record_json without VENDOR_SOURCE_CONTENT_CONFLICT');

   // Concurrent OVALITY emitSingle starting from 99,999 pending rows: exactly 1 succeeds (100,000), 1 rejects with 429!
   mock.state.edgeCenterConfirmed=false;
   queueV7.db.exec('BEGIN');
   const insCapEdge=queueV7.db.prepare("INSERT INTO sim_workbench_edge_outbox(record_id,device_id,payload_json,local_accepted,local_sample_id,center_state,receipt_json,last_error,updated_at) VALUES(?,'HY-BY-01','{}',1,1,'PENDING',NULL,NULL,'2026-12-11T00:00:00.000Z')");
   for(let i=0;i<99999;i++)insCapEdge.run(`cap-fill-${i}`);
   queueV7.db.exec('COMMIT');
   const settledCap=await Promise.allSettled([
    wbV7.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.0,seat_m:1,speed_m_min:20,jitter:false}),
    wbV7.emitSingle({metric:'OVALITY',device_id:'HY-BY-01',line_id:'',kind:'NORMAL',normal_value:2.1,seat_m:2,speed_m_min:20,jitter:false}),
   ]);
   const fulfilledCap=settledCap.filter(r=>r.status==='fulfilled');
   const rejectedCap=settledCap.filter(r=>r.status==='rejected');
   assert.equal(fulfilledCap.length,1,'only 1 of 2 concurrent OVALITY emits admitted at 99,999');
   assert.equal(rejectedCap.length,1,'second concurrent OVALITY emit rejected at 100,000 cap');
   assert.match(String(rejectedCap[0].reason?.message||''),/100000 条上限/);
   const finalPendingEdgeCount=queueV7.db.prepare("SELECT count(*) AS n FROM sim_workbench_edge_outbox WHERE center_state='PENDING'").get().n;
   assert.equal(finalPendingEdgeCount,100000,'pending edge outbox never exceeds 100,000 under concurrency');

   // Corrupt/locked/inaccessible uncached legacy collector file fails closed (503 QUEUE_CAPACITY_LOCKED) instead of swallowing as ENOENT/0:
   queueV7.db.exec("DELETE FROM sim_workbench_edge_outbox WHERE record_id LIKE 'cap-fill-%'");
   const brokenLegacyFile=`${dbPathV7}.autocollector-BROKEN.sqlite`;
   require('node:fs').writeFileSync(brokenLegacyFile,Buffer.alloc(128,0xff));
   await assert.rejects(
    ()=>wbV7.emitSingle({metric:'WIRE_GAP',device_id:'HY-JX-01',line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.3,seat_m:1,speed_m_min:10,jitter:false}),
    /锁定状态|无法|SQLITE|file is not a database/i,
    'unreadable/corrupt collector DB fails closed during capacity check'
   );
   rmSync(brokenLegacyFile,{force:true});

   // Exclusive-locked collector DB (journal_mode=DELETE + BEGIN EXCLUSIVE) AND non-ENOENT directory collision both fail closed with 503 QUEUE_CAPACITY_LOCKED:
   const exclFile=`${dbPathV7}.autocollector-EXCL.sqlite`;
   const exclHolder=new DatabaseSync(exclFile);
   try{
    exclHolder.exec("PRAGMA journal_mode=DELETE; CREATE TABLE outbox(id TEXT,state TEXT,payload TEXT); INSERT INTO outbox VALUES('e1','PENDING','{}'); BEGIN EXCLUSIVE;");
    await assert.rejects(
     ()=>wbV7.emitSingle({metric:'WIRE_GAP',device_id:'HY-JX-01',line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.3,seat_m:1,speed_m_min:10,jitter:false}),
     /锁定状态/,
     'exclusively locked collector DB fails closed with 503 QUEUE_CAPACITY_LOCKED'
    );
   }finally{
    try{exclHolder.exec('ROLLBACK');}catch{}
    exclHolder.close();
    rmSync(exclFile,{force:true});
   }
   const dirCollisionPath=`${dbPathV7}.autocollector-DIRLOCK.sqlite`;
   require('node:fs').mkdirSync(dirCollisionPath);
   try{
    await assert.rejects(
     ()=>wbV7.emitSingle({metric:'WIRE_GAP',device_id:'HY-JX-01',line_id:'SIM-RW-20261211-01',kind:'NORMAL',normal_value:1.3,seat_m:1,speed_m_min:10,jitter:false}),
     /锁定状态/,
     'SQLITE_CANTOPEN on existing path (non-ENOENT stat) fails closed instead of treating as deleted'
    );
   }finally{
    rmSync(dirCollisionPath,{recursive:true,force:true});
   }
   mock.state.edgeCenterConfirmed=true;
  }finally{
   activeDb=prevActiveV7;
   await wbV7.close();
   queueV7.db.close();
  }
 }finally{
  if(wb)await wb.close();
  if(wb2)await wb2.close();
  if(queue)queue.db.close();
  if(queue2)queue2.db.close();
  await new Promise(r=>mock.vendorServer.close(()=>r()));
  await new Promise(r=>mock.platformServer.close(()=>r()));
  await new Promise(r=>mock.edgeServer.close(()=>r()));
  delete process.env.SIM_VENDOR_BASE_URL;
  delete process.env.SIM_VENDOR_TOKEN;
  delete process.env.OVALITY_EDGE_URL;
  delete process.env.OVALITY_EDGE_INBOUND_TOKEN;
  rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});
 }
});
