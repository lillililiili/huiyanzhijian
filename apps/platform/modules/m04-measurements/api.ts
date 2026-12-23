import {storeSheathResult} from './paired';
import {storeProjection} from './projection';
import {readWireGapTrend} from './wire-gap-trend';
import {hydrateMeasurementRows,ovalityTaskStats,readTaskStatistics,hydrateCalculatedValues} from './storage-api';
import {hydrateEvidenceFlags,readMeasurementEvidenceImage,storeDeviceEvidence,verifyMeasurementEvidenceRefs,type ParsedEvidenceUpload} from './evidence';
import {ovalityTimeseries} from './timeseries';
import {randomUUID,createHmac} from 'node:crypto';
import Decimal from 'decimal.js';
import type {PoolClient} from 'pg';
import {pool,transaction,lock,timestamp} from '../../infrastructure/db';
import {ApiError,requireValue,object,idPattern} from '../../infrastructure/errors';
import {digest,instantMicros} from '../../infrastructure/canonical';
import {validate} from '../../infrastructure/schema';
import {IdentityApi,allow,deviceScope,type Actor,type Context} from '../m00-identity/api';
import {CatalogApi} from '../m01-catalog/api';
import {TaskApi} from '../m02-tasks/api';
import {RuleApi,units,unapproved,buildWireGapDeviceRuleSnapshot,normalizeWireGapProcessWidthMm,normalizeWireGapNonNegativeMm} from '../m03-rules/api';
import {currentMetricScope} from '../../infrastructure/metric-scope';
type ResolveAlarmRecords=(db:Pick<PoolClient,'query'>,actor:Actor,id:string)=>Promise<{task_id:string;record_ids:string[]}>;
/** FT01: history counts stop here; the page shows “超过 10000 条”. */
export const TOTAL_CAP=10000;
export const limits={measurements_per_batch:500,alarms_per_batch:100,json_body_bytes:1048576,evidence_bytes:8388608,heartbeat_interval_seconds:10,offline_after_seconds:30,heartbeat_max_age_seconds:15,clock_skew_seconds:5};
function uint(v:string|null){return v===null||BigInt(v)<=18446744073709551615n;}
function rawValid(v:any,depth=0):boolean {if(depth>8)return false;if(typeof v==='number')return Number.isSafeInteger(v);if(v&&typeof v==='object'){if(!Array.isArray(v)&&Object.keys(v).length>128)return false;return Object.values(v).every(x=>rawValid(x,depth+1));}return true;}

function extractWireGapAvgWidthMm(r:any):string|null{
 const rawData=r?.raw?.data;
 if(!rawData||typeof rawData!=='object')return null;
 if(rawData.avg_gap_width!==undefined&&rawData.avg_gap_width!==null){
  const direct=normalizeWireGapNonNegativeMm(rawData.avg_gap_width,'mm');
  if(direct!==null)return direct;
 }
 if(typeof rawData.vendor_record_json==='string'&&rawData.vendor_record_json.includes('avgGapWidth')){
  try{
   const parsed=JSON.parse(rawData.vendor_record_json);
   const unit=typeof rawData.gap_unit==='string'?rawData.gap_unit:'mm';
   return normalizeWireGapNonNegativeMm(parsed?.avgGapWidth,unit);
  }catch{return null;}
 }
 return null;
}

function wireGapFrameGroupKey(r:any):string{
 const rawFk=r?.raw?.data?.frame_key;
 if(typeof rawFk==='string'&&rawFk.trim().length>0)return `${r.device_id}|${rawFk.trim()}`;
 const src=typeof r?.source_record_id==='string'?r.source_record_id:'';
 const m=src.match(/^(.+)-\d+$/);
 if(m)return `${r.device_id}|${r.task_id||''}|${r.sample_time||''}|${m[1]}`;
 return `${r.device_id}|${r.record_id||''}`;
}

function computeBatchFrameAvgMap(records:any[]):Map<string,string>{
 const groups=new Map<string,Decimal[]>();
 const explicit=new Map<string,string>();
 for(const r of records){
  if(!r||typeof r!=='object')continue;
  const v=r.values?.[0];
  if(!v||v.metric_code!=='WIRE_GAP')continue;
  const gk=wireGapFrameGroupKey(r);
  const exp=extractWireGapAvgWidthMm(r);
  if(exp!==null&&!explicit.has(gk))explicit.set(gk,exp);
  if(v.data_status==='VALID'&&v.value!==null&&v.value!==undefined){
   try{
    const d=new Decimal(String(v.value));
    if(d.isFinite()&&d.gte(0)){
     let arr=groups.get(gk);
     if(!arr){arr=[];groups.set(gk,arr);}
     arr.push(d);
    }
   }catch{}
  }
 }
 const out=new Map<string,string>();
 for(const [gk,arr] of groups.entries()){
  if(explicit.has(gk)){out.set(gk,explicit.get(gk)!);continue;}
  let sum=new Decimal(0);
  for(const d of arr)sum=sum.plus(d);
  out.set(gk,sum.div(arr.length).toFixed(6).replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,''));
 }
 for(const [gk,exp] of explicit.entries()){
  if(!out.has(gk))out.set(gk,exp);
 }
 return out;
}

function evaluateWireGapDeviceRecord(r:any,baseRule:any,frameAvgMm?:string|null){
 const v=r?.values?.[0];
 if(!v||v.metric_code!=='WIRE_GAP'||r.source_type!=='DEVICE')return null;
 // Preserve frozen M03 recipe immutability for explicit recipe-bound tasks (e.g. VITE_ENABLED_METRICS=ALL).
 if(r.recipe_version_id||(baseRule?.comparison&&baseRule?.parameters?.source!=='DEVICE_PROCESS_WIDTH')){
  return null;
 }
 const rawData=r.raw?.data;
 const isOdmGap=r.raw?.schema_version==='inspur-gap-http.v1'
  ||Boolean(rawData&&typeof rawData==='object'&&('process_width' in rawData||'vendor_record_json' in rawData))
  ||baseRule?.parameters?.source==='DEVICE_PROCESS_WIDTH'
  ||!r.recipe_version_id;
 if(!isOdmGap)return null;
 let processWidthMm:string|null=null;
 if(rawData&&typeof rawData==='object'){
  if(rawData.process_width!==undefined&&rawData.process_width!==null){
   processWidthMm=normalizeWireGapProcessWidthMm(rawData.process_width,'mm');
  }else if(typeof rawData.vendor_record_json==='string'){
   try{
    const parsed=JSON.parse(rawData.vendor_record_json);
    const unit=typeof rawData.gap_unit==='string'?rawData.gap_unit:'mm';
    processWidthMm=normalizeWireGapProcessWidthMm(parsed?.processWidth,unit);
   }catch{processWidthMm=null;}
  }
 }
 // Per-record device standard: NEVER borrow an earlier row's processWidth when this record omitted processWidth!
 if(v.data_status!=='VALID'){
  return {
   evaluation:{quality_result:'NOT_EVALUATED',reason_code:v.reason_code||'INVALID_DATA'},
   ruleSnapshot:processWidthMm?buildWireGapDeviceRuleSnapshot(r.data_environment,processWidthMm):buildWireGapDeviceRuleSnapshot(r.data_environment,null),
  };
 }
 if(v.value===null||v.value===undefined||new Decimal(String(v.value)).lt(0)){
  return {
   evaluation:{quality_result:'NOT_EVALUATED',reason_code:'VENDOR_NEGATIVE_VALUE_INVALID'},
   ruleSnapshot:processWidthMm?buildWireGapDeviceRuleSnapshot(r.data_environment,processWidthMm):buildWireGapDeviceRuleSnapshot(r.data_environment,null),
  };
 }
 if(processWidthMm!==null){
  const judgedGap=frameAvgMm??extractWireGapAvgWidthMm(r)??String(v.value);
  const ok=new Decimal(judgedGap).lte(processWidthMm);
  return {
   evaluation:{quality_result:ok?'PASS':'FAIL',reason_code:null},
   ruleSnapshot:buildWireGapDeviceRuleSnapshot(r.data_environment,processWidthMm),
  };
 }
 return {
  evaluation:{quality_result:'NOT_EVALUATED',reason_code:'DEVICE_PROCESS_WIDTH_MISSING'},
  ruleSnapshot:buildWireGapDeviceRuleSnapshot(r.data_environment,null),
 };
}

export function decode170A2DStatusWord(statusHexOrInt: unknown) {
  let word = 0x0002;
  if (typeof statusHexOrInt === 'string' && /^0x[0-9a-fA-F]+$/.test(statusHexOrInt)) {
    word = parseInt(statusHexOrInt, 16);
  } else if (typeof statusHexOrInt === 'number' && Number.isInteger(statusHexOrInt)) {
    word = statusHexOrInt & 0xffff;
  }
  const axisCount = word & 0x000f;
  const deviceFault = (word & (1 << 7)) !== 0;
  const deviceNoObject = (word & (1 << 6)) !== 0;
  const deviceError = (word & (1 << 5)) !== 0;
  const axis1Fault = (word & (1 << 11)) !== 0;
  const axis1NoObject = (word & (1 << 10)) !== 0;
  const axis1Error = (word & (1 << 9)) !== 0;
  const axis2Fault = (word & (1 << 15)) !== 0;
  const axis2NoObject = (word & (1 << 14)) !== 0;
  const axis2Error = (word & (1 << 13)) !== 0;
  const hasAnyAbnormalBit = (word & 0xeee0) !== 0;

  let displaySymbol = 'Norm';
  if (deviceFault || axis1Fault || axis2Fault) displaySymbol = 'FAUL';
  else if (axis1Error && axis2Error) displaySymbol = 'Err-3 / Err-4';
  else if (axis1Error) displaySymbol = 'Err-3 (X轴无光或多根被测物)';
  else if (axis2Error) displaySymbol = 'Err-4 (Y轴无光或多根被测物)';
  else if (axis1NoObject && axis2NoObject) displaySymbol = 'Err-6 / Err-7 (¯_¯_¯)';
  else if (axis1NoObject) displaySymbol = 'Err-6 (X轴未检测到被测物)';
  else if (axis2NoObject) displaySymbol = 'Err-7 (Y轴未检测到被测物)';
  else if (deviceNoObject) displaySymbol = '¯_¯_¯';

  return {
    status_word_hex: '0x' + (word & 0xffff).toString(16).toUpperCase().padStart(4, '0'),
    axis_count: axisCount,
    has_abnormal_bit: hasAnyAbnormalBit,
    device_state: { fault: deviceFault, no_object: deviceNoObject, error: deviceError },
    axis1_x_state: { fault: axis1Fault, no_object: axis1NoObject, error: axis1Error },
    axis2_y_state: { fault: axis2Fault, no_object: axis2NoObject, error: axis2Error },
    display_symbol: displaySymbol,
  };
}

export function validateOvalityObservation(r: any) {
  const v = r?.values?.[0];
  if (!v || v.metric_code !== 'OVALITY') return;
  const obs = r?.raw?.data?.observation;
  if(v.method_id==='roundness-min-max.v1'&&r.data_status==='VALID')requireValue(obs?.diameter_x_mm!==undefined&&obs?.diameter_y_mm!==undefined,'RECORD_INVALID','圆整度需要原始X/Y直径');
  if (!obs || typeof obs !== 'object') return;

  const statusHex = obs.registers?.['0x0200_status_word'] ?? r?.raw?.data?.status_word;
  if (r.data_status === 'VALID') {
    if (statusHex !== undefined) {
      const decoded = decode170A2DStatusWord(statusHex);
      requireValue(decoded.axis_count === 2, 'RECORD_INVALID', '170A-2D状态字(0x0200)轴数必须为2');
      requireValue(!decoded.has_abnormal_bit, 'RECORD_INVALID', '170A-2D状态字(0x0200)含故障/无被测物/错误位，不能作为VALID有效记录入库');
    }
    if (obs.diameter_x_mm !== undefined && obs.diameter_y_mm !== undefined) {
      let dx: Decimal, dy: Decimal;
      try {
        dx = new Decimal(String(obs.diameter_x_mm));
        dy = new Decimal(String(obs.diameter_y_mm));
      } catch {
        throw new ApiError(400, 'RECORD_INVALID', '170A-2D双向测径仪X/Y轴直径必须为有效十进制数值');
      }
      requireValue(dx.isFinite() && dy.isFinite() && dx.gt(0) && dy.gt(0), 'RECORD_INVALID', 'VALID有效状态下170A-2D双轴直径(Dx, Dy)必须大于0');

      const avg = dx.plus(dy).div(2);
      const diff = dx.minus(dy).abs();
      const ratioMethod=v.method_id==='roundness-min-max.v1';
      const expectedOvalityPct = ratioMethod?Decimal.min(dx,dy).div(Decimal.max(dx,dy)):diff.div(avg).times(100);

      if (v.value !== null && v.value !== undefined) {
        const reportedVal = new Decimal(String(v.value));
        requireValue(
          reportedVal.minus(expectedOvalityPct).abs().lte(new Decimal(ratioMethod?'0.0000000001':'0.05')),
          'RECORD_INVALID',
          '测量值与当前方法的X/Y推导结果不一致'
        );
      }
    }
  }
}

export function extractOvalityTelemetry(rawPayload: any) {
  const obs = rawPayload?.raw?.data?.observation;
  if (!obs || typeof obs !== 'object' || obs.diameter_x_mm === undefined || obs.diameter_y_mm === undefined) {
    return null;
  }
  const statusHex = obs.registers?.['0x0200_status_word'] ?? rawPayload?.raw?.data?.status_word ?? '0x0002';
  const statusDecoded = decode170A2DStatusWord(statusHex);
  const dx = Number(obs.diameter_x_mm);
  const dy = Number(obs.diameter_y_mm);
  const major = obs.major_axis_mm !== undefined ? String(obs.major_axis_mm) : Math.max(dx, dy).toFixed(6);
  const minor = obs.minor_axis_mm !== undefined ? String(obs.minor_axis_mm) : Math.min(dx, dy).toFixed(6);
  const avg = obs.average_diameter_mm !== undefined ? String(obs.average_diameter_mm) : ((dx + dy) / 2).toFixed(6);
  const diff = obs.ovality_difference_mm !== undefined ? String(obs.ovality_difference_mm) : Math.abs(dx - dy).toFixed(6);
  const centripetalF =
    obs.centripetal_ratio_f !== undefined
      ? String(obs.centripetal_ratio_f)
      : Math.max(dx, dy) > 0
        ? (Math.min(dx, dy) / Math.max(dx, dy)).toFixed(6)
        : '0';
  const axisRatio =
    obs.axis_ratio_f !== undefined
      ? String(obs.axis_ratio_f)
      : Math.min(dx, dy) > 0
        ? (Math.max(dx, dy) / Math.min(dx, dy)).toFixed(6)
        : '0';

  return {
    instrument_model: obs.instrument_model || rawPayload?.raw?.data?.instrument_model || 'Opmac-170AL2-2D',
    protocol: obs.protocol || rawPayload?.raw?.data?.protocol || 'MODBUS_RTU',
    comm_settings: obs.comm_settings || 'ADD1=1, BAUD1=9600, CH-T1=2 (Modbus-RTU 8N1)',
    status_decoded: statusDecoded,
    diameter_x_mm: String(obs.diameter_x_mm),
    diameter_y_mm: String(obs.diameter_y_mm),
    axis1_position_pct: obs.axis1_position_pct ?? obs.registers?.['0x0203_axis1_position'] ?? 0,
    axis2_position_pct: obs.axis2_position_pct ?? obs.registers?.['0x0205_axis2_position'] ?? 0,
    major_axis_mm: major,
    minor_axis_mm: minor,
    average_diameter_mm: avg,
    reference_diameter_mm: obs.reference_diameter_mm ?? null,
    deviation_avg_mm: obs.deviation_avg_mm ?? null,
    deviation_x_mm: obs.deviation_x_mm ?? null,
    deviation_y_mm: obs.deviation_y_mm ?? null,
    ovality_difference_mm: diff,
    centripetal_ratio_f: centripetalF,
    axis_ratio_f: axisRatio,
    registers: obs.registers || null,
  };
}
export class MeasurementApi{
 constructor(private identity:IdentityApi,private catalog:CatalogApi,private tasks:TaskApi,private rules:RuleApi){}
 async profile(actor:Actor){const devices=[];for(const id of actor.devices){const d=await this.catalog.getDevice(actor.factory,id);devices.push({device_id:id,metric_codes:[d.metric_code],raw_schema_versions:d.raw_schema_versions,source_identification:d.source_identification,position_supported:true,image_supported:d.metric_code!=='OVALITY',source_alarm_supported:false,offline_replay_supported:true});}return {schema_versions:['1.0'],server_time:new Date().toISOString(),factory_id:actor.factory,data_environment:actor.environment,devices,limits,rate_limit_policy_id:'b1-device-120-per-minute',retention_policy_id:'b1-no-auto-purge'};}
 async session(ctx:Context,b:any){validate('SessionRequest',b);deviceScope(ctx.actor,b.device_id,b.data_environment);const device=await this.catalog.getDevice(ctx.actor.factory,b.device_id);requireValue(device.enabled,'ACCESS_DENIED','设备已停用',403);return transaction(async db=>{
  await lock(db,'connection:'+b.device_id);const old=await db.query('SELECT * FROM m04.device_connection WHERE device_id=$1 AND client_session_id=$2',[b.device_id,b.client_session_id]);let connection:string;
  if(old.rowCount){requireValue(!old.rows[0].superseded_at,'SESSION_SUPERSEDED','旧连接已被替代',409);requireValue(old.rows[0].payload_hash===digest(b),'RECORD_PAYLOAD_CONFLICT','会话内容发生变化',409);connection=old.rows[0].id;}
  else{connection=randomUUID();await db.query('UPDATE m04.device_connection SET superseded_at=now(),online_until=NULL WHERE device_id=$1 AND superseded_at IS NULL',[b.device_id]);await db.query('INSERT INTO m04.device_connection(id,factory_id,device_id,client_session_id,payload_hash) VALUES($1,$2,$3,$4,$5)',[connection,ctx.actor.factory,b.device_id,b.client_session_id,digest(b)]);await this.identity.audit(ctx,'DEVICE_SESSION_OPEN','DEVICE',b.device_id,{},db);}
  return {connection_id:connection,device_id:b.device_id,client_session_id:b.client_session_id,active:true,server_time:new Date().toISOString()};
 });}
 async checkConnection(actor:Actor,device:string,id:string){deviceScope(actor,device);const r=await pool.query('SELECT 1 FROM m04.device_connection WHERE id=$1 AND device_id=$2 AND factory_id=$3 AND superseded_at IS NULL',[id,device,actor.factory]);requireValue(r.rowCount,'SESSION_SUPERSEDED','连接已被替代或不存在',409);}
 async heartbeat(ctx:Context,b:any){validate('Heartbeat',b);deviceScope(ctx.actor,b.device_id,b.data_environment);requireValue(uint(b.heartbeat_sequence),'REQUEST_INVALID','序号超出uint64');const d=await this.catalog.getDevice(ctx.actor.factory,b.device_id);requireValue(d.enabled,'ACCESS_DENIED','设备已停用',403);return transaction(async db=>{
  const r=await db.query('SELECT * FROM m04.device_connection WHERE id=$1 AND device_id=$2 AND factory_id=$3 AND superseded_at IS NULL FOR UPDATE',[b.connection_id,b.device_id,ctx.actor.factory]);requireValue(r.rowCount,'SESSION_SUPERSEDED','连接已被替代',409);const now=Date.now(),age=now-Date.parse(b.sent_at),last=r.rows[0].last_heartbeat_sequence;
  const reason=age>15000?'HEARTBEAT_EXPIRED':age< -5000?'CLOCK_SKEW':last!==null&&BigInt(b.heartbeat_sequence)<=BigInt(last)?'HEARTBEAT_OUT_OF_ORDER':null;
  const disconnected=b.instrument_state==='DISCONNECTED';
  const until=reason||disconnected?null:new Date(now+30000).toISOString();if(!reason)await db.query('UPDATE m04.device_connection SET last_heartbeat_sequence=$2,last_heartbeat_at=now(),online_until=$3,heartbeat_payload=$4 WHERE id=$1',[b.connection_id,b.heartbeat_sequence,until,JSON.stringify(b)]);return {accepted:!reason,reason_code:reason,server_time:new Date(now).toISOString(),online_until:until};
 });}
 private reject(index:number,source:string|null,code:string,fields:unknown[]=[],retryable=false,retryAfterMs:number|null=null){return {input_index:index,source_id:source,receipt_status:'REJECTED',stored_id:null,initial_status:null,first_received_at:null,error_code:code,retryable,retry_after_ms:retryAfterMs,field_errors:fields};}
 private receipt(row:any,index:number,duplicate=false){return {input_index:index,source_id:row.source_record_key,receipt_status:duplicate?'DUPLICATE':row.receipt_status,stored_id:row.id,initial_status:row.receipt_status,first_received_at:row.received,error_code:row.isolation_reason,retryable:false,retry_after_ms:null,field_errors:[]};}
 async ingest(ctx:Context,b:any){
  object(b,['schema_version','batch_id','sent_at','records']);requireValue(b.schema_version==='1.0','SCHEMA_VERSION_UNSUPPORTED','本阶段仅支持设备契约1.0');validate('Id',b.batch_id);validate('Timestamp',b.sent_at);requireValue(Array.isArray(b.records)&&b.records.length>0);requireValue(b.records.length<=500,'BATCH_LIMIT_EXCEEDED','批次超过500条',413);
  // Complete scope preflight precedes all business writes, including valid items.
  for(const record of b.records)if(record&&typeof record==='object'){if(typeof record.device_id==='string')deviceScope(ctx.actor,record.device_id);if(record.data_environment!==undefined&&record.data_environment!==ctx.actor.environment)throw new ApiError(403,'SOURCE_NOT_ALLOWED','来源环境超出凭据范围');}
  const batch=randomUUID();await pool.query("INSERT INTO m04.ingestion_batch(id,request_id,source_batch_id,factory_id,credential_id,total,state) VALUES($1,$2,$3,$4,$5,$6,'PROCESSING')",[batch,ctx.requestId,b.batch_id,ctx.actor.factory,ctx.actor.id,b.records.length]);
  const persistBatchItem=async(q:Pick<PoolClient,'query'>,idx:number,itemObj:any,rawRec:any,itemHash:string|null)=>{
   const baseFieldErrors=Array.isArray(itemObj.field_errors)?itemObj.field_errors:[];
   const persistedFieldErrors=itemObj.receipt_status==='REJECTED'&&rawRec&&typeof rawRec==='object'
    ?[...baseFieldErrors,{_meta:true,device_id:typeof rawRec.device_id==='string'?rawRec.device_id:null,task_id:typeof rawRec.task_id==='string'?rawRec.task_id:null,metric_code:typeof rawRec?.values?.[0]?.metric_code==='string'?rawRec.values[0].metric_code:null,retryable:Boolean(itemObj.retryable)}]
    :baseFieldErrors;
   await q.query(
    `WITH ins AS (
      INSERT INTO m04.ingestion_item(batch_id,input_index,source_id,stored_id,receipt_status,error_code,field_errors,payload_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      RETURNING receipt_status
     )
     UPDATE m04.ingestion_batch
     SET stored = stored + CASE WHEN (SELECT receipt_status FROM ins)='STORED' THEN 1 ELSE 0 END,
         duplicate = duplicate + CASE WHEN (SELECT receipt_status FROM ins)='DUPLICATE' THEN 1 ELSE 0 END,
         quarantined = quarantined + CASE WHEN (SELECT receipt_status FROM ins)='QUARANTINED' THEN 1 ELSE 0 END,
         rejected = rejected + CASE WHEN (SELECT receipt_status FROM ins)='REJECTED' THEN 1 ELSE 0 END
     WHERE id = $1`,
    [batch,idx,itemObj.source_id,itemObj.stored_id,itemObj.receipt_status,itemObj.error_code,JSON.stringify(persistedFieldErrors),itemHash]
   );
   return itemObj;
  };
  const batchFrameAvgMap=computeBatchFrameAvgMap(b.records);
  const items:any[]=[];
  for(let index=0;index<b.records.length;index++){
   const r=b.records[index];let item:any;let hash:string|null=null;let persistedInTx=false;
   try{
    validate('Measurement',r);requireValue(uint(r.capture_sequence)&&uint(r.binding_version),'RECORD_INVALID','序号超出uint64');hash=digest(r);
    const d=await this.catalog.getDevice(ctx.actor.factory,r.device_id);
    if(!d.enabled){
     item=this.reject(index,r.record_id,'ACCESS_DENIED',[],true,5000);
    }else{
     requireValue(d.data_environment===r.data_environment,'SOURCE_NOT_ALLOWED','设备环境不匹配',403);
     requireValue(r.data_status===r.values[0].data_status&&r.values[0].metric_code===d.metric_code,'RECORD_INVALID','指标或有效性不一致');requireValue((r.values[0].metric_code==='OVALITY'&&r.values[0].method_id==='roundness-min-max.v1'?'1':units[r.values[0].metric_code])===r.values[0].unit,'UNIT_MISMATCH','单位不匹配');
     requireValue(d.raw_schema_versions.includes(r.raw.schema_version),'RAW_SCHEMA_UNSUPPORTED','原文版本未注册');requireValue(Buffer.byteLength(JSON.stringify(r.raw))<=65536&&rawValid(r.raw.data),'RAW_LIMIT_EXCEEDED','原文结构/大小/数值超出限制');validateOvalityObservation(r);
     requireValue(!(r.data_environment==='REAL'&&r.time_source==='SIMULATOR'),'SOURCE_NOT_ALLOWED','采样时间来源与数据来源不一致');requireValue(r.sample_kind!=='NEW_SAMPLE'||d.source_identification==='SAMPLE_ID','RECORD_INVALID','缺少可靠新样本标识');
     const w=r.values[0].window;if(w.kind==='POSITION')requireValue(new Decimal(w.position_to_m).gte(w.position_from_m),'WINDOW_INVALID','位置窗口倒序');if(w.kind==='TIME')requireValue(instantMicros(w.end)>=instantMicros(w.start),'WINDOW_INVALID','时间窗口倒序');
     if(r.evidence_refs.length>0){requireValue(d.metric_code!=='OVALITY','EVIDENCE_NOT_READY','当前设备不支持图像证据');await verifyMeasurementEvidenceRefs(ctx.actor.factory,r.device_id,r.data_environment,r.record_id,r.evidence_refs);}
     item=await transaction(async db=>{
      await lock(db,`measurement:${ctx.actor.factory}:${r.device_id}`);
      const old=await db.query(`SELECT *,${timestamp('received_at')} AS received FROM m04.measurement_record WHERE factory_id=$1 AND device_id=$2 AND source_record_key=$3`,[ctx.actor.factory,r.device_id,r.record_id]);
      if(old.rowCount){
       if(old.rows[0].payload_hash===hash)return persistBatchItem(db,index,this.receipt(old.rows[0],index,true),r,hash);
       await db.query('INSERT INTO m04.ingestion_conflict(id,factory_id,device_id,source_id,original_record_id,conflicting_hash,request_id,reason_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[randomUUID(),ctx.actor.factory,r.device_id,r.record_id,old.rows[0].id,hash,ctx.requestId,'RECORD_PAYLOAD_CONFLICT']);
       return persistBatchItem(db,index,this.reject(index,r.record_id,'RECORD_PAYLOAD_CONFLICT'),r,hash);
      }
      const seq=await db.query('SELECT id FROM m04.measurement_record WHERE factory_id=$1 AND device_id=$2 AND capture_session_id=$3 AND capture_sequence=$4 AND derived_from_record_id IS NULL',[ctx.actor.factory,r.device_id,r.capture_session_id,r.capture_sequence]);
      if(seq.rowCount)return persistBatchItem(db,index,this.reject(index,r.record_id,'CAPTURE_SEQUENCE_CONFLICT'),r,hash);
      // Serialize verification and storage with M02's switch on this device.
      if(d.metric_code==='WIRE_GAP'||d.metric_code==='SHIELD_OVERLAP_RATE')await lock(db,'device-task:'+r.device_id);
      const assignment=await this.tasks.verifyRecord(ctx.actor.factory,r,db);
      let reason=assignment?null:'TASK_BINDING_UNVERIFIED';if(Date.parse(r.sample_time)>Date.now()+5000)reason='SAMPLE_TIME_UNVERIFIED';
      const baseRule=assignment?.rule_snapshot||unapproved;
      const v=r.values[0];
      const negativeDeviceGap=v.metric_code==='WIRE_GAP'&&r.source_type==='DEVICE'&&v.value!==null&&v.value!==undefined&&new Decimal(String(v.value)).lt(0);
      const effectiveDataStatus=negativeDeviceGap?'INVALID':r.data_status;
      const effectiveValueStatus=negativeDeviceGap?'INVALID':v.data_status;
      const effectiveValue=negativeDeviceGap?null:v.value;
      const effectiveValueReason=negativeDeviceGap?(v.reason_code||'VENDOR_NEGATIVE_VALUE_INVALID'):v.reason_code;
      const resolvedFrameAvgMm=v.metric_code==='WIRE_GAP'&&effectiveDataStatus==='VALID'
       ?(extractWireGapAvgWidthMm(r)??batchFrameAvgMap.get(wireGapFrameGroupKey(r))??(effectiveValue!==null&&effectiveValue!==undefined?normalizeWireGapNonNegativeMm(effectiveValue,'mm'):null))
       :null;
      const gapEval=reason?null:evaluateWireGapDeviceRecord(r,baseRule,resolvedFrameAvgMm);
      const rule=gapEval?gapEval.ruleSnapshot:baseRule;
      const id=randomUUID();const sampleRaw=v.metric_code==='OVALITY'?await ovalityTimeseries.write(ctx.actor.factory,r.device_id,r.record_id,hash!,r,effectiveValue):r;const external=v.metric_code==='OVALITY';const evaluation=reason?{quality_result:'NOT_EVALUATED',reason_code:reason}:(gapEval?gapEval.evaluation:this.rules.evaluate(v,baseRule,r.data_environment,resolvedFrameAvgMm));const fields=['id','factory_id','device_id','source_record_key','capture_session_id','capture_sequence','source_record_id','source_session_id','source_sequence','task_id','binding_id','binding_version','recipe_version_id','sample_kind','sample_time','time_source','position_m','position_quality','position_segment_id','source_type','data_environment','data_status','receipt_status','isolation_reason','raw_payload','payload_hash','schema_version'];
      const values=[id,ctx.actor.factory,r.device_id,r.record_id,r.capture_session_id,r.capture_sequence,r.source_record_id,r.source_session_id,r.source_sequence,assignment?r.task_id:null,r.binding_id,r.binding_version,r.recipe_version_id,r.sample_kind,r.sample_time,r.time_source,r.position_m??null,r.position_quality??'UNKNOWN',r.position_segment_id??null,r.source_type,r.data_environment,effectiveDataStatus,reason?'QUARANTINED':'STORED',reason,JSON.stringify(sampleRaw),hash,'1.0'];
      const stored=await db.query(`INSERT INTO m04.measurement_record(${fields.join(',')}) VALUES(${values.map((_,i)=>'$'+(i+1)).join(',')}) RETURNING *,${timestamp('received_at')} AS received`,values);
      await db.query('INSERT INTO m04.measurement_value(record_id,metric_code,value,unit,data_status,source_quality_result,method_id,window_definition,reason_code,sample_storage) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,v.metric_code,external?null:effectiveValue,v.unit,effectiveValueStatus,negativeDeviceGap?'NOT_EVALUATED':v.source_quality_result,v.method_id,JSON.stringify(v.window),effectiveValueReason,external?'INFLUXDB':'POSTGRESQL']);
      await db.query('INSERT INTO m04.measurement_evaluation(record_id,version,quality_result,reason_code,recipe_version_id,rule_snapshot) VALUES($1,1,$2,$3,$4,$5)',[id,evaluation.quality_result,evaluation.reason_code,r.recipe_version_id,JSON.stringify(rule)]);
      await db.query('INSERT INTO m04.measurement_qualification(record_id,version,eligibility,reason_code) VALUES($1,1,$2,$3)',[id,reason?'QUARANTINED':'EFFECTIVE',reason]);
      await storeProjection(db,id,v.metric_code,r,effectiveValue,resolvedFrameAvgMm);
      if(v.metric_code==='OVALITY'&&assignment)await storeSheathResult(db,id,await this.tasks.sheathCompanion(ctx.actor.factory,r.task_id,db));
      await db.query("INSERT INTO m04.measurement_outbox(event_id,event_type,schema_version,factory_id,data_environment,aggregate_id,aggregate_version,payload) VALUES($1,'MeasurementStored.v1','1.0',$2,$3,$4,1,$5)",[randomUUID(),ctx.actor.factory,r.data_environment,id,JSON.stringify({record_id:id,task_id:assignment?r.task_id:null,eligibility:reason?'QUARANTINED':'EFFECTIVE',quality_result:evaluation.quality_result,evaluation_version:1})]);
      return persistBatchItem(db,index,this.receipt(stored.rows[0],index),r,hash);
     });
     persistedInTx=true;
    }
   }catch(e){if(e instanceof ApiError&&e.status>=500)throw e;if(e instanceof ApiError)item=this.reject(index,typeof r?.record_id==='string'&&idPattern.test(r.record_id)?r.record_id:null,e.code,e.fields);else throw new ApiError(503,'DEPENDENCY_UNAVAILABLE','接收结果可能部分提交，请保留来源键后对账',[],'UNKNOWN');}
   if(!persistedInTx){
    await persistBatchItem(pool,index,item,r,hash);
   }
   items.push(item);
  }
  const counts={total:items.length,stored:0,duplicate:0,quarantined:0,rejected:0};for(const item of items)counts[item.receipt_status.toLowerCase() as 'stored']++;
  await pool.query("UPDATE m04.ingestion_batch SET completed_at=now(),state='COMPLETED' WHERE id=$1",[batch]);
  return {schema_version:'1.0',batch_id:b.batch_id,counts,items};
 }
 async receipts(actor:Actor,b:any){validate('ReceiptQuery',b);deviceScope(actor,b.device_id);requireValue(b.kind==='MEASUREMENT','FEATURE_NOT_IMPLEMENTED','本阶段未开通源报警查询',501);const rows=await pool.query(`SELECT source_record_key,id,receipt_status,${timestamp('received_at')} AS received FROM m04.measurement_record WHERE factory_id=$1 AND device_id=$2 AND source_record_key=ANY($3)`,[actor.factory,b.device_id,b.source_ids]);return {device_id:b.device_id,kind:b.kind,as_of:new Date().toISOString(),items:b.source_ids.map((id:string)=>{const r=rows.rows.find(x=>x.source_record_key===id);return {source_id:id,lookup_status:r?'FOUND':'NOT_FOUND',stored_id:r?.id||null,initial_status:r?.receipt_status||null,first_received_at:r?.received||null};})};}
 async status(actor:Actor,db:Pick<PoolClient,'query'>=pool){return (await db.query(`SELECT device_id,id AS connection_id,COALESCE(online_until>now(),false) AND COALESCE(heartbeat_payload->>'instrument_state','')<>'DISCONNECTED' AS online,${timestamp('last_heartbeat_at')} AS last_heartbeat_at,${timestamp('online_until')} AS online_until,heartbeat_payload FROM m04.device_connection WHERE factory_id=$1 AND superseded_at IS NULL ORDER BY device_id`,[actor.factory])).rows;}
 async query(actor:Actor,params:Record<string,string>,resolveAlarm?:ResolveAlarmRecords){
  return transaction(async db=>{
   await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   return this.querySnapshot(actor,params,db,resolveAlarm);
  });
 }
 private async querySnapshot(actor:Actor,params:Record<string,string>,db:PoolClient,resolveAlarm?:ResolveAlarmRecords){
  let members:string[]|null=null;
  if(params.alarm_id!==undefined){
   requireValue(typeof params.alarm_id==='string'&&idPattern.test(params.alarm_id)&&resolveAlarm&&
    params.view===undefined&&typeof params.task_id==='string','REQUEST_INVALID','请从报警详情重新查看测点');
   const alarm=await resolveAlarm(db,actor,params.alarm_id);
   requireValue(alarm.task_id===params.task_id,'REQUEST_INVALID','报警与任务不匹配');
   members=alarm.record_ids;
  }
  if(params.view==='trend')return readWireGapTrend(actor,params,db);
  const scope=params.spool_id?await this.tasks.spoolScope(actor,params.spool_id,db):null;
  const processIds=params.process_id?await this.tasks.taskIdsForProcess(actor,params.process_id,db):null;
  const ids=params.task_ids?params.task_ids.split(','):null;
    requireValue(!ids||(ids.length<=200&&ids.every(id=>idPattern.test(id))));
    for(const key of ['from','to'])if(params[key])requireValue(/^\d{4}-\d{2}-\d{2}T/.test(params[key])&&Number.isFinite(Date.parse(params[key])),'REQUEST_INVALID','时间必须为ISO格式');
    requireValue(!params.from||!params.to||Date.parse(params.from)<Date.parse(params.to),'REQUEST_INVALID','结束时间必须晚于开始时间');
    requireValue(!params.order||['asc','desc'].includes(params.order));
    requireValue(!params.quality||['PASS','FAIL','NOT_EVALUATED'].includes(params.quality));
    requireValue(!params.environment||['SIMULATED','REAL'].includes(params.environment));
    requireValue(!params.data_status||['VALID','INVALID','MISSING'].includes(params.data_status));
    requireValue(!params.receipt_status||['STORED','QUARANTINED'].includes(params.receipt_status));
    let selectedTasks=scope?scope.tasks.map(t=>t.id).filter(id=>!ids||ids.includes(id)):ids;
    if(processIds)selectedTasks=selectedTasks?selectedTasks.filter(id=>processIds.includes(id)):processIds;
    const metricScope=actor.kind==='USER'?currentMetricScope():null;
  const filter={
   association_revision:await this.tasks.associationRevision(actor,db),process:params.process_id||null,
   spool:params.spool_id||null,scope_hash:scope?.scope_hash||null,validity:params.data_status||null,
   receipt:params.receipt_status||null,factory:actor.factory,device:params.device_id||null,
   task:params.task_id||null,metric:params.metric_code||null,tasks:selectedTasks,
   from:params.from||null,to:params.to||null,quality:params.quality||null,
   environment:params.environment||null,order:params.order||'asc',...(metricScope?{enabled_metrics:metricScope}:{}),
   ...(members?{alarm:params.alarm_id,alarm_records:digest(members)}:{})
  };
  const filterHash=digest(filter),limit=Number(params.limit||50);
  requireValue(Number.isInteger(limit)&&limit>=1&&limit<=100);
  const secret=process.env.CURSOR_SECRET;requireValue(secret,'DEPENDENCY_UNAVAILABLE','缺少游标签名配置',503);
  const sign=(s:string)=>createHmac('sha256',secret).update(s).digest('base64url');
  let upper:string,after='0',asOf:string,total:number|undefined;
  let inflight:string[]=[],capped=false;
  if(params.cursor){
   try{
    const [s,h,...extra]=params.cursor.split('.');
    requireValue(!extra.length&&h===sign(s));
    const c=JSON.parse(Buffer.from(s,'base64url').toString());
    requireValue(c.filter===filterHash&&/^\d+$/.test(c.upper)&&/^\d+$/.test(c.after));
    requireValue(c.total===undefined||(Number.isSafeInteger(c.total)&&c.total>=0));
    upper=c.upper;after=c.after;asOf=c.as_of;total=c.total;inflight=c.inflight??[];capped=c.capped===true;
   }catch{throw new ApiError(400,'REQUEST_INVALID','查询范围已变化，请刷新');}
  }else{
   // Device transactions can commit out of sequence. Keep rows written by
   // pending writers out of later pages even when their order is below upper.
   // pg_snapshot_xip returns xid8, while the row's xmin stores its low 32 bits.
   const r=await db.query(`SELECT COALESCE(MAX(ingest_order),0)::text AS upper,
    ARRAY(SELECT (x::text::bigint % 4294967296)::text FROM pg_snapshot_xip(pg_current_snapshot()) AS x) AS inflight
    FROM m04.measurement_record WHERE factory_id=$1`,[actor.factory]);
   upper=r.rows[0].upper;inflight=r.rows[0].inflight??[];asOf=new Date().toISOString();
   if(filter.order==='desc')after=(BigInt(upper)+1n).toString();
   // The immutable task summary and high watermark are from the same read snapshot.
   if(filter.task&&!members&&!selectedTasks&&!filter.device&&!filter.from&&!filter.to&&
      !filter.environment&&!filter.validity&&!filter.receipt){
    const stats=(await db.query(`SELECT metric_code,total,passed,failed,unevaluated
     FROM m04.task_statistics WHERE factory_id=$1 AND task_id=$2`,[actor.factory,filter.task])).rows[0];
    if(stats){
     const visible=(!filter.metric||filter.metric===stats.metric_code)&&(!metricScope||metricScope.includes(stats.metric_code));
     const count=filter.quality==='FAIL'?stats.failed:filter.quality==='PASS'?stats.passed:
      filter.quality==='NOT_EVALUATED'?stats.unevaluated:stats.total;
     total=visible?Number(count):0;
    }
   }
  }
  // FT01: a time filter maps to an ingest range first, so the newest-first scan starts inside the period.
  let ingestRange:[string,string]|null=null;
  if(filter.from||filter.to){
   const b=(await db.query(`SELECT min(ingest_order+0)::text lo,max(ingest_order+0)::text hi FROM m04.measurement_record
    WHERE factory_id=$1 AND ($2::timestamptz IS NULL OR sample_time >= $2) AND ($3::timestamptz IS NULL OR sample_time < $3)`,[actor.factory,filter.from,filter.to])).rows[0];
   if(b)ingestRange=[b.lo??'1',b.hi??'0'];
  }
  const relation=`FROM m04.measurement_record r
   JOIN m04.measurement_value v ON v.record_id=r.id
   JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
   JOIN m04.measurement_qualification q ON q.record_id=r.id AND q.version=1
   WHERE r.factory_id=$1 AND r.ingest_order<=$2
   AND ($3::text IS NULL OR r.device_id=$3) AND ($4::text IS NULL OR r.task_id=$4)
   AND ($5::text IS NULL OR v.metric_code=$5) AND ($6::text[] IS NULL OR r.task_id=ANY($6))
   AND ($7::timestamptz IS NULL OR r.sample_time >= $7) AND ($8::timestamptz IS NULL OR r.sample_time < $8)
   AND ($9::text IS NULL OR e.quality_result=$9) AND ($10::text IS NULL OR r.data_environment=$10)
   AND ($11::text IS NULL OR r.data_status=$11) AND ($12::text IS NULL OR r.receipt_status=$12)
   AND ($13::text[] IS NULL OR v.metric_code=ANY($13)) AND ($14::text[] IS NULL OR r.id=ANY($14))${ingestRange?` AND r.ingest_order BETWEEN ${BigInt(ingestRange[0])} AND ${BigInt(ingestRange[1])}`:''}`;
  const args=[actor.factory,upper,filter.device,filter.task,filter.metric,filter.tasks,filter.from,
   filter.to,filter.quality,filter.environment,filter.validity,filter.receipt,metricScope,members];
  // Filtered counts are computed once. Bound the parallel hash memory of the
  // fallback join to this transaction; concurrent pages share no global setting.
  if(total===undefined){
   await db.query('SET LOCAL max_parallel_workers_per_gather = 0');
   // FT01: counting every sample of months of data takes minutes; stop at the cap and say "more than".
   total=Number((await db.query(`SELECT count(*)::int AS total FROM (SELECT 1 ${relation} LIMIT ${TOTAL_CAP+1}) counted`,args)).rows[0].total);
   if(total>TOTAL_CAP){total=TOTAL_CAP;capped=true;}
  }
  const desc=filter.order==='desc';
  const rows=(await db.query(`SELECT r.id,r.task_id,r.device_id,r.source_record_key,r.data_environment,
    r.ingest_order::text,r.raw_payload,r.receipt_status,r.position_eligibility,
    to_char(r.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at,
    v.value,v.metric_code,v.unit,e.quality_result,e.reason_code AS evaluation_reason,e.rule_snapshot,(e.rule_snapshot #>> '{comparison,upper}') AS limit_upper,q.eligibility
    ${relation} AND r.xmin <> ALL($15::xid[]) AND r.ingest_order${desc?'<':'>'}$16
    ORDER BY r.ingest_order ${desc?'DESC':'ASC'} LIMIT $17`,[...args,inflight,after,limit+1])).rows;
  const more=rows.length>limit,items=rows.slice(0,limit);await hydrateMeasurementRows(actor.factory,items,db);await hydrateEvidenceFlags(actor.factory,items,db);
  const contexts=await this.tasks.businessContexts(actor,[...new Set(items.map(r=>r.task_id).filter(Boolean))],db);
  for(const item of items){item.business_context=contexts.find(c=>c.task_id===item.task_id)||null;if(item.metric_code==='OVALITY')item.ovality_telemetry=extractOvalityTelemetry(item.raw_payload);}
  let cursor=null;
  if(more){
   const s=Buffer.from(JSON.stringify({filter:filterHash,upper,total,inflight,after:items.at(-1).ingest_order,as_of:asOf,...(capped?{capped:true}:{})})).toString('base64url');
   cursor=s+'.'+sign(s);
  }
  return {items,total,...(capped?{total_capped:true}:{}),has_more:more,next_cursor:cursor,as_of:asOf,scope:scope?{root_id:scope.root_id,members:scope.members,task_count:scope.tasks.length,scope_hash:scope.scope_hash}:null};
 }
 async simulationSampledTasks(actor:Actor,db:Pick<PoolClient,'query'>=pool){
  allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此操作',403);
  return (await db.query("SELECT DISTINCT task_id FROM m04.measurement_record WHERE factory_id=$1 AND device_id=ANY($2::text[]) AND data_environment='SIMULATED' AND receipt_status='STORED' AND task_id IS NOT NULL",[actor.factory,actor.devices])).rows.map(r=>r.task_id as string);
 }
 async taskSummaries(actor:Actor,ids:string[],db:Pick<PoolClient,'query'>=pool){
  return readTaskStatistics(actor.factory,ids,db);
 }
 async simulationTaskSummaries(actor:Actor,ids:string[],db:Pick<PoolClient,'query'>=pool){
  allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此查询',403);
  return readTaskStatistics(actor.factory,ids,db,false,false);
 }
 async deviceEvaluations(actor:Actor,b:any){
  allow(actor,'device:ingest','DEVICE');
  requireValue(actor.environment==='REAL'||actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此查询',403);
  object(b,['device_id','source_ids'],[]);
  requireValue(typeof b.device_id==='string'&&idPattern.test(b.device_id),'REQUEST_INVALID','设备标识无效');
  deviceScope(actor,b.device_id);
  requireValue(Array.isArray(b.source_ids)&&b.source_ids.length>0&&b.source_ids.length<=200&&b.source_ids.every((x:any)=>typeof x==='string'&&x.length>=1&&x.length<=128),'REQUEST_INVALID','源记录标识列表须为1～200条');
  const rows=(await pool.query(
   `SELECT r.source_record_key AS source_id,r.id AS stored_id,r.task_id,r.receipt_status,r.data_status,r.isolation_reason,
           e.quality_result,e.reason_code AS evaluation_reason,q.eligibility,p.numeric_value::text AS evaluated_value,p.sheath_result
    FROM m04.measurement_record r
    LEFT JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
    LEFT JOIN m04.measurement_qualification q ON q.record_id=r.id AND q.version=1
    LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
    WHERE r.factory_id=$1 AND r.device_id=$2 AND r.data_environment=$3 AND r.source_record_key=ANY($4::text[])`,
   [actor.factory,b.device_id,actor.environment,b.source_ids]
  )).rows;
  const bySource=new Map(rows.map(r=>[r.source_id,r]));
  return {
   device_id:b.device_id,
   as_of:new Date().toISOString(),
   items:b.source_ids.map((id:string)=>{
    const r=bySource.get(id);
    return r
     ?{found:true,...r}
     :{found:false,source_id:id,stored_id:null,task_id:null,receipt_status:null,data_status:null,isolation_reason:null,quality_result:null,evaluation_reason:null,eligibility:null,evaluated_value:null,sheath_result:null};
   }),
  };
 }
 async simulationEvaluations(actor:Actor,b:any){
  allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此查询',403);
  return this.deviceEvaluations(actor,b);
 }
 async taskActivity(actor:Actor,ids:string[],db:Pick<PoolClient,'query'>=pool){
  if(!ids.length)return [];
  // Aggregate narrow identifiers first. Joining/sorting every raw payload before
  // DISTINCT ON exhausts PostgreSQL parallel hash shared memory under concurrency.
  const rows=(await db.query(`WITH latest AS MATERIALIZED (
   SELECT task_id,MAX(ingest_order) AS ingest_order FROM m04.measurement_record
   WHERE factory_id=$1 AND task_id=ANY($2::text[]) GROUP BY task_id
  ) SELECT r.task_id,r.id AS record_id,r.ingest_order::text,
   to_char(r.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at,
   to_char(r.sample_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sample_time,
   v.value::text,v.unit,v.data_status,r.receipt_status,e.quality_result
   FROM latest l JOIN m04.measurement_record r ON r.ingest_order=l.ingest_order
   JOIN m04.measurement_value v ON v.record_id=r.id
   JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
   WHERE r.factory_id=$1 ORDER BY r.task_id`,[actor.factory,ids])).rows;
  await hydrateCalculatedValues(actor.factory,rows,db);return rows;
 }
 async taskSummary(actor:Actor,id:string){
  const [rows,hintsRes]=await Promise.all([
   readTaskStatistics(actor.factory,[id],pool,true),
   pool.query(
    `SELECT
      count(DISTINCT COALESCE(NULLIF(r.raw_payload->'raw'->'data'->>'frame_key',''),r.id))
        FILTER(WHERE r.raw_payload->'raw'->'data'->>'position_event' IN ('METER_RESET','METER_ROLLBACK'))::int AS meter_reset_count,
      count(*) FILTER(WHERE r.raw_payload->'raw'->'data'->>'motion_state'='STATIONARY_REPEAT' AND COALESCE(r.raw_payload->'raw'->'data'->>'meter_state','')<>'UNCONNECTED_ZERO')::int AS stationary_repeat_count,
      count(DISTINCT r.position_m::text) FILTER(WHERE r.raw_payload->'raw'->'data'->>'motion_state'='STATIONARY_REPEAT' AND COALESCE(r.raw_payload->'raw'->'data'->>'meter_state','')<>'UNCONNECTED_ZERO' AND r.position_m IS NOT NULL)::int AS stationary_position_count,
      (array_agg(r.position_m::text ORDER BY r.ingest_order DESC) FILTER(WHERE r.raw_payload->'raw'->'data'->>'motion_state'='STATIONARY_REPEAT' AND COALESCE(r.raw_payload->'raw'->'data'->>'meter_state','')<>'UNCONNECTED_ZERO' AND r.position_m IS NOT NULL))[1] AS stationary_position_m,
      bool_or(r.raw_payload->'raw'->'data'->>'meter_state'='UNCONNECTED_ZERO') AS unconnected_meter
     FROM m04.measurement_record r
     WHERE r.factory_id=$1 AND r.task_id=$2`,
    [actor.factory,id]
   ),
  ]);
  const base=rows[0]||{total:0,valid:0,invalid:0,failed:0,unevaluated:0,quarantined:0,first_sample_at:null,latest_sample_at:null,minimum:null,maximum:null};
  const h=hintsRes.rows[0];
  return {
   ...base,
   shopfloor_hints:{
    meter_reset_count:Number(h?.meter_reset_count||0),
    stationary_repeat_count:Number(h?.stationary_repeat_count||0),
    stationary_position_count:Number(h?.stationary_position_count||0),
    stationary_position_m:h?.stationary_position_m??null,
    unconnected_meter:Boolean(h?.unconnected_meter),
   },
  };
 }
 /** Strictly SIMULATED-drill read model for 4196 Step-3 live verification. */
 async simulationDrillSummary(actor:Actor,taskIds:string[],db:Pick<PoolClient,'query'>=pool){
  allow(actor,'device:ingest','DEVICE');
  requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','仅允许模拟凭据执行演练核对',403);
  if(!taskIds.length)return {totals:{total:0,valid:0,invalid:0,passed:0,failed:0,unevaluated:0,quarantined:0,evidence_count:0,meter_reset_count:0,meter_pure_reset_count:0,meter_rollback_count:0,stationary_repeat_count:0,unconnected_meter:false,unconnected_null_position_count:0,rejected_then_recovered_count:0},by_task:{}};
  const rows=(await db.query(
   `SELECT r.task_id,
      count(*)::int AS total,
      count(*) FILTER(WHERE r.data_status='VALID' AND r.receipt_status='STORED')::int AS valid,
      count(*) FILTER(WHERE r.data_status<>'VALID' AND r.receipt_status='STORED')::int AS invalid,
      count(*) FILTER(WHERE r.receipt_status='QUARANTINED')::int AS quarantined,
      count(*) FILTER(WHERE e.quality_result='PASS' AND r.data_status='VALID' AND r.receipt_status='STORED')::int AS passed,
      count(*) FILTER(WHERE e.quality_result='FAIL' AND r.data_status='VALID' AND r.receipt_status='STORED')::int AS failed,
      count(*) FILTER(WHERE e.quality_result='NOT_EVALUATED' AND r.receipt_status='STORED')::int AS unevaluated,
      count(*) FILTER(WHERE EXISTS (
        SELECT 1 FROM m04.evidence_file ef
        WHERE ef.factory_id=r.factory_id
          AND ef.source_device_id=r.device_id
          AND ef.data_environment=r.data_environment
          AND ef.source_record_key=r.source_record_key
          AND ef.availability='AVAILABLE'
      ))::int AS evidence_count,
      count(*) FILTER(WHERE r.receipt_status='STORED' AND EXISTS (
        SELECT 1 FROM m04.ingestion_item ii
        JOIN m04.ingestion_batch ib ON ib.id=ii.batch_id
        WHERE ib.factory_id=r.factory_id
          AND ib.credential_id=$4
          AND ii.receipt_status='REJECTED'
          AND ii.source_id=r.source_record_key
          AND ii.payload_hash=r.payload_hash
          AND ib.received_at<=r.received_at
      ))::int AS rejected_then_recovered_count,
      count(DISTINCT COALESCE(NULLIF(r.raw_payload->'raw'->'data'->>'frame_key',''),r.id))
        FILTER(WHERE r.raw_payload->'raw'->'data'->>'position_event' IN ('METER_RESET','METER_ROLLBACK'))::int AS meter_reset_count,
      count(DISTINCT COALESCE(NULLIF(r.raw_payload->'raw'->'data'->>'frame_key',''),r.id))
        FILTER(WHERE r.raw_payload->'raw'->'data'->>'position_event'='METER_RESET')::int AS meter_pure_reset_count,
      count(DISTINCT COALESCE(NULLIF(r.raw_payload->'raw'->'data'->>'frame_key',''),r.id))
        FILTER(WHERE r.raw_payload->'raw'->'data'->>'position_event'='METER_ROLLBACK')::int AS meter_rollback_count,
      count(*) FILTER(WHERE r.raw_payload->'raw'->'data'->>'motion_state'='STATIONARY_REPEAT' AND COALESCE(r.raw_payload->'raw'->'data'->>'meter_state','')<>'UNCONNECTED_ZERO')::int AS stationary_repeat_count,
      count(DISTINCT r.position_m::text) FILTER(WHERE r.raw_payload->'raw'->'data'->>'motion_state'='STATIONARY_REPEAT' AND COALESCE(r.raw_payload->'raw'->'data'->>'meter_state','')<>'UNCONNECTED_ZERO' AND r.position_m IS NOT NULL)::int AS stationary_position_count,
      bool_or(r.raw_payload->'raw'->'data'->>'meter_state'='UNCONNECTED_ZERO') AS unconnected_meter,
      count(*) FILTER(WHERE r.position_m IS NULL AND r.raw_payload->'raw'->'data'->>'meter_state'='UNCONNECTED_ZERO')::int AS unconnected_null_position_count
    FROM m04.measurement_record r
    LEFT JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
    WHERE r.factory_id=$1 AND r.data_environment='SIMULATED' AND r.task_id=ANY($2::text[]) AND r.device_id=ANY($3::text[])
    GROUP BY r.task_id`,
   [actor.factory,taskIds,actor.devices,actor.id]
  )).rows;
  const totals={total:0,valid:0,invalid:0,passed:0,failed:0,unevaluated:0,quarantined:0,evidence_count:0,meter_reset_count:0,meter_pure_reset_count:0,meter_rollback_count:0,stationary_repeat_count:0,unconnected_meter:false,unconnected_null_position_count:0,rejected_then_recovered_count:0};
  const by_task:Record<string,any>={};
  for(const r of rows){
   by_task[r.task_id]=r;
   totals.total+=Number(r.total||0);
   totals.valid+=Number(r.valid||0);
   totals.invalid+=Number(r.invalid||0);
   totals.passed+=Number(r.passed||0);
   totals.failed+=Number(r.failed||0);
   totals.unevaluated+=Number(r.unevaluated||0);
   totals.quarantined+=Number(r.quarantined||0);
   totals.evidence_count+=Number(r.evidence_count||0);
   totals.rejected_then_recovered_count+=Number(r.rejected_then_recovered_count||0);
   totals.meter_reset_count+=Number(r.meter_reset_count||0);
   totals.meter_pure_reset_count+=Number(r.meter_pure_reset_count||0);
   totals.meter_rollback_count+=Number(r.meter_rollback_count||0);
   totals.stationary_repeat_count+=Number(r.stationary_repeat_count||0);
   totals.unconnected_null_position_count+=Number(r.unconnected_null_position_count||0);
   if(r.unconnected_meter)totals.unconnected_meter=true;
  }
  return {totals,by_task};
 }
 async detail(actor:Actor,id:string){const metricScope=actor.kind==='USER'?currentMetricScope():null;const r=await pool.query(`SELECT *,${timestamp('received_at')} AS received_at,${timestamp('sample_time')} AS sample_time FROM m04.measurement_record WHERE factory_id=$1 AND id=$2`,[actor.factory,id]);if(!r.rowCount)throw new ApiError(404,'RESOURCE_NOT_FOUND','记录不存在');const [v,e,q]=await Promise.all([pool.query('SELECT * FROM m04.measurement_value WHERE record_id=$1',[id]),pool.query('SELECT * FROM m04.measurement_evaluation WHERE record_id=$1 ORDER BY version',[id]),pool.query('SELECT * FROM m04.measurement_qualification WHERE record_id=$1 ORDER BY version',[id])]);if(metricScope&&v.rows[0]&&!metricScope.includes(v.rows[0].metric_code))throw new ApiError(404,'RESOURCE_NOT_FOUND','记录不存在');await hydrateMeasurementRows(actor.factory,r.rows);await hydrateEvidenceFlags(actor.factory,r.rows);if(r.rows[0].sample_storage==='INFLUXDB')v.rows[0].value=r.rows[0].value;const ovality_telemetry=v.rows[0]?.metric_code==='OVALITY'?extractOvalityTelemetry(r.rows[0].raw_payload):undefined;return {...r.rows[0],values:v.rows,evaluations:e.rows,qualifications:q.rows,...(ovality_telemetry?{ovality_telemetry}:{})};}
 async uploadEvidence(ctx:Context,parsed:ParsedEvidenceUpload){return storeDeviceEvidence(ctx,this.catalog,parsed);}
 async image(actor:Actor,recordId:string){return readMeasurementEvidenceImage(actor,recordId);}
 async batches(actor:Actor,limit:number,after:string){return (await pool.query('SELECT * FROM m04.ingestion_batch WHERE factory_id=$1 AND ($2=\'\' OR id::text>$2) ORDER BY id LIMIT $3',[actor.factory,after,limit])).rows;}
 async batch(actor:Actor,id:string){
  const r=await pool.query('SELECT * FROM m04.ingestion_batch WHERE factory_id=$1 AND id::text=$2',[actor.factory,id]);
  if(!r.rowCount)throw new ApiError(404,'RESOURCE_NOT_FOUND','批次不存在');
  const rawItems=(await pool.query('SELECT * FROM m04.ingestion_item WHERE batch_id=$1 ORDER BY input_index',[r.rows[0].id])).rows;
  const items=rawItems.map((it:any)=>({
   ...it,
   field_errors:Array.isArray(it.field_errors)?it.field_errors.filter((fe:any)=>!(fe&&typeof fe==='object'&&fe._meta===true)):it.field_errors,
  }));
  return {...r.rows[0],items};
 }
}
