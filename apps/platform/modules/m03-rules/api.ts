import type {PoolClient} from 'pg';
import Decimal from 'decimal.js';
import {pool} from '../../infrastructure/db';
import {ApiError} from '../../infrastructure/errors';
export const units:Record<string,string>={SHIELD_OVERLAP_RATE:'%',WIRE_GAP:'mm',OVALITY:'%',SHEATH_THICKNESS:'mm'};
export const unapproved={schema_version:'rule-snapshot.v1',method_id:null,method_version:null,approval_state:'UNAPPROVED',comparison:null,parameters:{}};
// Historical versions stay immutable; presentation text is independent of frozen rules.
export function recipePresentation<T extends {name?:string;standard_reference?:string}>(row:T):T {
 return {...row,name:row.name?.replaceAll('演示',''),standard_reference:row.standard_reference?.replaceAll('历史演示配置','初始配置')};
}
export class RuleApi{
 async get(factory:string,id:string,db:PoolClient|typeof pool=pool){const row=(await db.query(this.select+' WHERE r.factory_id=$1 AND r.id=$2',[factory,id])).rows[0];if(!row)throw new ApiError(404,'RESOURCE_NOT_FOUND','配方版本不存在');return recipePresentation(row);}
 private select=`SELECT r.*,m.group_id,m.code,m.name,m.version_number,m.unit,m.specification_ids,m.standard_reference,m.reason,m.actor_id,s.enabled,s.version FROM m03.recipe_version r JOIN m03.recipe_metadata m ON m.recipe_version_id=r.id JOIN m03.recipe_state s ON s.recipe_version_id=r.id`;
 async getSnapshot(factory:string,id:string|null,metric:string,environment:string,db:PoolClient|typeof pool=pool,specificationId?:string){
  if(!id)return structuredClone(unapproved);const row=await this.get(factory,id,db);
  if(row.metric_code!==metric)throw new ApiError(422,'RULE_NOT_APPROVED','配方与指标不匹配');
  if(!row.enabled)throw new ApiError(422,'RECIPE_DISABLED','所选配方版本已停用，请重新选择；已有任务保留原快照');
  if(row.approval_state==='TEST_ONLY'&&environment!=='SIMULATED')throw new ApiError(422,'RULE_NOT_APPROVED','未批准规则不能用于设备采集');
  if(row.specification_ids.length&&(!specificationId||!row.specification_ids.includes(specificationId)))throw new ApiError(422,'RECIPE_NOT_APPLICABLE','配方不适用于当前规格');
  return row.rule_snapshot;
 }
 async list(factory:string,db:PoolClient|typeof pool=pool){return (await db.query(this.select+' WHERE r.factory_id=$1 ORDER BY m.code,m.version_number DESC',[factory])).rows.map(recipePresentation);}
 /**
  * TASKNO01/02: the enabled recipe that applies to one specification, frozen as a rule snapshot.
  * Recipes written for that specification win over general ones. No applicable recipe → UNAPPROVED,
  * so records are stored without a verdict instead of being judged by a guessed rule.
  */
 async resolveForSpecification(factory:string,metric:string,environment:string,specificationId:string,db:PoolClient|typeof pool=pool):Promise<{recipeVersionId:string|null;ruleSnapshot:any}>{
  const none=()=>({recipeVersionId:null as string|null,ruleSnapshot:structuredClone(unapproved) as any});
  const row=(await db.query(`SELECT r.id FROM m03.recipe_version r JOIN m03.recipe_metadata m ON m.recipe_version_id=r.id JOIN m03.recipe_state s ON s.recipe_version_id=r.id
   WHERE r.factory_id=$1 AND r.metric_code=$2 AND s.enabled=true AND (cardinality(m.specification_ids)=0 OR $3=ANY(m.specification_ids))
    AND (($4='SIMULATED' AND r.approval_state IN ('APPROVED','TEST_ONLY')) OR r.approval_state='APPROVED')
   ORDER BY (r.approval_state='APPROVED') DESC,($3=ANY(m.specification_ids)) DESC,m.version_number DESC,r.created_at DESC LIMIT 1`,[factory,metric,specificationId,environment])).rows[0];
  if(!row?.id)return none();
  try{return {recipeVersionId:row.id as string,ruleSnapshot:await this.getSnapshot(factory,row.id,metric,environment,db,specificationId)};}catch{return none();}
 }
 evaluate(value:any,rule:any,environment:string){
  if(value.data_status!=='VALID')return {quality_result:'NOT_EVALUATED',reason_code:value.reason_code||'INVALID_DATA'};
  if(!rule?.comparison)return {quality_result:'NOT_EVALUATED',reason_code:'RULE_MISSING'};
  if(!['APPROVED','TEST_ONLY'].includes(rule.approval_state)||(rule.approval_state==='TEST_ONLY'&&environment!=='SIMULATED'))return {quality_result:'NOT_EVALUATED',reason_code:'METHOD_NOT_APPROVED'};
  const legacy:Record<string,{metric:string;method:string;unit:string}>={'sim02-ovality':{metric:'OVALITY',method:'test-by',unit:'%'},'sim02-shield_overlap_rate':{metric:'SHIELD_OVERLAP_RATE',method:'test-dg',unit:'%'},'sim02-wire_gap':{metric:'WIRE_GAP',method:'test-jx',unit:'mm'}};
  const alias=environment==='SIMULATED'?legacy[value.method_id]:undefined;
  if(rule.method_id!==value.method_id&&!(alias&&alias.metric===value.metric_code&&alias.method===rule.method_id&&alias.unit===value.unit))return {quality_result:'NOT_EVALUATED',reason_code:'METHOD_MISMATCH'};
  if(rule.parameters?.unit&&rule.parameters.unit!==value.unit)return {quality_result:'NOT_EVALUATED',reason_code:'UNIT_MISMATCH'};
  const x=new Decimal(value.value),c=rule.comparison;const ok=c.operator==='GE'?x.gte(c.lower):c.operator==='LE'?x.lte(c.upper):x.gte(c.lower)&&x.lte(c.upper);return {quality_result:ok?'PASS':'FAIL',reason_code:null};
 }
}
