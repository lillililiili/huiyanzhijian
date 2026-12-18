'use strict';

(function(){
 const wbMetricMeta={
  WIRE_GAP:{
   name:'铜丝间隙',
   deviceId:'HY-JX-01',
   deviceTitle:'铜丝间隙检测仪（HY-JX-01）',
   endpoint:'POST /sys/copperStrip/getGapRealTimeData',
   field:'buildWidth',
   unit:'mm',
   processWidth:3.0,
   normal:1.35,
   over:3.62,
   phyPeak:3.85,
  },
  SHIELD_OVERLAP_RATE:{
   name:'铜带搭盖率',
   deviceId:'HY-DG-01',
   deviceTitle:'铜带搭盖率检测仪（HY-DG-01）',
   endpoint:'POST /sys/copperStrip/getRealTimeData',
   field:'buildPercent',
   unit:'%',
   processWidth:null,
   normal:15.2,
   over:7.2,
   phyPeak:6.5,
  },
  OVALITY:{
   name:'不圆度 + 护套',
   deviceId:'HY-BY-01',
   deviceTitle:'双轴激光测径仪（HY-BY-01）',
   endpoint:'170A-2D 双轴寄存器帧 → Go 边缘终端 (4198)',
   field:'ovality_pct',
   unit:'%',
   processWidth:null,
   normal:2.1,
   over:9.4,
   phyPeak:9.8,
  },
 };

 let wbDispatch={connected:false,specifications:[],orders:[],unbound_auto_tasks:[],devices:[],total_orders:0,truncated:false};
 let wbDispatchLoaded=false;
 let wbLastOrdersAt=0;
 let wbPendingForceOrders=false;
 let wbState=null;
 let wbMetric='WIRE_GAP';
 let wbViewMode='TABLE';
 let wbBusy=false;
 let wbSyncInFlight=0;
 let wbReqEpoch=0;
 let wbLineTouched=false;

 function fmtBjt(iso,shortTime=false){
  if(!iso)return '—';
  const d=new Date(iso);
  if(Number.isNaN(d.getTime()))return '—';
  const parts=new Intl.DateTimeFormat('zh-CN',{
   timeZone:'Asia/Shanghai',
   year:'numeric',month:'2-digit',day:'2-digit',
   hour:'2-digit',minute:'2-digit',second:'2-digit',
   hour12:false,
  }).formatToParts(d);
  const get=t=>parts.find(p=>p.type===t)?.value||'00';
  return shortTime
   ?`${get('hour')}:${get('minute')}:${get('second')}`
   :`${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
 }

 function shortIdHtml(id){
  if(!id)return '—';
  const str=String(id);
  if(str.length<=16)return `<span class="mono">${escape(str)}</span>`;
  return `<span class="wb-short-id"><code title="${escape(str)}">#${escape(str.slice(0,8))}…</code><button type="button" class="wb-copy-mini" data-copy-text="${escape(str)}">复制</button></span>`;
 }

 function todayStamp(){
  const d=new Date();
  const parts=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(d);
  const get=t=>parts.find(p=>p.type===t)?.value||'01';
  return `${get('year')}${get('month')}${get('day')}`;
 }

 function makeMockLineId(afterLineId=''){
  const stamp=todayStamp();
  const prefix=`SIM-RW-${stamp}-`;
  const existingUpper=new Set([
   ...(wbDispatch.orders||[]).map(o=>String(o.line_id||'').trim().toUpperCase()),
   ...(wbDispatch.unbound_auto_tasks||[]).map(t=>String(t.line_id||'').trim().toUpperCase()),
  ].filter(Boolean));
  let maxSeq=0;
  const serverHint=typeof wbDispatch.next_suggested_line_id==='string'?wbDispatch.next_suggested_line_id.trim():'';
  if(serverHint.toUpperCase().startsWith(prefix)){
   const hintTail=serverHint.slice(prefix.length);
   if(/^\d+$/.test(hintTail)){
    const hn=Number(hintTail);
    if(Number.isSafeInteger(hn)&&hn>0)maxSeq=Math.max(maxSeq,hn-1);
   }
  }
  for(const lid of existingUpper){
   if(lid.startsWith(prefix)){
    const tail=lid.slice(prefix.length);
    if(/^\d+$/.test(tail)){
     const num=Number(tail);
     if(Number.isSafeInteger(num)&&num<90&&num>maxSeq)maxSeq=num;
    }
   }
  }
  let startSeq=maxSeq+1;
  const cur=String(afterLineId||'').trim();
  const curUpper=cur.toUpperCase();
  if(curUpper.startsWith(prefix)){
   const curTail=cur.slice(prefix.length);
   if(/^\d+$/.test(curTail)){
    const curNum=Number(curTail);
    if(Number.isSafeInteger(curNum)&&curNum>0&&curNum<9999){
     startSeq=Math.max(startSeq,curNum+1);
    }
   }
  }
  let next=startSeq;
  let candidate=`${prefix}${String(next).padStart(2,'0')}`;
  while(existingUpper.has(candidate.toUpperCase())||next===99||candidate.toUpperCase()===curUpper){
   next++;
   if(next>=10000)next=1;
   candidate=`${prefix}${String(next).padStart(2,'0')}`;
   if(next===startSeq)break;
  }
  return candidate;
 }

 document.querySelectorAll('#wb-sample-dialog [data-close]').forEach(btn=>{
  btn.onclick=()=>$(btn.dataset.close).close();
 });

 $('toggle-compat-drawer').onclick=()=>{
  const drawer=$('compat-nav-drawer');
  drawer.hidden=!drawer.hidden;
 };
 $('close-compat-drawer').onclick=()=>{$('compat-nav-drawer').hidden=true;};
 $('back-to-workbench').onclick=()=>{
  $('compat-nav-drawer').hidden=true;
  chooseTab('workbench');
 };

 function currentDeviceId(){
  const m=wbMetricMeta[wbMetric];
  const matched=(wbDispatch.devices||[]).find(d=>d.metric_code===wbMetric&&d.enabled);
  return matched?matched.id:m.deviceId;
 }

 function currentProcessWidthMm(){
  const el=$('wb-inp-process-width');
  if(!el||wbMetric!=='WIRE_GAP')return undefined;
  const raw=el.value.trim();
  if(!raw)return null;
  const num=Number(raw);
  return Number.isFinite(num)&&num>0?num:3.0;
 }

 function renderMatchBanner(){
  const banner=$('wb-match-banner');
  if(wbMetric==='OVALITY'){
   banner.className='wb-match-banner is-info';
   banner.textContent='双测径设备按 170A-2D 协议输出双轴直径与寄存器帧（协议无任务单号字段）；正式入库须经 Go 边缘终端（4198）扫码绑定平台任务码。';
   return;
  }
  const lineId=$('wb-line-input').value.trim();
  if(!lineId){
   banner.className='wb-match-banner is-warn';
   banner.textContent='当前为空单号（开机暖机）：设备接口仍会输出记录，采集器按契约自动跳过且不建检测任务。';
   return;
  }
  if(wbMetric==='WIRE_GAP'){
   const pw=currentProcessWidthMm();
   if(pw===null){
    banner.className='wb-match-banner is-warn';
    banner.textContent=`设备将按任务单号“${lineId}”上报检测数据；当前标准间隙(processWidth)留空，主平台将保留记录并标为“未判定”。`;
    return;
   }
   banner.className='wb-match-banner is-ok';
   banner.textContent=`设备将按任务单号“${lineId}”及标准间隙 ≤ ${pw} mm 上报数据；主平台自动按该单号建单，并按“实测间隙 ≤ 标准间隙”直接判定合格与归档超限图像。`;
   return;
  }
  banner.className='wb-match-banner is-info';
  banner.textContent=`设备将按任务单号“${lineId}”输出接口数据，采集器拉取后自动同步至主平台。`;
 }

 function renderOutputSummary(samples){
  const el=$('wb-output-summary');
  if(!samples.length){
   el.textContent='暂无接口返回记录。确认任务单号后点上方按钮即可生成检测数据。';
   return;
  }
  const n=samples.length;
  const stored=samples.filter(s=>s.chain_code==='STORED').length;
  const edgeDurable=samples.filter(s=>s.chain_code==='EDGE_LOCAL_DURABLE').length;
  const pendingConfirm=samples.filter(s=>s.verdict==='PENDING_CONFIRM').length;
  const evaluated=samples.filter(s=>s.verdict==='PASS'||s.verdict==='FAIL');
  const failed=samples.filter(s=>s.verdict==='FAIL').length;

  const storePart=edgeDurable>0
   ?`平台已入库 ${stored} 条，边缘已落盘待中心确认 ${edgeDurable} 条`
   :`平台已入库 ${stored} 条`;

  if(!evaluated.length&&pendingConfirm>0){
   el.textContent=`当前显示 ${n} 条记录（${storePart}），其中 ${pendingConfirm} 条正在向中心核对质量判定。`;
  }else if(!evaluated.length){
   el.textContent=`当前显示 ${n} 条记录（${storePart}），均未判定。`;
  }else if(!failed){
   el.textContent=`当前显示 ${n} 条记录（${storePart}），已判定 ${evaluated.length} 条均符合标准。`;
  }else{
   el.textContent=`当前显示 ${n} 条记录（${storePart}）；超限 ${failed} 条，需在主平台复核。`;
  }
 }

 function renderDeviceWorkbench(){
  const m=wbMetricMeta[wbMetric];
  const devId=currentDeviceId();
  const devObj=(wbDispatch.devices||[]).find(d=>d.id===devId);
  $('wb-device-title').textContent=devObj?`${devObj.name}（${devObj.code||devObj.id}）`:m.deviceTitle;
  $('wb-endpoint-label').textContent=m.endpoint;
  $('wb-lbl-normal').textContent=`正常值基准 (${m.unit})`;
  $('wb-lbl-over').textContent=`超限测试值 (${m.unit})`;
  $('wb-th-metric').textContent=wbMetric==='WIRE_GAP'?'实测 / 标准间隙':`实测${m.name} (${m.field})`;

  const pwBox=$('wb-box-process-width');
  if(pwBox)pwBox.hidden=wbMetric!=='WIRE_GAP';

  document.querySelectorAll('[data-wb-metric]').forEach(btn=>{
   const active=btn.dataset.wbMetric===wbMetric;
   btn.classList.toggle('is-active',active);
   btn.setAttribute('aria-selected',String(active));
  });

  const lineBox=$('wb-line-row-box');
  if(lineBox)lineBox.hidden=wbMetric==='OVALITY';
  $('wb-physics-box').hidden=wbMetric==='OVALITY';
  $('wb-emit-over').textContent=wbMetric==='OVALITY'?'! 发 1 条超限数据':'! 发 1 条超限数据（含模拟图）';

  const paused=Boolean(wbState?.collector_paused);
  const pill=$('wb-collector-pill');
  pill.textContent=paused?'采集轮询已暂停（积压测试中）':'采集轮询开启中';
  pill.className='pill '+(paused?'warn':'good');
  $('wb-toggle-collector').textContent=paused?'▶ 恢复采集拉取':'⏸ 暂停采集拉取（测积压）';
  $('wb-toggle-collector').className=paused?'primary':'';
  $('wb-toggle-collector').hidden=wbMetric==='OVALITY';
  $('wb-poll-now').hidden=wbMetric==='OVALITY';

  const streaming=Boolean(wbState?.stream?.active);
  const streamBtn=$('wb-btn-stream');
  streamBtn.textContent=streaming?`⏸ 停止连续产出（已产 ${wbState.stream.emitted_in_stream} 条）`:'▶ 开始连续产出接口数据';
  streamBtn.className=streaming?'stop-feed':'primary';
  if(wbState?.stream?.last_error&&!streaming){
   showEmitFeedback(wbState.stream.last_error,true);
  }

  $('wb-view-table').classList.toggle('is-active',wbViewMode==='TABLE');
  $('wb-view-json').classList.toggle('is-active',wbViewMode==='JSON');
  $('wb-pane-table').hidden=wbViewMode!=='TABLE';
  $('wb-pane-json').hidden=wbViewMode!=='JSON';

  const samples=wbState?.samples||[];
  renderOutputSummary(samples);

  const tbody=$('wb-samples-tbody');
  if(!samples.length){
   tbody.innerHTML='<tr><td colspan="8" class="wb-table-empty muted">当前检测项目暂无接口返回记录。点击上方“+ 发 1 条正常数据”或“! 发 1 条超限数据”开始体验。</td></tr>';
  }else{
   tbody.innerHTML=samples.map((s,idx)=>{
    const pwSub=s.metric==='WIRE_GAP'
     ?(s.process_width_text?`<br><span class="muted small">标准 ≤ ${escape(s.process_width_text)} mm</span>`:'<br><span class="muted small">标准未上报</span>')
     :'';
    const valHtml=s.value_text===null
     ?`<span class="badge warn">缺测（不补零）</span>${pwSub}`
     :`<strong class="mono ${s.verdict==='FAIL'?'wb-err-text':s.verdict==='PASS'?'wb-ok-text':''}">${escape(s.value_text)} ${escape(s.unit)}</strong>${pwSub}`;
    const posSpeed=`${s.position_m===null?'米数未上报':escape(s.position_m)+' m'}<br><span class="muted small">${s.core_speed===null?'线速未上报':escape(s.core_speed)+' m/min'}</span>`;
    const lineCell=s.metric==='OVALITY'
     ?(s.line_id?`<span class="mono">任务 ${escape(s.line_id)}</span>`:'<span class="badge warn">待边缘扫码</span>')
     :(s.line_id
      ?`<span class="mono">${escape(s.line_id)}</span>`
      :'<span class="badge warn">空单号（暖机）</span>');
    const picCell=s.has_pic
     ?`<button type="button" class="wb-link-btn" data-sample-detail="${escape(s.record_id)}">查看模拟图</button><br><span class="small muted">${escape(s.evidence_label)}</span>`
     :`<span class="small muted">${escape(s.evidence_label)}</span>`;

    const chainTone=s.chain_code==='STORED'
     ?'good'
     :['QUARANTINED','REJECTED'].includes(s.chain_code)?'bad':'warn';
    const chainCell=`<span class="badge ${chainTone}">${escape(s.chain_label)}</span>${s.chain_detail?`<br><span class="small muted">${escape(s.chain_detail)}</span>`:''}`;

    const verdictTone=s.verdict==='FAIL'?'bad':s.verdict==='PASS'?'good':'warn';
    const taskLink=s.task_id&&typeof platformUrl==='function'
     ?`<a href="${escape(platformUrl('detection?task='+encodeURIComponent(s.task_id)))}" target="_blank" rel="noopener" class="mono">${escape(s.task_code||'查看任务')}</a><br>`
     :(s.task_code?`<span class="mono">${escape(s.task_code)}</span><br>`:'');
    const judgeCell=`${taskLink}<span class="badge ${verdictTone}">${escape(s.verdict_label)}</span>`;

    return `<tr>
      <td><strong>第 ${idx+1} 条</strong><br><span class="mono small muted">${escape(fmtBjt(s.sample_time_iso,true))}</span></td>
      <td>${lineCell}</td>
      <td>${valHtml}</td>
      <td class="mono">${posSpeed}</td>
      <td>${picCell}</td>
      <td>${chainCell}</td>
      <td>${judgeCell}</td>
      <td><button type="button" data-sample-detail="${escape(s.record_id)}">报文与回执</button></td>
    </tr>`;
   }).join('');
  }

  const preview=wbState?.vendor_http_preview;
  if(preview){
   $('wb-json-meta').textContent=`${preview.note||'当前接口池可拉取预览'} · ${preview.method} ${preview.endpoint}`;
   $('wb-json-pre').textContent=JSON.stringify(preview,null,2);
  }else{
   $('wb-json-pre').textContent='{}';
  }
  renderMatchBanner();
 }

 async function syncWorkbench(forceOrders=false,bypassBusy=false){
  if(!csrf||$('app-view').hidden||document.hidden||activeTab!=='workbench')return;
  if(wbSyncInFlight>0&&!bypassBusy){
   if(forceOrders)wbPendingForceOrders=true;
   return;
  }
  const reqEpoch=++wbReqEpoch;
  wbSyncInFlight++;
  try{
   const firstLoad=!wbDispatchLoaded;
   const needOrders=forceOrders||firstLoad||(Date.now()-wbLastOrdersAt>=12000);
   const typedLine=$('wb-line-input').value.trim();
   const orderQs=new URLSearchParams();
   if(typedLine)orderQs.set('line_id',typedLine);
   const orderPath='/workbench/dispatch-orders'+(orderQs.toString()?'?'+orderQs.toString():'');

   const applyDispatchDirectory=disp=>{
    if(!disp||reqEpoch!==wbReqEpoch)return;
    wbDispatch=disp;
    wbDispatchLoaded=true;
    wbLastOrdersAt=Date.now();
    const devs=Array.isArray(disp.devices)?disp.devices:[];
    if(devs.length&&!devs.some(d=>d.metric_code===wbMetric&&d.enabled)){
     const fallbackDev=devs.find(d=>d.enabled&&wbMetricMeta[d.metric_code])||devs.find(d=>wbMetricMeta[d.metric_code]);
     if(fallbackDev){
      wbMetric=fallbackDev.metric_code;
      const m=wbMetricMeta[wbMetric];
      $('wb-inp-normal').value=String(m.normal);
      $('wb-inp-over').value=String(m.over);
      $('wb-phy-peak').value=String(m.phyPeak);
     }
    }
    if(!wbLineTouched&&!$('wb-line-input').value.trim()){
     $('wb-line-input').value=makeMockLineId('');
    }
    renderMatchBanner();
   };

   if(firstLoad){
    const disp=await api(orderPath);
    applyDispatchDirectory(disp);
    if(reqEpoch!==wbReqEpoch)return;
    const resolvedMetric=wbMetric;
    const resolvedDevice=currentDeviceId();
    const st=await api(`/workbench/state?metric=${encodeURIComponent(resolvedMetric)}&device_id=${encodeURIComponent(resolvedDevice)}`);
    if(reqEpoch===wbReqEpoch&&resolvedMetric===wbMetric&&st?.metric===wbMetric&&st?.device_id===currentDeviceId()){
     wbState=st;
     renderDeviceWorkbench();
    }
    return;
   }

   const reqMetric=wbMetric;
   const reqDevice=currentDeviceId();
   const statePromise=api(`/workbench/state?metric=${encodeURIComponent(reqMetric)}&device_id=${encodeURIComponent(reqDevice)}`);
   if(!needOrders){
    const st=await statePromise;
    if(reqEpoch===wbReqEpoch&&reqMetric===wbMetric&&st?.metric===wbMetric&&st?.device_id===currentDeviceId()){
     wbState=st;
     renderDeviceWorkbench();
    }
    return;
   }

   const [stRes,dispRes]=await Promise.allSettled([statePromise,api(orderPath)]);
   if(dispRes.status==='fulfilled'){
    applyDispatchDirectory(dispRes.value);
   }
   if(stRes.status==='fulfilled'){
    const st=stRes.value;
    if(reqEpoch===wbReqEpoch&&reqMetric===wbMetric&&st?.metric===wbMetric&&st?.device_id===currentDeviceId()){
     wbState=st;
     renderDeviceWorkbench();
    }
   }else if(reqEpoch===wbReqEpoch){
    if(currentDeviceId()!==reqDevice||wbMetric!==reqMetric){
     const retryMetric=wbMetric;
     const retryDevice=currentDeviceId();
     const retrySt=await api(`/workbench/state?metric=${encodeURIComponent(retryMetric)}&device_id=${encodeURIComponent(retryDevice)}`);
     if(reqEpoch===wbReqEpoch&&retryMetric===wbMetric&&retrySt?.metric===wbMetric&&retrySt?.device_id===currentDeviceId()){
      wbState=retrySt;
      renderDeviceWorkbench();
     }
    }else{
     throw stRes.reason;
    }
   }
  }catch(e){
   if(reqEpoch===wbReqEpoch)error(e.message);
  }finally{
   wbSyncInFlight=Math.max(0,wbSyncInFlight-1);
   if(wbSyncInFlight===0&&wbPendingForceOrders){
    wbPendingForceOrders=false;
    void syncWorkbench(true);
   }
  }
 }

 function showEmitFeedback(msg,isErr=false){
  const el=$('wb-emit-feedback');
  el.hidden=!msg;
  el.textContent=msg;
  el.className='wb-feedback small '+(isErr?'is-err':'is-ok');
 }

 async function handleEmit(kind){
  if(wbBusy)return;
  wbBusy=true;
  try{
   const seatEl=$('wb-inp-seat');
   const curSeat=seatEl.value===''?null:Number(seatEl.value);
   const payload={
    metric:wbMetric,
    device_id:currentDeviceId(),
    line_id:wbMetric==='OVALITY'?'':$('wb-line-input').value.trim(),
    kind,
    normal_value:Number($('wb-inp-normal').value),
    over_value:Number($('wb-inp-over').value),
    seat_m:kind==='MISSING_SEAT'?null:curSeat,
    speed_m_min:Number($('wb-inp-speed').value),
   };
   if(wbMetric==='WIRE_GAP'){
    payload.process_width_mm=currentProcessWidthMm();
   }
   const res=await api('/workbench/emit',payload);
   if(kind!=='MISSING_SEAT'&&curSeat!==null&&Number.isFinite(curSeat)){
    seatEl.value=String(Number((curSeat+5).toFixed(2)));
   }
   showEmitFeedback(
    res.collector_paused
     ?'已写入设备接口返回池（当前轮询已暂停，可观察待拉取积压状态）。'
     :'已向设备接口输出 1 条记录，采集器正在拉取并核对平台回执…'
   );
   await syncWorkbench(false,true);
   if(!res.collector_paused&&wbMetric!=='OVALITY'){
    setTimeout(()=>void syncWorkbench(true),650);
   }
  }catch(e){
   showEmitFeedback(e.message,true);
  }finally{
   wbBusy=false;
  }
 }

 $('wb-emit-normal').onclick=()=>void handleEmit('NORMAL');
 $('wb-emit-over').onclick=()=>void handleEmit('OVER');
 $('wb-emit-missing').onclick=()=>void handleEmit('MISSING_VALUE');
 $('wb-emit-noseat').onclick=()=>void handleEmit('MISSING_SEAT');

 $('wb-btn-stream').onclick=async()=>{
  if(wbBusy)return;
  wbBusy=true;
  try{
   const streaming=Boolean(wbState?.stream?.active);
   if(streaming){
    await api('/workbench/stream',{action:'stop',metric:wbMetric,device_id:currentDeviceId()});
    showEmitFeedback('已停止连续产出，历史接口数据与回执保留。');
   }else{
    const payload={
     action:'start',
     metric:wbMetric,
     device_id:currentDeviceId(),
     line_id:wbMetric==='OVALITY'?'':$('wb-line-input').value.trim(),
     interval_ms:1400,
     normal_value:Number($('wb-inp-normal').value),
     over_value:Number($('wb-inp-over').value),
     defect_rate_pct:25,
     seat_m:Number($('wb-inp-seat').value||0),
     speed_m_min:Number($('wb-inp-speed').value||18.5),
    };
    if(wbMetric==='WIRE_GAP'){
     const pw=currentProcessWidthMm();
     if(pw!==null&&pw!==undefined)payload.process_width_mm=pw;
    }
    await api('/workbench/stream',payload);
    showEmitFeedback('已启动连续产出，每 1.4 秒向设备接口输出 1 条检测记录。');
   }
   await syncWorkbench(true,true);
  }catch(e){
   showEmitFeedback(e.message,true);
  }finally{
   wbBusy=false;
  }
 };

 $('wb-run-physics').onclick=async()=>{
  if(wbBusy)return;
  wbBusy=true;
  const out=$('wb-physics-result');
  out.hidden=true;
  try{
   const payload={
    metric:wbMetric,
    device_id:currentDeviceId(),
    line_id:$('wb-line-input').value.trim(),
    length_m:Number($('wb-phy-len').value),
    speed_m_min:Number($('wb-inp-speed').value||30),
    sampling_interval_ms:Number($('wb-phy-interval').value),
    defect_start_m:Number($('wb-phy-start').value),
    defect_length_m:Number($('wb-phy-width').value),
    defect_value:Number($('wb-phy-peak').value),
    normal_value:Number($('wb-inp-normal').value),
    seed:Number($('wb-phy-seed').value),
   };
   if(wbMetric==='WIRE_GAP'){
    payload.process_width_mm=currentProcessWidthMm();
   }
   const res=await api('/workbench/emit-physics',payload);
   out.hidden=false;
   out.className='wb-feedback small '+(res.missed_narrow_defect?'is-warn':'is-ok');
   out.textContent=res.summary;
   await syncWorkbench(false,true);
   setTimeout(()=>void syncWorkbench(true),750);
  }catch(e){
   out.hidden=false;
   out.className='wb-feedback small is-err';
   out.textContent=e.message;
  }finally{
   wbBusy=false;
  }
 };

 document.querySelectorAll('[data-wb-metric]').forEach(btn=>{
  btn.onclick=()=>{
   const next=btn.dataset.wbMetric;
   if(!wbMetricMeta[next]||next===wbMetric)return;
   wbMetric=next;
   wbState=null;
   const m=wbMetricMeta[wbMetric];
   $('wb-inp-normal').value=String(m.normal);
   $('wb-inp-over').value=String(m.over);
   $('wb-phy-peak').value=String(m.phyPeak);
   if(m.processWidth!==null&&$('wb-inp-process-width')){
    $('wb-inp-process-width').value=Number(m.processWidth).toFixed(2);
   }
   showEmitFeedback('');
   renderDeviceWorkbench();
   void syncWorkbench(false,true);
  };
 });

 $('wb-line-input').addEventListener('input',()=>{
  wbLineTouched=true;
  renderMatchBanner();
 });

 const pwInput=$('wb-inp-process-width');
 if(pwInput){
  pwInput.addEventListener('input',()=>renderMatchBanner());
 }

 let wbGenFlashTimer=null;
 $('wb-gen-line-id').onclick=()=>{
  wbLineTouched=true;
  const lineEl=$('wb-line-input');
  const next=makeMockLineId(lineEl.value);
  lineEl.value=next;
  lineEl.classList.add('wb-gen-flash');
  if(wbGenFlashTimer)clearTimeout(wbGenFlashTimer);
  wbGenFlashTimer=setTimeout(()=>{lineEl.classList.remove('wb-gen-flash');},280);
  showEmitFeedback('');
  renderMatchBanner();
 };

 $('wb-fill-empty').onclick=()=>{
  wbLineTouched=true;
  $('wb-line-input').value='';
  showEmitFeedback('');
  renderMatchBanner();
 };

 $('wb-toggle-collector').onclick=async()=>{
  try{
   const nextPaused=!wbState?.collector_paused;
   await api('/workbench/collector-control',{paused:nextPaused});
   await syncWorkbench(true,true);
  }catch(e){error(e.message);}
 };
 $('wb-poll-now').onclick=async()=>{
  const btn=$('wb-poll-now');
  btn.disabled=true;
  try{
   await api('/workbench/poll',{device_id:currentDeviceId(),metric:wbMetric});
   await syncWorkbench(true,true);
  }catch(e){error(e.message);}
  finally{btn.disabled=false;}
 };

 $('wb-view-table').onclick=()=>{wbViewMode='TABLE';renderDeviceWorkbench();};
 $('wb-view-json').onclick=()=>{wbViewMode='JSON';renderDeviceWorkbench();};
 $('wb-copy-json').onclick=async()=>{
  try{
   await navigator.clipboard.writeText($('wb-json-pre').textContent||'');
   $('wb-copy-json').textContent='已复制';
   setTimeout(()=>{$('wb-copy-json').textContent='复制 JSON 报文';},1500);
  }catch{}
 };

 async function openSampleModal(recordId){
  try{
   const d=await api('/workbench/samples/'+encodeURIComponent(recordId));
   const rec=d.reconciliation||{};
   const storedId=d.center_evaluation?.stored_id||rec.receipt?.stored_id||null;
   const taskHref=rec.task_id&&typeof platformUrl==='function'
    ?platformUrl('detection?task='+encodeURIComponent(rec.task_id))
    :null;

   $('wb-sample-dialog-title').textContent=`接口报文与回执详情 · ${wbMetricMeta[d.metric]?.name||d.metric}`;
   $('wb-sample-dialog-body').innerHTML=`
    <div class="wb-detail-summary">
      <div><span>采集链路状态</span><strong>${escape(rec.chain_label||'—')}</strong></div>
      <div><span>平台质量判定</span><strong>${escape(rec.verdict_label||'—')}</strong></div>
      <div><span>接口返回单号</span><strong class="mono">${escape(d.line_id||'空单号')}</strong></div>
      <div><span>关联平台任务</span><strong>${taskHref?`<a href="${escape(taskHref)}" target="_blank" rel="noopener" class="mono">${escape(rec.task_code||'查看任务')}</a>`:escape(rec.task_code||'尚未绑定')}</strong></div>
      <div><span>设备源记录标识</span>${shortIdHtml(d.record_id)}</div>
      <div><span>平台入库标识</span>${storedId?shortIdHtml(storedId):'—'}</div>
      <div><span>采样时间（北京时间）</span><strong class="mono">${escape(fmtBjt(d.sample_time_iso))}</strong></div>
      <div><span>模拟抓拍图状态</span><strong>${escape(rec.evidence_label||'—')}</strong></div>
    </div>
    ${d.pic_preview_url?`<div class="wb-pic-preview">
      <div class="wb-pic-caption"><strong>设备接口生成的模拟抓拍图（非现场实拍）</strong><span class="small muted">仅平台判定为超限时由 M08 自动拉取并归档至 4181</span></div>
      <img src="${escape(d.pic_preview_url)}" alt="模拟缺陷抓拍图像" width="560" height="240">
    </div>`:''}
    <div class="wb-detail-block">
      <h3>1. 设备接口实际返回的原始 JSON 数据</h3>
      <pre class="wb-json-pre">${escape(JSON.stringify(d.vendor_wire_json,null,2))}</pre>
    </div>
    <details class="wb-tech-collapse">
      <summary>展开技术排障原始记录（M08 标准转换报文、平台回执与中心权威评价）</summary>
      <pre class="wb-json-pre">${escape(JSON.stringify({center_evaluation:d.center_evaluation,platform_receipt:rec.receipt,platform_binding:d.platform_binding,mapped_measurement:d.mapped_platform_payload},null,2))}</pre>
    </details>
   `;
   $('wb-sample-dialog').showModal();
  }catch(e){
   error(e.message);
  }
 }

 $('wb-samples-tbody').addEventListener('click',e=>{
  const detailBtn=e.target.closest('[data-sample-detail]');
  if(detailBtn){
   void openSampleModal(detailBtn.dataset.sampleDetail);
  }
 });

 document.addEventListener('click',async e=>{
  const copyBtn=e.target.closest('[data-copy-text]');
  if(!copyBtn)return;
  try{
   await navigator.clipboard.writeText(copyBtn.dataset.copyText);
   const prev=copyBtn.textContent;
   copyBtn.textContent='已复制';
   setTimeout(()=>{copyBtn.textContent=prev;},1200);
  }catch{}
 });

 const prevChooseTab=chooseTab;
 chooseTab=function(tab){
  prevChooseTab(tab);
  if(activeTab==='workbench'){
   void syncWorkbench(true,true);
  }else if(typeof refresh==='function'){
   void refresh(true);
  }
 };

 const prevSignedIn=signedIn;
 signedIn=function(yes){
  prevSignedIn(yes);
  if(yes&&activeTab==='workbench')void syncWorkbench(true,true);
 };

 document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&csrf&&activeTab==='workbench')void syncWorkbench(true,true);
 });

 setInterval(()=>{
  if(!document.hidden&&csrf&&activeTab==='workbench'&&!$('app-view').hidden){
   void syncWorkbench(false,false);
  }
 },1800);
})();
