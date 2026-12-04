import {AsyncLocalStorage} from 'node:async_hooks';
import {requireValue} from './errors';

export const ALL_METRICS=['SHIELD_OVERLAP_RATE','WIRE_GAP','OVALITY','SHEATH_THICKNESS'] as const;
const SHORT_MAP:Record<string,string>={dg:'SHIELD_OVERLAP_RATE',jx:'WIRE_GAP',by:'OVALITY',ht:'SHEATH_THICKNESS'};
const storage=new AsyncLocalStorage<string[]|null>();

export function parseMetricScope(headerValue?:string|string[],envValue=process.env.ENABLED_METRICS):string[]|null{
 const raw=Array.isArray(headerValue)?headerValue.join(','):headerValue??envValue??'';
 const trimmed=String(raw).trim();
 if(!trimmed||trimmed.toUpperCase()==='ALL'||trimmed==='*')return null;
 const tokens=trimmed.split(/[,;\s]+/).filter(Boolean);
 requireValue(tokens.length>0&&tokens.length<=8,'REQUEST_INVALID','检测项范围格式无效');
 const chosen=new Set<string>();
 for(const t of tokens){
  const mapped=SHORT_MAP[t.toLowerCase()]||(ALL_METRICS.includes(t.toUpperCase() as any)?t.toUpperCase():null);
  requireValue(Boolean(mapped),'REQUEST_INVALID',`不支持的检测项范围：${t}`);
  chosen.add(mapped!);
 }
 const ordered=ALL_METRICS.filter(c=>chosen.has(c));
 return ordered.length===ALL_METRICS.length?null:ordered;
}

export function withMetricScope<T>(scope:string[]|null,fn:()=>Promise<T>):Promise<T>{
 return storage.run(scope,fn);
}

export function currentMetricScope():string[]|null{
 return storage.getStore()??null;
}

export function currentDeviceMetricScope():string[]|null{
 const s=currentMetricScope();
 if(!s)return null;
 return s.includes('SHEATH_THICKNESS')&&!s.includes('OVALITY')?[...s,'OVALITY']:s;
}

export function filterCatalogPayload(catalog:any){
 const s=currentMetricScope(),dev=currentDeviceMetricScope();
 if(!s||!dev)return catalog;
 const device=(catalog.device||[]).filter((d:any)=>dev.includes(d.metric_code));
 const recipes=(catalog.recipes||[]).filter((r:any)=>s.includes(r.metric_code));
 const specification_applicability=(catalog.specification_applicability||[]).filter((a:any)=>dev.includes(a.metric_code));
 const procIds=new Set([...device.map((d:any)=>d.process_id),...specification_applicability.map((a:any)=>a.process_id)]);
 const inspection_process=procIds.size?(catalog.inspection_process||[]).filter((p:any)=>procIds.has(p.id)):catalog.inspection_process;
 const lineIds=new Set(device.map((d:any)=>d.line_id));
 const production_line=lineIds.size?(catalog.production_line||[]).filter((l:any)=>lineIds.has(l.id)):catalog.production_line;
 return {...catalog,device,recipes,specification_applicability,inspection_process,production_line};
}
