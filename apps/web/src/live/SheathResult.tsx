import {compactDecimal,formatMeasuredValue} from './detectionDisplay';
import {labelTime} from './api';
import {methodDisplayLabel} from './reporting/model';
import {ShortIdCopy} from './ShortIdCopy';

export function SheathResult({result}:{result:any}){
 if(!result)return null;
 const p=result.pair;
 const cleanReason=String(result.reason||'').replace('；未配置护套质量限值','');
 return <section className="sheath-thickness-card" aria-label="护套厚度配对结果"><div className="sheath-card-header"><strong>护套厚度 · 双测径配对</strong><span>{result.status==='VERIFIED'?'中心核对通过':result.status==='INVALID'?'配对校验不通过':'暂无可用配对'}</span></div>
 <div className="sheath-stats-row"><div className="sheath-stat-cell"><span className="stat-label">A 均径 − B 均径</span><strong className="stat-value">{result.value===null?'—':formatMeasuredValue(result.value)} <small>mm</small></strong></div><div className="sheath-stat-cell"><span className="stat-label">出口 A / 入口 B 均径</span><strong>{p?.aMean==null?'—':formatMeasuredValue(String(p.aMean))} / {p?.bMean==null?'—':formatMeasuredValue(String(p.bMean))} mm</strong></div><div className="sheath-stat-cell"><span className="stat-label">采样补偿时间</span><strong>{p?.delayMs==null?'—':compactDecimal(String(p.delayMs))} ms</strong><span className="stat-note">距离配置版本 {p?.syncRevision??'—'}</span></div></div>
 <p className="sheath-footnote">{cleanReason}。</p><details><summary>配对依据</summary><p>出口 A：{p?.aAt?labelTime(String(p.aAt)):'—'} · 样本 <ShortIdCopy value={p?.aId?String(p.aId):null}/></p><p>入口 B：{p?.bAt?labelTime(String(p.bAt)):'—'} · 样本 <ShortIdCopy value={p?.bId?String(p.bId):null}/></p><p>计算方法：{methodDisplayLabel(result.method)} · 校验版本：{result.validation_version}</p></details></section>;
}
