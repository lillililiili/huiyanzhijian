import {labelTime,labelSecond,type SampleSummary} from './api';
import {formatMeasuredValue} from './detectionDisplay';
import {formatDisplayUnit,formatStatMean,minDecimalsForUnit,precisionHoverTitle} from '../shared/numericFormat';
export function TaskSamples({summary:s}:{summary?:SampleSummary}){
 if(!s)return <span className="muted">采样摘要暂不可用</span>;
 const minDec=minDecimalsForUnit(s.unit),u=formatDisplayUnit(s.unit),dispMean=formatStatMean(s.mean,3,minDec);
 return <div className="b3r3-samples">
  <div>样本 {s.total} · 有效 {s.valid} · 无效/缺测 {s.invalid}</div>
  <div>超限 {s.failed} · 隔离 {s.quarantined}</div>
  <div className="muted small" title={labelTime(s.latest_sample_at)}>最近：{labelSecond(s.latest_sample_at)}</div>
  <div className="muted small">有效范围：{formatMeasuredValue(s.minimum,minDec)} ～ {formatMeasuredValue(s.maximum,minDec)}{u?` ${u}`:''} · <span title={precisionHoverTitle(s.mean,dispMean,s.unit)}>均值 {dispMean}</span></div>
 </div>;
}
