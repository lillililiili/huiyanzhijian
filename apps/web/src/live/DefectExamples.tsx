import {useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {Button} from '../ui/Button';
import {Badge} from '../ui/Badge';
import {Panel} from '../ui/Panel';
import {useDialog} from '../ui/useDialog';
import {matchDefect} from './defectMatch';
import {DefectRecordGraphic,exactDistance} from './DefectRecordGraphic';
import {ShortIdCopy} from './ShortIdCopy';
import {compactDecimal,detectionLimit,formatMeasuredValue} from './detectionDisplay';
import {formatDisplayUnit,minDecimalsForUnit,precisionHoverTitle} from '../shared/numericFormat';
import {labelTime,names,type ApiClient,type Task,type Measurement,type Page} from './api';
import './defect-examples.css';

type ViewerProps={timeOnly?:boolean;api:ApiClient;task?:Task;record?:Measurement;context:string;onClose:()=>void};
export function DefectExampleViewer(props:ViewerProps){
 if(['OVALITY','SHEATH_THICKNESS'].includes(props.record?.metric_code||props.task?.metric_code||''))return null;
 return <RecordViewer key={props.task?.id+':'+props.record?.id} {...props}/>;
}
function RecordViewer({api,task,record,context,onClose,timeOnly=false}:ViewerProps){
 const [pages,setPages]=useState<Page<Measurement>[]>([]),[selected,setSelected]=useState(0),[busy,setBusy]=useState(!record),[error,setError]=useState(''),[retry,setRetry]=useState(0),[zoom,setZoom]=useState(false);
 const [failedImageIds,setFailedImageIds]=useState<Record<string,boolean>>({});
 const [photoUrls,setPhotoUrls]=useState<Record<string,string>>({});
 const [photoLoading,setPhotoLoading]=useState(false);
 const [viewMode,setViewMode]=useState<'photo'|'graphic'>('photo');
 const ref=useRef<HTMLElement>(null),active=useRef(true),lock=useRef(false),controller=useRef<AbortController|null>(null),objectUrlsRef=useRef<string[]>([]);
 useDialog(true,onClose,ref,'button');
 useEffect(()=>()=>{if(typeof URL.revokeObjectURL==='function'){for(const u of objectUrlsRef.current)URL.revokeObjectURL(u);}objectUrlsRef.current=[];},[]);
 const path=task?'/measurements?'+new URLSearchParams({task_id:task.id,metric_code:task.metric_code,quality:'FAIL',data_status:'VALID',receipt_status:'STORED',limit:'25',order:'desc'}):null;
 useEffect(()=>{
  active.current=true;const abort=new AbortController();controller.current=abort;
  if(record){setBusy(false);return()=>{active.current=false;abort.abort();};}
  setPages([]);setSelected(0);setError('');setBusy(true);
  if(!path){setBusy(false);setError('无法确定任务，未查询异常记录。');}
  else api.request<Page<Measurement>>(path,undefined,{},abort.signal).then(page=>{if(!abort.signal.aborted){setPages([page]);setBusy(false);}}).catch(e=>{if(!abort.signal.aborted){setError(e.message);setBusy(false);}});
  return()=>{active.current=false;abort.abort();};
 },[api,path,record,retry]);
 const rows=record?[record]:pages.flatMap(p=>p.items),current=rows[selected],last=pages[pages.length-1],match=current?matchDefect(current,task):null;
 useEffect(()=>{setViewMode('photo');},[current?.id]);

 const currentId=current?.id;
 const currentHasImage=Boolean(current?.has_image);
 const currentFailed=Boolean(currentId&&failedImageIds[currentId]);
 const cachedPhotoUrl=currentId?photoUrls[currentId]:undefined;

 useEffect(()=>{
  if(!currentId||!currentHasImage||currentFailed||cachedPhotoUrl||viewMode!=='photo'){
   setPhotoLoading(false);
   return;
  }
  const abort=new AbortController();
  setPhotoLoading(true);
  api.requestBlob(`/measurements/${encodeURIComponent(currentId)}/image`,abort.signal)
   .then(blob=>{
    if(abort.signal.aborted)return;
    const objUrl=URL.createObjectURL(blob);
    objectUrlsRef.current.push(objUrl);
    setPhotoUrls(prev=>({...prev,[currentId]:objUrl}));
    setPhotoLoading(false);
   })
   .catch(()=>{
    if(abort.signal.aborted)return;
    setFailedImageIds(prev=>({...prev,[currentId]:true}));
    setPhotoLoading(false);
   });
  return()=>abort.abort();
 },[api,currentId,currentHasImage,currentFailed,cachedPhotoUrl,viewMode]);

 async function next(){
  if(lock.current||busy)return;
  if(selected+1<rows.length){setSelected(n=>n+1);setZoom(false);setError('');return;}
  if(!last?.has_more||!path)return;
  if(!last.next_cursor){setError('分页游标缺失，请重新查询。');return;}
  lock.current=true;setBusy(true);setError('');
  try{
   const nextPage=await api.request<Page<Measurement>>(path+'&cursor='+encodeURIComponent(last.next_cursor),undefined,{},controller.current?.signal);
   if(!active.current)return;
   if(nextPage.items.some(n=>rows.some(old=>old.id===n.id)))throw Error('异常分页返回重复记录，请重新查询。');
   setPages(p=>[...p,nextPage]);if(nextPage.items.length){setSelected(rows.length);setZoom(false);}
  }catch(e){if(active.current)setError((e as Error).message);}finally{lock.current=false;if(active.current)setBusy(false);}
 }

 const hasArchivedPhoto=currentHasImage;
 const photoLoadFailed=currentFailed;
 const showingPhoto=Boolean(current&&hasArchivedPhoto&&!photoLoadFailed&&viewMode==='photo');
 const isRealCameraCapture=current?.raw_payload.data_environment==='REAL';
 const photoBadgeLabel=isRealCameraCapture?'设备现场抓拍':'接口归档图像';
 const dispUnit=current?formatDisplayUnit(current.unit):'';
 const minDec=current?minDecimalsForUnit(current.unit):2;
 const formattedVal=current?.value!=null?formatMeasuredValue(current.value,minDec):'—';
 const valHover=current?.value!=null?precisionHoverTitle(current.value,formattedVal,current.unit):undefined;
 const ruleDisplay=task&&current?detectionLimit(task.rule_snapshot,current.unit):'不可用';
 const boundaryVal=match?.direction&&task?(match.direction==='LOW'?task.rule_snapshot.comparison?.lower:task.rule_snapshot.comparison?.upper):null;
 const deltaText=current?.value!=null&&boundaryVal!=null&&match?.direction
  ?`${match.direction==='LOW'?'低于下限':'高于上限'} ${compactDecimal(exactDistance(current.value,boundaryVal))} ${current.unit==='%'?'个百分点':dispUnit}`
  :'';
 const deviceLabel=current
  ?(task?.context_snapshot?.device?.id===current.raw_payload.device_id&&task?.context_snapshot?.device?.name
   ?`${task.context_snapshot.device.name}（${current.raw_payload.device_id}）`
   :current.raw_payload.device_id)
  :'';

 return createPortal(<div className="overlay"><section className="modal defect-viewer" ref={ref} role="dialog" aria-modal="true" aria-label="异常记录图片预览" tabIndex={-1}>
 <div className="modal-header"><h2>异常记录与图片</h2><Button onClick={onClose} aria-label="关闭图片预览">关闭</Button></div>
 <div className="defect-viewer-body"><p className="defect-context">{context}</p>
 {error&&<p role="alert" className="text-red">异常记录查询失败：{error} <Button disabled={busy} onClick={()=>setRetry(n=>n+1)}>重新查询</Button></p>}
 {busy&&!current&&<p role="status">正在读取真实异常记录…</p>}
 {!busy&&!error&&!current&&<p>当前查询范围没有有效、已存储的超限记录。</p>}
 {current&&<>
 <div className="row defect-status-bar">
  <Badge tone="red">{names[current.metric_code]||current.metric_code} · 超限</Badge>
  <strong>{match?.name||'异常超限记录'}</strong>
  {hasArchivedPhoto&&!photoLoadFailed
   ?<Badge tone="green">{showingPhoto?photoBadgeLabel:'本条实值绘图'}</Badge>
   :photoLoadFailed
    ?<Badge tone="amber">抓拍图读取异常 · 本条实值绘图</Badge>
    :<Badge tone="blue">本条实值绘图</Badge>}
  {deltaText&&<span className="defect-delta-pill">{deltaText}</span>}
 </div>
 <dl className="defect-facts">
  <div><dt>采样时间</dt><dd>{labelTime(current.raw_payload.sample_time)}</dd></div>
  <div><dt>{timeOnly?'接收时间':'来源米数'}</dt><dd>{timeOnly?labelTime(current.received_at):current.raw_payload.position_m!=null?`${compactDecimal(current.raw_payload.position_m)} m`:'未上报'}</dd></div>
  <div><dt>检测值</dt><dd title={valHover}><strong className="text-red">{formattedVal} {dispUnit}</strong></dd></div>
  <div><dt>任务冻结规则</dt><dd>{ruleDisplay}</dd></div>
 </dl>
 {photoLoadFailed&&<p role="status" className="defect-disclaimer">现场抓拍图片暂不可读，已自动切换为本条实值比例对照图（不补造假照片）。</p>}
 {showingPhoto?(
  <>
   <div className={'defect-stage defect-stage-photo'+(zoom?' defect-stage-zoom':'')}>
    <figure className="defect-photo-figure" data-record-id={current.id} data-value={current.value||''}>
     <div className="defect-photo-canvas">
      {photoLoading&&!cachedPhotoUrl&&<span role="status" className="muted small" style={{color:'#aebdcb'}}>正在读取归档图像…</span>}
      {cachedPhotoUrl&&(
       <img
        key={current.id}
        src={cachedPhotoUrl}
        alt={`${match?.name||names[current.metric_code]||'异常记录'}${photoBadgeLabel}（检测值 ${formattedVal} ${dispUnit}）`}
        onError={()=>setFailedImageIds(prev=>({...prev,[current.id]:true}))}
       />
      )}
     </div>
     <figcaption className="defect-photo-caption">
      <strong>{isRealCameraCapture?'设备接口上传现场抓拍原图':'采集接口上传的检测示意图像（非现场相机实拍外观证明）'} · {ruleDisplay} ｜ 本条测量 {formattedVal} {dispUnit}{deltaText?`（${deltaText}）`:''}</strong>
      <span>{timeOnly?'原始图像比例锁定 · 按采样时间追溯':'原始图像比例锁定 · 不做拉伸变形'}</span>
     </figcaption>
    </figure>
   </div>
   <div className="row defect-toolbar">
    <Button onClick={()=>setZoom(v=>!v)}>{zoom?'适应窗口':'放大查看'}</Button>
    {match?.direction&&<Button onClick={()=>{setViewMode('graphic');setZoom(false);}}>查看实值比例对照</Button>}
   </div>
  </>
 ):match?.direction?(
  <>
   <div className={'defect-stage'+(zoom?' defect-stage-zoom':'')}><DefectRecordGraphic key={current.id} record={current} task={task} timeOnly={timeOnly}/></div>
   <div className="row defect-toolbar">
    <Button onClick={()=>setZoom(v=>!v)}>{zoom?'适应窗口':'放大查看'}</Button>
    {hasArchivedPhoto&&!photoLoadFailed&&<Button onClick={()=>{setViewMode('photo');setZoom(false);}}>返回{photoBadgeLabel}</Button>}
   </div>
  </>
 ):<p role="status" className="defect-disclaimer">{match?.reason}</p>}
 <p className="muted small defect-context">记录ID：<ShortIdCopy value={current.id}/> · {deviceLabel}{!hasArchivedPhoto&&current.vendor_pic_path?' · 设备抓拍路径待HTTP归档':''}</p>
 </>}
 </div>
 {!record&&<div className="row defect-toolbar"><Button disabled={busy||selected===0} onClick={()=>{setSelected(n=>n-1);setZoom(false);setError('');}}>上一条异常</Button><span>{rows.length?`第 ${selected+1} 条 · 已加载 ${rows.length} 条`:''}{last?.has_more?' · 还有更多':''}</span><Button disabled={busy||(!last?.has_more&&selected+1>=rows.length)} onClick={()=>void next()}>{busy?'正在查询…':'下一条异常'}</Button></div>}
 </section></div>,document.body);
}
type Props={timeOnly?:boolean;api:ApiClient;task?:Task;record?:Measurement;failed?:number;total?:number;context:string;compact?:boolean;onPreview?:()=>void};
export function DefectExamples({api,task,record,failed,total,context,compact=false,onPreview,timeOnly=false}:Props){
 const [open,setOpen]=useState(false);
 // 170A-2D provides numeric measurements, not defect images.
 if(['OVALITY','SHEATH_THICKNESS'].includes(record?.metric_code||task?.metric_code||''))return null;
 if(failed===undefined)return compact?null:<p className="muted">异常摘要暂不可用。</p>;
 if(failed<=0)return compact?null:<p className="muted">{total===0?'尚无采样，暂无异常图片。':'当前范围暂无超限记录。'}</p>;
 const trigger=<button type="button" className={`defect-preview-link${compact?' compact':''}`} onClick={()=>onPreview?onPreview():setOpen(true)} aria-label={`查看异常图片：${context}`} title={`${failed}条超限 · 查看设备抓拍或实值对照`}>
 <span aria-hidden="true" className="defect-record-icon">▤</span><span>异常图片{compact?<b className="defect-count">({failed})</b>:<span className="muted small">{failed}条超限 · 设备抓拍与实值对照</span>}</span></button>;
 const viewer=open?<DefectExampleViewer {...{api,task,record,context,timeOnly}} onClose={()=>setOpen(false)}/>:null;
 return compact?<div className="defect-compact">{trigger}{viewer}</div>:<Panel core title="异常图片预览" tools={<Badge tone="blue">设备抓拍与实值对照</Badge>}>
 <div className="row">{trigger}<span className="muted">优先展示设备接口上传的现场异常抓拍图；未上传抓拍图时按本条实测值绘制比例对照。</span></div>{viewer}</Panel>;
}
