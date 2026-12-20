'use strict';
// M08 automated time-window polling worker (ODM04).
// Polls vendor HTTP endpoint without a pre-fixed lineId, auto-binds encountered lineIds via M02,
// persists records durably in SQLite WAL outbox, and ingests into M04 with sliding watermark deduplication.
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {queryAll,unsafeRowSource}=require('./client.cjs');
const {validateConfig,mapRecord,schemas,dateText,dateMillis,stableId,insist,extractGapProcessWidthMm}=require('./contract.cjs');
const {syncRecordEvidence,isRecordRuleFailure}=require('./image-sync.cjs');

const MAX_INGEST_BODY_BYTES=1048576;
const canonical=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const {createHash}=require('node:crypto');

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
  this.profileChecked=false;this.imageSupported=config.syncImages===true;this.runningImageSync=null;this.heartbeatInFlight=false;this.db.exec('CREATE TABLE IF NOT EXISTS evidence_sync(id TEXT PRIMARY KEY,state TEXT NOT NULL,detail TEXT,next_retry_ms INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);');try{this.db.exec('ALTER TABLE evidence_sync ADD COLUMN next_retry_ms INTEGER NOT NULL DEFAULT 0');}catch{}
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
  // Unlabeled warm-up rows are only recorded in skipped_unlabeled, they are never mapped.
  if(!lineId)return null;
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

 async resolveLineBinding(lineId,firstSampleMs,lastSampleMs,processWidthMm=null){
  // Even an active line may have been ended by the center. Only M02 knows the valid round.
  const binding=await this.withSession(connectionId=>
   this.platform('/devices/'+encodeURIComponent(this.config.deviceId)+'/odm-auto-bind',{
    connection_id:connectionId,
    line_id:lineId,
    first_sample_time:new Date(firstSampleMs).toISOString(),
    last_sample_time:new Date(lastSampleMs).toISOString(),
    ...(processWidthMm?{process_width_mm:processWidthMm}:{}),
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
  const overlapMs=c.overlapMs??10000;
  const lookbackMs=c.initialLookbackMs??3600000;
  const savedWatermark=this.getMeta('watermark_ms');
  let startMs;
  if(savedWatermark!==null){
   startMs=Math.max(0,Number(savedWatermark)-overlapMs);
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

  const fetchedRows=[];
  try{
   await queryAll({...c,autoDiscover:true,rowChecksByCaller:true,headers:this.vendorHeaders()},query,rows=>{
    fetchedRows.push(...rows);
   });
   this.instrumentState='READY';
  }catch(e){
   this.instrumentState='DISCONNECTED';
   await this.sendHeartbeat().catch(()=>{});
   throw e;
  }

  if(Date.now()-this.lastHeartbeatAt>=10000){
   await this.sendHeartbeat().catch(()=>{});
  }

  // TASKNO03: one malformed row must not stop the whole device. Take such rows out here, keep them in
  // set_aside_rows with the reason, and let every other row of the poll flow on.
  const fetchedCount=fetchedRows.length;
  const setAsideRows=[];
  let setAsideCount=0,setAsideRepeats=0,setAsideNewestMs=0;
  const putAside=(row,reason)=>{
   if(this.setAside(row,reason)){
    setAsideCount++;
    if(setAsideRows.length<20)setAsideRows.push({id:typeof row?.id==='string'?row.id.slice(0,64):null,line_id:typeof row?.lineId==='string'?row.lineId.slice(0,64):null,reason});
   }else setAsideRepeats++;
   if(typeof row?.createTime==='string'){
    try{setAsideNewestMs=Math.max(setAsideNewestMs,dateMillis(row.createTime,c.timezoneOffsetMinutes));}catch{}
   }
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

  for(const row of fetchedRows){
   insist(row&&typeof row==='object'&&typeof row.id==='string'&&row.id.length>0&&row.id.length<=128,'VENDOR_ID_INVALID');
   const rawText=JSON.stringify(row);
   if(typeof row.createTime==='string'){
    try{maxObservedQueryMs=Math.max(maxObservedQueryMs,dateMillis(row.createTime,c.timezoneOffsetMinutes));}catch{}
   }
   const existingOutbox=this.db.prepare('SELECT source_json,payload FROM outbox WHERE id=?').get(row.id);
   if(existingOutbox){
    const rowCanon=canonical(row);
    let srcCanon=null;
    try{srcCanon=canonical(JSON.parse(existingOutbox.source_json));}catch{}
    if(srcCanon!==rowCanon){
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
   const existingSkipped=this.db.prepare('SELECT id FROM skipped_unlabeled WHERE id=?').get(row.id);
   if(existingSkipped){
    if(!lineId){
     duplicateWindowRows++;
     continue;
    }
    this.db.prepare('DELETE FROM skipped_unlabeled WHERE id=?').run(row.id);
   }
   if(!lineId){
    this.db.prepare(
     'INSERT INTO skipped_unlabeled(id,create_time,source_json,reason,recorded_at) VALUES(?,?,?,?,?)'
    ).run(row.id,typeof row.createTime==='string'?row.createTime:null,rawText,'EMPTY_LINE_ID',new Date().toISOString());
    skippedUnlabeled++;
    continue;
   }
   const ms=sampleMillis(row,c);
   incoming.push({row:{...row,lineId},rawText,sampleMs:ms});
  }

  // Stable sort preserves the vendor's order for equal timestamps. A/B/A are three distinct runs.
  const groups=[];
  for(const entry of incoming.sort((a,b)=>a.sampleMs-b.sampleMs)){
   if(groups.at(-1)?.lineId!==entry.row.lineId)groups.push({lineId:entry.row.lineId,entries:[]});
   groups.at(-1).entries.push(entry);
  }
  groups.reverse();

  let enqueued=0,timeConflicts=0;
  const bindingsUsed=[];

  while(groups.length){
   const group=groups.pop();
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
    binding=await this.resolveLineBinding(group.lineId,firstMs,lastMs,groupProcessWidthMm);
   }catch(e){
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
   bindingsUsed.push({
    line_id:group.lineId,
    task_id:binding.task_id,
    task_code:binding.task_code,
    spool_code:binding.spool_code,
    reused:binding.reused,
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
      continue;
     }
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
      position_segment_id:null,
     };
     const measurement=mapRecord(entry.row,context,{...c,environment:binding.data_environment||c.environment});
     this.db.prepare(
      "INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state) VALUES(?,?,?,?,?,'PENDING')"
     ).run(entry.row.id,group.lineId,entry.sampleMs,entry.rawText,JSON.stringify(measurement));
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
  const safeEndMs=c.endTime?window.endMs:Math.max(window.startMs,window.endMs-1000,maxObservedQueryMs);
  // All rows are now durable. Commit progress and release the startup bound together.
  this.db.exec('BEGIN IMMEDIATE');
  try{
   const previous=this.getMeta('watermark_ms');
   if(previous===null||safeEndMs>Number(previous))this.setMeta('watermark_ms',safeEndMs);
   this.db.prepare("DELETE FROM meta WHERE k='pending_window_start_ms'").run();
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
  // TASKNO03: rows that were set aside are done with too. If the watermark stayed behind them (no usable
  // row in this poll moved it), move it up to the newest of them, never past the present, so that a run
  // of bad rows is not fetched again and again in an ever longer window.
  if(setAsideNewestMs>0&&!c.endTime){
   const passed=Math.min(setAsideNewestMs,nowMs-1000),committed=this.getMeta('watermark_ms');
   if(committed===null||passed>Number(committed))this.setMeta('watermark_ms',passed);
  }

  const states=await this.drain({backgroundImages});

  // Optional idle finish if configured (idleFinishMs > 0).
  let idleFinishedTaskId=null;
  if((c.idleFinishMs||0)>0&&enqueued===0){
   const activeLineId=this.getMeta('active_line_id');
   const lastActivityMs=Number(this.getMeta('last_activity_ms')||'0');
   if(activeLineId&&lastActivityMs>0&&nowMs-lastActivityMs>=c.idleFinishMs){
    const activeRow=this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(activeLineId);
    let rawActive=null;
    if(activeRow?.binding_json){try{rawActive=JSON.parse(activeRow.binding_json);}catch{}}
    const activeBinding=this.isOwnedBinding(rawActive)?rawActive:null;
    if(activeBinding?.task_id){
     const fin=await this.withSession(connectionId=>
      this.platform('/devices/'+encodeURIComponent(c.deviceId)+'/odm-auto-finish',{
       connection_id:connectionId,
       expected_task_id:activeBinding.task_id,
       reason:'ODM定时轮询超过空闲时长未见新测量数据，自动收尾',
      })
     );
     idleFinishedTaskId=fin.ended_task_id||null;
    }
    this.db.prepare("DELETE FROM meta WHERE k='active_line_id'").run();
   }
  }

  return {
   window:{startTime:window.startTime,endTime:window.endTime},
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

 async drainBeforeSwitch(){
  await this.drain({deferImages:true});
  insist(!this.db.prepare("SELECT 1 FROM outbox WHERE state='PENDING' LIMIT 1").get(),'ODM_PREVIOUS_INGEST_PENDING');
 }

 async drain(options={}){
  for(;;){
   const candidates=this.db.prepare("SELECT * FROM outbox WHERE state='PENDING' ORDER BY rowid LIMIT 50").all();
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
     this.db.prepare('UPDATE outbox SET state=?,receipt=? WHERE id=?').run(state,JSON.stringify(item),pending[i].id);
    }
    this.db.exec('COMMIT');
   }catch(e){
    this.db.exec('ROLLBACK');
    throw e;
   }
   if(retry)break;
  }
  if(options.deferImages)return;
  if(options.backgroundImages){this.scheduleBackgroundImageSync();}else{await this.syncPendingImages();}return this.db.prepare('SELECT state,count(*) AS count FROM outbox GROUP BY state').all();
 }

 scheduleBackgroundImageSync(){
  if(this.stopped||this.runningImageSync||this.config.syncImages===false||!this.imageSupported)return;
  this.runningImageSync=this.syncPendingImages({maxBatches:1}).catch(()=>{}).finally(()=>{this.runningImageSync=null;});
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
  const nowMs=Date.now();
  const maxBatches=options.maxBatches||Infinity;
  const isBounded=Number.isFinite(maxBatches);
  const maxOwnedItems=isBounded?Math.max(1,Math.floor(maxBatches*50)):Infinity;
  const startCursor=isBounded?Number(this.bgImageCursorRowId||0):0;
  let cursorRowId=startCursor;
  let upperRowIdBound=Infinity;
  let wrapped=!isBounded||startCursor===0;
  let ownedProcessed=0;
  let lastProcessedRowId=0;

  while(!this.stopped&&ownedProcessed<maxOwnedItems){
   const rows=Number.isFinite(upperRowIdBound)
    ?this.db.prepare(
      "SELECT o.rowid AS _rowid,o.id,o.line_id,o.sample_ms,o.source_json,o.payload,lb.binding_json FROM outbox o LEFT JOIN evidence_sync e ON e.id=o.id LEFT JOIN line_binding lb ON lb.line_id=o.line_id WHERE o.rowid>? AND o.rowid<=? AND o.state='STORED' AND (e.state IS NULL OR e.state='PENDING' OR (e.state='RETRYABLE' AND e.next_retry_ms<=?)) AND json_valid(o.payload) AND (json_extract(o.payload,'$.device_id')=? OR json_type(o.payload,'$.device_id') IS NULL) ORDER BY o.rowid ASC LIMIT 50"
     ).all(cursorRowId,upperRowIdBound,nowMs,this.config.deviceId)
    :this.db.prepare(
      "SELECT o.rowid AS _rowid,o.id,o.line_id,o.sample_ms,o.source_json,o.payload,lb.binding_json FROM outbox o LEFT JOIN evidence_sync e ON e.id=o.id LEFT JOIN line_binding lb ON lb.line_id=o.line_id WHERE o.rowid>? AND o.state='STORED' AND (e.state IS NULL OR e.state='PENDING' OR (e.state='RETRYABLE' AND e.next_retry_ms<=?)) AND json_valid(o.payload) AND (json_extract(o.payload,'$.device_id')=? OR json_type(o.payload,'$.device_id') IS NULL) ORDER BY o.rowid ASC LIMIT 50"
     ).all(cursorRowId,nowMs,this.config.deviceId);
   if(!rows.length){
    if(!wrapped){
     wrapped=true;
     cursorRowId=0;
     upperRowIdBound=startCursor;
     continue;
    }
    break;
   }
   cursorRowId=Number(rows[rows.length-1]._rowid||cursorRowId);
   const needCenterEvalIds=[];
   const preparedRows=[];
   for(const row of rows){
    if(ownedProcessed+preparedRows.length>=maxOwnedItems)break;
    let parsedPayload=null;
    try{parsedPayload=JSON.parse(row.payload);}catch{}
    if(!parsedPayload?.record_id||!this.isOwnedOutboxRow(row.id,parsedPayload))continue;
    const ownedBind=this.bindingForRecord(row.line_id,parsedPayload,row.binding_json);
    const hasLocalRule=Boolean(ownedBind&&'rule_snapshot' in ownedBind);
    preparedRows.push({row,parsedPayload,ownedBind,hasLocalRule});
    if(!hasLocalRule){
     const basic=isRecordRuleFailure(parsedPayload,undefined);
     if(basic.isFail)needCenterEvalIds.push(String(parsedPayload.record_id));
    }
   }
   if(!preparedRows.length){
    if(rows.length<50){
     if(!wrapped){
      wrapped=true;
      cursorRowId=0;
      upperRowIdBound=startCursor;
      continue;
     }
     break;
    }
    continue;
   }
   let centerEvalMap=null;
   let centerEvalError=null;
   if(needCenterEvalIds.length>0){
    try{
     centerEvalMap=await this.fetchCenterEvaluationsForImages(needCenterEvalIds);
    }catch(err){
     if(err&&err.abortBatch===true)throw err;
     centerEvalError=err;
    }
   }
   for(const {row,parsedPayload,ownedBind,hasLocalRule} of preparedRows){
    if(this.stopped)break;
    ownedProcessed++;
    lastProcessedRowId=Number(row._rowid||lastProcessedRowId);
    if(typeof this.onBeforePlatformRequest==='function')await this.onBeforePlatformRequest('/evidence');
    try{
     let ruleSnapshot;
     if(hasLocalRule){
      ruleSnapshot=ownedBind.rule_snapshot;
     }else{
      const basic=isRecordRuleFailure(parsedPayload,undefined);
      if(!basic.isFail){
       this.db.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=0,updated_at=EXCLUDED.updated_at').run(row.id,'SKIPPED',basic.reason,new Date().toISOString());
       continue;
      }
      if(centerEvalError)throw centerEvalError;
      const evItem=centerEvalMap?centerEvalMap.get(String(parsedPayload.record_id)):null;
      if(!evItem||!evItem.found){
       const waitErr=new Error('MISSING_LINE_BINDING_EVALUATION_PENDING');
       waitErr.retryable=true;
       throw waitErr;
      }
      if(evItem.quality_result==='PASS'){
       this.db.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=0,updated_at=EXCLUDED.updated_at').run(row.id,'SKIPPED','CENTER_PASS_RECORD_SKIPPED',new Date().toISOString());
       continue;
      }
      if(evItem.quality_result!=='FAIL'){
       this.db.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=0,updated_at=EXCLUDED.updated_at').run(row.id,'SKIPPED','CENTER_NOT_EVALUATED_SKIPPED',new Date().toISOString());
       continue;
      }
      ruleSnapshot=undefined;
     }
     const res=await syncRecordEvidence({baseUrl:this.config.baseUrl,platformUrl:this.config.platformUrl,platformToken:token,deviceId:this.config.deviceId,environment:parsedPayload.data_environment||this.config.environment,vendorHeaders:headers,imageHeaders:this.config.imageHeaders||{},record:parsedPayload,vendorRow:JSON.parse(row.source_json),ruleSnapshot,timeoutMs:Math.min(this.config.platformTimeoutMs||6000,6000),imageBaseUrl:this.config.imageBaseUrl,allowedImageHosts:this.config.allowedImageHosts,beforePlatformUpload:typeof this.onBeforePlatformRequest==='function'?()=>this.onBeforePlatformRequest('/evidence'):null});
     this.db.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=0,updated_at=EXCLUDED.updated_at').run(row.id,res.status,res.reason||res.evidence_id||null,new Date().toISOString());
    }catch(e){
     if(e&&e.abortBatch===true)throw e;
     const state=e&&e.retryable===false?'FAILED':'RETRYABLE';
     const nextRetry=state==='RETRYABLE'?Date.now()+30000:0;
     this.db.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=EXCLUDED.next_retry_ms,updated_at=EXCLUDED.updated_at').run(row.id,state,String(e?.message||'IMAGE_SYNC_ERROR').slice(0,200),nextRetry,new Date().toISOString());
    }
   }
   if(rows.length<50&&ownedProcessed<maxOwnedItems){
    if(!wrapped){
     wrapped=true;
     cursorRowId=0;
     upperRowIdBound=startCursor;
     continue;
    }
    break;
   }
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

  const scheduleNext=()=>{
   if(this.stopped)return;
   this.timer=setTimeout(runTick,pollEvery);
  };
  const runTick=async()=>{
   if(this.stopped)return;
   this.runningTick=(async()=>{
    try{
     const res=await this.pollOnce(Date.now(),{backgroundImages:true});
     if(onTick)await onTick(res);
    }catch(err){
     if(onError)await onError(err);
    }finally{
     this.runningTick=null;
     scheduleNext();
    }
   })();
   await this.runningTick;
  };

  this.heartbeatTimer=setInterval(()=>{
   if(!this.stopped&&!this.heartbeatInFlight){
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

module.exports={AutoCollector,sampleMillis};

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
  collector.start({
   onTick:summary=>console.log(JSON.stringify({event:'ODM04_AUTO_POLLED',at:new Date().toISOString(),...summary})),
   onError:e=>console.error(JSON.stringify({event:'ODM04_AUTO_RETRYABLE_ERROR',at:new Date().toISOString(),code:e.code||e.message,queue_retained:true})),
  });
 }
}
