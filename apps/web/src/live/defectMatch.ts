import type {Measurement,Rule,Task} from './api';
import {extractMeasurementAvgGapWidth} from './detectionDisplay';

// A null center assignment is explicit. Only older responses omit this field.
export function measurementTaskId(record:Measurement){
 if(record.task_id!==undefined)return record.task_id;
 const contextId=record.business_context?.task_id;
 return contextId!==undefined?contextId:record.raw_payload.task_id;
}

export function measurementContext(record:Measurement){
 const id=measurementTaskId(record),ctx=record.business_context;
 return id&&ctx&&(ctx.task_id===undefined||ctx.task_id===id)?ctx:undefined;
}

export const metricIllustrations:Record<string,{name:string;direction:'LOW'|'HIGH';unit:string}>={
 SHIELD_OVERLAP_RATE:{name:'搭盖率偏低',direction:'LOW',unit:'%'},
 WIRE_GAP:{name:'铜丝间隙偏大',direction:'HIGH',unit:'mm'},
 OVALITY:{name:'不圆度偏大',direction:'HIGH',unit:'%'}
};
// Matching for display only; never reclassifies the server's quality result.
export function compareDecimal(a:string|null|undefined,b:string|null|undefined):number|null {
 if(typeof a!=='string'||typeof b!=='string'||[a,b].some(x=>x.length>128||!/^[-+]?\d+(\.\d+)?$/.test(x)))return null;
 const scale=Math.max(a.split('.')[1]?.length||0,b.split('.')[1]?.length||0);
 const fixed=(x:string)=>{const sign=x.startsWith('-')?-1n:1n;const [i,f='']=x.replace(/^[-+]/,'').split('.');return sign*BigInt(i+f.padEnd(scale,'0'));};
 const x=fixed(a),y=fixed(b);return x<y?-1:x>y?1:0;
}
export function ruleDirection(value:string|null,rule?:Rule):'LOW'|'HIGH'|null {
 const c=rule?.comparison;if(!c||!['APPROVED','TEST_ONLY'].includes(rule!.approval_state))return null;
 if(c.operator==='GE')return compareDecimal(value,c.lower)===-1?'LOW':null;
 if(c.operator==='LE')return compareDecimal(value,c.upper)===1?'HIGH':null;
 if(c.operator==='BETWEEN'){
  const bounds=compareDecimal(c.lower,c.upper);if(bounds===null||bounds>0)return null;
  if(compareDecimal(value,c.lower)===-1)return 'LOW';
  if(compareDecimal(value,c.upper)===1)return 'HIGH';
 }
 return null;
}
export function matchDefect(record:Measurement,task?:Task):{name?:string;direction?:'LOW'|'HIGH';reason:string} {
 if(!task)return {reason:'缺少任务规则，无图。'};
 if(measurementTaskId(record)!==task.id||record.metric_code!==task.metric_code)return {reason:'记录与任务不一致，无图。'};
 if(record.quality_result!=='FAIL'||record.raw_payload.data_status!=='VALID'||record.receipt_status!=='STORED')return {reason:'仅超限记录有图。'};
 const asset=metricIllustrations[record.metric_code];if(!asset)return {reason:'此检测项无图。'};
 if(record.unit!==asset.unit)return {reason:'单位不一致，无图。'};
 const judgedVal=record.metric_code==='WIRE_GAP'?(extractMeasurementAvgGapWidth(record)??record.value):record.value;
 const direction=ruleDirection(judgedVal,task.rule_snapshot);
 if(!direction)return {reason:'无法确定超限方向，无图。'};
 if(direction!==asset.direction)return {direction,name:({SHIELD_OVERLAP_RATE:'搭盖率',WIRE_GAP:'铜丝间隙',OVALITY:'不圆度'}[record.metric_code]||record.metric_code)+(direction==='LOW'?'偏低':'偏高'),reason:'按超限方向绘图。'};
 return {name:asset.name,direction,reason:'按检测项和任务规则匹配'};
}
