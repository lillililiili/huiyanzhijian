import { isDeepStrictEqual } from 'node:util';

const services=['web','admin','api','postgres','timeseries'];
function finish(mode,problems,detail){return {ok:!problems.length,mode,problems,detail};}
function recordSet(rows) {
  const keys=['id','task','at','value','hash'];
  if(!Array.isArray(rows)||!rows.length||rows.some(row=>!keys.every(k=>typeof row?.[k]==='string'&&row[k])))throw Error('缺少可核对的快照');
  if(new Set(rows.map(r=>r.id)).size!==rows.length)throw Error('快照记录号重复');
  return rows.map(row=>keys.map(k=>row[k])).sort((a,b)=>a[0].localeCompare(b[0]));
}
export function capacity(input) {
  const problems=[];
  if(input.environment!=='isolated')problems.push('必须是隔离环境');
  if(!Array.isArray(input.levels)||!input.levels.length||!Array.isArray(input.requiredLevels)||!input.requiredLevels.length||
    !Number.isFinite(input.p95BudgetMs)||input.p95BudgetMs<=0)throw Error('缺少并发观测或预算');
  for(const n of input.requiredLevels)if(!input.levels.some(r=>r.concurrency===n))problems.push('缺并发档 '+n);
  for(const r of input.levels) if(![1,5,10,20].includes(r.concurrency)||!Number.isSafeInteger(r.requests)||r.requests<1||
    r.errors!==0||!Number.isFinite(r.p95Ms)||r.p95Ms<=0||r.p95Ms>input.p95BudgetMs)problems.push('档位 '+r.concurrency+' 超预算或采样不完整');
  const before=recordSet(input.before);
  for(const k of ['afterMigration','afterReplay','afterRecovery']) if(!isDeepStrictEqual(before,recordSet(input[k])))problems.push(k+' 与原快照不同');
  return finish('离线分析；未执行负载、迁移或恢复',problems,{levels:input.levels,samples:before.length});
}
export function readiness(input){
  const problems=[];
  if(input.environment!=='training')problems.push('目标不是指定培训实例');
  if(!input.version||!Array.isArray(input.services))throw Error('缺版本或服务清单');
  const ports=new Set();
  for(const name of services){
    const found=input.services.filter(r=>r.name===name);
    if(found.length!==1){problems.push(name+' 缺失或重复');continue;}
    const r=found[0]; if(r.ready!==true||r.owner!==input.instance||r.version!==input.version||
      !input.instance||!Number.isInteger(r.port)||r.port<1||r.port>65535||ports.has(r.port))problems.push(name+' 未就绪、所属实例/版本不符或端口冲突');
    ports.add(r.port);
  }
  return finish('只读清单检查；未连接或启动服务',problems,{instance:input.instance,version:input.version,required:services});
}
export function release(input){
  const problems=[];
  if(input.environment!=='isolated'||!Array.isArray(input.allowed)||!Array.isArray(input.changes)||!input.changes.length||
    !input.source||!input.target||input.source===input.target)throw Error('缺隔离目标或版本清单');
  const unauthorized=input.changes.filter(r=>!input.allowed.includes(r.service)||r.from!==input.source||r.to!==input.target);
  if(unauthorized.length)problems.push('拟变更服务越界或版本不符');
  if(!input.backupVerified||input.rollbackVersion!==input.source||!input.operator||!input.approver||input.operator===input.approver)problems.push('备份、回退版本或双人职责缺失');
  const before=recordSet(input.before);
  for(const k of ['afterUpgrade','afterRollback'])if(!isDeepStrictEqual(before,recordSet(input[k])))problems.push(k+' 样本核对失败');
  return finish('dry-run；未授权或执行发布',problems,{source:input.source,target:input.target,rollback:input.rollbackVersion,services:input.changes.map(r=>r.service),humanDecision:'由发布负责人另行登记'});
}
