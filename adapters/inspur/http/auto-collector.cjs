'use strict';
// M08 automated time-window polling worker (ODM04).
// Polls vendor HTTP endpoint without a pre-fixed lineId, auto-binds encountered lineIds via M02,
// persists records durably in SQLite WAL outbox, and ingests into M04 with sliding watermark deduplication.
const fs=require('node:fs'),path=require('node:path'),{randomUUID,createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {queryAll}=require('./client.cjs');
const {validateConfig,mapRecord,schemas,dateText,dateMillis,stableId,insist}=require('./contract.cjs');
const {syncRecordEvidence}=require('./image-sync.cjs');

const MAX_INGEST_BODY_BYTES=1048576;
const canonical=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);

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
   CREATE TABLE IF NOT EXISTS set_aside_rows(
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

 /**
  * TASKNO02: one malformed vendor row must not stop the whole device. The row is kept here with the
  * reason (the original text, capped at 64 KB) and every other row of the poll flows on. The same row
  * seen again in an overlapping window only bumps its counter. Returns true when the row is new.
  */
 setAside(row,reason){
  let text;
  try{text=JSON.stringify(row)??'null';}catch{text='null';}
  const key=createHash('sha256').update(text).digest('hex'),now=new Date().toISOString();
  const known=this.db.prepare('SELECT 1 AS n FROM set_aside_rows WHERE row_key=?').get(key);
  if(known){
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

 getMeta(k){
  const r=this.db.prepare('SELECT v FROM meta WHERE k=?').get(k);
  return r?r.v:null;
 }

 setMeta(k,v){
  this.db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=EXCLUDED.v').run(k,String(v));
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
   if(e&&(e.code==='SESSION_SUPERSEDED'||e.status===409)){
    connectionId=await this.ensureSession(true);
    return await fn(connectionId);
   }
   throw e;
  }
 }

 async sendHeartbeat(){
  return this.withSession(async connectionId=>{
   const seq=BigInt(this.getMeta('heartbeat_seq')||'0')+1n;
   const activeLineId=this.getMeta('active_line_id');
   const activeRow=activeLineId?this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(activeLineId):null;
   const activeBinding=activeRow?JSON.parse(activeRow.binding_json):null;
   const clientSessionId=this.getMeta('client_session_id')||'odm-idle';
   const lastStored=this.db.prepare('SELECT payload,sample_ms FROM outbox ORDER BY rowid DESC LIMIT 1').get();
   let lastRecordId=null,lastSampleTime=null;
   if(lastStored){
    const parsed=JSON.parse(lastStored.payload);
    lastRecordId=parsed.record_id||null;
    lastSampleTime=parsed.sample_time||null;
   }
   const pendingCount=Number(this.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='PENDING'").get().n||0);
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

 async resolveLineBinding(lineId,firstSampleMs,lastSampleMs,forceRefresh=false){
  const existingRow=this.db.prepare('SELECT * FROM line_binding WHERE line_id=?').get(lineId);
  const existing=existingRow?JSON.parse(existingRow.binding_json):null;
  const activeLineId=this.getMeta('active_line_id');
  const needsRemote=
   forceRefresh||
   !existing||
   firstSampleMs<Date.parse(existing.effective_at)||
   activeLineId!==lineId;

  if(!needsRemote){
   return {binding:existing,nextSequence:Number(existingRow.next_sequence),freshLocal:false};
  }

  const remote=await this.withSession(connectionId=>
   this.platform('/devices/'+encodeURIComponent(this.config.deviceId)+'/odm-auto-bind',{
    connection_id:connectionId,
    line_id:lineId,
    first_sample_time:new Date(firstSampleMs).toISOString(),
    last_sample_time:new Date(lastSampleMs).toISOString(),
    ...(existing?.capture_session_id?{capture_session_id:existing.capture_session_id}:{}),
   })
  );

  const remoteNext=Number(remote.next_capture_sequence||'1');
  const nextSeq=Math.max(existingRow?Number(existingRow.next_sequence):1,remoteNext);
  const lastMs=Math.max(existingRow?Number(existingRow.last_sample_ms):0,lastSampleMs);
  this.db.prepare(
   `INSERT INTO line_binding(line_id,binding_json,next_sequence,last_sample_ms,updated_at)
    VALUES(?,?,?,?,?)
    ON CONFLICT(line_id) DO UPDATE SET
     binding_json=EXCLUDED.binding_json,
     next_sequence=MAX(line_binding.next_sequence,EXCLUDED.next_sequence),
     last_sample_ms=MAX(line_binding.last_sample_ms,EXCLUDED.last_sample_ms),
     updated_at=EXCLUDED.updated_at`
  ).run(lineId,JSON.stringify(remote),nextSeq,lastMs,new Date().toISOString());
  this.setMeta('active_line_id',lineId);
  this.setMeta('last_activity_ms',String(Date.now()));
  return {binding:remote,nextSequence:nextSeq,freshLocal:!existingRow};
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
  await this.ensureSession(false);

  // First flush any previously queued PENDING records from an interrupted run.
  if(Number(this.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='PENDING'").get().n||0)>0){
   await this.drain({backgroundImages});
  }

  const window=this.computeWindow(nowMs);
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

  let skippedUnlabeled=0;
  let duplicateWindowRows=0;
  let maxObservedQueryMs=window.startMs;
  const newByLine=new Map();
  // Rows set aside in this poll (new ones only; a row seen again counts as a window duplicate).
  const setAsideRows=[];
  const putAside=(row,reason)=>{
   if(this.setAside(row,reason)){
    if(setAsideRows.length<20)setAsideRows.push({id:typeof row?.id==='string'?row.id.slice(0,64):null,line_id:typeof row?.lineId==='string'?row.lineId.slice(0,64):null,reason});
   }else duplicateWindowRows++;
  };
  const rowCode=e=>/^VENDOR_[A-Z0-9_]+$/.test(e?.message||'')?e.message:'VENDOR_ROW_INVALID';

  for(const row of fetchedRows){
   // Row-level contract violations: set the row aside and keep going.
   const badRow=
    !(row&&typeof row==='object'&&!Array.isArray(row)&&typeof row.id==='string'&&row.id.length>0&&row.id.length<=128)?'VENDOR_ID_INVALID':
    !(row.lineId===null||row.lineId===undefined||(typeof row.lineId==='string'&&row.lineId.length<=128))?'VENDOR_LINE_INVALID':
    c.metric==='WIRE_GAP'&&row.dataType!==query.dataType?'VENDOR_TYPE_MISMATCH':null;
   if(badRow){putAside(row,badRow);continue;}
   const rawText=JSON.stringify(row);
   if(typeof row.createTime==='string'){
    try{maxObservedQueryMs=Math.max(maxObservedQueryMs,dateMillis(row.createTime,c.timezoneOffsetMinutes));}catch{}
   }
   const existingOutbox=this.db.prepare('SELECT source_json FROM outbox WHERE id=?').get(row.id);
   if(existingOutbox){
    // The source changed a row that was already taken over: keep the first version, set the new one aside.
    if(canonical(JSON.parse(existingOutbox.source_json))!==canonical(row))putAside(row,'VENDOR_SOURCE_CONTENT_CONFLICT');
    else duplicateWindowRows++;
    continue;
   }
   const existingSkipped=this.db.prepare('SELECT id FROM skipped_unlabeled WHERE id=?').get(row.id);
   if(existingSkipped){
    duplicateWindowRows++;
    continue;
   }
   const lineId=typeof row.lineId==='string'?row.lineId.trim():'';
   if(!lineId){
    this.db.prepare(
     'INSERT INTO skipped_unlabeled(id,create_time,source_json,reason,recorded_at) VALUES(?,?,?,?,?)'
    ).run(row.id,typeof row.createTime==='string'?row.createTime:null,rawText,'EMPTY_LINE_ID',new Date().toISOString());
    skippedUnlabeled++;
    continue;
   }
   let ms;
   try{ms=sampleMillis(row,c);}catch(e){putAside(row,rowCode(e));continue;}
   let bucket=newByLine.get(lineId);
   if(!bucket){bucket=[];newByLine.set(lineId,bucket);}
   bucket.push({row:{...row,lineId},rawText,sampleMs:ms});
  }

  // Process lineId groups in chronological order of earliest sample so task switches happen in real order.
  const orderedGroups=[...newByLine.entries()]
   .filter(([,entries])=>entries.length>0)
   .map(([lineId,entries])=>{
    entries.sort((a,b)=>a.sampleMs-b.sampleMs||String(a.row.id).localeCompare(String(b.row.id)));
    return {lineId,entries,firstMs:entries[0].sampleMs,lastMs:entries[entries.length-1].sampleMs};
   })
   .sort((a,b)=>a.firstMs-b.firstMs);

  let enqueued=0;
  const bindingsUsed=[];

  for(const group of orderedGroups){
   const {binding,nextSequence,freshLocal}=await this.resolveLineBinding(group.lineId,group.firstMs,group.lastMs);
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
   if(freshLocal&&binding.reused&&Number(binding.next_capture_sequence||'1')>1){
    const candidateIds=group.entries.map(e=>stableId(c.deviceId,e.row.id));
    remoteExisting=await this.findAlreadyStoredSourceIds(candidateIds);
   }

   this.db.exec('BEGIN IMMEDIATE');
   try{
    let seq=Math.max(
     nextSequence,
     Number(this.db.prepare('SELECT next_sequence FROM line_binding WHERE line_id=?').get(group.lineId)?.next_sequence||1)
    );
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
      capture_sequence:String(seq),
      task_id:binding.task_id,
      binding_id:binding.binding_id,
      binding_version:binding.binding_version,
      recipe_version_id:binding.recipe_version_id,
      method_id:binding.method_id??null,
      position_segment_id:null,
     };
     let measurement;
     try{measurement=mapRecord(entry.row,context,{...c,environment:binding.data_environment||c.environment});}
     catch(e){
      // Only a fault of this row is set aside (no sequence number is used up); anything else still stops the poll.
      if(!/^VENDOR_(ID|TIMESTAMP|DATE|PITCH|NUMBER)_/.test(e?.message||''))throw e;
      putAside(entry.row,rowCode(e));
      continue;
     }
     seq++;
     this.db.prepare(
      "INSERT INTO outbox(id,line_id,sample_ms,source_json,payload,state) VALUES(?,?,?,?,?,'PENDING')"
     ).run(entry.row.id,group.lineId,entry.sampleMs,entry.rawText,JSON.stringify(measurement));
     enqueued++;
    }
    this.db.prepare('UPDATE line_binding SET next_sequence=?,last_sample_ms=MAX(last_sample_ms,?),updated_at=? WHERE line_id=?')
     .run(seq,group.lastMs,new Date().toISOString(),group.lineId);
    this.db.exec('COMMIT');
   }catch(e){
    this.db.exec('ROLLBACK');
    throw e;
   }
  }

  // Advance durable watermark (keeping 1s safety lag behind open-ended nowMs, combined with overlapMs on next poll).
  const safeEndMs=c.endTime?window.endMs:Math.max(window.startMs,window.endMs-1000,maxObservedQueryMs);
  const prevWatermark=Number(this.getMeta('watermark_ms')||'0');
  if(safeEndMs>prevWatermark)this.setMeta('watermark_ms',String(safeEndMs));

  const states=await this.drain({backgroundImages});

  // Optional idle finish if configured (idleFinishMs > 0).
  let idleFinishedTaskId=null;
  if((c.idleFinishMs||0)>0&&enqueued===0){
   const activeLineId=this.getMeta('active_line_id');
   const lastActivityMs=Number(this.getMeta('last_activity_ms')||'0');
   if(activeLineId&&lastActivityMs>0&&nowMs-lastActivityMs>=c.idleFinishMs){
    const activeRow=this.db.prepare('SELECT binding_json FROM line_binding WHERE line_id=?').get(activeLineId);
    const activeBinding=activeRow?JSON.parse(activeRow.binding_json):null;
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
   fetched:fetchedRows.length,
   enqueued,
   duplicateWindowRows,
   skippedUnlabeled,
   setAside:setAsideRows.length,
   ...(setAsideRows.length?{setAsideRows}:{}),
   activeLineId:this.getMeta('active_line_id'),
   bindingsUsed,
   idleFinishedTaskId,
   states,
  };
 }

 async drain(options={}){
  for(;;){
   const candidates=this.db.prepare("SELECT * FROM outbox WHERE state='PENDING' ORDER BY rowid LIMIT 50").all();
   if(!candidates.length)break;
   const records=[],pending=[],batch={schema_version:'1.0',batch_id:randomUUID(),sent_at:new Date().toISOString(),records};
   let bytes=Buffer.byteLength(JSON.stringify(batch),'utf8');
   for(const candidate of candidates){
    const record=JSON.parse(candidate.payload),added=Buffer.byteLength(JSON.stringify(record),'utf8')+(records.length?1:0);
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
  if(options&&options.backgroundImages){this.scheduleBackgroundImageSync();}else{await this.syncPendingImages();}return this.db.prepare('SELECT state,count(*) AS count FROM outbox GROUP BY state').all();
 }

 scheduleBackgroundImageSync(){
  if(this.stopped||this.runningImageSync||this.config.syncImages===false||!this.imageSupported)return;
  this.runningImageSync=this.syncPendingImages({maxBatches:1}).catch(()=>{}).finally(()=>{this.runningImageSync=null;});
 }

 async syncPendingImages(options={}){
  if(this.config.syncImages===false||!this.imageSupported)return;
  const token=process.env[this.config.platformTokenEnv||'DEVICE_TOKEN']||this.config.platformToken;
  if(!token)return;
  let headers={};
  try{headers=this.vendorHeaders();}catch{return;}
  const nowMs=Date.now();
  const maxBatches=options.maxBatches||Infinity;
  let batchCount=0;
  while(!this.stopped&&batchCount<maxBatches){
   batchCount++;
   const rows=this.db.prepare("SELECT o.id,o.line_id,o.source_json,o.payload,lb.binding_json FROM outbox o LEFT JOIN evidence_sync e ON e.id=o.id LEFT JOIN line_binding lb ON lb.line_id=o.line_id WHERE o.state='STORED' AND (e.state IS NULL OR (e.state='RETRYABLE' AND e.next_retry_ms<=?)) ORDER BY o.rowid LIMIT 50").all(nowMs);
   if(!rows.length)break;
   for(const row of rows){
    if(this.stopped)break;
    try{
     const parsedPayload=JSON.parse(row.payload);
     if(!parsedPayload?.record_id)continue;
     let ruleSnapshot;
     if(row.binding_json){try{const b=JSON.parse(row.binding_json);if(b&&typeof b==='object'&&'rule_snapshot' in b)ruleSnapshot=b.rule_snapshot;}catch{}}
     const res=await syncRecordEvidence({baseUrl:this.config.baseUrl,platformUrl:this.config.platformUrl,platformToken:token,deviceId:this.config.deviceId,environment:parsedPayload.data_environment||this.config.environment,vendorHeaders:headers,imageHeaders:this.config.imageHeaders||{},record:parsedPayload,vendorRow:JSON.parse(row.source_json),ruleSnapshot,timeoutMs:Math.min(this.config.platformTimeoutMs||6000,6000),imageBaseUrl:this.config.imageBaseUrl,allowedImageHosts:this.config.allowedImageHosts});
     this.db.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=0,updated_at=EXCLUDED.updated_at').run(row.id,res.status,res.reason||res.evidence_id||null,new Date().toISOString());
    }catch(e){
     const state=e&&e.retryable===false?'FAILED':'RETRYABLE';
     const nextRetry=state==='RETRYABLE'?Date.now()+30000:0;
     this.db.prepare('INSERT INTO evidence_sync(id,state,detail,next_retry_ms,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,detail=EXCLUDED.detail,next_retry_ms=EXCLUDED.next_retry_ms,updated_at=EXCLUDED.updated_at').run(row.id,state,String(e?.message||'IMAGE_SYNC_ERROR').slice(0,200),nextRetry,new Date().toISOString());
    }
   }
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
    if(summary.states.some(s=>s.state==='PENDING'||s.state==='REJECTED'))process.exitCode=2;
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
