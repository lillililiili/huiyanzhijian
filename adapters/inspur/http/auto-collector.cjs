'use strict';
// M08 automated time-window polling worker (ODM04).
// Polls vendor HTTP endpoint without a pre-fixed lineId, auto-binds encountered lineIds via M02,
// persists records durably in SQLite WAL outbox, and ingests into M04 with sliding watermark deduplication.
const DEFAULT_IDLE_FINISH_MS=600000;
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {queryAll,queryPage,unsafeRowSource}=require('./client.cjs');
const {validateConfig,mapRecord,schemas,dateText,dateMillis,stableId,insist,coerceFiniteNumber,decimalLexeme,extractGapProcessWidthMm,extractGapAvgWidthMm,extractVendorFrameKey}=require('./contract.cjs');
const {syncRecordEvidence,isRecordRuleFailure,extractBuildPicPath,resolveVendorImageUrl}=require('./image-sync.cjs');

function averageExactDecimals(values){
 if(!values.length)return null;
 let scale=0;
 const parsed=[];
 for(const s of values){
  const m=String(s).trim().match(/^(\d+)(?:\.(\d+))?$/);
  if(!m)continue;
  const frac=m[2]||'';
  if(frac.length>scale)scale=frac.length;
  parsed.push([m[1],frac]);
 }
 if(!parsed.length)return null;
 let sum=0n;
 for(const [ip,fp] of parsed)sum+=BigInt(ip+fp.padEnd(scale,'0'));
 const count=BigInt(parsed.length);
 const outScale=6;
 let scaled;
 if(outScale>=scale){
  const mul=10n**BigInt(outScale-scale);
  scaled=(sum*mul*2n+count)/(2n*count);
 }else{
  const div=10n**BigInt(scale-outScale);
  const denom=count*div;
  scaled=(sum*2n+denom)/(2n*denom);
 }
 const str=scaled.toString().padStart(outScale+1,'0');
 const intPart=str.slice(0,str.length-outScale);
 const fracPart=str.slice(str.length-outScale).replace(/0+$/,'');
 return fracPart?`${intPart}.${fracPart}`:intPart;
}
function computeFrameAvgGapMap(entries,lineId,config){
 const out=new Map();
 if(config.metric!=='WIRE_GAP'||config.gapUnit==='UNKNOWN')return out;
 const shift=config.gapUnit==='cm'?1:config.gapUnit==='m'?3:0;
 const explicit=new Map();
 const groups=new Map();
 for(const entry of entries){
  const row=entry.row;
  const timeIso=new Date(entry.sampleMs).toISOString();
  const fk=extractVendorFrameKey(row,lineId,timeIso);
  const avg=extractGapAvgWidthMm(row,config.gapUnit);
  if(avg!==null&&!explicit.has(fk))explicit.set(fk,avg);
  const rawW=coerceFiniteNumber(row?.buildWidth);
  if(rawW!==null&&rawW>=0){
   try{
    const w=decimalLexeme(row.buildWidth,shift);
    let list=groups.get(fk);
    if(!list){list=[];groups.set(fk,list);}
    list.push(w);
   }catch{}
  }
 }
 for(const [fk,list] of groups.entries()){
  if(explicit.has(fk))out.set(fk,explicit.get(fk));
  else{
   const avg=averageExactDecimals(list);
   if(avg!==null)out.set(fk,avg);
  }
 }
 for(const [fk,avg] of explicit.entries()){
  if(!out.has(fk))out.set(fk,avg);
 }
 return out;
}

const MAX_INGEST_BODY_BYTES=1048576;
const IMAGE_404_BACKOFF_MS=[5000,15000,45000,120000,300000];
const canonical=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const {createHash}=require('node:crypto');

function compareVendorRowIdAsc(idA,idB){
 const a=String(idA||''),b=String(idB||'');
 if(a===b)return 0;
 const ma=a.match(/^(\d+)(?:-(\d+))?$/),mb=b.match(/^(\d+)(?:-(\d+))?$/);
 if(ma&&mb){
  const ra=BigInt(ma[1]),rb=BigInt(mb[1]);
  if(ra!==rb)return ra<rb?-1:1;
  const sa=BigInt(ma[2]||'0'),sb=BigInt(mb[2]||'0');
  if(sa!==sb)return sa<sb?-1:1;
 }
 return a<b?-1:1;
}

function compareIncomingChronological(a,b){
 if(a.sampleMs!==b.sampleMs)return a.sampleMs-b.sampleMs;
 const ta=/^\d{1,15}$/.test(String(a.row?.dataCreateTime||''))?Number(a.row.dataCreateTime):NaN;
 const tb=/^\d{1,15}$/.test(String(b.row?.dataCreateTime||''))?Number(b.row.dataCreateTime):NaN;
 if(Number.isFinite(ta)&&Number.isFinite(tb)&&ta!==tb)return ta-tb;
 return compareVendorRowIdAsc(a.row?.id,b.row?.id);
}

function isLatePicBackfillOnly(oldRow,newRow){
 if(!oldRow||!newRow||typeof oldRow!=='object'||typeof newRow!=='object')return false;
 const oldPic=typeof oldRow.buildPicPath==='string'?oldRow.buildPicPath.trim():'';
 const newPic=typeof newRow.buildPicPath==='string'?newRow.buildPicPath.trim():'';
 if(oldPic!==''||newPic==='')return false;
 const strip=r=>{
  const copy={...r,buildPicPath:''};
  if(typeof copy.lineId==='string')copy.lineId=copy.lineId.trim();
  return canonical(copy);
 };
 return strip(oldRow)===strip(newRow);
}

function isAllowedSkippedPatch(oldRow,newRow,reason){
 if(!oldRow||!newRow||typeof oldRow!=='object'||typeof newRow!=='object')return false;
 const oldLine=typeof oldRow.lineId==='string'?oldRow.lineId.trim():'';
 const newLine=typeof newRow.lineId==='string'?newRow.lineId.trim():'';
 const allowLineReplace=oldLine===''||(reason==='DEFAULT_FIXED_LINE_ID'&&newLine!=='');
 if(!allowLineReplace&&oldLine!==newLine)return false;
 const oldPic=typeof oldRow.buildPicPath==='string'?oldRow.buildPicPath.trim():'';
 const newPic=typeof newRow.buildPicPath==='string'?newRow.buildPicPath.trim():'';
 if(oldPic!==''&&oldPic!==newPic)return false;
 const stripCore=r=>canonical({...r,lineId:'',buildPicPath:''});
 return stripCore(oldRow)===stripCore(newRow);
}

function sampleMillis(row,config){
 if(config.sampleTimeField==='dataCreateTime'){
  insist(typeof row.dataCreateTime==='string'&&/^\d{1,15}$/.test(row.dataCreateTime),'VENDOR_TIMESTAMP_INVALID');
  const ms=Number(row.dataCreateTime);
  insist(Number.isSafeInteger(ms)&&ms<=8640000000000000,'VENDOR_TIMESTAMP_INVALID');
  return ms;
 }
 return dateMillis(row.dataDate+' '+row.dataTime,config.timezoneOffsetMinutes);
}

class AutoCollector {
 constructor(config){
  this.config=validateConfig(config);
  insist(typeof config.deviceId==='string'&&config.deviceId.length>0,'VENDOR_DEVICE_ID_REQUIRED');
  insist(typeof config.queueFile==='string'&&config.queueFile.length>0,'VENDOR_QUEUE_FILE_REQUIRED');
  const url=new URL(config.platformUrl);
  insist(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password,'PLATFORM_URL_INVALID');
  fs.mkdirSync(path.dirname(path.resolve(config.queueFile)),{recursive:true});
  this.db=new DatabaseSync(config.queueFile);
  this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS line_binding(
    line_id TEXT PRIMARY KEY,
    binding_json TEXT NOT NULL,
    next_sequence INTEGER NOT NULL,
    last_sample_ms INTEGER NOT NULL,
    updated_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS binding_history(
    device_id TEXT NOT NULL,
    line_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    binding_json TEXT NOT NULL,
    PRIMARY KEY(device_id,line_id,binding_id)
   );
   CREATE TABLE IF NOT EXISTS outbox(
    id TEXT PRIMARY KEY,
    line_id TEXT NOT NULL,
    sample_ms INTEGER NOT NULL,
    source_json TEXT NOT NULL,
    payload TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'PENDING',
    receipt TEXT
   );
   CREATE TABLE IF NOT EXISTS skipped_unlabeled(
    id TEXT PRIMARY KEY,
    create_time TEXT,
    source_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    recorded_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS clock_wait(
    device_id TEXT NOT NULL,
    id TEXT NOT NULL,
    line_id TEXT NOT NULL,
    sample_ms INTEGER NOT NULL,
    source_json TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY(device_id,id)
   );
   CREATE TABLE IF NOT EXISTS session_meter_state(
    capture_session_id TEXT PRIMARY KEY,
    seen_motion INTEGER NOT NULL DEFAULT 0,
    last_seat REAL,
    segment_no INTEGER NOT NULL DEFAULT 1,
    stationary_count INTEGER NOT NULL DEFAULT 0,
    last_frame_key TEXT,
    last_sample_ms INTEGER,
    last_row_id TEXT,
    updated_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS session_meter_segments(
    capture_session_id TEXT NOT NULL,
    segment_no INTEGER NOT NULL,
    start_sample_ms INTEGER NOT NULL,
    start_row_id TEXT NOT NULL,
    PRIMARY KEY(capture_session_id,segment_no)
   );`);
  // TASKNO03: rows that are malformed on their own are kept here with the reason instead of failing every poll.
  this.db.exec(`CREATE TABLE IF NOT EXISTS set_aside_rows(
    row_key TEXT PRIMARY KEY,
    source_id TEXT,
    line_id TEXT,
    create_time TEXT,
    reason TEXT NOT NULL,
    source_json TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    seen_count INTEGER NOT NULL DEFAULT 1
   );`);
  {
   const cwCols=this.db.prepare("PRAGMA table_info(clock_wait)").all().map(col=>col.name);
   if(cwCols.length>0&&!cwCols.includes('device_id')){
    this.db.exec('BEGIN IMMEDIATE');
    try{
     const oldCount=Number(this.db.prepare('SELECT count(*) AS n FROM clock_wait').get().n||0);
     this.db.exec('ALTER TABLE clock_wait RENAME TO clock_wait_legacy_v1; CREATE TABLE clock_wait(device_id TEXT NOT NULL,id TEXT NOT NULL,line_id TEXT NOT NULL,sample_ms INTEGER NOT NULL,source_json TEXT NOT NULL,recorded_at TEXT NOT NULL,PRIMARY KEY(device_id,id));');
     this.db.prepare('INSERT INTO clock_wait(device_id,id,line_id,sample_ms,source_json,recorded_at) SELECT ?,id,line_id,sample_ms,source_json,recorded_at FROM clock_wait_legacy_v1').run(config.deviceId);
     const newCount=Number(this.db.prepare('SELECT count(*) AS n FROM clock_wait').get().n||0);
     insist(newCount===oldCount,'CLOCK_WAIT_MIGRATION_COUNT_MISMATCH');
     this.db.exec('DROP TABLE clock_wait_legacy_v1; COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
   }
  }
  try{this.db.exec('ALTER TABLE session_meter_state ADD COLUMN last_sample_ms INTEGER');}catch{}
  try{this.db.exec('ALTER TABLE session_meter_state ADD COLUMN last_row_id TEXT');}catch{}
  this.db.exec('CREATE INDEX IF NOT EXISTS outbox_state_idx ON outbox(state);');
  this.profileChecked=false;this.imageSupported=config.syncImages===true;this.runningImageSync=null;this.imageSyncRescan=false;this.heartbeatInFlight=false;this.db.exec('CREATE TABLE IF NOT EXISTS evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,http_404_attempts INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);');try{this.db.exec('ALTER TABLE evidence_sync ADD COLUMN next_retry_ms INTEGER NOT NULL DEFAULT 0');}catch{}try{this.db.exec('ALTER TABLE evidence_sync ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');}catch{}try{this.db.exec('ALTER TABLE evidence_sync ADD COLUMN http_404_attempts INTEGER NOT NULL DEFAULT 0');}catch{}
  this.lastHeartbeatAt=0;
  this.instrumentState='UNKNOWN';
  this.timer=null;
  this.heartbeatTimer=null;
  this.stopped=false;
  this.runningTick=null;
 }

 getMeta(k){
  const r=this.db.prepare('SELECT v FROM meta WHERE k=?').get(k);
  return r?r.v:null;
 }

 setMeta(k,v){
  this.db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v').run(k,String(v));
 }

 /**
  * TASKNO03: is this row wrong on its own (as opposed to the response as a whole)? Returns the reason code or null.
  * Such a row used to fail the whole poll, on every retry, so no other data of the device got through:
  * a record id that is missing or longer than 128 characters, a task number that is not text, longer than
  * 128 characters or contains control characters (the platform refuses it), another data type than the one
  * asked for, a sample time that cannot be read or lies outside the years 0000-9999 (the platform refuses
  * such a timestamp when the task is bound), a row too large to fit into one upload, a number with more
  * digits than can be read exactly (its rounded value must never be used).
  */
 rowFault(row,query){
  const c=this.config;
  if(unsafeRowSource(row)!==undefined)return 'VENDOR_NUMBER_UNSAFE';
  if(!(row&&typeof row==='object'&&!Array.isArray(row)&&typeof row.id==='string'&&row.id.length>0&&row.id.length<=128))return 'VENDOR_ID_INVALID';
  if(!(row.lineId===null||row.lineId===undefined||typeof row.lineId==='string'))return 'VENDOR_LINE_INVALID';
  const lineId=typeof row.lineId==='string'?row.lineId.trim():'';
  if(lineId.length>128||/[\x00-\x1f\x7f]/.test(lineId))return 'VENDOR_LINE_INVALID';
  if(c.metric==='WIRE_GAP'&&row.dataType!==query.dataType)return 'VENDOR_TYPE_MISMATCH';
  // Unlabeled warm-up rows are only skipped when ingestUnlabeled is not enabled.
  if(!lineId&&!c.ingestUnlabeled)return null;
  let mapped;
  try{
   // The platform only takes timestamps with a four-digit year; a year beyond 9999 is written "+033658-…".
   if(!/^\d{4}-/.test(new Date(sampleMillis(row,c)).toISOString()))return 'VENDOR_TIMESTAMP_INVALID';
   // Dry run of the mapping with a stand-in context: whatever fails here is a fault of the row itself.
   mapped=mapRecord({...row,lineId},{lineId,metric:c.metric,device_id:c.deviceId,capture_session_id:'row-check',capture_sequence:'1'},c);
  }catch(e){
   if(!/^VENDOR_(ID|LINE|PITCH|TYPE|TIMESTAMP|DATE|NUMBER|VALUE)_[A-Z0-9_]+$/.test(e?.message||''))throw e;
   return e.message;
  }
  // drain() can never send a record that does not fit into one upload on its own, so it would stay at the head
  // of the queue for good. The real record is a little longer than this dry run (task and binding ids): 4 KB spare.
  if(Buffer.byteLength(JSON.stringify(mapped),'utf8')>MAX_INGEST_BODY_BYTES-4096)return 'VENDOR_RECORD_TOO_LARGE';
  return null;
 }

 /**
  * TASKNO03: keep a malformed row with its reason (original text, at most 64 KB) so that the rest of the poll
  * can go on. The same row seen again in an overlapping window only bumps its counter.
  * Returns true when the row is new. Call inside one transaction per poll.
  */
 setAside(row,reason){
  // A row with inexact numbers is kept as the source wrote it, not as it was parsed.
  let text=unsafeRowSource(row);
  if(typeof text!=='string'){try{text=JSON.stringify(row)??'null';}catch{text='null';}}
  const key=createHash('sha256').update(text).digest('hex'),now=new Date().toISOString();
  if(this.db.prepare('SELECT 1 AS n FROM set_aside_rows WHERE row_key=?').get(key)){
   this.db.prepare('UPDATE set_aside_rows SET last_seen_at=?,seen_count=seen_count+1 WHERE row_key=?').run(now,key);
   return false;
  }
  const str=v=>typeof v==='string'?v.slice(0,256):null;
  const obj=row&&typeof row==='object'&&!Array.isArray(row)?row:{};
  this.db.prepare(
   'INSERT INTO set_aside_rows(row_key,source_id,line_id,create_time,reason,source_json,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?)'
  ).run(key,str(obj.id),str(obj.lineId),str(obj.createTime),String(reason).slice(0,64),text.slice(0,65536),now,now);
  return true;
 }

 vendorHeaders(){
  const headers={...(this.config.headers||{})};
  for(const [header,env] of Object.entries(this.config.headerEnv||{})){
   insist(process.env[env],'VENDOR_AUTH_ENV_REQUIRED');
   headers[header]=process.env[env];
  }
  return headers;
 }

 async platform(route,payload){
  if(typeof this.onBeforePlatformRequest==='function')await this.onBeforePlatformRequest(route);
  const token=process.env[this.config.platformTokenEnv||'DEVICE_TOKEN']||this.config.platformToken;
  insist(token,'PLATFORM_TOKEN_REQUIRED');
  const r=await fetch(this.config.platformUrl+'/api/v1'+route,{
   method:payload===undefined?'GET':'POST',
   headers:{Authorization:'Bearer '+token,...(payload===undefined?{}:{'Content-Type':'application/json'})},
   body:payload===undefined?undefined:JSON.stringify(payload),
   redirect:'error',
   signal:AbortSignal.timeout(this.config.platformTimeoutMs||10000),
  });
  let body=null;
  try{body=await r.json();}catch{}
  if(!r.ok){
   const err=new Error(body?.code||'PLATFORM_HTTP_'+r.status);
   err.status=r.status;
   err.code=body?.code||('PLATFORM_HTTP_'+r.status);
   err.detail=typeof body?.message==='string'?body.message:'';
   throw err;
  }
  insist(body?.code==='OK'&&body.data,'PLATFORM_BUSINESS_FAILURE');
  return body.data;
 }

 async ensureSession(forceNew=false){
  const c=this.config;
  if(!this.profileChecked){
   const profile=await this.platform('/ingestion/profile');
   insist(profile.data_environment===c.environment,'VENDOR_ENVIRONMENT_MISMATCH');
   const device=profile.devices.find(d=>d.device_id===c.deviceId);
   insist(device?.raw_schema_versions.includes(schemas[c.metric]),'VENDOR_RAW_VERSION_NOT_REGISTERED');this.imageSupported=c.syncImages!==false&&Boolean(device?.image_supported||c.syncImages===true);
   this.profileChecked=true;
  }
  let clientSessionId=forceNew?null:this.getMeta('client_session_id');
  let connectionId=forceNew?null:this.getMeta('connection_id');
  if(!clientSessionId||!connectionId){
   clientSessionId='odm-auto-session-'+randomUUID();
   const session=await this.platform('/device-sessions',{
    schema_version:'1.0',
    device_id:c.deviceId,
    client_session_id:clientSessionId,
    data_environment:c.environment,
    producer_version:'ODM04.auto.v1',
   });
   connectionId=session.connection_id;
   this.setMeta('client_session_id',clientSessionId);
   this.setMeta('connection_id',connectionId);
   this.setMeta('heartbeat_seq','0');
  }
  return connectionId;
 }

 async withSession(fn){
  let connectionId=await this.ensureSession(false);
  try{
   return await fn(connectionId);
  }catch(e){
   if(e?.code==='SESSION_SUPERSEDED'){
    connectionId=await this.ensureSession(true);
    return await fn(connectionId);
   }
   throw e;
  }
 }

 isOwnedBinding(b){
  return Boolean(b&&typeof b==='object'&&typeof b.device_id==='string'&&b.device_id===this.config.deviceId);
 }

 isOwnedOutboxRow(rowId,parsedPayload){
  if(!parsedPayload||typeof parsedPayload!=='object')return false;
  if(typeof parsedPayload.device_id==='string'&&parsedPayload.device_id.length>0){
   return parsedPayload.device_id===this.config.deviceId;
  }
  if(typeof parsedPayload.record_id==='string'&&parsedPayload.record_id.length>0){
   return stableId(this.config.deviceId,String(rowId))===parsedPayload.record_id;
  }
  return false;
 }

 async sendHeartbeat(){
  return this.withSession(async connectionId=>{
   const seq=BigInt(this.getMeta('heartbeat_seq')||'0')+1n;
   const activeLineId=this.getMeta('active_line_id');
   const activeRow=activeLineId?this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(activeLineId):null;
   let rawActive=null;
   if(activeRow?.binding_json){try{rawActive=JSON.parse(activeRow.binding_json);}catch{}}
   const activeBinding=this.isOwnedBinding(rawActive)?rawActive:null;
   const clientSessionId=this.getMeta('client_session_id')||'odm-idle';
   const recentRows=this.db.prepare(
    `SELECT id,payload,sample_ms FROM outbox WHERE state<>'TIME_CONFLICT' AND json_valid(payload)
      AND (json_extract(payload,'$.device_id')=? OR json_type(payload,'$.device_id') IS NULL)
      AND (? IS NULL OR json_extract(payload,'$.task_id')=?) ORDER BY rowid DESC LIMIT 20`
   ).all(this.config.deviceId,activeBinding?.task_id??null,activeBinding?.task_id??null);
   let lastRecordId=null,lastSampleTime=null;
   for(const r of recentRows){
    try{
     const parsed=JSON.parse(r.payload);
     if(this.isOwnedOutboxRow(r.id,parsed)){
      lastRecordId=parsed.record_id||null;
      lastSampleTime=parsed.sample_time||null;
      break;
     }
    }catch{}
   }
   const pendingCount=Number(this.db.prepare(
    "SELECT count(*) AS n FROM outbox WHERE state='PENDING' AND json_valid(payload) AND json_extract(payload,'$.device_id')=?"
   ).get(this.config.deviceId).n||0);
   let diskFree='1073741824';
   try{
    const st=fs.statfsSync(path.dirname(path.resolve(this.config.queueFile)));
    diskFree=String(BigInt(st.bavail)*BigInt(st.bsize));
   }catch{}
   const res=await this.platform('/device-status:heartbeat',{
    schema_version:'1.0',
    device_id:this.config.deviceId,
    data_environment:this.config.environment,
    connection_id:connectionId,
    heartbeat_sequence:seq.toString(),
    sent_at:new Date().toISOString(),
    capture_session_id:activeBinding?.capture_session_id||('odm-idle-'+clientSessionId.replace(/[^A-Za-z0-9]/g,'').slice(0,16)),
    observed_task_id:activeBinding?.task_id||null,
    observed_binding_id:activeBinding?.binding_id||null,
    last_sample_time:lastSampleTime,
    last_record_id:lastRecordId,
    queue_depth:pendingCount,
    disk_free_bytes:diskFree,
    instrument_state:this.instrumentState,
    config_version:'ODM04.auto.v1',
   });
   if(res.accepted)this.setMeta('heartbeat_seq',seq.toString());
   this.lastHeartbeatAt=Date.now();
   return res;
  });
 }

 async findAlreadyStoredSourceIds(sourceIds){
  const found=new Map();
  for(let i=0;i<sourceIds.length;i+=100){
   const chunk=sourceIds.slice(i,i+100);
   const res=await this.platform('/receipts:query',{
    schema_version:'1.0',
    device_id:this.config.deviceId,
    kind:'MEASUREMENT',
    source_ids:chunk,
   });
   for(const item of res.items||[]){
    if(item.lookup_status==='FOUND')found.set(item.source_id,item);
   }
  }
  return found;
 }

 ownedBinding(json){
  try{
   const binding=JSON.parse(json);
   return this.isOwnedBinding(binding)?binding:null;
  }catch{return null;}
 }

 bindingForRecord(lineId,record,latestJson){
  // Older queues only have line_binding. Never project a later round's rule or task onto an old row.
  const latest=this.ownedBinding(latestJson===undefined
   ?this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(lineId)?.binding_json
   :latestJson);
  const matches=b=>b&&(!record.task_id||b.task_id===record.task_id)
   &&(!record.binding_id||!b.binding_id||b.binding_id===record.binding_id)
   &&(!record.capture_session_id||!b.capture_session_id||b.capture_session_id===record.capture_session_id)
   &&(record.task_id||record.binding_id&&record.binding_id===b.binding_id);
  if(matches(latest))return latest;
  if(!record.binding_id)return null;
  const old=this.ownedBinding(this.db.prepare('SELECT binding_json FROM binding_history WHERE device_id=? AND line_id=? AND binding_id=?')
   .get(this.config.deviceId,lineId,record.binding_id)?.binding_json);
  return matches(old)?old:null;
 }

 async enqueueUnlabeledGroup(group){
  const c=this.config;
  const candidateIds=group.entries.map(e=>stableId(c.deviceId,e.row.id));
  let remoteExisting=new Map();
  let sessionId=this.getMeta('unlabeled_session_id');
  if(!sessionId){
   remoteExisting=await this.findAlreadyStoredSourceIds(candidateIds);
   const safeDev=String(c.deviceId).replace(/[^A-Za-z0-9._:-]/g,'-');
   sessionId=remoteExisting.size>0?'odm-unlabeled-'+randomUUID().slice(0,12):'odm-unlabeled-'+safeDev;
  }
  let added=0;
  this.db.exec('BEGIN IMMEDIATE');
  try{
   if(!this.getMeta('unlabeled_session_id'))this.setMeta('unlabeled_session_id',sessionId);
   sessionId=this.getMeta('unlabeled_session_id');
   const localMaxRow=this.db.prepare(
    "SELECT COALESCE(MAX(CAST(json_extract(payload,'$.capture_sequence') AS INTEGER)),0) AS m FROM outbox WHERE json_valid(payload) AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.capture_session_id')=?"
   ).get(c.deviceId,sessionId);
   let seq=Math.max(Number(this.getMeta('unlabeled_next_seq')||'1'),Number(localMaxRow?.m||0)+1);
   const unlabeledFrameAvg=computeFrameAvgGapMap(group.entries,'',c);
   for(const entry of group.entries){
    const deterministicId=stableId(c.deviceId,entry.row.id);
    const alreadyRemote=remoteExisting.get(deterministicId);
    if(alreadyRemote){
     this.db.prepare(
      'INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)'
     ).run(
      entry.row.id,
      entry.row.lineId||'',
      entry.sampleMs,
      entry.rawText,
      JSON.stringify({device_id:c.deviceId,record_id:deterministicId,sample_time:new Date(entry.sampleMs).toISOString()}),
      alreadyRemote.initial_status||'QUARANTINED',
      JSON.stringify(alreadyRemote)
     );
     this.db.prepare('DELETE FROM skipped_unlabeled WHERE id=?').run(entry.row.id);
     this.db.prepare('DELETE FROM clock_wait WHERE device_id=? AND id=? AND source_json=?').run(c.deviceId,entry.row.id,entry.rawText);
     continue;
    }
    const context={
     lineId:entry.row.lineId,
     metric:c.metric,
     device_id:c.deviceId,
     capture_session_id:sessionId,
     capture_sequence:String(seq++),
     task_id:null,
     binding_id:null,
     binding_version:null,
     recipe_version_id:null,
     method_id:null,
     avg_gap_width_mm:unlabeledFrameAvg.get(extractVendorFrameKey(entry.row,'',new Date(entry.sampleMs).toISOString()))??null,
    };
    const measurement=mapRecord(entry.row,context,c);
    this.db.prepare(
     "INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state) VALUES(?,?,?,?,?,'PENDING')"
    ).run(entry.row.id,entry.row.lineId||'',entry.sampleMs,entry.rawText,JSON.stringify(measurement));
    this.db.prepare('DELETE FROM skipped_unlabeled WHERE id=?').run(entry.row.id);
    this.db.prepare('DELETE FROM clock_wait WHERE device_id=? AND id=? AND source_json=?').run(c.deviceId,entry.row.id,entry.rawText);
    added++;
   }
   this.setMeta('unlabeled_next_seq',seq);
   this.db.exec('COMMIT');
  }catch(e){
   this.db.exec('ROLLBACK');
   throw e;
  }
  return added;
 }

 async resolveLineBinding(lineId,firstSampleMs,lastSampleMs,processWidthMm=null,allowedRunningTaskIds=undefined){
  // Even an active line may have been ended by the center. Only M02 knows the valid round.
  const binding=await this.withSession(connectionId=>
   this.platform('/devices/'+encodeURIComponent(this.config.deviceId)+'/odm-auto-bind',{
    connection_id:connectionId,
    line_id:lineId,
    first_sample_time:new Date(firstSampleMs).toISOString(),
    last_sample_time:new Date(lastSampleMs).toISOString(),
    ...(processWidthMm?{process_width_mm:processWidthMm}:{}),
    ...(Array.isArray(allowedRunningTaskIds)?{allowed_running_task_ids:allowedRunningTaskIds}:{}),
   })
  );
  insist(this.isOwnedBinding(binding)&&binding.line_id===lineId&&binding.capture_session_id&&binding.binding_id,'ODM_BINDING_INVALID');
  return binding;
 }

 saveLineBinding(lineId,binding,seq,lastSampleMs,previousRow){
  const previous=this.ownedBinding(previousRow?.binding_json);
  const archive=b=>{
   if(b?.binding_id)this.db.prepare(
    'INSERT OR REPLACE INTO binding_history(device_id,line_id,binding_id,binding_json) VALUES(?,?,?,?)'
   ).run(this.config.deviceId,lineId,b.binding_id,JSON.stringify(b));
  };
  if(binding.historical){
   archive(binding);
  }else{
   if(previous?.binding_id!==binding.binding_id)archive(previous);
   const sameSession=previous?.capture_session_id===binding.capture_session_id;
   const lastMs=sameSession?Math.max(Number(previousRow.last_sample_ms),lastSampleMs):lastSampleMs;
   this.db.prepare(
    `INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at)
     VALUES(?,?,?,?,?)
     ON CONFLICT(line_id) DO UPDATE SET binding_json=EXCLUDED.binding_json,next_sequence=EXCLUDED.next_sequence,
      last_sample_ms=EXCLUDED.last_sample_ms,updated_at=EXCLUDED.updated_at`
   ).run(lineId,JSON.stringify(binding),seq,lastMs,new Date().toISOString());
   this.setMeta('active_line_id',lineId);
   this.setMeta('last_activity_ms',String(Date.now()));
  }
  this.db.prepare(
   "UPDATE evidence_sync SET next_retry_ms=0 WHERE state='RETRYABLE' AND detail='MISSING_LINE_BINDING_EVALUATION_PENDING' AND id IN (SELECT id FROM outbox WHERE line_id=?)"
  ).run(lineId);
 }

 holdClockWait(group){
  const sel=this.db.prepare('SELECT source_json FROM clock_wait WHERE device_id=? AND id=?');
  const upsert=this.db.prepare(
   'INSERT INTO clock_wait(device_id,id,line_id,sample_ms,source_json,recorded_at) VALUES(?,?,?,?,?,?) ON CONFLICT(device_id,id) DO UPDATE SET line_id=EXCLUDED.line_id,sample_ms=EXCLUDED.sample_ms,source_json=EXCLUDED.source_json,recorded_at=EXCLUDED.recorded_at'
  );
  const normLine=r=>r&&typeof r==='object'&&!Array.isArray(r)&&typeof r.lineId==='string'?{...r,lineId:r.lineId.trim()}:r;
  const nowIso=new Date().toISOString();
  this.db.exec('BEGIN IMMEDIATE');
  try{
   for(const {row,sampleMs,rawText} of group.entries){
    const prev=sel.get(this.config.deviceId,row.id);
    if(prev){
     let oldObj=null;
     try{oldObj=JSON.parse(prev.source_json);}catch{}
     if(oldObj&&canonical(normLine(oldObj))!==canonical(normLine(row))&&!isLatePicBackfillOnly(oldObj,row)){
      insist(false,'VENDOR_SOURCE_CONTENT_CONFLICT');
     }
    }
    upsert.run(this.config.deviceId,row.id,group.lineId,sampleMs,rawText,nowIso);
   }
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }

 holdSkippedGroup(group,reason){
  const sel=this.db.prepare('SELECT reason,source_json FROM skipped_unlabeled WHERE id=?');
  const upsert=this.db.prepare(
   'INSERT INTO skipped_unlabeled(id,create_time,source_json,reason,recorded_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET create_time=EXCLUDED.create_time,source_json=EXCLUDED.source_json,reason=EXCLUDED.reason,recorded_at=EXCLUDED.recorded_at'
  );
  const delCw=this.db.prepare('DELETE FROM clock_wait WHERE device_id=? AND id=? AND source_json=?');
  const normLine=r=>r&&typeof r==='object'&&!Array.isArray(r)&&typeof r.lineId==='string'?{...r,lineId:r.lineId.trim()}:r;
  const nowIso=new Date().toISOString();
  let added=0;
  this.db.exec('BEGIN IMMEDIATE');
  try{
   for(const {row,rawText} of group.entries){
    const prev=sel.get(row.id);
    if(prev){
     let oldObj=null;
     try{oldObj=JSON.parse(prev.source_json);}catch{}
     if(oldObj&&!isAllowedSkippedPatch(oldObj,row)){
      insist(false,'VENDOR_SOURCE_CONTENT_CONFLICT');
     }
    }
    if(!prev||prev.reason!==reason)added++;
    upsert.run(row.id,typeof row.createTime==='string'?row.createTime:null,rawText,reason,nowIso);
    delCw.run(this.config.deviceId,row.id,rawText);
   }
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
  return added;
 }

 annotateSessionMeterState(captureSessionId,lineId,entries){
  const saved=this.db.prepare('SELECT * FROM session_meter_state WHERE capture_session_id=?').get(captureSessionId);
  const st={
   seen_motion:saved?Number(saved.seen_motion||0):0,
   last_seat:saved&&saved.last_seat!==null&&saved.last_seat!==undefined?Number(saved.last_seat):null,
   segment_no:saved?Math.max(1,Number(saved.segment_no||1)):1,
   stationary_count:saved?Math.max(0,Number(saved.stationary_count||0)):0,
   last_frame_key:saved?.last_frame_key||null,
   last_sample_ms:saved&&saved.last_sample_ms!==null&&saved.last_sample_ms!==undefined?Number(saved.last_sample_ms):null,
   last_row_id:saved?.last_row_id||null,
  };
  const frames=[];
  for(const entry of entries){
   const timeIso=new Date(entry.sampleMs).toISOString();
   const fk=extractVendorFrameKey(entry.row,lineId,timeIso);
   if(frames.length&&frames[frames.length-1].frameKey===fk){
    frames[frames.length-1].items.push(entry);
   }else{
    frames.push({frameKey:fk,sampleMs:entry.sampleMs,firstRowId:entry.row.id,items:[entry],meta:{frame_key:fk,meter_unconnected:false,position_segment_id:null,position_event:null,motion_state:null}});
   }
  }
  let parkedRunFrames=[];
  for(const frame of frames){
   const r0=frame.items[0].row;
   const numSeat=coerceFiniteNumber(r0.seat);
   const seat=numSeat!==null&&numSeat>=0?numSeat:null;
   const speed=coerceFiniteNumber(r0.coreSpeed);
   if(frame.frameKey===st.last_frame_key){
    frame.meta.meter_unconnected=st.seen_motion===0&&seat===0&&(speed===null||speed<=0);
    frame.meta.position_segment_id=frame.meta.meter_unconnected?null:(st.segment_no<=1?captureSessionId:`${captureSessionId}:seg${st.segment_no}`);
    if(st.stationary_count>=2)frame.meta.motion_state='STATIONARY_REPEAT';
    continue;
   }
   const isHistoricalLate=st.last_sample_ms!==null&&(
    frame.sampleMs<st.last_sample_ms||
    (frame.sampleMs===st.last_sample_ms&&st.last_row_id&&compareVendorRowIdAsc(frame.firstRowId,st.last_row_id)<0)
   );
   if(isHistoricalLate){
    const hasMotion=(seat!==null&&seat>0)||(speed!==null&&speed>0);
    if(st.seen_motion===0&&!hasMotion&&seat===0&&(speed===null||speed<=0)){
     frame.meta.meter_unconnected=true;
     frame.meta.position_segment_id=null;
    }else{
     frame.meta.meter_unconnected=false;
     const segRows=this.db.prepare('SELECT segment_no,start_sample_ms,start_row_id FROM session_meter_segments WHERE capture_session_id=? ORDER BY segment_no ASC').all(captureSessionId);
     let histSeg=1;
     for(const sr of segRows){
      const sms=Number(sr.start_sample_ms);
      if(sms<frame.sampleMs||(sms===frame.sampleMs&&compareVendorRowIdAsc(sr.start_row_id,frame.firstRowId)<=0)){
       histSeg=Number(sr.segment_no);
      }
     }
     frame.meta.position_segment_id=histSeg<=1?captureSessionId:`${captureSessionId}:seg${histSeg}`;
    }
    continue;
   }
   const hasMotion=(seat!==null&&seat>0)||(speed!==null&&speed>0);
   if(st.seen_motion===0&&hasMotion)st.seen_motion=1;
   if(st.seen_motion===0&&seat===0&&(speed===null||speed<=0)){
    frame.meta.meter_unconnected=true;
    frame.meta.position_segment_id=null;
   }else{
    frame.meta.meter_unconnected=false;
    if(st.last_sample_ms===null){
     this.db.prepare('INSERT OR IGNORE INTO session_meter_segments(capture_session_id,segment_no,start_sample_ms,start_row_id) VALUES(?,1,?,?)').run(captureSessionId,frame.sampleMs,frame.firstRowId);
    }
    if(seat!==null&&st.last_seat!==null&&seat<st.last_seat-0.05){
     st.segment_no+=1;
     frame.meta.position_event=seat<=0.05?'METER_RESET':'METER_ROLLBACK';
     this.db.prepare('INSERT OR REPLACE INTO session_meter_segments(capture_session_id,segment_no,start_sample_ms,start_row_id) VALUES(?,?,?,?)').run(captureSessionId,st.segment_no,frame.sampleMs,frame.firstRowId);
     st.stationary_count=0;
     parkedRunFrames=[];
    }
    if(seat!==null&&(speed===null||speed<=0)){
     if(st.last_seat!==null&&Math.abs(seat-st.last_seat)<=0.01){
      st.stationary_count=Math.max(1,st.stationary_count)+1;
      parkedRunFrames.push(frame);
     }else{
      st.stationary_count=1;
      parkedRunFrames=[frame];
     }
     if(st.stationary_count>=2){
      frame.meta.motion_state='STATIONARY_REPEAT';
      for(const pf of parkedRunFrames)pf.meta.motion_state='STATIONARY_REPEAT';
     }
    }else{
     st.stationary_count=0;
     parkedRunFrames=[];
    }
    if(seat!==null)st.last_seat=seat;
    frame.meta.position_segment_id=st.segment_no<=1?captureSessionId:`${captureSessionId}:seg${st.segment_no}`;
   }
   st.last_frame_key=frame.frameKey;
   st.last_sample_ms=frame.sampleMs;
   st.last_row_id=frame.firstRowId;
  }
  this.db.prepare(
   `INSERT INTO session_meter_state(capture_session_id,seen_motion,last_seat,segment_no,stationary_count,last_frame_key,last_sample_ms,last_row_id,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(capture_session_id) DO UPDATE SET
     seen_motion=EXCLUDED.seen_motion,last_seat=EXCLUDED.last_seat,segment_no=EXCLUDED.segment_no,
     stationary_count=EXCLUDED.stationary_count,last_frame_key=EXCLUDED.last_frame_key,
     last_sample_ms=EXCLUDED.last_sample_ms,last_row_id=EXCLUDED.last_row_id,updated_at=EXCLUDED.updated_at`
  ).run(captureSessionId,st.seen_motion,st.last_seat,st.segment_no,st.stationary_count,st.last_frame_key,st.last_sample_ms,st.last_row_id,new Date().toISOString());
  const byEntry=new Map();
  for(const frame of frames){
   for(let idx=0;idx<frame.items.length;idx++){
    byEntry.set(frame.items[idx],{
     ...frame.meta,
     position_event:idx===0?frame.meta.position_event:null,
    });
   }
  }
  return byEntry;
 }

 holdTimeConflicts(group){
  // No valid task for this timestamp. Preserve the source without fabricating a binding or an M04 receipt.
  const insert=this.db.prepare(
   "INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state) VALUES(?,?,?,?,?,'TIME_CONFLICT')"
  );
  this.db.exec('BEGIN IMMEDIATE');
  try{
   for(const {row,sampleMs,rawText} of group.entries){
    const marker={device_id:this.config.deviceId,record_id:stableId(this.config.deviceId,row.id),
     sample_time:new Date(sampleMs).toISOString(),reason_code:'ODM_TIME_CONFLICT'};
    insert.run(row.id,group.lineId,sampleMs,rawText,JSON.stringify(marker));
   }
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }

 computeWindow(nowMs){
  const c=this.config,offset=c.timezoneOffsetMinutes;
  const overlapMs=c.overlapMs??120000;
  const trackSkew=c.environment==='REAL'||c.compensateClockSkew===true;
  const savedSlowSkewMs=trackSkew?Number(this.getMeta('vendor_slow_skew_ms')||'0'):0;
  const skewOverlapMs=savedSlowSkewMs>0?Math.min(3600000,savedSlowSkewMs+10000):0;
  const effectiveOverlapMs=Math.max(overlapMs,skewOverlapMs);
  const lookbackMs=c.initialLookbackMs??3600000;
  const savedWatermark=this.getMeta('watermark_ms');
  let startMs;
  if(savedWatermark!==null){
   startMs=Math.max(0,Number(savedWatermark)-effectiveOverlapMs);
  }else if(c.startTime){
   startMs=dateMillis(c.startTime,offset);
  }else{
   startMs=Math.max(0,nowMs-lookbackMs);
  }
  // Older queues can contain both keys after a crash. A committed watermark wins.
  if(savedWatermark===null){
   const pendingStart=this.getMeta('pending_window_start_ms');
   if(pendingStart!==null)startMs=Math.min(startMs,Number(pendingStart));
  }
  const endMs=c.endTime?dateMillis(c.endTime,offset):nowMs;
  if(startMs>endMs)startMs=endMs;
  return {
   startMs,
   endMs,
   startTime:dateText(startMs,offset),
   endTime:dateText(endMs,offset),
  };
 }

 async pollOnce(nowMs=Date.now(),options={}){
  const c=this.config;
  const backgroundImages=Boolean(options&&options.backgroundImages);
  const window=this.computeWindow(nowMs);
  // Persist the first lower bound before *any* network IO. Session setup, page two,
  // or the process itself can fail before a single row has reached the outbox.
  if(this.getMeta('watermark_ms')===null&&this.getMeta('pending_window_start_ms')===null){
   this.setMeta('pending_window_start_ms',window.startMs);
  }
  await this.ensureSession(false);

  // First flush any previously queued PENDING records from an interrupted run.
  if(Number(this.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='PENDING'").get().n||0)>0){
   await this.drainBeforeSwitch();
  }

  const query={
   lineId:c.wildcardLineValue===undefined?'':c.wildcardLineValue,
   startTime:window.startTime,
   endTime:window.endTime,
   limit:c.limit||200,
   ...(c.metric==='WIRE_GAP'?{dataType:'GAP'}:{}),
  };

  // Differential full-history reconciliation: periodically probe total source count from c.startTime
  // and widen this poll window only when the source holds records missing from the local queue.
  const reconcileEvery=Number(c.reconcileIntervalMs||0);
  let didReconcile=false;
  let effectiveStartTime=window.startTime;
  if(c.startTime&&reconcileEvery>0&&this.getMeta('watermark_ms')!==null&&this.instrumentState!=='DISCONNECTED'){
   const lastRec=Number(this.getMeta('last_reconcile_ms')||'0');
   if(nowMs-lastRec>=reconcileEvery){
    try{
     const probe=await queryPage(
      {...c,autoDiscover:true,rowChecksByCaller:true,headers:this.vendorHeaders()},
      {...query,startTime:c.startTime,limit:1,page:1}
     );
     const localOutbox=Number(this.db.prepare(
      "SELECT count(*) AS n FROM outbox WHERE json_valid(payload) AND (json_extract(payload,'$.device_id')=? OR json_type(payload,'$.device_id') IS NULL)"
     ).get(c.deviceId).n||0);
     const localAside=Number(this.db.prepare('SELECT count(*) AS n FROM set_aside_rows').get().n||0);
     if(probe.count>localOutbox+localAside){
      query.startTime=c.startTime;
      effectiveStartTime=c.startTime;
     }
     didReconcile=true;
    }catch{}
   }
  }

  const fetchedRows=[];
  let latestVendorTimestampMs=null;
  let effectiveWindowEndMs=window.endMs;
  const trackSkew=c.environment==='REAL'||c.compensateClockSkew===true;
  const runVendorFetch=async q=>{
   fetchedRows.length=0;
   await queryAll({...c,autoDiscover:true,rowChecksByCaller:true,headers:this.vendorHeaders()},q,(rows,envelope)=>{
    fetchedRows.push(...rows);
    if(envelope&&typeof envelope.timestamp==='string'&&/^\d{12,15}$/.test(envelope.timestamp)){
     const ts=Number(envelope.timestamp);
     if(Number.isSafeInteger(ts)&&ts>=946684800000)latestVendorTimestampMs=ts;
    }
   });
  };
  const wasReady=this.instrumentState==='READY';
  try{
   try{
    await runVendorFetch(query);
   }catch(innerErr){
    if(trackSkew&&!c.endTime&&String(innerErr?.message||innerErr).includes('VENDOR_RESULT_CHANGED_RETRY_WINDOW')){
     const refEnd=latestVendorTimestampMs!==null?Math.min(window.endMs,latestVendorTimestampMs):window.endMs;
     const closedEndMs=Math.max(window.startMs,Math.floor(refEnd/1000)*1000-1000);
     effectiveWindowEndMs=closedEndMs;
     await runVendorFetch({...query,endTime:dateText(closedEndMs,c.timezoneOffsetMinutes)});
    }else{
     throw innerErr;
    }
   }
   this.instrumentState='READY';
  }catch(e){
   const changed=this.instrumentState!=='DISCONNECTED';
   this.instrumentState='DISCONNECTED';
   if(changed)await this.sendHeartbeat().catch(()=>{});
   throw e;
  }
  let vendorClockSkewMs=null;
  let pendingNextSlowSkewMs=null;
  if(latestVendorTimestampMs!==null&&Math.abs(window.endMs-latestVendorTimestampMs)<=86400000){
   vendorClockSkewMs=latestVendorTimestampMs-window.endMs;
   if(trackSkew){
    insist(-vendorClockSkewMs<=3600000,'VENDOR_CLOCK_SKEW_TOO_LARGE');
    pendingNextSlowSkewMs=vendorClockSkewMs<0?Math.min(3600000,-vendorClockSkewMs):0;
   }
  }

  if(!wasReady||Date.now()-this.lastHeartbeatAt>=10000){
   await this.sendHeartbeat().catch(()=>{});
  }

  // TASKNO03: one malformed row must not stop the whole device. Take such rows out here, keep them in
  // set_aside_rows with the reason, and let every other row of the poll flow on.
  const fetchedCount=fetchedRows.length;
  const setAsideRows=[];
  let setAsideCount=0,setAsideRepeats=0;
  const putAside=(row,reason)=>{
   if(this.setAside(row,reason)){
    setAsideCount++;
    if(setAsideRows.length<20)setAsideRows.push({id:typeof row?.id==='string'?row.id.slice(0,64):null,line_id:typeof row?.lineId==='string'?row.lineId.slice(0,64):null,reason});
   }else setAsideRepeats++;
  };
  {
   const faults=fetchedRows.map(row=>this.rowFault(row,query));
   if(faults.some(Boolean)){
    this.db.exec('BEGIN IMMEDIATE');
    try{
     faults.forEach((reason,i)=>{if(reason)putAside(fetchedRows[i],reason);});
     this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    const usable=fetchedRows.filter((_row,i)=>!faults[i]);
    fetchedRows.length=0;
    for(const row of usable)fetchedRows.push(row);
   }
  }

  let skippedUnlabeled=0;
  let duplicateWindowRows=0;
  let maxObservedQueryMs=window.startMs;
  const incoming=[];
  const seenFetchedIds=new Set();

  for(const row of fetchedRows){
   insist(row&&typeof row==='object'&&typeof row.id==='string'&&row.id.length>0&&row.id.length<=128,'VENDOR_ID_INVALID');
   seenFetchedIds.add(row.id);
   const rawText=JSON.stringify(row);
   if(typeof row.createTime==='string'){
    try{maxObservedQueryMs=Math.max(maxObservedQueryMs,Math.min(window.endMs,dateMillis(row.createTime,c.timezoneOffsetMinutes)));}catch{}
   }
   const existingCw=this.db.prepare('SELECT source_json FROM clock_wait WHERE device_id=? AND id=?').get(c.deviceId,row.id);
   if(existingCw){
    const normLine=r=>r&&typeof r==='object'&&!Array.isArray(r)&&typeof r.lineId==='string'?{...r,lineId:r.lineId.trim()}:r;
    let oldCw=null;
    try{oldCw=JSON.parse(existingCw.source_json);}catch{}
    if(oldCw&&canonical(normLine(oldCw))!==canonical(normLine(row))){
     // TASKNO03: the source changed a row that is held here for a fast device clock (anything but a late picture).
     // The held version stays as it is, the changed one is set aside; before, this failed every poll and stopped the device.
     if(!isLatePicBackfillOnly(oldCw,row)){putAside(row,'VENDOR_SOURCE_CONTENT_CONFLICT');continue;}
     this.db.prepare('UPDATE clock_wait SET source_json=? WHERE device_id=? AND id=?').run(rawText,c.deviceId,row.id);
    }
   }
   const existingOutbox=this.db.prepare('SELECT source_json,payload FROM outbox WHERE id=?').get(row.id);
   if(existingOutbox){
    const rowCanon=canonical(row);
    let oldParsed=null,srcCanon=null;
    try{oldParsed=JSON.parse(existingOutbox.source_json);srcCanon=canonical(oldParsed);}catch{}
    if(srcCanon!==rowCanon){
     if(isLatePicBackfillOnly(oldParsed,row)){
      this.db.exec('BEGIN IMMEDIATE');
      try{
       this.db.prepare('UPDATE outbox SET source_json=? WHERE id=?').run(rawText,row.id);
       this.db.prepare(
        "INSERT INTO evidence_sync(id,state,detail,next_retry_ms,attempts,http_404_attempts,updated_at) VALUES(?,'PENDING',NULL,0,0,0,?) ON CONFLICT(id) DO UPDATE SET state='PENDING',detail=NULL,next_retry_ms=0,attempts=0,http_404_attempts=0,updated_at=EXCLUDED.updated_at"
       ).run(row.id,new Date().toISOString());
       this.db.exec('COMMIT');
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      duplicateWindowRows++;
      continue;
     }
     const normLine=r=>r&&typeof r==='object'&&!Array.isArray(r)&&typeof r.lineId==='string'?{...r,lineId:r.lineId.trim()}:r;
     let rawVendorTrimCanon=null;
     try{
      const ep=JSON.parse(existingOutbox.payload);
      const vr=ep?.raw?.data?.vendor_record_json;
      if(typeof vr==='string')rawVendorTrimCanon=canonical(normLine(JSON.parse(vr)));
     }catch{}
     // TASKNO03: the source changed a row that was already taken over. The first version stays as it is,
     // the changed one is set aside; before, this failed every poll and stopped the device.
     if(rawVendorTrimCanon!==canonical(normLine(row))){putAside(row,'VENDOR_SOURCE_CONTENT_CONFLICT');continue;}
     this.db.prepare('UPDATE outbox SET source_json=? WHERE id=?').run(rawText,row.id);
    }
    duplicateWindowRows++;
    continue;
   }
   const lineId=typeof row.lineId==='string'?row.lineId.trim():'';
   const existingSkipped=this.db.prepare('SELECT id,reason,source_json FROM skipped_unlabeled WHERE id=?').get(row.id);
   if(existingSkipped){
    let oldSk=null;
    try{oldSk=JSON.parse(existingSkipped.source_json);}catch{}
    // TASKNO03: likewise for a row held without a usable task number: the held version is never overwritten,
    // the changed copy is set aside and the rest of the poll goes on.
    if(oldSk&&!isAllowedSkippedPatch(oldSk,row,existingSkipped.reason)){putAside(row,'VENDOR_SOURCE_CONTENT_CONFLICT');continue;}
   }
   if(!lineId){
    if(c.ingestUnlabeled){
     const ms=sampleMillis(row,c);
     incoming.push({row:{...row,lineId:''},rawText,sampleMs:ms});
     continue;
    }
    if(existingSkipped&&existingSkipped.reason==='EMPTY_LINE_ID'){
     duplicateWindowRows++;
     continue;
    }
    this.db.prepare(
     'INSERT INTO skipped_unlabeled(id,create_time,source_json,reason,recorded_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET create_time=EXCLUDED.create_time,source_json=EXCLUDED.source_json,reason=EXCLUDED.reason,recorded_at=EXCLUDED.recorded_at'
    ).run(row.id,typeof row.createTime==='string'?row.createTime:null,rawText,'EMPTY_LINE_ID',new Date().toISOString());
    skippedUnlabeled++;
    continue;
   }
   const ms=sampleMillis(row,c);
   incoming.push({row:{...row,lineId},rawText,sampleMs:ms});
  }

  const seenIncomingIds=new Map();
  const pushUniqueIncoming=item=>{
   const prev=seenIncomingIds.get(item.row.id);
   if(prev){
    const normLine=r=>r&&typeof r==='object'&&!Array.isArray(r)&&typeof r.lineId==='string'?{...r,lineId:r.lineId.trim()}:r;
    insist(canonical(normLine(prev.row))===canonical(normLine(item.row))||isLatePicBackfillOnly(prev.row,item.row),'VENDOR_SOURCE_CONTENT_CONFLICT');
    return;
   }
   seenIncomingIds.set(item.row.id,item);
   incoming.push(item);
  };
  const baseIncoming=incoming.splice(0,incoming.length);
  for(const it of baseIncoming)pushUniqueIncoming(it);

  for(const cw of this.db.prepare('SELECT * FROM clock_wait WHERE device_id=? ORDER BY sample_ms ASC,id ASC').all(c.deviceId)){
   if(seenFetchedIds.has(cw.id))continue;
   const existingOb=this.db.prepare('SELECT source_json FROM outbox WHERE id=?').get(cw.id);
   if(existingOb){
    const normLine=r=>r&&typeof r==='object'&&!Array.isArray(r)&&typeof r.lineId==='string'?{...r,lineId:r.lineId.trim()}:r;
    let obObj=null,cwObj=null;
    try{obObj=JSON.parse(existingOb.source_json);cwObj=JSON.parse(cw.source_json);}catch{}
    if(obObj&&cwObj&&(canonical(normLine(obObj))===canonical(normLine(cwObj))||isLatePicBackfillOnly(cwObj,obObj))){
     this.db.prepare('DELETE FROM clock_wait WHERE device_id=? AND id=? AND source_json=?').run(c.deviceId,cw.id,cw.source_json);
     continue;
    }
    insist(false,'VENDOR_SOURCE_CONTENT_CONFLICT');
   }
   let parsedCw=null;
   try{parsedCw=JSON.parse(cw.source_json);}catch{}
   if(parsedCw&&typeof parsedCw.id==='string'){
    const lineId=typeof parsedCw.lineId==='string'?parsedCw.lineId.trim():cw.line_id;
    pushUniqueIncoming({row:{...parsedCw,lineId},rawText:cw.source_json,sampleMs:Number(cw.sample_ms)});
   }
  }

  for(const sk of this.db.prepare("SELECT * FROM skipped_unlabeled WHERE reason='DEFAULT_FIXED_LINE_ID' ORDER BY recorded_at ASC,id ASC").all()){
   if(seenFetchedIds.has(sk.id))continue;
   if(this.db.prepare('SELECT 1 FROM outbox WHERE id=?').get(sk.id))continue;
   let parsedSk=null;
   try{parsedSk=JSON.parse(sk.source_json);}catch{}
   if(parsedSk&&typeof parsedSk.id==='string'){
    const lineId=typeof parsedSk.lineId==='string'?parsedSk.lineId.trim():'';
    if(lineId){
     try{
      const ms=sampleMillis(parsedSk,c);
      pushUniqueIncoming({row:{...parsedSk,lineId},rawText:sk.source_json,sampleMs:ms});
     }catch{}
    }
   }
  }

  // Deterministic chronological sort restores true creation order when vendor pages arrive descending at equal timestamps.
  const groups=[];
  for(const entry of incoming.sort(compareIncomingChronological)){
   if(groups.at(-1)?.lineId!==entry.row.lineId)groups.push({lineId:entry.row.lineId,entries:[]});
   groups.at(-1).entries.push(entry);
  }
  groups.reverse();

  let enqueued=0,timeConflicts=0;
  const bindingsUsed=[];
  const liveAllowedRunning=Array.isArray(options?.allowedRunningTaskIds)?[...options.allowedRunningTaskIds]:undefined;

  while(groups.length){
   const group=groups.pop();
   if(c.ingestUnlabeled&&group.lineId===''){
    enqueued+=await this.enqueueUnlabeledGroup(group);
    if(groups.length)await this.drainBeforeSwitch();
    continue;
   }
   const firstMs=group.entries[0].sampleMs,lastMs=group.entries.at(-1).sampleMs;
   let groupProcessWidthMm=null;
   if(c.metric==='WIRE_GAP'){
    for(const e of group.entries){
     const pw=extractGapProcessWidthMm(e.row,c.gapUnit);
     if(pw!==null){groupProcessWidthMm=pw;break;}
    }
   }
   let binding;
   try{
    binding=await this.resolveLineBinding(group.lineId,firstMs,lastMs,groupProcessWidthMm,liveAllowedRunning);
   }catch(e){
    if(e?.status===422&&e?.code==='ODM_DEFAULT_LINE_UNASSIGNED'){
     if(c.ingestUnlabeled){
      enqueued+=await this.enqueueUnlabeledGroup(group);
      if(groups.length)await this.drainBeforeSwitch();
      continue;
     }
     skippedUnlabeled+=this.holdSkippedGroup(group,'DEFAULT_FIXED_LINE_ID');
     continue;
    }
    if(e?.status===409&&(e?.code==='ODM_CLOCK_AHEAD'||(e?.code==='ODM_TIME_CONFLICT'&&(String(e?.detail||'').includes('采样时间超前')||lastMs>Date.now())))){
     if(firstMs<lastMs&&firstMs<=Date.now()+5000){
      const mid=Math.floor(group.entries.length/2);
      groups.push({lineId:group.lineId,entries:group.entries.slice(mid)},{lineId:group.lineId,entries:group.entries.slice(0,mid)});
      continue;
     }
     this.holdClockWait(group);
     continue;
    }
    if(e?.status!==409||!['ODM_SPLIT_REQUIRED','ODM_TIME_CONFLICT'].includes(e.code))throw e;
    if(firstMs===lastMs){
     if(e.code!=='ODM_TIME_CONFLICT')throw e;
     this.holdTimeConflicts(group);
     timeConflicts+=group.entries.length;
     continue;
    }
    // A gap in the vendor response may hide a switch already known by M02.
    const mid=Math.floor(group.entries.length/2);
    groups.push({lineId:group.lineId,entries:group.entries.slice(mid)},{lineId:group.lineId,entries:group.entries.slice(0,mid)});
    continue;
   }
   if(liveAllowedRunning&&binding.auto_created&&binding.task_id&&!liveAllowedRunning.includes(binding.task_id)){
    liveAllowedRunning.push(binding.task_id);
   }
   bindingsUsed.push({
    line_id:group.lineId,
    task_id:binding.task_id,
    task_code:binding.task_code,
    spool_code:binding.spool_code,
    reused:binding.reused,
    auto_created:Boolean(binding.auto_created),
    ended_task_id:binding.ended_task_id,
   });

   // If this SQLite queue was wiped on an already-bound lineId, avoid re-assigning new sequences to already stored records.
   let remoteExisting=new Map();
   const cached=this.ownedBinding(this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(group.lineId)?.binding_json);
   const nextSequence=Number(binding.next_capture_sequence||'1');
   if(cached?.capture_session_id!==binding.capture_session_id&&binding.reused&&nextSequence>1){
    const candidateIds=group.entries.map(e=>stableId(c.deviceId,e.row.id));
    remoteExisting=await this.findAlreadyStoredSourceIds(candidateIds);
   }

   this.db.exec('BEGIN IMMEDIATE');
   try{
    const localMaxRow=this.db.prepare(
     "SELECT COALESCE(MAX(CAST(json_extract(payload,'$.capture_sequence') AS INTEGER)),0) AS m FROM outbox WHERE line_id=? AND json_valid(payload) AND json_extract(payload,'$.device_id')=? AND json_extract(payload,'$.capture_session_id')=?"
    ).get(group.lineId,c.deviceId,binding.capture_session_id);
    const bindRowNow=this.db.prepare('SELECT * FROM line_binding WHERE line_id=?').get(group.lineId);
    const bindSeqNow=this.ownedBinding(bindRowNow?.binding_json)?.capture_session_id===binding.capture_session_id
     ?Number(bindRowNow.next_sequence):1;
    let seq=Math.max(nextSequence,bindSeqNow,Number(localMaxRow?.m||0)+1);
    const entriesToMap=group.entries.filter(e=>!remoteExisting.has(stableId(c.deviceId,e.row.id)));
    const meterAnnotations=this.annotateSessionMeterState(binding.capture_session_id,group.lineId,entriesToMap);
    const frameAvgMap=computeFrameAvgGapMap(entriesToMap,group.lineId,c);
    for(const entry of group.entries){
     const deterministicId=stableId(c.deviceId,entry.row.id);
     const alreadyRemote=remoteExisting.get(deterministicId);
     if(alreadyRemote){
      this.db.prepare(
       'INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state,receipt) VALUES(?,?,?,?,?,?,?)'
      ).run(
       entry.row.id,
       group.lineId,
       entry.sampleMs,
       entry.rawText,
       JSON.stringify({record_id:deterministicId,sample_time:new Date(entry.sampleMs).toISOString()}),
       alreadyRemote.initial_status||'STORED',
       JSON.stringify(alreadyRemote)
      );
      const skPrev=this.db.prepare('SELECT reason,source_json FROM skipped_unlabeled WHERE id=?').get(entry.row.id);
      if(skPrev){
       let skObj=null;try{skObj=JSON.parse(skPrev.source_json);}catch{}
       if(skObj&&isAllowedSkippedPatch(skObj,entry.row,skPrev.reason))this.db.prepare('DELETE FROM skipped_unlabeled WHERE id=?').run(entry.row.id);
      }
      this.db.prepare('DELETE FROM clock_wait WHERE device_id=? AND id=? AND source_json=?').run(c.deviceId,entry.row.id,entry.rawText);
      continue;
     }
     const meterMeta=meterAnnotations.get(entry)||{};
     const context={
      lineId:group.lineId,
      metric:c.metric,
      device_id:c.deviceId,
      capture_session_id:binding.capture_session_id,
      capture_sequence:String(seq++),
      task_id:binding.task_id,
      binding_id:binding.binding_id,
      binding_version:binding.binding_version,
      recipe_version_id:binding.recipe_version_id,
      method_id:binding.method_id??null,
      position_segment_id:meterMeta.position_segment_id??null,
      frame_key:meterMeta.frame_key,
      meter_unconnected:meterMeta.meter_unconnected===true,
      motion_state:meterMeta.motion_state??null,
      position_event:meterMeta.position_event??null,
      avg_gap_width_mm:frameAvgMap.get(meterMeta.frame_key||extractVendorFrameKey(entry.row,group.lineId,new Date(entry.sampleMs).toISOString()))??null,
     };
     const measurement=mapRecord(entry.row,context,{...c,environment:binding.data_environment||c.environment});
     this.db.prepare(
      "INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state) VALUES(?,?,?,?,?,'PENDING')"
     ).run(entry.row.id,group.lineId,entry.sampleMs,entry.rawText,JSON.stringify(measurement));
     const skPrev=this.db.prepare('SELECT reason,source_json FROM skipped_unlabeled WHERE id=?').get(entry.row.id);
     if(skPrev){
      let skObj=null;try{skObj=JSON.parse(skPrev.source_json);}catch{}
      if(skObj&&isAllowedSkippedPatch(skObj,entry.row,skPrev.reason))this.db.prepare('DELETE FROM skipped_unlabeled WHERE id=?').run(entry.row.id);
     }
     this.db.prepare('DELETE FROM clock_wait WHERE device_id=? AND id=? AND source_json=?').run(c.deviceId,entry.row.id,entry.rawText);
     enqueued++;
    }
    this.saveLineBinding(group.lineId,binding,seq,lastMs,bindRowNow);
    this.db.exec('COMMIT');
   }catch(e){
    this.db.exec('ROLLBACK');
    throw e;
   }
   // Binding the next order can finalize the previous task's report immediately.
   if(groups.length)await this.drainBeforeSwitch();
  }

  // Advance durable watermark (keeping 1s safety lag behind open-ended nowMs, combined with overlapMs on next poll).
  const rawSafeEndMs=c.endTime?effectiveWindowEndMs:Math.max(window.startMs,effectiveWindowEndMs-1000,maxObservedQueryMs);
  const safeEndMs=trackSkew&&!c.endTime&&latestVendorTimestampMs!==null
   ?Math.max(window.startMs,Math.min(rawSafeEndMs,latestVendorTimestampMs))
   :rawSafeEndMs;
  // All rows are now durable. Commit progress, slow-clock skew, and release the startup bound together.
  this.db.exec('BEGIN IMMEDIATE');
  try{
   const previous=this.getMeta('watermark_ms');
   if(previous===null||safeEndMs>Number(previous))this.setMeta('watermark_ms',safeEndMs);
   if(pendingNextSlowSkewMs!==null)this.setMeta('vendor_slow_skew_ms',pendingNextSlowSkewMs);
   if(didReconcile)this.setMeta('last_reconcile_ms',nowMs);
   this.db.prepare("DELETE FROM meta WHERE k='pending_window_start_ms'").run();
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}

  const states=await this.drain({backgroundImages});

  // FT01: a task ends after 10 minutes without new samples unless idleFinishMs says otherwise (0 turns it off).
  let idleFinishedTaskId=null;
  const idleFinishMs=c.idleFinishMs??DEFAULT_IDLE_FINISH_MS;
  if(idleFinishMs>0&&enqueued===0){
   const activeLineId=this.getMeta('active_line_id');
   const lastActivityMs=Number(this.getMeta('last_activity_ms')||'0');
   if(activeLineId&&lastActivityMs>0&&nowMs-lastActivityMs>=idleFinishMs){
    const activeRow=this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(activeLineId);
    let rawActive=null;
    if(activeRow?.binding_json){try{rawActive=JSON.parse(activeRow.binding_json);}catch{}}
    const activeBinding=this.isOwnedBinding(rawActive)?rawActive:null;
    if(activeBinding?.task_id){
     const fin=await this.withSession(connectionId=>
      this.platform('/devices/'+encodeURIComponent(c.deviceId)+'/odm-auto-finish',{
       connection_id:connectionId,
       expected_task_id:activeBinding.task_id,
       finished_at:new Date(Math.min(Date.now(),nowMs)).toISOString(),
       reason:`设备 ${Math.max(1,Math.round(idleFinishMs/60000))} 分钟没有新数据，自动结束`,
      })
     );
     idleFinishedTaskId=fin.ended_task_id||null;
    }
    this.db.prepare("DELETE FROM meta WHERE k='active_line_id'").run();
   }
  }

  return {
   window:{startTime:effectiveStartTime,endTime:window.endTime},
   fetched:fetchedCount,
   enqueued,
   timeConflicts,
   duplicateWindowRows:duplicateWindowRows+setAsideRepeats,
   skippedUnlabeled,
   setAside:setAsideCount,
   ...(setAsideRows.length?{setAsideRows}:{}),
   activeLineId:this.getMeta('active_line_id'),
   bindingsUsed,
   idleFinishedTaskId,
   states,
  };
 }

 async finishActiveTask(options={}){
  const c=this.config;
  const explicitArrayProvided=Array.isArray(options.expectedTaskIds);
  const targetTaskIds=new Set();
  if(explicitArrayProvided){
   for(const tid of options.expectedTaskIds)if(typeof tid==='string'&&tid.trim())targetTaskIds.add(tid.trim());
  }
  const activeLineId=this.getMeta('active_line_id');
  let activeBinding=null;
  if(activeLineId){
   const activeRow=this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(activeLineId);
   let rawActive=null;
   if(activeRow?.binding_json){try{rawActive=JSON.parse(activeRow.binding_json);}catch{}}
   activeBinding=this.isOwnedBinding(rawActive)?rawActive:null;
   if(!explicitArrayProvided&&activeBinding?.task_id){
    const prefixOk=!options.onlyDrillPrefix||String(activeLineId).trim().toUpperCase().startsWith('SIM-DRILL-');
    if(prefixOk)targetTaskIds.add(activeBinding.task_id);
   }
  }
  const ended=[];
  if(targetTaskIds.size>0){
   const finishedIso=options.finishedAt!==undefined&&options.finishedAt!==null
    ?new Date(Math.min(Date.now(),typeof options.finishedAt==='number'?options.finishedAt:Date.parse(options.finishedAt))).toISOString()
    :new Date().toISOString();
   for(const taskId of targetTaskIds){
    const fin=await this.withSession(connectionId=>
     this.platform('/devices/'+encodeURIComponent(c.deviceId)+'/odm-auto-finish',{
      connection_id:connectionId,
      expected_task_id:taskId,
      finished_at:finishedIso,
      reason:typeof options.reason==='string'&&options.reason.trim()?options.reason.trim():'ODM演练或空闲收尾结束',
     })
    );
    if(fin?.ended_task_id)ended.push(fin.ended_task_id);
   }
  }
  const curActiveLine=this.getMeta('active_line_id');
  if(curActiveLine){
   const curRow=this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(curActiveLine);
   let curRaw=null;
   if(curRow?.binding_json){try{curRaw=JSON.parse(curRow.binding_json);}catch{}}
   const curBinding=this.isOwnedBinding(curRaw)?curRaw:null;
   if(curBinding?.task_id&&targetTaskIds.has(curBinding.task_id)){
    this.db.prepare("DELETE FROM meta WHERE k='active_line_id' AND v=?").run(curActiveLine);
   }else if(!explicitArrayProvided&&!options.onlyDrillPrefix&&curActiveLine===activeLineId&&!curBinding?.task_id){
    this.db.prepare("DELETE FROM meta WHERE k='active_line_id' AND v=?").run(curActiveLine);
   }
  }
  return {ended_task_ids:ended};
 }

 async drainBeforeSwitch(){
  await this.drain({deferImages:true});
  insist(!this.db.prepare("SELECT 1 FROM outbox WHERE state='PENDING' LIMIT 1").get(),'ODM_PREVIOUS_INGEST_PENDING');
 }

 async drain(options={}){
  for(;;){
   const candidates=this.db.prepare("SELECT * FROM outbox WHERE state='PENDING' ORDER BY rowid LIMIT 80").all();
   if(!candidates.length)break;
   const records=[],pending=[],batch={schema_version:'1.0',batch_id:randomUUID(),sent_at:new Date().toISOString(),records};
   let bytes=Buffer.byteLength(JSON.stringify(batch),'utf8');
   for(const candidate of candidates){
    const record=JSON.parse(candidate.payload);
    insist(this.isOwnedOutboxRow(candidate.id,record),'FOREIGN_OUTBOX_RECORD_BLOCKED');
    const added=Buffer.byteLength(JSON.stringify(record),'utf8')+(records.length?1:0);
    if(bytes+added>MAX_INGEST_BODY_BYTES){
     insist(pending.length>0,'PLATFORM_RECORD_TOO_LARGE');
     break;
    }
    bytes+=added;pending.push(candidate);records.push(record);
   }
   const receipt=await this.platform('/measurements:ingest',batch);
   insist(receipt.items?.length===pending.length&&receipt.counts?.total===pending.length,'PLATFORM_RECEIPT_COUNT_INVALID');
   for(let i=0;i<pending.length;i++){
    const item=receipt.items[i];
    insist(item.input_index===i&&item.source_id===records[i].record_id&&['STORED','QUARANTINED','DUPLICATE','REJECTED'].includes(item.receipt_status),'PLATFORM_RECEIPT_IDENTITY_INVALID');
   }
   let retry=false;
   let batchStored=false;
   this.db.exec('BEGIN IMMEDIATE');
   try{
    for(let i=0;i<pending.length;i++){
     const item=receipt.items[i];
     const state=item.receipt_status==='DUPLICATE'
      ?item.initial_status
      :item.receipt_status==='REJECTED'&&item.retryable
       ?'PENDING'
       :item.receipt_status;
     insist(['PENDING','STORED','QUARANTINED','REJECTED'].includes(state),'PLATFORM_RECEIPT_STATE_INVALID');
     retry||=state==='PENDING';
     if(state==='STORED')batchStored=true;
     this.db.prepare('UPDATE outbox SET state=?,receipt=? WHERE id=?').run(state,JSON.stringify(item),pending[i].id);
    }
    this.db.exec('COMMIT');
   }catch(e){
    this.db.exec('ROLLBACK');
    throw e;
   }
   if(batchStored&&options.backgroundImages&&!options.deferImages){
    this.scheduleBackgroundImageSync();
   }
   if(retry)break;
  }
  if(options.deferImages)return;
  if(options.backgroundImages){this.scheduleBackgroundImageSync();}else{await this.syncPendingImages();}return this.db.prepare('SELECT state,count(*) AS count FROM outbox GROUP BY state').all();
 }

 scheduleBackgroundImageSync(){
  if(this.stopped||this.config.syncImages===false||!this.imageSupported)return;
  if(this.runningImageSync){
   this.imageSyncRescan=true;
   return;
  }
  const rawConc=Number(this.config.imageSyncConcurrency??4);
  const concurrency=Number.isFinite(rawConc)?Math.max(1,Math.min(8,Math.floor(rawConc))):4;
  this.runningImageSync=(async()=>{
   do{
    this.imageSyncRescan=false;
    await this.syncPendingImages({order:'desc',scanBatchSize:500,concurrency});
   }while(!this.stopped&&this.imageSyncRescan);
  })().catch(()=>{}).finally(()=>{this.runningImageSync=null;});
 }

 async fetchCenterEvaluationsForImages(sourceIds){
  const uniqueIds=[...new Set(sourceIds)];
  try{
   const res=await this.platform('/measurements:evaluations',{
    device_id:this.config.deviceId,
    source_ids:uniqueIds,
   });
   const map=new Map();
   for(const it of res?.items||[]){
    if(it&&typeof it.source_id==='string')map.set(it.source_id,it);
   }
   return map;
  }catch(err){
   if(err&&err.abortBatch===true)throw err;
   if(err&&err.status===404&&this.config.environment==='SIMULATED'){
    try{
     const simRes=await this.platform('/simulator/measurement-evaluations',{
      device_id:this.config.deviceId,
      source_ids:uniqueIds,
     });
     const map=new Map();
     for(const it of simRes?.items||[]){
      if(it&&typeof it.source_id==='string')map.set(it.source_id,it);
     }
     return map;
    }catch(simErr){
     if(simErr&&simErr.abortBatch===true)throw simErr;
     // Keep 401/403/404/5xx retryable so missing rule verification NEVER fails open to upload PASS images and recovers once credentials/service restore!
     simErr.retryable=true;
     throw simErr;
    }
   }
   err.retryable=true;
   throw err;
  }
 }

 async syncPendingImages(options={}){
  if(this.config.syncImages===false||!this.imageSupported)return;
  const token=process.env[this.config.platformTokenEnv||'DEVICE_TOKEN']||this.config.platformToken;
  if(!token)return;
  let headers={};
  try{headers=this.vendorHeaders();}catch{return;}
  const isDesc=options.order==='desc';
  const maxBatches=options.maxBatches||Infinity;
  const isBounded=Number.isFinite(maxBatches);
  const maxOwnedItems=isBounded?Math.max(1,Math.floor(maxBatches*50)):Infinity;
  const rawScan=Number(options.scanBatchSize||500);
  const scanBatchSize=Math.max(1,Math.min(isBounded?maxOwnedItems:500,Number.isFinite(rawScan)?Math.floor(rawScan):500));
  const rawConc=Number(options.concurrency??1);
  const requestedConc=Number.isFinite(rawConc)?Math.max(1,Math.min(8,Math.floor(rawConc))):1;
  const effectiveConcurrency=typeof this.onBeforePlatformRequest==='function'?1:requestedConc;
  const resetCursor=isDesc?Number.MAX_SAFE_INTEGER:0;
  const startCursor=isBounded?(Number(this.bgImageCursorRowId||0)||resetCursor):resetCursor;
  let cursorRowId=startCursor;
  let upperRowIdBound=isDesc?-Infinity:Infinity;
  let wrapped=!isBounded||startCursor===resetCursor;
  let ownedProcessed=0;
  let lastProcessedRowId=0;
  const imageCache=new Map();

  const cmpOp=isDesc?'<':'>';
  const boundOp=isDesc?'>=':'<=';
  const orderDir=isDesc?'DESC':'ASC';
  const stmtWithBound=this.db.prepare(
   `SELECT o.rowid AS _rowid,o.id,o.line_id,o.sample_ms,o.source_json,o.payload,lb.binding_json,COALESCE(e.attempts,0) AS attempts,COALESCE(e.http_404_attempts,0) AS http_404_attempts FROM outbox o LEFT JOIN evidence_sync e ON e.id=o.id LEFT JOIN line_binding lb ON lb.line_id=o.line_id WHERE o.rowid${cmpOp}? AND o.rowid${boundOp}? AND o.state='STORED' AND (e.state IS NULL OR e.state='PENDING' OR (e.state='RETRYABLE' AND e.next_retry_ms<=?)) AND json_valid(o.payload) AND (json_extract(o.payload,'$.device_id')=? OR json_type(o.payload,'$.device_id') IS NULL) ORDER BY o.rowid ${orderDir} LIMIT ?`
  );
  const stmtNoBound=this.db.prepare(
   `SELECT o.rowid AS _rowid,o.id,o.line_id,o.sample_ms,o.source_json,o.payload,lb.binding_json,COALESCE(e.attempts,0) AS attempts,COALESCE(e.http_404_attempts,0) AS http_404_attempts FROM outbox o LEFT JOIN evidence_sync e ON e.id=o.id LEFT JOIN line_binding lb ON lb.line_id=o.line_id WHERE o.rowid${cmpOp}? AND o.state='STORED' AND (e.state IS NULL OR e.state='PENDING' OR (e.state='RETRYABLE' AND e.next_retry_ms<=?)) AND json_valid(o.payload) AND (json_extract(o.payload,'$.device_id')=? OR json_type(o.payload,'$.device_id') IS NULL) ORDER BY o.rowid ${orderDir} LIMIT ?`
  );
  const selOutboxSource=this.db.prepare('SELECT source_json FROM outbox WHERE id=?');
  const upsertSync=this.db.prepare(
   'INSERT INTO evidence_sync(id,state,detail,next_retry_ms,attempts,http_404_attempts,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=EXCLUDED.next_retry_ms,attempts=EXCLUDED.attempts,http_404_attempts=EXCLUDED.http_404_attempts,updated_at=EXCLUDED.updated_at'
  );
  const writeSyncFailure=(row,err)=>{
   const curOb=selOutboxSource.get(row.id);
   if(!curOb||curOb.source_json!==row.source_json)return;
   const attempts=Number(row.attempts||0)+1;
   const is404=Boolean(err&&(err.status===404||String(err.message||'').includes('HTTP_404')));
   const http404Attempts=is404?Number(row.http_404_attempts||0)+1:Number(row.http_404_attempts||0);
   const max404=this.config.maxImage404Attempts??5;
   const canRetry=Boolean(err&&err.retryable!==false&&(!is404||http404Attempts<max404));
   const state=canRetry?'RETRYABLE':'FAILED';
   const delay=is404?IMAGE_404_BACKOFF_MS[Math.min(http404Attempts-1,IMAGE_404_BACKOFF_MS.length-1)]:30000;
   const nextRetry=state==='RETRYABLE'?Date.now()+delay:0;
   upsertSync.run(row.id,state,String(err?.message||'IMAGE_SYNC_ERROR').slice(0,200),nextRetry,attempts,http404Attempts,new Date().toISOString());
  };
  const flushImmediateSkips=skips=>{
   if(!skips.length)return;
   const ts=new Date().toISOString();
   this.db.exec('BEGIN IMMEDIATE');
   try{
    for(const item of skips){
     const curOb=selOutboxSource.get(item.row.id);
     if(!curOb||curOb.source_json!==item.row.source_json)continue;
     upsertSync.run(item.row.id,item.state,item.detail,0,0,0,ts);
    }
    this.db.exec('COMMIT');
   }catch(e){
    this.db.exec('ROLLBACK');
    throw e;
   }
  };
  const flushRetryWrites=items=>{
   if(!items.length)return;
   this.db.exec('BEGIN IMMEDIATE');
   try{
    for(const item of items){
     writeSyncFailure(item.row,item.err);
    }
    this.db.exec('COMMIT');
   }catch(e){
    this.db.exec('ROLLBACK');
    throw e;
   }
  };

  while(!this.stopped&&ownedProcessed<maxOwnedItems){
   const nowMs=Date.now();
   const rows=Number.isFinite(upperRowIdBound)
    ?stmtWithBound.all(cursorRowId,upperRowIdBound,nowMs,this.config.deviceId,scanBatchSize)
    :stmtNoBound.all(cursorRowId,nowMs,this.config.deviceId,scanBatchSize);
   if(!rows.length){
    if(!wrapped){
     wrapped=true;
     cursorRowId=resetCursor;
     upperRowIdBound=startCursor;
     continue;
    }
    break;
   }
   cursorRowId=Number(rows[rows.length-1]._rowid??cursorRowId);
   const immediateSkips=[];
   const retryWrites=[];
   const needCenterEval=[];
   const uploadQueue=[];
   let preparedCount=0;

   for(const row of rows){
    if(ownedProcessed+preparedCount>=maxOwnedItems)break;
    let parsedPayload=null;
    try{parsedPayload=JSON.parse(row.payload);}catch{}
    if(!parsedPayload?.record_id||!this.isOwnedOutboxRow(row.id,parsedPayload))continue;
    preparedCount++;
    ownedProcessed++;
    lastProcessedRowId=Number(row._rowid||lastProcessedRowId);
    const ownedBind=this.bindingForRecord(row.line_id,parsedPayload,row.binding_json);
    const hasLocalRule=Boolean(ownedBind&&'rule_snapshot' in ownedBind);
    let vendorRow;
    try{
     vendorRow=JSON.parse(row.source_json);
    }catch(parseErr){
     parseErr.retryable=false;
     retryWrites.push({row,err:parseErr});
     continue;
    }
    if(hasLocalRule){
     const ruleSnapshot=ownedBind.rule_snapshot;
     const evalCheck=isRecordRuleFailure(parsedPayload,ruleSnapshot);
     if(!evalCheck.isFail){
      immediateSkips.push({row,state:'SKIPPED',detail:evalCheck.reason});
      continue;
     }
     const rawPicPath=extractBuildPicPath(vendorRow,parsedPayload);
     const resolved=resolveVendorImageUrl(this.config.baseUrl,rawPicPath,{imageBaseUrl:this.config.imageBaseUrl,allowedImageHosts:this.config.allowedImageHosts});
     if(!resolved.url){
      immediateSkips.push({row,state:'SKIPPED',detail:resolved.skipReason});
      continue;
     }
     uploadQueue.push({row,parsedPayload,vendorRow,ruleSnapshot});
    }else{
     const basic=isRecordRuleFailure(parsedPayload,undefined);
     if(!basic.isFail){
      immediateSkips.push({row,state:'SKIPPED',detail:basic.reason});
      continue;
     }
     const rawPicPath=extractBuildPicPath(vendorRow,parsedPayload);
     const resolved=resolveVendorImageUrl(this.config.baseUrl,rawPicPath,{imageBaseUrl:this.config.imageBaseUrl,allowedImageHosts:this.config.allowedImageHosts});
     if(!resolved.url){
      immediateSkips.push({row,state:'SKIPPED',detail:resolved.skipReason});
      continue;
     }
     needCenterEval.push({row,parsedPayload,vendorRow});
    }
   }

   if(!preparedCount){
    if(rows.length<scanBatchSize){
     if(!wrapped){
      wrapped=true;
      cursorRowId=resetCursor;
      upperRowIdBound=startCursor;
      continue;
     }
     break;
    }
    continue;
   }

   if(needCenterEval.length>0){
    const centerEvalMap=new Map();
    let centerEvalError=null;
    const ids=needCenterEval.map(x=>String(x.parsedPayload.record_id));
    for(let off=0;off<ids.length;off+=200){
     try{
      const part=await this.fetchCenterEvaluationsForImages(ids.slice(off,off+200));
      for(const [k,v] of part.entries())centerEvalMap.set(k,v);
     }catch(err){
      if(err&&err.abortBatch===true)throw err;
      centerEvalError=err;
      break;
     }
    }
    for(const item of needCenterEval){
     const evItem=centerEvalMap.get(String(item.parsedPayload.record_id));
     if(!evItem||!evItem.found){
      if(centerEvalError){
       retryWrites.push({row:item.row,err:centerEvalError});
      }else{
       const waitErr=new Error('MISSING_LINE_BINDING_EVALUATION_PENDING');
       waitErr.retryable=true;
       retryWrites.push({row:item.row,err:waitErr});
      }
      continue;
     }
     if(evItem.quality_result==='PASS'){
      immediateSkips.push({row:item.row,state:'SKIPPED',detail:'CENTER_PASS_RECORD_SKIPPED'});
      continue;
     }
     if(evItem.quality_result!=='FAIL'){
      immediateSkips.push({row:item.row,state:'SKIPPED',detail:'CENTER_NOT_EVALUATED_SKIPPED'});
      continue;
     }
     uploadQueue.push({row:item.row,parsedPayload:item.parsedPayload,vendorRow:item.vendorRow,ruleSnapshot:undefined});
    }
   }

   flushImmediateSkips(immediateSkips);
   flushRetryWrites(retryWrites);

   if(uploadQueue.length>0&&!this.stopped){
    let nextIdx=0;
    let abortErr=null;
    const workerCount=Math.min(effectiveConcurrency,uploadQueue.length);
    const runWorker=async()=>{
     while(!this.stopped&&!abortErr){
      const i=nextIdx++;
      if(i>=uploadQueue.length)break;
      const {row,parsedPayload,vendorRow,ruleSnapshot}=uploadQueue[i];
      if(typeof this.onBeforePlatformRequest==='function')await this.onBeforePlatformRequest('/evidence');
      try{
       const res=await syncRecordEvidence({
        baseUrl:this.config.baseUrl,
        platformUrl:this.config.platformUrl,
        platformToken:token,
        deviceId:this.config.deviceId,
        environment:parsedPayload.data_environment||this.config.environment,
        vendorHeaders:headers,
        imageHeaders:this.config.imageHeaders||{},
        record:parsedPayload,
        vendorRow,
        ruleSnapshot,
        timeoutMs:Math.min(this.config.platformTimeoutMs||6000,6000),
        imageBaseUrl:this.config.imageBaseUrl,
        allowedImageHosts:this.config.allowedImageHosts,
        beforePlatformUpload:typeof this.onBeforePlatformRequest==='function'?()=>this.onBeforePlatformRequest('/evidence'):null,
        imageCache,
       });
       const curOb=selOutboxSource.get(row.id);
       if(curOb&&curOb.source_json===row.source_json){
        upsertSync.run(row.id,res.status,res.reason||res.evidence_id||null,0,0,0,new Date().toISOString());
       }
      }catch(e){
       if(e&&e.abortBatch===true){
        abortErr=e;
        break;
       }
       writeSyncFailure(row,e);
      }
     }
    };
    const workers=[];
    for(let w=0;w<workerCount;w++)workers.push(runWorker());
    await Promise.all(workers);
    if(abortErr)throw abortErr;
   }

   if(rows.length<scanBatchSize&&ownedProcessed<maxOwnedItems){
    if(!wrapped){
     wrapped=true;
     cursorRowId=resetCursor;
     upperRowIdBound=startCursor;
     continue;
    }
    break;
   }
   await new Promise(r=>setImmediate(r));
  }
  if(isBounded){
   this.bgImageCursorRowId=lastProcessedRowId;
  }
 }

 start({intervalMs,heartbeatIntervalMs,onTick,onError}={}){
  const pollEvery=intervalMs??this.config.pollIntervalMs??60000;
  const hbEvery=heartbeatIntervalMs??this.config.heartbeatIntervalMs??15000;
  insist(Number.isInteger(pollEvery)&&pollEvery>=1000,'POLL_INTERVAL_INVALID');
  this.stopped=false;

  let consecutiveOfflineErrors=0;
  const maxOfflineMs=Math.max(pollEvery,Number(this.config.offlineMaxPollIntervalMs??30000));
  const scheduleNext=(delayMs=pollEvery)=>{
   if(this.stopped)return;
   this.timer=setTimeout(runTick,delayMs);
  };
  const runTick=async()=>{
   if(this.stopped)return;
   let nextDelay=pollEvery;
   this.runningTick=(async()=>{
    try{
     const res=await this.pollOnce(Date.now(),{backgroundImages:true});
     consecutiveOfflineErrors=0;
     nextDelay=pollEvery;
     if(onTick)await onTick(res);
    }catch(err){
     consecutiveOfflineErrors++;
     if(this.instrumentState==='DISCONNECTED'){
      nextDelay=Math.min(maxOfflineMs,pollEvery*Math.pow(2,Math.min(consecutiveOfflineErrors-1,5)));
     }
     if(onError)await onError(err);
    }finally{
     this.runningTick=null;
     scheduleNext(nextDelay);
    }
   })();
   await this.runningTick;
  };

  this.heartbeatTimer=setInterval(()=>{
   if(!this.stopped&&!this.heartbeatInFlight&&this.instrumentState==='READY'){
    this.heartbeatInFlight=true;
    this.sendHeartbeat().catch(()=>{}).finally(()=>{this.heartbeatInFlight=false;});
   }
  },hbEvery);
  if(this.heartbeatTimer.unref)this.heartbeatTimer.unref();

  void runTick();
 }

 async stop(){
  this.stopped=true;
  if(this.timer){clearTimeout(this.timer);this.timer=null;}
  if(this.heartbeatTimer){clearInterval(this.heartbeatTimer);this.heartbeatTimer=null;}
  if(this.runningTick)await this.runningTick.catch(()=>{});
  if(this.runningImageSync)await this.runningImageSync.catch(()=>{});
 }

 close(){
  this.stopped=true;
  if(this.timer){clearTimeout(this.timer);this.timer=null;}
  if(this.heartbeatTimer){clearInterval(this.heartbeatTimer);this.heartbeatTimer=null;}
  this.db.close();
 }
}

function createCollectorLogger({
 offlineLogIntervalMs=600000,
 idleLogIntervalMs=300000,
 now=()=>Date.now(),
 log=console.log,
 error=console.error,
}={}){
 let lastErrorCode=null;
 let lastErrorLoggedAt=0;
 let suppressedErrors=0;
 let lastIdleLoggedAt=0;
 return {
  onError(e){
   const ts=now();
   const code=String(e?.code||e?.message||'UNKNOWN');
   if(lastErrorCode===null||code!==lastErrorCode){
    lastErrorCode=code;
    lastErrorLoggedAt=ts;
    suppressedErrors=0;
    error(JSON.stringify({
     event:'ODM04_AUTO_RETRYABLE_ERROR',
     at:new Date(ts).toISOString(),
     offline:true,
     code,
     queue_retained:true,
     note:'设备通信离线，后续重复错误将合并输出',
    }));
    return;
   }
   suppressedErrors++;
   if(ts-lastErrorLoggedAt>=offlineLogIntervalMs){
    const count=suppressedErrors;
    suppressedErrors=0;
    lastErrorLoggedAt=ts;
    error(JSON.stringify({
     event:'ODM04_AUTO_RETRYABLE_ERROR',
     at:new Date(ts).toISOString(),
     offline:true,
     code,
     suppressed_count:count,
     queue_retained:true,
    }));
   }
  },
  onTick(summary){
   const ts=now();
   const recovered=lastErrorCode!==null;
   if(recovered){
    const prevErr=lastErrorCode;
    const suppressed=suppressedErrors;
    lastErrorCode=null;
    suppressedErrors=0;
    lastErrorLoggedAt=0;
    log(JSON.stringify({
     event:'ODM04_AUTO_RECOVERED',
     at:new Date(ts).toISOString(),
     previous_error:prevErr,
     suppressed_errors:suppressed,
    }));
   }
   const active=Boolean(
    summary&&(
     (summary.fetched||0)>0||
     (summary.enqueued||0)>0||
     (summary.drain?.sent||0)>0||
     (summary.set_aside_new||0)>0
    )
   );
   if(recovered||active||lastIdleLoggedAt===0||ts-lastIdleLoggedAt>=idleLogIntervalMs){
    lastIdleLoggedAt=ts;
    log(JSON.stringify({event:'ODM04_AUTO_POLLED',at:new Date(ts).toISOString(),...summary}));
   }
  },
 };
}

module.exports={AutoCollector,sampleMillis,createCollectorLogger};

if(require.main===module){
 const args=process.argv.slice(2);
 const once=args.includes('--once');
 const cfgPath=args.find(a=>!a.startsWith('--'));
 if(!cfgPath){
  console.error('Usage: node adapters/inspur/http/auto-collector.cjs <config.json> [--once]');
  process.exit(1);
 }
 const config=JSON.parse(fs.readFileSync(cfgPath,'utf8'));
 const collector=new AutoCollector(config);
 if(once){
  collector.pollOnce()
   .then(summary=>{
    console.log(JSON.stringify({event:'ODM04_AUTO_POLLED',...summary}));
    if(summary.states.some(s=>['PENDING','REJECTED','TIME_CONFLICT'].includes(s.state)))process.exitCode=2;
   })
   .catch(e=>{
    console.error(JSON.stringify({event:'ODM04_AUTO_ERROR',code:/^[A-Z0-9_]+$/.test(e.message)?e.message:'SOURCE_OR_PLATFORM_UNAVAILABLE',message:e.message,queue_retained:true}));
    process.exitCode=1;
   })
   .finally(()=>collector.close());
 }else{
  const shutdown=async()=>{
   await collector.stop();
   collector.close();
   process.exit(0);
  };
  process.on('SIGINT',shutdown);
  process.on('SIGTERM',shutdown);
  const logger=createCollectorLogger();
  collector.start({
   onTick:logger.onTick,
   onError:logger.onError,
  });
 }
}
