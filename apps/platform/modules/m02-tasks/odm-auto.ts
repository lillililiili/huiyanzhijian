import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {parseModelDims} from './cable-model';
import {inspectLegacyExtDispatchRow,readSimDispatchOrderState} from './sim-dispatch-own';
import {transaction,lock} from '../../infrastructure/db';
import {digest,instantMicros} from '../../infrastructure/canonical';
import {ApiError,object,idField,requireValue} from '../../infrastructure/errors';
import {validate} from '../../infrastructure/schema';
import {IdentityApi,deviceScope,type Context} from '../m00-identity/api';
import {CatalogApi} from '../m01-catalog/api';
import {RuleApi,unapproved,buildWireGapDeviceRuleSnapshot,normalizeWireGapProcessWidthMm} from '../m03-rules/api';
import {TaskApi} from './api';
import {parseTaskBarcode} from './task-labels';
import {latestTaskSampleTime,nextSourceSequence} from '../m04-measurements/storage-api';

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
  const recRow=(await db.query(
   `SELECT r.id
    FROM m03.recipe_version r
    JOIN m03.recipe_metadata m ON m.recipe_version_id=r.id
    JOIN m03.recipe_state s ON s.recipe_version_id=r.id
    WHERE r.factory_id=$1 AND r.metric_code=$2 AND s.enabled=true
      AND (cardinality(m.specification_ids)=0 OR $3=ANY(m.specification_ids))
      AND (($4='SIMULATED' AND r.approval_state IN ('APPROVED','TEST_ONLY')) OR r.approval_state='APPROVED')
    ORDER BY (r.approval_state='APPROVED') DESC,($3=ANY(m.specification_ids)) DESC,m.version_number DESC,r.created_at DESC
    LIMIT 1`,
   [factory,device.metric_code,specId,device.data_environment]
  )).rows[0];
  if(!recRow?.id)return {recipeVersionId:null as string|null,ruleSnapshot:structuredClone(unapproved) as any};
  try{
   return {recipeVersionId:recRow.id as string,ruleSnapshot:await this.rules.getSnapshot(factory,recRow.id,device.metric_code,device.data_environment,db,specId)};
  }catch{
   return {recipeVersionId:null as string|null,ruleSnapshot:structuredClone(unapproved) as any};
  }
 }

 private async resolveIncomingDispatch(db:PoolClient,factory:string,device:any,lineId:string){
  let row:any=null;
  let legacyExt:{exists:boolean;extRow:any|null;isVerifiedSimOwned:boolean;excludeFromRealErp:boolean;ownerFactoryId:string|null}={
   exists:false,extRow:null,isVerifiedSimOwned:false,excludeFromRealErp:false,ownerFactoryId:null,
  };
  try{
   legacyExt=await inspectLegacyExtDispatchRow(lineId,db);
  }catch{}

  if(device.data_environment==='REAL'){
   if(legacyExt.exists&&!legacyExt.excludeFromRealErp){
    row=legacyExt.extRow;
   }
  }else{
   // SIMULATED: genuine external ERP row takes precedence; otherwise read SIMULATED_DISPATCH_STORE or digest-verified legacy row for this factory.
   if(legacyExt.exists&&!legacyExt.isVerifiedSimOwned){
    if(!legacyExt.excludeFromRealErp){
     row=legacyExt.extRow;
    }
   }else{
    const storeState=await readSimDispatchOrderState(factory,lineId,db);
    if(storeState.state==='ACTIVE'){
     row=storeState.record;
    }else if(storeState.state==='NONE'&&legacyExt.isVerifiedSimOwned&&legacyExt.ownerFactoryId===factory){
     row=legacyExt.extRow;
    }
   }
  }
  if(!row)return null;

  let specId:string|null=null;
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
  }

  const parsed=parseModelDims(row.cable_model);
  const vKv=row.voltage_kv!==null&&row.voltage_kv!==undefined?Number(row.voltage_kv):parsed.voltageKv;
  const areaMm2=row.conductor_area_mm2!==null&&row.conductor_area_mm2!==undefined?Number(row.conductor_area_mm2):parsed.areaMm2;
  const cores=row.core_count!==null&&row.core_count!==undefined?Number(row.core_count):(parsed.cores||1);

  // TASKNO01: only match an existing enabled specification applicable to this device process/metric.
  // Never enable a disabled specification or invent a new one from the cable model text: a wrong
  // specification would silently freeze the wrong limits. Unmatched orders stay "specification pending".
  if(!specId&&vKv&&areaMm2&&Number.isFinite(vKv)&&Number.isFinite(areaMm2)){
   const byDims=(await db.query(
    `SELECT s.id FROM m01.product_specification s
     JOIN m01.specification_applicability a ON a.specification_id=s.id
     WHERE s.factory_id=$1 AND s.enabled=true AND a.process_id=$2 AND a.metric_code=$3
       AND s.voltage_kv=$4 AND s.conductor_area_mm2=$5 AND s.core_count=$6
     ORDER BY s.created_at ASC,s.id ASC LIMIT 2`,
    [factory,device.process_id,device.metric_code,vKv,areaMm2,cores||1]
   )).rows;
   // Ambiguous dimension matches are not guessed.
   if(byDims.length===1)specId=byDims[0].id;
  }

  const workOrderCode=String(row.work_order_code||lineId).trim().slice(0,128);
  const spoolCode=row.spool_code&&String(row.spool_code).trim()?String(row.spool_code).trim().slice(0,128):lineId;
  const plannedLength=row.planned_length_m!==null&&row.planned_length_m!==undefined&&Number(row.planned_length_m)>0
   ?String(Number(row.planned_length_m))
   :null;

  return {specId,workOrderCode,spoolCode,plannedLength};
 }

 private async createAutoTask(db:PoolClient,ctx:Context,device:any,lineId:string,processWidthMm:string|null=null){
  const factory=ctx.actor.factory;
  const isDeviceDrivenWireGap=device.metric_code==='WIRE_GAP';
  const dispatch=await this.resolveIncomingDispatch(db,factory,device,lineId);
  if(!dispatch&&device.metric_code==='WIRE_GAP'&&lineId==='1'){
   throw new ApiError(422,'ODM_DEFAULT_LINE_UNASSIGNED','设备上报默认固定产线号1且未匹配派工或预建任务单，请录入任务单号');
  }
  const defaults=await this.resolveDefaults(db,factory,device);
  const specMatched=Boolean(dispatch?.specId);
  const specId=specMatched?dispatch!.specId!:defaults.specId;
  let recipeVersionId:string|null=null;
  let ruleSnapshot:any=structuredClone(unapproved);
  if(isDeviceDrivenWireGap){
   recipeVersionId=null;
   ruleSnapshot=buildWireGapDeviceRuleSnapshot(device.data_environment,processWidthMm);
  }else if(specMatched){
   const resolved=specId===defaults.specId&&defaults.recipeVersionId
    ?{recipeVersionId:defaults.recipeVersionId,ruleSnapshot:defaults.ruleSnapshot}
    :await this.resolveRecipe(db,factory,device,specId);
   recipeVersionId=resolved.recipeVersionId;
   ruleSnapshot=resolved.ruleSnapshot;
  }
  const specificationPending=isDeviceDrivenWireGap||specMatched?null:{
   reason_code:dispatch?'DISPATCH_SPEC_UNMATCHED':'DISPATCH_NOT_FOUND',
   message:dispatch?'任务单号已下发，但规格未匹配到已启用规格':'未查到该任务单号的派工规格',
  };
  const spec=await this.catalog.getSpecification(factory,specId,db);
  const targetOrderCode=dispatch?.workOrderCode||lineId;
  const targetSpoolCode=dispatch?.spoolCode||lineId;
  const plannedLengthM=dispatch?.plannedLength||null;

  // Reuse an existing master spool ONLY within the exact target work order (w.external_code=$5) AND matching
  // source_system namespace so same spool_code across different work orders never cross-attaches!
  let spool=(await db.query(
   `SELECT s.*,w.external_code
    FROM m02.cable_spool s
    JOIN m02.work_order w ON w.id=s.work_order_id
    WHERE s.factory_id=$1 AND s.spool_code=$2 AND s.canonical_spool_id IS NULL AND s.specification_id=$3
      AND w.external_code=$5
      AND (($4='SIMULATED' AND w.source_system LIKE 'DEVICE_DISCOVERY_SIM%') OR ($4='REAL' AND w.source_system NOT LIKE 'DEVICE_DISCOVERY_SIM%'))
      AND NOT EXISTS (
        SELECT 1 FROM m02.inspection_task t
        WHERE t.factory_id=$1
          AND t.data_environment<>$4
          AND (
            t.work_order_id=s.work_order_id
            OR t.spool_id IN (
              SELECT cs.id
              FROM m02.cable_spool ms
              JOIN m02.cable_spool cs ON (cs.id=ms.id OR cs.canonical_spool_id=ms.id)
              WHERE ms.factory_id=$1 AND ms.work_order_id=s.work_order_id
            )
          )
      )
    ORDER BY (w.source_system='PLATFORM') DESC,s.created_at DESC LIMIT 1`,
   [factory,targetSpoolCode,specId,device.data_environment,targetOrderCode]
  )).rows[0];

  let workOrderId:string;
  let externalCode:string;
  if(spool){
   workOrderId=spool.work_order_id;
   externalCode=spool.external_code;
  }else{
   let wo=(await db.query(
    `SELECT * FROM m02.work_order
     WHERE factory_id=$1 AND external_code=$2
       AND (
         ($3='SIMULATED' AND source_system LIKE 'DEVICE_DISCOVERY_SIM%')
         OR ($3='REAL' AND source_system NOT LIKE 'DEVICE_DISCOVERY_SIM%')
       )
       AND NOT EXISTS (
         SELECT 1 FROM m02.inspection_task st
         WHERE st.factory_id=$1
           AND st.data_environment<>$3
           AND (
             st.work_order_id=m02.work_order.id
             OR st.spool_id IN (
               SELECT cs.id
               FROM m02.cable_spool ms
               JOIN m02.cable_spool cs ON (cs.id=ms.id OR cs.canonical_spool_id=ms.id)
               WHERE ms.factory_id=$1 AND ms.work_order_id=m02.work_order.id
             )
           )
       )
     ORDER BY (source_system='PLATFORM') DESC,(source_system LIKE 'DEVICE_DISCOVERY_REAL%') DESC,created_at DESC LIMIT 1 FOR UPDATE`,
    [factory,targetOrderCode,device.data_environment]
   )).rows[0];
   if(!wo){
    const usedSystems=new Set<string>(
     (await db.query(
      'SELECT source_system FROM m02.work_order WHERE factory_id=$1 AND external_code=$2',
      [factory,targetOrderCode]
     )).rows.map((r:any)=>String(r.source_system))
    );
    let targetSourceSystem:string;
    if(device.data_environment==='REAL'){
     if(!usedSystems.has('DEVICE_DISCOVERY'))targetSourceSystem='DEVICE_DISCOVERY';
     else if(!usedSystems.has('DEVICE_DISCOVERY_REAL'))targetSourceSystem='DEVICE_DISCOVERY_REAL';
     else{
      let idx=2;
      while(usedSystems.has(`DEVICE_DISCOVERY_REAL_${idx}`))idx++;
      targetSourceSystem=`DEVICE_DISCOVERY_REAL_${idx}`;
     }
    }else{
     if(!usedSystems.has('DEVICE_DISCOVERY_SIM'))targetSourceSystem='DEVICE_DISCOVERY_SIM';
     else{
      let idx=2;
      while(usedSystems.has(`DEVICE_DISCOVERY_SIM_${idx}`))idx++;
      targetSourceSystem=`DEVICE_DISCOVERY_SIM_${idx}`;
     }
    }
    wo=(await db.query(
     `INSERT INTO m02.work_order(id,factory_id,source_system,external_code,specification_id,specification_ids)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
     [randomUUID(),factory,targetSourceSystem,targetOrderCode,specId,[specId]]
    )).rows[0];
   }else if(!wo.specification_ids.includes(specId)){
    wo=(await db.query(
     `UPDATE m02.work_order SET specification_ids=array_append(specification_ids,$2) WHERE id=$1 RETURNING *`,
     [wo.id,specId]
    )).rows[0];
   }
   workOrderId=wo.id;
   externalCode=wo.external_code;

   const existingSpool=(await db.query(
    `SELECT * FROM m02.cable_spool WHERE factory_id=$1 AND work_order_id=$2 AND spool_code=$3 FOR UPDATE`,
    [factory,workOrderId,targetSpoolCode]
   )).rows[0];
   if(existingSpool&&existingSpool.specification_id===specId&&!existingSpool.canonical_spool_id){
    const mixed=(await db.query(
     `SELECT 1 FROM m02.inspection_task
      WHERE factory_id=$1
        AND (spool_id=$2 OR spool_id IN (SELECT id FROM m02.cable_spool WHERE factory_id=$1 AND canonical_spool_id=$2))
        AND data_environment<>$3
      LIMIT 1`,
     [factory,existingSpool.id,device.data_environment]
    )).rowCount;
    if(!mixed)spool=existingSpool;
   }
   if(!spool){
    let candidateCode=existingSpool?`${targetSpoolCode.slice(0,108)}-${device.id}`.slice(0,128):targetSpoolCode;
    if(existingSpool){
     const candExisting=(await db.query(
      `SELECT * FROM m02.cable_spool WHERE factory_id=$1 AND work_order_id=$2 AND spool_code=$3 FOR UPDATE`,
      [factory,workOrderId,candidateCode]
     )).rows[0];
     if(candExisting){
      if(candExisting.specification_id===specId&&!candExisting.canonical_spool_id){
       const candMixed=(await db.query(
        `SELECT 1 FROM m02.inspection_task
         WHERE factory_id=$1
           AND (spool_id=$2 OR spool_id IN (SELECT id FROM m02.cable_spool WHERE factory_id=$1 AND canonical_spool_id=$2))
           AND data_environment<>$3
         LIMIT 1`,
        [factory,candExisting.id,device.data_environment]
       )).rowCount;
       if(!candMixed)spool=candExisting;
      }
      if(!spool){
       candidateCode=`${targetSpoolCode.slice(0,96)}-${device.id.slice(0,20)}-${randomUUID().slice(0,8)}`.slice(0,128);
      }
     }
    }
    if(!spool){
     spool=(await db.query(
      `INSERT INTO m02.cable_spool(id,factory_id,work_order_id,spool_code,specification_id)
       VALUES($1,$2,$3,$4,$5)
       RETURNING *`,
      [randomUUID(),factory,workOrderId,candidateCode,specId]
     )).rows[0];
    }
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
   specification_pending:specificationPending,
   specification_source:specMatched?'DISPATCH_MATCHED':'PLACEHOLDER_UNSPECIFIED',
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
   [
    randomUUID(),
    taskId,
    ctx.actor.id,
    ctx.requestId,
    isDeviceDrivenWireGap
     ?'按设备上报任务单号自动建任务（跟随设备标准间隙判定）'
     :(specMatched?'按任务单号匹配派工规格自动建任务':'按任务单号自动建任务（规格待确认，不出判定）')
   ]
  );
  await this.identity.audit(ctx,'TASK_CREATED','TASK',taskId,{creation_source:'AUTO',line_id:lineId,dispatch_matched:Boolean(dispatch),specification_matched:specMatched},db);
  return inserted;
 }

 private async advanceSampleTime(db:PoolClient,taskId:string,last:string){
  await db.query(`INSERT INTO m02.odm_sample_progress AS p(task_id,last_sample_at) VALUES($1,$2)
   ON CONFLICT(task_id) DO UPDATE SET last_sample_at=excluded.last_sample_at
   WHERE p.last_sample_at<excluded.last_sample_at`,[taskId,last]);
 }

 async bind(ctx:Context,deviceId:string,b:any){
  deviceScope(ctx.actor,deviceId);
  object(b,['connection_id','line_id'],['first_sample_time','last_sample_time','capture_session_id','process_width_mm','allowed_running_task_ids']);
  idField(b.connection_id);
  const allowedRunningIds:Set<string>|null=Array.isArray(b.allowed_running_task_ids)
   ?new Set(b.allowed_running_task_ids.filter((x:any)=>typeof x==='string'&&x.trim()).map((x:string)=>x.trim()))
   :null;
  let processWidthMm:string|null=null;
  if(b.process_width_mm!==undefined&&b.process_width_mm!==null){
   processWidthMm=normalizeWireGapProcessWidthMm(b.process_width_mm,'mm');
   requireValue(processWidthMm!==null,'INVALID_INPUT','设备标准间隙（process_width_mm）须为大于0的合法数值');
  }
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
  requireValue(instantMicros(firstSampleTime)<=instantMicros(lastSampleTime),'INVALID_INPUT','采样起止时间顺序不合法');
  // Match M04's device clock tolerance. Never move the switch boundary to an invalid future date.
  requireValue(Date.parse(lastSampleTime)<=Date.now()+5000,'ODM_TIME_CONFLICT','采样时间超前，请核对设备时钟',409);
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
   await lock(db,`sim-dispatch:${lineId}`);
   await lock(db,'production:'+factory);
   await lock(db,'device-task:'+deviceId);

   const running=(await db.query(
    `SELECT t.*,s.spool_code,w.external_code,t.started_at::text AS started_precise,
            to_char(t.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_iso,
            EXISTS(SELECT 1 FROM m02.odm_order_binding o WHERE o.task_id=t.id) AS has_odm_binding
     FROM m02.inspection_task t
     JOIN m02.cable_spool s ON s.id=t.spool_id
     JOIN m02.work_order w ON w.id=t.work_order_id
     WHERE t.factory_id=$1 AND t.device_id=$2 AND t.state='RUNNING' AND t.acquisition_source_task_id IS NULL
     FOR UPDATE OF t`,
    [factory,deviceId]
   )).rows[0];

   // Resolve by the actual sampling interval, not by the time a batch reached the platform.
   // The same line can have multiple independent executions on this device.
   const existing=(await db.query(
    `SELECT o.line_id,o.task_id,o.binding_id,
            t.started_at<=$4::timestamptz AS started,
            t.started_at<=$5::timestamptz AS overlaps_start,
            (
              t.ended_at<$4::timestamptz
              OR (
                t.state='ENDED'
                AND t.ended_at=$4::timestamptz
                AND COALESCE((SELECT sp.last_sample_at FROM m02.odm_sample_progress sp WHERE sp.task_id=t.id), t.started_at)<$4::timestamptz
              )
            ) AS already_ended,
            t.ended_at<$5::timestamptz AS crosses_end,
            t.task_code,t.work_order_id,t.spool_id,t.state,t.started_at,t.ended_at,t.recipe_version_id,t.rule_snapshot,t.data_environment,t.metric_code,
            b.binding_version::text AS binding_version,b.snapshot_hash,b.assignment,
            s.spool_code,w.external_code
     FROM m02.odm_order_binding o
     JOIN m02.inspection_task t ON t.id=o.task_id
     JOIN m02.task_device_binding b ON b.id=o.binding_id
     JOIN m02.cable_spool s ON s.id=t.spool_id
     JOIN m02.work_order w ON w.id=t.work_order_id
     WHERE o.factory_id=$1 AND o.device_id=$2 AND o.line_id=$3 AND t.data_environment=$6
     ORDER BY (t.started_at<=$4::timestamptz AND (t.ended_at IS NULL OR t.ended_at>=$4::timestamptz)) DESC,
              b.binding_version DESC
     LIMIT 1
     FOR UPDATE OF t`,
    [factory,deviceId,lineId,firstSampleTime,lastSampleTime,device.data_environment]
   )).rows[0];

   // Same-instant A -> B -> A: if existing A is ENDED at exact timestamp T while another task B is already RUNNING at T,
   // incoming A at T is a new round after B rather than a historical sample of ended A.
   const sameInstantResumedAfterSwitch=Boolean(
    existing&&
    existing.state==='ENDED'&&
    !existing.already_ended&&
    running&&
    running.id!==existing.task_id&&
    instantMicros(firstSampleTime)>=instantMicros(running.started_iso)
   );
   const effectiveAlreadyEnded=Boolean(existing&&(existing.already_ended||sameInstantResumedAfterSwitch));

   if(existing){
    requireValue(existing.state==='RUNNING'||existing.state==='ENDED','TASK_STATE_CONFLICT','任务已取消，不能继续接收数据',409);
    requireValue(existing.started||!existing.overlaps_start,'ODM_SPLIT_REQUIRED','采样跨越两次送检，请按时间分批上报',409);
    requireValue(existing.started,'ODM_TIME_CONFLICT','采样时间早于可匹配的送检时段，请核对任务单号和采样时间',409);
    requireValue(!existing.crosses_end||effectiveAlreadyEnded,'ODM_SPLIT_REQUIRED','采样跨越两次送检，请按时间分批上报',409);
    requireValue(!effectiveAlreadyEnded||b.first_sample_time,'ODM_TIME_REQUIRED','再次送检需要提供采样时间',409);
   }
   if(existing&&!effectiveAlreadyEnded){
    const historical=existing.state==='ENDED';
    const ack=(await db.query(
     `SELECT capture_session_id,to_char(effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_at
      FROM m02.binding_ack
      WHERE factory_id=$1 AND device_id=$2 AND binding_id=$3 AND result='APPLIED'
      ORDER BY first_capture_sequence DESC,recorded_at DESC LIMIT 1`,
     [factory,deviceId,existing.binding_id]
    )).rows[0];
    requireValue(ack?.capture_session_id&&instantMicros(ack.effective_at)<=instantMicros(firstSampleTime),
     'ODM_TIME_CONFLICT','采样未落在已确认的设备绑定时段内',409);
    const captureSessionId=ack.capture_session_id;
    let effectiveRuleSnapshot=existing.rule_snapshot;
    if(
     !historical&&
     existing.metric_code==='WIRE_GAP'&&
     processWidthMm&&
     !existing.rule_snapshot?.comparison&&
     existing.rule_snapshot?.parameters?.source==='DEVICE_PROCESS_WIDTH'
    ){
     effectiveRuleSnapshot=buildWireGapDeviceRuleSnapshot(existing.data_environment,processWidthMm);
     await db.query('UPDATE m02.inspection_task SET rule_snapshot=$2 WHERE id=$1',[existing.task_id,JSON.stringify(effectiveRuleSnapshot)]);
    }
    if(!historical)await this.advanceSampleTime(db,existing.task_id,lastSampleTime);
    return {
     reused:true,
     auto_created:false,
     historical,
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
     method_id:effectiveRuleSnapshot?.method_id??null,
     rule_snapshot:effectiveRuleSnapshot,
     capture_session_id:captureSessionId,
     effective_at:ack.effective_at,
     next_capture_sequence:await nextSourceSequence(db,factory,deviceId,captureSessionId),
     ended_task_id:null,
    };
   }

   // A new line, or a new run of a closed one. Never switch backwards on late delivery.
   let parsedBarcode:{id:string;revision:string}|null=null;
   try{parsedBarcode=parseTaskBarcode(lineId);}catch{parsedBarcode=null;}

   let targetTask:any=null;
   let endedTaskId:string|null=null;
   let autoCreatedInThisCall=false;

   if(running){
    if(allowedRunningIds!==null){
     const runningOdm=(await db.query('SELECT line_id FROM m02.odm_order_binding WHERE factory_id=$1 AND task_id=$2 LIMIT 1',[factory,running.id])).rows[0];
     const isDrillTask=String(runningOdm?.line_id||running.external_code||'').trim().toUpperCase().startsWith('SIM-DRILL-');
     if(!isDrillTask&&!allowedRunningIds.has(String(running.id))){
      throw new ApiError(409,'UNCONFIRMED_RUNNING_TASK_CONFLICT','设备上存在未经确认的运行中任务，已阻止自动接管或收尾');
     }
    }
    const matchesRunning=!running.has_odm_binding&&(
     running.spool_code===lineId||
     running.task_code===lineId||
     running.external_code===lineId||
     (parsedBarcode!==null&&parsedBarcode.id===running.id)
    );
    if(matchesRunning){
     targetTask=running;
    }else{
     const latest=await latestTaskSampleTime(db,factory,running.id);
     const window=(await db.query(`SELECT
      edge,
      $2::timestamptz >= edge AS at_or_after_edge,
      $2::timestamptz > edge AS strictly_after_edge,
      $3::timestamptz >= edge AS ends_at_or_after_edge
      FROM (SELECT greatest($4::timestamptz,$5::timestamptz,
       (SELECT last_sample_at FROM m02.odm_sample_progress WHERE task_id=$1)) AS edge) bounds`,
      [running.id,firstSampleTime,lastSampleTime,running.started_precise,latest])).rows[0];
     requireValue(window.at_or_after_edge||!window.ends_at_or_after_edge,'ODM_SPLIT_REQUIRED','采样跨越换单时间，请按时间分批上报',409);
     requireValue(window.at_or_after_edge,'ODM_TIME_CONFLICT','旧采样未匹配到原送检时段，不能切换当前任务',409);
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
       SET ended_at=CASE
        WHEN $5::boolean THEN GREATEST(started_at,$2::timestamptz-interval '1 microsecond')
        ELSE GREATEST(started_at,$4::timestamptz)
       END
       WHERE id=$1 AND factory_id=$3`,
      [ended.id,firstSampleTime,factory,window.edge,Boolean(window.strictly_after_edge)]
     );
     endedTaskId=ended.id;
    }
   }else{
    const closed=await db.query(`SELECT 1 FROM m02.inspection_task t
     WHERE t.factory_id=$1 AND t.device_id=$2 AND t.state='ENDED' AND t.ended_at>$3::timestamptz
       AND t.data_environment=$4 AND t.acquisition_source_task_id IS NULL LIMIT 1`,
     [factory,deviceId,firstSampleTime,device.data_environment]);
    requireValue(!closed.rowCount,'ODM_TIME_CONFLICT','历史采样未匹配到原送检时段，不能启动新一轮任务',409);
   }

   // 3. Resolve target task from barcode, pre-created CREATED task, or automatic discovery creation.
   if(!targetTask&&existing){
    const source=await this.tasks.get(ctx.actor,existing.task_id,db);
    targetTask=await this.tasks.repeatScanInTransaction(ctx,source,db);
   }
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
    targetTask=await this.createAutoTask(db,ctx,device,lineId,processWidthMm);
    autoCreatedInThisCall=true;
   }

   if(
    targetTask.metric_code==='WIRE_GAP'&&
    processWidthMm&&
    !targetTask.recipe_version_id&&
    !targetTask.rule_snapshot?.comparison
   ){
    const filled=buildWireGapDeviceRuleSnapshot(device.data_environment,processWidthMm);
    targetTask=(await db.query('UPDATE m02.inspection_task SET rule_snapshot=$2 WHERE id=$1 RETURNING *',[targetTask.id,JSON.stringify(filled)])).rows[0];
   }
   if(targetTask.state==='CREATED'){
    targetTask=await this.tasks.transitionInTransaction(ctx,targetTask.id,'start',{},String(targetTask.version),db);
   }

   const effectiveIso=firstSampleTime;
   if(targetTask.id!==running?.id){
    await db.query('UPDATE m02.inspection_task SET started_at=$2::timestamptz WHERE id=$1',[targetTask.id,effectiveIso]);
   }

   const bindingRow=(await db.query(
    'SELECT * FROM m02.task_device_binding WHERE task_id=$1 AND device_id=$2 ORDER BY binding_version DESC LIMIT 1',
    [targetTask.id,deviceId]
   )).rows[0];
   requireValue(bindingRow,'BINDING_SUPERSEDED','任务缺少有效设备绑定',409);

   await db.query(
    'INSERT INTO m02.odm_order_binding(factory_id,device_id,line_id,task_id,binding_id,metric_code) VALUES($1,$2,$3,$4,$5,$6)',
    [factory,deviceId,lineId,targetTask.id,bindingRow.id,device.metric_code]
   );

   await this.advanceSampleTime(db,targetTask.id,lastSampleTime);
   const captureSessionId=(!existing&&b.capture_session_id)||('odm-auto-'+bindingRow.id.replaceAll('-','').slice(0,20));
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
    auto_created:autoCreatedInThisCall,
    historical:false,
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
  object(b,['connection_id','expected_task_id'],['reason','finished_at']);
  idField(b.connection_id);
  idField(b.expected_task_id);
  if(b.finished_at!==undefined&&b.finished_at!==null)validate('Timestamp',b.finished_at);
  const explicitFinishedAt=typeof b.finished_at==='string'?b.finished_at:null;
  if(explicitFinishedAt!==null){
   requireValue(Date.parse(explicitFinishedAt)<=Date.now()+5000,'ODM_TIME_CONFLICT','收尾时间超前，请核对设备时钟',409);
  }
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
   const latest=await latestTaskSampleTime(db,factory,ended.id);
   await db.query(`UPDATE m02.inspection_task SET ended_at=GREATEST(
    started_at,
    COALESCE($4::timestamptz, ended_at),
    COALESCE($3::timestamptz, started_at),
    COALESCE((SELECT last_sample_at FROM m02.odm_sample_progress WHERE task_id=$1), started_at)
   )
    WHERE id=$1 AND factory_id=$2`,[ended.id,factory,latest,explicitFinishedAt]);
   return {ended:true,task_id:ended.id,state:'ENDED',ended_task_id:ended.id};
  });
 }
}
