const scopes=['UI','API','模拟器','真机','MES'];
const evidenceId=/^EV-[A-Z0-9]{2,10}-[0-9]{2,6}$/;
const revisionId=/^(?:[a-f0-9]{7,40}|v\d+\.\d+\.\d+(?:-rc\d+)?)$/;
const roles=new Set(['测试负责人','项目负责人','现场负责人','客户代表','资料维护人','模块负责人']);
const keyId=/^[A-Z]{1,6}-\d{2,6}$/;
const labels={count:'记录数',value:'测量值',status:'业务状态'};
const units=new Set(['条','mm','%','无量纲','项']);

export function evidence(input) {
  if(!revisionId.test(input.revision)||!Array.isArray(input.items))throw Error('版本或证据格式异常');
  const report=[], issues=[];
  for(const scope of scopes){
    const rows=input.items.filter(r=>r.scope===scope);
    if(!rows.length){report.push({scope,decision:'待验',reason:'缺该层证据'});continue;}
    const seen=new Set();
    for(const r of rows) {
      const clean={scope,owner:roles.has(r.owner)?r.owner:'测试负责人',decision:'待复核'};
      if(r.revision!==input.revision)clean.reason='版本不符';
      else if(!evidenceId.test(r.ref)||seen.has(r.ref))clean.reason='依据编号缺失或重复';
      else if(!['passed','failed','blocked'].includes(r.status))clean.reason='未知结果';
      else if(!Object.hasOwn(labels,r.field)||!Number.isFinite(r.measured)||!units.has(r.unit))clean.reason='缺受控的观测字段、值或单位';
      else {clean.ref=r.ref;clean.field=labels[r.field];clean.measured=r.measured;clean.unit=r.unit;
        clean.decision={passed:'有通过证据，待签认',failed:'失败',blocked:'阻塞'}[r.status];
        if(r.status!=='passed')issues.push(scope+' '+clean.decision);
      }
      if(clean.reason)issues.push(scope+' '+clean.reason);
      if(clean.ref)seen.add(clean.ref);report.push(clean);
    }
  }
  if(!report.some(r=>r.ref))issues.push('没有可信、同版本的依据');
  return {ok:issues.length===0,draft:true,revision:input.revision,report,issues,release:'人工签认栏留空'};
}
export function knowledge(input) {
  if(!Array.isArray(input.cases)||!input.cases.length||!Array.isArray(input.skills))throw Error('缺缺陷清单或现有资产索引');
  const groups=new Map(); const issues=[];
  for(const row of input.cases){
    if(!keyId.test(row.id)||!keyId.test(row.pattern)||!keyId.test(row.project)||!evidenceId.test(row.ref)||
      !['断言','步骤判断','措辞','领域约定'].includes(row.type)||row.retested!==true){issues.push('跳过缺少复测证据或格式错误的样本');continue;}
    const g=groups.get(row.pattern)||new Map();
    const previous=g.get(row.id);
    if(previous&&(previous.project!==row.project||previous.ref!==row.ref||previous.type!==row.type)){issues.push('同一缺陷编号的依据冲突');continue;}
    g.set(row.id,row);groups.set(row.pattern,g);
  }
  const candidates=[];
  for(const [pattern,m] of groups){
    const items=[...m.values()];
    const projects=new Set(items.map(x=>x.project));
    const matches=input.skills.filter(s=>s.pattern===pattern);
    if(matches.length>1||matches.some(s=>!keyId.test(s.id))||new Set(items.map(i=>i.type)).size!==1){issues.push('模式 '+pattern+' 分类或既有资产冲突');continue;}
    const kind=matches.length?'更新已有条目':{'断言':'代码回归','步骤判断':'Skill 候选','措辞':'提示词模板','领域约定':'项目规则'}[items[0].type];
    candidates.push({pattern,kind,existing:matches[0]?.id||null,cases:items.map(x=>x.id),refs:items.map(x=>x.ref),
      scope:projects.size>1?'跨项目候选，等盲测与人工审批':'项目内候选',owner:'资料维护人',state:'仅建议'});
  }
  return {ok:issues.length===0&&candidates.length>0,candidates,issues,next:'维护人填入好坏样例，由新人回放；另行批准后维护资产'};
}
export function tutor(input){
  const {revision,topic,model,stage,library}=input;
  if(!revisionId.test(revision)||!keyId.test(topic)||!keyId.test(model)||!['软件','模拟','现场'].includes(stage)||!Array.isArray(library))throw Error('问题范围或资料目录不完整');
  const records=library.filter(r=>r.approved===true&&r.topic===topic&&r.revision===revision&&r.model===model&&r.stage===stage);
  if(records.length!==1)return {ok:false,decision:'交资料维护人',reason:records.length?'同口径存在多份有效记录':'缺同版本、同型号、同验证范围的已审依据'};
  const r=records[0];
  if(!evidenceId.test(r.ref)||typeof r.answer!=='string'||!r.answer.trim()||typeof r.exercise!=='string'||!r.exercise.trim()||
    typeof r.source!=='string'||!r.source.startsWith('docs/')||r.source.includes('..')||!Number.isInteger(r.line)||r.line<1)
    return {ok:false,decision:'交资料维护人',reason:'答案、练习或精确出处不全'};
  return {ok:true,decision:'培训回答草稿',answer:r.answer,exercise:r.exercise,source:r.source,line:r.line,ref:r.ref,
    revision,scope:stage,signoff:'对客户承诺由项目负责人确认'};
}
