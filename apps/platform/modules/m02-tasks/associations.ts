import {randomUUID} from 'node:crypto';
import Decimal from 'decimal.js';
import type {PoolClient} from 'pg';
import {lock,transaction} from '../../infrastructure/db';
import {object,idField,textField,requireValue} from '../../infrastructure/errors';
import {IdentityApi,type Actor,type Context} from '../m00-identity/api';
import {CatalogApi} from '../m01-catalog/api';
import {RuleApi} from '../m03-rules/api';
import {TaskApi} from './api';
import {isPendingOrigin,standInAddedSql} from './spec-rule';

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
   const contexts=(await db.query('SELECT s.id AS spool_id,s.spool_code,s.work_order_id,s.version AS spool_version,s.canonical_spool_id,w.external_code,s.specification_id FROM m02.cable_spool s JOIN m02.work_order w ON w.id=s.work_order_id WHERE s.factory_id=$1 AND s.id=ANY($2::text[])',[ctx.actor.factory,[task.spool_id,b.target_spool_id]])).rows;
   const before=contexts.find(s=>s.spool_id===task.spool_id),after=contexts.find(s=>s.spool_id===b.target_spool_id);
   requireValue(after,'RESOURCE_NOT_FOUND','目标盘不存在或无权访问',404);
   requireValue(String(after.spool_version)===b.target_spool_version,'RESOURCE_VERSION_MISMATCH','目标盘已变化，请刷新后重新核对',412);
   requireValue(!after.canonical_spool_id,'SPOOL_GROUPED','请选择归并后的主盘',409);
   requireValue(after.specification_id===task.specification_id,'TASK_BINDING_INVALID','目标盘与任务规格不一致',422);
   const mixed=(await db.query('SELECT 1 FROM m02.inspection_task WHERE factory_id=$1 AND spool_id IN(SELECT id FROM m02.cable_spool WHERE id=$2 OR canonical_spool_id=$2) AND data_environment<>$3 LIMIT 1',[ctx.actor.factory,after.spool_id,task.data_environment])).rowCount;
   requireValue(!mixed,'SOURCE_NOT_ALLOWED','目标盘不能混合不同数据来源的任务',403);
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
  object(b,['work_order_code','spool_code','specification_id','reason'],['planned_length_m']);
  textField(b.work_order_code,128);textField(b.spool_code,128);idField(b.specification_id);textField(b.reason,1000);
  const workOrderCode=b.work_order_code.trim(),spoolCode=b.spool_code.trim(),reason=b.reason.trim();
  const plannedRaw=b.planned_length_m===undefined||b.planned_length_m===null||String(b.planned_length_m).trim()===''?null:String(b.planned_length_m).trim();
  if(plannedRaw!==null){
   requireValue(/^\d{1,14}(\.\d{1,10})?$/.test(plannedRaw)&&new Decimal(plannedRaw).gt(0),'INVALID_INPUT','计划长度须为大于0的数字');
  }
  requireValue(version,'RESOURCE_VERSION_REQUIRED','需要If-Match版本',428);

  return this.tasks.command(ctx,key,{action:'task-production-info',id,b:{workOrderCode,spoolCode,specification_id:b.specification_id,planned_length_m:plannedRaw,reason},version},async db=>{
   const factory=ctx.actor.factory;
   await lock(db,'production:'+factory);
   const task=(await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2 FOR UPDATE',[id,factory])).rows[0];
   requireValue(task,'RESOURCE_NOT_FOUND','任务不存在',404);
   requireValue(String(task.version)===version.replaceAll('"',''),'RESOURCE_VERSION_MISMATCH','任务已变化，请刷新后重新核对',412);
   requireValue(task.state!=='CANCELLED','TASK_STATE_CONFLICT','已取消任务不可修改生产信息',409);

   const spec=await this.catalog!.getSpecification(factory,b.specification_id,db);
   requireValue(spec.enabled&&await this.catalog!.applicable(spec.id,task.process_id,task.metric_code,db),'TASK_BINDING_INVALID','所选规格未启用或不适用于当前检测项',422);
   if(task.recipe_version_id&&!isPendingOrigin(task)){
    await this.rules!.getSnapshot(factory,task.recipe_version_id,task.metric_code,task.data_environment,db,spec.id);
   }

   const partners=(await db.query('SELECT * FROM m02.inspection_task WHERE factory_id=$1 AND (id=$2 OR acquisition_source_task_id=$2) ORDER BY id FOR UPDATE',[factory,task.acquisition_source_task_id||task.id])).rows;
   const partnerIds=partners.map((p:any)=>p.id as string);

   // TASKNO02: a task created from a task number whose specification could not be matched carries no
   // usable rule ("规格待确认"). A person naming the specification here confirms it: the rule of that
   // specification is frozen as a new rule revision and decides every record received from now on.
   // Records already stored keep their "not evaluated" result until the person asks for re-evaluation.
   const origin=partners.filter(isPendingOrigin);
   const lastRevisions=origin.length?(await db.query('SELECT DISTINCT ON(task_id) task_id,revision,specification_id,recipe_version_id FROM m02.task_rule_revision WHERE factory_id=$1 AND task_id=ANY($2::text[]) ORDER BY task_id,revision DESC',[factory,origin.map((p:any)=>p.id)])).rows:[];
   const confirmations=new Map<string,{revision:number;recipeVersionId:string|null;ruleSnapshot:any}>();
   for(const member of origin){
    const last=lastRevisions.find((r:any)=>r.task_id===member.id);
    // Same specification again: nothing to do when its rule is already frozen. When it was confirmed
    // before a usable rule existed, saving again picks the rule up once there is one.
    if(last&&last.specification_id===spec.id&&last.recipe_version_id)continue;
    const resolved=await this.rules!.resolveForSpecification(factory,member.metric_code,member.data_environment,spec.id,db);
    if(last&&last.specification_id===spec.id&&!resolved.recipeVersionId)continue;
    confirmations.set(member.id,{revision:last?Number(last.revision)+1:1,...resolved});
   }
   const placeholderSpecIds=[...new Set(origin.filter((p:any)=>!lastRevisions.some((r:any)=>r.task_id===p.id)).map((p:any)=>p.specification_id as string))].filter(sid=>sid!==spec.id);

   const beforeCtx=(await db.query(
    'SELECT s.id AS spool_id,s.spool_code,s.work_order_id,w.external_code,s.specification_id FROM m02.cable_spool s JOIN m02.work_order w ON w.id=s.work_order_id WHERE s.factory_id=$1 AND s.id=$2',
    [factory,task.spool_id]
   )).rows[0];

   let targetWo=(await db.query(
    `SELECT * FROM m02.work_order WHERE factory_id=$1 AND external_code=$2 ORDER BY (id=$3) DESC,(source_system='PLATFORM') DESC,created_at DESC LIMIT 1 FOR UPDATE`,
    [factory,workOrderCode,task.work_order_id]
   )).rows[0];
   if(!targetWo){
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
    'SELECT 1 FROM m02.inspection_task WHERE factory_id=$1 AND spool_id=$2 AND NOT(id=ANY($3::text[])) LIMIT 1',
    [factory,task.spool_id,partnerIds]
   )).rowCount;

   let targetSpool=(await db.query(
    'SELECT * FROM m02.cable_spool WHERE factory_id=$1 AND work_order_id=$2 AND spool_code=$3 FOR UPDATE',
    [factory,targetWo.id,spoolCode]
   )).rows[0];

   if(targetSpool){
    requireValue(!targetSpool.canonical_spool_id,'SPOOL_GROUPED','目标盘已被归并，请填写主盘号',409);
    const mixed=(await db.query(
     'SELECT 1 FROM m02.inspection_task WHERE factory_id=$1 AND spool_id=$2 AND data_environment<>$3 LIMIT 1',
     [factory,targetSpool.id,task.data_environment]
    )).rowCount;
    requireValue(!mixed,'SOURCE_NOT_ALLOWED','目标盘不能混合不同数据来源的任务',403);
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
   };

   const changes=[];
   for(const member of partners){
    const confirmation=confirmations.get(member.id);
    const updated=(await db.query(
     `UPDATE m02.inspection_task
      SET work_order_id=$2,spool_id=$3,specification_id=$4,planned_length_m=$5,version=version+1,association_version=association_version+1${confirmation?',recipe_version_id=$6,rule_snapshot=$7':''}
      WHERE id=$1 RETURNING *`,
     confirmation?[member.id,targetWo.id,targetSpool.id,spec.id,plannedRaw,confirmation.recipeVersionId,JSON.stringify(confirmation.ruleSnapshot)]:[member.id,targetWo.id,targetSpool.id,spec.id,plannedRaw]
    )).rows[0];
    if(confirmation){
     await db.query(
      `INSERT INTO m02.task_rule_revision(id,factory_id,task_id,revision,specification_id,recipe_version_id,rule_snapshot,previous_specification_id,previous_recipe_version_id,previous_rule_snapshot,reason,actor_id,request_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [randomUUID(),factory,member.id,confirmation.revision,spec.id,confirmation.recipeVersionId,JSON.stringify(confirmation.ruleSnapshot),member.specification_id,member.recipe_version_id,JSON.stringify(member.rule_snapshot),reason,ctx.actor.id,ctx.requestId]
     );
     await this.identity.audit(ctx,'TASK_SPECIFICATION_CONFIRMED','TASK',member.id,{revision:confirmation.revision,specification_id:spec.id,recipe_version_id:confirmation.recipeVersionId,previous_specification_id:member.specification_id,previous_recipe_version_id:member.recipe_version_id,reason},db);
    }
    const change=(await db.query(
     `INSERT INTO m02.task_association_change(id,factory_id,task_id,association_version,task_version,before_context,after_context,reason,actor_id,request_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
     [randomUUID(),factory,member.id,updated.association_version,updated.version,JSON.stringify({...beforeCtx,planned_length_m:member.planned_length_m}),JSON.stringify(afterCtx),reason,ctx.actor.id,ctx.requestId]
    )).rows[0];
    await this.identity.audit(ctx,'TASK_PRODUCTION_INFO_UPDATED','TASK',member.id,{change_id:change.id,before:beforeCtx,after:afterCtx,reason},db);
    changes.push({task:updated,change});
   }
   // The stand-in specification of a pending task was only added to its work order for structure.
   // Once confirmed, drop it from the order the task was created in (and from the target order when
   // that one also only got it as a stand-in), unless a cable or task of the order still carries it.
   if(placeholderSpecIds.length){
    for(const orderId of new Set([task.work_order_id as string,targetWo.id as string])){
     for(const sid of placeholderSpecIds){
      const addedHere=orderId===task.work_order_id&&origin.some((p:any)=>p.specification_id===sid&&p.context_snapshot.specification_pending.order_specification_added===true);
      await db.query(
       `UPDATE m02.work_order w SET specification_ids=array_remove(w.specification_ids,$3)
        WHERE w.factory_id=$1 AND w.id=$2 AND $3=ANY(w.specification_ids) AND cardinality(w.specification_ids)>1
         AND ($4::boolean OR ${standInAddedSql('w','$3')})
         AND NOT EXISTS(SELECT 1 FROM m02.cable_spool s WHERE s.work_order_id=w.id AND s.specification_id=$3)
         AND NOT EXISTS(SELECT 1 FROM m02.inspection_task t WHERE t.work_order_id=w.id AND t.specification_id=$3)`,
       [factory,orderId,sid,addedHere]
      );
     }
    }
   }
   const own=confirmations.get(id);
   return {...changes.find(c=>c.task.id===id),simultaneous_tasks:changes.map(c=>c.task),...(own?{specification_confirmed:{revision:own.revision,specification_id:spec.id,rule_available:own.recipeVersionId!==null}}:{})};
  });
 }
 /**
  * TASKNO02: give the earlier "not evaluated" records of a task a verdict with the rule a person
  * confirmed. M02 owns the command (idempotency, task lock, audit); the measurement facts belong to
  * M04, so the caller passes the M04 step and it runs inside this transaction on the same handle.
  */
 async reevaluate(ctx:Context,id:string,b:any,key:string,run:(db:PoolClient,task:any,revision:any,reason:string)=>Promise<{reevaluated:number;passed:number;failed:number;unchanged:number}>){
  idField(id);object(b,['reason']);textField(b.reason,1000);const reason=b.reason.trim();
  return this.tasks.command(ctx,key,{action:'task-reevaluate',id,reason},async db=>{
   const factory=ctx.actor.factory;
   const task=(await db.query('SELECT * FROM m02.inspection_task WHERE id=$1 AND factory_id=$2 FOR UPDATE',[id,factory])).rows[0];
   requireValue(task,'RESOURCE_NOT_FOUND','任务不存在',404);
   requireValue(task.state!=='CANCELLED','TASK_STATE_CONFLICT','已取消的任务不能重算',409);
   const revision=(await db.query('SELECT * FROM m02.task_rule_revision WHERE factory_id=$1 AND task_id=$2 ORDER BY revision DESC LIMIT 1',[factory,id])).rows[0];
   requireValue(revision,'TASK_SPECIFICATION_PENDING','请先确认这个任务的规格，再重算',409);
   requireValue(revision.rule_snapshot?.comparison&&revision.rule_snapshot.approval_state!=='UNAPPROVED','RULE_REQUIRED','这个规格还没有可用的检测标准，暂时无法重算',422);
   const result=await run(db,task,revision,reason);
   await this.identity.audit(ctx,'TASK_RECORDS_REEVALUATED','TASK',id,{revision:revision.revision,specification_id:revision.specification_id,recipe_version_id:revision.recipe_version_id,...result,reason},db);
   return {task_id:id,revision:revision.revision,specification_id:revision.specification_id,...result};
  });
 }
}
