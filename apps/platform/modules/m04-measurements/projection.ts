import type {PoolClient} from 'pg';
import Decimal from 'decimal.js';
import {verifySheath} from './sheath';

export const projectionVersion='PERF01.v1';
/** Called only after record/value/evaluation inserts, inside their transaction. */
export async function storeProjection(db:Pick<PoolClient,'query'>,recordId:string,metric:string,raw:any,value:unknown,frameAvgValue?:string|number|null){
 const numeric=value===null||value===undefined?null:new Decimal(String(value)).toFixed(10);
 const frameAvg=metric==='WIRE_GAP'&&frameAvgValue!==null&&frameAvgValue!==undefined&&String(frameAvgValue).trim()!==''
  ?new Decimal(String(frameAvgValue)).toFixed(6).replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'')
  :null;
 const sheath=metric==='OVALITY'?verifySheath(raw):null;
 await db.query(`INSERT INTO m04.measurement_projection(record_id,numeric_value,frame_avg_value,sheath_result,calculation_version)
 VALUES($1,$2,$3,$4,$5) ON CONFLICT(record_id) DO NOTHING`,[recordId,numeric,frameAvg,JSON.stringify(sheath),projectionVersion]);
}
