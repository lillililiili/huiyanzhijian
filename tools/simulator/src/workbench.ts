import {existsSync,readdirSync,statSync,statfsSync} from 'node:fs';
import {basename,dirname,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import type {Queue} from './queue';
import {DeviceClient,HttpFailure,check,verifyAssignment} from './client';
import {vendorContract,vendorQuery,readVendorPicture} from './vendor-http';
import {observeCable,fixed,insist,ModelError,type Cable,type Defect,type Metric} from './cable-model';
import {detect,buildOpmac170A2DObservation,type Detector} from './device-model';
import {edgeRequest} from './edge-client';
import {ShopfloorDrillRunner} from './shopfloor-drills';

const adapterRoots=[
 process.env.INSPUR_ADAPTER_ROOT,
 resolve('../../adapters/inspur/http'),
 resolve('adapters/inspur/http'),
].filter(Boolean) as string[];
const adapterRoot=adapterRoots.find(p=>existsSync(resolve(p,'auto-collector.cjs')));
if(!adapterRoot)throw Error('ODM auto-collector module missing');
const {AutoCollector}=require(resolve(adapterRoot,'auto-collector.cjs'));
const {isRecordRuleFailure}=require(resolve(adapterRoot,'image-sync.cjs'));
const {OVERLAP,GAP,paths,testConfig,dateText,stableId}=vendorContract;

const RULE_SKIP_REASONS=new Set([
 'INVALID_RECORD_SKIPPED',
 'NON_VALID_RECORD_SKIPPED',
 'MISSING_VALUE_SKIPPED',
 'UNAPPROVED_RULE_SKIPPED',
 'INVALID_RULE_BOUND_SKIPPED',
 'PASS_RECORD_SKIPPED',
]);

const IMAGE_URL_SKIP_REASONS=new Set([
 'EMPTY',
 'LOCAL_DISK_PATH_UNSUPPORTED',
 'CROSS_HOST_BLOCKED',
 'INVALID_BASE_URL',
 'INVALID_URL',
 'UNSUPPORTED_PROTOCOL',
 'EMPTY_IMAGE_BODY',
 'UNSUPPORTED_IMAGE_FORMAT',
]);

const CENTER_VERIFIED_SKIP_REASONS=new Set([
 'CENTER_PASS_RECORD_SKIPPED',
 'CENTER_NOT_EVALUATED_SKIPPED',
]);

const MIN_DISK_FREE_BYTES=16777216n; // 16 MiB
const MAX_PENDING_QUEUE=100000;

const EDGE_STATE_CN:Record<string,string>={
 LOADING:'读取设备状态中',
 IDLE:'已关机待命',
 SYNC_PENDING:'任务同步中',
 WAITING_SCAN:'等待扫码绑定',
 RUNNING:'采集中',
 PAUSED:'已暂停',
 STOPPING:'正在停止',
 ENDED:'已结束',
 FAULT:'采集异常',
 UNSCANNED:'等待订单绑定',
 BOUND:'已绑定待送料',
 CAPTURED:'本次送料已完成',
};

function mulberry32(seed:number):()=>number{
 let a=seed>>>0;
 return ()=>{
  a=(a+0x6d2b79f5)>>>0;
  let t=Math.imul(a^(a>>>15),1|a);
  t=(t+Math.imul(t^(t>>>7),61|t))^t;
  return ((t^(t>>>14))>>>0)/4294967296;
 };
}

function receiptErrorCn(code:string|null|undefined):string{
 if(!code)return '';
 const dict:Record<string,string>={
  TASK_BINDING_UNVERIFIED:'采样时间超出原任务窗口，已转待关联隔离',
  SAMPLE_TIME_UNVERIFIED:'采样时钟异常，已隔离待核实',
  RECORD_PAYLOAD_CONFLICT:'同记录标识内容冲突，拒绝覆盖',
  CAPTURE_SEQUENCE_CONFLICT:'同采集会话序号重复，拒绝覆盖',
  RECORD_INVALID:'记录字段格式不符合契约',
  UNIT_MISMATCH:'测量单位与指标配置不匹配',
  WINDOW_INVALID:'采样窗口定义无效',
  RAW_SCHEMA_UNSUPPORTED:'设备原始报文版本未登记',
  RAW_LIMIT_EXCEEDED:'设备原始报文超出大小限制',
  EVIDENCE_NOT_READY:'关联抓拍图尚未就绪',
  EVIDENCE_SCOPE_MISMATCH:'抓拍图设备归属不匹配',
  DEPENDENCY_UNAVAILABLE:'上游存储短暂不可用，等待重试',
 };
 return dict[code]||'需在后台采集诊断核查';
}

function evaluationReasonCn(qualityResult:string,reasonCode:string|null|undefined):string{
 if(qualityResult==='PASS')return '符合';
 if(qualityResult==='FAIL')return '超限';
 const dict:Record<string,string>={
  DATA_INVALID:'数据无效，未判定',
  DATA_MISSING:'缺测数据，未判定',
  VENDOR_NUMBER_PRECISION_UNSUPPORTED:'超出协议精度，未判定',
  VENDOR_REQUIRED_FIELDS_INVALID:'缺测或无效数据，未判定',
  VENDOR_VALUE_MISSING:'缺测数据，未判定',
  VENDOR_VALUE_INVALID:'数值无效，未判定',
  VENDOR_UNIT_UNCONFIRMED:'单位待确认，未判定',
  SENSOR_NO_OBJECT_ERR6_7:'传感器空料缺测，未判定',
  OPTICAL_SENSOR_BLOCKED:'探头遮挡缺测，未判定',
  DEVICE_PROCESS_WIDTH_MISSING:'设备未上报标准间隙，未判定',
  RULE_UNAPPROVED:'判定规则未就绪，未判定',
  UNAPPROVED_RECIPE:'判定规则未就绪，未判定',
  TASK_BINDING_UNVERIFIED:'待关联隔离，未判定',
  SAMPLE_TIME_UNVERIFIED:'时钟异常隔离，未判定',
  SIMULATED_NOT_APPROVED:'配方未审批，未判定',
 };
 return (reasonCode&&dict[reasonCode])||'平台未判定';
}

type StreamState={
 run_token:string;
 active:boolean;
 device_id:string;
 metric:Metric;
 line_id:string;
 selected_customer_line_id:string;
 interval_ms:number;
 process_width_mm:number|null;
 normal_value:number;
 over_value:number;
 defect_rate_pct:number;
 seat_m:number;
 speed_m_min:number;
 emitted_in_stream:number;
 last_error:string|null;
 in_flight:boolean;
 timer:ReturnType<typeof setInterval>|null;
};

export class WorkbenchManager {
 private collectors=new Map<string,{device_id:string;metric:string;instance:any;legacyFile:string;migratedLegacy:boolean;healedDataVersion:number}>();
 private collectorPaused=false;
 private pollInFlight=new Map<string,Promise<any>>();
 private activePollLeaseOwners=new Map<string,{owner:string;lost:boolean}>();
 private ovalityDeviceLocks=new Map<string,Promise<any>>();
 private edgeFlushLocks=new Map<string,Promise<number>>();
 private lastPollInfo=new Map<string,{at:string;ok:boolean;message:string}>();
 private lastActualPollHttp=new Map<string,{polled_at:string;request_query:any;summary:any}>();
 private needsCheckDevices=new Map<string,Metric>();
 private bgTimer:ReturnType<typeof setInterval>|null=null;
 private idlePollAt=new Map<string,number>();
 private bgBusy=false;
 private bgPromise:Promise<void>|null=null;
 private closing=false;
 private drillExclusiveActive=false;
 private guardEpochSeq=0;
 private pendingDrillGuardAllowedIds=new Map<string,{allowedIds:string[];epoch:number}>();
 private streamStepInFlight=false;
 public readonly drills:ShopfloorDrillRunner;
 private stream:StreamState={
  run_token:'',
  active:false,
  device_id:'HY-JX-01',
  metric:'WIRE_GAP',
  line_id:'',
  selected_customer_line_id:'',
  interval_ms:1500,
  process_width_mm:3.0,
  normal_value:1.35,
  over_value:3.62,
  defect_rate_pct:20,
  seat_m:10,
  speed_m_min:18.5,
  emitted_in_stream:0,
  last_error:null,
  in_flight:false,
  timer:null,
 };

 constructor(
  private readonly queue:Queue,
  private readonly client:DeviceClient,
  private readonly databasePath:string,
  private readonly apiUrl:string,
  private readonly deviceToken:string,
 ){
  this.queue.db.exec(`
   CREATE TABLE IF NOT EXISTS sim_customer_dispatch(
    line_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS sim_workbench_sample(
    record_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    device_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    line_id TEXT NOT NULL,
    selected_customer_line_id TEXT,
    sample_ms INTEGER NOT NULL,
    value_text TEXT,
    unit TEXT NOT NULL,
    data_status TEXT NOT NULL,
    position_m TEXT,
    core_speed TEXT,
    has_pic INTEGER NOT NULL DEFAULT 0,
    handled_in_collector INTEGER NOT NULL DEFAULT 0,
    wire_json TEXT NOT NULL,
    extra_json TEXT,
    created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS sim_workbench_sample_order ON sim_workbench_sample(seq DESC);
   CREATE INDEX IF NOT EXISTS sim_workbench_sample_device ON sim_workbench_sample(device_id,metric,seq DESC);
   CREATE TABLE IF NOT EXISTS sim_workbench_device_count(
    device_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(device_id,metric)
   );
   CREATE TABLE IF NOT EXISTS sim_workbench_verdict_cache(
    record_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    stored_id TEXT,
    task_id TEXT,
    receipt_status TEXT,
    data_status TEXT,
    quality_result TEXT NOT NULL,
    evaluation_reason TEXT,
    eligibility TEXT,
    evaluated_value TEXT,
    sheath_json TEXT,
    fetched_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS sim_workbench_edge_session_v2(
    device_id TEXT NOT NULL,
    edge_run_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    task_code TEXT,
    binding_id TEXT NOT NULL,
    binding_version TEXT NOT NULL,
    snapshot_hash TEXT NOT NULL,
    recipe_version_id TEXT,
    rule_snapshot_json TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    ack_json TEXT NOT NULL,
    capture_session_id TEXT NOT NULL,
    effective_at TEXT NOT NULL,
    distance_mm INTEGER NOT NULL DEFAULT 200,
    sync_revision TEXT NOT NULL DEFAULT '1',
    next_seq INTEGER NOT NULL DEFAULT 1,
    active_now INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(device_id,edge_run_id,binding_id,binding_version)
   );
   CREATE TABLE IF NOT EXISTS sim_workbench_edge_outbox(
    record_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    local_accepted INTEGER NOT NULL DEFAULT 0,
    local_sample_id INTEGER,
    center_state TEXT NOT NULL DEFAULT 'PENDING',
    receipt_json TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
   );
  `);

  const sampleCols=this.queue.db.prepare('PRAGMA table_info(sim_workbench_sample)').all() as Array<{name:string}>;
  if(!sampleCols.some(c=>c.name==='handled_in_collector')){
   this.queue.db.exec('ALTER TABLE sim_workbench_sample ADD COLUMN handled_in_collector INTEGER NOT NULL DEFAULT 0');
  }
  this.queue.db.exec('CREATE INDEX IF NOT EXISTS sim_workbench_unpolled ON sim_workbench_sample(device_id,metric,handled_in_collector,sample_ms ASC,record_id ASC)');

  const hasLegacyEdgeSess=this.queue.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sim_workbench_edge_session'").get();
  if(hasLegacyEdgeSess){
   this.queue.db.exec(`
    INSERT OR IGNORE INTO sim_workbench_edge_session_v2(
     device_id,edge_run_id,task_id,task_code,binding_id,binding_version,snapshot_hash,
     recipe_version_id,rule_snapshot_json,connection_id,ack_json,capture_session_id,
     effective_at,distance_mm,sync_revision,next_seq,active_now,updated_at
    )
    SELECT
     device_id,edge_run_id,task_id,task_code,binding_id,binding_version,snapshot_hash,
     recipe_version_id,rule_snapshot_json,connection_id,ack_json,capture_session_id,
     effective_at,distance_mm,sync_revision,next_seq,1,updated_at
    FROM sim_workbench_edge_session
   `);
  }

  // Backfill O(1) per-device count summary table once if empty.
  const hasCounts=this.queue.db.prepare('SELECT 1 FROM sim_workbench_device_count LIMIT 1').get();
  if(!hasCounts){
   this.queue.db.exec(`
    INSERT OR REPLACE INTO sim_workbench_device_count(device_id,metric,total)
    SELECT device_id,metric,count(*) FROM sim_workbench_sample GROUP BY device_id,metric
   `);
  }

  this.queue.db.exec(`
   CREATE TABLE IF NOT EXISTS sim_drill_guard_state(
    device_id TEXT PRIMARY KEY,
    allowed_json TEXT NOT NULL,
    guard_epoch INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
   );
  `);
  const savedGuards=this.queue.db.prepare('SELECT device_id,allowed_json,guard_epoch FROM sim_drill_guard_state').all() as any[];
  for(const g of savedGuards){
   let arr:string[]=[];
   try{const parsed=JSON.parse(g.allowed_json);if(Array.isArray(parsed))arr=parsed.filter((x:any)=>typeof x==='string');}catch{}
   const ep=Math.max(1,Number(g.guard_epoch||1));
   this.guardEpochSeq=Math.max(this.guardEpochSeq,ep);
   this.pendingDrillGuardAllowedIds.set(String(g.device_id),{allowedIds:arr,epoch:ep});
  }

  this.seedDirtyDevicesFromDisk();

  if(process.env.SIM_VENDOR_BASE_URL&&process.env.SIM_VENDOR_TOKEN){
   this.bgTimer=setInterval(()=>{
    if(this.closing||this.collectorPaused||this.bgBusy)return;
    void this.backgroundReconcile();
   },2500);
   this.bgTimer.unref();
  }
  this.drills=new ShopfloorDrillRunner({
   db:this.queue.db,
   apiUrl:this.apiUrl,
   platformUrl:process.env.SIM_PLATFORM_URL||'http://127.0.0.1:4181',
   deviceToken:this.deviceToken,
   hasActiveStream:(deviceId:string)=>Boolean(this.stream.active&&this.stream.device_id===deviceId),
   activeStreamLineId:(deviceId:string)=>this.stream.active&&this.stream.device_id===deviceId?String(this.stream.line_id||''):'',
   prepareForDrill:async(deviceId:string,allowStopStream=false,confirmedStreamToken:string|null=null)=>{
    const wasCollectorPaused=this.collectorPaused;
    this.drillExclusiveActive=true;
    try{
     if(this.stream.active&&this.stream.device_id===deviceId){
      const curTok=String(this.stream.run_token||'');
      if(!allowStopStream||!confirmedStreamToken||confirmedStreamToken!==curTok){
       this.drillExclusiveActive=false;
       return {wasCollectorPaused,streamActiveBlocked:true,streamLine:String(this.stream.line_id||'连续发数'),streamToken:curTok};
      }
      this.stopStreamIfMatchesDevice(deviceId,null);
     }
     this.collectorPaused=true;
     for(let i=0;i<60&&(this.stream.in_flight||this.streamStepInFlight);i++)await new Promise(r=>setTimeout(r,50));
     const inflight=this.pollInFlight.get(deviceId);
     if(inflight)await inflight.catch(()=>{});
     if(this.bgPromise)await this.bgPromise.catch(()=>{});
     return {wasCollectorPaused,streamActiveBlocked:false,streamLine:'',streamToken:''};
    }catch(err){
     this.drillExclusiveActive=false;
     this.collectorPaused=wasCollectorPaused;
     throw err;
    }
   },
   inspectManualBacklog:(deviceId:string)=>{
    const rawUnpolled=this.queue.db.prepare(
     "SELECT record_id,line_id,extra_json FROM sim_workbench_sample WHERE device_id=? AND metric='WIRE_GAP' AND handled_in_collector=0 ORDER BY seq ASC"
    ).all(deviceId) as any[];
    const ids:string[]=[];
    const lines=new Set<string>();
    const taskIds=new Set<string>();
    for(const r of rawUnpolled){
     let isDrill=false;
     if(r.extra_json){try{isDrill=Boolean(JSON.parse(r.extra_json)?.drill);}catch{}}
     const lid=String(r.line_id||'').trim();
     if(!isDrill&&!lid.toUpperCase().startsWith('SIM-DRILL-')){
      ids.push(`wb:${r.record_id}`);
      lines.add(lid||'未填单号');
     }
    }
    const col=this.ensureOdmCollector(deviceId,'WIRE_GAP');
    if(col?.db){
     const pendOut=col.db.prepare("SELECT id,line_id,payload FROM outbox WHERE state='PENDING'").all() as any[];
     for(const o of pendOut){
      const lid=String(o.line_id||'').trim();
      if(!lid.toUpperCase().startsWith('SIM-DRILL-')){
       ids.push(`out:${o.id}`);
       lines.add(lid||'待上传记录');
       if(o.payload){try{const tid=JSON.parse(o.payload)?.task_id;if(typeof tid==='string'&&tid.trim())taskIds.add(tid.trim());}catch{}}
      }
     }
     const cwRows=col.db.prepare('SELECT id,source_json FROM clock_wait WHERE device_id=?').all(deviceId) as any[];
     for(const cw of cwRows){
      let lid='';
      if(cw.source_json){try{lid=String(JSON.parse(cw.source_json)?.lineId||'').trim();}catch{}}
      if(!lid.toUpperCase().startsWith('SIM-DRILL-')){
       ids.push(`cw:${cw.id}`);
       lines.add(lid||'快钟暂存');
      }
     }
    }
    return {ids,lines:[...lines],taskIds:[...taskIds]};
   },
   beginFormalDrillGuard:(deviceId:string)=>{
    this.setDrillGuard(deviceId,[]);
   },
   restoreAfterDrill:(wasCollectorPaused:boolean,protectGuard?:{deviceId:string;allowedIds:string[]}|null)=>{
    this.drillExclusiveActive=false;
    this.collectorPaused=wasCollectorPaused;
    if(protectGuard){
     this.setDrillGuard(protectGuard.deviceId,protectGuard.allowedIds);
     return;
    }
    this.clearAllDrillGuards();
    if(!this.collectorPaused){
     this.seedDirtyDevicesFromDisk();
     void this.backgroundReconcile();
    }
   },
   pollDeviceNow:(deviceId:string,opts?:{keepSession?:boolean;allowedRunningTaskIds?:string[]})=>this.pollNow(deviceId,'WIRE_GAP',{fromDrill:true,...opts}),
   getOdmCollector:(deviceId:string)=>this.ensureOdmCollector(deviceId,'WIRE_GAP'),
   syncHandled:(deviceId:string)=>{
    const col=this.ensureOdmCollector(deviceId,'WIRE_GAP');
    if(col)this.syncHandledFlags(deviceId,'WIRE_GAP',col);
   },
   bumpCount:(deviceId:string,delta:number)=>this.bumpDeviceCount(deviceId,'WIRE_GAP',delta),
   nextWorkbenchSeq:()=>this.nextSeq(),
  });
 }

 private seedDirtyDevicesFromDisk(){
  // On startup or collector resume, inspect every distinct (device_id, metric) across sim_workbench_sample,
  // vendor_http_sample, AND any pre-existing/legacy .autocollector-*.sqlite files on disk so historical M08
  // PENDING outbox rows and unarchived images are migrated, counted in assertStorageCapacity, and drained.
  const odmDevices=new Map<string,Metric>();
  const allDevices=this.queue.db.prepare(
   'SELECT DISTINCT device_id,metric FROM sim_workbench_sample'
  ).all() as Array<{device_id:string;metric:Metric}>;
  for(const r of allDevices){
   this.needsCheckDevices.set(r.device_id,r.metric);
   if(r.metric===GAP||r.metric===OVERLAP)odmDevices.set(r.device_id,r.metric);
  }
  const vendorDevices=this.queue.db.prepare(
   "SELECT DISTINCT device_id,metric FROM vendor_http_sample WHERE metric IN ('WIRE_GAP','SHIELD_OVERLAP_RATE')"
  ).all() as Array<{device_id:string;metric:Metric}>;
  for(const r of vendorDevices){
   if(!odmDevices.has(r.device_id))odmDevices.set(r.device_id,r.metric);
   if(!this.needsCheckDevices.has(r.device_id))this.needsCheckDevices.set(r.device_id,r.metric);
  }
  try{
   const absDb=resolve(this.databasePath);
   const dir=dirname(absDb);
   const prefix=`${basename(absDb)}.autocollector-`;
   if(existsSync(dir)){
    for(const name of readdirSync(dir)){
     if(!name.startsWith(prefix)||!name.endsWith('.sqlite'))continue;
     let inspectDb:DatabaseSync|null=null;
     try{
      inspectDb=new DatabaseSync(resolve(dir,name),{readOnly:true} as any);
      const hasOut=inspectDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get();
      if(!hasOut)continue;
      const rows=inspectDb.prepare("SELECT payload FROM outbox WHERE payload LIKE '%\"device_id\"%'").all() as Array<{payload:string}>;
      for(const sampleRow of rows){
       if(!sampleRow?.payload)continue;
       try{
        const parsed=JSON.parse(sampleRow.payload);
        const devId=typeof parsed?.device_id==='string'?parsed.device_id:'';
        const mCode=parsed?.values?.[0]?.metric_code;
        if(devId&&/^[A-Za-z0-9._:-]{1,128}$/.test(devId)&&(mCode===GAP||mCode===OVERLAP)){
         if(!odmDevices.has(devId))odmDevices.set(devId,mCode);
         if(!this.needsCheckDevices.has(devId))this.needsCheckDevices.set(devId,mCode);
        }
       }catch{}
      }
      // Also recognize injective legacy filenames (.autocollector-HY-JX-01.sqlite) when outbox only had placeholder rows.
      const tail=name.slice(prefix.length,-'.sqlite'.length);
      if(/^[A-Za-z0-9.-]{1,128}$/.test(tail)&&!/-[0-9a-f]{12}$/.test(tail)&&!odmDevices.has(tail)){
       const mCode=this.resolveMetricForDevice(tail);
       if(mCode===GAP||mCode===OVERLAP){
        odmDevices.set(tail,mCode);
        if(!this.needsCheckDevices.has(tail))this.needsCheckDevices.set(tail,mCode);
       }
      }
     }catch{}finally{
      try{inspectDb?.close();}catch{}
     }
    }
   }
  }catch{}

  for(const [devId,mCode] of odmDevices.entries()){
   try{this.ensureOdmCollector(devId,mCode);}catch{}
  }

  const pendingEdge=this.queue.db.prepare(
   "SELECT DISTINCT device_id FROM sim_workbench_edge_outbox WHERE center_state='PENDING'"
  ).all() as Array<{device_id:string}>;
  for(const r of pendingEdge)this.needsCheckDevices.set(r.device_id,'OVALITY');
 }

 private collectorPendingImgCount(collector:any):number{
  // Mirrors M08 AutoCollector's exact syncImages criteria (including STORED rows where crash happened before evidence_sync row creation).
  return Number((collector.db.prepare(
   "SELECT count(*) AS n FROM outbox o LEFT JOIN evidence_sync e ON e.id=o.id WHERE o.state='STORED' AND (e.state IS NULL OR e.state IN ('PENDING','RETRYABLE'))"
  ).get() as any)?.n||0);
 }

 private assertStorageCapacity(incomingCount=1,insideQueueTx=false){
  try{
   const targetPath=existsSync(this.databasePath)?this.databasePath:dirname(resolve(this.databasePath));
   const disk=statfsSync(targetPath,{bigint:true});
   if(disk.bavail*disk.bsize<MIN_DISK_FREE_BYTES){
    throw new ModelError(507,'DISK_SPACE_LOW','磁盘剩余空间低于 16 MiB，已停止生成新数据并保留现有队列');
   }
  }catch(e){
   if(e instanceof ModelError)throw e;
  }
  if(!insideQueueTx&&this.collectors.size===0&&process.env.SIM_VENDOR_BASE_URL&&process.env.SIM_VENDOR_TOKEN){
   this.seedDirtyDevicesFromDisk();
  }
  const unpolled=Number((this.queue.db.prepare('SELECT count(*) AS n FROM sim_workbench_sample WHERE handled_in_collector=0').get() as any)?.n||0);
  const pendingEdge=Number((this.queue.db.prepare("SELECT count(*) AS n FROM sim_workbench_edge_outbox WHERE center_state='PENDING'").get() as any)?.n||0);
  let pendingM08Outbox=0;
  const isMissingFileErr=(err:any,filePath?:string)=>{
   if(err&&err.code==='ENOENT')return true;
   if(!filePath)return false;
   try{
    statSync(filePath);
    return false;
   }catch(stErr:any){
    return Boolean(stErr&&stErr.code==='ENOENT');
   }
  };
  try{
   const absDb=resolve(this.databasePath);
   const dir=dirname(absDb);
   const prefix=`${basename(absDb)}.autocollector-`;
   let rawDirNames:string[]=[];
   try{
    rawDirNames=readdirSync(dir);
   }catch(dirErr:any){
    if(!dirErr||dirErr.code!=='ENOENT')throw dirErr;
   }
   const diskNames=rawDirNames.filter(n=>n.startsWith(prefix)&&n.endsWith('.sqlite'));
   const legacyNames=diskNames.filter(n=>!/-[0-9a-f]{12}\.sqlite$/.test(n));
   const hashedNames=diskNames.filter(n=>/-[0-9a-f]{12}\.sqlite$/.test(n));
   const openTargetPaths=new Set<string>();
   for(const entry of this.collectors.values()){
    if(entry.instance?.config?.queueFile)openTargetPaths.add(resolve(entry.instance.config.queueFile));
   }

   if(legacyNames.length===0&&hashedNames.every(n=>openTargetPaths.has(resolve(dir,n)))){
    // Fast steady-state path: all collector DBs are active hashed instances with zero legacy files on disk.
    for(const entry of this.collectors.values()){
     pendingM08Outbox+=Number((entry.instance.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='PENDING'").get() as any)?.n||0);
    }
   }else{
    // Exact deduplicated pending-record accounting across cached + evicted hashed target DBs and shared/partial legacy DBs:
    const pendingRecordIds=new Set<string>();
    const nonPendingRecordIds=new Set<string>();
    const migratedMarkers=new Set<string>();
    const collectFromTargetDb=(db:any,tag:string)=>{
     const hasOut=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get();
     if(hasOut){
      const rows=db.prepare(
       "SELECT id,state,CASE WHEN json_valid(payload) THEN json_extract(payload,'$.record_id') ELSE NULL END AS rid FROM outbox"
      ).all() as Array<{id:string;state:string;rid:string|null}>;
      for(const r of rows){
       const key=typeof r.rid==='string'&&r.rid.length>0?r.rid:`tgt:${tag}:${r.id}`;
       if(r.state==='PENDING'){
        if(!nonPendingRecordIds.has(key))pendingRecordIds.add(key);
       }else{
        nonPendingRecordIds.add(key);
        pendingRecordIds.delete(key);
       }
      }
     }
     const hasMeta=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
     if(hasMeta){
      const mRows=db.prepare("SELECT k FROM meta WHERE k LIKE 'migrated_v8:%' AND v='1'").all() as Array<{k:string}>;
      for(const m of mRows)migratedMarkers.add(String(m.k));
     }
    };

    for(const entry of this.collectors.values()){
     collectFromTargetDb(entry.instance.db,entry.device_id);
    }
    for(const name of hashedNames){
     const fullPath=resolve(dir,name);
     if(openTargetPaths.has(fullPath))continue;
     let inspectDb:DatabaseSync|null=null;
     try{
      inspectDb=new DatabaseSync(fullPath,{readOnly:true} as any);
      collectFromTargetDb(inspectDb,fullPath);
     }catch(err){
      if(!isMissingFileErr(err,fullPath))throw err;
     }finally{
      try{inspectDb?.close();}catch{}
     }
    }
    for(const name of legacyNames){
     const fullPath=resolve(dir,name);
     let inspectDb:DatabaseSync|null=null;
     try{
      inspectDb=new DatabaseSync(fullPath,{readOnly:true} as any);
      const hasOut=inspectDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get();
      if(hasOut){
       const rows=inspectDb.prepare(
        "SELECT id,CASE WHEN json_valid(payload) THEN json_extract(payload,'$.device_id') ELSE NULL END AS dev_id,CASE WHEN json_valid(payload) THEN json_extract(payload,'$.record_id') ELSE NULL END AS rid FROM outbox WHERE state='PENDING'"
       ).all() as Array<{id:string;dev_id:string|null;rid:string|null}>;
       for(const r of rows){
        if(typeof r.dev_id==='string'&&r.dev_id.length>0){
         const mk='migrated_v8:'+createHash('sha256').update(r.dev_id).digest('hex').slice(0,16);
         if(migratedMarkers.has(mk))continue;
        }
        const key=typeof r.rid==='string'&&r.rid.length>0?r.rid:`leg:${fullPath}:${r.id}`;
        if(!nonPendingRecordIds.has(key))pendingRecordIds.add(key);
       }
      }
     }catch(err){
      if(!isMissingFileErr(err,fullPath))throw err;
     }finally{
      try{inspectDb?.close();}catch{}
     }
    }
    pendingM08Outbox=pendingRecordIds.size;
   }
  }catch(err){
   if(err instanceof ModelError)throw err;
   throw new ModelError(503,'QUEUE_CAPACITY_LOCKED','采集器本地队列正在并发写入或处于锁定状态，暂缓新增模拟数据以保障 100000 条容量上限');
  }
  if(unpolled+pendingEdge+pendingM08Outbox+incomingCount>MAX_PENDING_QUEUE){
   throw new ModelError(429,'QUEUE_CAPACITY_REACHED','待处理模拟队列（含采集器待补传队列）已达 100000 条上限，请先恢复连接排空积压队列');
  }
 }

 private stopStreamIfMatchesDevice(deviceId:string,reason?:string|null){
  if(this.stream.device_id===deviceId){
   const wasActive=this.stream.active;
   if(this.stream.timer){clearInterval(this.stream.timer);this.stream.timer=null;}
   this.stream.run_token='';
   this.stream.active=false;
   this.stream.in_flight=false;
   this.stream.line_id='';
   this.stream.selected_customer_line_id='';
   this.stream.seat_m=0;
   this.stream.emitted_in_stream=0;
   if(reason!==undefined){
    this.stream.last_error=reason;
   }else if(wasActive){
    this.stream.last_error='设备授权已变更，连续产出已自动停止';
   }
  }
 }

 private async refreshAuthorizedDevices():Promise<Set<string>>{
  try{
   const prof=(await this.client.request('/ingestion/profile','ProfileResponse')).data;
   if(prof?.data_environment!=='SIMULATED'){
    throw new ModelError(403,'SOURCE_NOT_ALLOWED','当前设备凭据不是模拟环境凭据');
   }
   const allowed=new Set<string>((prof.devices||[]).map((d:any)=>String(d.device_id)));
   if(!allowed.has(this.stream.device_id)){
    this.stopStreamIfMatchesDevice(this.stream.device_id);
   }
   return allowed;
  }catch(e){
   if(e instanceof ModelError)throw e;
   if(e instanceof HttpFailure&&(e.status===401||e.status===403)){
    throw new ModelError(e.status,'DEVICE_AUTH_DENIED','模拟设备凭据已失效或无访问权限');
   }
   throw new ModelError(503,'AUTH_PROFILE_UNAVAILABLE','暂时无法向主平台（4192）核验模拟设备授权范围，请确认平台服务在线');
  }
 }

 async assertDeviceAuthorized(deviceId:string,_forceFresh=false){
  const allowed=await this.refreshAuthorizedDevices();
  if(!allowed.has(deviceId)){
   this.stopStreamIfMatchesDevice(deviceId);
   throw new ModelError(403,'DEVICE_OUT_OF_SCOPE',`当前模拟设备凭据未授权访问设备“${deviceId}”的记录`);
  }
 }

 private assertActivePollLease(deviceId:string){
  const cur=this.activePollLeaseOwners.get(deviceId);
  if(!cur)return;
  if(cur.lost||this.hasActiveWebExecution(deviceId)){
   cur.lost=true;
   const err=new Error('设备采集租约已移交其他进程，当前轮询已中止') as any;
   err.abortBatch=true;
   throw err;
  }
  const row=this.queue.db.prepare('SELECT owner,expires_at FROM producer_lease WHERE device_id=?').get(deviceId) as any;
  if(!row||row.owner!==cur.owner||Number(row.expires_at)<=Date.now()){
   cur.lost=true;
   const err=new Error('设备采集租约已失效，当前轮询已中止') as any;
   err.abortBatch=true;
   throw err;
  }
 }

 private hasValidScalarInPayload(payloadText:string):boolean{
  try{
   const parsed=JSON.parse(payloadText);
   const v=parsed?.values?.[0]?.value;
   return parsed?.data_status==='VALID'&&v!==null&&v!==undefined&&String(v).trim()!=='';
  }catch{
   return false;
  }
 }

 private isOwnedOutboxPayload(deviceId:string,rowId:string,payloadText:string):boolean{
  try{
   const parsed=JSON.parse(payloadText);
   if(typeof parsed?.device_id==='string'&&parsed.device_id.length>0){
    return parsed.device_id===deviceId;
   }
   if(typeof parsed?.record_id==='string'&&parsed.record_id.length>0){
    return stableId(deviceId,rowId)===parsed.record_id;
   }
   return false;
  }catch{
   return false;
  }
 }

 private isOwnedBindingJson(deviceId:string,bindingJson:string|null|undefined):any|null{
  if(!bindingJson)return null;
  try{
   const parsed=JSON.parse(bindingJson);
   if(parsed&&typeof parsed==='object'&&typeof parsed.device_id==='string'&&parsed.device_id===deviceId){
    return parsed;
   }
   return null;
  }catch{
   return null;
  }
 }

 private readDbDataVersion(db:any):number{
  try{
   return Number((db.prepare('PRAGMA data_version').get() as any)?.data_version||0);
  }catch{
   return 0;
  }
 }

 private wouldRuleCheckAllowEvidence(record:any,ruleSnapshot:any):boolean{
  if(!record||typeof record!=='object')return false;
  if(record.data_status!==undefined||ruleSnapshot!==undefined){
   return Boolean(isRecordRuleFailure(record,ruleSnapshot)?.isFail);
  }
  return true;
 }

 private findStaleSkippedEvidenceIds(deviceId:string,targetDb:any):string[]{
  const hasEv=targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_sync'").get();
  const hasOut=targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get();
  if(!hasEv||!hasOut)return [];
  const hasBind=Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='line_binding'").get());
  const ruleByTask=new Map<string,any>();
  if(hasBind){
   const bRows=targetDb.prepare(
    'SELECT binding_json FROM binding_history WHERE device_id=? UNION ALL SELECT binding_json FROM line_binding'
   ).all(deviceId) as Array<{binding_json:string}>;
   for(const br of bRows){
    const ownedObj=this.isOwnedBindingJson(deviceId,br.binding_json);
    if(ownedObj?.task_id)ruleByTask.set(ownedObj.task_id,ownedObj);
   }
  }

  const rows=targetDb.prepare(
   `SELECT e.id,e.detail,
           CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.task_id') ELSE NULL END AS task_id,
           CASE WHEN json_valid(o.payload) THEN json_type(o.payload) ELSE NULL END AS p_type,
           CASE WHEN json_valid(o.payload) THEN json_type(o.payload,'$.data_status') ELSE NULL END AS d_type,
           CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.data_status') ELSE NULL END AS d_status,
           CASE WHEN json_valid(o.payload) THEN json_type(o.payload,'$.values[0].value') ELSE NULL END AS v_type,
           CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.values[0].value') ELSE NULL END AS v_val,
           CASE WHEN e.detail='EMPTY' THEN
            COALESCE(
             CASE WHEN json_valid(o.source_json) AND json_type(o.source_json,'$.buildPicPath')='text'
                  THEN TRIM(json_extract(o.source_json,'$.buildPicPath'))
                  ELSE NULL END,
             CASE WHEN json_valid(o.payload)
                   AND json_type(o.payload,'$.raw.data.vendor_record_json')='text'
                   AND json_valid(json_extract(o.payload,'$.raw.data.vendor_record_json'))
                  THEN TRIM(COALESCE(json_extract(json_extract(o.payload,'$.raw.data.vendor_record_json'),'$.buildPicPath'),''))
                  ELSE '' END
            )
           ELSE '' END AS pic_path
    FROM evidence_sync e
    JOIN outbox o ON o.id=e.id
    WHERE e.state='SKIPPED'
      AND NOT (e.detail='EMPTY' AND json_valid(o.source_json) AND COALESCE(json_type(o.source_json,'$.buildPicPath'),'')='text' AND TRIM(COALESCE(json_extract(o.source_json,'$.buildPicPath'),''))='')`
  ).all() as Array<{
   id:string;
   detail:string|null;
   task_id:string|null;
   p_type:string|null;
   d_type:string|null;
   d_status:any;
   v_type:string|null;
   v_val:any;
   pic_path:string;
  }>;

  const staleIds:string[]=[];
  for(const r of rows){
   const detail=String(r.detail||'');
   if(CENTER_VERIFIED_SKIP_REASONS.has(detail))continue;
   if(!RULE_SKIP_REASONS.has(detail)&&!IMAGE_URL_SKIP_REASONS.has(detail)){
    staleIds.push(String(r.id));
    continue;
   }
   const rec=r.p_type==='object'
    ?{
      ...(r.d_type!==null?{data_status:r.d_status}:{}),
      ...(r.v_type!==null?{values:[{value:r.v_val}]}:{}),
     }
    :null;
   const bInfo=ruleByTask.get(String(r.task_id||''));
   if(bInfo&&'rule_snapshot' in bInfo){
    const ruleSnapshot=bInfo.rule_snapshot;
    if(RULE_SKIP_REASONS.has(detail)){
     if(this.wouldRuleCheckAllowEvidence(rec,ruleSnapshot))staleIds.push(String(r.id));
    }else if(detail==='EMPTY'){
     if(String(r.pic_path||'').length>0&&this.wouldRuleCheckAllowEvidence(rec,ruleSnapshot))staleIds.push(String(r.id));
    }
   }else{
    const basic=isRecordRuleFailure(rec,undefined);
    if(detail==='EMPTY'){
     if(String(r.pic_path||'').length>0&&(basic?.isFail||(rec!==null&&r.d_type===null)))staleIds.push(String(r.id));
    }else if(['PASS_RECORD_SKIPPED','UNAPPROVED_RULE_SKIPPED','INVALID_RULE_BOUND_SKIPPED'].includes(detail)){
     // Local rule skip without an owned line_binding is unverified/foreign; AutoCollector will verify read-only against center evaluations!
     if(basic?.isFail||(rec!==null&&r.d_type===null))staleIds.push(String(r.id));
    }else if(RULE_SKIP_REASONS.has(detail)){
     if(basic?.isFail)staleIds.push(String(r.id));
    }
   }
  }
  return staleIds;
 }

 /**
  * Self-heals targetDb inside an atomic write transaction (NO swallowed write errors: throws on SQLITE_BUSY/READONLY
  * so ensureOdmCollector fails closed instead of exposing an unhealed collector instance):
  * 1) Purges any unowned/foreign line_binding (including bindings missing device_id) and any foreign outbox row.
  * 2) Re-evaluates all SKIPPED evidence_sync rows against actual owned outbox + rightful deviceId rule_snapshot,
  *    deleting any stale PASS_RECORD_SKIPPED / MISSING_VALUE_SKIPPED / corrupt non-skip detail residue.
  */
 private healTargetCollectorDb(deviceId:string,targetDb:any):Set<string>{
  const purgedLines=new Set<string>();
  const hasBind=Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='line_binding'").get());
  if(hasBind){
   const rows=targetDb.prepare('SELECT line_id,binding_json FROM line_binding').all() as Array<{line_id:string;binding_json:string}>;
   for(const r of rows){
    if(!this.isOwnedBindingJson(deviceId,r.binding_json)){
     purgedLines.add(r.line_id);
    }
   }
  }
  const foreignOutboxIds:string[]=[];
  const hasOut=Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get());
  if(hasOut){
   const suspectRows=targetDb.prepare(
    "SELECT id,payload FROM outbox WHERE NOT json_valid(payload) OR COALESCE(json_extract(payload,'$.device_id'),'')!=?"
   ).all(deviceId) as Array<{id:string;payload:string}>;
   for(const o of suspectRows){
    if(!this.isOwnedOutboxPayload(deviceId,String(o.id),o.payload)){
     foreignOutboxIds.push(String(o.id));
    }
   }
  }
  const staleEvIds=this.findStaleSkippedEvidenceIds(deviceId,targetDb);
  const hasSkip=Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skipped_unlabeled'").get());
  const badSkippedIds:string[]=[];
  if(hasSkip){
   const skipRows=targetDb.prepare(
    "SELECT id FROM skipped_unlabeled WHERE COALESCE(reason,'')!='DEFAULT_FIXED_LINE_ID' AND json_valid(source_json) AND TRIM(COALESCE(json_extract(source_json,'$.lineId'),''))!=''"
   ).all() as Array<{id:string}>;
   for(const sr of skipRows)badSkippedIds.push(String(sr.id));
   const checkLabeledLocal=this.queue.db.prepare(
    "SELECT 1 FROM sim_workbench_sample WHERE device_id=? AND record_id=? AND length(TRIM(line_id))>0 AND TRIM(line_id)!='1' LIMIT 1"
   );
   const allSkips=targetDb.prepare('SELECT id,reason FROM skipped_unlabeled').all() as Array<{id:string;reason?:string}>;
   for(const sr of allSkips){
    if(sr.reason==='DEFAULT_FIXED_LINE_ID'){
     if(checkLabeledLocal.get(deviceId,String(sr.id)))badSkippedIds.push(String(sr.id));
    }else{
     const anyLabel=this.queue.db.prepare('SELECT 1 FROM sim_workbench_sample WHERE device_id=? AND record_id=? AND length(TRIM(line_id))>0 LIMIT 1').get(deviceId,String(sr.id));
     if(anyLabel)badSkippedIds.push(String(sr.id));
    }
   }
  }

  if(purgedLines.size>0||foreignOutboxIds.length>0||staleEvIds.length>0||badSkippedIds.length>0){
   const txPurgedLines=new Set<string>();
   targetDb.exec('BEGIN IMMEDIATE');
   try{
    // Re-evaluate ownership INSIDE the BEGIN IMMEDIATE exclusive write lock so a concurrent connection that updated
    // a row to an owned payload right before lock acquisition can NEVER be deleted by a pre-lock ID list!
    if(hasBind){
     const curBinds=targetDb.prepare('SELECT line_id,binding_json FROM line_binding').all() as Array<{line_id:string;binding_json:string}>;
     for(const r of curBinds){
      if(!this.isOwnedBindingJson(deviceId,r.binding_json))txPurgedLines.add(r.line_id);
     }
     if(txPurgedLines.size>0){
      const delBind=targetDb.prepare('DELETE FROM line_binding WHERE line_id=?');
      for(const lid of txPurgedLines)delBind.run(lid);
      const hasMeta=Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get());
      if(hasMeta){
       const act=targetDb.prepare("SELECT v FROM meta WHERE k='active_line_id'").get() as any;
       if(act?.v&&txPurgedLines.has(String(act.v))){
        targetDb.prepare("DELETE FROM meta WHERE k='active_line_id'").run();
       }
      }
     }
    }
    if(hasSkip){
     const txBadSkips=new Set<string>();
     const skipRowsTx=targetDb.prepare(
      "SELECT id FROM skipped_unlabeled WHERE COALESCE(reason,'')!='DEFAULT_FIXED_LINE_ID' AND json_valid(source_json) AND TRIM(COALESCE(json_extract(source_json,'$.lineId'),''))!=''"
     ).all() as Array<{id:string}>;
     for(const sr of skipRowsTx)txBadSkips.add(String(sr.id));
     const checkNonDefTx=this.queue.db.prepare(
      "SELECT 1 FROM sim_workbench_sample WHERE device_id=? AND record_id=? AND length(TRIM(line_id))>0 AND TRIM(line_id)!='1' LIMIT 1"
     );
     const checkAnyLabelTx=this.queue.db.prepare(
      'SELECT 1 FROM sim_workbench_sample WHERE device_id=? AND record_id=? AND length(TRIM(line_id))>0 LIMIT 1'
     );
     const allSkipsTx=targetDb.prepare('SELECT id,reason FROM skipped_unlabeled').all() as Array<{id:string;reason?:string}>;
     for(const sr of allSkipsTx){
      const hit=sr.reason==='DEFAULT_FIXED_LINE_ID'
       ?checkNonDefTx.get(deviceId,String(sr.id))
       :checkAnyLabelTx.get(deviceId,String(sr.id));
      if(hit)txBadSkips.add(String(sr.id));
     }
     if(txBadSkips.size>0){
      const delSkip=targetDb.prepare('DELETE FROM skipped_unlabeled WHERE id=?');
      for(const sid of txBadSkips)delSkip.run(sid);
     }
    }
    const hasEv=Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_sync'").get());
    if(hasOut){
     const suspectTx=targetDb.prepare(
      "SELECT id,payload FROM outbox WHERE NOT json_valid(payload) OR COALESCE(json_extract(payload,'$.device_id'),'')!=?"
     ).all(deviceId) as Array<{id:string;payload:string}>;
     const txForeignIds:string[]=[];
     for(const o of suspectTx){
      if(!this.isOwnedOutboxPayload(deviceId,String(o.id),o.payload))txForeignIds.push(String(o.id));
     }
     if(txForeignIds.length>0){
      const delOut=targetDb.prepare('DELETE FROM outbox WHERE id=?');
      const delOutEv=hasEv?targetDb.prepare('DELETE FROM evidence_sync WHERE id=?'):null;
      for(const oid of txForeignIds){
       delOutEv?.run(oid);
       delOut.run(oid);
      }
     }
    }
    if(hasEv){
     const postPurgeStaleIds=this.findStaleSkippedEvidenceIds(deviceId,targetDb);
     const delEv=targetDb.prepare("DELETE FROM evidence_sync WHERE id=? AND state='SKIPPED'");
     for(const eid of postPurgeStaleIds)delEv.run(eid);
    }
    targetDb.exec('COMMIT');
    return txPurgedLines;
   }catch(err){
    try{targetDb.exec('ROLLBACK');}catch{}
    throw err;
   }
  }
  return purgedLines;
 }

 private healTargetWithStableDataVersion(deviceId:string,targetDb:any):number{
  for(let pass=0;pass<3;pass++){
   const dvBefore=this.readDbDataVersion(targetDb);
   this.healTargetCollectorDb(deviceId,targetDb);
   const dvAfter=this.readDbDataVersion(targetDb);
   if(dvAfter===dvBefore)return dvBefore;
  }
  this.healTargetCollectorDb(deviceId,targetDb);
  return -1;
 }

 private migrateLegacyCollectorIfOwned(deviceId:string,legacyFile:string,targetDb:any):boolean{
  let legacyDb:DatabaseSync|null=null;
  try{
   const purgedLines=this.healTargetCollectorDb(deviceId,targetDb);
   const markerKey='migrated_v8:'+createHash('sha256').update(deviceId).digest('hex').slice(0,16);
   const alreadyTarget=targetDb.prepare('SELECT v FROM meta WHERE k=?').get(markerKey) as any;
   if(alreadyTarget?.v==='1')return true;
   try{
    statSync(legacyFile);
   }catch(stErr:any){
    if(stErr&&stErr.code==='ENOENT')return true;
    throw stErr;
   }

   legacyDb=new DatabaseSync(legacyFile);
   const hasMeta=legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
   const hasOutbox=legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get();
   if(!hasMeta||!hasOutbox)return true;

   const isInjectiveName=/^[A-Za-z0-9.-]+$/.test(deviceId);
   const allOutboxes=legacyDb.prepare('SELECT id,line_id,sample_ms,source_json,payload,state,receipt FROM outbox').all() as any[];
   const ownedOutboxes:any[]=[];
   let hasForeignOutbox=false;
   for(const o of allOutboxes){
    if(this.isOwnedOutboxPayload(deviceId,String(o.id),o.payload))ownedOutboxes.push(o);
    else hasForeignOutbox=true;
   }

   const hasBindingTable=legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='line_binding'").get();
   const allBindings=hasBindingTable?(legacyDb.prepare('SELECT line_id,binding_json,next_sequence,last_sample_ms,updated_at FROM line_binding').all() as any[]):[];
   let hasForeignBinding=false;
   const ownedBindings:any[]=[];
   for(const b of allBindings){
    let bDev='';
    let parsedBind:any=null;
    try{
     parsedBind=JSON.parse(b.binding_json);
     if(typeof parsedBind?.device_id==='string')bDev=parsedBind.device_id;
    }catch{}
    if(bDev){
     if(bDev===deviceId)ownedBindings.push(b);
     else hasForeignBinding=true;
    }else if(parsedBind&&typeof parsedBind==='object'&&!hasForeignOutbox&&isInjectiveName){
     ownedBindings.push({...b,binding_json:JSON.stringify({...parsedBind,device_id:deviceId})});
    }else{
     hasForeignBinding=true;
    }
   }

   // If there are zero owned rows and either foreign rows exist or safeName was non-injective, nothing in this legacy file belongs to deviceId.
   if(ownedOutboxes.length===0&&ownedBindings.length===0&&(hasForeignOutbox||hasForeignBinding||!isInjectiveName)){
    return true;
   }

   const exclusiveOwner=!hasForeignOutbox&&!hasForeignBinding&&(ownedOutboxes.length>0||ownedBindings.length>0||isInjectiveName);
   const ownedIds=new Set<string>(ownedOutboxes.map(o=>String(o.id)));

   const metas=exclusiveOwner?(legacyDb.prepare('SELECT k,v FROM meta').all() as Array<{k:string;v:string}>):[];

   // skipped_unlabeled carries NO device_id and holds only an empty-line deduplication hint; never copy it across
   // legacy files where another device's unlabeled warm-up ID could mask a labeled sample on this device.
   const skipped:any[]=[];

   const hasEv=legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_sync'").get();
   let evidences:any[]=[];
   if(hasEv){
    const evCols=legacyDb.prepare('PRAGMA table_info(evidence_sync)').all() as Array<{name:string}>;
    const hasNextRetry=evCols.some(c=>c.name==='next_retry_ms');
    const rawEv=legacyDb.prepare(
     hasNextRetry
      ?'SELECT id,state,detail,COALESCE(next_retry_ms,0) AS next_retry_ms,updated_at FROM evidence_sync'
      :'SELECT id,state,detail,0 AS next_retry_ms,updated_at FROM evidence_sync'
    ).all() as any[];
    evidences=exclusiveOwner?rawEv:rawEv.filter(e=>ownedIds.has(String(e.id)));
   }

   let hasConflict=false;
   const conflictedIds=new Set<string>();
   const replacedForeignBindLines=new Set<string>(purgedLines);
   const validScalarIds=new Set<string>();
   const outboxLineById=new Map<string,string>();
   for(const o of ownedOutboxes){
    outboxLineById.set(String(o.id),String(o.line_id));
    if(this.hasValidScalarInPayload(o.payload))validScalarIds.add(String(o.id));
   }

   targetDb.exec('BEGIN IMMEDIATE');
   try{
    const insMeta=targetDb.prepare('INSERT OR IGNORE INTO meta(k,v) VALUES(?,?)');
    for(const m of metas){
     if(m.k==='migrated_to_hashed_v1'||m.k.startsWith('self_healed_')||m.k.startsWith('migrated_v'))continue;
     if(m.k==='watermark_ms'){
      const curW=targetDb.prepare("SELECT v FROM meta WHERE k='watermark_ms'").get() as any;
      if(!curW||Number(m.v)>Number(curW.v)){
       targetDb.prepare("INSERT INTO meta(k,v) VALUES('watermark_ms',?) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v").run(String(m.v));
      }
     }else{
      insMeta.run(m.k,m.v);
     }
    }
    const selBind=targetDb.prepare('SELECT binding_json FROM line_binding WHERE line_id=?');
    const insBind=targetDb.prepare(
     `INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(line_id) DO UPDATE SET
       binding_json=CASE WHEN ? THEN EXCLUDED.binding_json ELSE line_binding.binding_json END,
       next_sequence=MAX(line_binding.next_sequence,EXCLUDED.next_sequence),
       last_sample_ms=MAX(line_binding.last_sample_ms,EXCLUDED.last_sample_ms)`
    );
    for(const b of ownedBindings){
     const curBind=selBind.get(b.line_id) as any;
     const parsedCur=this.isOwnedBindingJson(deviceId,curBind?.binding_json);
     const replaceJson=Boolean(curBind&&!parsedCur);
     if(parsedCur){
      const legacy=JSON.parse(b.binding_json);
      if(legacy.capture_session_id!==parsedCur.capture_session_id||legacy.binding_id!==parsedCur.binding_id){
       // Same order, different round. Keep the older rule without merging its capture counter.
       if(legacy.binding_id)targetDb.prepare(
        'INSERT OR IGNORE INTO binding_history(device_id,line_id,binding_id,binding_json) VALUES(?,?,?,?)'
       ).run(deviceId,b.line_id,legacy.binding_id,b.binding_json);
       continue;
      }
     }
     if(replaceJson)replacedForeignBindLines.add(String(b.line_id));
     insBind.run(b.line_id,b.binding_json,b.next_sequence,b.last_sample_ms,b.updated_at,replaceJson?1:0);
    }

    const selOut=targetDb.prepare('SELECT source_json,payload,state,receipt FROM outbox WHERE id=?');
    const insOut=targetDb.prepare('INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)');
    const upgOutState=targetDb.prepare('UPDATE outbox SET state=?,receipt=? WHERE id=?');
    const upgOutFull=targetDb.prepare('UPDATE outbox SET source_json=?,payload=?,state=?,receipt=? WHERE id=?');
    const clearStaleMissingEv=targetDb.prepare("DELETE FROM evidence_sync WHERE id=? AND state='SKIPPED' AND detail='MISSING_VALUE_SKIPPED'");
    for(const o of ownedOutboxes){
     const cur=selOut.get(o.id) as any;
     if(!cur){
      insOut.run(o.id,o.line_id,o.sample_ms,o.source_json,o.payload,o.state,o.receipt);
      continue;
     }
     let curRecId='',oldRecId='',curHasVals=false,oldHasVals=false;
     try{
      const cp=JSON.parse(cur.payload),op=JSON.parse(o.payload);
      curRecId=String(cp?.record_id||'');
      oldRecId=String(op?.record_id||'');
      curHasVals=Array.isArray(cp?.values);
      oldHasVals=Array.isArray(op?.values);
     }catch{
      hasConflict=true;
      conflictedIds.add(String(o.id));
      continue;
     }
     if(!curRecId||curRecId!==oldRecId||(curHasVals&&oldHasVals&&cur.payload!==o.payload)){
      hasConflict=true;
      conflictedIds.add(String(o.id));
      continue;
     }
     if(!curHasVals&&oldHasVals){
      // Target only had a measurement-less placeholder row while legacy has the full measurement values (needed for defect image evaluation)!
      const mergedState=cur.state==='PENDING'&&o.state!=='PENDING'?o.state:cur.state;
      const mergedReceipt=cur.receipt||o.receipt||null;
      upgOutFull.run(o.source_json,o.payload,mergedState,mergedReceipt,o.id);
      if(validScalarIds.has(String(o.id)))clearStaleMissingEv.run(o.id);
     }else if(cur.state==='PENDING'&&o.state!=='PENDING'){
      upgOutState.run(o.state,o.receipt,o.id);
     }
    }

    const delRuleSkipByLine=targetDb.prepare(
     "DELETE FROM evidence_sync WHERE state='SKIPPED' AND detail IN ('PASS_RECORD_SKIPPED','UNAPPROVED_RULE_SKIPPED','INVALID_RULE_BOUND_SKIPPED') AND id IN (SELECT id FROM outbox WHERE line_id=?)"
    );
    for(const lid of replacedForeignBindLines)delRuleSkipByLine.run(lid);

    const insSkip=targetDb.prepare('INSERT OR IGNORE INTO skipped_unlabeled(id,create_time,source_json,reason,recorded_at) VALUES(?,?,?,?,?)');
    for(const s of skipped)insSkip.run(s.id,s.create_time,s.source_json,s.reason,s.recorded_at);
    const insEv=targetDb.prepare(
     `INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
       state=CASE WHEN EXCLUDED.state='UPLOADED' AND evidence_sync.state!='UPLOADED' THEN 'UPLOADED' ELSE evidence_sync.state END,
       detail=CASE WHEN EXCLUDED.state='UPLOADED' AND evidence_sync.state!='UPLOADED' THEN EXCLUDED.detail ELSE evidence_sync.detail END,
       next_retry_ms=CASE WHEN EXCLUDED.state='UPLOADED' AND evidence_sync.state!='UPLOADED' THEN 0 ELSE evidence_sync.next_retry_ms END,
       updated_at=CASE WHEN EXCLUDED.state='UPLOADED' AND evidence_sync.state!='UPLOADED' THEN EXCLUDED.updated_at ELSE evidence_sync.updated_at END`
    );
    for(const e of evidences){
     const eid=String(e.id);
     if(conflictedIds.has(eid))continue;
     if(e.state==='SKIPPED'&&e.detail==='MISSING_VALUE_SKIPPED'&&validScalarIds.has(eid))continue;
     const eline=outboxLineById.get(eid)||'';
     if(e.state==='SKIPPED'&&['PASS_RECORD_SKIPPED','UNAPPROVED_RULE_SKIPPED','INVALID_RULE_BOUND_SKIPPED'].includes(String(e.detail||''))&&replacedForeignBindLines.has(eline))continue;
     insEv.run(e.id,e.state,e.detail,Number(e.next_retry_ms||0),e.updated_at);
    }
    if(hasConflict){
     targetDb.exec('ROLLBACK');
     return false;
    }
    const postMergeStaleIds=this.findStaleSkippedEvidenceIds(deviceId,targetDb);
    if(postMergeStaleIds.length>0){
     const delStaleEv=targetDb.prepare("DELETE FROM evidence_sync WHERE id=? AND state='SKIPPED'");
     for(const eid of postMergeStaleIds)delStaleEv.run(eid);
    }
    targetDb.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v').run(markerKey,'1');
    targetDb.exec('COMMIT');
   }catch(err){
    try{targetDb.exec('ROLLBACK');}catch{}
    throw err;
   }
   try{
    legacyDb.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v').run(markerKey,'1');
   }catch{}
   return true;
  }catch{
   return false;
  }finally{
   try{legacyDb?.close();}catch{}
  }
 }

 private ensureOdmCollector(deviceId:string,metric:string){
  if(this.closing)return null;
  if(![GAP,OVERLAP].includes(metric))return null;
  if(typeof deviceId!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(deviceId))return null;
  const vendorBase=process.env.SIM_VENDOR_BASE_URL;
  const vendorToken=process.env.SIM_VENDOR_TOKEN;
  if(!vendorBase||!vendorToken)return null;
  const existing=this.collectors.get(deviceId);
  if(existing){
   const curDv=this.readDbDataVersion(existing.instance.db);
   if(curDv!==existing.healedDataVersion){
    try{
     existing.healedDataVersion=this.healTargetWithStableDataVersion(deviceId,existing.instance.db);
     this.reconcileOrphanedHandledFlags(deviceId,metric,existing.instance);
    }catch{
     if(!this.pollInFlight.has(deviceId)){
      try{existing.instance.close();}catch{}
      this.collectors.delete(deviceId);
     }
     this.needsCheckDevices.set(deviceId,metric as Metric);
     return null;
    }
   }
   if(!existing.migratedLegacy){
    existing.migratedLegacy=this.migrateLegacyCollectorIfOwned(deviceId,existing.legacyFile,existing.instance.db);
    if(!existing.migratedLegacy){
     if(!this.pollInFlight.has(deviceId)){
      try{existing.instance.close();}catch{}
      this.collectors.delete(deviceId);
     }
     this.needsCheckDevices.set(deviceId,metric as Metric);
     return null;
    }
    try{
     existing.healedDataVersion=this.healTargetWithStableDataVersion(deviceId,existing.instance.db);
     this.reconcileOrphanedHandledFlags(deviceId,metric,existing.instance);
    }catch{
     if(!this.pollInFlight.has(deviceId)){
      try{existing.instance.close();}catch{}
      this.collectors.delete(deviceId);
     }
     this.needsCheckDevices.set(deviceId,metric as Metric);
     return null;
    }
   }
   return existing.instance;
  }
  const safeName=deviceId.replace(/[^A-Za-z0-9._-]/g,'_').slice(0,48);
  const idHash=createHash('sha256').update(deviceId).digest('hex').slice(0,12);
  const queueFile=`${this.databasePath}.autocollector-${safeName}-${idHash}.sqlite`;
  const legacyFile=`${this.databasePath}.autocollector-${deviceId.replace(/[^A-Za-z0-9._-]/g,'_')}.sqlite`;
  const cfg={
   ...testConfig(metric),
   deviceId,
   baseUrl:vendorBase,
   headers:{
    Authorization:'Bearer '+vendorToken,
    'X-Sim-Device-Id':deviceId,
    'X-Sim-Vendor-Source':'pool',
   },
   platformUrl:this.apiUrl,
   platformToken:this.deviceToken,
   queueFile,
   syncImages:true,
   initialLookbackMs:86400000,
   overlapMs:15000,
   limit:200,
  };
  let instance:any=null;
  let healedDataVersion=-1;
  try{
   instance=new AutoCollector(cfg);
   const migratedLegacy=this.migrateLegacyCollectorIfOwned(deviceId,legacyFile,instance.db);
   if(!migratedLegacy){
    try{instance.close();}catch{}
    this.needsCheckDevices.set(deviceId,metric as Metric);
    return null;
   }
   healedDataVersion=this.healTargetWithStableDataVersion(deviceId,instance.db);
   this.reconcileOrphanedHandledFlags(deviceId,metric,instance);
  }catch{
   try{instance?.close();}catch{}
   this.needsCheckDevices.set(deviceId,metric as Metric);
   return null;
  }
  instance.onBeforePlatformRequest=()=>{
   this.assertActivePollLease(deviceId);
  };
  this.collectors.set(deviceId,{device_id:deviceId,metric,instance,legacyFile,migratedLegacy:true,healedDataVersion});
  return instance;
 }

 private hasActiveWebExecution(deviceId:string):boolean{
  const hasExecTable=this.queue.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_execution'").get();
  if(!hasExecTable)return false;
  const exec=this.queue.db.prepare("SELECT 1 FROM web_execution WHERE device_id=? AND status IN('STARTING','RUNNING','STOPPING') LIMIT 1").get(deviceId);
  return Boolean(exec);
 }

 /**
  * Restores handled_in_collector=0 on any historical sim_workbench_sample row (including 7-day-old pre-upgrade rows)
  * that was previously mis-marked handled_in_collector=1 due to a foreign outbox or foreign skipped_unlabeled collision
  * and is not actually present as an owned record in collector.db.
  */
 private reconcileOrphanedHandledFlags(deviceId:string,metric:string,collector:any){
  const fetchHandled=this.queue.db.prepare(
   `SELECT record_id,sample_ms,line_id
    FROM sim_workbench_sample
    WHERE device_id=? AND metric=? AND handled_in_collector=1
      AND (sample_ms>? OR (sample_ms=? AND record_id>?))
    ORDER BY sample_ms ASC,record_id ASC
    LIMIT 500`
  );
  const resetFlag=this.queue.db.prepare('UPDATE sim_workbench_sample SET handled_in_collector=0 WHERE record_id=?');
  const checkOutbox=collector.db.prepare('SELECT payload FROM outbox WHERE id=?');
  const checkSkipped=collector.db.prepare('SELECT 1 FROM skipped_unlabeled WHERE id=?');
  let cursorMs=-1;
  let cursorId='';
  let restoredAny=false;
  while(true){
   const batch=fetchHandled.all(deviceId,metric,cursorMs,cursorMs,cursorId) as Array<{record_id:string;sample_ms:number;line_id:string}>;
   if(!batch.length)break;
   const toReset:string[]=[];
   for(const r of batch){
    cursorMs=r.sample_ms;
    cursorId=r.record_id;
    const outRow=checkOutbox.get(r.record_id) as any;
    const ownedInOutbox=Boolean(outRow?.payload&&this.isOwnedOutboxPayload(deviceId,r.record_id,outRow.payload));
    const isUnlabeledRow=String(r.line_id||'').trim().length===0;
    const validSkipped=isUnlabeledRow&&Boolean(checkSkipped.get(r.record_id));
    if(!ownedInOutbox&&!validSkipped){
     toReset.push(r.record_id);
    }
   }
   if(toReset.length){
    restoredAny=true;
    this.queue.transaction(()=>{
     for(const id of toReset)resetFlag.run(id);
    });
   }
   if(batch.length<500)break;
  }
  if(restoredAny){
   this.needsCheckDevices.set(deviceId,metric as Metric);
  }
 }

 /**
  * Cursor-paginates ALL handled_in_collector=0 rows for (deviceId, metric) without any 500-row blind spot,
  * marking rows already ingested into collector.db and returning the true earliest remaining unpolled sample_ms.
  */
 private syncHandledFlags(deviceId:string,metric:string,collector:any):number|null{
  const fetchChunk=this.queue.db.prepare(
   `SELECT record_id,sample_ms,line_id
    FROM sim_workbench_sample
    WHERE device_id=? AND metric=? AND handled_in_collector=0
      AND (sample_ms>? OR (sample_ms=? AND record_id>?))
    ORDER BY sample_ms ASC,record_id ASC
    LIMIT 500`
  );
  const markDone=this.queue.db.prepare('UPDATE sim_workbench_sample SET handled_in_collector=1 WHERE record_id=?');
  const checkOutbox=collector.db.prepare('SELECT payload FROM outbox WHERE id=?');
  const checkSkipped=collector.db.prepare('SELECT 1 FROM skipped_unlabeled WHERE id=?');

  let cursorMs=-1;
  let cursorId='';
  while(true){
   const batch=fetchChunk.all(deviceId,metric,cursorMs,cursorMs,cursorId) as Array<{record_id:string;sample_ms:number;line_id:string}>;
   if(!batch.length)break;
   const toMark:string[]=[];
   for(const r of batch){
    cursorMs=r.sample_ms;
    cursorId=r.record_id;
    const outRow=checkOutbox.get(r.record_id) as any;
    const ownedInOutbox=Boolean(outRow?.payload&&this.isOwnedOutboxPayload(deviceId,r.record_id,outRow.payload));
    const isUnlabeledRow=String(r.line_id||'').trim().length===0;
    if(ownedInOutbox||(isUnlabeledRow&&Boolean(checkSkipped.get(r.record_id)))){
     toMark.push(r.record_id);
    }
   }
   if(toMark.length){
    this.queue.transaction(()=>{
     for(const id of toMark)markDone.run(id);
    });
   }
   if(batch.length<500)break;
  }

  const earliest=this.queue.db.prepare(
   'SELECT MIN(sample_ms) AS m FROM sim_workbench_sample WHERE device_id=? AND metric=? AND handled_in_collector=0'
  ).get(deviceId,metric) as any;
  return earliest?.m!==null&&earliest?.m!==undefined?Number(earliest.m):null;
 }

 private async syncCenterEvaluations(deviceId:string,metric:Metric,specificRecordIds?:string[]):Promise<number>{
  const sourceToLocal=new Map<string,string>();
  if(metric==='OVALITY'){
   const rows=specificRecordIds?.length
    ?(specificRecordIds.map(id=>
      this.queue.db.prepare(
       `SELECT e.record_id
        FROM sim_workbench_edge_outbox e
        LEFT JOIN sim_workbench_verdict_cache v ON v.record_id=e.record_id
        WHERE e.device_id=? AND e.record_id=? AND e.center_state IN ('STORED','QUARANTINED') AND v.record_id IS NULL`
      ).get(deviceId,id)
     ).filter(Boolean) as Array<{record_id:string}>)
    :(this.queue.db.prepare(
      `SELECT e.record_id
       FROM sim_workbench_edge_outbox e
       LEFT JOIN sim_workbench_verdict_cache v ON v.record_id=e.record_id
       WHERE e.device_id=? AND e.center_state IN ('STORED','QUARANTINED') AND v.record_id IS NULL
       ORDER BY e.updated_at DESC LIMIT 200`
     ).all(deviceId) as Array<{record_id:string}>);
   for(const r of rows)sourceToLocal.set(r.record_id,r.record_id);
  }else{
   const collector=this.ensureOdmCollector(deviceId,metric);
   if(!collector)return 0;
   // Exclude empty-line warm-up rows (length(s.line_id)=0) so warm-up bursts can never starve historical evaluations!
   const unchecked=specificRecordIds?.length
    ?(specificRecordIds.map(id=>
      this.queue.db.prepare(
       `SELECT s.record_id
        FROM sim_workbench_sample s
        LEFT JOIN sim_workbench_verdict_cache v ON v.record_id=s.record_id
        WHERE s.device_id=? AND s.metric=? AND s.record_id=? AND length(s.line_id)>0 AND v.record_id IS NULL`
      ).get(deviceId,metric,id)
     ).filter(Boolean) as Array<{record_id:string}>)
    :(this.queue.db.prepare(
      `SELECT s.record_id
       FROM sim_workbench_sample s
       LEFT JOIN sim_workbench_verdict_cache v ON v.record_id=s.record_id
       WHERE s.device_id=? AND s.metric=? AND length(s.line_id)>0 AND v.record_id IS NULL
       ORDER BY s.seq DESC LIMIT 200`
     ).all(deviceId,metric) as Array<{record_id:string}>);
   const checkOutbox=collector.db.prepare("SELECT payload FROM outbox WHERE id=? AND state IN ('STORED','QUARANTINED')");
   for(const r of unchecked){
    const ob=checkOutbox.get(r.record_id) as any;
    if(ob?.payload){
     try{
      const sourceKey=String(JSON.parse(ob.payload)?.record_id||r.record_id);
      sourceToLocal.set(sourceKey,r.record_id);
     }catch{
      sourceToLocal.set(r.record_id,r.record_id);
     }
    }
   }
  }
  const candidates=[...sourceToLocal.keys()].slice(0,200);
  if(!candidates.length)return 0;

  try{
   const resp=await this.client.measurementEvaluations(deviceId,candidates);
   const now=new Date().toISOString();
   const upsert=this.queue.db.prepare(
    `INSERT INTO sim_workbench_verdict_cache(
      record_id,device_id,stored_id,task_id,receipt_status,data_status,
      quality_result,evaluation_reason,eligibility,evaluated_value,sheath_json,fetched_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(record_id) DO UPDATE SET
      stored_id=EXCLUDED.stored_id,
      task_id=EXCLUDED.task_id,
      receipt_status=EXCLUDED.receipt_status,
      data_status=EXCLUDED.data_status,
      quality_result=EXCLUDED.quality_result,
      evaluation_reason=EXCLUDED.evaluation_reason,
      eligibility=EXCLUDED.eligibility,
      evaluated_value=EXCLUDED.evaluated_value,
      sheath_json=EXCLUDED.sheath_json,
      fetched_at=EXCLUDED.fetched_at`
   );
   let unresolved=0;
   this.queue.transaction(()=>{
    for(const item of resp.items){
     const localId=item?.source_id?sourceToLocal.get(item.source_id):null;
     if(localId&&item?.found&&typeof item.quality_result==='string'){
      upsert.run(
       localId,
       deviceId,
       item.stored_id||null,
       item.task_id||null,
       item.receipt_status||null,
       item.data_status||null,
       item.quality_result,
       item.evaluation_reason||null,
       item.eligibility||null,
       item.evaluated_value!==undefined&&item.evaluated_value!==null?String(item.evaluated_value):null,
       item.sheath_result?JSON.stringify(item.sheath_result):null,
       now
      );
     }else{
      unresolved++;
     }
    }
   });
   return unresolved;
  }catch{
   return candidates.length;
  }
 }

 async flushEdgeOutbox(deviceId:string):Promise<number>{
  const prev=this.edgeFlushLocks.get(deviceId)||Promise.resolve(0);
  const next=prev.catch(()=>0).then(()=>this.runFlushEdgeOutbox(deviceId));
  this.edgeFlushLocks.set(deviceId,next);
  try{
   return await next;
  }finally{
   if(this.edgeFlushLocks.get(deviceId)===next){
    this.edgeFlushLocks.delete(deviceId);
   }
  }
 }

 private async runFlushEdgeOutbox(deviceId:string):Promise<number>{
  const unaccepted=this.queue.db.prepare(
   "SELECT * FROM sim_workbench_edge_outbox WHERE device_id=? AND local_accepted=0 AND center_state='PENDING' ORDER BY updated_at ASC,record_id ASC LIMIT 100"
  ).all(deviceId) as any[];

  if(unaccepted.length){
   // Group unaccepted rows by (task_id, binding_id, binding_version, capture_session_id) so mixed-binding offline backlogs
   // never violate Go Edge's single-binding-per-batch rule in gateway.go!
   const groups=new Map<string,Array<{row:any;record:any}>>();
   for(const row of unaccepted){
    const record=JSON.parse(row.payload_json);
    const key=`${record.task_id||''}|${record.binding_id||''}|${record.binding_version||''}|${record.capture_session_id||''}`;
    let list=groups.get(key);
    if(!list){list=[];groups.set(key,list);}
    list.push({row,record});
   }
   const markLocal=this.queue.db.prepare(
    'UPDATE sim_workbench_edge_outbox SET local_accepted=1,local_sample_id=?,last_error=NULL,updated_at=? WHERE record_id=?'
   );
   const markGroupError=this.queue.db.prepare(
    "UPDATE sim_workbench_edge_outbox SET last_error=?,updated_at=? WHERE record_id=? AND local_accepted=0 AND center_state='PENDING'"
   );
   const markEdgeReject=this.queue.db.prepare(
    "UPDATE sim_workbench_edge_outbox SET center_state='EDGE_REJECTED',receipt_json=NULL,last_error=?,updated_at=? WHERE record_id=? AND local_accepted=0 AND center_state='PENDING'"
   );
   // Explicit whitelist of deterministic per-record payload validation errors in Go Edge (gateway.go / meter.go / model.go:decodeRTU).
   // Transient Go Edge HTTP 400 errors (bbolt write/read IO errors, paused/unscanned, disk full) or HTTP 408/429/5xx/network errors NEVER become EDGE_REJECTED!
   const isDeterministicEdgeValidationReject=(err:any)=>{
    const st=Number(err?.status||0);
    if(st!==400&&st!==409&&st!==413&&st!==422)return false;
    const msg=String(err?.message||'');
    return /旧任务仅接收切换前|测量来源与扫码绑定不匹配|同批记录ID冲突|相同记录ID内容发生变化|此接口仅接受不圆度记录|缺少原始记录ID|Modbus帧不是有效十六进制|响应不完整|CRC校验失败|从站地址不匹配|Modbus异常码|功能码或寄存器长度不匹配|采集时间无效|正常数据与Modbus状态不一致|双轴原始值与寄存器不一致|无效数据与Modbus状态不一致|模拟计米器不能用于真实采集|模拟计米器需要有效整数|B模拟读数、轴数或补偿采样时间无效|B模拟直径须大于0/.test(msg);
   };
   const sendAcceptBatch=async(records:any[])=>{
    const batchId='wb-edge-batch-'+randomUUID();
    const reply=await edgeRequest('/measurements:accept',{
     schema_version:'1.0',
     batch_id:batchId,
     sent_at:new Date().toISOString(),
     records,
    });
    if(reply?.schema_version!=='edge-local.1'||reply.batch_id!==batchId||!Array.isArray(reply.items)||reply.items.length!==records.length){
     throw Error('Invalid local custody receipt');
    }
    reply.items.forEach((it:any,idx:number)=>{
     if(it?.status!=='LOCAL_DURABLE'||it.source_id!==records[idx].record_id||it.device_id!==records[idx].device_id||!Number.isSafeInteger(it.sample_id)||it.sample_id<=0){
      throw Error('Local receipt identity mismatch');
     }
    });
    const now=new Date().toISOString();
    this.queue.transaction(()=>{
     reply.items.forEach((it:any,idx:number)=>{
      markLocal.run(Number(it.sample_id),now,records[idx].record_id);
     });
    });
   };

   for(const group of groups.values()){
    const records=group.map(g=>g.record);
    try{
     await sendAcceptBatch(records);
    }catch(e:any){
     // Split into 1-by-1 ONLY when the group failed with a deterministic per-record validation error (never on bbolt IO error, 408, 429, 5xx, or network outage!).
     if(records.length>1&&isDeterministicEdgeValidationReject(e)){
      for(let idx=0;idx<records.length;idx++){
       const rec=records[idx];
       try{
        await sendAcceptBatch([rec]);
       }catch(singleErr:any){
        const msg=singleErr instanceof Error?singleErr.message:'Go 边缘终端拒收该记录';
        const now=new Date().toISOString();
        if(isDeterministicEdgeValidationReject(singleErr)){
         markEdgeReject.run(msg,now,rec.record_id);
        }else{
         // Transient/network/bbolt failure mid-loop: record error on remaining unaccepted items and break immediately without waiting on more timeouts!
         this.queue.transaction(()=>{
          for(let rem=idx;rem<records.length;rem++){
           markGroupError.run(msg,now,records[rem].record_id);
          }
         });
         break;
        }
       }
      }
     }else if(records.length===1&&isDeterministicEdgeValidationReject(e)){
      const msg=e instanceof Error?e.message:'Go 边缘终端拒收该记录';
      markEdgeReject.run(msg,new Date().toISOString(),records[0].record_id);
     }else{
      const msg=e instanceof Error?e.message:'Go 边缘终端暂未响应';
      const now=new Date().toISOString();
      this.queue.transaction(()=>{
       for(const g of group)markGroupError.run(msg,now,g.record.record_id);
      });
     }
    }
   }
  }

  const awaitingCenter=this.queue.db.prepare(
   "SELECT * FROM sim_workbench_edge_outbox WHERE device_id=? AND local_accepted=1 AND center_state='PENDING' ORDER BY updated_at ASC,record_id ASC LIMIT 200"
  ).all(deviceId) as any[];

  if(awaitingCenter.length){
   const queryItems=awaitingCenter.map(r=>({record_id:r.record_id,device_id:r.device_id}));
   try{
    const reply=await edgeRequest('/measurement-receipts',{records:queryItems});
    if(reply?.schema_version!=='edge-receipts.1'||!Array.isArray(reply.items)||reply.items.length!==queryItems.length){
     throw Error('Invalid center receipt query');
    }
    // Enforce exact EdgeDelivery strict center receipt contract validation before writing any state!
    reply.items.forEach((it:any,idx:number)=>{
     const expected=queryItems[idx];
     if(!it||it.source_id!==expected.record_id||it.device_id!==expected.device_id||typeof it.local_durable!=='boolean'){
      throw Error('Receipt identity mismatch');
     }
     const r=it.receipt;
     if(r===null)return;
     if(!r||r.source_id!==expected.record_id||!['STORED','DUPLICATE','QUARANTINED','REJECTED'].includes(r.receipt_status)){
      throw Error('Invalid center result');
     }
     if(r.receipt_status==='DUPLICATE'&&!['STORED','QUARANTINED','REJECTED'].includes(r.initial_status)){
      throw Error('Invalid duplicate result');
     }
     if(r.receipt_status==='REJECTED'&&typeof r.retryable!=='boolean'){
      throw Error('Invalid rejected result');
     }
    });

    const now=new Date().toISOString();
    const resetLocal=this.queue.db.prepare('UPDATE sim_workbench_edge_outbox SET local_accepted=0,updated_at=? WHERE record_id=?');
    const touchPending=this.queue.db.prepare('UPDATE sim_workbench_edge_outbox SET updated_at=? WHERE record_id=?');
    const setCenter=this.queue.db.prepare('UPDATE sim_workbench_edge_outbox SET center_state=?,receipt_json=?,last_error=NULL,updated_at=? WHERE record_id=?');
    this.queue.transaction(()=>{
     reply.items.forEach((it:any,idx:number)=>{
      const recId=queryItems[idx].record_id;
      if(!it.local_durable){
       resetLocal.run(now,recId);
       return;
      }
      const r=it.receipt;
      if(!r||(r.receipt_status==='REJECTED'&&r.retryable)){
       // Advance updated_at so >200 awaiting records rotate fairly in subsequent LIMIT 200 receipt queries!
       touchPending.run(now,recId);
       return;
      }
      const finalState=r.receipt_status==='DUPLICATE'?r.initial_status:r.receipt_status;
      setCenter.run(finalState,JSON.stringify(r),now,recId);
     });
    });
   }catch{}
  }

  const unresolvedVerdicts=await this.syncCenterEvaluations(deviceId,'OVALITY');
  const stillPending=Number((this.queue.db.prepare(
   "SELECT count(*) AS n FROM sim_workbench_edge_outbox WHERE device_id=? AND center_state='PENDING'"
  ).get(deviceId) as any)?.n||0);
  return stillPending+unresolvedVerdicts;
 }

 private async backgroundReconcile(){
  if(this.closing||this.bgBusy||this.needsCheckDevices.size===0)return;
  this.bgBusy=true;
  let run:Promise<void>|null=null;
  run=(async()=>{
   try{
    const snapshot=[...this.needsCheckDevices.entries()];
    for(const [deviceId,metric] of snapshot){
     if(this.closing||this.collectorPaused)break;
     if(metric==='OVALITY'){
      const remaining=await this.flushEdgeOutbox(deviceId);
      if(remaining===0)this.needsCheckDevices.delete(deviceId);
      continue;
     }
     const collector=this.ensureOdmCollector(deviceId,metric);
     if(!collector)continue;
     const earliestUnpolled=this.syncHandledFlags(deviceId,metric,collector);
     const pendingOutbox=Number((collector.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='PENDING'").get() as any)?.n||0);
     const pendingImg=this.collectorPendingImgCount(collector);
     // FT01: while the device still has an open task, keep polling every 30 s so the collector can end it after the idle time.
     const openLine=Boolean(collector.getMeta('active_line_id'));
     const idlePollDue=openLine&&Date.now()-(this.idlePollAt.get(deviceId)||0)>=30000;
     if(earliestUnpolled!==null||pendingOutbox>0||pendingImg>0||idlePollDue){
      this.idlePollAt.set(deviceId,Date.now());
      const guardEntry=this.pendingDrillGuardAllowedIds.get(deviceId);
      await this.pollNow(deviceId,metric,guardEntry!==undefined?{allowedRunningTaskIds:guardEntry.allowedIds}:{}).catch(()=>{});
     }
     if(this.closing||this.collectorPaused)break;
     // Run syncCenterEvaluations FIRST (which may trigger ensureOdmCollector & finish a deferred legacy migration),
     // and ONLY AFTERWARD read legacyReady + afterUnpolled + afterOutbox + afterImg synchronously so newly migrated rows are never missed!
     const unresolvedVerdicts=await this.syncCenterEvaluations(deviceId,metric);
     if(this.closing||this.collectorPaused)break;
     const collectorAfterSync=this.ensureOdmCollector(deviceId,metric);
     if(!collectorAfterSync)continue;
     const collectorEntry=this.collectors.get(deviceId);
     const legacyReady=Boolean(collectorEntry&&collectorEntry.migratedLegacy);
     const afterUnpolled=this.syncHandledFlags(deviceId,metric,collectorAfterSync);
     const afterOutbox=Number((collectorAfterSync.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='PENDING'").get() as any)?.n||0);
     const afterImg=this.collectorPendingImgCount(collectorAfterSync);
     if(legacyReady&&afterUnpolled===null&&afterOutbox===0&&afterImg===0&&unresolvedVerdicts===0&&!collectorAfterSync.getMeta('active_line_id')){
      this.needsCheckDevices.delete(deviceId);
     }
    }
   }finally{
    this.bgBusy=false;
    if(this.bgPromise===run)this.bgPromise=null;
   }
  })();
  this.bgPromise=run;
  return run;
 }

 async pollNow(deviceId='HY-JX-01',metric='WIRE_GAP',options:{requireAuth?:boolean;fromDrill?:boolean;keepSession?:boolean;allowedRunningTaskIds?:string[]}={}){
  if(this.closing)return {polled:false,reason:'SHUTTING_DOWN'};
  if(this.drillExclusiveActive&&!options.fromDrill)return {polled:false,reason:'DRILL_ACTIVE'};
  insist(typeof deviceId==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(deviceId),'设备编号格式无效');
  const preAuthGuardEpoch=this.guardEpochSeq;
  if(options.requireAuth){
   await this.assertDeviceAuthorized(deviceId);
   if(this.drillExclusiveActive&&!options.fromDrill)return {polled:false,reason:'DRILL_ACTIVE'};
   const curGuard=this.pendingDrillGuardAllowedIds.get(deviceId);
   if(curGuard&&curGuard.epoch>preAuthGuardEpoch){
    options={...options,allowedRunningTaskIds:curGuard.allowedIds};
   }else{
    this.clearDrillGuard(deviceId,preAuthGuardEpoch);
   }
  }else if(!options.fromDrill&&options.allowedRunningTaskIds===undefined&&this.pendingDrillGuardAllowedIds.has(deviceId)){
   options={...options,allowedRunningTaskIds:this.pendingDrillGuardAllowedIds.get(deviceId)!.allowedIds};
  }
  if(this.drillExclusiveActive&&!options.fromDrill)return {polled:false,reason:'DRILL_ACTIVE'};
  if(![GAP,OVERLAP].includes(metric)){
   const resolved=this.resolveMetricForDevice(deviceId);
   metric=resolved||GAP;
  }
  if(![GAP,OVERLAP].includes(metric))return {polled:false,reason:'NOT_ODM_DEVICE'};
  if(this.hasActiveWebExecution(deviceId)){
   this.lastPollInfo.set(deviceId,{at:new Date().toISOString(),ok:false,message:'旧版送料进程正在占用该设备连接，待其结束后自动继续拉取'});
   return {polled:false,reason:'LEGACY_RUN_ACTIVE'};
  }
  const existing=this.pollInFlight.get(deviceId);
  if(existing)return existing;

  const collector=this.ensureOdmCollector(deviceId,metric);
  if(!collector)return {polled:false,reason:'VENDOR_HTTP_NOT_ACTIVE'};

  const leaseOwner=`workbench-collector:${deviceId}:${randomUUID()}`;
  try{
   this.queue.lease(deviceId,leaseOwner);
  }catch{
   this.lastPollInfo.set(deviceId,{at:new Date().toISOString(),ok:false,message:'另一送料或命令行进程持有该设备租约，待其释放后自动继续拉取'});
   return {polled:false,reason:'LEGACY_RUN_ACTIVE'};
  }

  const leaseState={owner:leaseOwner,lost:false};
  this.activePollLeaseOwners.set(deviceId,leaseState);

  // Renew the 30s SQLite producer_lease every 5s during long pagination/image-sync polls (matches cli.ts:57),
  // and immediately flag lease loss if another producer or legacy web_execution takes ownership!
  const leaseRenewalTimer=setInterval(()=>{
   try{
    if(this.hasActiveWebExecution(deviceId)){leaseState.lost=true;return;}
    this.queue.lease(deviceId,leaseOwner);
   }catch{
    leaseState.lost=true;
   }
  },5000);
  leaseRenewalTimer.unref();

  const task=(async()=>{
   try{
    // Re-check /ingestion/profile on each poll tick so revoked devices fail closed immediately even in background polls.
    if(!options.keepSession)collector.profileChecked=false;
    const pollEndMs=Date.now()+1000;
    const earliestUnpolled=this.syncHandledFlags(deviceId,metric,collector);
    if(earliestUnpolled!==null){
     collector.config.initialLookbackMs=Math.max(86400000,pollEndMs-earliestUnpolled+60000);
     const savedWatermark=collector.getMeta('watermark_ms');
     const overlapMs=collector.config.overlapMs??15000;
     if(savedWatermark!==null&&Number(savedWatermark)-overlapMs>earliestUnpolled){
      collector.setMeta('watermark_ms',String(Math.max(0,earliestUnpolled-1000)));
     }
    }

    const window=collector.computeWindow(pollEndMs);
    const actualQuery={
     lineId:'',
     startTime:window.startTime,
     endTime:window.endTime,
     limit:collector.config.limit||200,
     ...(metric==='WIRE_GAP'?{dataType:'GAP'}:{}),
    };
    const summary=await collector.pollOnce(pollEndMs,{
     backgroundImages:false,
     ...(Array.isArray(options.allowedRunningTaskIds)?{allowedRunningTaskIds:options.allowedRunningTaskIds}:{}),
    });
    const polledAt=new Date().toISOString();
    this.lastActualPollHttp.set(deviceId,{
     polled_at:polledAt,
     request_query:actualQuery,
     summary,
    });
    this.syncHandledFlags(deviceId,metric,collector);
    await this.syncCenterEvaluations(deviceId,metric as Metric);
    this.lastPollInfo.set(deviceId,{
     at:polledAt,
     ok:true,
     message:`最近一次轮询成功（新增入队 ${summary.enqueued??0} 条，空单号跳过 ${summary.skippedUnlabeled??0} 条${summary.timeConflicts?'，采样时间冲突隔离 '+summary.timeConflicts+' 条':''}）`,
    });
    return {polled:true,summary};
   }catch(e:any){
    const msg=e instanceof Error?e.message:'平台连接暂不可用，采集队列已保留待重试';
    this.lastPollInfo.set(deviceId,{at:new Date().toISOString(),ok:false,message:`轮询暂未完成：${msg}（设备数据已保留）`});
    return {polled:false,error:msg};
   }finally{
    clearInterval(leaseRenewalTimer);
    if(this.activePollLeaseOwners.get(deviceId)===leaseState){
     this.activePollLeaseOwners.delete(deviceId);
    }
    try{this.queue.release(deviceId,leaseOwner);}catch{}
    this.pollInFlight.delete(deviceId);
   }
  })();
  this.pollInFlight.set(deviceId,task);
  return task;
 }

 private setDrillGuard(deviceId:string,allowedIds:string[]){
  const clean=[...new Set(allowedIds.filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim()))];
  const epoch=++this.guardEpochSeq;
  this.pendingDrillGuardAllowedIds.set(deviceId,{allowedIds:clean,epoch});
  this.queue.db.prepare(
   `INSERT INTO sim_drill_guard_state(device_id,allowed_json,guard_epoch,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(device_id) DO UPDATE SET allowed_json=EXCLUDED.allowed_json,guard_epoch=EXCLUDED.guard_epoch,updated_at=EXCLUDED.updated_at`
  ).run(deviceId,JSON.stringify(clean),epoch,new Date().toISOString());
 }

 private clearDrillGuard(deviceId:string,maxEpoch?:number){
  const cur=this.pendingDrillGuardAllowedIds.get(deviceId);
  if(cur&&maxEpoch!==undefined&&cur.epoch>maxEpoch)return;
  this.pendingDrillGuardAllowedIds.delete(deviceId);
  if(maxEpoch!==undefined){
   this.queue.db.prepare('DELETE FROM sim_drill_guard_state WHERE device_id=? AND guard_epoch<=?').run(deviceId,maxEpoch);
  }else{
   this.queue.db.prepare('DELETE FROM sim_drill_guard_state WHERE device_id=?').run(deviceId);
  }
 }

 private clearAllDrillGuards(){
  this.pendingDrillGuardAllowedIds.clear();
  this.queue.db.prepare('DELETE FROM sim_drill_guard_state').run();
 }

 setCollectorControl(b:any){
  insist(!this.drillExclusiveActive,'正在执行车间意外自动演练，请等待演练结束后再调整采集轮询开关');
  insist(b&&typeof b==='object'&&!Array.isArray(b)&&typeof b.paused==='boolean','请明确设置轮询暂停或开启状态');
  this.collectorPaused=b.paused;
  if(!this.collectorPaused){
   this.clearAllDrillGuards();
   this.seedDirtyDevicesFromDisk();
   void this.backgroundReconcile();
  }
  return {collector_paused:this.collectorPaused};
 }

 private resolveMetricForDevice(deviceId:string):Metric{
  if(deviceId.includes('DG'))return 'SHIELD_OVERLAP_RATE';
  if(deviceId.includes('BY'))return 'OVALITY';
  return 'WIRE_GAP';
 }

 private nextSeq():number{
  const row=this.queue.db.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM sim_workbench_sample').get() as any;
  return Number(row?.m||0)+1;
 }

 private bumpDeviceCount(deviceId:string,metric:string,delta=1){
  this.queue.db.prepare(
   `INSERT INTO sim_workbench_device_count(device_id,metric,total) VALUES(?,?,?)
    ON CONFLICT(device_id,metric) DO UPDATE SET total=sim_workbench_device_count.total+EXCLUDED.total`
  ).run(deviceId,metric,delta);
 }

 async dispatchOverview(query:Record<string,string>={}){
  const cleanQuery:Record<string,string>={};
  if(typeof query.q==='string'&&query.q.trim())cleanQuery.q=query.q.trim().slice(0,128);
  if(typeof query.line_id==='string'&&query.line_id.trim())cleanQuery.line_id=query.line_id.trim().slice(0,128);
  if(typeof query.limit==='string'&&/^\d+$/.test(query.limit))cleanQuery.limit=query.limit;
  try{
   const remote=await this.client.dispatchOrders(cleanQuery);
   if(Array.isArray(remote.devices)){
    const allowed=new Set<string>(remote.devices.map((d:any)=>String(d.id)));
    if(!allowed.has(this.stream.device_id)){
     this.stopStreamIfMatchesDevice(this.stream.device_id);
    }
   }
   return {
    connected:true,
    ...remote,
    orders:(remote.orders||[]).map((o:any)=>({
     ...o,
     simulator_owned:Boolean(o.simulator_owned)&&!o.real_protected,
    })),
   };
  }catch(e:any){
   const message=e instanceof HttpFailure?`平台接口返回 HTTP ${e.status}`:(e instanceof Error?e.message:'暂时无法连接主平台 4192');
   return {
    connected:false,
    message,
    dispatch_table_ready:false,
    devices:[],
    specifications:[],
    orders:[],
    unbound_auto_tasks:[],
    as_of:new Date().toISOString(),
   };
  }
 }

 async saveDispatchOrder(b:any){
  insist(b&&typeof b==='object'&&!Array.isArray(b),'请求参数格式错误');
  const lineId=typeof b.line_id==='string'?b.line_id.trim():'';
  insist(lineId.length>=1&&lineId.length<=128&&!/[\x00-\x1f\x7f]/.test(lineId),'请填写1～128字符的客户任务单号');
  insist(
   /^SIM-[A-Za-z0-9._:-]{1,124}$/i.test(lineId),
   '模拟客户任务单号须以 SIM- 开头（与真实排产单物理隔离）',
   400,
   'SIM_PREFIX_REQUIRED'
  );
  const mode=typeof b.mode==='string'?b.mode:'create';
  insist(['create','update','seed'].includes(mode),'保存模式须为 create、update 或 seed');
  const workOrderCode=typeof b.work_order_code==='string'&&b.work_order_code.trim()?b.work_order_code.trim():`WO-${lineId.replace(/^SIM-/i,'')}`.slice(0,128);
  const saved=await this.client.upsertDispatchOrder({
   line_id:lineId,
   work_order_code:workOrderCode,
   spool_code:b.spool_code??lineId,
   specification_code:b.specification_code??null,
   voltage_kv:b.voltage_kv??null,
   conductor_area_mm2:b.conductor_area_mm2??null,
   core_count:b.core_count??1,
   cable_model:b.cable_model??null,
   planned_length_m:b.planned_length_m??null,
   mode,
  });
  if(saved?.simulator_owned!==false){
   const now=new Date().toISOString();
   this.queue.db.prepare(
    'INSERT INTO sim_customer_dispatch(line_id,created_at,updated_at) VALUES(?,?,?) ON CONFLICT(line_id) DO UPDATE SET updated_at=EXCLUDED.updated_at'
   ).run(lineId,now,now);
  }
  return saved;
 }

 async removeDispatchOrder(b:any){
  insist(b&&typeof b.line_id==='string'&&b.line_id.trim().length>0,'请指定要删除的客户任务单号');
  const lineId=b.line_id.trim();
  insist(/^SIM-[A-Za-z0-9._:-]{1,124}$/i.test(lineId),'仅允许删除以 SIM- 开头的模拟任务单',403,'EXTERNAL_DISPATCH_READONLY');
  const res=await this.client.deleteDispatchOrder(lineId);
  this.queue.db.prepare('DELETE FROM sim_customer_dispatch WHERE line_id=?').run(lineId);
  return res;
 }

 private insertOdmPoolRecord(params:{
  deviceId:string;
  metric:'WIRE_GAP'|'SHIELD_OVERLAP_RATE';
  lineId:string;
  selectedCustomerLineId:string;
  sampleMs:number;
  scalarValue:number|null;
  seatM:number|null;
  coreSpeed:number|null;
  isDefectCandidate:boolean;
  processWidthMm?:number|null;
  tapeWidthMm?:number;
  extraMeta?:Record<string,unknown>;
  inExistingTx?:boolean;
  skipCapacityCheck?:boolean;
 }){
  const unit=params.metric===GAP?'mm':'%';
  const dataStatus=params.scalarValue===null?'INVALID':'VALID';
  const valueText=params.scalarValue===null?null:String(params.scalarValue);
  const positionText=params.seatM===null?null:String(params.seatM);
  const speedText=params.coreSpeed===null?null:String(params.coreSpeed);
  const timeText=dateText(params.sampleMs,480);

  let recordId='';
  let seq=0;
  let wire:Record<string,unknown>={};

  const runWrite=()=>{
   if(!params.skipCapacityCheck){
    this.assertStorageCapacity(1,true);
   }
   seq=this.nextSeq();
   recordId=`wb-${params.metric==='WIRE_GAP'?'gap':'ovl'}-${params.sampleMs}-${String(seq).padStart(5,'0')}`;
   const picPath=params.scalarValue!==null&&params.isDefectCandidate
    ?`/sys/copperStrip/pic/${encodeURIComponent(recordId)}.png`
    :'';
   wire={
    id:recordId,
    workTableTeam:'模拟甲班',
    customerNames:'模拟客户派工',
    lineId:params.lineId,
    voltageLevel:null,
    processStandard:null,
    dataDate:timeText.slice(0,10),
    dataTime:timeText.slice(11),
    seat:params.seatM,
    buildWidth:params.metric===GAP
     ?params.scalarValue
     :(params.scalarValue===null?null:Number(((params.scalarValue/100)*(params.tapeWidthMm||20)).toFixed(4))),
    createTime:timeText,
    buildPicPath:picPath,
    x1:null,y1:null,x2:null,y2:null,x0:null,y0:null,
    horspace:null,
    toleranceTop:null,
    toleranceBottom:null,
    dataCreateTime:String(params.sampleMs),
    coreSpeed:params.coreSpeed,
   };
   if(params.metric===OVERLAP){
    Object.assign(wire,{
     copperStripSpecs:null,
     processCappingWidth:null,
     stripWidth:params.tapeWidthMm||20,
     buildPercent:params.scalarValue,
     angle:0,
     coreDiameter:0,
     controlStatus:0,
    });
   }else{
    Object.assign(wire,{
     dataType:'GAP',
     processWidth:params.processWidthMm===undefined?3.0:params.processWidthMm,
    });
   }
   const context={
    source_mode:'WORKBENCH_POOL',
    metric:params.metric,
    device_id:params.deviceId,
    lineId:params.lineId,
    selected_customer_line_id:params.selectedCustomerLineId,
    ...(params.extraMeta||{}),
   };
   this.queue.db.prepare(
    'INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)'
   ).run(recordId,params.deviceId,params.lineId,params.metric,params.sampleMs,JSON.stringify(wire),JSON.stringify(context));
   this.queue.db.prepare(
    `INSERT INTO sim_workbench_sample(
      record_id,seq,device_id,metric,line_id,selected_customer_line_id,sample_ms,
      value_text,unit,data_status,position_m,core_speed,has_pic,handled_in_collector,wire_json,extra_json,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
   ).run(
    recordId,
    seq,
    params.deviceId,
    params.metric,
    params.lineId,
    params.selectedCustomerLineId||null,
    params.sampleMs,
    valueText,
    unit,
    dataStatus,
    positionText,
    speedText,
    picPath?1:0,
    0,
    JSON.stringify(wire),
    JSON.stringify(params.extraMeta||{}),
    new Date().toISOString()
   );
   this.bumpDeviceCount(params.deviceId,params.metric,1);
  };
  if(params.inExistingTx)runWrite();
  else this.queue.transaction(runWrite);

  this.needsCheckDevices.set(params.deviceId,params.metric);
  return {record_id:recordId,seq,wire};
 }

 private async withOvalityDeviceLock<T>(deviceId:string,fn:()=>Promise<T>):Promise<T>{
  const prev=this.ovalityDeviceLocks.get(deviceId)||Promise.resolve();
  const next=prev.catch(()=>{}).then(fn);
  this.ovalityDeviceLocks.set(deviceId,next);
  try{
   return await next;
  }finally{
   if(this.ovalityDeviceLocks.get(deviceId)===next){
    this.ovalityDeviceLocks.delete(deviceId);
   }
  }
 }

 /**
  * Ensures a center-acknowledged APPLIED capture session exists for OVALITY (matching cli.ts:30-35),
  * preserves sequence continuity across Go Edge PAUSED -> RUNNING transitions on the same (edge_run_id, binding_id, binding_version),
  * and preserves durable replay eligibility across transient Go Edge /scanner-state outages while RUNNING.
  */
 private async resolveOvalitySession(
  deviceId:string,
  sampleMs:number,
  expectedTaskCode:string,
  requireBoundRun:boolean,
 ):Promise<{session:any|null;edgeChain:string;edgeNote:string}>{
  const activePersisted=this.queue.db.prepare(
   'SELECT * FROM sim_workbench_edge_session_v2 WHERE device_id=? AND active_now=1 ORDER BY updated_at DESC LIMIT 1'
  ).get(deviceId) as any;

  let edgeState:any=null;
  let edgeReachable=false;
  try{
   edgeState=await edgeRequest('/scanner-state');
   edgeReachable=true;
  }catch{
   edgeReachable=false;
  }

  if(!edgeReachable){
   if(activePersisted){
    if(expectedTaskCode&&activePersisted.task_code&&expectedTaskCode!==activePersisted.task_code){
     throw new ModelError(409,'EDGE_TASK_MISMATCH',`双测径当前绑定平台任务号为“${activePersisted.task_code}”，不支持指定其他任务号“${expectedTaskCode}”`);
    }
    return {
     session:activePersisted,
     edgeChain:'EDGE_SENDING',
     edgeNote:'边缘终端短暂断连，已按活跃绑定会话持久化至待传队列，连接恢复后原键补传',
    };
   }
   if(requireBoundRun){
    throw new ModelError(503,'EDGE_UNAVAILABLE','未检测到运行中的 Go 边缘终端（4198），连续产出无法启动');
   }
   return {
    session:null,
    edgeChain:'EDGE_UNAVAILABLE',
    edgeNote:'未检测到运行中的 Go 边缘终端（4198）；仅生成本地 170A-2D 双轴寄存器协议帧预览（未入上传队列）',
   };
  }

  const stateCn=EDGE_STATE_CN[String(edgeState?.state||'')]||'待扫码绑定';
  if(edgeState?.state!=='RUNNING'||edgeState?.run?.config?.deviceId!==deviceId){
   // Mark active_now=0 instead of DELETE so resuming the same Go Edge run (PAUSED -> RUNNING) continues its monotonic next_seq!
   this.queue.db.prepare('UPDATE sim_workbench_edge_session_v2 SET active_now=0,updated_at=? WHERE device_id=? AND active_now=1').run(
    new Date().toISOString(),
    deviceId
   );
   if(requireBoundRun){
    throw new ModelError(409,'EDGE_NOT_RUNNING',`Go 边缘终端当前状态为“${stateCn}”，请先扫码开始采集后再启动连续产出`);
   }
   return {
    session:null,
    edgeChain:'EDGE_WAITING_SCAN',
    edgeNote:`Go 边缘在线（当前状态：${stateCn}），双测径须先扫码绑定任务；本条仅生成本地协议帧预览`,
   };
  }

  const edgeRunId=String(edgeState.run.id||'');
  const edgeTaskId=String(edgeState.run.taskId||'');
  const edgeBindingId=String(edgeState.run.bindingId||'');
  const edgeTaskCode=typeof edgeState.run.order?.taskCode==='string'?edgeState.run.order.taskCode.trim():'';
  // Strictly compare against platform 12-digit taskCode only (never conflate work order code or spool code with task/order identity).
  if(expectedTaskCode&&edgeTaskCode&&expectedTaskCode!==edgeTaskCode){
   throw new ModelError(
    409,
    'EDGE_TASK_MISMATCH',
    `双测径按边缘扫码任务号绑定（当前边缘任务号：${edgeTaskCode}），与指定任务号“${expectedTaskCode}”不一致`
   );
  }

  const syncCfg=edgeState.run.config?.sync;
  const distanceMm=Number(syncCfg?.distanceMm)>0?Number(syncCfg.distanceMm):200;
  const syncRevision=typeof syncCfg?.revision==='string'&&syncCfg.revision?syncCfg.revision:'1';

  const assignResp=(await this.client.request('/devices/'+encodeURIComponent(deviceId)+'/assignment','AssignmentResponse')).data;
  const a=assignResp?.assignment;
  if(!a||a.task_id!==edgeTaskId||(edgeBindingId&&a.binding_id!==edgeBindingId)){
   this.queue.db.prepare('UPDATE sim_workbench_edge_session_v2 SET active_now=0,updated_at=? WHERE device_id=? AND active_now=1').run(
    new Date().toISOString(),
    deviceId
   );
   if(requireBoundRun){
    throw new ModelError(409,'EDGE_ASSIGNMENT_MISMATCH','平台当前任务分配与 Go 边缘不一致，请重新扫码绑定');
   }
   return {
    session:null,
    edgeChain:'EDGE_WAITING_SCAN',
    edgeNote:'Go 边缘在线，但平台当前任务分配与边缘不一致，请在右上角兼容抽屉重新扫码绑定',
   };
  }
  verifyAssignment(a);

  const bindingVersionStr=String(a.binding_version);
  const existingRunSess=this.queue.db.prepare(
   'SELECT * FROM sim_workbench_edge_session_v2 WHERE device_id=? AND edge_run_id=? AND binding_id=? AND binding_version=?'
  ).get(deviceId,edgeRunId,a.binding_id,bindingVersionStr) as any;

  if(existingRunSess&&existingRunSess.task_id===a.task_id&&sampleMs>=Date.parse(existingRunSess.effective_at)){
   const nowIso=new Date().toISOString();
   this.queue.transaction(()=>{
    this.queue.db.prepare(
     'UPDATE sim_workbench_edge_session_v2 SET active_now=0,updated_at=? WHERE device_id=? AND NOT (edge_run_id=? AND binding_id=? AND binding_version=?)'
    ).run(nowIso,deviceId,edgeRunId,a.binding_id,bindingVersionStr);
    this.queue.db.prepare(
     'UPDATE sim_workbench_edge_session_v2 SET active_now=1,distance_mm=?,sync_revision=?,task_code=?,updated_at=? WHERE device_id=? AND edge_run_id=? AND binding_id=? AND binding_version=?'
    ).run(distanceMm,syncRevision,edgeTaskCode||null,nowIso,deviceId,edgeRunId,a.binding_id,bindingVersionStr);
   });
   return {
    session:this.queue.db.prepare(
     'SELECT * FROM sim_workbench_edge_session_v2 WHERE device_id=? AND edge_run_id=? AND binding_id=? AND binding_version=?'
    ).get(deviceId,edgeRunId,a.binding_id,bindingVersionStr),
    edgeChain:'EDGE_SENDING',
    edgeNote:'已通过中心绑定确认并持久化待传载荷，正在移交 Go 边缘终端并等待中心回执',
   };
  }

  // Perform real /device-sessions + /devices/:id/assignment-acks APPLIED handshake (identical to cli.ts:30-35)!
  // When creating a new local session record (including after an upgrade where an old paused session was absent),
  // allocate a unique UUID-suffixed capture_session_id (<=128 chars) so sequence 1 can never collide with prior center records!
  const safeRunTag=edgeRunId.replace(/[^A-Za-z0-9._:-]/g,'').slice(0,48)||'run';
  const safeVerTag=bindingVersionStr.replace(/[^A-Za-z0-9._:-]/g,'').slice(0,20)||'1';
  const captureSessionId=existingRunSess
   ?existingRunSess.capture_session_id
   :`wb-edge-${safeRunTag}-${safeVerTag}-${randomUUID().replace(/-/g,'').slice(0,16)}`;
  const nextSeq=existingRunSess?Math.max(1,Number(existingRunSess.next_seq||1)):1;
  const effectiveAt=new Date(Math.min(Date.now(),sampleMs)).toISOString();
  const sess=(await this.client.request('/device-sessions','SessionResponse',{
   schema_version:'1.0',
   device_id:deviceId,
   data_environment:'SIMULATED',
   client_session_id:`wb-sess-${safeRunTag}-${safeVerTag}`,
   producer_version:'simulator-wb01-v1',
  })).data;
  const ack={
   schema_version:'1.0',
   ack_id:'ack-'+randomUUID(),
   connection_id:sess.connection_id,
   binding_id:a.binding_id,
   binding_version:bindingVersionStr,
   snapshot_hash:a.snapshot_hash,
   result:'APPLIED',
   effective_at:effectiveAt,
   capture_session_id:captureSessionId,
   first_capture_sequence:String(nextSeq),
   reason_code:null,
  };
  await this.client.request('/devices/'+encodeURIComponent(deviceId)+'/assignment-acks','AckResponse',ack);

  const nowIso=new Date().toISOString();
  this.queue.transaction(()=>{
   this.queue.db.prepare('UPDATE sim_workbench_edge_session_v2 SET active_now=0,updated_at=? WHERE device_id=?').run(nowIso,deviceId);
   this.queue.db.prepare(
    `INSERT INTO sim_workbench_edge_session_v2(
      device_id,edge_run_id,task_id,task_code,binding_id,binding_version,snapshot_hash,
      recipe_version_id,rule_snapshot_json,connection_id,ack_json,capture_session_id,
      effective_at,distance_mm,sync_revision,next_seq,active_now,updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
     ON CONFLICT(device_id,edge_run_id,binding_id,binding_version) DO UPDATE SET
      task_id=EXCLUDED.task_id,
      task_code=EXCLUDED.task_code,
      snapshot_hash=EXCLUDED.snapshot_hash,
      recipe_version_id=EXCLUDED.recipe_version_id,
      rule_snapshot_json=EXCLUDED.rule_snapshot_json,
      connection_id=EXCLUDED.connection_id,
      ack_json=EXCLUDED.ack_json,
      capture_session_id=EXCLUDED.capture_session_id,
      effective_at=CASE WHEN EXCLUDED.effective_at < sim_workbench_edge_session_v2.effective_at THEN EXCLUDED.effective_at ELSE sim_workbench_edge_session_v2.effective_at END,
      distance_mm=EXCLUDED.distance_mm,
      sync_revision=EXCLUDED.sync_revision,
      next_seq=MAX(sim_workbench_edge_session_v2.next_seq,EXCLUDED.next_seq),
      active_now=1,
      updated_at=EXCLUDED.updated_at`
   ).run(
    deviceId,
    edgeRunId,
    a.task_id,
    edgeTaskCode||null,
    a.binding_id,
    bindingVersionStr,
    a.snapshot_hash,
    a.recipe_version_id??null,
    JSON.stringify(a.rule_snapshot||{}),
    sess.connection_id,
    JSON.stringify(ack),
    captureSessionId,
    effectiveAt,
    distanceMm,
    syncRevision,
    nextSeq,
    nowIso
   );
  });

  return {
   session:this.queue.db.prepare(
    'SELECT * FROM sim_workbench_edge_session_v2 WHERE device_id=? AND edge_run_id=? AND binding_id=? AND binding_version=?'
   ).get(deviceId,edgeRunId,a.binding_id,bindingVersionStr),
   edgeChain:'EDGE_SENDING',
   edgeNote:'已完成中心会话绑定确认（APPLIED）并持久化载荷，正在移交 Go 边缘终端',
  };
 }

 private async emitOvalityRecord(params:{
  deviceId:string;
  expectedTaskCode:string;
  selectedCustomerLineId:string;
  sampleMs:number;
  kind:'NORMAL'|'OVER'|'MISSING_VALUE'|'MISSING_SEAT';
  targetPct:number|null;
  seatM:number|null;
  coreSpeed:number|null;
  bDiameterMm?:number;
  meterDelayMs?:number;
  requireBoundRun:boolean;
 }){
  const isMissing=params.kind==='MISSING_VALUE'||params.targetPct===null;
  const refD=40.0;
  const pct=isMissing?0:Math.max(0,Math.min(50,params.targetPct!));
  const halfDiff=refD*(pct/200);
  const dx=Number((refD+halfDiff).toFixed(4));
  const dy=Number(Math.max(0.5,refD-halfDiff).toFixed(4));
  const obs=buildOpmac170A2DObservation({
   diameterXMm:dx,
   diameterYMm:dy,
   dataStatus:isMissing?'MISSING':'VALID',
   referenceDiameterMm:refD,
   abnormal:!isMissing&&pct>8,
  });
  const bMm=Number.isFinite(params.bDiameterMm)&&Number(params.bDiameterMm)>0?Number(params.bDiameterMm):34.0;
  const sheathMm=isMissing?null:Number((((dx+dy)/2)-bMm).toFixed(4));
  const delayMs=Number.isInteger(params.meterDelayMs)&&Number(params.meterDelayMs)>=0?Number(params.meterDelayMs):1200;

  let recordId='';
  let seq=0;
  let wirePayload:Record<string,unknown>={};
  let queuedToEdge=false;

  // Serialize session resolution + capture_sequence allocation per deviceId so concurrent first-sample or manual+stream emits never collide!
  await this.withOvalityDeviceLock(params.deviceId,async()=>{
   const resolved=await this.resolveOvalitySession(
    params.deviceId,
    params.sampleMs,
    params.expectedTaskCode,
    params.requireBoundRun
   );

   this.queue.transaction(()=>{
    this.assertStorageCapacity(1,true);
    seq=this.nextSeq();
    recordId=`wb-ova-${params.sampleMs}-${String(seq).padStart(5,'0')}`;
    const liveSess=resolved.session
     ?(this.queue.db.prepare(
        'SELECT * FROM sim_workbench_edge_session_v2 WHERE device_id=? AND edge_run_id=? AND binding_id=? AND binding_version=?'
       ).get(params.deviceId,resolved.session.edge_run_id,resolved.session.binding_id,String(resolved.session.binding_version)) as any)
     :null;

    let displayUnit='%';
    let displayVal:string|null=isMissing?null:Number(obs.ovality_pct).toFixed(2);
    let effectiveTaskCode='';
    let taskId:string|null=null;
    let mRecToQueue:any=null;

    if(liveSess){
     const captureSeq=Number(liveSess.next_seq||1);
     this.queue.db.prepare(
      'UPDATE sim_workbench_edge_session_v2 SET next_seq=next_seq+1,updated_at=? WHERE device_id=? AND edge_run_id=? AND binding_id=? AND binding_version=?'
     ).run(
      new Date().toISOString(),
      params.deviceId,
      liveSess.edge_run_id,
      liveSess.binding_id,
      String(liveSess.binding_version)
     );
    const ruleSnap=liveSess.rule_snapshot_json?JSON.parse(liveSess.rule_snapshot_json):{};
    const taskMethod=typeof ruleSnap?.method_id==='string'?ruleSnap.method_id:null;
    const useAxisRatio=taskMethod==='roundness-min-max.v1';
    const metricUnit=useAxisRatio?'1':'%';
    const obsDx=Number(obs.diameter_x_mm);
    const obsDy=Number(obs.diameter_y_mm);
    const exactRatio10=!isMissing&&obsDx>0&&obsDy>0
     ?(Math.min(obsDx,obsDy)/Math.max(obsDx,obsDy)).toFixed(10).replace(/0+$/,'').replace(/\.$/,'')
     :'0';
    const exactPct10=!isMissing&&(obsDx+obsDy)>0
     ?((200*Math.abs(obsDx-obsDy))/(obsDx+obsDy)).toFixed(10).replace(/0+$/,'').replace(/\.$/,'')
     :'0';
    const metricVal=isMissing?null:(useAxisRatio?exactRatio10:exactPct10);
    displayUnit=metricUnit;
    displayVal=isMissing?null:(useAxisRatio?Number(obs.centripetal_ratio_f).toFixed(4):Number(obs.ovality_pct).toFixed(2));
    effectiveTaskCode=liveSess.task_code||'';
    taskId=liveSess.task_id;

    const iso=new Date(params.sampleMs).toISOString();
    const edgeSimulation=!isMissing
     ?{
       meter:{
        delay_ms:delayMs,
        distance_mm:Number(liveSess.distance_mm||200),
        sync_revision:String(liveSess.sync_revision||'1'),
        source:'SIMULATED',
        record_id:`${recordId}-meter`,
        sample_time:iso,
       },
       gauge_b:{
        values:[bMm.toFixed(6),bMm.toFixed(6)],
        sample_time:new Date(params.sampleMs-delayMs).toISOString(),
        status:'VALID',
       },
      }
     :null;

    const posStr=params.seatM===null?null:String(params.seatM);
    mRecToQueue={
     record_id:recordId,
     device_id:params.deviceId,
     capture_session_id:liveSess.capture_session_id,
     capture_sequence:String(captureSeq),
     source_record_id:recordId,
     source_session_id:null,
     source_sequence:String(captureSeq),
     sample_kind:'NEW_SAMPLE',
     task_id:liveSess.task_id,
     binding_id:liveSess.binding_id,
     binding_version:String(liveSess.binding_version),
     sample_time:iso,
     time_source:'SIMULATOR',
     ...(posStr===null?{position_m:null,position_quality:'UNKNOWN',position_segment_id:null}:{position_m:posStr,position_quality:'KNOWN',position_segment_id:'seg-'+liveSess.capture_session_id}),
     source_type:'DEVICE',
     data_environment:'SIMULATED',
     data_status:isMissing?'MISSING':'VALID',
     recipe_version_id:liveSess.recipe_version_id??null,
     values:[{
      metric_code:'OVALITY',
      value:metricVal,
      unit:metricUnit,
      data_status:isMissing?'MISSING':'VALID',
      source_quality_result:'NOT_EVALUATED',
      method_id:taskMethod||'sim02-ovality',
      window:{kind:'INSTANT',definition_id:null,start:null,end:null,position_from_m:null,position_to_m:null},
      reason_code:isMissing?'SENSOR_NO_OBJECT_ERR6_7':null,
     }],
     raw:{
      schema_version:'diameter-aux-sim.v1',
      data:{
       observation:obs,
       ...(edgeSimulation?{edge_simulation:edgeSimulation}:{}),
       provided_scalar:metricVal,
       algorithm:useAxisRatio?'roundness-min-max.v1':'legacy-percent',
       simulation_model:'SIM-WB01',
       test_only:true,
      },
     },
     evidence_refs:[],
    };
    check('Measurement',mRecToQueue);
    queuedToEdge=true;
   }

   wirePayload={
    record_id:recordId,
    device_id:params.deviceId,
    bound_task_code:effectiveTaskCode||null,
    instrument_model:'Opmac-170AL2-2D',
    protocol:'MODBUS_RTU',
    caliper_a:{
     diameter_x_mm:obs.diameter_x_mm,
     diameter_y_mm:obs.diameter_y_mm,
     ovality_pct:isMissing?null:obs.ovality_pct,
     centripetal_ratio_f:isMissing?null:obs.centripetal_ratio_f,
    },
    caliper_b:{diameter_x_mm:bMm.toFixed(4),diameter_y_mm:bMm.toFixed(4),meter_delay_ms:delayMs,derived_sheath_mm:sheathMm},
    registers:obs.registers,
    seat_m:params.seatM,
    core_speed_m_min:params.coreSpeed,
   };

   const nowIso=new Date().toISOString();
   this.queue.db.prepare(
    `INSERT INTO sim_workbench_sample(
      record_id,seq,device_id,metric,line_id,selected_customer_line_id,sample_ms,
      value_text,unit,data_status,position_m,core_speed,has_pic,handled_in_collector,wire_json,extra_json,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
   ).run(
    recordId,
    seq,
    params.deviceId,
    'OVALITY',
    effectiveTaskCode,
    null,
    params.sampleMs,
    displayVal,
    displayUnit,
    isMissing?'MISSING':'VALID',
    params.seatM===null?null:String(params.seatM),
    params.coreSpeed===null?null:String(params.coreSpeed),
    0,
    1,
    JSON.stringify(wirePayload),
    JSON.stringify({
     edge_chain:resolved.edgeChain,
     edge_note:resolved.edgeNote,
     task_id:taskId,
     task_code:effectiveTaskCode||null,
     sheath_mm:sheathMm,
    }),
    nowIso
   );
   this.bumpDeviceCount(params.deviceId,'OVALITY',1);

    if(mRecToQueue){
     this.queue.db.prepare(
      `INSERT INTO sim_workbench_edge_outbox(
        record_id,device_id,payload_json,local_accepted,local_sample_id,center_state,receipt_json,last_error,updated_at
      ) VALUES(?,?,?,0,NULL,'PENDING',NULL,NULL,?)`
     ).run(recordId,params.deviceId,JSON.stringify(mRecToQueue),nowIso);
    }
   });
  });

  if(queuedToEdge){
   this.needsCheckDevices.set(params.deviceId,'OVALITY');
   await this.flushEdgeOutbox(params.deviceId);
  }

  return {record_id:recordId,seq,wire:wirePayload};
 }

 async emitSingle(b:any){
  insist(!this.drillExclusiveActive,'正在执行车间意外自动演练，请等待演练结束后再手动发数');
  insist(b&&typeof b==='object'&&!Array.isArray(b),'请求参数格式错误');
  const metric=(b.metric||'WIRE_GAP') as Metric;
  insist(['WIRE_GAP','SHIELD_OVERLAP_RATE','OVALITY'].includes(metric),'不支持的检测项目');
  const defaultDevice=metric==='WIRE_GAP'?'HY-JX-01':metric==='SHIELD_OVERLAP_RATE'?'HY-DG-01':'HY-BY-01';
  const deviceId=typeof b.device_id==='string'&&b.device_id.trim()?b.device_id.trim():defaultDevice;
  await this.assertDeviceAuthorized(deviceId);
  insist(!this.drillExclusiveActive,'正在执行车间意外自动演练，请等待演练结束后再手动发数');
  this.assertStorageCapacity(1);

  const lineId=typeof b.line_id==='string'?b.line_id.trim():'';
  insist(lineId.length<=128&&!/[\x00-\x1f\x7f]/.test(lineId),'设备任务单号(lineId)长度不能超过128字符');
  const selectedCustomerLineId=typeof b.selected_customer_line_id==='string'?b.selected_customer_line_id.trim():'';
  const kind=(b.kind||'NORMAL') as 'NORMAL'|'OVER'|'MISSING_VALUE'|'MISSING_SEAT';
  insist(['NORMAL','OVER','MISSING_VALUE','MISSING_SEAT'].includes(kind),'不支持的数据发送类型');

  const normalVal=Number(b.normal_value??(metric==='WIRE_GAP'?1.35:metric==='SHIELD_OVERLAP_RATE'?15.2:2.1));
  const overVal=Number(b.over_value??(metric==='WIRE_GAP'?3.62:metric==='SHIELD_OVERLAP_RATE'?7.2:9.4));
  insist(Number.isFinite(normalVal)&&normalVal>=0&&Number.isFinite(overVal)&&overVal>=0,'测量数值须为非负有效数字');
  const processWidthMm=b.process_width_mm===null?null:Number(b.process_width_mm??3.0);
  if(metric==='WIRE_GAP'&&processWidthMm!==null){
   insist(Number.isFinite(processWidthMm)&&processWidthMm>0&&processWidthMm<=1000,'设备标准间隙(processWidth)须在 0～1000 mm 之间');
  }

  const seatM=kind==='MISSING_SEAT'||b.seat_m===null||b.seat_m===''||b.seat_m===undefined
   ?null
   :Number(Number(b.seat_m).toFixed(4));
  if(seatM!==null)insist(Number.isFinite(seatM)&&seatM>=0,'米数位置须为非负有效数字或留空');
  const coreSpeed=b.speed_m_min===null||b.speed_m_min===''||b.speed_m_min===undefined
   ?null
   :Number(Number(b.speed_m_min).toFixed(2));
  if(coreSpeed!==null)insist(Number.isFinite(coreSpeed)&&coreSpeed>=0&&coreSpeed<=600,'线速度须在 0～600 m/min 之间');

  const jitter=b.jitter!==false;
  let scalar:number|null=null;
  if(kind==='NORMAL'||kind==='MISSING_SEAT'){
   const delta=jitter?(Math.random()*0.08-0.04):0;
   scalar=jitter?Number(Math.max(0.01,normalVal+delta).toFixed(4)):Math.max(0,normalVal);
  }else if(kind==='OVER'){
   const delta=jitter?(Math.random()*0.08-0.04):0;
   scalar=jitter?Number(Math.max(0.01,overVal+delta).toFixed(4)):Math.max(0,overVal);
  }

  const nowMs=Number.isInteger(b.sample_ms)&&Number(b.sample_ms)>0?Number(b.sample_ms):Date.now();
  if(metric==='OVALITY'){
   const emitted=await this.emitOvalityRecord({
    deviceId,
    expectedTaskCode:typeof b.expected_task_code==='string'?b.expected_task_code.trim():lineId,
    selectedCustomerLineId,
    sampleMs:nowMs,
    kind,
    targetPct:scalar,
    seatM,
    coreSpeed,
    bDiameterMm:b.b_diameter_mm!==undefined?Number(b.b_diameter_mm):34.0,
    meterDelayMs:b.meter_delay_ms!==undefined?Number(b.meter_delay_ms):1200,
    requireBoundRun:Boolean(b.require_bound_run),
   });
   return {...emitted,collector_paused:this.collectorPaused};
  }

  const gapLimit=processWidthMm??3.0;
  const isDefect=kind==='OVER'||(scalar!==null&&(metric==='WIRE_GAP'?scalar>gapLimit:scalar<10.0));
  const emitted=this.insertOdmPoolRecord({
   deviceId,
   metric,
   lineId,
   selectedCustomerLineId,
   sampleMs:nowMs,
   scalarValue:scalar,
   seatM,
   coreSpeed,
   isDefectCandidate:isDefect,
   processWidthMm:metric==='WIRE_GAP'?processWidthMm:undefined,
   tapeWidthMm:Number(b.tape_width_mm||20),
   extraMeta:{emit_kind:kind},
  });

  if(!this.collectorPaused&&process.env.SIM_VENDOR_BASE_URL){
   setTimeout(()=>{
    if(!this.closing&&!this.collectorPaused){
     void this.pollNow(deviceId,metric).catch(()=>{});
    }
   },280);
  }
  return {...emitted,collector_paused:this.collectorPaused};
 }

 async emitPhysicsBatch(b:any){
  insist(!this.drillExclusiveActive,'正在执行车间意外自动演练，请等待演练结束后再批量发数');
  insist(b&&typeof b==='object'&&!Array.isArray(b),'请求参数格式错误');
  const metric=(b.metric||'WIRE_GAP') as 'WIRE_GAP'|'SHIELD_OVERLAP_RATE';
  insist(['WIRE_GAP','SHIELD_OVERLAP_RATE'].includes(metric),'物理缺陷区段批量接口池模拟当前支持铜丝间隙与搭盖率（双测径请用单步或兼容送料）');
  const deviceId=typeof b.device_id==='string'&&b.device_id.trim()?b.device_id.trim():(metric==='WIRE_GAP'?'HY-JX-01':'HY-DG-01');
  await this.assertDeviceAuthorized(deviceId);
  insist(!this.drillExclusiveActive,'正在执行车间意外自动演练，请等待演练结束后再批量发数');

  const lineId=typeof b.line_id==='string'?b.line_id.trim():'';
  insist(lineId.length<=128&&!/[\x00-\x1f\x7f]/.test(lineId),'任务单号格式无效');
  const selectedCustomerLineId=typeof b.selected_customer_line_id==='string'?b.selected_customer_line_id.trim():'';

  const lengthM=Number(b.length_m??10);
  const speedMMin=Number(b.speed_m_min??30);
  const intervalMs=Number(b.sampling_interval_ms??1000);
  const seed=Number(b.seed??170);
  const normalVal=Number(b.normal_value??(metric==='WIRE_GAP'?1.35:15.0));
  const defectStartM=Number(b.defect_start_m??2.1);
  const defectLengthM=Number(b.defect_length_m??0.15);
  const defectVal=Number(b.defect_value??(metric==='WIRE_GAP'?3.85:6.5));
  const processWidthMm=b.process_width_mm===null?null:Number(b.process_width_mm??3.0);
  if(metric==='WIRE_GAP'&&processWidthMm!==null){
   insist(Number.isFinite(processWidthMm)&&processWidthMm>0&&processWidthMm<=1000,'设备标准间隙(processWidth)须在 0～1000 mm 之间');
  }

  insist(Number.isFinite(lengthM)&&lengthM>0&&lengthM<=5000,'线长须在 0～5000 m 之间');
  insist(Number.isFinite(speedMMin)&&speedMMin>0&&speedMMin<=600,'线速须在 0～600 m/min 之间');
  insist(Number.isInteger(intervalMs)&&intervalMs>=50&&intervalMs<=60000,'采样间隔须为 50～60000 ms 整数');
  insist(Number.isInteger(seed)&&seed>=0&&seed<=999999999,'随机种子须为 0～999999999 整数');
  insist(Number.isFinite(defectStartM)&&defectStartM>=0&&Number.isFinite(defectLengthM)&&defectLengthM>0&&defectStartM+defectLengthM<=lengthM,'缺陷区段须位于线缆长度范围内');

  const stepM=(speedMMin*intervalMs)/60000;
  insist(stepM>0,'采样步长须大于 0');
  const requiredPoints=Math.max(1,Math.floor(lengthM/stepM)+1);
  insist(
   requiredPoints<=200,
   `当前线长 ${lengthM} m 与采样步长 ${stepM.toFixed(3)} m 共需采样 ${requiredPoints} 点，超出单批 200 点上限；请缩短测试线长或增大采样间隔/线速`
  );
  this.assertStorageCapacity(requiredPoints);

  const totalPoints=requiredPoints;
  const tapeWidth=20;
  const baseOverlapWidth=metric==='SHIELD_OVERLAP_RATE'?((normalVal/100)*tapeWidth):2.5;
  const defectPhysicalMm=metric==='SHIELD_OVERLAP_RATE'?((defectVal/100)*tapeWidth):defectVal;

  const defects:Defect[]=[{
   name:metric==='WIRE_GAP'?'窄区间铜丝间隙偏大':'窄区间铜带搭盖不足',
   metric,
   start_m:defectStartM.toFixed(6),
   length_m:defectLengthM.toFixed(6),
   value_mm:Math.max(0,defectPhysicalMm).toFixed(6),
  }];
  const cable:Cable={
   name:lineId||'物理测试线缆',
   material_ref:'wb-physics',
   length_m:lengthM.toFixed(6),
   baseline:{
    tape_width_mm:tapeWidth.toFixed(6),
    overlap_width_mm:Math.max(0,Math.min(tapeWidth,baseOverlapWidth)).toFixed(6),
    wire_gap_mm:Math.max(0,metric==='WIRE_GAP'?normalVal:1.35).toFixed(6),
    diameter_x_mm:'40.000000',
    diameter_y_mm:'40.000000',
   },
   defects,
  };
  const detector:Detector={
   name:deviceId,
   device_id:deviceId,
   metric,
   step_m:Math.max(0.000001,stepM).toFixed(6),
   sampling_interval_ms:intervalMs,
   speed_m_min:speedMMin.toFixed(6),
   lower:metric==='SHIELD_OVERLAP_RATE'?'10':'',
   upper:metric==='WIRE_GAP'?String(processWidthMm??3):'',
  };

  const rng=mulberry32(seed);
  const endMs=Date.now();
  const baseMs=endMs-(totalPoints-1)*intervalMs;
  let hitDefectCount=0;
  const createdIds:string[]=[];

  this.queue.transaction(()=>{
   this.assertStorageCapacity(totalPoints,true);
   for(let i=0;i<totalPoints;i++){
    const posNum=Math.min(lengthM,Number((i*stepM).toFixed(6)));
    const inDefect=posNum>=defectStartM&&posNum<defectStartM+defectLengthM;
    if(inDefect)hitDefectCount++;
    const geom=observeCable(cable,fixed(posNum.toFixed(6)));
    const detected=detect(detector,geom);
    const jitter=(rng()-0.5)*0.04;
    const val=Number(Math.max(0.01,Number(detected.value)+jitter).toFixed(4));
    const gapLimit=processWidthMm??3.0;
    const isDefect=metric==='WIRE_GAP'?val>gapLimit:val<10.0;
    const res=this.insertOdmPoolRecord({
     deviceId,
     metric,
     lineId,
     selectedCustomerLineId,
     sampleMs:baseMs+i*intervalMs,
     scalarValue:val,
     seatM:Number(posNum.toFixed(4)),
     coreSpeed:Number(speedMMin.toFixed(2)),
     isDefectCandidate:isDefect,
     processWidthMm:metric==='WIRE_GAP'?processWidthMm:undefined,
     tapeWidthMm:tapeWidth,
     extraMeta:{
      emit_kind:'PHYSICS_SEEDED',
      seed,
      step_m:Number(stepM.toFixed(4)),
      in_defect_segment:inDefect,
     },
     inExistingTx:true,
     skipCapacityCheck:true,
    });
    createdIds.push(res.record_id);
   }
  });

  if(!this.collectorPaused&&process.env.SIM_VENDOR_BASE_URL){
   setTimeout(()=>{
    if(!this.closing&&!this.collectorPaused){
     void this.pollNow(deviceId,metric).catch(()=>{});
    }
   },280);
  }

  return {
   generated:createdIds.length,
   step_m:Number(stepM.toFixed(4)),
   defect_range_m:`${defectStartM} ~ ${(defectStartM+defectLengthM).toFixed(4)} m`,
   hit_defect_points:hitDefectCount,
   missed_narrow_defect:hitDefectCount===0,
   seed,
   summary:hitDefectCount===0
    ?`物理漏采已真实复现：采样步长 ${stepM.toFixed(3)} m 跨过了窄缺陷区段（${defectStartM}~${(defectStartM+defectLengthM).toFixed(3)} m），共生成 ${createdIds.length} 条记录，命中缺陷 0 点（固定种子 ${seed} 可 100% 复现）。`
    :`按固定种子 ${seed} 生成 ${createdIds.length} 条物理采样记录（步长 ${stepM.toFixed(3)} m），其中 ${hitDefectCount} 点命中预设缺陷区段。`,
  };
 }

 async controlStream(b:any){
  insist(b&&typeof b==='object'&&['start','stop'].includes(b.action),'请指定连续产出动作 start 或 stop');
  const metric=(b.metric||(this.stream.active?this.stream.metric:'WIRE_GAP')) as Metric;
  insist(['WIRE_GAP','SHIELD_OVERLAP_RATE','OVALITY'].includes(metric),'不支持的检测项目');
  const defaultDevice=metric==='WIRE_GAP'?'HY-JX-01':metric==='SHIELD_OVERLAP_RATE'?'HY-DG-01':'HY-BY-01';
  const deviceId=typeof b.device_id==='string'&&b.device_id.trim()
   ?b.device_id.trim()
   :(b.action==='stop'&&!b.metric&&this.stream.active?this.stream.device_id:defaultDevice);
  await this.assertDeviceAuthorized(deviceId);
  if(b.action==='stop'){
   this.stopStreamIfMatchesDevice(deviceId,null);
   return this.streamStatusForDevice(deviceId,metric);
  }
  insist(!this.drillExclusiveActive,'正在执行车间意外自动演练，请等待演练结束后再开启连续发数');
  const lineId=metric==='OVALITY'?'':(typeof b.line_id==='string'?b.line_id.trim():'');
  const intervalMs=Math.max(400,Math.min(15000,Number(b.interval_ms||1500)));
  const processWidthMm=b.process_width_mm===null?null:Math.max(0.01,Math.min(1000,Number(b.process_width_mm??3.0)));
  const normalVal=Number(b.normal_value??(metric==='WIRE_GAP'?1.35:metric==='SHIELD_OVERLAP_RATE'?15.2:2.1));
  const overVal=Number(b.over_value??(metric==='WIRE_GAP'?3.62:metric==='SHIELD_OVERLAP_RATE'?7.2:9.4));
  const defectRate=Math.max(0,Math.min(100,Number(b.defect_rate_pct??20)));
  const seatM=Math.max(0,Number(b.seat_m??0));
  const speedMMin=Math.max(0.1,Math.min(600,Number(b.speed_m_min??18.5)));

  this.assertStorageCapacity(1);

  if(this.stream.timer){clearInterval(this.stream.timer);this.stream.timer=null;}
  const runToken=randomUUID();
  const nextStream:StreamState={
   run_token:runToken,
   active:true,
   device_id:deviceId,
   metric,
   line_id:lineId,
   selected_customer_line_id:metric==='OVALITY'?'':(typeof b.selected_customer_line_id==='string'?b.selected_customer_line_id.trim():''),
   interval_ms:intervalMs,
   process_width_mm:processWidthMm,
   normal_value:normalVal,
   over_value:overVal,
   defect_rate_pct:defectRate,
   seat_m:seatM,
   speed_m_min:speedMMin,
   emitted_in_stream:0,
   last_error:null,
   in_flight:false,
   timer:null,
  };
  this.stream=nextStream;

  const stepOne=async()=>{
   if(this.closing||this.drillExclusiveActive||this.stream!==nextStream||this.stream.run_token!==runToken||!nextStream.active||nextStream.in_flight)return;
   nextStream.in_flight=true;
   this.streamStepInFlight=true;
   const isOver=Math.random()*100<nextStream.defect_rate_pct;
   const curSeat=Number(nextStream.seat_m.toFixed(4));
   // Exact physical displacement: v (m/min) * dt (ms) / 60000 (no artificial 0.5m minimum floor).
   const deltaM=(nextStream.speed_m_min*nextStream.interval_ms)/60000;
   try{
    await this.emitSingle({
     metric:nextStream.metric,
     device_id:nextStream.device_id,
     line_id:nextStream.line_id,
     selected_customer_line_id:nextStream.selected_customer_line_id,
     kind:isOver?'OVER':'NORMAL',
     process_width_mm:nextStream.process_width_mm,
     normal_value:nextStream.normal_value,
     over_value:nextStream.over_value,
     seat_m:curSeat,
     speed_m_min:nextStream.speed_m_min,
     require_bound_run:nextStream.metric==='OVALITY',
    });
    if(this.stream===nextStream&&this.stream.run_token===runToken&&nextStream.active){
     nextStream.seat_m=Number((curSeat+deltaM).toFixed(4));
     nextStream.emitted_in_stream++;
     nextStream.last_error=null;
    }
   }catch(e:any){
    if(this.stream===nextStream&&this.stream.run_token===runToken){
     nextStream.last_error=e instanceof Error?e.message:'连续产出异常已自动停止';
     if(nextStream.timer){clearInterval(nextStream.timer);nextStream.timer=null;}
     nextStream.active=false;
    }
   }finally{
    nextStream.in_flight=false;
    this.streamStepInFlight=false;
   }
  };
  await stepOne();
  if(this.stream===nextStream&&nextStream.active){
   nextStream.timer=setInterval(()=>{void stepOne();},intervalMs);
   nextStream.timer.unref();
  }
  return this.streamStatusForDevice(deviceId,metric);
 }

 streamStatus(){
  const {timer:_,in_flight:__,run_token:___,...rest}=this.stream;
  return rest;
 }

 private streamStatusForDevice(deviceId:string,metric:Metric){
  if(this.stream.device_id===deviceId){
   return this.streamStatus();
  }
  return {
   active:false,
   device_id:deviceId,
   metric,
   line_id:'',
   selected_customer_line_id:'',
   interval_ms:1500,
   process_width_mm:3.0,
   normal_value:metric==='WIRE_GAP'?1.35:metric==='SHIELD_OVERLAP_RATE'?15.2:2.1,
   over_value:metric==='WIRE_GAP'?3.62:metric==='SHIELD_OVERLAP_RATE'?7.2:9.4,
   defect_rate_pct:20,
   seat_m:10,
   speed_m_min:18.5,
   emitted_in_stream:0,
   last_error:null,
  };
 }

 private readVerdictCache(recordId:string){
  return this.queue.db.prepare('SELECT * FROM sim_workbench_verdict_cache WHERE record_id=?').get(recordId) as any;
 }

 private reconcileRow(row:any,preResolvedCollector?:any){
  const metric=row.metric as Metric;
  const cachedVerdict=this.readVerdictCache(row.record_id);

  if(metric==='OVALITY'){
   const extra=row.extra_json?JSON.parse(row.extra_json):{};
   const edgeRow=this.queue.db.prepare('SELECT * FROM sim_workbench_edge_outbox WHERE record_id=?').get(row.record_id) as any;
   if(!edgeRow){
    const chain=extra.edge_chain||'EDGE_UNAVAILABLE';
    return {
     chain_code:chain,
     chain_label:'本地协议帧预览（未入队列）',
     chain_detail:extra.edge_note||'',
     task_id:extra.task_id||null,
     task_code:extra.task_code||null,
     verdict:'NOT_EVALUATED',
     verdict_label:'未入库，不判定',
     evidence_state:'NOT_APPLICABLE',
     evidence_label:'测径仪无图像',
     receipt:null,
    };
   }

   const receiptObj=edgeRow.receipt_json?JSON.parse(edgeRow.receipt_json):null;
   if(edgeRow.center_state==='PENDING'){
    const isLocal=Boolean(edgeRow.local_accepted);
    return {
     chain_code:isLocal?'EDGE_LOCAL_DURABLE':'EDGE_SENDING',
     chain_label:isLocal?'边缘已落盘（待中心入库）':'待边缘终端接收',
     chain_detail:isLocal
      ?`Go 边缘已落盘托管${edgeRow.local_sample_id?`（序号 #${edgeRow.local_sample_id}）`:''}，等待中心回执确认后计入入库`
      :(edgeRow.last_error?`待重试：${edgeRow.last_error}`:'载荷已持久化，等待边缘接收'),
     task_id:extra.task_id||null,
     task_code:extra.task_code||null,
     verdict:'NOT_EVALUATED',
     verdict_label:isLocal?'待中心入库后判定':'待边缘上传后判定',
     evidence_state:'NOT_APPLICABLE',
     evidence_label:'测径仪无图像',
     receipt:null,
    };
   }

   if(edgeRow.center_state==='EDGE_REJECTED'){
    return {
     chain_code:'EDGE_REJECTED',
     chain_label:'边缘端已拒收（未上送平台）',
     chain_detail:edgeRow.last_error||'记录未通过边缘终端本地校验',
     task_id:extra.task_id||null,
     task_code:extra.task_code||null,
     verdict:'NOT_EVALUATED',
     verdict_label:'边缘拒收，未入库',
     evidence_state:'NOT_APPLICABLE',
     evidence_label:'测径仪无图像',
     receipt:null,
    };
   }

   const verdict=edgeRow.center_state==='STORED'
    ?(cachedVerdict?cachedVerdict.quality_result:'PENDING_CONFIRM')
    :'NOT_EVALUATED';
   const verdictLabel=edgeRow.center_state==='STORED'
    ?(cachedVerdict?evaluationReasonCn(cachedVerdict.quality_result,cachedVerdict.evaluation_reason):'已入库，判定待确认')
    :(edgeRow.center_state==='QUARANTINED'?'记录被平台隔离':'记录被平台拒绝');

   return {
    chain_code:edgeRow.center_state,
    chain_label:edgeRow.center_state==='STORED'?'平台已入库':edgeRow.center_state==='QUARANTINED'?'平台已隔离':'平台已拒绝',
    chain_detail:receiptErrorCn(receiptObj?.error_code),
    task_id:cachedVerdict?.task_id||extra.task_id||null,
    task_code:extra.task_code||null,
    verdict,
    verdict_label:verdictLabel,
    evidence_state:'NOT_APPLICABLE',
    evidence_label:'测径仪无图像',
    receipt:receiptObj,
   };
  }

  const collector=preResolvedCollector!==undefined?preResolvedCollector:this.ensureOdmCollector(row.device_id,metric);
  if(!collector){
   return {
    chain_code:'VENDOR_QUEUED',
    chain_label:'设备接口已产出',
    chain_detail:'等待采集轮询服务就绪',
    task_id:null,
    task_code:null,
    verdict:'NOT_EVALUATED',
    verdict_label:'等待平台接收',
    evidence_state:row.has_pic?'GENERATED_LOCAL':'NONE',
    evidence_label:row.has_pic?'模拟图待拉取':'无图',
    receipt:null,
   };
  }

  const isUnlabeledSample=String(row.line_id||'').trim().length===0;
  const skipped=isUnlabeledSample?(collector.db.prepare('SELECT reason,recorded_at FROM skipped_unlabeled WHERE id=?').get(row.record_id) as any):null;
  if(skipped){
   return {
    chain_code:'SKIPPED_EMPTY_LINE',
    chain_label:'空单号暖机（采集器已跳过）',
    chain_detail:'设备未带任务单号(lineId)，M08 按契约跳过不建单',
    task_id:null,
    task_code:null,
    verdict:'NOT_EVALUATED',
    verdict_label:'未关联任务单',
    evidence_state:'SKIPPED',
    evidence_label:'未建单不拉图',
    receipt:null,
   };
  }

  const rawOutbox=collector.db.prepare('SELECT line_id,payload,state,receipt FROM outbox WHERE id=?').get(row.record_id) as any;
  const outbox=rawOutbox?.payload&&this.isOwnedOutboxPayload(row.device_id,String(row.record_id),rawOutbox.payload)?rawOutbox:null;
  if(!outbox){
   return {
    chain_code:'VENDOR_QUEUED',
    chain_label:this.collectorPaused?'设备接口已产出（轮询已暂停）':'设备接口已产出（待 M08 拉取）',
    chain_detail:`已写入 ${paths[metric]} 接口返回池`,
    task_id:null,
    task_code:null,
    verdict:'NOT_EVALUATED',
    verdict_label:'待采集器拉取',
    evidence_state:row.has_pic?'GENERATED_LOCAL':'NONE',
    evidence_label:row.has_pic?'模拟图已就绪':'合格无抓拍',
    receipt:null,
   };
  }

  if(outbox.state==='TIME_CONFLICT'){
   return {
    chain_code:'TIME_CONFLICT',
    chain_label:'采样时间冲突，已在本地隔离',
    chain_detail:'未匹配到采样时段内的检测任务。请核对设备时间和任务单号。',
    task_id:null,task_code:null,verdict:'NOT_EVALUATED',verdict_label:'未判定',
    evidence_state:'SKIPPED',evidence_label:'未入库，不拉图',receipt:null,
   };
  }
  const payload=JSON.parse(outbox.payload);
  const binding=collector.bindingForRecord(outbox.line_id,payload);
  const receiptObj=outbox.receipt?JSON.parse(outbox.receipt):null;
  const evRow=collector.db.prepare('SELECT state,detail FROM evidence_sync WHERE id=?').get(row.record_id) as any;

  if(outbox.state==='PENDING'){
   return {
    chain_code:'COLLECTOR_PENDING',
    chain_label:'M08 已拉取 · 待平台入库回执',
    chain_detail:'已在采集器本地队列持久化，断网恢复后原键补传',
    task_id:payload.task_id||binding?.task_id||null,
    task_code:binding?.task_code||null,
    verdict:'NOT_EVALUATED',
    verdict_label:'等待平台入库判定',
    evidence_state:row.has_pic?'PENDING':'NONE',
    evidence_label:row.has_pic?'待入库后拉图':'无图',
    receipt:null,
   };
  }

  if(!cachedVerdict&&(outbox.state==='STORED'||outbox.state==='QUARANTINED')){
   this.needsCheckDevices.set(row.device_id,metric);
  }

  const verdict=outbox.state==='STORED'
   ?(cachedVerdict?cachedVerdict.quality_result:'PENDING_CONFIRM')
   :'NOT_EVALUATED';
  const verdictLabel=outbox.state==='STORED'
   ?(cachedVerdict?evaluationReasonCn(cachedVerdict.quality_result,cachedVerdict.evaluation_reason):'已入库，判定待确认')
   :(outbox.state==='QUARANTINED'?'记录被平台隔离':'记录被平台拒绝');

  let evidenceLabel='合格不拉图';
  if(evRow?.state==='UPLOADED')evidenceLabel='模拟图已归档平台';
  else if(evRow?.state==='SKIPPED')evidenceLabel=row.has_pic?'未触发平台超限跳过拉图':'合格不拉图';
  else if(evRow?.state==='PENDING'||evRow?.state==='RETRYABLE')evidenceLabel='模拟图上传中';
  else if(evRow?.state==='FAILED')evidenceLabel='模拟图上传失败';
  else if(!row.has_pic)evidenceLabel='无抓拍图';

  return {
   chain_code:outbox.state,
   chain_label:outbox.state==='STORED'?'平台已入库':outbox.state==='QUARANTINED'?'平台已隔离':'平台已拒绝',
   chain_detail:receiptErrorCn(receiptObj?.error_code),
   task_id:cachedVerdict?.task_id||payload.task_id||binding?.task_id||null,
   task_code:cachedVerdict?.task_id&&cachedVerdict.task_id!==binding?.task_id?null:binding?.task_code||null,
   verdict,
   verdict_label:verdictLabel,
   evidence_state:evRow?.state||(row.has_pic?'GENERATED_LOCAL':'NONE'),
   evidence_label:evidenceLabel,
   receipt:receiptObj,
  };
 }

 async workbenchState(query:Record<string,string>){
  const metric=(['WIRE_GAP','SHIELD_OVERLAP_RATE','OVALITY'].includes(query.metric)?query.metric:'WIRE_GAP') as Metric;
  const defaultDevice=metric==='WIRE_GAP'?'HY-JX-01':metric==='SHIELD_OVERLAP_RATE'?'HY-DG-01':'HY-BY-01';
  if(query.device_id!==undefined&&query.device_id!==''){
   insist(/^[A-Za-z0-9._:-]{1,128}$/.test(query.device_id),'设备编号格式无效');
  }
  const deviceId=query.device_id?query.device_id:defaultDevice;
  await this.assertDeviceAuthorized(deviceId);
  const limit=Math.min(60,Math.max(5,Number(query.limit||25)));

  const rows=this.queue.db.prepare(
   'SELECT * FROM sim_workbench_sample WHERE metric=? AND device_id=? ORDER BY seq DESC LIMIT ?'
  ).all(metric,deviceId,limit) as any[];

  if(rows.length){
   await this.syncCenterEvaluations(deviceId,metric,rows.map(r=>String(r.record_id)));
  }

  const preCollector=(metric==='WIRE_GAP'||metric==='SHIELD_OVERLAP_RATE')
   ?this.ensureOdmCollector(deviceId,metric)
   :undefined;
  const samples=rows.map(r=>{
   const rec=this.reconcileRow(r,preCollector);
   let processWidthText:string|null=null;
   if(r.metric==='WIRE_GAP'&&r.wire_json){
    try{
     const w=JSON.parse(r.wire_json);
     if(w?.processWidth!==null&&w?.processWidth!==undefined&&w?.processWidth!==''){
      processWidthText=String(w.processWidth);
     }
    }catch{}
   }
   return {
    record_id:r.record_id,
    seq:r.seq,
    device_id:r.device_id,
    metric:r.metric,
    line_id:r.line_id,
    selected_customer_line_id:r.selected_customer_line_id,
    line_mismatch:metric!=='OVALITY'&&Boolean(r.selected_customer_line_id&&r.line_id!==r.selected_customer_line_id),
    sample_ms:r.sample_ms,
    sample_time_iso:new Date(r.sample_ms).toISOString(),
    value_text:r.value_text,
    process_width_text:processWidthText,
    unit:r.unit,
    data_status:r.data_status,
    position_m:r.position_m,
    core_speed:r.core_speed,
    has_pic:Boolean(r.has_pic),
    ...rec,
   };
  });

  let vendorHttpPreview:any=null;
  if(metric==='WIRE_GAP'||metric==='SHIELD_OVERLAP_RATE'){
   const nowMs=Date.now();
   const minMs=rows.length?Math.min(...rows.map(r=>Number(r.sample_ms)))-1000:(nowMs-3600000);
   const maxMs=rows.length?Math.max(...rows.map(r=>Number(r.sample_ms)))+1000:nowMs;
   const reqBody:any={
    lineId:query.line_id||'',
    startTime:dateText(minMs,480),
    endTime:dateText(maxMs,480),
    page:1,
    limit:20,
    ...(metric==='WIRE_GAP'?{dataType:'GAP'}:{}),
   };
   const actualPoll=this.lastActualPollHttp.get(deviceId)||null;
   try{
    vendorHttpPreview={
     note:'当前设备 HTTP 接口池即时可拉取预览（最近 20 条）；下方同时附上 M08 采集器最近一次真实 HTTP 轮询记录',
     method:'POST',
     endpoint:paths[metric],
     last_actual_collector_poll:actualPoll,
     preview_request_body:reqBody,
     preview_response_body:vendorQuery(this.queue.db,metric,deviceId,reqBody,true),
    };
   }catch{
    vendorHttpPreview={
     note:'当前设备 HTTP 接口池即时可拉取预览',
     method:'POST',
     endpoint:paths[metric],
     last_actual_collector_poll:actualPoll,
     preview_request_body:reqBody,
     preview_response_body:null,
    };
   }
  }else{
   vendorHttpPreview={
    note:'170A-2D 协议双轴寄存器帧预览（最近 5 条）',
    method:'MODBUS_RTU -> GO_EDGE_HTTP',
    endpoint:'170A-2D 双轴寄存器帧 -> Go 边缘终端 (4198)',
    latest_frames:rows.slice(0,5).map(r=>JSON.parse(r.wire_json)),
   };
  }

  const totalRow=this.queue.db.prepare('SELECT total FROM sim_workbench_device_count WHERE device_id=? AND metric=?').get(deviceId,metric) as any;
  const counts={
   total:Number(totalRow?.total||0),
   queued:samples.filter(s=>s.chain_code==='VENDOR_QUEUED').length,
   stored:samples.filter(s=>s.chain_code==='STORED').length,
   edge_durable:samples.filter(s=>s.chain_code==='EDGE_LOCAL_DURABLE').length,
   failed_verdict:samples.filter(s=>s.verdict==='FAIL').length,
  };

  return {
   metric,
   device_id:deviceId,
   collector_paused:this.collectorPaused,
   last_poll:this.lastPollInfo.get(deviceId)||null,
   stream:this.streamStatusForDevice(deviceId,metric),
   counts,
   samples,
   vendor_http_preview:vendorHttpPreview,
   as_of:new Date().toISOString(),
  };
 }

 async sampleDetail(recordId:string){
  const row=this.queue.db.prepare('SELECT * FROM sim_workbench_sample WHERE record_id=?').get(recordId) as any;
  if(!row)throw new ModelError(404,'SAMPLE_NOT_FOUND','未找到该模拟接口记录');
  // Force live authorization verification (zero stale revocation window on individual sample detail).
  await this.assertDeviceAuthorized(row.device_id,true);
  await this.syncCenterEvaluations(row.device_id,row.metric as Metric,[recordId]);
  const rec=this.reconcileRow(row);
  const cachedVerdict=this.readVerdictCache(recordId);
  let mappedPayload:any=null;
  let bindingDetail:any=null;
  if(row.metric==='WIRE_GAP'||row.metric==='SHIELD_OVERLAP_RATE'){
   const collector=this.ensureOdmCollector(row.device_id,row.metric);
   if(collector){
    const rawOut=collector.db.prepare('SELECT line_id,payload,state,receipt FROM outbox WHERE id=?').get(recordId) as any;
    const outbox=rawOut?.payload&&this.isOwnedOutboxPayload(row.device_id,recordId,rawOut.payload)?rawOut:null;
    if(outbox?.payload&&outbox.state!=='TIME_CONFLICT'){
     mappedPayload=JSON.parse(outbox.payload);
     bindingDetail=collector.bindingForRecord(outbox.line_id,mappedPayload);
    }
   }
  }else if(row.metric==='OVALITY'){
   const edgeRow=this.queue.db.prepare('SELECT payload_json FROM sim_workbench_edge_outbox WHERE record_id=?').get(recordId) as any;
   if(edgeRow?.payload_json)mappedPayload=JSON.parse(edgeRow.payload_json);
  }
  return {
   record_id:row.record_id,
   seq:row.seq,
   device_id:row.device_id,
   metric:row.metric,
   line_id:row.line_id,
   selected_customer_line_id:row.selected_customer_line_id,
   sample_time_iso:new Date(row.sample_ms).toISOString(),
   has_pic:Boolean(row.has_pic),
   pic_preview_url:row.has_pic?`/api/workbench/pic/${encodeURIComponent(row.record_id)}`:null,
   reconciliation:rec,
   center_evaluation:cachedVerdict
    ?{
      stored_id:cachedVerdict.stored_id,
      task_id:cachedVerdict.task_id,
      quality_result:cachedVerdict.quality_result,
      evaluation_reason:cachedVerdict.evaluation_reason,
      eligibility:cachedVerdict.eligibility,
      evaluated_value:cachedVerdict.evaluated_value,
      sheath_result:cachedVerdict.sheath_json?JSON.parse(cachedVerdict.sheath_json):null,
      fetched_at:cachedVerdict.fetched_at,
     }
    :null,
   vendor_wire_json:JSON.parse(row.wire_json),
   mapped_platform_payload:mappedPayload,
   platform_binding:bindingDetail,
  };
 }

 async readAuthorizedPicture(recordId:string):Promise<Buffer|null>{
  const wbRow=this.queue.db.prepare('SELECT device_id FROM sim_workbench_sample WHERE record_id=?').get(recordId) as any;
  const vendorRow=!wbRow?(this.queue.db.prepare('SELECT device_id FROM vendor_http_sample WHERE record_id=?').get(recordId) as any):null;
  const deviceId=wbRow?.device_id||vendorRow?.device_id;
  if(!deviceId)return null;
  // Force live authorization verification (zero stale revocation window on picture reads).
  await this.assertDeviceAuthorized(deviceId,true);
  return readVendorPicture(this.queue.db,recordId);
 }

 async close(){
  this.closing=true;
  if(this.bgTimer){clearInterval(this.bgTimer);this.bgTimer=null;}
  if(this.stream.timer){clearInterval(this.stream.timer);this.stream.timer=null;}
  this.stream.run_token='';
  this.stream.active=false;
  if(this.bgPromise){
   await this.bgPromise.catch(()=>{});
  }
  for(const p of this.pollInFlight.values()){
   await p.catch(()=>{});
  }
  for(const p of this.edgeFlushLocks.values()){
   await p.catch(()=>{});
  }
  for(const entry of this.collectors.values()){
   try{
    await entry.instance.stop();
   }catch{}
   try{
    entry.instance.close();
   }catch{}
  }
  this.collectors.clear();
 }
}
