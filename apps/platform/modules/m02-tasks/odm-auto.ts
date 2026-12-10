import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {transaction,lock} from '../../infrastructure/db';
import {digest} from '../../infrastructure/canonical';
import {object,idField,requireValue} from '../../infrastructure/errors';
import {validate} from '../../infrastructure/schema';
import {IdentityApi,deviceScope,type Context} from '../m00-identity/api';
import {CatalogApi} from '../m01-catalog/api';
import {RuleApi,unapproved} from '../m03-rules/api';
import {TaskApi} from './api';
import {parseTaskBarcode} from './task-labels';
import {pendingSpecSql} from './spec-rule';

/**
 * M02 / ODM04: Automated ODM order (`lineId`) encounter binding for time-window polling.
 * Resolves or auto-creates work order / spool / inspection task when a worker scans or types
 * a `lineId` on the equipment UI, transitions running tasks cleanly on `lineId` change,
 * and records `odm_order_binding` + `binding_ack` idempotently.
 */
export class OdmAutoBinding {
 constructor(
  private tasks:TaskApi,
  private identity:IdentityApi,
  private catalog:CatalogApi,
  private rules:RuleApi,
 ){}

 private async insertAck(
  db:PoolClient,
  factory:string,
  deviceId:string,
  connectionId:string,
  bindingId:string,
  bindingVersion:string,
  snapshotHash:string,
  captureSessionId:string,
  effectiveIso:string,
 ){
  const ackPayload={
   schema_version:'1.0',
   ack_id:randomUUID(),
   connection_id:connectionId,
   binding_id:bindingId,
   binding_version:String(bindingVersion),
   snapshot_hash:snapshotHash,
   result:'APPLIED',
   effective_at:effectiveIso,
   capture_session_id:captureSessionId,
   first_capture_sequence:'1',
   reason_code:null,
  };
  validate('AssignmentAck',ackPayload);
  const hash=digest(ackPayload);
  await db.query(
   `INSERT INTO m02.binding_ack(id,factory_id,device_id,binding_id,payload_hash,payload,result,capture_session_id,first_capture_sequence,effective_at)
    VALUES($1,$2,$3,$4,$5,$6,'APPLIED',$7,1,$8)`,
   [ackPayload.ack_id,factory,deviceId,bindingId,hash,JSON.stringify(ackPayload),captureSessionId,effectiveIso]
  );
 }

 private async resolveDefaults(db:PoolClient,factory:string,device:any){
  let specId:string|null=null;
  let recipeVersionId:string|null=null;
  const prof=(await db.query(
   'SELECT * FROM m02.discovery_profile WHERE factory_id=$1 AND device_id=$2',
   [factory,device.id]
  )).rows[0];
  if(prof?.specification_id){
   try{
    const s=await this.catalog.getSpecification(factory,prof.specification_id,db);
    if(s.enabled&&await this.catalog.applicable(s.id,device.process_id,device.metric_code,db)){
     specId=s.id;
     if(prof.recipe_version_id){
      try{
       await this.rules.getSnapshot(factory,prof.recipe_version_id,device.metric_code,device.data_environment,db,s.id);
       recipeVersionId=prof.recipe_version_id;
      }catch{recipeVersionId=null;}
     }
    }
   }catch{specId=null;}
  }
  if(!specId){
   const specRow=(await db.query(
    `SELECT s.id
     FROM m01.specification_applicability a
     JOIN m01.product_specification s ON s.id=a.specification_id
     WHERE s.factory_id=$1 AND s.enabled=true AND a.process_id=$2 AND a.metric_code=$3
     ORDER BY (s.id='SP110-800') DESC,(s.id='SP035-400') DESC,s.created_at ASC,s.id ASC
     LIMIT 1`,
    [factory,device.process_id,device.metric_code]
   )).rows[0];
   requireValue(specRow?.id,'SPEC_REQUIRED','当前设备工序暂无可用线缆规格，请先启用至少一个适用规格',422);
   specId=specRow.id as string;
  }
  if(!recipeVersionId){
   const recRow=(await db.query(
    `SELECT r.id
     FROM m03.recipe_version r
     JOIN m03.recipe_metadata m ON m.recipe_version_id=r.id
     JOIN m03.recipe_state s ON s.recipe_version_id=r.id
     WHERE r.factory_id=$1 AND r.metric_code=$2 AND s.enabled=true
       AND (cardinality(m.specification_ids)=0 OR $3=ANY(m.specification_ids))
       AND (($4='SIMULATED' AND r.approval_state IN ('APPROVED','TEST_ONLY')) OR r.approval_state='APPROVED')
     ORDER BY (r.approval_state='APPROVED') DESC,(r.id IN ('JX-V1.0','DG-V1.0')) DESC,m.version_number DESC,r.created_at DESC
     LIMIT 1`,
    [factory,device.metric_code,specId,device.data_environment]
   )).rows[0];
   recipeVersionId=(recRow?.id as string)||null;
  }
  const ruleSnapshot=recipeVersionId
   ?await this.rules.getSnapshot(factory,recipeVersionId,device.metric_code,device.data_environment,db,specId)
   :structuredClone(unapproved);
  return {specId,recipeVersionId,ruleSnapshot};
 }

 private async resolveRecipe(db:PoolClient,factory:string,device:any,specId:string){
  return this.rules.resolveForSpecification(factory,device.metric_code,device.data_environment,specId,db);
 }

 private parseCableModelNumbers(modelText:string|null|undefined):{voltageKv:number|null;areaMm2:number|null;cores:number|null}{
  if(!modelText||typeof modelText!=='string')return {voltageKv:null,areaMm2:null,cores:null};
  // Matches e.g. "YJLW03-64/110kV-1*800", "YJV22-26/35kV-3×400", "110kV 800mm²", "66kV-1x630"
  const vm=/(?:\/|^|\D)(35|66|110|220)\s*kV/i.exec(modelText);
  const voltageKv=vm?Number(vm[1]):null;
  const cm=/(?:[-_\s])([13])\s*[*×xX]\s*(\d{2,4})(?:\D|$)/.exec(modelText);
  if(cm)return {voltageKv,cores:Number(cm[1]),areaMm2:Number(cm[2])};
  const am=/(\d{2,4})\s*(?:mm2|mm²|平方)/i.exec(modelText);
  return {voltageKv,cores:1,areaMm2:am?Number(am[1]):null};
 }

 private async resolveIncomingDispatch(db:PoolClient,factory:string,device:any,lineId:string){
  let row:any=null;
  try{
   const hasTable=(await db.query("SELECT to_regclass('ext_read.incoming_dispatch_order') AS reg")).rows[0]?.reg;
   if(!hasTable)return null;
   row=(await db.query('SELECT * FROM ext_read.incoming_dispatch_order WHERE line_id=$1',[lineId])).rows[0];
  }catch{return null;}
  if(!row)return null;

  let specId:string|null=null;
  // TASKNO02: when no specification is matched, keep the plain fact why, so the page can tell the
  // person what the customer sent and what is missing (not only "pending").
  let unmatched:Record<string,unknown>|null=null;
  const rawSpecCode=typeof row.specification_code==='string'?row.specification_code.trim():'';
  if(rawSpecCode){
   const byCode=(await db.query(
    `SELECT s.id FROM m01.product_specification s
     JOIN m01.specification_applicability a ON a.specification_id=s.id
     WHERE s.factory_id=$1 AND s.enabled=true AND a.process_id=$2 AND a.metric_code=$3
       AND (lower(s.id)=lower($4) OR lower(s.code)=lower($4) OR lower(COALESCE(s.source_metadata->>'customerCode',''))=lower($4))
     LIMIT 1`,
    [factory,device.process_id,device.metric_code,rawSpecCode]
   )).rows[0];
   if(byCode)specId=byCode.id;
   else{
    const known=(await db.query(
     `SELECT s.enabled FROM m01.product_specification s
      WHERE s.factory_id=$1 AND (lower(s.id)=lower($2) OR lower(s.code)=lower($2) OR lower(COALESCE(s.source_metadata->>'customerCode',''))=lower($2))
      ORDER BY s.enabled DESC LIMIT 1`,
     [factory,rawSpecCode]
    )).rows[0];
    unmatched={detail_code:!known?'SPEC_CODE_UNKNOWN':!known.enabled?'SPEC_DISABLED':'SPEC_NOT_APPLICABLE',specification_code:rawSpecCode.slice(0,128)};
   }
  }

  const parsed=this.parseCableModelNumbers(row.cable_model);
  const vKv=row.voltage_kv!==null&&row.voltage_kv!==undefined?Number(row.voltage_kv):parsed.voltageKv;
  const areaMm2=row.conductor_area_mm2!==null&&row.conductor_area_mm2!==undefined?Number(row.conductor_area_mm2):parsed.areaMm2;
  const cores=row.core_count!==null&&row.core_count!==undefined?Number(row.core_count):(parsed.cores||1);

  // TASKNO01: only match an existing enabled specification applicable to this device process/metric.
  // Never enable a disabled specification or invent a new one from the cable model text: a wrong
  // specification would silently freeze the wrong limits. Unmatched orders stay "specification pending".
  if(!specId&&vKv&&areaMm2&&Number.isFinite(vKv)&&Number.isFinite(areaMm2)){
   const byDims=(await db.query(
    `SELECT s.id,s.code FROM m01.product_specification s
     JOIN m01.specification_applicability a ON a.specification_id=s.id
     WHERE s.factory_id=$1 AND s.enabled=true AND a.process_id=$2 AND a.metric_code=$3
       AND s.voltage_kv=$4 AND s.conductor_area_mm2=$5 AND s.core_count=$6
     ORDER BY s.created_at ASC,s.id ASC LIMIT 6`,
    [factory,device.process_id,device.metric_code,vKv,areaMm2,cores||1]
   )).rows;
   // Ambiguous dimension matches are not guessed.
   if(byDims.length===1){specId=byDims[0].id;unmatched=null;}
   else if(!unmatched){
    const size={voltage_kv:vKv,conductor_area_mm2:areaMm2,core_count:cores||1};
    unmatched=byDims.length?{detail_code:'MODEL_AMBIGUOUS',...size,candidates:byDims.map((r:any)=>r.code as string)}:{detail_code:'MODEL_NO_MATCH',...size};
   }
  }
  if(!specId&&!unmatched)unmatched={detail_code:'SPEC_INFO_MISSING'};

  const workOrderCode=String(row.work_order_code||lineId).trim().slice(0,128);
  const spoolCode=row.spool_code&&String(row.spool_code).trim()?String(row.spool_code).trim().slice(0,128):lineId;
  const plannedLength=row.planned_length_m!==null&&row.planned_length_m!==undefined&&Number(row.planned_length_m)>0
   ?String(Number(row.planned_length_m))
   :null;

  return {specId,workOrderCode,spoolCode,plannedLength,unmatched:specId?null:unmatched};
 }

 private async createAutoTask(db:PoolClient,ctx:Context,device:any,lineId:string){
  const factory=ctx.actor.factory;
  const dispatch=await this.resolveIncomingDispatch(db,factory,device,lineId);
  const defaults=await this.resolveDefaults(db,factory,device);
  // TASKNO01: the task number (lineId) must resolve to a specification through the customer dispatch
  // table before any PASS/FAIL verdict. Otherwise the device default specification is kept only as a
  // structural placeholder and the frozen rule is UNAPPROVED, so every record stays NOT_EVALUATED.
  const specMatched=Boolean(dispatch?.specId);
  const specId=specMatched?dispatch!.specId!:defaults.specId;
  let recipeVersionId:string|null=null;
  let ruleSnapshot:any=structuredClone(unapproved);
  if(specMatched){
   const resolved=specId===defaults.specId&&defaults.recipeVersionId
    ?{recipeVersionId:defaults.recipeVersionId,ruleSnapshot:defaults.ruleSnapshot}
    :await this.resolveRecipe(db,factory,device,specId);
   recipeVersionId=resolved.recipeVersionId;
   ruleSnapshot=resolved.ruleSnapshot;
  }
  const specificationPending:Record<string,unknown>|null=specMatched?null:{
   reason_code:dispatch?'DISPATCH_SPEC_UNMATCHED':'DISPATCH_NOT_FOUND',
   message:dispatch?'客户下发的任务单没有匹配到可用规格':'客户系统里没有查到这个任务单号',
   ...(dispatch?dispatch.unmatched||{detail_code:'SPEC_INFO_MISSING'}:{detail_code:'TASK_ORDER_NOT_FOUND'}),
  };
  // Whether this call put the stand-in specification into the work order (shown as "pending" there
  // and taken out again once a person confirms the real one).
  let orderSpecificationAdded=false;
  const spec=await this.catalog.getSpecification(factory,specId,db);
  const targetOrderCode=dispatch?.workOrderCode||lineId;
  const targetSpoolCode=dispatch?.spoolCode||lineId;
  const plannedLengthM=dispatch?.plannedLength||null;

  // Reuse an existing master spool if its spool_code matches targetSpoolCode with compatible spec and environment.
  let spool=(await db.query(
   `SELECT s.*,w.external_code
    FROM m02.cable_spool s
    JOIN m02.work_order w ON w.id=s.work_order_id
    WHERE s.factory_id=$1 AND s.spool_code=$2 AND s.canonical_spool_id IS NULL AND s.specification_id=$3
      AND NOT EXISTS (
        SELECT 1 FROM m02.inspection_task t
        WHERE t.factory_id=$1 AND (t.spool_id=s.id OR t.spool_id IN (SELECT id FROM m02.cable_spool WHERE canonical_spool_id=s.id))
          AND t.data_environment<>$4
      )
    ORDER BY (w.external_code=$5) DESC,s.created_at DESC LIMIT 1`,
   [factory,targetSpoolCode,specId,device.data_environment,targetOrderCode]
  )).rows[0];

  let workOrderId:string;
  let externalCode:string;
  if(spool){
   workOrderId=spool.work_order_id;
   externalCode=spool.external_code;
  }else{
   let wo=(await db.query(
    `SELECT * FROM m02.work_order WHERE factory_id=$1 AND external_code=$2 ORDER BY (source_system='PLATFORM') DESC,created_at DESC LIMIT 1 FOR UPDATE`,
    [factory,targetOrderCode]
   )).rows[0];
   const addOrderSpecification=async()=>{
    if(wo.specification_ids.includes(specId))return;
    wo=(await db.query(
     `UPDATE m02.work_order SET specification_ids=array_append(specification_ids,$2) WHERE id=$1 RETURNING *`,
     [wo.id,specId]
    )).rows[0];
    orderSpecificationAdded=true;
   };
   if(!wo){
    wo=(await db.query(
     `INSERT INTO m02.work_order(id,factory_id,source_system,external_code,specification_id,specification_ids)
      VALUES($1,$2,'DEVICE_DISCOVERY',$3,$4,$5) RETURNING *`,
     [randomUUID(),factory,targetOrderCode,specId,[specId]]
    )).rows[0];
    orderSpecificationAdded=true;
   }
   workOrderId=wo.id;
   externalCode=wo.external_code;

   const existingSpool=(await db.query(
    `SELECT * FROM m02.cable_spool WHERE factory_id=$1 AND work_order_id=$2 AND spool_code=$3 FOR UPDATE`,
    [factory,workOrderId,targetSpoolCode]
   )).rows[0];
   if(existingSpool&&!existingSpool.canonical_spool_id){
    const mixed=(await db.query(
     `SELECT 1 FROM m02.inspection_task WHERE factory_id=$1 AND spool_id=$2 AND data_environment<>$3 LIMIT 1`,
     [factory,existingSpool.id,device.data_environment]
    )).rowCount;
    if(!mixed&&existingSpool.specification_id===specId)spool=existingSpool;
    else if(!mixed){
     // TASKNO02: the same task number on another device is the same cable, so both tasks share the
     // cable record even when one of them still waits for its specification. A matched
     // specification replaces a stand-in on the cable; a confirmed one is never overwritten.
     const sameOrder=(await db.query(
      `SELECT 1 FROM m02.odm_order_binding o JOIN m02.inspection_task t ON t.id=o.task_id
       WHERE o.factory_id=$1 AND o.line_id=$2 AND t.spool_id=$3 LIMIT 1`,
      [factory,lineId,existingSpool.id]
     )).rowCount;
     if(sameOrder){
      const standIn=(await db.query(
       `SELECT NOT EXISTS(SELECT 1 FROM m02.inspection_task t WHERE t.factory_id=$1 AND t.spool_id=$2 AND NOT ${pendingSpecSql('t')}) AS only_pending`,
       [factory,existingSpool.id]
      )).rows[0].only_pending;
      if(specMatched&&standIn){
       await addOrderSpecification();
       spool=(await db.query('UPDATE m02.cable_spool SET specification_id=$2,version=version+1 WHERE id=$1 RETURNING *',[existingSpool.id,specId])).rows[0];
      }else spool=existingSpool;
     }
    }
   }
   if(!spool){
    await addOrderSpecification();
    const candidateCode=existingSpool?`${targetSpoolCode.slice(0,108)}-${device.id}`.slice(0,128):targetSpoolCode;
    spool=(await db.query(
     `INSERT INTO m02.cable_spool(id,factory_id,work_order_id,spool_code,specification_id)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(factory_id,work_order_id,spool_code) DO UPDATE SET spool_code=EXCLUDED.spool_code
      RETURNING *`,
     [randomUUID(),factory,workOrderId,candidateCode,specId]
    )).rows[0];
   }
   await db.query(
    `INSERT INTO m02.material_identity(factory_id,data_environment,material_ref,spool_id)
     VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [factory,device.data_environment,lineId,spool.id]
   );
  }

  const taskId=randomUUID();
  const code=await this.tasks.nextCode(db,factory);
  const contextSnapshot={
   device,
   specification:spec,
   spool_code:spool.spool_code,
   canonical_spool_id:null,
   external_code:externalCode,
   odm_auto_discovered:true,
   odm_line_id:lineId,
   specification_pending:specificationPending?{...specificationPending,order_specification_added:orderSpecificationAdded}:null,
  };
  const inserted=(await db.query(
   `INSERT INTO m02.inspection_task(
      id,factory_id,task_code,work_order_id,spool_id,device_id,process_id,specification_id,
      metric_code,recipe_version_id,planned_length_m,data_environment,state,creation_source,rule_snapshot,context_snapshot
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'CREATED','AUTO',$13,$14) RETURNING *`,
   [
    taskId,factory,code,workOrderId,spool.id,device.id,device.process_id,specId,
    device.metric_code,recipeVersionId,plannedLengthM,device.data_environment,JSON.stringify(ruleSnapshot),JSON.stringify(contextSnapshot)
   ]
  )).rows[0];
  await db.query(
   `INSERT INTO m02.task_transition(id,task_id,from_state,to_state,actor_id,request_id,reason,task_version)
    VALUES($1,$2,NULL,'CREATED',$3,$4,$5,1)`,
   [randomUUID(),taskId,ctx.actor.id,ctx.requestId,specMatched?'按任务单号匹配派工规格自动建任务':'按任务单号自动建任务（规格待确认，不出判定）']
  );
  await this.identity.audit(ctx,'TASK_CREATED','TASK',taskId,{creation_source:'AUTO',line_id:lineId,dispatch_matched:Boolean(dispatch),specification_matched:specMatched},db);
  return inserted;
 }

 async bind(ctx:Context,deviceId:string,b:any){
  deviceScope(ctx.actor,deviceId);
  object(b,['connection_id','line_id'],['first_sample_time','last_sample_time','capture_session_id']);
  idField(b.connection_id);
  requireValue(
   typeof b.line_id==='string'&&b.line_id.trim().length>=1&&b.line_id.trim().length<=128&&!/[\x00-\x1f\x7f]/.test(b.line_id),
   'INVALID_INPUT',
   '设备订单号（lineId）长度须为1～128字符'
  );
  const lineId=b.line_id.trim();
  const nowIso=new Date().toISOString();
  const firstSampleTime=b.first_sample_time??nowIso;
  const lastSampleTime=b.last_sample_time??firstSampleTime;
  validate('Timestamp',firstSampleTime);
  validate('Timestamp',lastSampleTime);
  requireValue(Date.parse(firstSampleTime)<=Date.parse(lastSampleTime),'INVALID_INPUT','采样起止时间顺序不合法');
  if(b.capture_session_id!==undefined&&b.capture_session_id!==null)validate('Id',b.capture_session_id);

  const device=await this.catalog.getDevice(ctx.actor.factory,deviceId);
  requireValue(device.enabled,'DEVICE_DISABLED','设备已停用',403);
  requireValue(
   ['SHIELD_OVERLAP_RATE','WIRE_GAP'].includes(device.metric_code),
   'ODM_DEVICE_UNSUPPORTED',
   '仅搭盖率或铜丝间隙设备支持ODM单号自动绑定',
   422
  );
  requireValue(device.data_environment===ctx.actor.environment,'SOURCE_NOT_ALLOWED','设备来源环境与凭据不一致',403);

  return transaction(async db=>{
   const factory=ctx.actor.factory;
   await lock(db,'production:'+factory);
   await lock(db,'device-task:'+deviceId);

   // 1. Idempotent lookup if (factory, deviceId, lineId) was already bound earlier.
   const existing=(await db.query(
    `SELECT o.line_id,o.task_id,o.binding_id,
            t.task_code,t.work_order_id,t.spool_id,t.state,t.started_at,t.ended_at,t.recipe_version_id,t.rule_snapshot,t.data_environment,t.metric_code,
            b.binding_version::text AS binding_version,b.snapshot_hash,b.assignment,
            s.spool_code,w.external_code
     FROM m02.odm_order_binding o
     JOIN m02.inspection_task t ON t.id=o.task_id
     JOIN m02.task_device_binding b ON b.id=o.binding_id
     JOIN m02.cable_spool s ON s.id=t.spool_id
     JOIN m02.work_order w ON w.id=t.work_order_id
     WHERE o.factory_id=$1 AND o.device_id=$2 AND o.line_id=$3
     FOR UPDATE OF t`,
    [factory,deviceId,lineId]
   )).rows[0];

   if(existing){
    const ack=(await db.query(
     `SELECT capture_session_id,effective_at
      FROM m02.binding_ack
      WHERE factory_id=$1 AND device_id=$2 AND binding_id=$3 AND result='APPLIED'
      ORDER BY first_capture_sequence DESC,recorded_at DESC LIMIT 1`,
     [factory,deviceId,existing.binding_id]
    )).rows[0];
    const captureSessionId=ack?.capture_session_id||b.capture_session_id||('odm-auto-'+existing.binding_id.replaceAll('-','').slice(0,20));
    const effectiveMs=Math.min(Date.now(),Date.parse(firstSampleTime),ack?.effective_at?Date.parse(ack.effective_at):Infinity);
    const effectiveIso=new Date(effectiveMs).toISOString();

    if(!existing.started_at||Date.parse(existing.started_at)>Date.parse(firstSampleTime)){
     await db.query('UPDATE m02.inspection_task SET started_at=LEAST(COALESCE(started_at,$2::timestamptz),$2::timestamptz) WHERE id=$1',[existing.task_id,firstSampleTime]);
    }
    if(existing.ended_at&&Date.parse(lastSampleTime)>Date.parse(existing.ended_at)){
     await db.query('UPDATE m02.inspection_task SET ended_at=GREATEST(ended_at,$2::timestamptz) WHERE id=$1',[existing.task_id,lastSampleTime]);
    }
    if(!ack||Date.parse(ack.effective_at)>Date.parse(firstSampleTime)){
     await this.insertAck(db,factory,deviceId,b.connection_id,existing.binding_id,existing.binding_version,existing.snapshot_hash,captureSessionId,effectiveIso);
    }
    const maxSeq=(await db.query(
     'SELECT COALESCE(MAX(capture_sequence),0)::text AS n FROM m04.measurement_record WHERE factory_id=$1 AND device_id=$2 AND capture_session_id=$3',
     [factory,deviceId,captureSessionId]
    )).rows[0].n;
    return {
     reused:true,
     device_id:deviceId,
     line_id:lineId,
     data_environment:existing.data_environment,
     metric_code:existing.metric_code,
     task_id:existing.task_id,
     task_code:existing.task_code,
     work_order_id:existing.work_order_id,
     external_code:existing.external_code,
     spool_id:existing.spool_id,
     spool_code:existing.spool_code,
     binding_id:existing.binding_id,
     binding_version:String(existing.binding_version),
     snapshot_hash:existing.snapshot_hash,
     recipe_version_id:existing.recipe_version_id,
     method_id:existing.rule_snapshot?.method_id??null,
     rule_snapshot:existing.rule_snapshot,
     capture_session_id:captureSessionId,
     effective_at:effectiveIso,
     next_capture_sequence:(BigInt(maxSeq)+1n).toString(),
     ended_task_id:null,
    };
   }

   // 2. New (factory, deviceId, lineId): inspect currently running task on this device.
   let parsedBarcode:{id:string;revision:string}|null=null;
   try{parsedBarcode=parseTaskBarcode(lineId);}catch{parsedBarcode=null;}

   const running=(await db.query(
    `SELECT t.*,s.spool_code,w.external_code,
            EXISTS(SELECT 1 FROM m02.odm_order_binding o WHERE o.task_id=t.id) AS has_odm_binding
     FROM m02.inspection_task t
     JOIN m02.cable_spool s ON s.id=t.spool_id
     JOIN m02.work_order w ON w.id=t.work_order_id
     WHERE t.factory_id=$1 AND t.device_id=$2 AND t.state='RUNNING' AND t.acquisition_source_task_id IS NULL
     FOR UPDATE OF t`,
    [factory,deviceId]
   )).rows[0];

   let targetTask:any=null;
   let endedTaskId:string|null=null;

   if(running){
    const matchesRunning=!running.has_odm_binding&&(
     running.spool_code===lineId||
     running.task_code===lineId||
     running.external_code===lineId||
     (parsedBarcode!==null&&parsedBarcode.id===running.id)
    );
    if(matchesRunning){
     targetTask=running;
    }else{
     const ended=await this.tasks.transitionInTransaction(
      ctx,
      running.id,
      'end',
      {reason:`设备切换新生产单号（${lineId}）自动收尾`},
      String(running.version),
      db
     );
     await db.query(
      `UPDATE m02.inspection_task
       SET ended_at=GREATEST(ended_at,started_at,COALESCE((SELECT MAX(sample_time) FROM m04.measurement_record WHERE factory_id=$2 AND task_id=$1),ended_at))
       WHERE id=$1`,
      [ended.id,factory]
     );
     endedTaskId=ended.id;
    }
   }

   // 3. Resolve target task from barcode, pre-created CREATED task, or automatic discovery creation.
   if(!targetTask&&parsedBarcode){
    const bt=(await db.query(
     'SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND id=$2 FOR UPDATE',
     [factory,parsedBarcode.id]
    )).rows[0];
    if(bt&&bt.device_id===deviceId&&bt.data_environment===device.data_environment&&bt.state!=='CANCELLED'){
     const boundCount=(await db.query('SELECT 1 FROM m02.odm_order_binding WHERE task_id=$1',[bt.id])).rowCount;
     targetTask=bt.state==='CREATED'&&!boundCount
      ?bt
      :await this.tasks.repeatScanInTransaction(ctx,bt,db);
    }
   }

   if(!targetTask){
    const preCreated=(await db.query(
     `SELECT t.*
      FROM m02.inspection_task t
      JOIN m02.cable_spool s ON s.id=t.spool_id
      JOIN m02.work_order w ON w.id=t.work_order_id
      JOIN m01.product_specification p ON p.id=t.specification_id
      WHERE t.factory_id=$1 AND t.device_id=$2 AND t.state='CREATED'
        AND t.data_environment=$3 AND p.enabled=true
        AND NOT EXISTS (SELECT 1 FROM m02.odm_order_binding o WHERE o.task_id=t.id)
        AND (s.spool_code=$4 OR t.task_code=$4 OR w.external_code=$4)
      ORDER BY (s.spool_code=$4) DESC,(t.task_code=$4) DESC,t.created_at ASC
      LIMIT 1
      FOR UPDATE OF t`,
     [factory,deviceId,device.data_environment,lineId]
    )).rows[0];
    if(preCreated)targetTask=preCreated;
   }

   if(!targetTask){
    targetTask=await this.createAutoTask(db,ctx,device,lineId);
   }

   if(targetTask.state==='CREATED'){
    targetTask=await this.tasks.transitionInTransaction(ctx,targetTask.id,'start',{},String(targetTask.version),db);
   }

   const effectiveIso=new Date(Math.min(Date.now(),Date.parse(firstSampleTime))).toISOString();
   await db.query('UPDATE m02.inspection_task SET started_at=LEAST(started_at,$2::timestamptz) WHERE id=$1',[targetTask.id,effectiveIso]);

   const bindingRow=(await db.query(
    'SELECT * FROM m02.task_device_binding WHERE task_id=$1 AND device_id=$2 ORDER BY binding_version DESC LIMIT 1',
    [targetTask.id,deviceId]
   )).rows[0];
   requireValue(bindingRow,'BINDING_SUPERSEDED','任务缺少有效设备绑定',409);

   await db.query(
    'INSERT INTO m02.odm_order_binding(factory_id,device_id,line_id,task_id,binding_id,metric_code) VALUES($1,$2,$3,$4,$5,$6)',
    [factory,deviceId,lineId,targetTask.id,bindingRow.id,device.metric_code]
   );

   const captureSessionId=b.capture_session_id||('odm-auto-'+bindingRow.id.replaceAll('-','').slice(0,20));
   await this.insertAck(db,factory,deviceId,b.connection_id,bindingRow.id,String(bindingRow.binding_version),bindingRow.snapshot_hash,captureSessionId,effectiveIso);

   const bc=(await this.tasks.businessContexts(ctx.actor,[targetTask.id],db))[0];
   await this.identity.audit(
    ctx,
    'ODM_ORDER_AUTO_BOUND',
    'TASK',
    targetTask.id,
    {line_id:lineId,binding_id:bindingRow.id,ended_task_id:endedTaskId},
    db
   );

   return {
    reused:false,
    device_id:deviceId,
    line_id:lineId,
    data_environment:targetTask.data_environment,
    metric_code:targetTask.metric_code,
    task_id:targetTask.id,
    task_code:targetTask.task_code,
    work_order_id:targetTask.work_order_id,
    external_code:bc?.external_code??lineId,
    spool_id:targetTask.spool_id,
    spool_code:bc?.spool_code??lineId,
    binding_id:bindingRow.id,
    binding_version:String(bindingRow.binding_version),
    snapshot_hash:bindingRow.snapshot_hash,
    recipe_version_id:targetTask.recipe_version_id,
    method_id:targetTask.rule_snapshot?.method_id??null,
    rule_snapshot:targetTask.rule_snapshot,
    capture_session_id:captureSessionId,
    effective_at:effectiveIso,
    next_capture_sequence:'1',
    ended_task_id:endedTaskId,
   };
  });
 }

 async finishIdle(ctx:Context,deviceId:string,b:any){
  deviceScope(ctx.actor,deviceId);
  object(b,['connection_id','expected_task_id'],['reason']);
  idField(b.connection_id);
  idField(b.expected_task_id);
  const reason=typeof b.reason==='string'&&b.reason.trim()?b.reason.trim().slice(0,500):'ODM轮询空闲超时自动收尾';
  return transaction(async db=>{
   const factory=ctx.actor.factory;
   await lock(db,'production:'+factory);
   await lock(db,'device-task:'+deviceId);
   const current=(await db.query(
    'SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND device_id=$2 AND id=$3 FOR UPDATE',
    [factory,deviceId,b.expected_task_id]
   )).rows[0];
   requireValue(current,'RESOURCE_NOT_FOUND','任务不存在',404);
   if(current.state!=='RUNNING'){
    return {ended:false,task_id:current.id,state:current.state,ended_task_id:null};
   }
   const ended=await this.tasks.transitionInTransaction(ctx,current.id,'end',{reason},String(current.version),db);
   await db.query(
    `UPDATE m02.inspection_task
     SET ended_at=GREATEST(ended_at,started_at,COALESCE((SELECT MAX(sample_time) FROM m04.measurement_record WHERE factory_id=$2 AND task_id=$1),ended_at))
     WHERE id=$1`,
    [ended.id,factory]
   );
   return {ended:true,task_id:ended.id,state:'ENDED',ended_task_id:ended.id};
  });
 }
}
