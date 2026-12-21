import {randomUUID} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {mkdir,rename,rm} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {createGzip} from 'node:zlib';
import {once} from 'node:events';
import {Pool} from 'pg';
import {logEvent} from '../../infrastructure/structured-log';
import {IdentityApi,type Actor} from '../m00-identity/api';
import {resolveEvidenceStorageDir,resolveInsideBase} from './evidence';

/**
 * FT01: keep measurement detail for MEASUREMENT_RETENTION_DAYS (default 365, at least 30; 0 turns it off).
 * Each run takes the oldest whole day (Beijing time) past the limit, writes it to a gzip CSV archive,
 * then removes it in small batches. Reports, alarms, task and per-minute summaries stay.
 */
const DAY=86400000,SHANGHAI=8*3600000,BATCH=5000;
const header=['记录编号','任务编号','设备','采样时间（北京时间）','米数位置(m)','实测值','单位','数据有效性','判定结论','判定说明','接收状态','接收时间（北京时间）'];
const validity:Record<string,string>={VALID:'有效',INVALID:'无效',MISSING:'缺测'},results:Record<string,string>={PASS:'符合',FAIL:'超限',NOT_EVALUATED:'未判定'},receipts:Record<string,string>={STORED:'已入库',QUARANTINED:'已隔离'};
const label=(map:Record<string,string>,v:unknown)=>v==null?'':map[String(v)]??String(v);
const cell=(v:unknown)=>{const s=v===null||v===undefined?'':String(v);return /[",\r\n]/.test(s)||/^[=+\-@\t]/.test(s)?'"'+(/^[=+\-@\t]/.test(s)?"'":'')+s.replace(/"/g,'""')+'"':s;};

export function retentionDays(){
 const raw=process.env.MEASUREMENT_RETENTION_DAYS;
 if(raw===undefined||raw.trim()==='')return 365;
 const n=Number(raw);
 if(!Number.isInteger(n)||n<0)return 365;
 return n===0?0:Math.max(30,n);
}
export function archiveDir(){
 const raw=process.env.MEASUREMENT_ARCHIVE_DIR;
 return raw&&raw.trim()?resolve(raw.trim()):resolve(dirname(resolveEvidenceStorageDir()),'archive');
}
/** Start of the Beijing day that contains the instant, as a UTC Date. */
export function beijingDayStart(at:Date){return new Date(Math.floor((at.getTime()+SHANGHAI)/DAY)*DAY-SHANGHAI);}

export class MeasurementRetention{
 private pool:Pool|null=null;private timer:NodeJS.Timeout|null=null;private running=false;
 constructor(private identity=new IdentityApi()){}
 start(){
  if(retentionDays()===0||this.timer)return;
  this.pool=new Pool({connectionString:process.env.DATABASE_URL,max:1,connectionTimeoutMillis:5000,statement_timeout:120000,application_name:'huiyan-retention'});
  const tick=()=>void this.runOnce().catch(e=>void logEvent('RETENTION_FAILED','ERROR',{error:{name:String(e?.name||'Error'),code:String(e?.code||''),message:String(e?.message||'').slice(0,200)}} as any));
  setTimeout(tick,60000).unref();
  this.timer=setInterval(tick,10*60000);this.timer.unref();
 }
 stop(){if(this.timer)clearInterval(this.timer);this.timer=null;void this.pool?.end();this.pool=null;}
 /** Archives and removes at most one day per factory. Returns what was done, for tests and logs. */
 async runOnce(now=new Date(),pool=this.pool):Promise<{factory:string;day:string;archived:number;deleted:number}[]>{
  const days=retentionDays();if(!days||!pool||this.running)return [];
  this.running=true;
  try{
   const cutoff=beijingDayStart(new Date(now.getTime()-days*DAY));
   const done=[];
   for(const {factory_id:factory} of (await pool.query('SELECT DISTINCT factory_id FROM m04.task_statistics')).rows){
    const oldest=(await pool.query('SELECT sample_time FROM m04.measurement_record WHERE factory_id=$1 ORDER BY sample_time LIMIT 1',[factory])).rows[0]?.sample_time;
    if(!oldest||new Date(oldest)>=cutoff)continue;
    const start=beijingDayStart(new Date(oldest));
    const end=new Date(Math.min(start.getTime()+DAY,cutoff.getTime()));
    done.push(await this.day(pool,factory,start,end));
   }
   return done;
  }finally{this.running=false;}
 }
 private async day(pool:Pool,factory:string,start:Date,end:Date){
  const label=new Date(start.getTime()+SHANGHAI).toISOString().slice(0,10);
  let run=(await pool.query('SELECT * FROM m04.retention_run WHERE factory_id=$1 AND day_start=$2',[factory,start])).rows[0];
  if(!run){
   const file=resolve(archiveDir(),factory.replace(/[^A-Za-z0-9._-]/g,'_'),label.slice(0,4),`${label}.csv.gz`);
   const archived=await this.archive(pool,factory,start,end,file);
   run=(await pool.query(`INSERT INTO m04.retention_run(id,factory_id,day_start,day_end,archive_file,archived_rows,state)
    VALUES($1,$2,$3,$4,$5,$6,'ARCHIVED') ON CONFLICT(factory_id,day_start) DO UPDATE SET archive_file=EXCLUDED.archive_file,archived_rows=EXCLUDED.archived_rows RETURNING *`,
    [randomUUID(),factory,start,end,file,archived])).rows[0];
  }
  let deleted=0;
  for(;;){
   const r=(await pool.query('SELECT deleted,storage_keys FROM m04.purge_measurements($1,$2,$3,$4)',[factory,start,end,BATCH])).rows[0];
   const n=Number(r.deleted);deleted+=n;
   for(const key of r.storage_keys||[]){try{await rm(resolveInsideBase(resolveEvidenceStorageDir(),key),{force:true});}catch{}}
   if(n<BATCH)break;
  }
  await pool.query("UPDATE m04.retention_run SET deleted_rows=deleted_rows+$2,state='PURGED',finished_at=now() WHERE id=$1",[run.id,deleted]);
  const actor:Actor={kind:'USER',id:'SYSTEM',factory,permissions:[],devices:[],environment:'REAL'} as any;
  await this.identity.audit({actor,requestId:run.id} as any,'MEASUREMENT_RETENTION_PURGE','MEASUREMENT_DAY',label,{archive_file:run.archive_file,archived_rows:Number(run.archived_rows),deleted_rows:deleted},pool as any);
  await logEvent('RETENTION_DAY_PURGED','INFO',{} as any);
  return {factory,day:label,archived:Number(run.archived_rows),deleted};
 }
 /** Writes the day to a temporary file and renames it when complete, so a crash never leaves a half archive. */
 private async archive(pool:Pool,factory:string,start:Date,end:Date,file:string){
  await mkdir(dirname(file),{recursive:true});
  const tmp=file+'.partial';const gz=createGzip();const out=createWriteStream(tmp);gz.pipe(out);
  const write=async(line:string)=>{if(!gz.write(line+'\r\n'))await once(gz,'drain');};
  await write('\uFEFF'+header.map(cell).join(','));
  let after='0',rows=0;
  for(;;){
   const page=(await pool.query(`SELECT r.id,r.task_id,r.device_id,
     to_char(r.sample_time AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS.US') sample_time,r.position_m,p.numeric_value,v.unit,v.data_status,
     e.quality_result,e.reason_code,r.receipt_status,to_char(r.received_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') received_at,r.ingest_order::text
    FROM m04.measurement_record r JOIN m04.measurement_value v ON v.record_id=r.id
    JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1 LEFT JOIN m04.measurement_projection p ON p.record_id=r.id
    WHERE r.factory_id=$1 AND r.sample_time>=$2 AND r.sample_time<$3 AND r.ingest_order>$4 ORDER BY r.ingest_order LIMIT 5000`,[factory,start,end,after])).rows;
   for(const x of page)await write([x.id,x.task_id,x.device_id,x.sample_time,x.position_m,x.numeric_value,x.unit,label(validity,x.data_status),label(results,x.quality_result),x.reason_code,label(receipts,x.receipt_status),x.received_at].map(cell).join(','));
   rows+=page.length;if(page.length<5000)break;after=page[page.length-1].ingest_order;
  }
  gz.end();await once(out,'finish');await rename(tmp,file);
  return rows;
 }
}
