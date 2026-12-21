import {PeriodicReports} from '../modules/m06-quality/periodic-reports';
import {parseMetricScope,withMetricScope,currentDeviceMetricScope,filterCatalogPayload} from '../infrastructure/metric-scope';
import {clientAddress,fromTrustedProxy,deviceRateBucket,ipRateBucket,LIMITS} from '../infrastructure/device-rate';
import {newLogContext,withLogContext,currentLogContext,setLogActor,setLogInput,logEvent,requestLevel,requestEvent} from '../infrastructure/structured-log';
import {assertDatabaseViews,DatabaseReadinessError} from '../infrastructure/database-readiness';
import {ovalityTimeseries} from '../modules/m04-measurements/timeseries';
import {EdgeSynchronization} from '../modules/m09-edge/synchronization';
import {RuleManagement} from '../modules/m03-rules/management';
import {SimulationQueries} from '../modules/m02-tasks/simulation';
import 'reflect-metadata';
import {AlarmService} from '../modules/m05-alarms/service';
import {alarmMeasurementScope} from '../modules/m05-alarms/measurement-scope';
import {alarmDispositionByRecord,falseAlarmCountByTask} from '../modules/m05-alarms/reporting-api';
import {MesService} from '../modules/m07-mes/service';
import {QualityReportService} from '../modules/m06-quality/service';
import {AdminApi} from '../modules/m00-identity/admin';
import {queryLogs,runtimeStatus,safeRoute} from '../infrastructure/runtime-log';
import {diagnostics} from '../modules/m04-measurements/diagnostics';
import {taskActivity} from './activity';
import {All,Controller,Module,Req,Res} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import type {Request,Response} from 'express';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {pool,transaction} from '../infrastructure/db';
import {ApiError,requireValue,object,textField,idPattern} from '../infrastructure/errors';
import {parseJson} from '../infrastructure/schema';
import {IdentityApi,allow,deviceScope,type Actor} from '../modules/m00-identity/api';
import {CatalogManagement} from '../modules/m01-catalog/management';
import {CatalogApi} from '../modules/m01-catalog/api';
import {RuleApi} from '../modules/m03-rules/api';
import {ProductionQueries} from '../modules/m02-tasks/queries';
import {ProductionApi} from '../modules/m02-tasks/production';
import {TaskAssociations} from '../modules/m02-tasks/associations';
import {TaskApi} from '../modules/m02-tasks/api';
import {WorkOrderApi} from '../modules/m02-tasks/work-orders';
import {TaskLabels} from '../modules/m02-tasks/task-labels';
import {ScanLifecycle} from '../modules/m02-tasks/scan-lifecycle';
import {OdmAutoBinding} from '../modules/m02-tasks/odm-auto';
import {MeasurementApi} from '../modules/m04-measurements/api';
import {parseEvidenceRequest} from '../modules/m04-measurements/evidence';
import {MeasurementImportService} from '../modules/m04-measurements/import';
import {MeasurementRetention} from '../modules/m04-measurements/retention';
const BINARY_RESPONSE_SENT=Symbol('BINARY_RESPONSE_SENT');
const identity=new IdentityApi(),catalog=new CatalogApi(),rules=new RuleApi(),tasks=new TaskApi(identity,catalog,rules),measurements=new MeasurementApi(identity,catalog,tasks,rules);
const ruleManagement=new RuleManagement(identity,catalog,rules);
const productionQueries=new ProductionQueries();
const adminApi=new AdminApi(identity);
const edgeSynchronization=new EdgeSynchronization(identity,adminApi,catalog);
const measurementRetention=new MeasurementRetention(identity);
const catalogManagement=new CatalogManagement(identity,catalog);
const associations=new TaskAssociations(tasks,identity,catalog,rules);
const production=new ProductionApi(tasks,identity,catalog,rules);
const workOrders=new WorkOrderApi(tasks,identity,catalog);
const taskLabels=new TaskLabels(tasks,catalog);
const scanLifecycle=new ScanLifecycle(tasks,catalog);
const odmAutoBinding=new OdmAutoBinding(tasks,identity,catalog,rules);
const alarms=new AlarmService(identity);
const mes=new MesService();
const qualityReports=new QualityReportService(identity);
const periodicReports=new PeriodicReports();
const measurementImport=new MeasurementImportService(identity);
async function finalizeEndedTask(factory:string,endedTaskId:string|null|undefined){
 if(!endedTaskId)return;
 const sysActor:Actor={kind:'USER',id:'SYSTEM',factory,permissions:['reports:write','reports:read','task:write','data:read'],devices:[],environment:'SIMULATED'};
 try{
  const rep=await qualityReports.generateReport(sysActor,{task_id:endedTaskId},`auto-report:${endedTaskId}`);
  await logEvent('AUTO_REPORT_SUCCEEDED','INFO',{module:'M06',context:{task_id:endedTaskId,report_id:rep.id}});
 }catch(err){
  const skipped=err instanceof ApiError&&err.code==='REPORT_EMPTY';
  await logEvent(skipped?'AUTO_REPORT_SKIPPED':'AUTO_REPORT_FAILED',skipped?'INFO':(err instanceof ApiError&&err.status<500?'WARN':'ERROR'),{module:'M06',error:err,context:{task_id:endedTaskId}});
 }
 try{
  const mesRes=await mes.enqueueAndDeliver(sysActor,endedTaskId);
  await logEvent('AUTO_MES_COMPLETED','INFO',{module:'M07',context:{task_id:endedTaskId,delivery_id:mesRes.delivery_id}});
 }catch(err){
  await logEvent('AUTO_MES_FAILED',err instanceof ApiError&&err.status<500?'WARN':'ERROR',{module:'M07',error:err,context:{task_id:endedTaskId}});
 }
}
function summaryFor(id:string,rows:any[]){return rows.find(r=>r.task_id===id)||{task_id:id,total:0,valid:0,invalid:0,passed:0,failed:0,unevaluated:0,quarantined:0,first_sample_at:null,latest_sample_at:null,minimum:null,maximum:null,mean:null,unit:null};}
const rates=new Map<string,{count:number;until:number}>();
// FT01: wrong passwords lock only the account they were typed for, for a short window.
const loginFailures=new Map<string,{count:number;until:number}>();
async function loginWithLockout(username:string,password:string,requestId:string){
 const key=username.trim().toLowerCase(),now=Date.now();
 for(const [k,v] of loginFailures)if(v.until<now)loginFailures.delete(k);
 const seen=loginFailures.get(key);
 if(seen&&seen.count>=LIMITS.loginFailuresPerAccount){
  const minutes=Math.max(1,Math.ceil((seen.until-now)/60000));
  throw new ApiError(429,'LOGIN_LOCKED',`这个账号密码输错次数太多，请 ${minutes} 分钟后再试`);
 }
 try{const result=await identity.login(username,password,requestId);loginFailures.delete(key);return result;}
 catch(e:any){
  if(e?.status===401||e?.code==='AUTH_REQUIRED'){const v=loginFailures.get(key)??{count:0,until:now+LIMITS.loginFailureWindowMs};v.count++;loginFailures.set(key,v);}
  throw e;
 }
}
function rate(key:string,limit:number){const now=Date.now();if(rates.size>10000)for(const [k,v] of rates)if(v.until<now)rates.delete(k);let v=rates.get(key);if(!v||v.until<now){v={count:0,until:now+60000};rates.set(key,v);}requireValue(++v.count<=limit,'RATE_LIMITED','请求过于频繁，请稍后重试',429);}
const cookieBase={httpOnly:true,sameSite:'strict' as const,path:'/api/v1',maxAge:8*3600000};
/** 经 https 访问时（nginx 转来 X-Forwarded-Proto: https，或 COOKIE_SECURE=true）登录凭证只走加密连接。 */
function cookieOptionsFor(req:Request){return {...cookieBase,secure:process.env.COOKIE_SECURE==='true'||(process.env.COOKIE_SECURE!=='false'&&req.headers['x-forwarded-proto']==='https'&&fromTrustedProxy(req.socket.remoteAddress))};}
function cookie(req:Request,name:string){return req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith(name+'='))?.slice(name.length+1)||'';}
async function body(req:Request){if(['GET','HEAD'].includes(req.method))return undefined;requireValue(!req.headers['content-encoding'],'MEDIA_TYPE_UNSUPPORTED','不支持压缩请求',415);requireValue(req.headers['content-type']?.split(';')[0]==='application/json','MEDIA_TYPE_UNSUPPORTED','请求必须使用application/json',415);let size=0;const chunks:Buffer[]=[];for await(const chunk of req){size+=chunk.length;requireValue(size<=1048576,'PAYLOAD_TOO_LARGE','请求体超过1MiB',413);chunks.push(Buffer.from(chunk));}return parseJson(Buffer.concat(chunks).toString('utf8'));}
function page(req:Request){const limit=Number(req.query.limit||50);requireValue(Number.isInteger(limit)&&limit>0&&limit<=100);const after=String(req.query.after_id||'');requireValue(after===''||idPattern.test(after));return {limit,after};}
function paged(rows:any[],limit:number){return {items:rows.slice(0,limit),has_more:rows.length>limit,next_cursor:rows.length>limit?rows[limit-1].id:null};}
@Controller()
class ApiController{
 @All('{*path}')
 async route(@Req() req:Request,@Res() res:Response){
  const requestId=typeof req.headers['x-request-id']==='string'&&idPattern.test(req.headers['x-request-id'])?req.headers['x-request-id']:randomUUID();
  const context=newLogContext(requestId,req.method,safeRoute(req.path),typeof req.headers.traceparent==='string'?req.headers.traceparent:undefined);
  res.setHeader('Traceparent',`00-${context.trace_id}-${context.span_id}-00`);
  return withLogContext(context,()=>this.handle(req,res));
 }
 private async handle(req:Request,res:Response){
  const requestId=currentLogContext()!.request_id,started=Date.now();let status=200,code='OK',failure:unknown;res.setHeader('X-Request-Id',requestId);res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  let logActor:Actor|undefined;
  try{
   const path=req.path.replace(/\/$/,'');const method=req.method;let data:any;
   if(method==='GET'&&path==='/api/v1/health/live')data={alive:true};
   else if(method==='GET'&&path==='/api/v1/health/ready'){
    await pool.query('SELECT 1');const w=await pool.query("SELECT process_name,last_seen_at>now()-interval '15 seconds' AS healthy,capabilities FROM ops.process_heartbeat WHERE process_name='analysis-worker'");data={database:'UP',ovality_timeseries:await ovalityTimeseries.health(),analysis_worker:w.rows[0]||{healthy:false,capabilities:[]},implemented:['device-ingestion-1.0','task-binding','evidence'],not_implemented:['analysis','reports','MES','hardware','source-alarms','position-1.1']};
   }else{
    requireValue(path.startsWith('/api/v1/'),'RESOURCE_NOT_FOUND','接口不存在',404);
    const bearer=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const deviceRequest=Boolean(bearer)&&path!=='/api/v1/auth/login'&&path!=='/api/v1/mes/mock-receiver';
    const address=clientAddress(req.socket.remoteAddress,req.headers['x-real-ip']);
    rate(ipRateBucket(address,method,path,req.query.export,deviceRequest),deviceRequest?600:LIMITS.ipInteractive);
    if(path==='/api/v1/mes/mock-receiver'&&method==='POST'){
     requireValue(process.env.MES_MOCK_RECEIVER==='on','RESOURCE_NOT_FOUND','接口不存在',404);
     data=mes.mockReceiver(await body(req),req.headers);
    }else if(path==='/api/v1/auth/login'&&method==='POST'){
     rate('login:'+address,LIMITS.loginPerAddress);const b=await body(req);object(b,['username','password']);textField(b.username);textField(b.password,256);const login=await loginWithLockout(b.username,b.password,requestId);const cookieOptions=cookieOptionsFor(req);res.cookie('hy_session',login.token,cookieOptions);res.cookie('hy_csrf',login.csrf,{...cookieOptions,httpOnly:false});data={user:login.user,csrf_token:login.csrf};setLogActor({id:login.user.id,kind:'USER',factory:login.user.factory_id});
    }else{
     const actor:Actor=bearer?await identity.device(bearer):await identity.person(cookie(req,'hy_session'));const ctx={actor,requestId};if(actor.kind==='USER'&&!(method==='GET'&&path==='/api/v1/measurements'&&req.query.export==='1')){rate('session:'+createHash('sha256').update(cookie(req,'hy_session')).digest('hex').slice(0,32),LIMITS.sessionInteractive);rate('user:'+actor.id,LIMITS.accountInteractive);}
     logActor=actor;setLogActor(actor);setLogInput(undefined,req.query,path);
     if(actor.kind==='USER'&& !['GET','HEAD'].includes(method))identity.csrf(actor,String(req.headers['x-csrf-token']||''));
     const isEvidenceUpload=(path==='/api/v1/evidence'||path==='/api/v1/device-evidence')&&method==='POST';const b=isEvidenceUpload?undefined:await body(req);if(actor.kind==='DEVICE'&&!isEvidenceUpload)rate(deviceRateBucket(actor.id,actor.devices,path,b),120);const key=String(req.headers['idempotency-key']||''),version=String(req.headers['if-match']||'');const p=page(req);if(!isEvidenceUpload)setLogInput(b,req.query,path);
     if(isEvidenceUpload){allow(actor,'device:ingest','DEVICE');const parsed=await parseEvidenceRequest(req);setLogInput(parsed.metadata,req.query,path);rate('evidence:'+deviceRateBucket(actor.id,actor.devices,path,parsed.metadata),600);data=await measurements.uploadEvidence(ctx,parsed);}else if(path==='/api/v1/auth/me'&&method==='GET'){requireValue(actor.kind==='USER','ACCESS_DENIED','需要人员身份',403);const csrf=cookie(req,'hy_csrf');identity.csrf(actor,csrf);data={user:await identity.profile(actor),csrf_token:csrf};}
     else if(path==='/api/v1/auth/logout'&&method==='POST'){allow(actor,'data:read','USER');data=await identity.logout(ctx);const cookieOptions=cookieOptionsFor(req);res.clearCookie('hy_session',cookieOptions);res.clearCookie('hy_csrf',{...cookieOptions,httpOnly:false});}
     else if(path==='/api/v1/auth/password'&&method==='POST'){allow(actor,'data:read','USER');object(b,['current_password','new_password']);data=await identity.changeOwnPassword(ctx,b.current_password,b.new_password);}
     else if(path==='/api/v1/ingestion/profile'&&method==='GET'){allow(actor,'device:ingest','DEVICE');data=await measurements.profile(actor);}
     else if(path==='/api/v1/simulator/catalog'&&method==='GET'){
      allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此查询',403);
      data=await transaction(async db=>{await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       const result=await new SimulationQueries().catalog(actor,req.query as Record<string,string>,await measurements.simulationSampledTasks(actor,db),db);
       const devices=[];for(const id of actor.devices){const d=await catalog.getDevice(actor.factory,id,db);if(d.data_environment==='SIMULATED')devices.push({id:d.id,name:d.name,metric_code:d.metric_code,enabled:d.enabled,version:d.version});}
       const specs=new Map<string,string>();for(const id of new Set<string>(result.items.map((r:any)=>r.specification_id))){const spec=await catalog.getSpecification(actor.factory,id,db);specs.set(id,spec.code);}
       return {...result,items:result.items.map((r:any)=>({...r,specification_code:specs.get(r.specification_id)})),devices,factory_id:actor.factory};
      });
     }
     else if(path==='/api/v1/simulator/dispatch-orders'&&method==='GET'){
      allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此查询',403);
      data=await transaction(async db=>{await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       const cat=await catalog.list(actor.factory,db);
       const recs=await rules.list(actor.factory,db);
       const ctxData=await new SimulationQueries().dispatchContext(actor,cat,recs,req.query as Record<string,string>,db);
       const allTasks=[...ctxData.orders.flatMap((o:any)=>o.tasks),...ctxData.unbound_auto_tasks];
       const taskIds=[...new Set<string>(allTasks.map((t:any)=>t.task_id))];
       const summaries=taskIds.length?await measurements.simulationTaskSummaries(actor,taskIds,db):[];
       const sumMap=new Map<string,any>(summaries.map((s:any)=>[s.task_id,s]));
       const enrich=(t:any)=>({...t,summary:sumMap.get(t.task_id)||{total:0,valid:0,invalid:0,failed:0,unevaluated:0,quarantined:0}});
       return {
        ...ctxData,
        orders:ctxData.orders.map((o:any)=>({...o,tasks:o.tasks.map(enrich)})),
        unbound_auto_tasks:ctxData.unbound_auto_tasks.map(enrich),
       };
      });
     }
     else if(path==='/api/v1/simulator/dispatch-orders'&&method==='POST'){
      allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此操作',403);
      data=await transaction(async db=>new SimulationQueries().upsertDispatchOrder(actor,b,db));
     }
     else if(path==='/api/v1/simulator/dispatch-orders:delete'&&method==='POST'){
      allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此操作',403);
      data=await transaction(async db=>new SimulationQueries().deleteDispatchOrder(actor,b,db));
     }
     else if(path==='/api/v1/simulator/measurement-evaluations'&&method==='POST'){
      allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持此查询',403);
      data=await measurements.simulationEvaluations(actor,b);
     }
     else if(path==='/api/v1/simulator/drill-inspect'&&method==='POST'){
      allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持演练核对',403);
      object(b,['line_ids'],['report_id','device_id']);
      const lineIds=Array.isArray(b.line_ids)?b.line_ids.map((x:any)=>String(x||'').trim()).filter(Boolean):[];
      requireValue(lineIds.length<=20&&lineIds.every((id:string)=>id.toUpperCase().startsWith('SIM-DRILL-')),'REQUEST_INVALID','演练核对仅限 SIM-DRILL- 模拟单号');
      const simUser:Actor={kind:'USER',id:'SIM_DRILL_VERIFIER',factory:actor.factory,permissions:['data:read','task:read','alarms:read','reports:read'],devices:actor.devices,environment:'SIMULATED'};
      let deviceInfo:any=null;
      if(typeof b.device_id==='string'&&b.device_id){
       deviceScope(actor,b.device_id);
       const d=await catalog.getDevice(actor.factory,b.device_id);
       requireValue(d.data_environment==='SIMULATED','SOURCE_NOT_ALLOWED','演练核对仅限模拟设备',403);
       const {runningAll,latestTaskMs}=await transaction(async db=>{
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const [rAll,lMs]=await Promise.all([
         productionQueries.runningTasks(simUser,db),
         tasks.latestSimulatedDeviceTimelineMs(simUser,b.device_id,db),
        ]);
        return {runningAll:rAll,latestTaskMs:lMs};
       });
       const runningOnDevice=runningAll.filter((t:any)=>t.device_id===b.device_id&&t.data_environment==='SIMULATED');
       deviceInfo={id:d.id,name:d.name,enabled:Boolean(d.enabled),version:String(d.version),latest_task_ms:latestTaskMs,running_tasks:runningOnDevice.map((t:any)=>({id:t.id,task_code:t.task_code,state:t.state,odm_line_id:t.odm_line_id,effective_task_order_no:t.effective_task_order_no}))};
      }
      const taskPage=await transaction(async db=>{await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');return production.searchInTransaction(simUser,{limit:'100',data_environment:'SIMULATED'},db);});
      const matchedTasks=(taskPage.items||[]).filter((t:any)=>t.data_environment==='SIMULATED'&&actor.devices.includes(t.device_id)&&(lineIds.includes(String(t.effective_task_order_no||''))||lineIds.includes(String(t.odm_line_id||''))||lineIds.includes(String(t.current_order_code||''))));
      const taskIds=matchedTasks.map((t:any)=>String(t.id));
      const mSummary=await measurements.simulationDrillSummary(actor,taskIds);
      const alarmsByTask:any[]=[];
      for(const tid of taskIds){
       const list=await alarms.list(simUser,{task_id:tid,limit:100});
       for(const a of (list.items||[]))alarmsByTask.push(a);
      }
      const reportPreviews:Record<string,any>={};
      for(const lid of lineIds){
       try{
        const todayBjt=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
        const snap=await periodicReports.preview(simUser,{kind:'TASK_ORDER',line_id:lid,anchor:todayBjt,order_id:'',environment:'SIMULATED',presentation:{supplier:'',recipient:'',title:'',trends:false,details:false}});
        const allAuthorized=(snap.tasks||[]).every((t:any)=>t.data_environment==='SIMULATED'&&actor.devices.includes(t.device_id));
        if(allAuthorized){
         reportPreviews[lid]={found:true,totals:snap.totals,task_count:snap.tasks.length,excluded_task_count:snap.excluded_task_count||0,task_ids:snap.tasks.map((t:any)=>t.id)};
        }else{
         reportPreviews[lid]={found:false,code:'SOURCE_NOT_ALLOWED',message:'包含超出当前模拟设备范围的任务'};
        }
       }catch(err:any){
        reportPreviews[lid]={found:false,code:err?.code||'NOT_FOUND',message:err?.message||''};
       }
      }
      let archivedReport:any=null;
      if(typeof b.report_id==='string'&&/^[0-9a-f-]{36}$/i.test(b.report_id)){
       try{
        const rep=await periodicReports.detail(simUser,b.report_id);
        const repLine=String(rep?.scope?.line_id||'');
        const repTasksOk=Array.isArray(rep?.tasks)&&rep.tasks.every((t:any)=>t.data_environment==='SIMULATED'&&actor.devices.includes(t.device_id));
        if(rep?.scope?.environment==='SIMULATED'&&repLine.toUpperCase().startsWith('SIM-DRILL-')&&(lineIds.length===0||lineIds.includes(repLine))&&repTasksOk){
         archivedReport={id:b.report_id,report_code:rep.report_code,totals:rep.totals,post_report_updates:rep.post_report_updates};
        }
       }catch{}
      }
      data={as_of:new Date().toISOString(),device:deviceInfo,tasks:matchedTasks,measurements:mSummary,alarms:alarmsByTask,reports:reportPreviews,archived_report:archivedReport};
     }
     else if(path==='/api/v1/simulator/drill-action'&&method==='POST'){
      allow(actor,'device:ingest','DEVICE');requireValue(actor.environment==='SIMULATED','SOURCE_NOT_ALLOWED','当前来源不支持演练操作',403);
      object(b,['action'],['device_id','enabled','expected_version','operation_id','task_id','new_line_id','line_id','reason']);
      const simWriter:Actor={kind:'USER',id:'SIM_DRILL_RUNNER',factory:actor.factory,permissions:['data:read','task:read','task:write','reports:read','reports:write','catalog:write'],devices:actor.devices,environment:'SIMULATED'};
      const simCtx={actor:simWriter,requestId};
      if(b.action==='set_device_enabled'){
       requireValue(typeof b.device_id==='string'&&typeof b.enabled==='boolean','REQUEST_INVALID','缺少设备启停参数');
       deviceScope(actor,b.device_id);
       const updated=await catalogManagement.setSimulatedDeviceEnabled(ctx,b.device_id,b.enabled,String(b.reason||'车间意外演练模拟设备启停恢复'),typeof b.expected_version==='string'?b.expected_version:null,typeof b.operation_id==='string'?b.operation_id:null);
       data={device_id:updated.id,enabled:Boolean(updated.enabled),version:String(updated.version)};
      }else if(b.action==='void_task'){
       requireValue(typeof b.task_id==='string','REQUEST_INVALID','缺少任务ID');
       const t=await tasks.get(simWriter,b.task_id);
       deviceScope(actor,t.device_id);
       requireValue(t.data_environment==='SIMULATED'&&String(t.odm_line_id||t.effective_task_order_no||'').toUpperCase().startsWith('SIM-DRILL-'),'SOURCE_NOT_ALLOWED','演练仅允许作废 SIM-DRILL- 模拟任务',403);
       data=await tasks.setReportInclusion(simCtx,b.task_id,true,{reason:String(b.reason||'演练试车废线作废')},`drill-void:${b.task_id}:${t.version}`,String(t.version));
      }else if(b.action==='correct_order_no'){
       requireValue(typeof b.task_id==='string'&&typeof b.new_line_id==='string'&&b.new_line_id.trim().toUpperCase().startsWith('SIM-DRILL-'),'REQUEST_INVALID','更正后单号须以 SIM-DRILL- 开头');
       const t=await tasks.get(simWriter,b.task_id);
       deviceScope(actor,t.device_id);
       requireValue(t.data_environment==='SIMULATED'&&String(t.odm_line_id||t.effective_task_order_no||'').toUpperCase().startsWith('SIM-DRILL-'),'SOURCE_NOT_ALLOWED','演练仅允许更正 SIM-DRILL- 模拟任务',403);
       const nextCode=b.new_line_id.trim();
       data=await associations.updateProductionInfo(simCtx,b.task_id,{work_order_code:nextCode,spool_code:nextCode,specification_id:t.specification_id,planned_length_m:t.planned_length_m,reason:String(b.reason||'演练单号录入纠错'),correct_task_order:true},`drill-fixno:${b.task_id}:${t.version}`,String(t.version));
      }else if(b.action==='archive_task_order_report'){
       requireValue(typeof b.line_id==='string'&&b.line_id.trim().toUpperCase().startsWith('SIM-DRILL-'),'REQUEST_INVALID','仅允许归档 SIM-DRILL- 演练报告');
       const lid=b.line_id.trim();
       const todayBjt=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
       data=await periodicReports.generate(simWriter,{kind:'TASK_ORDER',line_id:lid,anchor:todayBjt,order_id:'',environment:'SIMULATED',presentation:{supplier:'',recipient:'',title:'',trends:true,details:true}},`drill-rep:${lid}:${Date.now()}`);
      }else{
       throw new ApiError(400,'REQUEST_INVALID','不支持的演练操作');
      }
     }
     else if(path==='/api/v1/measurements:evaluations'&&method==='POST'){
      allow(actor,'device:ingest','DEVICE');
      data=await measurements.deviceEvaluations(actor,b);
     }
     else if(path==='/api/v1/device-sessions'&&method==='POST')data=await measurements.session(ctx,b);
     else if(path==='/api/v1/device-status:heartbeat'&&method==='POST')data=await measurements.heartbeat(ctx,b);
     else if(path==='/api/v1/production-events'&&method==='POST'){deviceScope(actor,b?.device_id);await measurements.checkConnection(actor,b?.device_id,b?.connection_id);data=await production.productionEvent(ctx,b);}
     else if(path==='/api/v1/measurements:ingest'&&method==='POST'){
      allow(actor,'device:ingest','DEVICE');
      if(Array.isArray(b?.records)&&b.records.some((r:any)=>r?.values?.some((v:any)=>v?.metric_code==='OVALITY'))){
       const expected=process.env.OVALITY_EDGE_TOKEN||'',provided=String(req.headers['x-huiyan-edge-token']||'');
       requireValue(expected.length>=32&&Buffer.byteLength(provided)===Buffer.byteLength(expected)&&timingSafeEqual(Buffer.from(provided),Buffer.from(expected)),'EDGE_REQUIRED','不圆度检测记录须经边缘终端采集上传',403);
       requireValue(b.records.filter((r:any)=>r?.values?.some((v:any)=>v?.metric_code==='OVALITY')).every((r:any)=>r?.raw?.data?.edge_gateway?.run_id),'EDGE_PROVENANCE_REQUIRED','缺少边缘采集履历',400);
      }
       // Go edge envelopes use RFC3339Nano. Only normalize this authenticated
       // OVALITY transport timestamp; sample timestamps and raw evidence stay exact.
       const edgeOnly=Array.isArray(b?.records)&&b.records.length>0&&b.records.every((r:any)=>r?.values?.length===1&&r.values[0].metric_code==='OVALITY');
       const envelope=edgeOnly&&typeof b.sent_at==='string'?{...b,sent_at:b.sent_at.replace(/(\.\d{6})\d{1,3}(Z|[+-]\d{2}:\d{2})$/,'$1$2')}:b;
       data=await measurements.ingest(ctx,envelope);
      try {
        const taskIds = new Set<string>();
        for (const r of (b?.records || [])) {
          if (r?.task_id) taskIds.add(r.task_id);
        }
        if (taskIds.size > 0) {
          const failTasks = await pool.query(
            `SELECT DISTINCT r.task_id
             FROM m04.measurement_record r
             JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = 1
             WHERE r.factory_id = $1
               AND (r.task_id = ANY($2::text[]) OR EXISTS (
                 SELECT 1 FROM m02.inspection_task ct
                 WHERE ct.id = r.task_id AND ct.factory_id = $1 AND ct.acquisition_source_task_id = ANY($2::text[])
               ))
               AND e.quality_result = 'FAIL'
               AND r.received_at >= now() - interval '30 seconds'`,
            [actor.factory, Array.from(taskIds)]
          );
          if (failTasks.rowCount && failTasks.rowCount > 0) {
            const sysActor: Actor = {
              kind: 'USER',
              id: 'SYSTEM',
              factory: actor.factory,
              permissions: ['alarms:write', 'alarms:read', 'task:write', 'reports:write'],
              devices: [],
              environment: 'SIMULATED',
            };
            for (const row of failTasks.rows) {
              await alarms.aggregateFailMeasurements(sysActor, row.task_id);
            }
          }
        }
      } catch (err) {
        console.error('[Event-Driven Alarm Ingestion Error]', err);
      }
     }
     else if(path==='/api/v1/receipts:query'&&method==='POST')data=await measurements.receipts(actor,b);
     else if(/^\/api\/v1\/simulator\/scan-target\/[^/]+$/.test(path)&&method==='GET')data=await scanLifecycle.target(actor,path.split('/')[5]);
     else if(/^\/api\/v1\/devices\/[^/]+\/odm-scan-preview\/[^/]+$/.test(path)&&method==='GET')data=await scanLifecycle.preview(actor,path.split('/')[4],path.split('/')[6],true);
     else if(/^\/api\/v1\/devices\/[^/]+\/odm-task-(scan|stop)$/.test(path)&&method==='POST')data=await scanLifecycle.command(ctx,path.split('/')[4],path.endsWith('scan')?'scan':'stop',b,true);
     else if(/^\/api\/v1\/devices\/[^/]+\/odm-auto-bind$/.test(path)&&method==='POST'){
      const device=path.split('/')[4];deviceScope(actor,device);await measurements.checkConnection(actor,device,b?.connection_id);
      data=await odmAutoBinding.bind(ctx,device,b);
      await finalizeEndedTask(actor.factory,data?.ended_task_id);
     }
     else if(/^\/api\/v1\/devices\/[^/]+\/odm-auto-finish$/.test(path)&&method==='POST'){
      const device=path.split('/')[4];deviceScope(actor,device);await measurements.checkConnection(actor,device,b?.connection_id);
      data=await odmAutoBinding.finishIdle(ctx,device,b);
      await finalizeEndedTask(actor.factory,data?.ended_task_id);
     }
     else if(/^\/api\/v1\/devices\/[^/]+\/scan-preview\/[^/]+$/.test(path)&&method==='GET')data=await scanLifecycle.preview(actor,path.split('/')[4],path.split('/')[6]);
     else if(/^\/api\/v1\/devices\/[^/]+\/task-(scan|stop)$/.test(path)&&method==='POST'){
      const expected=process.env.OVALITY_EDGE_TOKEN||'',provided=String(req.headers['x-huiyan-edge-token']||'');
      requireValue(expected.length>=32&&Buffer.byteLength(provided)===Buffer.byteLength(expected)&&timingSafeEqual(Buffer.from(provided),Buffer.from(expected)),'EDGE_REQUIRED','任务切换须由授权边缘终端发起',403);
      data=await scanLifecycle.command(ctx,path.split('/')[4],path.endsWith('task-scan')?'scan':'stop',b);
     }
     else if(/^\/api\/v1\/task-labels\/[^/]+$/.test(path)&&method==='GET')data=await taskLabels.resolveForCredential(actor,path.split('/')[4]);
     else if(/^\/api\/v1\/devices\/[^/]+\/task-labels\/[^/]+$/.test(path)&&method==='GET')data=await taskLabels.resolve(actor,path.split('/')[4],path.split('/')[6]);
     else if(/^\/api\/v1\/devices\/[^/]+\/assignment$/.test(path)&&method==='GET')data=await tasks.assignment(actor,path.split('/')[4]);
     else if(/^\/api\/v1\/devices\/[^/]+\/assignment-acks$/.test(path)&&method==='POST'){const device=path.split('/')[4];deviceScope(actor,device);await measurements.checkConnection(actor,device,b?.connection_id);data=await tasks.ack(ctx,device,b);}
     else{
      allow(actor,'data:read','USER');
      const metricScope=parseMetricScope(req.headers['x-enabled-metrics']);
      data=await withMetricScope(metricScope,async()=>{
      let data:any;
      if(/^\/api\/v1\/tasks\/[^/]+\/odm-source$/.test(path)&&method==='GET')data=await tasks.odmSource(actor,path.split('/')[4]);
      else if(path==='/api/v1/admin/users/options'&&method==='GET'){const options=await adminApi.options(actor);data={...options,factories:await catalog.factories(options.factory_ids)};}
      else if(path==='/api/v1/admin/users'&&method==='GET')data=await adminApi.users(actor,req.query as Record<string,string>);
      else if(path==='/api/v1/admin/users'&&method==='POST'){allow(actor,'users:manage');data=await adminApi.saveUser(ctx,null,b,key,version,(await catalog.factories(await adminApi.scope(actor))).map(r=>r.id));}
      else if(/^\/api\/v1\/admin\/users\/[^/:]+$/.test(path)&&method==='POST'){allow(actor,'users:manage');data=await adminApi.saveUser(ctx,path.split('/')[5],b,key,version,(await catalog.factories(await adminApi.scope(actor))).map(r=>r.id));}
      else if(/^\/api\/v1\/admin\/users\/[^/:]+:reset$/.test(path)&&method==='POST')data=await adminApi.reset(ctx,path.split('/')[5].split(':')[0],b,key,version);
      else if(path==='/api/v1/admin/edge-sync'&&method==='GET')data=await edgeSynchronization.list(actor);
      else if(/^\/api\/v1\/admin\/edge-sync\/[^/]+$/.test(path)&&method==='POST')data=await edgeSynchronization.save(ctx,decodeURIComponent(path.split('/')[5]),b,key,version);
      else if(path==='/api/v1/admin/settings'&&method==='GET')data=await adminApi.settings(actor);
      else if(/^\/api\/v1\/admin\/settings\/(platform|personal)$/.test(path)&&method==='POST')data=await adminApi.saveSettings(ctx,path.split('/')[5],b,key,version);
      else if(path==='/api/v1/admin/audits'&&method==='GET'){
       const res=await adminApi.audits(actor,req.query as Record<string,string>);
       const refs=(res.items||[]).filter((r:any)=>r.resource_id&&['TASK','WORK_ORDER','SPOOL','PLAN'].includes(r.resource_type)).map((r:any)=>({type:r.resource_type,id:String(r.resource_id)}));
       const [m02Labels,cat,recipeList,factories]=await Promise.all([
        refs.length?tasks.resolveResourceLabels(actor,refs).catch(()=>({} as Record<string,string>)):Promise.resolve({} as Record<string,string>),
        catalog.list(actor.factory).catch(()=>({} as Record<string,any>)),
        rules.list(actor.factory).catch(()=>[] as any[]),
        catalog.factories([actor.factory]).catch(()=>[] as any[]),
       ]);
       const devMap=new Map<string,string>(((cat.device||[]) as any[]).map(d=>[d.id,d.name?`${d.name}（${d.id}）`:d.id]));
       const specMap=new Map<string,string>(((cat.product_specification||[]) as any[]).map(s=>[s.id,`${s.code||s.id}${s.name?` · ${s.name}`:''}`]));
       const recipeMap=new Map<string,string>((recipeList as any[]).map(r=>[r.id,`${r.code||r.name||r.id}${r.revision?` (${r.revision})`:''}`]));
       const factoryNames:Record<string,string>=Object.fromEntries((factories as any[]).map(f=>[f.id,f.name]));
       const labelFor=(r:any):string|null=>{
        if(r.resource_label)return r.resource_label;
        if(!r.resource_id)return null;
        const id=String(r.resource_id);
        if(m02Labels[`${r.resource_type}:${id}`])return m02Labels[`${r.resource_type}:${id}`];
        if(['DEVICES','DEVICE','EDGE_SYNC_CONFIG','EDGE_SYNC'].includes(r.resource_type)&&devMap.has(id))return devMap.get(id)!;
        if(['SPECIFICATIONS','SPECIFICATION'].includes(r.resource_type)&&specMap.has(id))return specMap.get(id)!;
        if(r.resource_type==='RECIPE'&&recipeMap.has(id))return recipeMap.get(id)!;
        if(['PLATFORM_CONFIG'].includes(r.resource_type)&&factoryNames[id])return factoryNames[id];
        return null;
       };
       data={...res,factory_names:factoryNames,items:(res.items||[]).map((r:any)=>({...r,resource_label:labelFor(r)}))};
      }
      else if(path==='/api/v1/admin/logs'&&method==='GET'){
       allow(actor,'logs:read','USER');
       const rawQ=req.query as Record<string,string>;
       const resolvedQ=typeof rawQ.task_id==='string'&&rawQ.task_id?{...rawQ,task_id:await tasks.resolveTaskFilter(actor,rawQ.task_id).catch(()=>rawQ.task_id)}:rawQ;
       const logs=await queryLogs(actor,resolvedQ);
       const devScope=currentDeviceMetricScope();
       const [actorNames,cat]=await Promise.all([
        identity.resolveActors((logs.items||[]).map((r:any)=>r.actor_id)).catch(()=>({} as Record<string,string>)),
        catalog.list(actor.factory).catch(()=>({} as Record<string,any>)),
       ]);
       const allDevs=(cat.device||[]) as any[];
       const devMap=new Map<string,string>(allDevs.map(d=>[d.id,d.name?`${d.name}（${d.id}）`:d.id]));
       const ctxTaskIds=[...new Set<string>((logs.items||[]).flatMap((r:any)=>{const c=r.context||{};return [c.task_id,...(Array.isArray(c.task_ids)?c.task_ids:[])].filter((x:any)=>typeof x==='string'&&x);}))];
       const ctxTasks=ctxTaskIds.length?await tasks.businessContexts(actor,ctxTaskIds).catch(()=>[] as any[]):[];
       const taskLabelMap=new Map<string,string>(ctxTasks.map((t:any)=>[t.task_id,`${t.task_code}${t.spool_code?`（盘号 ${t.spool_code}）`:''}`]));
       const scopedDevices=allDevs.filter(d=>!devScope||devScope.includes(d.metric_code)).map(d=>({id:d.id,name:d.name,metric_code:d.metric_code}));
       data={...logs,devices:scopedDevices,items:(logs.items||[]).map((r:any)=>{const c=r.context||{};const context_labels:Record<string,string>={};if(c.task_id&&taskLabelMap.has(c.task_id))context_labels.task_id=taskLabelMap.get(c.task_id)!;if(c.device_id&&devMap.has(c.device_id))context_labels.device_id=devMap.get(c.device_id)!;return {...r,actor_name:r.actor_id?(actorNames[r.actor_id]||r.actor_id):null,...(Object.keys(context_labels).length?{context_labels}:{})};})};
      }
      else if(path==='/api/v1/admin/diagnostics'&&method==='GET'){
       allow(actor,'logs:read','USER');
       const rawQ=req.query as Record<string,string>;
       const resolvedQ=typeof rawQ.task_id==='string'&&rawQ.task_id?{...rawQ,task_id:await tasks.resolveTaskFilter(actor,rawQ.task_id).catch(()=>rawQ.task_id)}:rawQ;
       const diag=await diagnostics(actor,resolvedQ);
       const devScope=currentDeviceMetricScope();
       const cat=await catalog.list(actor.factory).catch(()=>({} as Record<string,any>));
       const allDevs=(cat.device||[]) as any[];
       const devMap=new Map<string,string>(allDevs.map(d=>[d.id,d.name||d.id]));
       const scopedDevices=allDevs.filter(d=>!devScope||devScope.includes(d.metric_code)).map(d=>({id:d.id,name:d.name,metric_code:d.metric_code}));
       if(diag.receipts?.length){
        const taskIds=[...new Set<string>(diag.receipts.map((r:any)=>r.task_id).filter(Boolean))];
        const contexts=taskIds.length?await tasks.businessContexts(actor,taskIds).catch(()=>[] as any[]):[];
        const ctxMap=new Map<string,any>(contexts.map((c:any)=>[c.task_id,c]));
        data={...diag,devices:scopedDevices,receipts:diag.receipts.map((r:any)=>{const c=r.task_id?ctxMap.get(r.task_id):null;return {...r,task_code:c?.task_code||null,spool_code:c?.spool_code||null,work_order_code:c?.external_code||null,device_name:r.device_id?(devMap.get(r.device_id)||null):null};})};
       }else data={...diag,devices:scopedDevices};
      }
      else if(path==='/api/v1/admin/status'&&method==='GET')data=await runtimeStatus(actor);
      else if(path==='/api/v1/auth/factories'&&method==='GET')data=await catalog.factories(await identity.factories(actor));
      else if(path==='/api/v1/auth/factory'&&method==='POST'){object(b,['factory_id']);textField(b.factory_id);requireValue((await catalog.factories([b.factory_id])).length,'ACCESS_DENIED','工厂不可用',403);data=await identity.switchFactory(ctx,b.factory_id);}
      else if(path==='/api/v1/catalog/specifications'&&method==='GET')data=await catalogManagement.list(actor,req.query as Record<string,string>);
      else if(path==='/api/v1/catalog/specifications'&&method==='POST')data=await catalogManagement.saveSpecification(ctx,null,b,key,version);
      else if(/^\/api\/v1\/catalog\/specifications\/[^/]+$/.test(path)&&method==='GET')data=await catalogManagement.specification(actor,path.split('/')[5]);
      else if(/^\/api\/v1\/catalog\/specifications\/[^/]+$/.test(path)&&method==='POST')data=await catalogManagement.saveSpecification(ctx,path.split('/')[5],b,key,version);
      else if(/^\/api\/v1\/catalog\/devices\/[^/]+$/.test(path)&&method==='POST')data=await catalogManagement.saveDevice(ctx,path.split('/')[5],b,key,version);
      else if(/^\/api\/v1\/catalog\/revisions\/(specifications|devices)\/[^/]+$/.test(path)&&method==='GET')data=await catalogManagement.revisions(actor,path.split('/')[5],path.split('/')[6],req.query as Record<string,string>);
      else if((path==='/api/v1/mes/deliveries'||path==='/api/v1/mes/outbox')&&method==='GET')data=await mes.list(actor,req.query as any);
      else if(/^\/api\/v1\/mes\/(deliveries|outbox)\/[^/:]+(:retry|\/retry)$/.test(path)&&method==='POST')data=await mes.retry(actor,path.split('/')[5].split(/[:/]/)[0]);
      else if(path==='/api/v1/mes/outbox/process'&&method==='POST'){allow(actor,'task:write','USER');data=await mes.processOutboxBatch(Number(b?.batch_size||10),undefined,actor.factory);}
       else if(path==='/api/v1/mes/enqueue-task'&&method==='POST'){object(b,['task_id']);data=await mes.enqueueAndDeliver(actor,b.task_id);}
       else if(path==='/api/v1/alarms'&&method==='GET')data=await alarms.list(actor,req.query as any);
       else if((path==='/api/v1/alarms:aggregate'||path==='/api/v1/alarms/aggregate')&&method==='POST')data=await alarms.aggregateFailMeasurements(actor,b?.task_id,b?.options);
       else if(/^\/api\/v1\/alarms\/[^/:]+$/.test(path)&&method==='GET')data=await alarms.detail(actor,path.split('/')[4]);
       else if(/^\/api\/v1\/alarms\/[^/:]+(:ack|\/ack)$/.test(path)&&method==='POST')data=await alarms.acknowledge(actor,path.split('/')[4].split(/[:/]/)[0],key);
       else if(/^\/api\/v1\/alarms\/[^/:]+(:handle|\/handle)$/.test(path)&&method==='POST')data=await alarms.handle(actor,path.split('/')[4].split(/[:/]/)[0],b,key,version);
       else if(/^\/api\/v1\/alarms\/[^/:]+(:close|\/close)$/.test(path)&&method==='POST')data=await alarms.close(actor,path.split('/')[4].split(/[:/]/)[0],b,key,requestId);
       else if(/^\/api\/v1\/alarms\/[^/:]+:review$/.test(path)&&method==='POST')data=await alarms.review(actor,path.split('/')[4].split(':')[0],b,key,requestId);
       else if(path==='/api/v1/reporting/preview'&&method==='POST')data=await periodicReports.preview(actor,b);
       else if(path==='/api/v1/reporting/reports:generate'&&method==='POST')data=await periodicReports.generate(actor,b,key);
       else if(path==='/api/v1/reporting/reports'&&method==='GET')data=await periodicReports.list(actor,req.query);
       else if(/^\/api\/v1\/reporting\/reports\/[^/]+$/.test(path)&&method==='GET')data=await periodicReports.detail(actor,path.split('/')[5]);
       else if((path==='/api/v1/reports'||path==='/api/v1/quality-reports')&&method==='GET')data=await qualityReports.list(actor,req.query as any);
       else if((path==='/api/v1/reports:generate'||path==='/api/v1/reports/generate'||path==='/api/v1/quality-reports/generate'||path==='/api/v1/quality-reports:generate')&&method==='POST')data=await qualityReports.generateReport(actor,b,key);
       else if(/^\/api\/v1\/(reports|quality-reports)\/[^/:]+$/.test(path)&&method==='GET')data=await qualityReports.detail(actor,path.split('/')[4]);
       else if(/^\/api\/v1\/(reports|quality-reports)\/[^/:]+(:publish|\/publish)$/.test(path)&&method==='POST')data=await qualityReports.publish(actor,path.split('/')[4].split(/[:/]/)[0],key);
       else if(/^\/api\/v1\/(reports|quality-reports)\/[^/:]+\/export$/.test(path)&&method==='GET')data=await qualityReports.exportSummary(actor,path.split('/')[4]);
       else if(path==='/api/v1/recipes'&&method==='GET')data=(await rules.list(actor.factory)).filter((r:any)=>!metricScope||metricScope.includes(r.metric_code));
      else if(path==='/api/v1/recipes'&&method==='POST'){if(metricScope&&b?.metric_code&&!metricScope.includes(b.metric_code))throw new ApiError(422,'METRIC_DISABLED','当前未启用该检测项目');data=await ruleManagement.save(ctx,null,b,key,version);}
      else if(/^\/api\/v1\/recipes\/[^/]+\/versions$/.test(path)&&method==='GET')data=await ruleManagement.versions(actor,path.split('/')[4]);
      else if(/^\/api\/v1\/recipes\/[^/]+\/versions$/.test(path)&&method==='POST'){if(metricScope&&b?.metric_code&&!metricScope.includes(b.metric_code))throw new ApiError(422,'METRIC_DISABLED','当前未启用该检测项目');data=await ruleManagement.save(ctx,path.split('/')[4],b,key,version);}
      else if(/^\/api\/v1\/recipes\/[^/]+\/status$/.test(path)&&method==='POST')data=await ruleManagement.setStatus(ctx,path.split('/')[4],b,key,version);
      else if(path==='/api/v1/catalog'&&method==='GET')data=filterCatalogPayload({...await catalog.list(actor.factory),recipes:await rules.list(actor.factory)});
      else if(/^\/api\/v1\/spool-summaries\/[^/]+$/.test(path)&&method==='GET')data=await transaction(async db=>{
       await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       const scope=await tasks.spoolScope(actor,path.split('/')[4],db);
       return {...scope,measurements:await measurements.taskSummaries(actor,scope.tasks.map(t=>t.id),db),as_of:new Date().toISOString()};
      });
      else if(path==='/api/v1/production/tasks'&&method==='GET')data=await transaction(async db=>{
       await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       const result=await production.searchInTransaction(actor,req.query as Record<string,string>,db);
       const summaries=await measurements.taskSummaries(actor,result.items.map((t:any)=>t.id),db);
       const activity=await measurements.taskActivity(actor,result.items.map((t:any)=>t.id),db),connections=await measurements.status(actor,db);
       const falseAlarms=actor.permissions.includes('alarms:read')?await falseAlarmCountByTask(db,actor.factory,result.items.map((t:any)=>t.id)):new Map<string,number>();
       return {...result,items:result.items.map((t:any)=>({...t,measurements:summaryFor(t.id,summaries),false_alarm_count:falseAlarms.get(t.id)||0,activity:taskActivity(t,connections.find(c=>c.device_id===t.device_id),activity.find(a=>a.task_id===t.id),result.as_of)}))};
      });
      else if(['/api/v1/production/plans','/api/v1/production/spools'].includes(path)&&method==='GET')data=await transaction(async db=>{
       await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       return path.endsWith('/plans')?productionQueries.plans(actor,req.query as Record<string,string>,db):productionQueries.spools(actor,req.query as Record<string,string>,db);
      });
      else if(path==='/api/v1/production/work-orders'&&method==='GET')data=await transaction(async db=>{
       await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');return productionQueries.workOrders(actor,req.query as Record<string,string>,db);
      });
      else if(/^\/api\/v1\/work-order-summaries\/[^/]+$/.test(path)&&method==='GET')data=await transaction(async db=>{
       await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');return productionQueries.workOrder(actor,path.split('/')[4],db);
      });
      else if(path==='/api/v1/operations/overview'&&method==='GET')data=await transaction(async db=>{
       await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       const devScope=currentDeviceMetricScope(),allowedDevs=devScope?new Set(((await catalog.list(actor.factory,db)).device as any[]).filter((d:any)=>devScope.includes(d.metric_code)).map((d:any)=>d.id)):null;
       const active=await productionQueries.runningTasks(actor,db),allConn=await measurements.status(actor,db),connections=allowedDevs?allConn.filter((c:any)=>allowedDevs.has(c.device_id)):allConn,latest=await measurements.taskActivity(actor,active.map(t=>t.id),db),as_of=new Date().toISOString();
       return {as_of,connections,tasks:active.map(t=>({...t,activity:taskActivity(t,connections.find(c=>c.device_id===t.device_id),latest.find(a=>a.task_id===t.id),as_of)}))};
      });
      else if(/^\/api\/v1\/task-activity\/[^/]+$/.test(path)&&method==='GET'){
       const task=await tasks.get(actor,path.split('/')[4]),connections=await measurements.status(actor),latest=await measurements.taskActivity(actor,[task.id]);
       data=taskActivity(task,connections.find(c=>c.device_id===task.device_id),latest[0]);
      }
      else if(path==='/api/v1/plans'&&method==='GET')data=await production.plans(actor);
      else if(path==='/api/v1/plans'&&method==='POST')data=await production.createPlan(ctx,b,key);
      else if(/^\/api\/v1\/plans\/[^/:]+$/.test(path)&&method==='GET')data=await transaction(async db=>{
       await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       const plan=await production.plan(actor,path.split('/')[4],db),summaries=await measurements.taskSummaries(actor,plan.items.filter((i:any)=>i.task).map((i:any)=>i.task.id),db);
       return {...plan,items:plan.items.map((i:any)=>({...i,task:i.task?{...i.task,measurements:summaryFor(i.task.id,summaries)}:null}))};
      });
      else if(/^\/api\/v1\/plans\/[^/:]+:(generate|start|remove)$/.test(path)&&method==='POST'){const [id,action]=path.split('/')[4].split(':');data=await production.executePlan(ctx,id,action as 'generate'|'start'|'remove',b,key);}
      else if(path==='/api/v1/discovery-profiles'&&method==='GET')data=await production.profiles(actor);
      else if(/^\/api\/v1\/discovery-profiles\/[^/]+$/.test(path)&&method==='POST')data=await production.configure(ctx,path.split('/')[4],b,key,version);
      else if(/^\/api\/v1\/spools\/[^/:]+:edit$/.test(path)&&method==='POST')data=await production.editSpool(ctx,path.split('/')[4].split(':')[0],b,key,version);
      else if(/^\/api\/v1\/tasks\/[^/]+:reassociate$/.test(path)&&method==='POST')data=await associations.correct(ctx,path.split('/')[4].split(':')[0],b,key,version);
      else if(/^\/api\/v1\/tasks\/[^/]+:production-info$/.test(path)&&method==='POST')data=await associations.updateProductionInfo(ctx,path.split('/')[4].split(':')[0],b,key,version);
      else if(/^\/api\/v1\/task-associations\/[^/]+$/.test(path)&&method==='GET')data=await associations.history(actor,path.split('/')[4]);
      else if(/^\/api\/v1\/task-details\/[^/]+$/.test(path)&&method==='GET'){const id=path.split('/')[4];data={...await production.taskDetail(actor,id),measurements:await measurements.taskSummary(actor,id)};}
      else if(/^\/api\/v1\/work-orders\/[^/]+\/specifications$/.test(path)&&method==='POST')data=await workOrders.specifications(ctx,path.split('/')[4],b,key);
      else if(/^\/api\/v1\/work-orders\/[^/]+\/task-labels$/.test(path)&&method==='GET')data=await taskLabels.list(actor,path.split('/')[4]);
      else if(path==='/api/v1/work-orders'&&method==='POST')data=await tasks.createWorkOrder(ctx,b,key);
      else if(/^\/api\/v1\/work-orders\/[^/:]+:delete$/.test(path)&&method==='POST')data=await workOrders.remove(ctx,path.split('/')[4].split(':')[0],b,key);
      else if(path==='/api/v1/spools'&&method==='POST')data=await tasks.createSpool(ctx,b,key);
      else if(path==='/api/v1/tasks'&&method==='POST'){if(metricScope&&b?.metric_code&&!metricScope.includes(b.metric_code))throw new ApiError(422,'METRIC_DISABLED','当前未启用该检测项目');data=await tasks.create(ctx,b,key);}
      else if(['/api/v1/work-orders','/api/v1/spools','/api/v1/tasks'].includes(path)&&method==='GET')data=paged(await tasks.list(actor,path.endsWith('work-orders')?'work_order':path.endsWith('spools')?'cable_spool':'inspection_task',p.limit+1,p.after),p.limit);
      else if(/^\/api\/v1\/tasks\/[^/:]+:(void|restore)$/.test(path)&&method==='POST'){
        const [id,action]=path.split('/')[4].split(':');
        data=await tasks.setReportInclusion(ctx,id,action==='void',b,key,version);
      }
      else if(/^\/api\/v1\/tasks\/[^/:]+:(start|end)$/.test(path)&&method==='POST'){
        const [id,action]=path.split('/')[4].split(':');
        data=await tasks.transition(ctx,id,action as 'start'|'end',b,key,version);
        if(action==='end'){
          const sysActor: Actor = ctx.actor.kind === 'DEVICE' ? {
            kind: 'USER',
            id: 'SYSTEM',
            factory: ctx.actor.factory,
            permissions: ['reports:write', 'reports:read', 'task:write', 'data:read'],
            devices: [],
            environment: 'SIMULATED',
          } : ctx.actor;
          try {
            const rep = await qualityReports.generateReport(sysActor, { task_id: id }, `auto-report:${id}:${data?.version ?? 1}`);
            await logEvent('AUTO_REPORT_SUCCEEDED','INFO',{module:'M06',context:{task_id:id,report_id:rep.id}});
            data = { ...data, auto_report: { id: rep.id, report_code: rep.report_code, final_result: rep.final_result } };
          } catch(err) {
            const skipped = err instanceof ApiError && err.code === 'REPORT_EMPTY';
            await logEvent(skipped?'AUTO_REPORT_SKIPPED':'AUTO_REPORT_FAILED',skipped?'INFO':(err instanceof ApiError&&err.status<500?'WARN':'ERROR'),{module:'M06',error:err,context:{task_id:id}});
          }
          try {
            const mesRes = await mes.enqueueAndDeliver(sysActor, id);
            await logEvent('AUTO_MES_COMPLETED','INFO',{module:'M07',context:{task_id:id,delivery_id:mesRes.delivery_id}});
            data = { ...data, auto_mes: { delivery_id: mesRes.delivery_id, status: mesRes.status, ack_code: mesRes.ack_code } };
          } catch(err) {
            await logEvent('AUTO_MES_FAILED',err instanceof ApiError&&err.status<500?'WARN':'ERROR',{module:'M07',error:err,context:{task_id:id}});
          }
        }
      }
      else if(/^\/api\/v1\/tasks\/[^/:]+$/.test(path)&&method==='GET')data=await tasks.get(actor,path.split('/')[4]);
      else if((path==='/api/v1/measurements/import:parse'||path==='/api/v1/measurements/import/parse')&&method==='POST')data=await measurementImport.parse(actor,b);
      else if((path==='/api/v1/measurements/import:submit'||path==='/api/v1/measurements/import/submit')&&method==='POST')data=await measurementImport.submit(ctx,b,alarms);
      else if(path==='/api/v1/measurements'&&method==='GET'){
       data=await measurements.query(actor,req.query as Record<string,string>,alarmMeasurementScope);
       // FT01: mark over-limit rows that a closed alarm confirmed as false alarms, so history shows what reports leave out.
       const failed=Array.isArray(data?.items)?data.items.filter((r:any)=>r.quality_result==='FAIL'&&r.task_id):[];
       if(failed.length&&actor.permissions.includes('alarms:read')){
        const conclusions=await alarmDispositionByRecord(pool,actor.factory,[...new Set<string>(failed.map((r:any)=>String(r.task_id)))]);
        for(const r of failed)if(conclusions.get(String(r.id))==='FALSE_ALARM')r.false_alarm=true;
       }
      }
      else if(/^\/api\/v1\/measurements\/[^/]+\/image$/.test(path)&&method==='GET'){const img=await measurements.image(actor,decodeURIComponent(path.split('/')[4]));res.setHeader('Content-Type',img.contentType);res.setHeader('Content-Length',String(img.buffer.length));res.setHeader('ETag',`"${img.sha256}"`);res.setHeader('Cache-Control','private, no-store');res.status(200).end(img.buffer);return BINARY_RESPONSE_SENT;}else if(/^\/api\/v1\/measurements\/[^/]+$/.test(path)&&method==='GET')data=await measurements.detail(actor,path.split('/')[4]);
      else if(path==='/api/v1/device-status'&&method==='GET'){const devScope=currentDeviceMetricScope(),rows=await measurements.status(actor);if(devScope){const allowed=new Set(((await catalog.list(actor.factory)).device as any[]).filter((d:any)=>devScope.includes(d.metric_code)).map((d:any)=>d.id));data=rows.filter((r:any)=>allowed.has(r.device_id));}else data=rows;}
      else if(path==='/api/v1/audit-events'&&method==='GET')data=paged(await identity.audits(actor,p.limit+1,p.after),p.limit);
      else if(path==='/api/v1/ingestion-batches'&&method==='GET'){allow(actor,'audit:read');data=paged(await measurements.batches(actor,p.limit+1,p.after),p.limit);}
      else if(/^\/api\/v1\/ingestion-batches\/[^/]+$/.test(path)&&method==='GET'){allow(actor,'audit:read');data=await measurements.batch(actor,path.split('/')[4]);}
      else throw new ApiError(501,'FEATURE_NOT_IMPLEMENTED','此功能尚未在B1阶段开通');
      return data;
      });
     }
    }
   }
   if(data===BINARY_RESPONSE_SENT)return;if(path.startsWith('/api/v1/catalog/')&&data?.version)res.setHeader('ETag',`"${data.version}"`);
   res.status(200).json({code:'OK',message:'成功',request_id:requestId,data});
  }catch(err){
   failure=err;let e:ApiError;if(err instanceof ApiError)e=err;else if((err as any)?.code==='23505')e=new ApiError(409,'RESOURCE_CONFLICT','记录已经存在或设备已被占用');else e=new ApiError(503,'DEPENDENCY_UNAVAILABLE','服务暂时不可用，请凭请求号核查',[],'UNKNOWN');status=e.status;code=e.code;
   if(status===401)res.setHeader('WWW-Authenticate','Bearer');if(status===429)res.setHeader('Retry-After','60');res.status(status).json({code,message:e.message,request_id:requestId,data:null,write_outcome:e.outcome,retryable:status>=500||status===429,retry_after_ms:status===429?60000:status>=500?1000:null,field_errors:e.fields});
  }finally{
   const duration=Date.now()-started,route=safeRoute(req.path),level=requestLevel(status,req.method,route,duration);
   const event=requestEvent(status,req.method,route,duration);
   await logEvent(event,level,{status,code,duration_ms:duration,error:status>=500?failure:undefined});
   if(logActor&&req.path.startsWith('/api/v1/admin/')&&req.method==='POST'&&status>=400){try{await identity.audit({actor:logActor,requestId},'ADMIN_COMMAND_REJECTED','ADMIN',null,{code},undefined,'FAILURE');}catch(error){await logEvent('AUDIT_WRITE_FAILED','ERROR',{error,code});}}
  }
 }
}
@Module({controllers:[ApiController]})class AppModule{}
async function main(){requireValue(process.env.DATABASE_URL&&process.env.CURSOR_SECRET,'CONFIG_INVALID','数据库和游标签名配置缺失');await assertDatabaseViews(pool);const app=await NestFactory.create(AppModule,{bodyParser:false,logger:['error','warn']});app.enableShutdownHooks();(app.getHttpAdapter().getInstance() as any).disable?.('x-powered-by');await app.listen(Number(process.env.PORT||4192),process.env.BIND_HOST||'127.0.0.1');edgeSynchronization.start();measurementRetention.start();await logEvent('API_READY','INFO');}
main().catch(async e=>{await logEvent('STARTUP_FAILED','ERROR',{error:e,code:e instanceof DatabaseReadinessError?e.code:'STARTUP_FAILED'});await pool.end();process.exitCode=1;});
