import {ensureSheathTask,syncSheathState} from './paired';
import {randomUUID} from 'node:crypto';
import Decimal from 'decimal.js';
import type {PoolClient} from 'pg';
import {pool,transaction,lock,timestamp} from '../../infrastructure/db';
import {digest} from '../../infrastructure/canonical';
import {ApiError,object,requireValue,textField,idField} from '../../infrastructure/errors';
import {validate} from '../../infrastructure/schema';
import {IdentityApi,allow,deviceScope,type Context,type Actor} from '../m00-identity/api';
import {CatalogApi} from '../m01-catalog/api';
import {RuleApi,units,buildWireGapDeviceRuleSnapshot} from '../m03-rules/api';
import {currentMetricScope} from '../../infrastructure/metric-scope';
export const effectiveOrderSql=(taskAlias:string,obAlias:string,woAlias:string)=>`CASE WHEN NULLIF(trim(${obAlias}.line_id),'') IS NULL THEN NULL WHEN ${taskAlias}.work_order_id IS DISTINCT FROM ${taskAlias}.original_work_order_id OR EXISTS (SELECT 1 FROM (SELECT NULLIF(trim((array_agg(tac.before_context->>'external_code' ORDER BY tac.association_version ASC))[1]),'') AS first_code, NULLIF(trim((array_agg(tac.after_context->>'external_code' ORDER BY tac.association_version DESC))[1]),'') AS latest_code, bool_or(COALESCE((tac.after_context->>'task_order_corrected')::boolean,false)) AS explicit_corrected FROM m02.task_association_change tac WHERE tac.factory_id=${taskAlias}.factory_id AND tac.task_id=${taskAlias}.id) chg WHERE (chg.latest_code IS NOT NULL AND chg.latest_code IS DISTINCT FROM chg.first_code) OR chg.explicit_corrected) THEN ${woAlias}.external_code ELSE trim(${obAlias}.line_id) END`;

export const woEnvIncompatibleSql=(envParam:string,woAlias:string)=>`((${envParam}='SIMULATED' AND (${woAlias}.source_system IN ('MES','DEVICE_DISCOVERY') OR ${woAlias}.source_system LIKE 'DEVICE_DISCOVERY_REAL%')) OR (${envParam}='REAL' AND (${woAlias}.source_system='SIMULATOR' OR ${woAlias}.source_system LIKE 'DEVICE_DISCOVERY_SIM%')))`;

export async function assertWorkOrderEnvCompatible(db:PoolClient,factory:string,workOrderId:string,woSourceSystem:string,taskEnv:string){
 const badSource=(taskEnv==='SIMULATED'&&(woSourceSystem==='MES'||woSourceSystem==='DEVICE_DISCOVERY'||woSourceSystem.startsWith('DEVICE_DISCOVERY_REAL')))
  ||(taskEnv==='REAL'&&(woSourceSystem==='SIMULATOR'||woSourceSystem.startsWith('DEVICE_DISCOVERY_SIM')));
 requireValue(!badSource,'SOURCE_NOT_ALLOWED','目标工单与当前任务数据来源不兼容',403);
 const mixedWo=(await db.query(
  `SELECT 1 FROM m02.inspection_task WHERE factory_id=$1 AND (work_order_id=$2 OR original_work_order_id=$2) AND data_environment<>$3
   UNION ALL
   SELECT 1 FROM m02.material_identity mi JOIN m02.cable_spool cs ON cs.id=mi.spool_id WHERE mi.factory_id=$1 AND cs.work_order_id=$2 AND mi.data_environment<>$3
   LIMIT 1`,
  [factory,workOrderId,taskEnv]
 )).rowCount;
 requireValue(!mixedWo,'SOURCE_NOT_ALLOWED','目标工单已关联其他数据来源的任务或物料，不能跨来源混用',403);
}

export async function assertSpoolGroupEnvCompatible(db:PoolClient,factory:string,rootSpoolId:string,taskEnv:string){
 const mixed=(await db.query(
  `WITH grp AS (SELECT id FROM m02.cable_spool WHERE factory_id=$1 AND (id=$2 OR canonical_spool_id=$2))
   SELECT 1 FROM m02.inspection_task WHERE factory_id=$1 AND (spool_id IN (SELECT id FROM grp) OR original_spool_id IN (SELECT id FROM grp)) AND data_environment<>$3
   UNION ALL
   SELECT 1 FROM m02.material_identity WHERE factory_id=$1 AND spool_id IN (SELECT id FROM grp) AND data_environment<>$3
   LIMIT 1`,
  [factory,rootSpoolId,taskEnv]
 )).rowCount;
 requireValue(!mixed,'SOURCE_NOT_ALLOWED','同一盘不能混合不同数据来源的任务或物料',403);
}
export class TaskApi{
 constructor(private identity:IdentityApi,private catalog:CatalogApi,private rules:RuleApi){}
 async command(ctx:Context,key:string,payload:unknown,fn:(db:PoolClient)=>Promise<any>){
  allow(ctx.actor,'task:write','USER');idField(key);const hash=digest(payload);
  return transaction(async db=>{await lock(db,`command:${ctx.actor.factory}:${ctx.actor.id}:${key}`);const old=await db.query('SELECT * FROM m02.command_receipt WHERE factory_id=$1 AND actor_id=$2 AND command_key=$3',[ctx.actor.factory,ctx.actor.id,key]);
   if(old.rowCount){requireValue(old.rows[0].payload_hash===hash,'IDEMPOTENCY_PAYLOAD_CONFLICT','同一幂等键的命令内容发生变化',409);return old.rows[0].response;}
   const result=await fn(db);await db.query('INSERT INTO m02.command_receipt(factory_id,actor_id,command_key,payload_hash,response) VALUES($1,$2,$3,$4,$5)',[ctx.actor.factory,ctx.actor.id,key,hash,JSON.stringify(result)]);return result;
  });
 }
 async createWorkOrder(ctx:Context,b:any,key:string){
  object(b,['external_code'],['specification_id','specification_ids']);textField(b.external_code);
  requireValue(!(b.specification_id&&b.specification_ids),'INVALID_INPUT','请使用规格集合');
  const ids=b.specification_ids??[b.specification_id];requireValue(Array.isArray(ids)&&ids.length>0&&ids.length<=100,'INVALID_INPUT','请选择1～100个规格');ids.forEach(idField);requireValue(new Set(ids).size===ids.length,'INVALID_INPUT','规格不能重复');
  return this.command(ctx,key,{action:'work-order',body:b},async db=>{await lock(db,'production:'+ctx.actor.factory);for(const sid of ids){const spec=await this.catalog.getSpecification(ctx.actor.factory,sid,db);requireValue(spec.enabled,'SPEC_DISABLED','规格已停用',422)}
   const id=randomUUID();const r=await db.query("INSERT INTO m02.work_order(id,factory_id,source_system,external_code,specification_id,specification_ids) VALUES($1,$2,'PLATFORM',$3,$4,$5) RETURNING *",[id,ctx.actor.factory,b.external_code,ids[0],ids]);await this.identity.audit(ctx,'WORK_ORDER_CREATED','WORK_ORDER',id,{specification_ids:ids},db);return r.rows[0];});
 }
 async createSpool(ctx:Context,b:any,key:string){object(b,['work_order_id','spool_code'],['specification_id']);idField(b.work_order_id);textField(b.spool_code);if(b.specification_id)idField(b.specification_id);return this.command(ctx,key,{action:'spool',body:b},async db=>{const wo=await db.query('SELECT * FROM m02.work_order WHERE id=$1 AND factory_id=$2 FOR KEY SHARE',[b.work_order_id,ctx.actor.factory]);requireValue(wo.rowCount,'RESOURCE_NOT_FOUND','工单不存在',404);const ids=wo.rows[0].specification_ids;const spec=b.specification_id||(ids.length===1?ids[0]:null);requireValue(spec&&ids.includes(spec),'SPEC_REQUIRED','请选择本订单中的一个线缆规格',422);const catalog=await this.catalog.getSpecification(ctx.actor.factory,spec,db);requireValue(catalog.enabled,'SPEC_DISABLED','规格已停用',422);const id=randomUUID();const r=await db.query('INSERT INTO m02.cable_spool(id,factory_id,work_order_id,spool_code,specification_id) VALUES($1,$2,$3,$4,$5) RETURNING *',[id,ctx.actor.factory,b.work_order_id,b.spool_code,spec]);await this.identity.audit(ctx,'SPOOL_CREATED','SPOOL',id,{specification_id:spec},db);return r.rows[0];});}
 async create(ctx:Context,b:any,key:string){
  return this.command(ctx,key,{action:'task-create',body:b},db=>this.createInTransaction(ctx,b,db));
 }
 async nextCode(db:PoolClient,factory:string){
  const timezone=await this.catalog.timezone(factory,db);
  const r=await db.query("INSERT INTO m02.daily_task_number(factory_id,day,value) VALUES($1,to_char(now() AT TIME ZONE $2,'YYYYMMDD'),1) ON CONFLICT(factory_id,day) DO UPDATE SET value=m02.daily_task_number.value+1 RETURNING day,value",[factory,timezone]);
  return r.rows[0].day+String(r.rows[0].value).padStart(4,'0');
 }
 async createInTransaction(ctx:Context,b:any,db:PoolClient,automatic=false){
  await lock(db,'production:'+ctx.actor.factory);
  object(b,['work_order_id','spool_id','specification_id','process_id','device_id','metric_code','recipe_version_id','planned_length_m'],['sheath_recipe_version_id']);for(const k of ['work_order_id','spool_id','specification_id','process_id','device_id'])idField(b[k]);if(b.recipe_version_id!==null)idField(b.recipe_version_id);
  if(b.metric_code!=='WIRE_GAP')requireValue(b.recipe_version_id,'RULE_REQUIRED','新任务必须选择判定配方',422);
  if(b.metric_code==='OVALITY'){requireValue(b.sheath_recipe_version_id,'SHEATH_RULE_REQUIRED','请先配置并选择该规格的护套配方',422);idField(b.sheath_recipe_version_id);}
  requireValue((automatic&&b.planned_length_m===null)||typeof b.planned_length_m==='string'&&/^\d{1,14}(\.\d{1,10})?$/.test(b.planned_length_m)&&new Decimal(b.planned_length_m).gt(0));
   const device=await this.catalog.getDevice(ctx.actor.factory,b.device_id,db),spec=await this.catalog.getSpecification(ctx.actor.factory,b.specification_id,db);
   requireValue(device.enabled&&spec.enabled&&device.process_id===b.process_id&&device.metric_code===b.metric_code&&await this.catalog.applicable(spec.id,b.process_id,b.metric_code,db),'TASK_BINDING_INVALID','设备、规格、工序和指标不相容',422);
   const context=await db.query('SELECT s.spool_code,s.canonical_spool_id,w.external_code,w.source_system AS wo_source_system FROM m02.cable_spool s JOIN m02.work_order w ON s.work_order_id=w.id WHERE s.id=$1 AND w.id=$2 AND s.factory_id=$3 AND s.specification_id=$4',[b.spool_id,b.work_order_id,ctx.actor.factory,b.specification_id]);requireValue(context.rowCount,'TASK_BINDING_INVALID','工单与盘号或规格不一致',422);
   requireValue(!context.rows[0].canonical_spool_id,'SPOOL_GROUPED','请向主盘分配新任务',409);
   await assertWorkOrderEnvCompatible(db,ctx.actor.factory,b.work_order_id,String(context.rows[0].wo_source_system||''),device.data_environment);
   await assertSpoolGroupEnvCompatible(db,ctx.actor.factory,b.spool_id,device.data_environment);
   const {wo_source_system:_ws,...contextRow}=context.rows[0];
   const sheathSelection=b.sheath_recipe_version_id?{recipe_version_id:b.sheath_recipe_version_id,rule_snapshot:await this.rules.getSnapshot(ctx.actor.factory,b.sheath_recipe_version_id,'SHEATH_THICKNESS',device.data_environment,db,b.specification_id)}:null;
   requireValue(!sheathSelection||b.metric_code==='OVALITY','TASK_BINDING_INVALID','护套配方仅适用于双测径任务',422);
   const recipeVersionId=b.recipe_version_id||null;
   const rule=recipeVersionId
    ?await this.rules.getSnapshot(ctx.actor.factory,recipeVersionId,b.metric_code,device.data_environment,db,b.specification_id)
    :buildWireGapDeviceRuleSnapshot(device.data_environment,null);
   const id=randomUUID(),code=await this.nextCode(db,ctx.actor.factory);
   const r=await db.query(`INSERT INTO m02.inspection_task(id,factory_id,task_code,work_order_id,spool_id,device_id,process_id,specification_id,metric_code,recipe_version_id,planned_length_m,data_environment,state,rule_snapshot,context_snapshot) VALUES($1,$2,$14,$3,$4,$5,$6,$7,$8,$9,$10,$11,'CREATED',$12,$13) RETURNING *`,[id,ctx.actor.factory,b.work_order_id,b.spool_id,b.device_id,b.process_id,b.specification_id,b.metric_code,recipeVersionId,b.planned_length_m,device.data_environment,JSON.stringify(rule),JSON.stringify({device,specification:spec,...contextRow,specification_source:recipeVersionId?'USER_CONFIRMED':'PLACEHOLDER_UNSPECIFIED',...(sheathSelection?{sheath_selection:sheathSelection}:{})}),code]);
   await this.identity.audit(ctx,'TASK_CREATED','TASK',id,{},db);const companion=await this.ensureCompanion(ctx,r.rows[0],db);return {...r.rows[0],simultaneous_tasks:companion?[r.rows[0],companion]:undefined};
 }
 // Repeated scans create a new execution, never reopen immutable capture windows.
 async repeatScanInTransaction(ctx:Context,source:any,db:PoolClient){
  await lock(db,'production:'+ctx.actor.factory);
  const family=source.context_snapshot.scan_execution;
  const sourceId=family?.source_task_id||source.id,sourceCode=family?.source_task_code||source.task_code;
  const round=Number((await db.query("SELECT COALESCE(MAX((context_snapshot->'scan_execution'->>'round')::int),1)+1 AS n FROM m02.inspection_task WHERE factory_id=$1 AND context_snapshot->'scan_execution'->>'source_task_id'=$2",[ctx.actor.factory,sourceId])).rows[0].n);
  const c=(await this.businessContexts(ctx.actor,[source.id],db))[0];
  const snapshot={...source.context_snapshot,spool_code:c.spool_code,external_code:c.external_code,scan_execution:{source_task_id:sourceId,source_task_code:sourceCode,previous_task_id:source.id,round}};
  const nextRule=!source.recipe_version_id&&source.rule_snapshot?.parameters?.source==='DEVICE_PROCESS_WIDTH'
   ?buildWireGapDeviceRuleSnapshot(source.data_environment,null)
   :source.rule_snapshot;
  const id=randomUUID(),code=await this.nextCode(db,ctx.actor.factory);
  const row=(await db.query(`INSERT INTO m02.inspection_task(id,factory_id,task_code,work_order_id,spool_id,device_id,process_id,specification_id,metric_code,recipe_version_id,planned_length_m,data_environment,state,rule_snapshot,context_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'CREATED',$13,$14) RETURNING *`,[id,ctx.actor.factory,code,source.work_order_id,source.spool_id,source.device_id,source.process_id,source.specification_id,source.metric_code,source.recipe_version_id,source.planned_length_m,source.data_environment,JSON.stringify(nextRule),JSON.stringify(snapshot)])).rows[0];
  await this.identity.audit(ctx,'TASK_SCAN_REPEAT','TASK',id,{source_task_id:sourceId,previous_task_id:source.id,round,reason:'重复扫码，独立采集'},db);
  await this.ensureCompanion(ctx,row,db);return row;
 }
 async ensureCompanion(ctx:Context,source:any,db:PoolClient){return ensureSheathTask(db,ctx,source,this.identity,()=>this.nextCode(db,ctx.actor.factory));}
 async sheathCompanion(factory:string,id:string,db:Pick<PoolClient,'query'>=pool){return (await db.query('SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND acquisition_source_task_id=$2',[factory,id])).rows[0]||null;}
 async syncCompanion(ctx:Context,source:any,db:PoolClient){return syncSheathState(db,ctx,source,this.identity);}
 async get(actor:Actor,id:string,db:Pick<PoolClient,'query'>=pool){const s=actor.kind==='USER'?currentMetricScope():null;const r=await db.query(`SELECT t.*,ob.line_id AS odm_line_id,${effectiveOrderSql('t','ob','w')} AS effective_task_order_no FROM m02.inspection_task t LEFT JOIN m02.work_order w ON w.id=t.work_order_id AND w.factory_id=t.factory_id LEFT JOIN m02.odm_order_binding ob ON ob.factory_id=t.factory_id AND ob.task_id=t.id WHERE t.id=$1 AND t.factory_id=$2`,[id,actor.factory]);if(!r.rowCount||(s&&!s.includes(r.rows[0].metric_code)))throw new ApiError(404,'RESOURCE_NOT_FOUND','任务不存在');const t=r.rows[0],paired=await db.query('SELECT id,task_code,metric_code,state,report_excluded FROM m02.inspection_task WHERE factory_id=$1 AND (id=$2 OR acquisition_source_task_id=$3)',[actor.factory,t.acquisition_source_task_id||null,t.id]);return {...t,simultaneous_tasks:s?paired.rows.filter(p=>s.includes(p.metric_code)):paired.rows};}
 async associationRevision(actor:Actor,db:Pick<PoolClient,'query'>=pool){return (await db.query('SELECT count(*)::text AS revision FROM m02.task_association_change WHERE factory_id=$1',[actor.factory])).rows[0].revision;}
 async businessContexts(actor:Actor,ids:string[],db:Pick<PoolClient,'query'>=pool){
  return (await db.query(`SELECT t.id AS task_id,t.task_code,ob.line_id AS odm_line_id,${effectiveOrderSql('t','ob','w')} AS effective_task_order_no,t.spool_id,t.work_order_id,t.original_spool_id,t.original_work_order_id,t.association_version,t.context_snapshot->>'spool_code' AS original_spool_code,s.spool_code,w.external_code FROM m02.inspection_task t JOIN m02.cable_spool s ON s.id=t.spool_id JOIN m02.work_order w ON w.id=t.work_order_id LEFT JOIN m02.odm_order_binding ob ON ob.factory_id=t.factory_id AND ob.task_id=t.id WHERE t.factory_id=$1 AND t.id=ANY($2::text[])`,[actor.factory,ids])).rows;
 }
 async resolveTaskFilter(actor:Actor,term:string,db:Pick<PoolClient,'query'>=pool):Promise<string>{
  const v=term.trim();if(!v||v.length>128)return term;
  const r=await db.query('SELECT id FROM m02.inspection_task WHERE factory_id=$1 AND (id=$2 OR task_code=$2) ORDER BY created_at DESC LIMIT 1',[actor.factory,v]);
  return r.rows[0]?.id||term;
 }
 async resolveResourceLabels(actor:Actor,refs:Array<{type:string;id:string}>,db:Pick<PoolClient,'query'>=pool):Promise<Record<string,string>>{
  const out:Record<string,string>={};
  const idsFor=(types:string[])=>[...new Set(refs.filter(r=>types.includes(r.type)&&r.id).map(r=>r.id))];
  const taskIds=idsFor(['TASK']);
  if(taskIds.length){
   for(const c of await this.businessContexts(actor,taskIds,db))out[`TASK:${c.task_id}`]=`${c.task_code}${c.spool_code?`（盘号 ${c.spool_code}）`:''}`;
  }
  const woIds=idsFor(['WORK_ORDER']);
  if(woIds.length){
   const r=await db.query('SELECT id,external_code FROM m02.work_order WHERE factory_id=$1 AND id=ANY($2::text[])',[actor.factory,woIds]);
   for(const w of r.rows)out[`WORK_ORDER:${w.id}`]=w.external_code;
  }
  const spoolIds=idsFor(['SPOOL']);
  if(spoolIds.length){
   const r=await db.query('SELECT id,spool_code FROM m02.cable_spool WHERE factory_id=$1 AND id=ANY($2::text[])',[actor.factory,spoolIds]);
   for(const s of r.rows)out[`SPOOL:${s.id}`]=s.spool_code;
  }
  const planIds=idsFor(['PLAN']);
  if(planIds.length){
   const r=await db.query('SELECT id,name FROM m02.batch_plan WHERE factory_id=$1 AND id=ANY($2::text[])',[actor.factory,planIds]);
   for(const p of r.rows)out[`PLAN:${p.id}`]=p.name;
  }
  return out;
 }
 async taskIdsForProcess(actor:Actor,process:string,db:Pick<PoolClient,'query'>=pool){
  idField(process);return (await db.query('SELECT id FROM m02.inspection_task WHERE factory_id=$1 AND process_id=$2 ORDER BY id',[actor.factory,process])).rows.map(t=>t.id as string);
 }
 async spoolScope(actor:Actor,id:string,db:Pick<PoolClient,'query'>=pool){
  idField(id);
  const selected=(await db.query('SELECT * FROM m02.cable_spool WHERE factory_id=$1 AND id=$2',[actor.factory,id])).rows[0];
  requireValue(selected,'RESOURCE_NOT_FOUND','线缆不存在或无权访问',404);
  const root=selected.canonical_spool_id||selected.id;
  const members=(await db.query('SELECT s.*,w.external_code FROM m02.cable_spool s JOIN m02.work_order w ON w.id=s.work_order_id WHERE s.factory_id=$1 AND (s.id=$2 OR s.canonical_spool_id=$2) ORDER BY s.id',[actor.factory,root])).rows;
  const s=actor.kind==='USER'?currentMetricScope():null;
  const tasks=(await db.query('SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND spool_id=ANY($2::text[]) AND ($3::text[] IS NULL OR metric_code=ANY($3::text[])) ORDER BY created_at,id',[actor.factory,members.map(s=>s.id),s])).rows;
  return {requested_id:id,root_id:root,members,tasks,scope_hash:digest({members:members.map(s=>[s.id,s.version,s.canonical_spool_id]),tasks:tasks.map(t=>[t.id,t.spool_id,t.association_version]),...(s?{enabled_metrics:s}:{})})};
 }
 async list(actor:Actor,type:'work_order'|'cable_spool'|'inspection_task',limit:number,after:string,db:Pick<PoolClient,'query'>=pool){
  if(type==='inspection_task'){
   const scope=actor.kind==='USER'?currentMetricScope():null;
   return (await db.query(`SELECT t.*,ob.line_id AS odm_line_id,${effectiveOrderSql('t','ob','w')} AS effective_task_order_no FROM m02.inspection_task t
    LEFT JOIN m02.work_order w ON w.id=t.work_order_id AND w.factory_id=t.factory_id
    LEFT JOIN m02.odm_order_binding ob ON ob.factory_id=t.factory_id AND ob.task_id=t.id
    WHERE t.factory_id=$1 AND ($2='' OR t.id>$2) AND ($4::text[] IS NULL OR t.metric_code=ANY($4::text[]))
    ORDER BY t.id LIMIT $3`,[actor.factory,after,limit,scope])).rows;
  }
  return (await db.query(`SELECT * FROM m02.${type} WHERE factory_id=$1 AND ($2='' OR id>$2) ORDER BY id LIMIT $3`,[actor.factory,after,limit])).rows;
 }
 async transition(ctx:Context,id:string,action:'start'|'end',b:any,key:string,version:string){
  object(b,action==='end'?['reason']:[]);if(action==='end')textField(b.reason,1000);
  requireValue(version,'RESOURCE_VERSION_REQUIRED','需要If-Match版本',428);
  return this.command(ctx,key,{action,id,body:b,version},async db=>{
   return this.transitionInTransaction(ctx,id,action,b,version,db);
  });
 }
 async transitionInTransaction(ctx:Context,id:string,action:'start'|'end',b:any,version:string,db:PoolClient){
  await lock(db,'production:'+ctx.actor.factory);
   const found=await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2 FOR UPDATE',[id,ctx.actor.factory]);requireValue(found.rowCount,'RESOURCE_NOT_FOUND','任务不存在',404);const task=found.rows[0];requireValue(String(task.version)===version.replaceAll('"',''),'RESOURCE_VERSION_MISMATCH','任务已变化，请重新读取',412);
   if(task.acquisition_source_task_id){const source=(await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2',[task.acquisition_source_task_id,ctx.actor.factory])).rows[0];await this.transitionInTransaction(ctx,source.id,action,b,String(source.version),db);return (await db.query('SELECT * FROM m02.inspection_task WHERE id=$1',[task.id])).rows[0];}
   await this.ensureCompanion(ctx,task,db);
   requireValue(task.state===(action==='start'?'CREATED':'RUNNING'),'TASK_STATE_CONFLICT','当前状态不能执行此操作',409);await lock(db,'device-task:'+task.device_id);
   if(action==='start'){
    const spec=await this.catalog.getSpecification(task.factory_id,task.specification_id,db);requireValue(spec.enabled,'SPEC_DISABLED','规格已停用，不能启动新检测',422);const d=await this.catalog.getDevice(task.factory_id,task.device_id,db);requireValue(d.enabled,'TASK_BINDING_INVALID','设备已停用',422);
    const occupied=await db.query("SELECT 1 FROM m02.inspection_task WHERE device_id=$1 AND state='RUNNING' AND acquisition_source_task_id IS NULL",[task.device_id]);requireValue(!occupied.rowCount,'DEVICE_OCCUPIED','设备已有运行任务',409);
   }
   const next=await db.query(`UPDATE m02.inspection_task SET state=$2,version=version+1,${action==='start'?'started_at=now()':'ended_at=now(),end_reason=$3'} WHERE id=$1 RETURNING *`,action==='start'?[id,'RUNNING']:[id,'ENDED',b.reason]);
   await db.query('UPDATE m02.plan_item SET last_error=NULL WHERE task_id=$1',[id]);
   if(action==='start'){
    const seq=await db.query('SELECT COALESCE(MAX(binding_version),0)+1 AS v FROM m02.task_device_binding WHERE device_id=$1',[task.device_id]);const bid=randomUUID();
    const assignment:any={binding_id:bid,binding_version:seq.rows[0].v,task_id:id,task_version:next.rows[0].version,task_state:'RUNNING',factory_id:task.factory_id,spool_id:task.spool_id,process_id:task.process_id,specification_id:task.specification_id,metric_code:task.metric_code,unit:task.rule_snapshot.parameters?.unit||units[task.metric_code],recipe_version_id:task.recipe_version_id,evaluation_policy:task.rule_snapshot.approval_state==='UNAPPROVED'?'VALIDATE_ONLY':'EVALUATE_APPROVED',rule_snapshot:task.rule_snapshot};assignment.snapshot_hash=digest(assignment);validate('Assignment',assignment);
    await db.query('INSERT INTO m02.task_device_binding(id,task_id,device_id,factory_id,binding_version,assignment,snapshot_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',[bid,id,task.device_id,task.factory_id,assignment.binding_version,JSON.stringify(assignment),assignment.snapshot_hash]);
   }
   await db.query('INSERT INTO m02.task_transition(id,task_id,from_state,to_state,actor_id,request_id,reason,task_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[randomUUID(),id,task.state,next.rows[0].state,ctx.actor.id,ctx.requestId,b.reason||null,next.rows[0].version]);await this.identity.audit(ctx,'TASK_'+action.toUpperCase(),'TASK',id,{version:next.rows[0].version},db);await this.syncCompanion(ctx,next.rows[0],db);return next.rows[0];
 }
 async setReportInclusion(ctx:Context,id:string,excluded:boolean,b:any,key:string,version:string){
  object(b??{},[],['reason']);
  const rawReason=b?.reason!==undefined&&b?.reason!==null?String(b.reason).trim():'';
  if(rawReason)textField(rawReason,500);
  requireValue(version,'RESOURCE_VERSION_REQUIRED','需要If-Match版本',428);
  return this.command(ctx,key,{action:excluded?'task-void':'task-restore',id,excluded,reason:rawReason||null,version},async db=>{
   return this.setReportInclusionInTransaction(ctx,id,excluded,rawReason||null,version,db);
  });
 }
 private async setReportInclusionInTransaction(ctx:Context,id:string,excluded:boolean,reason:string|null,version:string,db:PoolClient):Promise<any>{
  await lock(db,'production:'+ctx.actor.factory);
  const found=await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2 FOR UPDATE',[id,ctx.actor.factory]);
  requireValue(found.rowCount,'RESOURCE_NOT_FOUND','任务不存在',404);
  const task=found.rows[0];
  requireValue(String(task.version)===version.replaceAll('"',''),'RESOURCE_VERSION_MISMATCH','任务已变化，请刷新后重试',412);
  if(task.acquisition_source_task_id){
   const source=(await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2 FOR UPDATE',[task.acquisition_source_task_id,ctx.actor.factory])).rows[0];
   requireValue(source,'RESOURCE_NOT_FOUND','关联主任务不存在',404);
   await this.setReportInclusionInTransaction(ctx,source.id,excluded,reason,String(source.version),db);
   return (await db.query('SELECT * FROM m02.inspection_task WHERE id=$1',[task.id])).rows[0];
  }
  requireValue(task.state==='ENDED','TASK_STATE_CONFLICT','仅已结束的检测任务可标记作废或恢复计入',409);
  const companion=(await db.query('SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND acquisition_source_task_id=$2 FOR UPDATE',[ctx.actor.factory,id])).rows[0];
  if(companion)requireValue(companion.state==='ENDED','TASK_STATE_CONFLICT','关联伴随检测任务尚未结束，暂不可标记作废或恢复计入',409);
  if(Boolean(task.report_excluded)===excluded&&(!companion||Boolean(companion.report_excluded)===excluded))return task;
  const effectiveReason=excluded?(reason||'人工标记作废'):(reason||'恢复计入报告');
  let next=task;
  if(Boolean(task.report_excluded)!==excluded){
   next=(await db.query(
    `UPDATE m02.inspection_task
     SET report_excluded=$2,
         report_excluded_at=CASE WHEN $2 THEN now() ELSE NULL END,
         report_excluded_by=CASE WHEN $2 THEN $3 ELSE NULL END,
         report_exclude_reason=CASE WHEN $2 THEN $4 ELSE NULL END,
         version=version+1
     WHERE id=$1 RETURNING *`,
    [id,excluded,ctx.actor.id,effectiveReason]
   )).rows[0];
   await db.query(
    `INSERT INTO m02.task_report_inclusion_change(id,factory_id,task_id,excluded,reason,actor_id,request_id,task_version)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [randomUUID(),ctx.actor.factory,id,excluded,effectiveReason,ctx.actor.id,ctx.requestId,next.version]
   );
   await this.identity.audit(ctx,excluded?'TASK_REPORT_EXCLUDED':'TASK_REPORT_RESTORED','TASK',id,{excluded,reason:effectiveReason,version:next.version},db);
  }
  if(companion&&Boolean(companion.report_excluded)!==excluded){
   const nextComp=(await db.query(
    `UPDATE m02.inspection_task
     SET report_excluded=$2,
         report_excluded_at=CASE WHEN $2 THEN now() ELSE NULL END,
         report_excluded_by=CASE WHEN $2 THEN $3 ELSE NULL END,
         report_exclude_reason=CASE WHEN $2 THEN $4 ELSE NULL END,
         version=version+1
     WHERE id=$1 RETURNING *`,
    [companion.id,excluded,ctx.actor.id,effectiveReason]
   )).rows[0];
   await db.query(
    `INSERT INTO m02.task_report_inclusion_change(id,factory_id,task_id,excluded,reason,actor_id,request_id,task_version)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [randomUUID(),ctx.actor.factory,companion.id,excluded,effectiveReason,ctx.actor.id,ctx.requestId,nextComp.version]
   );
   await this.identity.audit(ctx,excluded?'TASK_REPORT_EXCLUDED':'TASK_REPORT_RESTORED','TASK',companion.id,{excluded,reason:effectiveReason,version:nextComp.version,source_task_id:id},db);
  }
  return next;
 }
 async assignment(actor:Actor,device:string){deviceScope(actor,device);const r=await pool.query("SELECT b.assignment FROM m02.task_device_binding b JOIN m02.inspection_task t ON t.id=b.task_id WHERE b.factory_id=$1 AND b.device_id=$2 AND t.state='RUNNING' ORDER BY b.binding_version DESC LIMIT 1",[actor.factory,device]);return {device_id:device,server_time:new Date().toISOString(),assignment:r.rows[0]?.assignment||null};}
 async ack(ctx:Context,device:string,b:any){validate('AssignmentAck',b);deviceScope(ctx.actor,device);if(b.first_capture_sequence!==null)requireValue(BigInt(b.first_capture_sequence)<=18446744073709551615n);return transaction(async db=>{
  await lock(db,'ack:'+device+':'+b.ack_id);const old=await db.query('SELECT *, '+timestamp('recorded_at')+' AS recorded FROM m02.binding_ack WHERE device_id=$1 AND id=$2',[device,b.ack_id]);const hash=digest(b);
  if(old.rowCount){requireValue(old.rows[0].payload_hash===hash,'ACK_PAYLOAD_CONFLICT','确认键内容冲突',409);return this.ackResult(old.rows[0],true);}
  const current=await db.query("SELECT b.* FROM m02.task_device_binding b JOIN m02.inspection_task t ON t.id=b.task_id WHERE b.id=$1 AND b.device_id=$2 AND b.factory_id=$3 AND t.state='RUNNING' FOR UPDATE OF t",[b.binding_id,device,ctx.actor.factory]);requireValue(current.rowCount&&current.rows[0].binding_version===b.binding_version,'BINDING_SUPERSEDED','绑定已经改变',409);requireValue(current.rows[0].snapshot_hash===b.snapshot_hash,'SNAPSHOT_HASH_MISMATCH','任务快照摘要不一致',422);
  if(b.effective_at)requireValue(Date.parse(b.effective_at)<=Date.now()+5000,'BINDING_INVALID','生效时间超出容差',422);
  const r=await db.query(`INSERT INTO m02.binding_ack(id,factory_id,device_id,binding_id,payload_hash,payload,result,capture_session_id,first_capture_sequence,effective_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *,${timestamp('recorded_at')} AS recorded`,[b.ack_id,ctx.actor.factory,device,b.binding_id,hash,JSON.stringify(b),b.result,b.capture_session_id,b.first_capture_sequence,b.effective_at]);await this.identity.audit(ctx,'ASSIGNMENT_ACK','BINDING',b.binding_id,{result:b.result},db);return this.ackResult(r.rows[0],false);
 });}
 private ackResult(row:any,duplicate:boolean){return {ack_id:row.id,binding_id:row.binding_id,binding_version:row.payload.binding_version,result:row.result,recorded_at:row.recorded,duplicate};}
 async odmSource(actor:Actor,task:string){allow(actor,'data:read','USER');await this.get(actor,task);return (await pool.query('SELECT device_id,line_id,task_id,binding_id,metric_code,created_at FROM m02.odm_order_binding WHERE factory_id=$1 AND task_id=$2',[actor.factory,task])).rows[0]||null;}
 async latestSimulatedDeviceTimelineMs(actor:Actor,deviceId:string,db:Pick<PoolClient,'query'>=pool):Promise<number>{
  const r=await db.query(
   `SELECT (EXTRACT(EPOCH FROM GREATEST(MAX(t.ended_at),MAX(t.started_at),MAX(sp.last_sample_at)))*1000)::bigint AS ms
    FROM m02.inspection_task t
    LEFT JOIN m02.odm_sample_progress sp ON sp.task_id=t.id
    WHERE t.factory_id=$1 AND t.device_id=$2 AND t.data_environment='SIMULATED'`,
   [actor.factory,deviceId]
  );
  return Number(r.rows[0]?.ms||0);
 }
 async verifyRecord(factory:string,record:any,db:Pick<PoolClient,'query'>=pool){
  if(!record.binding_id||!record.task_id)return null;
  const r=await db.query(`SELECT b.assignment,o.line_id AS odm_line_id,t.started_at,t.ended_at,a.effective_at FROM m02.task_device_binding b JOIN m02.inspection_task t ON t.id=b.task_id LEFT JOIN m02.odm_order_binding o ON o.binding_id=b.id JOIN LATERAL (SELECT * FROM m02.binding_ack WHERE factory_id=$1 AND device_id=$2 AND capture_session_id=$3 AND result='APPLIED' AND first_capture_sequence<=$4 ORDER BY first_capture_sequence DESC,recorded_at DESC LIMIT 1) a ON a.binding_id=b.id WHERE b.id=$5 AND b.task_id=$6 AND b.binding_version=$7 AND b.device_id=$2 AND b.factory_id=$1 AND a.effective_at<=$8::timestamptz AND t.started_at<=$8::timestamptz AND (t.ended_at IS NULL OR $8::timestamptz<=t.ended_at)`,[factory,record.device_id,record.capture_session_id,record.capture_sequence,record.binding_id,record.task_id,record.binding_version,record.sample_time]);
  if(!r.rowCount)return null;const lineId=r.rows[0].odm_line_id;if(lineId){let vendor:any;try{vendor=JSON.parse(record.raw?.data?.vendor_record_json)}catch{return null;}if(vendor.lineId!==lineId)return null;}const assignment=r.rows[0].assignment;if(assignment.recipe_version_id!==record.recipe_version_id||assignment.metric_code!==record.values[0].metric_code)return null;return assignment;
 }
}
