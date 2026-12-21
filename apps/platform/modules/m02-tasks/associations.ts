import {randomUUID} from 'node:crypto';
import Decimal from 'decimal.js';
import {lock,transaction} from '../../infrastructure/db';
import {object,idField,textField,requireValue} from '../../infrastructure/errors';
import {IdentityApi,type Actor,type Context} from '../m00-identity/api';
import {CatalogApi} from '../m01-catalog/api';
import {RuleApi} from '../m03-rules/api';
import {TaskApi,woEnvIncompatibleSql,assertWorkOrderEnvCompatible,assertSpoolGroupEnvCompatible} from './api';

/** Changes business ownership only; capture bindings and measurement facts keep their identity. */
export class TaskAssociations {
 constructor(private tasks:TaskApi,private identity:IdentityApi,private catalog?:CatalogApi,private rules?:RuleApi){}
 async history(actor:Actor,id:string){
  idField(id);
  return transaction(async db=>{
   await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const task=(await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2',[id,actor.factory])).rows[0];
   requireValue(task,'RESOURCE_NOT_FOUND','任务不存在',404);
   const changes=(await db.query('SELECT * FROM m02.task_association_change WHERE task_id=$1 AND factory_id=$2 ORDER BY association_version DESC',[id,actor.factory])).rows;
   const actorNames=await this.identity.resolveActors(changes.map(c=>c.actor_id),db);
   return {task,changes:changes.map(c=>({...c,actor_name:c.actor_id?(actorNames[c.actor_id]||c.actor_id):null}))};
  });
 }
 async correct(ctx:Context,id:string,b:any,key:string,version:string){
  idField(id);object(b,['target_spool_id','target_spool_version','reason']);idField(b.target_spool_id);textField(b.reason,1000);
  requireValue(typeof b.target_spool_version==='string'&&/^\d+$/.test(b.target_spool_version));
  requireValue(version,'RESOURCE_VERSION_REQUIRED','需要If-Match版本',428);
  return this.tasks.command(ctx,key,{action:'task-reassociate',id,b,version},async db=>{
   await lock(db,'production:'+ctx.actor.factory);
   const task=(await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2 FOR UPDATE',[id,ctx.actor.factory])).rows[0];
   requireValue(task,'RESOURCE_NOT_FOUND','任务不存在',404);
   requireValue(String(task.version)===version.replaceAll('"',''),'RESOURCE_VERSION_MISMATCH','任务已变化，请刷新后重新核对',412);
   requireValue(['CREATED','ENDED'].includes(task.state),'TASK_STATE_CONFLICT','仅待开始或已结束任务可更正；检测中请先结束',409);
   const pending=(await db.query('SELECT 1 FROM m02.production_encounter WHERE task_id=$1 AND exit_payload IS NULL',[task.acquisition_source_task_id||id])).rowCount;
   requireValue(!pending,'TASK_ENCOUNTER_OPEN','此任务尚未收到出料事件，请先完成过料闭环',409);
   requireValue(b.target_spool_id!==task.spool_id,'TASK_ASSOCIATION_UNCHANGED','目标与当前盘相同',422);
   const contexts=(await db.query('SELECT s.id AS spool_id,s.spool_code,s.work_order_id,s.version AS spool_version,s.canonical_spool_id,w.external_code,w.source_system AS wo_source_system,s.specification_id FROM m02.cable_spool s JOIN m02.work_order w ON w.id=s.work_order_id WHERE s.factory_id=$1 AND s.id=ANY($2::text[])',[ctx.actor.factory,[task.spool_id,b.target_spool_id]])).rows;
   const beforeRaw=contexts.find(s=>s.spool_id===task.spool_id),afterRaw=contexts.find(s=>s.spool_id===b.target_spool_id);
   requireValue(afterRaw,'RESOURCE_NOT_FOUND','目标盘不存在或无权访问',404);
   requireValue(String(afterRaw.spool_version)===b.target_spool_version,'RESOURCE_VERSION_MISMATCH','目标盘已变化，请刷新后重新核对',412);
   requireValue(!afterRaw.canonical_spool_id,'SPOOL_GROUPED','请选择归并后的主盘',409);
   requireValue(afterRaw.specification_id===task.specification_id,'TASK_BINDING_INVALID','目标盘与任务规格不一致',422);
   await assertWorkOrderEnvCompatible(db,ctx.actor.factory,afterRaw.work_order_id,String(afterRaw.wo_source_system||''),task.data_environment);
   await assertSpoolGroupEnvCompatible(db,ctx.actor.factory,afterRaw.spool_id,task.data_environment);
   const {wo_source_system:_bws,...before}=beforeRaw||{};
   const {wo_source_system:_aws,...after}=afterRaw;
   const partners=(await db.query('SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND (id=$2 OR acquisition_source_task_id=$2) ORDER BY id FOR UPDATE',[ctx.actor.factory,task.acquisition_source_task_id||task.id])).rows;
   requireValue(partners.every(t=>['CREATED','ENDED'].includes(t.state)),'TASK_STATE_CONFLICT','同步采集的两项任务须均处于待开始或已结束状态',409);
   const changes=[];
   for(const member of partners){
    requireValue(member.spool_id===task.spool_id,'TASK_BINDING_INVALID','同步采集组盘号不一致，请先核对',409);
    const updated=(await db.query('UPDATE m02.inspection_task SET spool_id=$2,work_order_id=$3,version=version+1,association_version=association_version+1 WHERE id=$1 RETURNING *',[member.id,after.spool_id,after.work_order_id])).rows[0];
    const change=(await db.query('INSERT INTO m02.task_association_change(id,factory_id,task_id,association_version,task_version,before_context,after_context,reason,actor_id,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',[randomUUID(),ctx.actor.factory,member.id,updated.association_version,updated.version,JSON.stringify(before),JSON.stringify(after),b.reason.trim(),ctx.actor.id,ctx.requestId])).rows[0];
    await this.identity.audit(ctx,'TASK_REASSOCIATED','TASK',member.id,{change_id:change.id,before,after,reason:change.reason,association_version:updated.association_version,simultaneous_task_ids:partners.map(t=>t.id)},db);
    changes.push({task:updated,change});
   }
   return {...changes.find(c=>c.task.id===id),simultaneous_tasks:changes.map(c=>c.task)};
  });
 }

 async updateProductionInfo(ctx:Context,id:string,b:any,key:string,version:string){
  requireValue(this.catalog&&this.rules,'DEPENDENCY_UNAVAILABLE','目录或规则服务未就绪',503);
  idField(id);
  object(b,['work_order_code','spool_code','specification_id','reason'],['planned_length_m','correct_task_order']);
  textField(b.work_order_code,128);textField(b.spool_code,128);idField(b.specification_id);textField(b.reason,1000);
  const explicitOrderCorrection=b.correct_task_order===true;
  const workOrderCode=b.work_order_code.trim(),spoolCode=b.spool_code.trim(),reason=b.reason.trim();
  const plannedRaw=b.planned_length_m===undefined||b.planned_length_m===null||String(b.planned_length_m).trim()===''?null:String(b.planned_length_m).trim();
  if(plannedRaw!==null){
   requireValue(/^\d{1,14}(\.\d{1,10})?$/.test(plannedRaw)&&new Decimal(plannedRaw).gt(0),'INVALID_INPUT','计划长度须为大于0的数字');
  }
  requireValue(version,'RESOURCE_VERSION_REQUIRED','需要If-Match版本',428);

  return this.tasks.command(ctx,key,{action:'task-production-info',id,b:{workOrderCode,spoolCode,specification_id:b.specification_id,planned_length_m:plannedRaw,reason, ...(explicitOrderCorrection?{correct_task_order:true}:{})},version},async db=>{
   const factory=ctx.actor.factory;
   await lock(db,'production:'+factory);
   const task=(await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2 FOR UPDATE',[id,factory])).rows[0];
   requireValue(task,'RESOURCE_NOT_FOUND','任务不存在',404);
   requireValue(String(task.version)===version.replaceAll('"',''),'RESOURCE_VERSION_MISMATCH','任务已变化，请刷新后重新核对',412);
   requireValue(task.state!=='CANCELLED','TASK_STATE_CONFLICT','已取消任务不可修改生产信息',409);

   const spec=await this.catalog!.getSpecification(factory,b.specification_id,db);
   requireValue(spec.enabled&&await this.catalog!.applicable(spec.id,task.process_id,task.metric_code,db),'TASK_BINDING_INVALID','所选规格未启用或不适用于当前检测项',422);
   if(task.recipe_version_id){
    await this.rules!.getSnapshot(factory,task.recipe_version_id,task.metric_code,task.data_environment,db,spec.id);
   }

   const partners=(await db.query('SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND (id=$2 OR acquisition_source_task_id=$2) ORDER BY id FOR UPDATE',[factory,task.acquisition_source_task_id||task.id])).rows;
   const partnerIds=partners.map((p:any)=>p.id as string);

   const beforeCtx=(await db.query(
    'SELECT s.id AS spool_id,s.spool_code,s.work_order_id,w.external_code,s.specification_id FROM m02.cable_spool s JOIN m02.work_order w ON w.id=s.work_order_id WHERE s.factory_id=$1 AND s.id=$2',
    [factory,task.spool_id]
   )).rows[0];

   let targetWo=(await db.query(
    `SELECT * FROM m02.work_order w WHERE w.factory_id=$1 AND w.external_code=$2
     AND NOT EXISTS (SELECT 1 FROM m02.inspection_task tx WHERE tx.factory_id=$1 AND (tx.work_order_id=w.id OR tx.original_work_order_id=w.id) AND tx.data_environment<>$4)
     AND NOT EXISTS (SELECT 1 FROM m02.material_identity mi JOIN m02.cable_spool cs ON cs.id=mi.spool_id WHERE mi.factory_id=$1 AND cs.work_order_id=w.id AND mi.data_environment<>$4)
     AND NOT ${woEnvIncompatibleSql('$4','w')}
     ORDER BY (w.id=$3) DESC,(w.source_system='PLATFORM') DESC,w.created_at DESC LIMIT 1 FOR UPDATE`,
    [factory,workOrderCode,task.work_order_id,task.data_environment]
   )).rows[0];
   if(!targetWo){
    const conflictingWo=(await db.query(
     `SELECT 1 FROM m02.work_order w WHERE w.factory_id=$1 AND w.external_code=$2
      AND (EXISTS (SELECT 1 FROM m02.inspection_task tx WHERE tx.factory_id=$1 AND (tx.work_order_id=w.id OR tx.original_work_order_id=w.id) AND tx.data_environment<>$3)
           OR EXISTS (SELECT 1 FROM m02.material_identity mi JOIN m02.cable_spool cs ON cs.id=mi.spool_id WHERE mi.factory_id=$1 AND cs.work_order_id=w.id AND mi.data_environment<>$3)
           OR ${woEnvIncompatibleSql('$3','w')}) LIMIT 1`,
     [factory,workOrderCode,task.data_environment]
    )).rowCount;
    requireValue(!conflictingWo,'SOURCE_NOT_ALLOWED','目标工单已关联其他数据来源的任务，不能跨来源混用',403);
    targetWo=(await db.query(
     `INSERT INTO m02.work_order(id,factory_id,source_system,external_code,specification_id,specification_ids) VALUES($1,$2,'PLATFORM',$3,$4,$5) RETURNING *`,
     [randomUUID(),factory,workOrderCode,spec.id,[spec.id]]
    )).rows[0];
   }else if(!targetWo.specification_ids.includes(spec.id)){
    targetWo=(await db.query(
     'UPDATE m02.work_order SET specification_ids=array_append(specification_ids,$2) WHERE id=$1 RETURNING *',
     [targetWo.id,spec.id]
    )).rows[0];
   }

   const otherTaskOnSpool=(await db.query(
    `SELECT 1 FROM m02.inspection_task WHERE factory_id=$1 AND (spool_id=$2 OR original_spool_id=$2) AND NOT(id=ANY($3::text[]))
     UNION ALL
     SELECT 1 FROM m02.material_identity WHERE factory_id=$1 AND spool_id=$2 AND data_environment<>$4
     LIMIT 1`,
    [factory,task.spool_id,partnerIds,task.data_environment]
   )).rowCount;

   let targetSpool=(await db.query(
    'SELECT * FROM m02.cable_spool WHERE factory_id=$1 AND work_order_id=$2 AND spool_code=$3 FOR UPDATE',
    [factory,targetWo.id,spoolCode]
   )).rows[0];

   if(targetSpool){
    requireValue(!targetSpool.canonical_spool_id,'SPOOL_GROUPED','目标盘已被归并，请填写主盘号',409);
    await assertSpoolGroupEnvCompatible(db,factory,targetSpool.id,task.data_environment);
    if(targetSpool.id===task.spool_id&&!otherTaskOnSpool&&targetSpool.specification_id!==spec.id){
     targetSpool=(await db.query('UPDATE m02.cable_spool SET specification_id=$2,version=version+1 WHERE id=$1 RETURNING *',[targetSpool.id,spec.id])).rows[0];
    }else{
     requireValue(targetSpool.specification_id===spec.id,'TASK_BINDING_INVALID','该盘号已登记为其他线缆规格，请使用新盘号或匹配的规格',409);
    }
   }else if(!otherTaskOnSpool){
    targetSpool=(await db.query(
     'UPDATE m02.cable_spool SET work_order_id=$2,spool_code=$3,specification_id=$4,version=version+1 WHERE id=$1 RETURNING *',
     [task.spool_id,targetWo.id,spoolCode,spec.id]
    )).rows[0];
   }else{
    targetSpool=(await db.query(
     'INSERT INTO m02.cable_spool(id,factory_id,work_order_id,spool_code,specification_id) VALUES($1,$2,$3,$4,$5) RETURNING *',
     [randomUUID(),factory,targetWo.id,spoolCode,spec.id]
    )).rows[0];
   }

   const afterCtx={
    spool_id:targetSpool.id,
    spool_code:targetSpool.spool_code,
    work_order_id:targetWo.id,
    external_code:targetWo.external_code,
    specification_id:spec.id,
    planned_length_m:plannedRaw,
    ...(explicitOrderCorrection?{task_order_corrected:true}:{}),
   };

   const changes=[];
   for(const member of partners){
    const updated=(await db.query(
     `UPDATE m02.inspection_task
      SET work_order_id=$2,spool_id=$3,specification_id=$4,planned_length_m=$5,version=version+1,association_version=association_version+1
      WHERE id=$1 RETURNING *`,
     [member.id,targetWo.id,targetSpool.id,spec.id,plannedRaw]
    )).rows[0];
    const change=(await db.query(
     `INSERT INTO m02.task_association_change(id,factory_id,task_id,association_version,task_version,before_context,after_context,reason,actor_id,request_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
     [randomUUID(),factory,member.id,updated.association_version,updated.version,JSON.stringify({...beforeCtx,planned_length_m:member.planned_length_m}),JSON.stringify(afterCtx),reason,ctx.actor.id,ctx.requestId]
    )).rows[0];
    await this.identity.audit(ctx,'TASK_PRODUCTION_INFO_UPDATED','TASK',member.id,{change_id:change.id,before:beforeCtx,after:afterCtx,reason},db);
    changes.push({task:updated,change});
   }
   return {...changes.find(c=>c.task.id===id),simultaneous_tasks:changes.map(c=>c.task)};
  });
 }
}
