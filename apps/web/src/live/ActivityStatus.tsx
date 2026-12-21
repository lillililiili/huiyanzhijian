import {observedActivity,collectionState} from './collectionState';
import {useActivityRead} from './useActivityRead';
import {useEffect,useState,useRef} from 'react';
import {Badge} from '../ui/Badge';
import {labelSecond,labelTime,quality,type ApiClient,type Task,type TaskActivity} from './api';

export const communicationNames:Record<string,string>={ONLINE:'通信在线',OFFLINE:'通信离线',UNKNOWN:'未建立通信'};
export const samplingNames:Record<string,string>={NO_DATA:'尚无采样',RECENT_DATA:'近期收到数据',NO_RECENT_DATA:'近期未更新',DELAYED_DATA:'接收补传数据',CLOCK_UNVERIFIED:'来源时钟待核对'};

function FormattedReceivedTime({iso}:{iso:string}){
  const full=labelTime(iso);
  const m=full.match(/^(\d{4})-(\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(\.\d+)?$/);
  if(!m)return <span title={full}>{full}</span>;
  const [,,,clock,fraction]=m;
  return (
    <span className="b3r4-time-val" title={`接收时间：${full}`}>
      <span className="time-clock">{clock}</span>
      {fraction&&<span className="time-sub">{fraction}</span>}
    </span>
  );
}

export function useObservedActivity(activity?:TaskActivity){
 const seen=useRef({activity,at:Date.now()});const [now,setNow]=useState(Date.now());
 if(seen.current.activity!==activity)seen.current={activity,at:Date.now()};
 useEffect(()=>{if(activity?.task_state!=='RUNNING')return;const timer=setInterval(()=>setNow(Date.now()),5000);return()=>clearInterval(timer);},[activity?.task_state]);
 return observedActivity(activity,Math.max(0,now-seen.current.at)/1000);
}
export function TaskExecutionStatus({state,activity,error='',detail=true}:{state:string;activity?:TaskActivity;error?:string;detail?:boolean}){
 const a=useObservedActivity(activity),status=collectionState(state,a,error);
 return <div className="collection-status" title={status.detail}><Badge tone={status.tone}>{status.label}</Badge>{detail&&state==='RUNNING'&&(!a?.task_state||a.task_state==='RUNNING')&&<div className="muted small">任务仍在运行</div>}</div>;
}
function LatestVerdict({latest}:{latest:NonNullable<TaskActivity['latest']>}){
 const dataTone=latest.data_status==='VALID'?'valid':latest.data_status==='MISSING'?'missing':'invalid';
 const dataStatus=dataTone==='valid'?'有效':dataTone==='missing'?'缺测':'无效';
 const isQuarantined=latest.receipt_status==='QUARANTINED';
 const qualityText=isQuarantined?'隔离':dataTone!=='valid'?'无法用于质量比较':quality[latest.quality_result]||'请查看采样详情';
 const qualityTone=isQuarantined?'quarantined':latest.quality_result==='PASS'?'pass':latest.quality_result==='FAIL'?'fail':'unevaluated';
 return <span className={`b3r4-eval-pill tone-${qualityTone}`} title={`末次判定：${dataStatus} · ${qualityText}`}>
   <span className={`eval-data tone-${dataTone}`}>{dataStatus}</span>
   <span className="eval-dot">·</span>
   <span className="eval-quality">{qualityText}</span>
 </span>;
}

export function ActivityStatus({activity,error=''}:{activity?:TaskActivity;error?:string}){
 const a=useObservedActivity(activity);
 if(!a)return <span className="muted">采集状态待查询</span>;
 const samplingTone=a.sampling==='RECENT_DATA'?'recent':a.sampling==='NO_RECENT_DATA'?'stale':a.sampling==='DELAYED_DATA'?'delayed':a.sampling==='CLOCK_UNVERIFIED'?'clock':'none';

 return (
  <div className="b3r4-activity">{error&&<div className="text-red" role="alert">更新失败 · 显示上次结果</div>}
    <div className="b3r4-status-row">
      <Badge tone={a.communication==='ONLINE'?'blue':'amber'}>
        {communicationNames[a.communication]||'通信未知'}
      </Badge>
      <span className={`b3r4-sampling-pill tone-${samplingTone}`} title={`采样观察窗口：${a.observation_seconds}秒`}>
        {samplingNames[a.sampling]||'采样未知'}
      </span>
    </div>
    {a.latest ? (
      <div className="b3r4-latest-row"><span className="muted small">末次记录</span>
        <LatestVerdict latest={a.latest}/>
        <FormattedReceivedTime iso={a.latest.received_at}/>
      </div>
    ) : (
      <div className="b3r4-no-data muted small">尚无末次数据</div>
    )}
  </div>
 );
}

function elapsedLabel(seconds:number){
 const days=Math.floor(seconds/86400),hours=Math.floor(seconds/3600)%24,minutes=Math.floor(seconds/60)%60;
 if(days)return `${days} 天${hours?` ${hours} 小时`:''}`;
 if(hours)return `${hours} 小时${minutes?` ${minutes} 分钟`:''}`;
 return minutes?`${minutes} 分钟`:`${Math.floor(seconds)} 秒`;
}

function DetectionActivity({state,activity,error}:{state:string;activity?:TaskActivity;error:string}){
 const a=useObservedActivity(activity);
 // A terminal task may arrive before the activity poll (or vice versa).
 const current=state==='RUNNING'&&a?.task_state?a.task_state:state;
 const running=current==='RUNNING';
 const status=collectionState(current,a,error);
 const communication=a?(communicationNames[a.communication]||'通信未知'):'';
 const age=a?.received_age_seconds;
 const stale=a?.sampling==='NO_RECENT_DATA';
 const sampling=stale&&age!=null&&Number.isFinite(age)&&age>=a.observation_seconds
   ?`已 ${elapsedLabel(age)}无新数据`:status.label;
 return <div className="detection-activity" aria-label="任务与采集状态">
   <div className="detection-activity-status">
     <Badge tone={running?'blue':status.tone}>{running?'任务运行中':status.label}</Badge>
     {error?<span role="alert" className="text-red">{a?.latest?'状态更新失败，显示上次记录':'采集状态读取失败'}</span>
      :!a?<span className="muted">正在读取采集状态…</span>
      :running&&<>
        {!sampling.includes(communication)&&<Badge tone={a.communication==='ONLINE'?'green':'amber'}>{communication}</Badge>}
        <span title={stale?`本任务已超过 ${a.observation_seconds} 秒未收到新记录`:status.detail}><Badge tone={status.tone}>{sampling}</Badge></span>
      </>}
   </div>
   {a?.latest&&<div className="detection-activity-latest">
     <span>末次接收 <time title={labelTime(a.latest.received_at)}>{labelSecond(a.latest.received_at)}</time></span>
     <LatestVerdict latest={a.latest}/>
   </div>}
 </div>;
}

export function TaskActivityPanel({api,task,compact=false}:{api:ApiClient;task:Task;compact?:boolean}){
 const {value,error}=useActivityRead<TaskActivity>(api,'/task-activity/'+task.id,task.state==='RUNNING'||task.state==='CREATED',task.version);
 if(compact)return <DetectionActivity state={task.state} activity={value||undefined} error={error}/>;
 return <div className="note"><TaskExecutionStatus state={task.state} activity={value||undefined} error={error}/>{error&&<span role="alert">采集状态读取失败：{error}</span>}<ActivityStatus activity={value||undefined} error={error}/><div className="muted small">30 秒无数据显示“暂无新数据”，不代表无料或任务结束。</div></div>;
}
