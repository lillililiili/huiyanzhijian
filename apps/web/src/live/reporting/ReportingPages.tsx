import {useEffect,useMemo,useRef,useState} from 'react';
import {PageTitle} from '../../ui/PageTitle';
import {Button} from '../../ui/Button';
import {AnalyticsChart} from '../AnalyticsCharts';
import {ReportLiveView as LegacyReport} from '../ReportsLivePage';
import type {ApiClient,Person,Workspace} from '../api';
import {type Snapshot,type ScopeInput,type Kind,kinds,metrics,metricShortLabels,activeReportMetrics,methodDisplayLabel,num,rate,matrix,time,conclusion,unit,missingScope,taskOrderSpecText,lineIdTooLong,LINE_ID_MAX} from './model';
import {planPages,renderPage,loadReportAssets,exportReport} from './render';
import './reporting.css';

type Props={api:ApiClient;user:Person;data:Workspace;params?:URLSearchParams;refresh?:()=>Promise<void>};
const today=()=>new Date(Date.now()+28800000).toISOString().slice(0,10);

/**
 * 查询失败时给用户看的话。查不到任务单是正常业务情况，直接说人话；
 * 其他业务提示去掉后面的请求编号，只有系统故障（5xx）才保留，方便报修。
 */
export function queryErrorText(e:unknown,input:Pick<ScopeInput,'kind'>):string{
  const err=e as Error&{status?:number;code?:string;requestId?:string};
  if(err.code==='NOT_FOUND'&&input.kind==='TASK_ORDER')return '没有这个任务单的数据，请核对单号。';
  const message=err.message||'查询失败，请重试';
  return err.requestId&&err.status&&err.status<500?message.replace(`（请求 ${err.requestId}）`,''):message;
}

function initial(params?:URLSearchParams):ScopeInput{
  const kind=params?.get('kind') as Kind;
  return {
    kind:kind in kinds?kind:'DAILY',
    anchor:params?.get('anchor')||today(),
    order_id:params?.get('order_id')||'',
    line_id:params?.get('line_id')||'',
    environment:'',
    presentation:{supplier:'',recipient:'',title:'',trends:true,details:true}
  };
}

function Controls({value,onChange,onQuery,orders,busy}:{value:ScopeInput;onChange:(s:ScopeInput)=>void;onQuery:()=>void;orders:any[];busy:boolean}){
  const set=(patch:Partial<ScopeInput>)=>onChange({...value,...patch});
  const missingOrder=missingScope(value);
  const taskOrder=value.kind==='TASK_ORDER',tooLong=lineIdTooLong(value);
  return (
    <div className="rp-controls">
      <div className="rp-tabs" role="group" aria-label="报告类型">
        {Object.entries(kinds).map(([key,label])=>(
          <button key={key} type="button" disabled={busy} className={value.kind===key?'active':''} onClick={()=>set({kind:key as Kind})}>{label}</button>
        ))}
      </div>
      <div className="rp-fields rp-filter-row">
        {taskOrder&&(
          <label>任务单号
            {/* 不设 maxLength：粘贴超长单号时浏览器会悄悄截掉，查出来的是另一个单号。超长时明说。 */}
            <input type="text" aria-label="任务单号" value={value.line_id||''} aria-invalid={tooLong||undefined} disabled={busy} placeholder="请输入现场任务单号" onChange={e=>set({line_id:e.target.value})}/>
            {tooLong?<small className="rp-bad" role="alert">任务单号最多 {LINE_ID_MAX} 个字，现在 {(value.line_id||'').trim().length} 个，请核对。</small>:<small>汇总该单号在各设备的检测</small>}
          </label>
        )}
        {value.kind!=='WORK_ORDER'&&!taskOrder&&(
          <label>统计日期
            <input type="date" aria-label="统计日期" value={value.anchor} disabled={busy} onChange={e=>set({anchor:e.target.value})}/>
            <small>{value.kind==='WEEKLY'?'按所在周，周一至周日':value.kind==='MONTHLY'?'按所在自然月':value.kind==='QUARTERLY'?'按所在自然季度':value.kind==='YEARLY'?'按所在自然年':'按当日 00:00—24:00'}</small>
          </label>
        )}
        {!taskOrder&&<label>{value.kind==='WORK_ORDER'?'选择工单':'工单范围'}
          <select aria-label="工单范围" value={value.order_id} disabled={busy} onChange={e=>set({order_id:e.target.value})}>
            <option value="">{value.kind==='WORK_ORDER'?'请选择工单':'全部工单'}</option>
            {orders.map(o=><option key={o.id} value={o.id}>{o.external_code}</option>)}
          </select>
          <small>{value.kind==='WORK_ORDER'?'汇总该工单全部线缆':'可选'}</small>
        </label>}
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
          ['检测记录',num(t.total,0),`${s.tasks.length} 个任务 · ${s.spools.length} 根线缆`],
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
      {s.task_order&&(
        <div className="rp-conclusion">
          {/* 任务单号已在上一张卡片写过，这里只说规格。 */}
          <strong>规格</strong>
          <p>{taskOrderSpecText(s.task_order)}{s.task_order.specification_pending_tasks.length>0&&<> · <a href={`#tasks?q=${encodeURIComponent(s.task_order.line_id)}&spec_pending=true`}>去确认规格</a></>}</p>
        </div>
      )}
    </>
  );
}

function Tables({s}:{s:Snapshot}){
  const [page,setPage]=useState(1);
  useEffect(()=>setPage(1),[s]);
  const rows=matrix(s),cols=Object.values(activeReportMetrics());
  return (
    <div className="rp-panel">
      <div className="rp-panel-head">
        <h3>{cols.length===4?'线缆四项检测矩阵':'线缆检测结果矩阵'}</h3>
        <small>{rows.length} 根线缆 · 每页 10 根</small>
      </div>
      <div className="rp-scroll">
        <table>
          <thead><tr><th>工单 / 盘号</th>{cols.map(m=><th key={m}>{m}</th>)}</tr></thead>
          <tbody>
            {rows.slice((page-1)*10,page*10).map(r=>(
              <tr key={r.spool.id}>
                <td>
                  <small>{s.orders.find(o=>o.id===r.spool.work_order_id)?.external_code}</small><br/>
                  <a href={`#trace?spool=${encodeURIComponent(r.spool.id)}`}>{r.spool.spool_code}</a>
                </td>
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
      {!rows.length&&<p>所选范围没有线缆记录。</p>}
      <div className="rp-actions">
        <Button disabled={page===1} onClick={()=>setPage(page-1)}>上一页</Button>
        <span>{page} / {Math.max(1,Math.ceil(rows.length/10))}</span>
        <Button disabled={page*10>=rows.length} onClick={()=>setPage(page+1)}>下一页</Button>
      </div>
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
        <strong>报告预览 · A4 共 {pages.length} 页</strong>
        <Button disabled={safePage===0} onClick={()=>setPage(safePage-1)}>上一页</Button>
        <select aria-label="预览页码" value={safePage} onChange={e=>setPage(+e.target.value)}>
          {pages.map((p,i)=><option key={i} value={i}>第 {i+1} 页 · {p.title}</option>)}
        </select>
        <Button disabled={safePage>=pages.length-1} onClick={()=>setPage(safePage+1)}>下一页</Button>
      </div>
      {error&&<p role="alert">{error}</p>}
      <div ref={host} className="rp-paper" role="img" aria-label={`报告第 ${safePage+1} 页`}/>
      <small>长图每 5 页一段，多段打包为 ZIP；超过 100 页的 PDF 自动分卷。</small>
    </div>
  );
}

function useOrders(api:ApiClient){
  const [orders,setOrders]=useState<any[]>([]),[error,setError]=useState('');
  useEffect(()=>{
    let live=true;
    void api.all<any>('/work-orders').then(r=>{if(live)setOrders(r);}).catch(e=>{if(live)setError(e.message);});
    return()=>{live=false;};
  },[api]);
  return {orders,error};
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
  const {orders,error:orderError}=useOrders(api);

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
      setError(queryErrorText(e,input));
      setSnapshot(null);
      // 已经按这个范围查过了（只是没查到），不再提示“范围已改，请点查询统计”。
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
    setError('');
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
      key.current||=crypto.randomUUID();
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

  const subtitle=activeCodes.length===4
    ?'按周期、工单或任务单统计，生成报告。'
    :`${Object.values(active).join('、')}：按周期、工单或任务单统计，生成报告。`;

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

      {(error||orderError)&&<div className="rp-error" role="alert">{error||orderError}</div>}

      {activeTab==='workbench'?(
        <>
          <Controls value={input} onChange={onScopeChange} onQuery={()=>void query()} orders={orders} busy={busy}/>
          {missingScope(input)&&!snapshot&&(
            <p className="rp-notice">{input.kind==='TASK_ORDER'?'请填写任务单号。':'请选择工单。'}</p>
          )}
          {/* 没填单号、单号超长时已各有提示，不再叠一句“范围已改”。 */}
          {scopeDirty&&!lineIdTooLong(input)&&!(missingScope(input)&&!snapshot)&&(
            <p className="rp-notice">范围已改，请点“查询统计”。</p>
          )}
          {snapshot&&liveSnapshot&&(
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
          <div className="rp-actions">
            <Button disabled={page===1} onClick={()=>setPage(page-1)}>上一页</Button>
            <span>{page} / {Math.max(1,Math.ceil(list.total/20))}</span>
            <Button disabled={page*20>=list.total} onClick={()=>setPage(page+1)}>下一页</Button>
            {(showLegacy||legacy.length>0)&&<Button onClick={()=>void history()}>{showLegacy?'收起旧版报告':'查看旧版归档'}</Button>}
          </div>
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
  return id?<FrozenView api={props.api} id={id}/>:<LegacyReport api={props.api} data={props.data} user={props.user} params={props.params!} refresh={props.refresh!}/>;
}

function FrozenView({api,id}:{api:ApiClient;id:string}){
  const [s,setS]=useState<Snapshot|null>(null),[error,setError]=useState(''),[progress,setProgress]=useState('');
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
  return (
    <div className="rp">
      <PageTitle title="质量检测报告" subtitle={s?.report_code||'读取报告快照…'} actions={<><a href="#reports?tab=archived">返回已归档报告</a><Button disabled={!s||!!progress} onClick={()=>void download('png')}>导出拼接长图</Button><Button primary disabled={!s||!!progress} onClick={()=>void download('pdf')}>导出 PDF</Button></>}/>
      {error&&<div className="rp-error" role="alert">{error}</div>}
      {progress&&<p role="status">{progress}</p>}
      {s&&(
        <>
          <div className="rp-conclusion">
            <strong>已归档 · {kinds[s.scope.kind]}</strong>
            <p>{s.scope.label} · 生成于 {time(s.captured_at)} · 共 {planPages(s).length} 页</p>
          </div>
          <Preview snapshot={s}/>
        </>
      )}
    </div>
  );
}
