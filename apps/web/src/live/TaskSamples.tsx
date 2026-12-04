import {labelTime,labelSecond,trimNumber,type SampleSummary} from './api';
export function TaskSamples({summary:s}:{summary?:SampleSummary}){
 if(!s)return <span className="muted">采样摘要暂不可用</span>;
 return <div className="b3r3-samples">
  <div>样本 {s.total} · 有效 {s.valid} · 无效/缺测 {s.invalid}</div>
  <div>超限 {s.failed} · 隔离 {s.quarantined}</div>
  <div className="muted small" title={labelTime(s.latest_sample_at)}>最近：{labelSecond(s.latest_sample_at)}</div>
  <div className="muted small" title={`${s.minimum??'—'} ～ ${s.maximum??'—'} ${s.unit||''} · 均值 ${s.mean??'—'}`}>有效范围：{trimNumber(s.minimum, 4)} ～ {trimNumber(s.maximum, 4)} {s.unit||''} · 均值 {trimNumber(s.mean, 4)}</div>
 </div>;
}
