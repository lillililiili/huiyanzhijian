import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import type {DatabaseSync} from 'node:sqlite';

const roots=[process.env.INSPUR_ADAPTER_ROOT,resolve('../../adapters/inspur/http'),resolve('adapters/inspur/http')].filter(Boolean) as string[];
const root=roots.find(p=>existsSync(resolve(p,'contract.cjs')));
if(!root)throw Error('ODM01 adapter files missing');
export const vendorContract=require(resolve(root,'contract.cjs'));
export const vendorImageSync=require(resolve(root,'image-sync.cjs'));
const {queryAll}=require(resolve(root,'client.cjs'));
const {OVERLAP,GAP,schemas,paths,testConfig,mapRecord,dateText,validateQuery,dateMillis}=vendorContract;

const CRC_TABLE=(()=>{
 const table=new Uint32Array(256);
 for(let n=0;n<256;n++){
  let c=n;
  for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);
  table[n]=c>>>0;
 }
 return table;
})();
function crc32(buf:Buffer):number{
 let c=0xffffffff;
 for(let i=0;i<buf.length;i++)c=CRC_TABLE[(c^buf[i])&0xff]^(c>>>8);
 return (c^0xffffffff)>>>0;
}
function pngChunk(type:string,data:Buffer):Buffer{
 const len=Buffer.alloc(4);len.writeUInt32BE(data.length,0);
 const typeData=Buffer.concat([Buffer.from(type,'ascii'),data]);
 const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(typeData),0);
 return Buffer.concat([len,typeData,crc]);
}

function isSimulatedDefectCandidate(metric:string,record:any):boolean{
 if(record?.data_status!=='VALID')return false;
 const rawVal=record?.values?.[0]?.value;
 if(rawVal===null||rawVal===undefined||rawVal==='')return false;
 const num=Number(rawVal);
 if(!Number.isFinite(num))return false;
 const sc=record?.raw?.data?.scenario;
 const preset=record?.raw?.data?.preset_id;
 if(sc==='over'||preset==='SCENARIO_GAP_GLITCH'||preset==='SCENARIO_OVERLAP_DEFECT')return true;
 return metric===GAP?num>3.0:metric===OVERLAP?num<10.0:false;
}

export function renderSimulatedDefectPng(metric:string,wire:any):Buffer{
 const width=560,height=240,stride=1+width*3;
 const raw=Buffer.alloc(height*stride);
 const setPx=(x:number,y:number,r:number,g:number,b:number)=>{
  if(x<0||x>=width||y<0||y>=height)return;
  const o=y*stride+1+x*3;
  raw[o]=r;raw[o+1]=g;raw[o+2]=b;
 };

 const gapPx=metric===GAP
  ?Math.max(22,Math.min(160,Math.round(Number(wire?.buildWidth??3.5)*18)))
  :Math.max(6,Math.min(48,Math.round(Number(wire?.buildPercent??7)*2.2)));
 const cx=280;
 const leftEdge=Math.round(cx-gapPx/2);
 const rightEdge=Math.round(cx+gapPx/2);

 for(let y=0;y<height;y++){
  const inCore=y>=42&&y<198;
  const normY=(y-120)/78;
  const coreShade=inCore?Math.max(20,Math.round(30+24*(1-normY*normY))):0;
  const tilt=Math.round((y-120)*0.15);
  for(let x=0;x<width;x++){
   if(!inCore){
    const grid=(y%24===0||x%40===0)?24:16;
    setPx(x,y,grid,grid+5,grid+12);
    continue;
   }
   let r=coreShade,g=coreShade+3,b=coreShade+7;
   if(metric===GAP){
    const xShifted=x-tilt;
    const leftShifted=leftEdge-tilt;
    const rightShifted=rightEdge-tilt;
    let inWire=false;
    let wireU=0.5;
    if(xShifted<leftShifted){
     const dist=leftShifted-xShifted;
     const mod=dist%42;
     if(mod<22){inWire=true;wireU=mod/22;}
    }else if(xShifted>rightShifted){
     const dist=xShifted-rightShifted;
     const mod=dist%42;
     if(mod<22){inWire=true;wireU=mod/22;}
    }
    if(inWire){
     const spec=1-Math.abs(wireU-0.42)*1.6;
     const k=Math.max(0.25,Math.min(1.15,spec))*(0.78+0.22*(1-normY*normY));
     r=Math.min(255,Math.round(196*k+34));
     g=Math.min(255,Math.round(132*k+20));
     b=Math.min(255,Math.round(78*k+12));
    }
   }else{
    // Copper tape wrap with under-overlap defect seam at center
    const seamL=leftEdge-tilt,seamR=rightEdge-tilt;
    const spec=0.75+0.25*(1-normY*normY);
    if(x>=seamL&&x<=seamR){
     r=Math.round(44*spec);g=Math.round(48*spec);b=Math.round(56*spec);
    }else{
     const band=((x-tilt)%120+120)%120;
     const sheen=band<8?1.12:1.0;
     r=Math.min(255,Math.round(198*spec*sheen));
     g=Math.min(255,Math.round(136*spec*sheen));
     b=Math.min(255,Math.round(84*spec*sheen));
    }
   }
   setPx(x,y,r,g,b);
  }
 }

 // Industrial AOI ROI inspection frame (cyan #2ec4b6)
 const roiL=Math.max(24,leftEdge-64),roiR=Math.min(width-24,rightEdge+64),roiT=24,roiB=216;
 for(let x=roiL;x<=roiR;x++){
  if(x%8<5){setPx(x,roiT,46,196,182);setPx(x,roiT+1,46,196,182);setPx(x,roiB,46,196,182);setPx(x,roiB-1,46,196,182);}
 }
 for(let y=roiT;y<=roiB;y++){
  if(y%8<5){setPx(roiL,y,46,196,182);setPx(roiL+1,y,46,196,182);setPx(roiR,y,46,196,182);setPx(roiR-1,y,46,196,182);}
 }

 // Red edge-detection caliper lines (#ff525e) and amber measurement bar (#ffd166)
 for(let y=32;y<=208;y++){
  for(const ex of [leftEdge,leftEdge+1,rightEdge-1,rightEdge])setPx(ex,y,255,82,94);
 }
 for(let x=leftEdge;x<=rightEdge;x++){
  setPx(x,120,255,209,102);setPx(x,121,255,209,102);
 }
 for(let dy=-5;dy<=5;dy++){
  const dx=Math.abs(dy);
  setPx(leftEdge+dx,120+dy,255,209,102);
  setPx(rightEdge-dx,120+dy,255,209,102);
 }

 const ihdr=Buffer.alloc(13);
 ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);
 ihdr[8]=8;ihdr[9]=2;ihdr[10]=0;ihdr[11]=0;ihdr[12]=0;
 const sig=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
 return Buffer.concat([sig,pngChunk('IHDR',ihdr),pngChunk('IDAT',deflateSync(raw,{level:6})),pngChunk('IEND',Buffer.alloc(0))]);
}

export function vendorPictureRoute(pathname:string):string|null{
 const m=pathname.match(/^\/sys\/copperStrip\/pic\/([^/]+)\.png$/);
 if(!m)return null;
 try{return decodeURIComponent(m[1]);}catch{return null;}
}

export function readVendorPicture(db:DatabaseSync,recordId:string):Buffer|null{
 const row=db.prepare('SELECT metric,wire_json FROM vendor_http_sample WHERE record_id=?').get(recordId) as any;
 if(!row)return null;
 const wire=JSON.parse(row.wire_json);
 if(!wire.buildPicPath)return null;
 return renderSimulatedDefectPng(row.metric,wire);
}

export function initVendorStore(db:DatabaseSync){db.exec(`CREATE TABLE IF NOT EXISTS vendor_http_sample(
 record_id TEXT PRIMARY KEY,device_id TEXT NOT NULL,line_id TEXT NOT NULL,metric TEXT NOT NULL,
 sample_ms INTEGER NOT NULL,wire_json TEXT NOT NULL,context_json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS vendor_http_query ON vendor_http_sample(device_id,metric,line_id,sample_ms,record_id);
 CREATE TABLE IF NOT EXISTS vendor_evidence_sync(record_id TEXT PRIMARY KEY,state TEXT NOT NULL,updated_at TEXT NOT NULL);`);}

export function prepareVendorSample(db:DatabaseSync,record:any){
 const metric=record.values?.[0]?.metric_code;if(![OVERLAP,GAP].includes(metric))return record;
 if(Object.values(schemas).includes(record.raw?.schema_version))return record;
 const binding=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='odm_scan_binding'").get()?db.prepare('SELECT line_id FROM odm_scan_binding WHERE binding_id=? AND device_id=? AND task_id=?').get(record.binding_id,record.device_id,record.task_id) as any:null;
 const observed=record.raw?.data?.observation||{},ms=Date.parse(record.sample_time),time=dateText(ms,480);
 const number=(v:any)=>v===null||v===undefined||v===''?null:Number(v);
 const picPath=isSimulatedDefectCandidate(metric,record)?`/sys/copperStrip/pic/${encodeURIComponent(record.record_id)}.png`:'';
 const wire:any={id:record.record_id,workTableTeam:'SIMULATED',customerNames:'模拟测试',lineId:binding?.line_id||record.capture_session_id,
 voltageLevel:null,processStandard:null,dataDate:time.slice(0,10),dataTime:time.slice(11),seat:number(record.position_m),
 buildWidth:metric===GAP?number(record.values[0].value):number(observed.overlap_width_mm??(record.values[0].value===null?null:Number(record.values[0].value)*0.2)),createTime:time,buildPicPath:picPath,
 x1:null,y1:null,x2:null,y2:null,x0:null,y0:null,horspace:null,toleranceTop:null,toleranceBottom:null,
 dataCreateTime:String(ms),coreSpeed:0};
 if(metric===OVERLAP)Object.assign(wire,{copperStripSpecs:null,processCappingWidth:null,stripWidth:number(observed.tape_width_mm??20),buildPercent:number(record.values[0].value),angle:0,coreDiameter:0,controlStatus:0});
 else Object.assign(wire,{dataType:'GAP',processWidth:number(observed.process_width_mm??3.0)});
 // Scalar diagnostic fixtures use an explicit TEST_ONLY 20 mm virtual tape; faults remain null.
 const context={lineId:wire.lineId,metric,record_id:record.record_id,device_id:record.device_id,capture_session_id:record.capture_session_id,capture_sequence:record.capture_sequence,task_id:record.task_id,binding_id:record.binding_id,binding_version:record.binding_version,recipe_version_id:record.recipe_version_id,position_segment_id:record.position_segment_id,method_id:record.values[0].method_id,window:record.values[0].window};
 const normalized=mapRecord(wire,context,testConfig(metric));
 Object.assign(context,{simulation_result:record.values[0].source_quality_result});
 db.prepare('INSERT INTO vendor_http_sample VALUES(?,?,?,?,?,?,?)').run(record.record_id,record.device_id,wire.lineId,metric,ms,JSON.stringify(wire),JSON.stringify(context));
 if(picPath)db.prepare("INSERT INTO vendor_evidence_sync(record_id,state,updated_at) VALUES(?,'PENDING',?) ON CONFLICT(record_id) DO NOTHING").run(record.record_id,new Date().toISOString());
 return normalized;
}

export function vendorQuery(db:DatabaseSync,metric:string,device:string,input:any,poolOnly=false){
 validateQuery(input,metric,480,{allowWildcardLine:true});
 // End is inclusive to the last millisecond of the protocol's second-resolution query.
 const hasLine=typeof input.lineId==='string'&&input.lineId.length>0;
 const params=hasLine
  ?[device,metric,input.lineId,dateMillis(input.startTime,480),dateMillis(input.endTime,480)+999]
  :[device,metric,dateMillis(input.startTime,480),dateMillis(input.endTime,480)+999];
 const poolClause=poolOnly
  ?" AND json_extract(context_json,'$.source_mode')='WORKBENCH_POOL'"
  :" AND COALESCE(json_extract(context_json,'$.source_mode'),'')<>'WORKBENCH_POOL'";
 const where=(hasLine
  ?'device_id=? AND metric=? AND line_id=? AND sample_ms BETWEEN ? AND ?'
  :'device_id=? AND metric=? AND sample_ms BETWEEN ? AND ?')+poolClause;
 const count=input.dataType==='PITCH'?0:Number(db.prepare('SELECT count(*) AS n FROM vendor_http_sample WHERE '+where).get(...params)?.n||0);
 const rows=count?db.prepare('SELECT wire_json FROM vendor_http_sample WHERE '+where+' ORDER BY sample_ms,record_id LIMIT ? OFFSET ?').all(...params,input.limit,(input.page-1)*input.limit):[];
 return {code:200,msg:'操作成功',data:rows.map((r:any)=>JSON.parse(r.wire_json)),success:true,timestamp:String(Date.now()),count};
}
export function vendorMetric(path:string):string|undefined{return Object.keys(paths).find(k=>paths[k]===path);}

function startLoopbackVendorServer(db:DatabaseSync,token:string){
 const server=createServer(async(req,res)=>{try{
  if(req.headers.authorization!=='Bearer '+token){res.writeHead(401);res.end();return;}
  const pathname=new URL(req.url||'/','http://localhost').pathname;
  const picRecordId=vendorPictureRoute(pathname);
  if(picRecordId&&req.method==='GET'){
   const png=readVendorPicture(db,picRecordId);
   if(!png){res.writeHead(404);res.end();return;}
   res.writeHead(200,{'Content-Type':'image/png','Content-Length':String(png.length)});res.end(png);return;
  }
  const metric=vendorMetric(pathname);if(!metric||req.method!=='POST'){res.writeHead(404);res.end();return;}
  let body='';for await(const part of req){body+=part;if(body.length>32768)throw Error('BODY_LIMIT');}
  const result=vendorQuery(db,metric,String(req.headers['x-sim-device-id']||''),JSON.parse(body));res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result));
 }catch{res.writeHead(400);res.end(JSON.stringify({code:400,msg:'查询参数不正确',data:[],success:false,timestamp:String(Date.now()),count:0}));}});
 return server;
}

// CLI-only runs also use a real loopback HTTP source. Web runs query the same public simulator endpoints.
export async function readVendorMeasurements(db:DatabaseSync,records:any[]):Promise<any[]> {
 const selected=records.filter(r=>Object.values(schemas).includes(r.raw?.schema_version));if(!selected.length)return records;
 let endpoint=process.env.SIM_VENDOR_BASE_URL,token=process.env.SIM_VENDOR_TOKEN,server:ReturnType<typeof createServer>|undefined;
 if(!endpoint){
  token=randomBytes(24).toString('hex');
  server=startLoopbackVendorServer(db,token);
  await new Promise<void>(r=>server!.listen(0,'127.0.0.1',r));endpoint='http://127.0.0.1:'+(server.address() as any).port;
 }
 if(!token)throw Error('SIM_VENDOR_TOKEN required');
 try{
  const groups=new Map<string,any[]>();for(const r of selected){const key=JSON.stringify([r.device_id,r.capture_session_id,r.values[0].metric_code]);groups.set(key,[...(groups.get(key)||[]),r]);}
  const result=new Map<string,any>();
  for(const group of groups.values()){
   const first=group[0],metric=first.values[0].metric_code,c={...testConfig(metric),baseUrl:endpoint,headers:{Authorization:'Bearer '+token,'X-Sim-Device-Id':first.device_id}};
   const storedFirst=db.prepare('SELECT line_id FROM vendor_http_sample WHERE record_id=?').get(first.record_id) as any;if(!storedFirst)throw Error('VENDOR_SOURCE_RECORD_MISSING');
   const times=group.map(r=>Date.parse(r.sample_time)),query={lineId:storedFirst.line_id,startTime:dateText(Math.min(...times),480),endTime:dateText(Math.max(...times),480),limit:500,...(metric===GAP?{dataType:'GAP'}:{})};
   const expected=new Set(group.map(r=>r.record_id));
   await queryAll(c,query,(rows:any[])=>{for(const row of rows){if(!expected.has(row.id))continue;
    const stored=db.prepare('SELECT context_json,wire_json FROM vendor_http_sample WHERE record_id=? AND device_id=?').get(row.id,first.device_id) as any;
    if(!stored||stored.wire_json!==JSON.stringify(row))throw Error('VENDOR_SOURCE_CONTENT_CONFLICT');
    result.set(row.id,mapRecord(row,JSON.parse(stored.context_json),c));
   }});
   if(group.some(r=>!result.has(r.record_id)))throw Error('VENDOR_SOURCE_RECORD_MISSING');
  }
  return records.map(r=>result.get(r.record_id)||r);
 }finally{if(server)await new Promise<void>(r=>server!.close(()=>r()));}
}

export async function syncSimulatedVendorEvidence(db:DatabaseSync,apiUrl:string,platformToken:string,records:any[],receiptItems:any[]=[]){
 if(process.env.SIM_DISABLE_EVIDENCE_SYNC==='true')return;
 initVendorStore(db);
 const acceptedIds=new Set(
  receiptItems
   .filter(i=>(i?.receipt_status==='STORED'||(i?.receipt_status==='DUPLICATE'&&i?.initial_status==='STORED'))&&typeof i.source_id==='string')
   .map(i=>i.source_id as string)
 );
 const recordById=new Map<string,any>();
 for(const r of records){
  if(r?.record_id&&acceptedIds.has(r.record_id)&&Object.values(schemas).includes(r?.raw?.schema_version)&&vendorImageSync.extractBuildPicPath(null,r)){
   recordById.set(r.record_id,r);
  }
 }
 // Also pick up previously failed PENDING/RETRYABLE evidence uploads for the same devices
 const devices=[...new Set(records.map(r=>r?.device_id).filter(Boolean))];
 if(devices.length){
  const pendingRows=db.prepare("SELECT s.record_id,s.device_id,s.metric,s.wire_json,s.context_json FROM vendor_http_sample s JOIN vendor_evidence_sync e ON e.record_id=s.record_id WHERE e.state IN ('PENDING','RETRYABLE') LIMIT 50").all() as any[];
  for(const row of pendingRows){
   if(!devices.includes(row.device_id)||recordById.has(row.record_id))continue;
   try{
    const rebuilt=mapRecord(JSON.parse(row.wire_json),JSON.parse(row.context_json),testConfig(row.metric));
    recordById.set(row.record_id,rebuilt);
   }catch{}
  }
 }
 const candidates=[...recordById.values()];
 if(!candidates.length)return;
 let endpoint=process.env.SIM_VENDOR_BASE_URL,token=process.env.SIM_VENDOR_TOKEN,server:ReturnType<typeof createServer>|undefined;
 if(!endpoint){
  token=randomBytes(24).toString('hex');
  server=startLoopbackVendorServer(db,token);
  await new Promise<void>(r=>server!.listen(0,'127.0.0.1',r));endpoint='http://127.0.0.1:'+(server.address() as any).port;
 }
 if(!token)return;
 try{
  for(const record of candidates){
   try{
    const res=await vendorImageSync.syncRecordEvidence({
     baseUrl:endpoint,
     platformUrl:apiUrl,
     platformToken,
     deviceId:record.device_id,
     environment:record.data_environment||'SIMULATED',
     vendorHeaders:{Authorization:'Bearer '+token,'X-Sim-Device-Id':record.device_id},
     record,
     timeoutMs:5000,
    });
    db.prepare('INSERT INTO vendor_evidence_sync(record_id,state,updated_at) VALUES(?,?,?) ON CONFLICT(record_id) DO UPDATE SET state=EXCLUDED.state,updated_at=EXCLUDED.updated_at')
     .run(record.record_id,res.status,new Date().toISOString());
   }catch(e:any){
    const nextState=e&&e.retryable===false?'FAILED':'RETRYABLE';
    db.prepare('INSERT INTO vendor_evidence_sync(record_id,state,updated_at) VALUES(?,?,?) ON CONFLICT(record_id) DO UPDATE SET state=EXCLUDED.state,updated_at=EXCLUDED.updated_at')
     .run(record.record_id,nextState,new Date().toISOString());
   }
  }
 }finally{if(server)await new Promise<void>(r=>server!.close(()=>r()));}
}
