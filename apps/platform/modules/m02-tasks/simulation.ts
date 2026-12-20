import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {parseModelDims} from './cable-model';
import {lock} from '../../infrastructure/db';
import {ApiError,object,requireValue,idField,textField} from '../../infrastructure/errors';
import {allow,type Actor} from '../m00-identity/api';
import {
 SIM_DISPATCH_STORE_ACTOR,
 appendSimDispatchStoreEvent,
 escapeSimLike,
 inspectLegacyExtDispatchRow,
 listLegacyOwnedExtDispatches,
 promoteLegacyOwnedExtDispatchForLine,
 readSimDispatchOrder,
} from './sim-dispatch-own';

function formatRuleSummary(ruleSnapshot:any,unitFallback:string):string|null{
 const c=ruleSnapshot?.comparison;
 if(!c||!['APPROVED','TEST_ONLY'].includes(ruleSnapshot?.approval_state))return null;
 const u=ruleSnapshot?.parameters?.unit||unitFallback||'';
 const trim=(v:any)=>String(v??'').replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'');
 if(c.operator==='LE'&&c.upper!==null&&c.upper!==undefined)return `≤ ${trim(c.upper)}${u?' '+u:''}`;
 if(c.operator==='GE'&&c.lower!==null&&c.lower!==undefined)return `≥ ${trim(c.lower)}${u?' '+u:''}`;
 if(c.operator==='BETWEEN'&&c.lower!==null&&c.upper!==null)return `${trim(c.lower)} ~ ${trim(c.upper)}${u?' '+u:''}`;
 return null;
}

function cleanLineField(value:unknown,label:string,maxLen:number,required=false):string|null{
 if(value===null||value===undefined||value===''){
  requireValue(!required,'INVALID_INPUT',`请填写${label}`);
  return null;
 }
 requireValue(typeof value==='string','INVALID_INPUT',`${label}格式无效`);
 const trimmed=(value as string).trim();
 if(!trimmed){
  requireValue(!required,'INVALID_INPUT',`请填写${label}`);
  return null;
 }
 requireValue(trimmed.length<=maxLen&&!/[\x00-\x1f\x7f]/.test(trimmed),'INVALID_INPUT',`${label}长度须为1～${maxLen}字符且不含控制字符`);
 return trimmed;
}

function assertSimDispatchPrefix(lineId:string){
 requireValue(
  /^SIM-[A-Za-z0-9._:-]{1,124}$/i.test(lineId),
  'SIM_PREFIX_REQUIRED',
  '模拟客户任务单号须以 SIM- 开头（仅含字母、数字、连字符、下划线、点号或冒号），与真实排产单物理隔离',
  400
 );
}

function optionalPositiveDecimal(value:unknown,label:string,max:number):string|null{
 if(value===null||value===undefined||value==='')return null;
 const n=Number(value);
 requireValue(Number.isFinite(n)&&n>0&&n<=max,'INVALID_INPUT',`${label}须为大于0的有效数字`);
 return String(value).trim();
}

export class SimulationQueries {
 async catalog(actor:Actor,q:Record<string,string>,sampled:string[],db:PoolClient){
  allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持查询此接入目录',403);
  object(q,[],['page','limit','q','status','id']);const page=Number(q.page||1),limit=Number(q.limit||20);
  requireValue(Number.isSafeInteger(page)&&page>0&&page<=100000&&Number.isSafeInteger(limit)&&limit>0&&limit<=100);
  if(q.q)textField(q.q,128);if(q.id)idField(q.id);requireValue(!q.status||['all','pending','tested'].includes(q.status));
  const values:any[]=[actor.factory,actor.devices,sampled],where=['TRUE'];
  if(q.id){values.push(q.id);where.push(`r.id=$${values.length}`);}
  if(q.q){values.push('%'+escapeSimLike(q.q.trim())+'%');where.push(`concat_ws(' ',r.spool_code,r.external_code,r.id) ILIKE $${values.length}`);}
  if(q.status&&q.status!=='all')where.push(q.status==='tested'?'r.has_samples':'NOT r.has_samples');
  const cte=`WITH members AS(SELECT s.*,coalesce(s.canonical_spool_id,s.id) root_id,w.external_code FROM m02.cable_spool s JOIN m02.work_order w ON w.id=s.work_order_id WHERE s.factory_id=$1),
  roots AS(SELECT s.* FROM members s WHERE s.canonical_spool_id IS NULL AND NOT EXISTS(SELECT 1 FROM m02.inspection_task x JOIN members m ON m.id=x.spool_id WHERE m.root_id=s.id AND x.data_environment='REAL')),
  scoped AS(SELECT t.*,m.root_id FROM m02.inspection_task t JOIN members m ON m.id=t.spool_id WHERE t.factory_id=$1 AND t.acquisition_source_task_id IS NULL AND t.data_environment='SIMULATED' AND t.device_id=ANY($2::text[])),
  counts AS(SELECT s.*,count(t.id)::int task_count,count(t.id) FILTER(WHERE t.state='RUNNING')::int running_count,count(t.id) FILTER(WHERE t.state='CREATED')::int waiting_count,count(t.id) FILTER(WHERE t.state='ENDED')::int ended_count,coalesce(bool_or(t.id=ANY($3::text[])),false) has_samples FROM roots s LEFT JOIN scoped t ON t.root_id=s.id GROUP BY s.id,s.factory_id,s.work_order_id,s.spool_code,s.created_at,s.version,s.canonical_spool_id,s.root_id,s.external_code,s.specification_id),filtered AS(SELECT r.* FROM counts r WHERE ${where.join(' AND ')})`;
  const total=(await db.query(cte+' SELECT count(*)::int n FROM filtered',values)).rows[0].n;
  const items=(await db.query(cte+` SELECT * FROM filtered ORDER BY created_at DESC,id DESC LIMIT $${values.length+1} OFFSET $${values.length+2}`,[...values,limit,(page-1)*limit])).rows;
  const ids=items.map(r=>r.id);
  const tasks=(await db.query(`WITH ranked AS(SELECT t.id,t.task_code,t.spool_id,t.work_order_id,t.device_id,t.metric_code,t.state,t.version,t.planned_length_m,(SELECT jsonb_build_object('id',ht.id,'task_code',ht.task_code,'state',ht.state,'metric_code',ht.metric_code) FROM m02.inspection_task ht WHERE ht.factory_id=t.factory_id AND ht.acquisition_source_task_id=t.id) AS companion_task,coalesce(s.canonical_spool_id,s.id) root_id,row_number() OVER(PARTITION BY coalesce(s.canonical_spool_id,s.id) ORDER BY (t.state='RUNNING') DESC,t.created_at DESC,t.id) n FROM m02.inspection_task t JOIN m02.cable_spool s ON s.id=t.spool_id WHERE t.factory_id=$1 AND t.acquisition_source_task_id IS NULL AND t.data_environment='SIMULATED' AND t.device_id=ANY($2::text[]) AND coalesce(s.canonical_spool_id,s.id)=ANY($3::text[])) SELECT * FROM ranked WHERE n<=200 ORDER BY root_id,n`,[actor.factory,actor.devices,ids])).rows;
  return {items:items.map(s=>({...s,tasks:tasks.filter(t=>t.root_id===s.id),tasks_truncated:s.task_count>200})),total,page,limit,as_of:new Date().toISOString()};
 }

 private async assertNotRealOrExternalOrder(factoryId:string,lineId:string,workOrderCode:string,spoolCode:string|null,db:PoolClient,mode:'create'|'update'|'seed'){
  // 1. Never conflict with any REAL task/order/spool in this factory.
  const realHit=(await db.query(
   `SELECT 1 FROM m02.odm_order_binding o
    JOIN m02.inspection_task t ON t.id=o.task_id
    WHERE o.factory_id=$1 AND o.line_id=$2 AND t.data_environment='REAL'
    UNION ALL
    SELECT 1 FROM m02.inspection_task t
    JOIN m02.work_order w ON w.id=t.work_order_id
    JOIN m02.cable_spool s ON s.id=t.spool_id
    WHERE t.factory_id=$1 AND t.data_environment='REAL'
      AND (w.external_code IN ($2,$3) OR s.spool_code=$2 OR ($4::text IS NOT NULL AND s.spool_code=$4) OR t.task_code=$2)
    UNION ALL
    SELECT 1 FROM m02.work_order w
    WHERE w.factory_id=$1 AND w.source_system='PLATFORM' AND w.external_code IN ($2,$3)
    LIMIT 1`,
   [factoryId,lineId,workOrderCode,spoolCode]
  )).rowCount;
  if(realHit){
   throw new ApiError(409,'REAL_ORDER_PROTECTED','所填单号、工单号或盘号已归属平台正式工单或真实产线任务，请更换模拟单号');
  }

  // 2. Also inspect read-only external ERP table ext_read.incoming_dispatch_order:
  // if ERP owns lineId (or legacy row lacks digest verification / belongs to another factory), refuse to shadow/overwrite it!
  const legacyExt=await inspectLegacyExtDispatchRow(lineId,db);
  if(legacyExt.exists&&(!legacyExt.isVerifiedSimOwned||legacyExt.ownerFactoryId!==factoryId)){
   if(mode==='create'){
    throw new ApiError(409,'DISPATCH_ALREADY_EXISTS','外部客户派工同步表中已存在该单号，请更换模拟任务单号');
   }
   throw new ApiError(403,'EXTERNAL_DISPATCH_READONLY','该任务单号属于外部客户派工同步表，模拟环境禁止覆盖或删除');
  }
 }

 async dispatchContext(actor:Actor,catalogData:any,recipes:any[],q:Record<string,string>,db:PoolClient){
  allow(actor,'device:ingest','DEVICE');
  requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持查询模拟派工单',403);
  object(q,[],['q','line_id','limit']);
  const limit=q.limit?Number(q.limit):100;
  requireValue(Number.isSafeInteger(limit)&&limit>=1&&limit<=200,'INVALID_INPUT','查询条数须在1～200之间');
  const searchQ=q.q?cleanLineField(q.q,'搜索关键词',128,false):null;
  const exactLineId=q.line_id?cleanLineField(q.line_id,'任务单号',128,false):null;

  const devices=((catalogData.device||[]) as any[]).filter(d=>d.data_environment==='SIMULATED'&&actor.devices.includes(d.id));
  const specs=((catalogData.product_specification||[]) as any[]);
  const applicability=((catalogData.specification_applicability||[]) as any[]);
  const enabledRecipes=(recipes||[]).filter((r:any)=>r.enabled&&['APPROVED','TEST_ONLY'].includes(r.approval_state));

  const hasProfileTable=Boolean((await db.query("SELECT to_regclass('m02.discovery_profile') AS reg")).rows[0]?.reg);
  const discoveryRows=hasProfileTable&&actor.devices.length
   ?(await db.query('SELECT device_id,specification_id,recipe_version_id FROM m02.discovery_profile WHERE factory_id=$1 AND device_id=ANY($2::text[])',[actor.factory,actor.devices])).rows
   :[];
  const discoveryByDevice=new Map<string,{specification_id:string|null;recipe_version_id:string|null}>(
   discoveryRows.map((r:any)=>[r.device_id,{specification_id:r.specification_id||null,recipe_version_id:r.recipe_version_id||null}])
  );

  const pickRecipe=(metric:string,specId:string,deviceId?:string)=>{
   if(deviceId){
    const prof=discoveryByDevice.get(deviceId);
    if(prof?.specification_id===specId&&prof.recipe_version_id){
     const profRec=enabledRecipes.find((r:any)=>r.id===prof.recipe_version_id&&r.metric_code===metric&&(!r.specification_ids?.length||r.specification_ids.includes(specId)));
     if(profRec)return profRec;
    }
   }
   const candidates=enabledRecipes
    .filter((r:any)=>r.metric_code===metric&&(!r.specification_ids?.length||r.specification_ids.includes(specId)))
    .sort((a:any,b:any)=>
     Number(b.approval_state==='APPROVED')-Number(a.approval_state==='APPROVED')||
     Number(Boolean(b.specification_ids?.includes(specId)))-Number(Boolean(a.specification_ids?.includes(specId)))||
     Number(b.version_number||0)-Number(a.version_number||0)
    );
   return candidates[0]||null;
  };

  const hasExtTable=Boolean((await db.query("SELECT to_regclass('ext_read.incoming_dispatch_order') AS reg")).rows[0]?.reg);
  const legacyOwnedDispatches=hasExtTable?await listLegacyOwnedExtDispatches(actor.factory,db):[];
  const legacyOwnedExtLines=legacyOwnedDispatches.map(r=>r.line_id);
  const legacyOwnedExtSet=new Set<string>(legacyOwnedExtLines);

  // Read simulated dispatch orders SOLELY in READ ONLY mode from factory-scoped m02.command_receipt (SIMULATED_DISPATCH_STORE),
  // seamlessly merging any un-overwritten pre-upgrade legacy rows that don't yet have a store event, with PG-side filtering & LIMIT!
  const cteArgs:any[]=[actor.factory,SIM_DISPATCH_STORE_ACTOR,JSON.stringify(legacyOwnedDispatches)];
  const whereClauses=["s.op<>'DELETE'"];
  if(hasExtTable){
   cteArgs.push(legacyOwnedExtLines);
   whereClauses.push(`NOT EXISTS (SELECT 1 FROM ext_read.incoming_dispatch_order ext WHERE ext.line_id=s.line_id AND NOT (ext.line_id=ANY($${cteArgs.length}::text[])))`);
  }
  if(searchQ){
   cteArgs.push('%'+escapeSimLike(searchQ)+'%');
   const idx=cteArgs.length;
   if(exactLineId){
    cteArgs.push(exactLineId);
    whereClauses.push(`(s.line_id=$${idx+1} OR concat_ws(' ',s.line_id,s.work_order_code,s.spool_code,s.specification_code,s.cable_model) ILIKE $${idx})`);
   }else{
    whereClauses.push(`concat_ws(' ',s.line_id,s.work_order_code,s.spool_code,s.specification_code,s.cable_model) ILIKE $${idx}`);
   }
  }

  const storeCte=`WITH store_events AS (
    SELECT DISTINCT ON (response->>'line_id')
      response->>'line_id' AS line_id,
      response->>'work_order_code' AS work_order_code,
      response->>'spool_code' AS spool_code,
      response->>'specification_code' AS specification_code,
      response->>'voltage_kv' AS voltage_kv,
      response->>'conductor_area_mm2' AS conductor_area_mm2,
      CASE WHEN jsonb_typeof(response->'core_count')='number' THEN (response->>'core_count')::int ELSE NULL END AS core_count,
      response->>'cable_model' AS cable_model,
      response->>'planned_length_m' AS planned_length_m,
      response->>'op' AS op,
      response->>'updated_at' AS updated_at,
      created_at AS raw_created_at
    FROM m02.command_receipt
    WHERE factory_id=$1 AND actor_id=$2
    ORDER BY response->>'line_id',created_at DESC,command_key DESC
   ),
   legacy_fallback AS (
    SELECT
      j->>'line_id' AS line_id,
      j->>'work_order_code' AS work_order_code,
      j->>'spool_code' AS spool_code,
      j->>'specification_code' AS specification_code,
      j->>'voltage_kv' AS voltage_kv,
      j->>'conductor_area_mm2' AS conductor_area_mm2,
      CASE WHEN jsonb_typeof(j->'core_count')='number' THEN (j->>'core_count')::int ELSE NULL END AS core_count,
      j->>'cable_model' AS cable_model,
      j->>'planned_length_m' AS planned_length_m,
      j->>'op' AS op,
      j->>'updated_at' AS updated_at,
      (j->>'raw_created_at')::timestamptz AS raw_created_at
    FROM jsonb_array_elements($3::jsonb) AS j
    WHERE NOT EXISTS (SELECT 1 FROM store_events se WHERE se.line_id=(j->>'line_id'))
   ),
   latest_store AS (
    SELECT * FROM store_events
    UNION ALL
    SELECT * FROM legacy_fallback
   ),
   filtered_store AS (
    SELECT * FROM latest_store s WHERE ${whereClauses.join(' AND ')}
   )`;

  const totalAuthorized=Number((await db.query(storeCte+' SELECT count(*)::int AS n FROM filtered_store',cteArgs)).rows[0]?.n||0);
  const listArgs=[...cteArgs];
  const orderByExact=exactLineId
   ?(()=>{listArgs.push(exactLineId);return `(line_id=$${listArgs.length}) DESC,`;})()
   :'';
  listArgs.push(limit);
  const rawOrders=(await db.query(
   `${storeCte}
    SELECT line_id,work_order_code,spool_code,specification_code,voltage_kv,conductor_area_mm2,
           core_count,cable_model,planned_length_m,updated_at
    FROM filtered_store
    ORDER BY ${orderByExact}raw_created_at DESC,line_id ASC
    LIMIT $${listArgs.length}`,
   listArgs
  )).rows;

  const lineIds=rawOrders.map((r:any)=>r.line_id as string);

  // Query 1: Unbounded exact bound tasks for all returned orders (zero LIMIT truncation across multi-device/multi-order setups).
  const orderTasksRaw=lineIds.length
   ?(await db.query(
     `SELECT o.line_id,o.device_id,o.metric_code,t.id AS task_id,t.task_code,t.state,t.specification_id,
             t.recipe_version_id,t.rule_snapshot,t.context_snapshot,
             s.spool_code,w.external_code AS work_order_code,
             to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
      FROM m02.odm_order_binding o
      JOIN m02.inspection_task t ON t.id=o.task_id
      JOIN m02.cable_spool s ON s.id=t.spool_id
      JOIN m02.work_order w ON w.id=t.work_order_id
      WHERE o.factory_id=$1 AND o.device_id=ANY($2::text[]) AND t.data_environment='SIMULATED' AND o.line_id=ANY($3::text[])
      ORDER BY t.created_at DESC,t.task_code DESC`,
     [actor.factory,actor.devices,lineIds]
    )).rows
   :[];

  // Query 2: Latest 100 auto-bound tasks for lines not in the current returned page.
  const unboundTasksRaw=(await db.query(
   `SELECT o.line_id,o.device_id,o.metric_code,t.id AS task_id,t.task_code,t.state,t.specification_id,
           t.recipe_version_id,t.rule_snapshot,t.context_snapshot,
           s.spool_code,w.external_code AS work_order_code,
           to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM m02.odm_order_binding o
    JOIN m02.inspection_task t ON t.id=o.task_id
    JOIN m02.cable_spool s ON s.id=t.spool_id
    JOIN m02.work_order w ON w.id=t.work_order_id
    WHERE o.factory_id=$1
      AND o.device_id=ANY($2::text[])
      AND t.data_environment='SIMULATED'
      AND NOT (o.line_id=ANY($3::text[]))
    ORDER BY t.created_at DESC,t.task_code DESC
    LIMIT 100`,
   [actor.factory,actor.devices,lineIds]
  )).rows;

  const enrichTaskRule=(t:any)=>({
   ...t,
   frozen_rule_summary:formatRuleSummary(t.rule_snapshot,t.metric_code==='WIRE_GAP'?'mm':'%'),
   frozen_unapproved:t.rule_snapshot?.approval_state==='UNAPPROVED',
  });
  const orderTasks=orderTasksRaw.map(enrichTaskRule);
  const unboundTasks=unboundTasksRaw.map(enrichTaskRule);

  const evaluateMatchForDevice=(row:any,dev:any)=>{
   const isApp=(specId:string)=>applicability.some((a:any)=>a.specification_id===specId&&a.process_id===dev.process_id&&a.metric_code===dev.metric_code);
   const rawCode=typeof row.specification_code==='string'?row.specification_code.trim().toLowerCase():'';
   let matched:any=null;
   let ambiguous=false;
   if(rawCode){
    matched=specs.find(s=>
     s.enabled&&isApp(s.id)&&(
      String(s.id).toLowerCase()===rawCode||
      String(s.code).toLowerCase()===rawCode||
      String(s.source_metadata?.customerCode||'').toLowerCase()===rawCode
     )
    )||null;
   }
   if(!matched){
    const parsed=parseModelDims(row.cable_model);
    const vKv=row.voltage_kv!==null&&row.voltage_kv!==undefined?Number(row.voltage_kv):parsed.voltageKv;
    const area=row.conductor_area_mm2!==null&&row.conductor_area_mm2!==undefined?Number(row.conductor_area_mm2):parsed.areaMm2;
    const cores=row.core_count!==null&&row.core_count!==undefined?Number(row.core_count):(parsed.cores||1);
    if(vKv&&area&&Number.isFinite(vKv)&&Number.isFinite(area)){
     const hits=specs.filter(s=>
      s.enabled&&isApp(s.id)&&
      Number(s.voltage_kv)===vKv&&
      Number(s.conductor_area_mm2)===area&&
      Number(s.core_count)===cores
     );
     if(hits.length===1)matched=hits[0];
     else if(hits.length>1)ambiguous=true;
    }
   }
   const existingTask=orderTasks.find((t:any)=>t.line_id===row.line_id&&t.device_id===dev.id);
   if(matched){
    const rec=pickRecipe(dev.metric_code,matched.id,dev.id);
    const unit=dev.metric_code==='WIRE_GAP'?'mm':'%';
    const predictedSummary=rec?formatRuleSummary(rec.rule_snapshot,unit):null;
    const effectiveSummary=existingTask?(existingTask.frozen_rule_summary??null):predictedSummary;
    return {
     device_id:dev.id,
     metric_code:dev.metric_code,
     status:rec?'MATCHED':'NO_RECIPE',
     specification_id:matched.id,
     specification_code:matched.code,
     specification_name:matched.name,
     recipe_version_id:rec?.id||null,
     predicted_rule_summary:predictedSummary,
     frozen_rule_summary:existingTask?.frozen_rule_summary??null,
     frozen_unapproved:Boolean(existingTask?.frozen_unapproved),
     rule_source:existingTask?'TASK_FROZEN':'PREDICTED',
     rule_summary:effectiveSummary,
    };
   }
   return {
    device_id:dev.id,
    metric_code:dev.metric_code,
    status:ambiguous?'AMBIGUOUS':'UNMATCHED',
    specification_id:null,
    specification_code:null,
    specification_name:null,
    recipe_version_id:null,
    predicted_rule_summary:null,
    frozen_rule_summary:existingTask?.frozen_rule_summary??null,
    frozen_unapproved:Boolean(existingTask?.frozen_unapproved),
    rule_source:existingTask?'TASK_FROZEN':'PREDICTED',
    rule_summary:existingTask?(existingTask.frozen_rule_summary??null):null,
   };
  };

  const odmDevices=devices.filter(d=>['WIRE_GAP','SHIELD_OVERLAP_RATE'].includes(d.metric_code));
  const orders=rawOrders.map((row:any)=>({
   ...row,
   real_protected:false,
   simulator_owned:true,
   matches:odmDevices.map(dev=>evaluateMatchForDevice(row,dev)),
   tasks:orderTasks.filter((t:any)=>t.line_id===row.line_id),
  }));

  const availableSpecs=specs
   .filter((s:any)=>s.enabled)
   .map((s:any)=>{
    const metrics=[...new Set(applicability.filter((a:any)=>a.specification_id===s.id).map((a:any)=>a.metric_code as string))];
    const rulesByMetric:Record<string,string|null>={};
    for(const m of metrics){
     const devForMetric=devices.find(d=>d.metric_code===m);
     const rec=pickRecipe(m,s.id,devForMetric?.id);
     rulesByMetric[m]=rec?formatRuleSummary(rec.rule_snapshot,m==='WIRE_GAP'||m==='SHEATH_THICKNESS'?'mm':'%'):null;
    }
    return {
     id:s.id,
     code:s.code,
     name:s.name,
     voltage_kv:s.voltage_kv!==null?String(s.voltage_kv):null,
     conductor_area_mm2:s.conductor_area_mm2!==null?String(s.conductor_area_mm2):null,
     core_count:s.core_count,
     shield_structure:s.shield_structure,
     applicable_metrics:metrics,
     rules_by_metric:rulesByMetric,
    };
   });

  const bjtParts=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
  const getPart=(t:string)=>bjtParts.find(p=>p.type===t)?.value||'01';
  const todayPrefix=`SIM-RW-${getPart('year')}${getPart('month')}${getPart('day')}-`;

  const ownedTodayRows=(await db.query(
   `WITH latest_today AS (
     SELECT DISTINCT ON (response->>'line_id')
       response->>'line_id' AS line_id,
       response->>'op' AS op
     FROM m02.command_receipt
     WHERE factory_id=$1 AND actor_id=$2 AND command_key LIKE $3 ESCAPE '\\'
     ORDER BY response->>'line_id',created_at DESC,command_key DESC
    )
    SELECT line_id,op FROM latest_today`,
   [actor.factory,SIM_DISPATCH_STORE_ACTOR,escapeSimLike(todayPrefix)+'%']
  )).rows;

  const extTodayRows=hasExtTable
   ?(await db.query('SELECT line_id FROM ext_read.incoming_dispatch_order WHERE line_id LIKE $1 ESCAPE \'\\\'',[escapeSimLike(todayPrefix)+'%'])).rows
   :[];
  const boundTodayRows=(await db.query(
   'SELECT DISTINCT line_id FROM m02.odm_order_binding WHERE factory_id=$1 AND line_id LIKE $2 ESCAPE \'\\\'',
   [actor.factory,escapeSimLike(todayPrefix)+'%']
  )).rows;
  const extTodaySet=new Set<string>(extTodayRows.map((r:any)=>String(r.line_id)).filter(lid=>!legacyOwnedExtSet.has(lid)));
  const boundTodaySet=new Set<string>(boundTodayRows.map((r:any)=>String(r.line_id)));
  const legacyTodayOwned=[...legacyOwnedExtSet].filter(lid=>lid.startsWith(todayPrefix));
  const storeDeletedToday=new Set<string>(ownedTodayRows.filter((r:any)=>r.op==='DELETE').map((r:any)=>String(r.line_id)));
  const activeStoreToday=ownedTodayRows.filter((r:any)=>r.op!=='DELETE').map((r:any)=>String(r.line_id));
  const ownedToday=new Set<string>(
   [...activeStoreToday,...legacyTodayOwned.filter(lid=>!storeDeletedToday.has(lid))].filter(lid=>!extTodaySet.has(lid))
  );
  const occupiedAll=new Set<string>([...ownedToday,...extTodaySet,...boundTodaySet]);

  let maxSeq=0;
  for(const lid of occupiedAll){
   const tail=lid.slice(todayPrefix.length);
   if(/^\d+$/.test(tail)){
    const n=Number(tail);
    if(Number.isSafeInteger(n)&&n<90&&n>maxSeq)maxSeq=n;
   }
  }
  const allocFree=(startFrom:number,step=1)=>{
   let n=startFrom;
   while(n>0&&n<10000){
    const cand=`${todayPrefix}${String(n).padStart(2,'0')}`;
    if(!occupiedAll.has(cand)){
     occupiedAll.add(cand);
     return cand;
    }
    n+=step;
   }
   return `${todayPrefix}${randomUUID().slice(0,6).toUpperCase()}`;
  };
  const pickSeed=(preferredSuffix:string,fallbackStart:number,step=1)=>{
   const pref=`${todayPrefix}${preferredSuffix}`;
   if(ownedToday.has(pref))return pref;
   if(!occupiedAll.has(pref)){
    occupiedAll.add(pref);
    return pref;
   }
   return allocFree(fallbackStart,step);
  };
  const ownedSorted=[...ownedToday].sort();
  const seedLineIds=ownedSorted.length>=3
   ?[ownedSorted[0],ownedSorted[1],ownedSorted[ownedSorted.length-1]]
   :[pickSeed('01',maxSeq+1,1),pickSeed('02',maxSeq+1,1),pickSeed('99',98,-1)];

  const occupiedReal=new Set<string>([...ownedToday,...extTodaySet,...boundTodaySet]);
  let seq=maxSeq+1;
  let nextSuggestedLineId=`${todayPrefix}${String(seq).padStart(2,'0')}`;
  while(occupiedReal.has(nextSuggestedLineId)||seq===99){
   seq++;
   nextSuggestedLineId=`${todayPrefix}${String(seq).padStart(2,'0')}`;
  }

  return {
   dispatch_table_ready:true,
   factory_id:actor.factory,
   total_orders:totalAuthorized,
   truncated:totalAuthorized>orders.length,
   next_suggested_line_id:nextSuggestedLineId,
   seed_line_ids:seedLineIds,
   devices:devices.map(d=>({id:d.id,code:d.code,name:d.name,model:d.model,metric_code:d.metric_code,process_id:d.process_id,enabled:d.enabled})),
   specifications:availableSpecs,
   orders,
   unbound_auto_tasks:unboundTasks,
   as_of:new Date().toISOString(),
  };
 }

 async upsertDispatchOrder(actor:Actor,b:any,db:PoolClient){
  allow(actor,'device:ingest','DEVICE');
  requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持写入模拟派工单',403);
  object(b,['line_id','work_order_code'],['spool_code','specification_code','voltage_kv','conductor_area_mm2','core_count','cable_model','planned_length_m','mode']);
  const mode=String(b.mode||'create') as 'create'|'update'|'seed';
  requireValue(['create','update','seed'].includes(mode),'INVALID_INPUT','保存模式须为 create、update 或 seed');

  const lineId=cleanLineField(b.line_id,'任务单号',128,true)!;
  assertSimDispatchPrefix(lineId);
  const workOrderCode=cleanLineField(b.work_order_code,'工单号',128,true)!;
  const spoolCode=cleanLineField(b.spool_code,'盘号',128,false);
  const specCode=cleanLineField(b.specification_code,'线缆规格编码',64,false);
  const cableModel=cleanLineField(b.cable_model,'线缆规格型号',128,false);
  const voltageKv=optionalPositiveDecimal(b.voltage_kv,'电压等级(kV)',1000);
  const areaMm2=optionalPositiveDecimal(b.conductor_area_mm2,'导体截面(mm²)',100000);
  const plannedLengthM=optionalPositiveDecimal(b.planned_length_m,'计划米数(m)',1000000);
  let coreCount:number|null=1;
  if(b.core_count!==undefined&&b.core_count!==null&&b.core_count!==''){
   const c=Number(b.core_count);
   requireValue(Number.isInteger(c)&&c>=1&&c<=64,'INVALID_INPUT','芯数须为1～64的整数');
   coreCount=c;
  }

  await lock(db,`sim-dispatch:${actor.factory}:${lineId}`);
  await lock(db,`sim-dispatch:${lineId}`);
  await promoteLegacyOwnedExtDispatchForLine(actor.factory,lineId,db);
  if(mode==='seed'){
   const legacyExt=await inspectLegacyExtDispatchRow(lineId,db);
   if(legacyExt.exists&&(!legacyExt.isVerifiedSimOwned||legacyExt.ownerFactoryId!==actor.factory)){
    return {line_id:lineId,simulator_owned:false,skipped_external:true};
   }
  }
  await this.assertNotRealOrExternalOrder(actor.factory,lineId,workOrderCode,spoolCode,db,mode);

  const existing=await readSimDispatchOrder(actor.factory,lineId,db);
  const boundTask=!existing
   ?(await db.query(
     `SELECT t.task_code
      FROM m02.odm_order_binding o
      JOIN m02.inspection_task t ON t.id=o.task_id
      WHERE o.factory_id=$1 AND o.line_id=$2
      ORDER BY t.created_at DESC LIMIT 1`,
     [actor.factory,lineId]
    )).rows[0]
   :null;

  if(mode==='create'){
   if(existing){
    throw new ApiError(409,'DISPATCH_ALREADY_EXISTS','该模拟任务单号已存在，请更换单号或在列表中点击编辑');
   }
   if(boundTask){
    throw new ApiError(
     409,
     'DISPATCH_ALREADY_EXISTS',
     `该单号已关联历史检测任务（${boundTask.task_code}），为避免新单误复用旧任务冻结规则，请更换新任务单号`
    );
   }
   const saved=await appendSimDispatchStoreEvent(actor.factory,{
    line_id:lineId,
    work_order_code:workOrderCode,
    spool_code:spoolCode,
    specification_code:specCode,
    voltage_kv:voltageKv,
    conductor_area_mm2:areaMm2,
    core_count:coreCount,
    cable_model:cableModel,
    planned_length_m:plannedLengthM,
    op:'CREATE',
    updated_at:'',
   },db);
   const {op:_,...clean}=saved;
   return {...clean,simulator_owned:true};
  }

  if(mode==='seed'){
   if(!existing&&boundTask){
    return {line_id:lineId,simulator_owned:false,skipped_bound_history:true};
   }
   if(existing&&existing.op!=='SEED'){
    const {op:_,...clean}=existing;
    return {...clean,simulator_owned:true,preserved_user_edit:true};
   }
   const saved=await appendSimDispatchStoreEvent(actor.factory,{
    line_id:lineId,
    work_order_code:workOrderCode,
    spool_code:spoolCode,
    specification_code:specCode,
    voltage_kv:voltageKv,
    conductor_area_mm2:areaMm2,
    core_count:coreCount,
    cable_model:cableModel,
    planned_length_m:plannedLengthM,
    op:'SEED',
    updated_at:'',
   },db);
   const {op:_,...clean}=saved;
   return {...clean,simulator_owned:true};
  }

  // mode === 'update'
  if(!existing){
   throw new ApiError(404,'DISPATCH_NOT_FOUND','该模拟任务单不存在或已被删除');
  }
  const saved=await appendSimDispatchStoreEvent(actor.factory,{
   line_id:lineId,
   work_order_code:workOrderCode,
   spool_code:spoolCode,
   specification_code:specCode,
   voltage_kv:voltageKv,
   conductor_area_mm2:areaMm2,
   core_count:coreCount,
   cable_model:cableModel,
   planned_length_m:plannedLengthM,
   op:'UPDATE',
   updated_at:'',
  },db);
  const {op:_,...clean}=saved;
  return {...clean,simulator_owned:true};
 }

 async deleteDispatchOrder(actor:Actor,b:any,db:PoolClient){
  allow(actor,'device:ingest','DEVICE');
  requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持删除模拟派工单',403);
  object(b,['line_id'],[]);
  const lineId=cleanLineField(b.line_id,'任务单号',128,true)!;
  assertSimDispatchPrefix(lineId);
  await lock(db,`sim-dispatch:${actor.factory}:${lineId}`);
  await lock(db,`sim-dispatch:${lineId}`);
  await promoteLegacyOwnedExtDispatchForLine(actor.factory,lineId,db);

  // If external ERP table has a genuine external row (or digestless / other-factory legacy row), refuse with 403 EXTERNAL_DISPATCH_READONLY.
  const legacyExt=await inspectLegacyExtDispatchRow(lineId,db);
  if(legacyExt.exists&&(!legacyExt.isVerifiedSimOwned||legacyExt.ownerFactoryId!==actor.factory)){
   throw new ApiError(403,'EXTERNAL_DISPATCH_READONLY','该任务单号属于外部客户派工同步表，模拟环境禁止删除');
  }

  // Never allow deleting a simulated dispatch order after it has already bound an immutable inspection task!
  const boundTask=(await db.query(
   `SELECT t.task_code
    FROM m02.odm_order_binding o
    JOIN m02.inspection_task t ON t.id=o.task_id
    WHERE o.factory_id=$1 AND o.line_id=$2
    ORDER BY t.created_at DESC LIMIT 1`,
   [actor.factory,lineId]
  )).rows[0];
  if(boundTask){
   throw new ApiError(
    409,
    'DISPATCH_ALREADY_BOUND',
    `该模拟任务单已产生关联检测任务（${boundTask.task_code}），历史任务与冻结规则需保留追溯，不可删除；请新增新单号测试`
   );
  }

  const existing=await readSimDispatchOrder(actor.factory,lineId,db);
  if(!existing){
   return {deleted:false,line_id:lineId};
  }
  await appendSimDispatchStoreEvent(actor.factory,{...existing,op:'DELETE'},db);
  return {deleted:true,line_id:lineId};
 }
}
