import { useState } from 'react';
import { PageTitle } from '../ui/PageTitle';
import { Panel } from '../ui/Panel';
import { DataTable } from '../ui/DataTable';
import { Button } from '../ui/Button';
import { Badge } from '../ui/Badge';
import { Field, TextInput } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { Note } from '../ui/Note';
import { useRead } from './ServerLists';
import { names, ruleText, labelTime, labelSecond, trimNumber, type Recipe, type ApiClient, type Commands, type Workspace, type Person } from './api';
import { compactDecimal } from './detectionDisplay';
import { formatAlarmActor } from './alarmTypes';
import { shortIdText } from './ShortIdCopy';
import { metricUnits, sheathMinimum } from './recipeOptions';
import { enabledMetricNames, enabledMetrics, isAllMetricsEnabled, isMetricEnabled, recipeStandardSummaryNote } from '../shared/metricScope';
import './recipes.css';

const cleanRecipeReference = (ref?: string | null) => {
  if (!ref) return '企业工艺控制标准';
  if (ref === '初始配置；非已批准生产标准') return '系统预设基准标准';
  if (ref.includes('用户确认配置标准') || ref.includes('项目参考资料')) return '企业工艺控制标准（铜丝屏蔽间隙 ≤ 3 mm）';
  return ref.replace(/^测试依据：/, '参考依据：');
};
const cleanRecipeReason = (reason?: string | null) => {
  if (!reason) return '—';
  if (reason === 'RULE01接管既有版本，原快照保持不变') return '系统初始化默认版本';
  return reason;
};

type Props={api:ApiClient;commands:Commands;data:Workspace;user:Person;refresh:()=>Promise<void>;params:URLSearchParams};
type History={versions:(Recipe&{actor_name?:string|null})[];events:{recipe_version_id:string;enabled:boolean;version:string;actor_id:string;actor_name?:string|null;reason:string;recorded_at:string}[]};
export function RecipesPage({api,commands,data,user,refresh,params}:Props){
 const [tick,setTick]=useState(0),[metric,setMetric]=useState(params.get('metric_code')||''),[query,setQuery]=useState(''),[show,setShow]=useState<'all'|'enabled'|'disabled'>('enabled');
 const [edit,setEdit]=useState<Recipe|'new'|null>(null),[status,setStatus]=useState<Recipe|null>(null),[history,setHistory]=useState('');
 const {value,error}=useRead<Recipe[]>(api,'/recipes',tick);const historyRead=useRead<History>(api,history?`/recipes/${history}/versions`:'',tick);
 const write=user.permissions.includes('rules:write');
 const reload=async()=>{setTick(t=>t+1);await refresh();};
 const visibleMetrics=enabledMetricNames();
 const showMetricFilter=isAllMetricsEnabled()||Object.keys(visibleMetrics).length>1||Boolean(metric);
 const rows=(value||[]).filter(r=>isMetricEnabled(r.metric_code)&&(!metric||r.metric_code===metric)&&(!query||(r.code+' '+r.name).toLowerCase().includes(query.toLowerCase()))&&(show==='all'||r.enabled===(show==='enabled')));
 const scope=(r:Recipe)=>r.specification_ids?.length?r.specification_ids.map(id=>data.catalog.product_specification.find(s=>s.id===id)?.code||id).join('、'):'全部适用规格';
 return <><PageTitle title="配方与判定规则" subtitle={isMetricEnabled('SHEATH_THICKNESS')?"管理已配置判定规则；护套按规格标准值的95%下限判定。编辑生成新版本，已有任务保留原规则。":"管理已配置判定规则；编辑生成新版本，已有任务保留原规则。"} actions={<><Button onClick={()=>void reload()}>刷新</Button>{write&&<Button primary disabled={!value} onClick={()=>setEdit('new')}>新增配方</Button>}</>}/>
 <Note>{recipeStandardSummaryNote()}</Note>
 {!write&&<Note>{user.permissions.includes('task:write')?'当前账号可查看和选用配方':'当前账号仅可查看配方'}；新增、编辑及启停由管理员维护。</Note>}
 <div className="filters rule-filters">{showMetricFilter&&<Field label="检测项"><select name="metric_code" value={metric} onChange={e=>setMetric(e.target.value)}><option value="">全部检测项</option>{Object.entries(visibleMetrics).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></Field>}<Field label="配方搜索"><input name="q" value={query} onChange={e=>setQuery(e.target.value)} placeholder="编号或名称"/></Field><Field label="启停状态"><select name="status" value={show} onChange={e=>setShow(e.target.value as typeof show)}><option value="all">全部版本</option><option value="enabled">已启用</option><option value="disabled">已停用</option></select></Field></div>
 {error&&<Note>{error} 请刷新后重试。</Note>}
 <Panel core table title="配方与规则版本">{value&&<DataTable headers={['配方 / 版本','检测标准','适用规格','状态','操作']} rows={rows.map(r=>[<><strong>{r.name}</strong><div className="muted small">{r.code} · {r.revision}</div></>,<>{names[r.metric_code]}<div><strong>{ruleText(r.rule_snapshot)} {r.unit}</strong></div>{r.standard_reference&&<div className="muted small rule-reference" style={{marginTop:2}}>{cleanRecipeReference(r.standard_reference)}</div>}</>,<span className="rule-scope">{scope(r)}</span>,<Badge tone={r.enabled?'green':'gray'}>{r.enabled?'已启用':'已停用'}</Badge>,<div className="rule-actions"><Button onClick={()=>setHistory(r.id)}>版本履历</Button>{write&&<><Button onClick={()=>setEdit(r)}>编辑</Button><Button onClick={()=>setStatus(r)}>{r.enabled?'停用':'启用'}</Button></>}</div>])}/>} {!value&&!error&&<Note>正在读取配方…</Note>}{value&&!rows.length&&<Note>暂无符合条件的配方。{write?'可新增配方或调整筛选。':'请联系管理员维护。'}</Note>}</Panel>
 {edit&&<RecipeEditor recipe={edit==='new'?undefined:edit} initialMetric={metric} data={data} api={api} commands={commands} close={()=>setEdit(null)} saved={reload}/>}
 {status&&<Modal title={`${status.enabled?'停用':'启用'}配方 · ${status.name} ${status.revision}`} open onClose={()=>setStatus(null)} onSubmit={async v=>{await commands.run(`/recipes/${status.id}/status`,{enabled:!status.enabled,reason:String(v.get('reason')).trim()},String(status.version));await reload();}}><Note>{status.enabled?'停用后不能用于新任务或自动发现新任务。已经创建的任务继续使用原快照；请检查已绑定此版本的自动发现配置。':'启用后，此版本可再次用于适用规格的新任务。其他版本的状态不会改变。'}</Note><Field label="启停原因"><TextInput name="reason" required maxLength={500}/></Field></Modal>}
 {history&&<Modal title="配方版本履历" open wide hideFooter onClose={()=>setHistory('')}>{historyRead.error&&<Note>{historyRead.error}</Note>}{!historyRead.value&&!historyRead.error&&<Note>正在读取履历…</Note>}{historyRead.value&&<div className="rule-history"><DataTable headers={['版本 / 状态','冻结标准','依据 / 修改原因','创建时间']} rows={historyRead.value.versions.map(r=>[`${r.revision} · ${r.enabled?'启用':'停用'}`,<>{ruleText(r.rule_snapshot)} {r.unit}<div>适用：{scope(r)}</div></>,<><div className="rule-reference">{cleanRecipeReference(r.standard_reference)}</div><div className="rule-reference">{cleanRecipeReason(r.reason)}</div><small>记录人：{r.actor_id?formatAlarmActor(r.actor_name,r.actor_id):'初始基线'}</small></>,<span title={labelTime(r.created_at)}>{labelSecond(r.created_at)}</span>])}/><h3>启停记录</h3>{historyRead.value.events.length?<DataTable headers={['版本','状态','原因 / 操作人','时间']} rows={historyRead.value.events.map(e=>[historyRead.value!.versions.find(r=>r.id===e.recipe_version_id)?.revision||shortIdText(e.recipe_version_id),e.enabled?'启用':'停用',<>{cleanRecipeReason(e.reason)}<div className="muted small">{formatAlarmActor(e.actor_name,e.actor_id)}</div></>,<span title={labelTime(e.recorded_at)}>{labelSecond(e.recorded_at)}</span>])}/>:<p className="muted small">尚无启停变更记录。</p>}<Note>历史规则内容不可覆盖；需要恢复旧标准时，可回到列表明确启用对应版本。</Note></div>}</Modal>}
 </>;
}
type RecipeSpec=Workspace['catalog']['product_specification'][number]&{version:string;cable_model?:string|null;customer_code?:string|null;product_type?:string|null;description?:string|null;applicability:{process_id:string;metric_code:string}[]};
function RecipeEditor({recipe,initialMetric,data,api,commands,close,saved}:{recipe?:Recipe;initialMetric:string;data:Workspace;api:ApiClient;commands:Commands;close:()=>void;saved:()=>Promise<void>}){
 const visibleMetrics=enabledMetricNames();
 const initial=recipe?.metric_code||(initialMetric&&isMetricEnabled(initialMetric)?initialMetric:enabledMetrics()[0]);
 const legacyRatio=recipe?.metric_code==='OVALITY'&&recipe.unit==='1';
 const [metric,setMetric]=useState(initial),[operator,setOperator]=useState(legacyRatio?'LE':recipe?.rule_snapshot.comparison?.operator||(initial==='SHIELD_OVERLAP_RATE'||initial==='SHEATH_THICKNESS'?'GE':'LE'));
 const [lower,setLower]=useState(recipe?.rule_snapshot.comparison?.lower!=null?trimNumber(recipe.rule_snapshot.comparison.lower):(initial==='SHIELD_OVERLAP_RATE'?'10':'')),[upper,setUpper]=useState(legacyRatio?'8':recipe?.rule_snapshot.comparison?.upper!=null?trimNumber(recipe.rule_snapshot.comparison.upper):(initial==='OVALITY'?'8':initial==='WIRE_GAP'?'3':''));
 const [nominal,setNominal]=useState(recipe?.rule_snapshot.parameters?.nominal_thickness_mm!=null?trimNumber(String(recipe.rule_snapshot.parameters.nominal_thickness_mm)):'');
 const [standard,setStandard]=useState(recipe?.standard_reference?cleanRecipeReference(recipe.standard_reference):''),[scope,setScope]=useState<string[]>(recipe?.specification_ids||[]),[allSpecs,setAllSpecs]=useState(initial!=='SHEATH_THICKNESS'&&!(recipe?.specification_ids?.length));
 const sheathLower=sheathMinimum(nominal);
 const specs=data.catalog.product_specification;
 const applicableIds=new Set(data.catalog.specification_applicability.filter(a=>a.metric_code===metric).map(a=>a.specification_id));
 const processIds=[...new Set(data.catalog.device.filter(d=>d.metric_code===(metric==='SHEATH_THICKNESS'?'OVALITY':metric)).map(d=>d.process_id))];
 const persist=async(v:FormData)=>{
  if(metric==='SHEATH_THICKNESS'&&(scope.length!==1||allSpecs))throw new Error('请为护套配方选择一个明确规格，不同规格分别设置标准值。');
  const reason=String(v.get('reason')).trim(),selected=allSpecs?(specs.length?specs.filter(s=>s.enabled).map(s=>s.id):scope):scope;
  if(specs.length&&!selected.length)throw new Error('至少选择一个启用的产品规格。');
  const unavailable=specs.length?selected.filter(id=>!specs.some(s=>s.id===id&&s.enabled)):[];
  if(unavailable.length)throw new Error('所选规格中包含已停用或已删除的档案，请移除后再保存。');
  const missing=specs.length?selected.filter(id=>!applicableIds.has(id)):[];
  if(missing.length&&!processIds.length)throw new Error(`当前没有关联${names[metric]}的检测工序，无法同步产品规格；请先维护设备档案。`);
  let synced=0;
  try{
   for(const id of missing){
    const spec=await api.request<RecipeSpec>(`/catalog/specifications/${encodeURIComponent(id)}`);
    const current=spec.applicability||[];
    const next=[...current,...processIds.filter(process_id=>!current.some(a=>a.process_id===process_id&&a.metric_code===metric)).map(process_id=>({process_id,metric_code:metric}))];
    await commands.run(`/catalog/specifications/${encodeURIComponent(id)}`,{
     code:spec.code,name:spec.name,voltage_kv:spec.voltage_kv,conductor_area_mm2:spec.conductor_area_mm2,core_count:spec.core_count,
     shield_structure:spec.shield_structure,enabled:spec.enabled,cable_model:spec.cable_model||'',customer_code:spec.customer_code||'',product_type:spec.product_type||'',description:spec.description||'',
     applicability:next,reason
    },String(spec.version));
    synced++;
   }
  }catch(error){
   await saved().catch(()=>{});
   throw new Error(`${synced?`已同步 ${synced}/${missing.length} 个规格；`:''}规格适用关系同步失败，配方尚未保存。${error instanceof Error?error.message:''}`);
  }
  try{
   await commands.run(recipe?`/recipes/${recipe.id}/versions`:'/recipes',{code:String(v.get('code')).trim(),name:String(v.get('name')).trim(),metric_code:metric,unit:metricUnits[metric],comparison:{operator,lower:operator==='LE'?null:metric==='SHEATH_THICKNESS'?sheathLower:lower,upper:operator==='GE'?null:upper},specification_ids:allSpecs?[]:scope,standard_reference:standard.trim(),reason,...(metric==='SHEATH_THICKNESS'?{nominal_thickness_mm:nominal}:{})},recipe?String(recipe.version):undefined);
  }catch(error){
   if(synced)await saved().catch(()=>{});
   throw new Error(`${synced?`已同步 ${synced} 个规格的指标适用关系；`:''}配方版本保存失败。${error instanceof Error?error.message:''}`);
  }
  await saved();
 };
 return <Modal title={recipe?`编辑配方 · ${recipe.name}`:'新增配方'} open submitLabel={recipe?'保存为新版本':'创建并启用'} onClose={close} onSubmit={persist}>
 <div className="rule-editor-grid"><Field label="配方编号"><TextInput name="code" value={recipe?.code} required maxLength={64} readOnly={!!recipe}/></Field><Field label="配方名称"><TextInput name="name" value={recipe?.name} required maxLength={128}/></Field></div>
 <Field label="检测项"><select value={metric} disabled={!!recipe} onChange={e=>{setMetric(e.target.value);setOperator(['SHIELD_OVERLAP_RATE','SHEATH_THICKNESS'].includes(e.target.value)?'GE':'LE');setLower(e.target.value==='SHIELD_OVERLAP_RATE'?'10':'');setUpper(e.target.value==='OVALITY'?'8':e.target.value==='WIRE_GAP'?'3':'');setNominal('');setScope([]);setAllSpecs(e.target.value!=='SHEATH_THICKNESS');}}>{Object.entries(visibleMetrics).map(([k,v])=><option key={k} value={k}>{v}（{metricUnits[k]}）</option>)}</select></Field>
 {legacyRatio&&<Note>此历史版本使用圆整度比值。本次编辑将生成新的百分比不圆度版本，历史任务仍保留原规则；请核对单位和上限。</Note>}
 {metric==='OVALITY'&&<Note>百分比不圆度沿用现有计算口径：|X−Y| / ((X+Y)/2) ×100%，上限8%。与历史圆整度短轴/长轴比值分开保存。</Note>}
 {metric==='SHEATH_THICKNESS'&&<Field label="该规格护套标准值 / mm"><input required type="number" min="0.00000001" step="any" value={nominal} onChange={e=>setNominal(e.target.value)}/></Field>}
 <div className="rule-editor-grid"><Field label="判定方式"><select value={operator} disabled={metric==='SHEATH_THICKNESS'||metric==='OVALITY'} onChange={e=>setOperator(e.target.value)}><option value="GE">不小于（≥，含边界）</option><option value="LE">不大于（≤，含边界）</option><option value="BETWEEN">区间（上下限均包含）</option></select></Field><Field label="单位"><input value={metricUnits[metric]} readOnly/></Field>
 {operator!=='LE'&&<Field label={metric==='SHEATH_THICKNESS'?'自动计算下限（标准值 × 95%）/ mm':`下限 / ${metricUnits[metric]}`}><input name="lower" type="number" required min="0" max={metricUnits[metric]==='%'?100:undefined} step="any" value={metric==='SHEATH_THICKNESS'?(sheathLower?compactDecimal(sheathLower):''):lower} readOnly={metric==='SHEATH_THICKNESS'} onChange={e=>setLower(e.target.value)}/></Field>}{operator!=='GE'&&<Field label={`上限 / ${metricUnits[metric]}`}><input name="upper" type="number" required min="0" max={metricUnits[metric]==='%'?100:undefined} step="any" value={upper} onChange={e=>setUpper(e.target.value)}/></Field>}</div>
 <fieldset className="b2-group"><legend>适用规格</legend>
  <label><input type="radio" name="recipe-scope" disabled={metric==='SHEATH_THICKNESS'} checked={allSpecs} onChange={()=>setAllSpecs(true)}/> 全部启用规格（{specs.filter(s=>s.enabled).length} 个；保存时补齐该指标的适用关系）</label>
  <label><input type="radio" name="recipe-scope" checked={!allSpecs} onChange={()=>setAllSpecs(false)}/> 仅选择指定规格（已选 {scope.length} 个）</label>
  <div className="b2-choices">{specs.map(s=>{
   const applicable=applicableIds.has(s.id),checked=allSpecs?s.enabled:scope.includes(s.id);
   return <label key={s.id}><input type="checkbox" disabled={!s.enabled||allSpecs} checked={checked} onChange={e=>setScope(e.target.checked?(metric==='SHEATH_THICKNESS'?[s.id]:[...scope,s.id]):scope.filter(x=>x!==s.id))}/>{s.code||s.id} · {s.name||'未命名规格'} · {trimNumber(s.voltage_kv)} kV {s.enabled?(applicable?'（已关联检测项）':'（保存时同步到规格档案）'):'（已停用）'}</label>;
  })}</div>
  {scope.filter(id=>!specs.some(s=>s.id===id&&s.enabled)).map(id=>{const spec=specs.find(s=>s.id===id);return <div key={id}>{spec?`${spec.code||id}（规格已停用）`:`${id}（规格档案已不存在）`}<Button onClick={()=>setScope(scope.filter(s=>s!==id))}>移除</Button></div>;})}
 </fieldset>
 <Field label="标准名称 / 版本 / 依据"><textarea value={standard} onChange={e=>setStandard(e.target.value)} required maxLength={1000} rows={3} placeholder="填写参考文件、条款或明确的配置依据"/></Field>
 <Field label={recipe?'修改原因':'创建原因'}><TextInput name="reason" required maxLength={500}/></Field>
 <Note>{recipe?'保存会新增版本并停用当前编辑版本，已有任务快照不变；自动发现需重新选用版本。':'创建后启用，可在新建任务和自动发现中选择。'} 所选规格会先同步写入规格档案，之后指标页与规格编辑页会显示相同的指标适用关系；缩小单个配方范围不会删除档案关系。配方快照按版本保留。{isMetricEnabled('SHEATH_THICKNESS')?'不同规格的护套标准值独立配置，':''}历史规则和报告快照不覆盖。</Note>
 </Modal>;
}
