import {useEffect,useMemo,useRef,useState} from 'react';
import {PageTitle} from '../../ui/PageTitle';
import {Button} from '../../ui/Button';
import {AnalyticsChart} from '../AnalyticsCharts';
import {ReportLiveView as LegacyReport} from '../ReportsLivePage';
import type {ApiClient,Person,Workspace} from '../api';
import {isWireGapOnlyMode} from '../../shared/metricScope';
import {safeRandomUUID} from '../../shared/uuid';
import {type Snapshot,type ScopeInput,type Kind,kinds,metrics,metricShortLabels,activeReportMetrics,methodDisplayLabel,num,rate,matrix,reportTaskCountLabel,workbenchKinds,time,conclusion,unit,missingScope,lineIdTooLong,LINE_ID_MAX} from './model';
import {planPages,renderPage,loadReportAssets,exportReport} from './render';
import './reporting.css';

type Props={api:ApiClient;user:Person;data:Workspace;params?:URLSearchParams;refresh?:()=>Promise<void>};
const today=()=>new Date(Date.now()+28800000).toISOString().slice(0,10);
const showPagination=(pages:number)=>pages>1||!isWireGapOnlyMode();

function initial(params?:URLSearchParams):ScopeInput{
  const kind=params?.get('kind') as Kind;
  const allowWo=kind==='WORK_ORDER'&&Boolean(params?.get('order_id'));
  const resolvedKind=workbenchKinds.includes(kind)||allowWo?kind:'DAILY';
  return {
    kind:resolvedKind,
    anchor:params?.get('anchor')||today(),
    order_id:params?.get('order_id')||'',
    line_id:resolvedKind==='TASK_ORDER'?params?.get('line_id')||'':'',
    environment:params?.get('environment')||'',
    presentation:{supplier:'',recipient:'',title:'',trends:true,details:true}
  };
}

function Controls({value,onChange,onQuery,busy}:{value:ScopeInput;onChange:(s:ScopeInput)=>void;onQuery:()=>void;busy:boolean}){
  const set=(patch:Partial<ScopeInput>)=>onChange({...value,...patch});
  const missingOrder=missingScope(value);
  const taskOrder=value.kind==='TASK_ORDER',tooLong=lineIdTooLong(value);
  return (
    <div className="rp-controls">
      <div className="rp-tabs" role="group" aria-label="报告类型">
        {workbenchKinds.map(key=>(
          <button key={key} type="button" disabled={busy} className={value.kind===key?'active':''} onClick={()=>set({kind:key,line_id:key==='TASK_ORDER'?value.line_id:''})}>{kinds[key]}</button>
        ))}
      </div>
      <div className="rp-fields rp-filter-row">
        {taskOrder&&(
          <label>任务单号
            <input type="text" aria-label="任务单号" value={value.line_id||''} aria-invalid={tooLong||undefined} disabled={busy} placeholder="请输入现场任务单号" onChange={e=>set({line_id:e.target.value})}/>
            {tooLong?<small className="rp-bad" role="alert">任务单号最多 {LINE_ID_MAX} 个字，现在 {(value.line_id||'').trim().length} 个，请核对。</small>:<small>汇总该单号在各设备的检测</small>}
          </label>
        )}
        {!taskOrder&&(
          <label>统计日期
            <input type="date" aria-label="统计日期" value={value.anchor} disabled={busy} onChange={e=>set({anchor:e.target.value})}/>
            <small>{value.kind==='WEEKLY'?'按所在周，周一至周日':value.kind==='MONTHLY'?'按所在自然月':value.kind==='QUARTERLY'?'按所在自然季度':value.kind==='YEARLY'?'按所在自然年':'按当日 00:00—24:00'}</small>
          </label>
        )}
        <div className="rp-query-slot">
          <Button primary disabled={busy||missingOrder||tooLong} onClick={onQuery}>{busy?'统计中…':'查询统计'}</Button>
        </div>
      </div>
    </div>
  );
}

/** 还没检完（待开始或检测中）的任务数。 */
export function unfinishedTasks(s:Snapshot):number{return s.tasks.filter(t=>t.state==='CREATED'||t.state==='RUNNING').length;}

function Summary({s}:{s:Snapshot}){
  const t=s.totals;
  return (
    <>
      <div className="rp-kpis">
        {[
          ['检测记录',num(t.total,0),reportTaskCountLabel(s)],
          ['已判定符合率',rate(t),`符合 ${num(t.passed,0)} / 已判定 ${num(t.passed+t.failed,0)}`],
          ['超限记录',num(t.failed,0),''],
          ['需核查记录',num(t.invalid+t.unevaluated,0),'无效、隔离或未判定']
        ].map(([a,b,c],i)=>(
          <div key={a} className={`rp-kpi k${i}`}><span>{a}</span><strong>{b}</strong><small>{c}</small></div>
        ))}
      </div>
      <div className="rp-conclusion">
        <strong>检测结论摘要</strong>
        <p>{conclusion(s)}</p>
        <small>{s.scope.label} · 截止 {time(s.captured_at)} · 按采样时间统计</small>
      </div>
      {s.task_order?.line_id&&!s.scope.label?.includes(`任务单 ${s.task_order.line_id}`)&&(
        <div className="rp-conclusion"><strong>任务单 {s.task_order.line_id}</strong></div>
      )}
    </>
  );
}

function Tables({s}:{s:Snapshot}){
  const [page,setPage]=useState(1);
  useEffect(()=>setPage(1),[s]);
  if(isWireGapOnlyMode()&&s.scope.kind==='TASK_ORDER'&&s.tasks.length===1)return null;
  const rows=matrix(s),cols=Object.values(activeReportMetrics());
  const pages=Math.max(1,Math.ceil(rows.length/10));
  return (
    <div className="rp-panel">
      <div className="rp-panel-head">
        <h3>任务单检测结果汇总</h3>
        <small>{reportTaskCountLabel(s)}{showPagination(pages)&&' · 每页 10 项'}</small>
      </div>
      <div className="rp-scroll">
        <table>
          <thead><tr><th>任务单号</th>{cols.map(m=><th key={m}>{m}</th>)}</tr></thead>
          <tbody>
            {rows.slice((page-1)*10,page*10).map(r=>(
              <tr key={r.id}>
                <td><strong>{r.label}</strong></td>
                {r.columns.map(c=>(
                  <td key={c.metric}>
                    <span className={c.failed?'rp-bad':c.other||!c.total?'rp-muted':'rp-good'}>{c.label}</span><br/>
                    <small>{num(c.total,0)} 条</small>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length&&<p>所选范围没有检测任务记录。</p>}
      {showPagination(pages)&&<div className="rp-actions">
        <Button disabled={page===1} onClick={()=>setPage(page-1)}>上一页</Button>
        <span>{page} / {pages}</span>
        <Button disabled={page>=pages} onClick={()=>setPage(page+1)}>下一页</Button>
      </div>}
    </div>
  );
}

function Charts({s}:{s:Snapshot}){
  const t=s.totals,activeCodes=Object.keys(activeReportMetrics());
  const buckets=[...new Set((s.timeline||[]).filter(m=>activeCodes.includes(m.metric_code)&&m.bucket).map(m=>m.bucket!))].sort();
  const useTimeline=activeCodes.length===1&&buckets.length>0;
  const rightTitle=useTimeline?'分时段检测结果趋势':(activeCodes.length===4?'四项检测结果对比':'检测项目结果对比');
  const xLabels=useTimeline
    ?buckets.map(b=>{const clean=time(b).replace(/（.*?）$/,'');return s.scope.kind==='DAILY'?clean.replace(/^\d{4}-\d{2}-\d{2}\s+/,'').slice(0,5):clean.slice(5,10);})
    :activeCodes.map(c=>c==='WIRE_GAP'&&activeCodes.length===4?'间隙':(metrics[c]||metricShortLabels[c]));
  return (
    <div className="rp-charts">
      <div className="rp-panel">
        <h3>检测结果分布</h3>
        <AnalyticsChart label="检测结果分布" option={{animation:false,tooltip:{trigger:'item'},legend:{bottom:0},color:['#169e85','#df5267','#a3b2c8','#dfae47'],series:[{type:'pie',radius:['50%','75%'],center:['50%','44%'],label:{show:false},data:[{name:'符合',value:t.passed},{name:'超限',value:t.failed},{name:'无效/隔离',value:t.invalid},{name:'未判定',value:t.unevaluated}]}]}}/>
      </div>
      <div className="rp-panel">
        <h3>{rightTitle}</h3>
        <AnalyticsChart label={rightTitle} option={{animation:false,tooltip:{trigger:'axis'},legend:{bottom:0},color:['#169e85','#df5267','#a3b2c8'],grid:{left:55,right:15,top:20,bottom:65},xAxis:{type:'category',data:xLabels},yAxis:{type:'value',minInterval:1},series:[['符合','passed'],['超限','failed'],['需核查','other']].map(([name,key])=>({name,type:'bar' as const,barMaxWidth:40,stack:'all',data:useTimeline?buckets.map(b=>(s.timeline||[]).filter(m=>activeCodes.includes(m.metric_code)&&m.bucket===b).reduce((n,m)=>n+(key==='other'?m.invalid+m.unevaluated:Number(m[key as 'passed'|'failed'])),0)):activeCodes.map(c=>s.metrics.filter(m=>m.metric_code===c).reduce((n,m)=>n+(key==='other'?m.invalid+m.unevaluated:Number(m[key as 'passed'|'failed'])),0))}))}}/>
      </div>
    </div>
  );
}

function Preview({snapshot,scopeVersion}:{snapshot:Snapshot;scopeVersion?:number}){
  const [page,setPage]=useState(0),[error,setError]=useState('');
  const host=useRef<HTMLDivElement>(null),pages=planPages(snapshot);
  useEffect(()=>setPage(0),[scopeVersion??snapshot]);
  const safePage=Math.min(page,Math.max(0,pages.length-1));
  useEffect(()=>{
    let active=true;
    void loadReportAssets().then(()=>{
      if(active&&host.current&&pages.length){
        host.current.replaceChildren(renderPage(snapshot,pages[safePage],safePage,pages.length));
      }
    }).catch(e=>setError(e.message));
    return()=>{active=false;};
  },[snapshot,safePage]);
  return (
    <div className="rp-preview">
      <div className="rp-actions">
        <strong>报告预览 · A4{showPagination(pages.length)&&` 共 ${pages.length} 页`}</strong>
        {showPagination(pages.length)&&<>
          <Button disabled={safePage===0} onClick={()=>setPage(safePage-1)}>上一页</Button>
          <select aria-label="预览页码" value={safePage} onChange={e=>setPage(+e.target.value)}>
            {pages.map((p,i)=><option key={i} value={i}>第 {i+1} 页 · {p.title}</option>)}
          </select>
          <Button disabled={safePage>=pages.length-1} onClick={()=>setPage(safePage+1)}>下一页</Button>
        </>}
      </div>
      {error&&<p role="alert">{error}</p>}
      <div ref={host} className="rp-paper" role="img" aria-label={`报告第 ${safePage+1} 页`}/>
      <small>长图每 5 页一段，多段打包为 ZIP；超过 100 页的 PDF 自动分卷。</small>
    </div>
  );
}

export function ReportingReports({api,user,params}:Props){
  const active=activeReportMetrics(),activeCodes=Object.keys(active);
  const write=!user||user.permissions.includes('reports:write');
  const urlTab=params?.get('tab')==='archived'?'archived':'workbench';
  const [activeTab,setActiveTab]=useState<'workbench'|'archived'>(urlTab);
  useEffect(()=>{setActiveTab(urlTab);},[urlTab]);

  const [viewMode,setViewMode]=useState<'web'|'paper'>(()=>params?.get('mode')==='paper'?'paper':'web');
  const [input,setInput]=useState(()=>initial(params));
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [scopeVersion,setScopeVersion]=useState(0);
  const [busy,setBusy]=useState(false);
  const [confirmUnfinished,setConfirmUnfinished]=useState(false);
  const [error,setError]=useState('');
  const [scopeDirty,setScopeDirty]=useState(false);
  const [list,setList]=useState<{items:any[];total:number}>({items:[],total:0});
  const [page,setPage]=useState(1);
  const [filter,setFilter]=useState('');
  const [listTick,setListTick]=useState(0);
  const [legacy,setLegacy]=useState<any[]>([]);
  const [showLegacy,setShowLegacy]=useState(false);

  const key=useRef('');
  const autoQueried=useRef(false);

  useEffect(()=>{
    let live=true;
    void api.request<any>(`/reporting/reports?page=${page}&kind=${filter}`).then(r=>{
      if(live&&r&&Array.isArray(r.items))setList(r);
    }).catch(e=>{
      if(live&&activeTab==='archived')setError((e as Error).message);
    });
    return()=>{live=false;};
  },[api,page,filter,listTick,activeTab]);

  async function query(){
    if(missingScope(input)||lineIdTooLong(input))return;
    setBusy(true);setError('');
    try{
      const next=await api.request<Snapshot>('/reporting/preview',input,{},undefined,60000);
      setSnapshot(next);
      setScopeVersion(v=>v+1);
      setScopeDirty(false);
    }catch(e){
      setError((e as Error).message);
      setSnapshot(null);
      // TASKNO03：刚查过（没查到或出错），范围并没有再改，不再提示“范围已改，请点查询统计”。
      setScopeDirty(false);
    }finally{
      setBusy(false);
    }
  }

  useEffect(()=>{
    if(activeTab!=='workbench'||autoQueried.current)return;
    if(missingScope(input)||lineIdTooLong(input))return;
    autoQueried.current=true;
    void query();
  },[activeTab]);

  const onScopeChange=(next:ScopeInput)=>{
    setInput(next);
    setScopeDirty(true);
    key.current='';
  };

  const onPresentationChange=(patch:Partial<ScopeInput['presentation']>)=>{
    setInput(prev=>({...prev,presentation:{...prev.presentation,...patch}}));
    key.current='';
  };

  const liveSnapshot=useMemo(
    ()=>snapshot?({...snapshot,presentation:input.presentation}):null,
    [snapshot,input.presentation]
  );

  async function generate(){
    setBusy(true);setError('');
    try{
      key.current||=safeRandomUUID();
      const r=await api.request<{id:string}>('/reporting/reports:generate',input,{'Idempotency-Key':key.current},undefined,60000);
      location.hash=`report?periodic=${r.id}`;
    }catch(e){
      setError((e as Error).message);
    }finally{
      setBusy(false);
    }
  }

  async function history(){
    setShowLegacy(!showLegacy);
    if(!legacy.length){
      try{
        const r=await api.request<any>('/reports?limit=100');
        setLegacy(Array.isArray(r)?r:r.items||[]);
      }catch(e){
        setError((e as Error).message);
      }
    }
  }

  const subtitle='按任务单或周期统计，生成质量报告。';
  // TASKNO03：“任务单报”下面只显示任务单报的结果。任务单号没填或超长（查不了）时，或页面上留的还是日报等周期报告的结果时，
  // 都不显示，免得把别的报告的数字当成这个任务单的。
  const taskTab=input.kind==='TASK_ORDER';
  const noLineId=taskTab&&missingScope(input);
  const cannotQuery=noLineId||lineIdTooLong(input);
  const showResult=!(taskTab&&(cannotQuery||snapshot?.scope.kind!=='TASK_ORDER'));
  const archivePages=Math.max(1,Math.ceil(list.total/20));
  const hasLegacy=showLegacy||legacy.length>0;

  return (
    <div className="rp">
      <PageTitle title="统计与质量报告" subtitle={subtitle}/>
      <div className="rp-workbench-tabs" role="tablist" aria-label="统计与报告工作区">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab==='workbench'}
          className={activeTab==='workbench'?'active':''}
          onClick={()=>setActiveTab('workbench')}
        >
          统计分析与报告编制
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab==='archived'}
          className={activeTab==='archived'?'active':''}
          onClick={()=>setActiveTab('archived')}
        >
          已归档报告（{list.total}）
        </button>
      </div>

      {error&&<div className="rp-error" role="alert">{error}</div>}

      {activeTab==='workbench'?(
        <>
          <Controls value={input} onChange={onScopeChange} onQuery={()=>void query()} busy={busy}/>
          {(noLineId||(missingScope(input)&&!snapshot))&&(
            <p className="rp-notice">请填写任务单号。</p>
          )}
          {/* 任务单号没填或超长时查询按钮是停用的，不再叠一句“请点查询统计”（超长时输入框下另有提示）。 */}
          {scopeDirty&&!cannotQuery&&(
            <p className="rp-notice">范围已改，请点“查询统计”。</p>
          )}
          {snapshot&&liveSnapshot&&showResult&&(
            <>
              <Summary s={snapshot}/>
              <div className="rp-mode-bar">
                <div className="rp-mode-switch" role="group" aria-label="结果展示方式">
                  <button type="button" className={viewMode==='web'?'active':''} onClick={()=>setViewMode('web')}>在线统计视图</button>
                  <button type="button" className={viewMode==='paper'?'active':''} onClick={()=>setViewMode('paper')}>A4 报告编制与预览</button>
                </div>
                
              </div>

              {viewMode==='web'?(
                <>
                  <Charts s={snapshot}/>
                  <Tables s={snapshot}/>
                  <div className="rp-panel">
                    <h3>指标数值统计</h3>
                    <div className="rp-scroll">
                      <table>
                        <thead><tr><th>检测项目 / 量测方式</th><th>单位</th><th>有效数</th><th>最小值</th><th>均值</th><th>最大值</th><th>符合率</th></tr></thead>
                        <tbody>
                          {snapshot.metrics.filter(m=>activeCodes.includes(m.metric_code)).map((m,i)=>(
                            <tr key={i}>
                              <td>{metrics[m.metric_code]}<br/><small>{methodDisplayLabel(m.method_id)}</small></td>
                              <td>{unit(m.unit)}</td>
                              <td>{num(m.valid,0)}</td>
                              <td>{num(m.minimum)}</td>
                              <td>{num(m.average)}</td>
                              <td>{num(m.maximum)}</td>
                              <td>{rate(m)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              ):(
                <>
                  <div className="rp-panel">
                    <div className="rp-panel-head">
                      <h3>{write?'报告抬头与版式设置':'版式设置（只读账号仅可预览）'}</h3>
                      <span className="rp-tag">PDF / 拼接长图</span>
                    </div>
                    <div className="rp-fields">
                      {([['supplier','出具单位'],['recipient','接收单位'],['title','报告标题（可选）']] as const).map(([fieldKey,label])=>(
                        <label key={fieldKey}>{label}
                          <input
                            aria-label={label}
                            maxLength={40}
                            value={input.presentation[fieldKey]}
                            disabled={busy}
                            placeholder={fieldKey==='title'?'线缆生产质量检测报告':'填写实际单位名称'}
                            onChange={e=>onPresentationChange({[fieldKey]:e.target.value})}
                          />
                        </label>
                      ))}
                    </div>
                    <div className="rp-actions">
                      <label>
                        <input type="checkbox" checked={input.presentation.trends} disabled={busy} onChange={e=>onPresentationChange({trends:e.target.checked})}/> 包含趋势图
                      </label>
                      <label className="rp-check-secondary">
                        <input type="checkbox" checked={input.presentation.details} disabled={busy} onChange={e=>onPresentationChange({details:e.target.checked})}/> 包含任务明细
                      </label>
                      {write&&(
                        <Button primary disabled={busy||scopeDirty||!snapshot.totals.total} onClick={()=>{if(unfinishedTasks(snapshot)&&!confirmUnfinished)setConfirmUnfinished(true);else{setConfirmUnfinished(false);void generate();}}}>
                          {busy?'归档中…':'生成并归档'}
                        </Button>
                      )}
                    </div>
                    {write&&confirmUnfinished&&unfinishedTasks(snapshot)>0&&(
                      <div className="rp-confirm" role="alert">
                        <span>还有 {unfinishedTasks(snapshot)} 个任务没检完，之后的数据不会进这份报告。</span>
                        <Button primary disabled={busy} onClick={()=>{setConfirmUnfinished(false);void generate();}}>仍然生成</Button>
                        <Button disabled={busy} onClick={()=>setConfirmUnfinished(false)}>先不生成</Button>
                      </div>
                    )}
                    <p className="rp-footnote">归档后内容固定；之后新增的记录需重新生成报告。</p>
                  </div>
                  <Preview snapshot={liveSnapshot} scopeVersion={scopeVersion}/>
                </>
              )}
            </>
          )}
        </>
      ):(
        <div className="rp-panel">
          <div className="rp-panel-head">
            <h3>已归档报告 <small>共 {list.total} 份</small></h3>
            <div className="rp-archive-tools">
              <select aria-label="归档报告类型" value={filter} onChange={e=>{setFilter(e.target.value);setPage(1);}}>
                <option value="">全部类型</option>
                {Object.entries(kinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}
              </select>
              <Button onClick={()=>setListTick(n=>n+1)}>刷新列表</Button>
            </div>
          </div>
          <div className="rp-scroll">
            <table>
              <thead><tr><th>报告编号 / 接收单位</th><th>类型 / 范围</th><th>记录 / 超限</th><th>生成时间</th><th>操作</th></tr></thead>
              <tbody>
                {list.items.map((r:any)=>(
                  <tr key={r.id}>
                    <td>{r.report_code}<br/><small>{r.presentation?.recipient||'—'}</small></td>
                    <td>{kinds[r.kind as Kind]}<br/><small>{r.scope?.label}</small></td>
                    <td>{num(r.totals?.total,0)} / <span className="rp-bad">{num(r.totals?.failed,0)}</span></td>
                    <td>{time(r.created_at)}</td>
                    <td><a href={`#report?periodic=${r.id}`}>查看与导出</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!list.total&&(
            <div className="rp-empty-archive">
              <p className="rp-footnote">暂无归档报告。</p>
              <Button onClick={()=>setActiveTab('workbench')}>前往统计与编制</Button>
            </div>
          )}
          {(showPagination(archivePages)||hasLegacy)&&<div className="rp-actions">
            {showPagination(archivePages)&&<>
              <Button disabled={page===1} onClick={()=>setPage(page-1)}>上一页</Button>
              <span>{page} / {archivePages}</span>
              <Button disabled={page>=archivePages} onClick={()=>setPage(page+1)}>下一页</Button>
            </>}
            {hasLegacy&&<Button onClick={()=>void history()}>{showLegacy?'收起旧版报告':'查看旧版归档'}</Button>}
          </div>}
          {showLegacy&&(
            <div>
              {legacy.length?legacy.map(r=><p key={r.id}><a href={`#report?id=${r.id}`}>{r.report_code||r.id}</a> · {time(r.created_at)}</p>):<p>暂无旧版归档。</p>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export const ReportingAnalytics=ReportingReports;

export function ReportingView(props:Props){
  const id=props.params?.get('periodic');
  return id?<FrozenView api={props.api} id={id} user={props.user}/>:<LegacyReport api={props.api} data={props.data} user={props.user} params={props.params!} refresh={props.refresh!}/>;
}

function FrozenView({api,id,user}:{api:ApiClient;id:string;user?:Person}){
  const [s,setS]=useState<Snapshot|null>(null),[error,setError]=useState(''),[progress,setProgress]=useState('');
  const canWrite=!user||user.permissions.includes('reports:write');
  const pageCount=s?planPages(s).length:0;
  useEffect(()=>{
    let live=true;setS(null);
    void api.request<Snapshot>(`/reporting/reports/${encodeURIComponent(id)}`).then(r=>{if(live)setS(r);}).catch(e=>{if(live)setError(e.message);});
    return()=>{live=false;};
  },[api,id]);
  async function download(format:'pdf'|'png'){
    if(!s)return;
    setProgress('准备导出…');setError('');
    try{await exportReport(s,format,setProgress);}catch(e){setError((e as Error).message);}finally{setProgress('');}
  }
  const upd=s?.post_report_updates;
  const reopenHref=useMemo(()=>{
    if(!s)return '#reports';
    const q=new URLSearchParams();
    q.set('kind',s.scope.kind);
    if(s.scope.anchor)q.set('anchor',s.scope.anchor);
    if(s.scope.kind==='TASK_ORDER'&&(s.scope.line_id||s.task_order?.line_id))q.set('line_id',s.scope.line_id||s.task_order?.line_id||'');
    if(s.scope.order_id)q.set('order_id',s.scope.order_id);
    if(s.scope.environment)q.set('environment',s.scope.environment);
    return `#reports?${q.toString()}`;
  },[s]);
  const updSummaryText=useMemo(()=>{
    if(!upd||upd.check_failed||!upd.has_updates)return '';
    const parts:string[]=[];
    if(upd.added_records>0){
      parts.push(`新补入 ${num(upd.added_records,0)} 条记录${upd.added_fail_records>0?`（含超限 ${num(upd.added_fail_records,0)} 条）`:''}`);
    }
    if((upd.added_task_count||0)>0)parts.push(`新增 ${num(upd.added_task_count,0)} 轮检测任务`);
    if((upd.removed_task_count||0)>0)parts.push(`有 ${num(upd.removed_task_count,0)} 轮原任务已作废或改单移出`);
    if(upd.false_alarm_changed)parts.push('误报复核结论已更新');
    if(!parts.length)parts.push('检测数据已更新');
    return `本报告生成后，该范围${parts.join('、')}（旧报告未包含）。原报告保留历史快照${canWrite?'，请核查后重新生成新版报告':''}。`;
  },[upd,canWrite]);
  return (
    <div className="rp">
      <PageTitle title="质量检测报告" subtitle={s?.report_code||'读取报告快照…'} actions={<><a href="#reports?tab=archived">返回已归档报告</a><Button disabled={!s||!!progress} onClick={()=>void download('png')}>导出拼接长图</Button><Button primary disabled={!s||!!progress} onClick={()=>void download('pdf')}>导出 PDF</Button></>}/>
      {error&&<div className="rp-error" role="alert">{error}</div>}
      {progress&&<p role="status">{progress}</p>}
      {s&&upd?.check_failed&&(
        <div className="shopfloor-alert-bar is-warn" role="status">
          <span>暂时无法核实本报告归档后是否有新增或变更数据，请稍后刷新页面核对。</span>
        </div>
      )}
      {s&&!upd?.check_failed&&upd?.has_updates&&(
        <div className={`shopfloor-alert-bar ${upd.added_fail_records>0?'is-danger':'is-warn'}`} role="alert">
          <span>{updSummaryText}</span>
          <div className="shopfloor-alert-actions">
            {upd.added_fail_records>0&&<a className="btn" href="#alarms">查看新增超限</a>}
            {canWrite&&<a className="btn primary" href={reopenHref}>重新统计并出新版</a>}
          </div>
        </div>
      )}
      {s&&(
        <>
          <div className="rp-conclusion">
            <strong>已归档 · {kinds[s.scope.kind]}</strong>
            <p>{s.scope.label} · 生成于 {time(s.captured_at)}{showPagination(pageCount)&&` · 共 ${pageCount} 页`}</p>
          </div>
          <Preview snapshot={s}/>
        </>
      )}
    </div>
  );
}
