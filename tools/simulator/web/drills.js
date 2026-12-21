'use strict';

(function(){
 if(!$('drills-module'))return;

 let catalog={cards:[],full_68:[]};
 let catalogLoaded=false;
 let savedOptions={};
 let currentScenarioId='rush_insert';
 let currentResult=null;
 let visibleActCount=0;
 let playbackTimer=null;
 let playbackPaused=false;
 let drillBusy=false;
 let pendingConfirmAction=null;

 document.querySelectorAll('#drill-options-dialog [data-close], #drill-68-dialog [data-close], #drill-raw-dialog [data-close], #drill-confirm-dialog [data-close]').forEach(btn=>{
  btn.onclick=()=>$(btn.dataset.close).close();
 });

 const manualBtn=$('toggle-manual-workbench');
 if(manualBtn){
  manualBtn.onclick=()=>{
   $('compat-nav-drawer').hidden=true;
   chooseTab(activeTab==='workbench'?'drills':'workbench');
  };
 }

 const backToWb=$('back-to-workbench');
 if(backToWb){
  backToWb.textContent='← 返回车间意外演练台';
  backToWb.onclick=()=>{
   $('compat-nav-drawer').hidden=true;
   chooseTab('drills');
  };
 }

 function optionsFor(cardId){
  const card=(catalog.cards||[]).find(c=>c.id===cardId);
  const out={};
  if(card){
   for(const o of (card.options||[]))out[o.key]=o.defaultValue;
  }
  return Object.assign(out,savedOptions[cardId]||{});
 }

 async function ensureCatalog(){
  if(catalogLoaded&&catalog.cards.length)return;
  try{
   const [cat,vCheck]=await Promise.all([
    api('/drills/catalog'),
    api('/drills/vendor-check').catch(()=>null),
   ]);
   catalog=cat||{cards:[],full_68:[]};
   catalogLoaded=true;
   if(vCheck&&$('drill-vendor-badge')){
    $('drill-vendor-badge').textContent=vCheck.ok
     ?`厂家真机接口内建快速自检 ${vCheck.passed}/${vCheck.total} 项通过 · 25 字段 + 1 帧多缝同构`
     :`厂家协议快速自检 ${vCheck.passed}/${vCheck.total}`;
   }
   renderCards();
  }catch(e){
   error(e.message||'读取车间意外清单失败');
  }
 }

 function renderCards(){
  const grid=$('drill-cards-grid');
  if(!grid)return;
  grid.innerHTML=(catalog.cards||[]).map((c,idx)=>`
   <article class="drill-story-card ${idx===0?'is-featured':''}" data-drill-card="${escape(c.id)}">
     <div class="drill-card-top">
       <span class="drill-card-icon" aria-hidden="true">${escape(c.icon)}</span>
       <span class="drill-card-badge tone-${escape(c.badge_tone)}">${escape(c.badge)}</span>
     </div>
     <h3 class="drill-card-title">${escape(c.title)}</h3>
     <p class="drill-card-story">${escape(c.story)}</p>
     <div class="drill-card-actions">
       <button type="button" class="primary drill-run-btn" data-run-drill="${escape(c.id)}" ${drillBusy?'disabled':''}>▶ 模拟这个情况</button>
       <button type="button" class="drill-opt-btn" data-config-drill="${escape(c.id)}" ${drillBusy?'disabled':''}>改条件</button>
     </div>
   </article>
  `).join('');
 }

 function setStepperMode(mode,cardTitle){
  const s1=$('drill-step-btn-1'),s2=$('drill-step-pill-2'),s3=$('drill-step-pill-3');
  if(mode==='PICK'){
   $('drill-stage-pick').hidden=false;
   $('drill-stage-result').hidden=true;
   s1.className='drill-step is-active';
   $('drill-step-num-1').textContent='1';
   $('drill-step-text-1').textContent='第 1 步：选一件车间发生的意外';
   s2.className='drill-step';
   s3.className='drill-step';
   stopPlaybackTimer();
  }else{
   $('drill-stage-pick').hidden=true;
   $('drill-stage-result').hidden=false;
   s1.className='drill-step is-done';
   $('drill-step-num-1').textContent='✓';
   $('drill-step-text-1').textContent=`第 1 步：已选“${cardTitle||'车间意外'}”`;
   s2.className='drill-step is-active';
   s3.className=mode==='VERIFIED_PASS'?'drill-step is-pass':mode==='VERIFIED_FAIL'?'drill-step is-fail':'drill-step is-active';
  }
 }

 function stopPlaybackTimer(){
  if(playbackTimer){
   clearInterval(playbackTimer);
   playbackTimer=null;
  }
 }

 function renderVisibleActs(){
  const host=$('drill-acts-list');
  if(!host||!currentResult)return;
  const acts=currentResult.acts||[];
  host.innerHTML=acts.map((act,idx)=>{
   const shown=idx<visibleActCount;
   const pillsHtml=(act.pills||[]).length
    ?`<div class="drill-gap-pills">${act.pills.map(p=>`<span class="drill-gap-pill tone-${escape(p.tone)}"><b>${escape(p.label)}</b> ${escape(p.valueText)}</span>`).join('')}</div>`
    :'';
   return `
    <article class="drill-act-item tone-${escape(act.tone)} ${shown?'is-visible':'is-pending'}">
      <div class="drill-act-head">
        <strong>第 ${act.actNo} 幕（${escape(act.timeLabel)}）· ${escape(act.title)}</strong>
        <span class="drill-act-tag">${escape(act.tag)}</span>
      </div>
      <div class="drill-act-lines">
        ${(act.lines||[]).map(line=>`<p>${escape(line)}</p>`).join('')}
      </div>
      ${pillsHtml}
    </article>
   `;
  }).join('');
  $('drill-btn-pause').textContent=playbackPaused?'▶ 继续回放':'⏸ 暂停';
  $('drill-btn-step').disabled=visibleActCount>=acts.length;
 }

 function startActPlayback(result){
  stopPlaybackTimer();
  playbackPaused=false;
  const total=(result.acts||[]).length;
  visibleActCount=total>0?1:0;
  renderVisibleActs();
  if(total<=1){
   renderVerdict(result);
   return;
  }
  playbackTimer=setInterval(()=>{
   if(playbackPaused)return;
   if(visibleActCount<total){
    visibleActCount++;
    renderVisibleActs();
   }
   if(visibleActCount>=total){
    stopPlaybackTimer();
    renderVerdict(result);
   }
  },550);
 }

 function renderVerdict(result){
  const banner=$('drill-verdict-banner');
  const card=$('drill-verdict-card');
  const checks=result.checks||[];
  const allPass=result.overall_status==='PASS';
  const anyFail=result.overall_status==='FAIL';
  setStepperMode(allPass?'VERIFIED_PASS':anyFail?'VERIFIED_FAIL':'RUNNING',result.scenario_title);

  card.className=`panel drill-verdict-card ${allPass?'is-pass':anyFail?'is-fail':'is-warn'}`;
  banner.className=`drill-verdict-banner ${allPass?'is-pass':anyFail?'is-fail':'is-warn'}`;
  $('drill-verdict-title').textContent=allPass
   ?'✅ 系统自动核对结论：全部处理正确！'
   :anyFail
    ?'❌ 系统自动核对发现未通过项（请检查下方标红项）'
    :'⚠️ 部分核对项暂时未能核实';
  $('drill-verdict-sub').textContent=allPass
   ?'（注：如果哪一项没处理对，这里会直接变红底并标出具体错在哪一条）'
   :'以下为实时向主平台数据库查验的真实对账结果：';
  $('drill-verdict-score').textContent=allPass
   ?`${result.pass_count} 项全通过`
   :`通过 ${result.pass_count} / ${result.total_checks} 项`;

  $('drill-checks-list').innerHTML=checks.map(chk=>{
   const mark=chk.status==='PASS'?'✓':chk.status==='FAIL'?'✗':'—';
   const cls=chk.status==='PASS'?'is-pass':chk.status==='FAIL'?'is-fail':'is-warn';
   return `
    <div class="drill-check-row ${cls}">
      <strong class="drill-check-title">${mark} ${chk.index}. ${escape(chk.title)}：</strong>
      <span>${escape(chk.detail)}</span>
    </div>
   `;
  }).join('');

  const pLink=$('drill-link-primary');
  pLink.href=result.links?.primary_url||'http://127.0.0.1:4181/#tasks';
  pLink.textContent='🔍 '+(result.links?.primary_label||'点此直接打开主系统（4181）亲眼查看这盘线');

  const sLink=$('drill-link-secondary');
  if(result.links?.secondary_url){
   sLink.hidden=false;
   sLink.href=result.links.secondary_url;
   sLink.textContent=result.links.secondary_label||'查看关联页面';
  }else{
   sLink.hidden=true;
  }
 }

 async function triggerSingleDrill(scenarioId,allowFinishCurrent=false,confirmTokens={}){
  if(drillBusy)return;
  const card=(catalog.cards||[]).find(c=>c.id===scenarioId);
  if(!card)return;
  currentScenarioId=scenarioId;
  drillBusy=true;
  renderCards();
  error('');

  setStepperMode('RUNNING',card.title);
  $('drill-running-heading').textContent=`正在演练：【${card.title}】`;
  $('drill-emitted-badge').textContent='正在向采集链路发送模拟现场数据…';
  $('drill-acts-list').innerHTML='<div class="drill-loading-box">正在按厂家真机 25 字段协议生成现场突发数据，并等待主平台（4192）真实入库对账…</div>';
  $('drill-verdict-card').className='panel drill-verdict-card';
  $('drill-verdict-banner').className='drill-verdict-banner is-loading';
  $('drill-verdict-title').textContent='正在去主系统核对任务、报警、照片与质量报告…';
  $('drill-verdict-sub').textContent='真实走完设备接口 → M08 采集器 → 4192 数据库入库与报警聚合';
  $('drill-verdict-score').textContent='核对中…';
  $('drill-checks-list').innerHTML='';

  try{
   const res=await fetch('/api/drills/run',{
    method:'POST',
    headers:{'Content-Type':'application/json','X-Sim-CSRF':csrf},
    body:JSON.stringify({
     scenario_id:scenarioId,
     options:optionsFor(scenarioId),
     allow_finish_current:allowFinishCurrent===true,
     ...(Array.isArray(confirmTokens.taskIds)?{confirm_task_ids:confirmTokens.taskIds}:{}),
     ...(confirmTokens.streamToken?{confirm_stream_token:confirmTokens.streamToken}:{}),
     ...(Array.isArray(confirmTokens.backlogIds)?{confirm_backlog_ids:confirmTokens.backlogIds}:{}),
    }),
    signal:AbortSignal.timeout(90000),
   });
   const data=await res.json();
   if(!res.ok)throw Error(data.message||'演练执行未完成');

   if(data.status==='NEEDS_CONFIRM'){
    setStepperMode('PICK');
    const nextTokens={
     taskIds:Array.from(new Set([...(confirmTokens.taskIds||[]),...(Array.isArray(data.confirm_task_ids)?data.confirm_task_ids:[])])),
     streamToken:data.confirm_stream_token||confirmTokens.streamToken||'',
     backlogIds:Array.from(new Set([...(confirmTokens.backlogIds||[]),...(Array.isArray(data.confirm_backlog_ids)?data.confirm_backlog_ids:[])])),
    };
    pendingConfirmAction=()=>triggerSingleDrill(scenarioId,true,nextTokens);
    $('drill-confirm-msg').textContent=data.message;
    $('drill-confirm-dialog').showModal();
    return;
   }

   currentResult=data;
   $('drill-emitted-badge').textContent=`共模拟产出 ${data.total_frames} 帧 / ${data.total_emitted_records} 条检测数据`;
   startActPlayback(data);
   if(data.acts?.length<=1)renderVerdict(data);
   else renderVerdict(data); // Show live checkmarks immediately while acts highlight progressively
  }catch(e){
   setStepperMode('PICK');
   error(e.message||'演练执行失败');
  }finally{
   drillBusy=false;
   renderCards();
  }
 }

 async function triggerFullSuite(allowFinishCurrent=false,confirmTokens={}){
  if(drillBusy)return;
  drillBusy=true;
  renderCards();
  error('');
  const banner=$('drill-suite-banner');
  banner.hidden=false;
  banner.className='drill-suite-banner is-running';
  banner.innerHTML='<strong>正在一键自动体检全部 8 大类车间突发意外与厂家 41 项接口同构…</strong><span>（真实走完采集、切单、报警、照片追回与报告核对，约需 8～12 秒）</span>';

  try{
   const res=await fetch('/api/drills/run-suite',{
    method:'POST',
    headers:{'Content-Type':'application/json','X-Sim-CSRF':csrf},
    body:JSON.stringify({
     allow_finish_current:allowFinishCurrent===true,
     ...(Array.isArray(confirmTokens.taskIds)?{confirm_task_ids:confirmTokens.taskIds}:{}),
     ...(confirmTokens.streamToken?{confirm_stream_token:confirmTokens.streamToken}:{}),
     ...(Array.isArray(confirmTokens.backlogIds)?{confirm_backlog_ids:confirmTokens.backlogIds}:{}),
    }),
    signal:AbortSignal.timeout(120000),
   });
   const data=await res.json();
   if(!res.ok)throw Error(data.message||'一键体检未完成');
   if(data.status==='NEEDS_CONFIRM'){
    banner.hidden=true;
    const nextTokens={
     taskIds:Array.from(new Set([...(confirmTokens.taskIds||[]),...(Array.isArray(data.confirm_task_ids)?data.confirm_task_ids:[])])),
     streamToken:data.confirm_stream_token||confirmTokens.streamToken||'',
     backlogIds:Array.from(new Set([...(confirmTokens.backlogIds||[]),...(Array.isArray(data.confirm_backlog_ids)?data.confirm_backlog_ids:[])])),
    };
    pendingConfirmAction=()=>triggerFullSuite(true,nextTokens);
    $('drill-confirm-msg').textContent=data.message;
    $('drill-confirm-dialog').showModal();
    return;
   }
   const suite=data.suite;
   const results=suite?.results||[];
   const expectedTotal=suite?.total||8;
   const isCancelled=data.status==='CANCELLED'||Boolean(suite?.cancelled);
   const passScenarios=results.filter(r=>r.overall_status==='PASS').length;
   const totalChecks=results.reduce((n,r)=>n+(r.total_checks||0),0);
   const passChecks=results.reduce((n,r)=>n+(r.pass_count||0),0);
   const vSuite=suite?.vendor_suite;
   const allOk=!isCancelled&&results.length===expectedTotal&&passScenarios===expectedTotal&&(!vSuite||vSuite.ok);

   banner.className=`drill-suite-banner ${allOk?'is-pass':isCancelled?'is-running':'is-fail'}`;
   banner.innerHTML=`
    <div class="drill-suite-head">
      <strong>${allOk?'✅ 8 大车间突发意外自动体检：全部处理正确！':isCancelled?`⏹ 自动体检已中途取消（已完成 ${results.length}/${expectedTotal} 大场景）`:'❌ 自动体检发现未通过或未完成项，请点开下方标签核查'}</strong>
      <span class="drill-score-badge">已通过 ${passScenarios} / ${expectedTotal} 大场景（已核对 ${passChecks}/${totalChecks} 项${vSuite?` · 协议快检 ${vSuite.passed}/${vSuite.total}`:''}）</span>
    </div>
    <div class="drill-suite-chips">
      ${results.map(r=>`<button type="button" class="drill-suite-chip ${r.overall_status==='PASS'?'is-pass':'is-fail'}" data-open-suite-res="${escape(r.scenario_id)}">${r.overall_status==='PASS'?'✓':'✗'} ${escape(r.scenario_title)}（${r.pass_count}/${r.total_checks}）</button>`).join('')}
    </div>
   `;
   banner.querySelectorAll('[data-open-suite-res]').forEach(btn=>{
    btn.onclick=()=>{
     const found=results.find(x=>x.scenario_id===btn.dataset.openSuiteRes);
     if(found){
      currentScenarioId=found.scenario_id;
      currentResult=found;
      $('drill-running-heading').textContent=`体检回看：【${found.scenario_title}】`;
      $('drill-emitted-badge').textContent=`共模拟产出 ${found.total_frames} 帧 / ${found.total_emitted_records} 条检测数据`;
      visibleActCount=(found.acts||[]).length;
      setStepperMode(found.overall_status==='PASS'?'VERIFIED_PASS':'VERIFIED_FAIL',found.scenario_title);
      renderVisibleActs();
      renderVerdict(found);
     }
    };
   });
  }catch(e){
   banner.className='drill-suite-banner is-fail';
   banner.textContent='自动体检未完成：'+(e.message||'请求超时');
  }finally{
   drillBusy=false;
   renderCards();
  }
 }

 function openOptionsModal(scenarioId){
  const card=(catalog.cards||[]).find(c=>c.id===scenarioId);
  if(!card)return;
  currentScenarioId=scenarioId;
  const cur=optionsFor(scenarioId);
  $('drill-options-title').textContent=`改条件 · ${card.title}`;
  $('drill-options-story').textContent=card.story;
  $('drill-options-fields').innerHTML=(card.options||[]).map(o=>{
   if(o.type==='boolean'){
    return `<label class="drill-opt-check"><input type="checkbox" name="${escape(o.key)}" ${cur[o.key]?'checked':''}><span>${escape(o.label)}</span></label>`;
   }
   if(o.type==='select'){
    return `<label class="drill-opt-field"><span>${escape(o.label)}</span><select name="${escape(o.key)}">${(o.choices||[]).map(ch=>`<option value="${escape(ch.value)}" ${String(cur[o.key])===String(ch.value)?'selected':''}>${escape(ch.label)}</option>`).join('')}</select></label>`;
   }
   return `<label class="drill-opt-field"><span>${escape(o.label)}</span><input type="number" name="${escape(o.key)}" value="${escape(cur[o.key])}" min="${o.min??0}" max="${o.max??9999}"></label>`;
  }).join('');
  $('drill-options-dialog').showModal();
 }

 $('drill-options-form').onsubmit=e=>{
  e.preventDefault();
  const card=(catalog.cards||[]).find(c=>c.id===currentScenarioId);
  if(!card)return;
  const fd=new FormData(e.currentTarget);
  const next={};
  for(const o of (card.options||[])){
   if(o.type==='boolean')next[o.key]=fd.has(o.key);
   else if(o.type==='number')next[o.key]=Number(fd.get(o.key));
   else next[o.key]=String(fd.get(o.key)||'');
  }
  savedOptions[currentScenarioId]=next;
  $('drill-options-dialog').close();
  void triggerSingleDrill(currentScenarioId);
 };

 $('drill-cards-grid').addEventListener('click',e=>{
  const runBtn=e.target.closest('[data-run-drill]');
  if(runBtn){void triggerSingleDrill(runBtn.dataset.runDrill);return;}
  const cfgBtn=e.target.closest('[data-config-drill]');
  if(cfgBtn){openOptionsModal(cfgBtn.dataset.configDrill);}
 });

 $('drill-step-btn-1').onclick=()=>{if(!drillBusy)setStepperMode('PICK');};
 $('drill-back-pick').onclick=()=>{if(!drillBusy)setStepperMode('PICK');};
 $('drill-run-all').onclick=()=>{void triggerFullSuite(false);};

 $('drill-btn-pause').onclick=()=>{
  playbackPaused=!playbackPaused;
  renderVisibleActs();
 };
 $('drill-btn-step').onclick=()=>{
  if(!currentResult)return;
  playbackPaused=true;
  if(visibleActCount<(currentResult.acts||[]).length){
   visibleActCount++;
   renderVisibleActs();
  }
 };
 $('drill-btn-replay').onclick=()=>{
  if(currentScenarioId&&!drillBusy)void triggerSingleDrill(currentScenarioId);
 };
 $('drill-btn-combo').onclick=()=>{
  if(currentScenarioId&&!drillBusy)openOptionsModal(currentScenarioId);
 };

 $('drill-open-68').onclick=async()=>{
  await ensureCatalog();
  $('drill-68-body').innerHTML=`
   <p class="muted small" style="margin-top:0">按车间早班开机到出厂交货真实生产顺序逐一排查（共 7 大环节 + 6 大连环叠加组合）；点击任一环节可直接启动对应现场演练：</p>
   <div class="drill-68-grid">
     ${(catalog.full_68||[]).map(g=>`
       <section class="drill-68-card">
         <div class="drill-68-head">
           <strong>${escape(g.stage)}</strong>
           <span class="drill-count-pill">${g.count} 种</span>
         </div>
         <ul class="drill-68-list">
           ${(g.items||[]).map(it=>`<li>${escape(it)}</li>`).join('')}
         </ul>
         <button type="button" class="drill-btn-outline drill-68-try" data-jump-drill="${escape(g.drill_id)}">▶ 演练这一类意外</button>
       </section>
     `).join('')}
   </div>
  `;
  $('drill-68-body').querySelectorAll('[data-jump-drill]').forEach(btn=>{
   btn.onclick=()=>{
    $('drill-68-dialog').close();
    void triggerSingleDrill(btn.dataset.jumpDrill);
   };
  });
  $('drill-68-dialog').showModal();
 };

 $('drill-open-raw').onclick=()=>{
  if(!currentResult)return;
  $('drill-raw-body').innerHTML=`
   <p class="muted small" style="margin-top:0">涉及模拟任务单号：<code>${escape((currentResult.raw_debug?.line_ids||[]).join(' , '))}</code></p>
   <h4 style="margin:10px 0 6px">1. 模拟机台接口吐出的厂家 25 字段 JSON 报文（前 10 条）</h4>
   <pre class="wb-json-pre" style="max-height:220px">${escape(JSON.stringify((currentResult.raw_debug?.vendor_samples||[]).slice(0,10),null,2))}</pre>
   <h4 style="margin:12px 0 6px">2. 主平台（4192）数据库实时核对返回快照</h4>
   <pre class="wb-json-pre" style="max-height:240px">${escape(JSON.stringify(currentResult.raw_debug?.platform_inspect||{},null,2))}</pre>
  `;
  $('drill-raw-dialog').showModal();
 };

 $('drill-confirm-proceed').onclick=()=>{
  $('drill-confirm-dialog').close();
  const fn=pendingConfirmAction;
  pendingConfirmAction=null;
  if(typeof fn==='function')void fn();
 };

 const origSignedIn=signedIn;
 signedIn=function(yes){
  origSignedIn(yes);
  if(yes)void ensureCatalog();
 };

 const origChooseTab=chooseTab;
 chooseTab=function(tab){
  origChooseTab(tab);
  if(activeTab==='drills'&&csrf)void ensureCatalog();
 };

 if(csrf)void ensureCatalog();
})();
