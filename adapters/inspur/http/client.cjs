'use strict';
const {validateConfig,validateQuery,insist}=require('./contract.cjs');
function numericText(s){
  const m=s.match(/^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);insist(m,'VENDOR_JSON_INVALID');
  const exponent=Number(m[4]||0);insist(Math.abs(exponent)<=400,'VENDOR_NUMBER_UNSAFE');
  let digits=m[2]+(m[3]||''),point=m[2].length+exponent;
  let result=point<=0?'0.'+'0'.repeat(-point)+digits:point>=digits.length?digits+'0'.repeat(point-digits.length):digits.slice(0,point)+'.'+digits.slice(point);
  result=result.replace(/^0+(?=\d)/,'').replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'');return m[1]&&result!=='0'?'-'+result:result;
}
// True when the text holds a numeric lexeme which JSON.parse would silently round. Quoted strings are skipped.
function hasUnsafeNumber(text){
  for(const match of text.matchAll(/"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi))if(match[1]){
    const number=Number(match[1]);
    try{if(!(Number.isFinite(number)&&numericText(match[1])===numericText(String(number))))return true;}catch{return true;}
  }
  return false;
}
// TASKNO03: source text of a row whose own numbers cannot be read exactly (see parseVendorJson).
const UNSAFE_ROW_SOURCE=Symbol('vendorUnsafeRowSource');
const unsafeRowSource=row=>row&&typeof row==='object'?row[UNSAFE_ROW_SOURCE]:undefined;
// Source positions [start,end) of the elements of the root object's "data" array. Only used on text that
// JSON.parse has accepted. Null unless the root is an object with exactly one plainly written "data" array.
function dataRowSpans(text){
  const n=text.length;let i=0,spans=null;
  const blank=()=>{while(i<n){const c=text.charCodeAt(i);if(c===32||c===9||c===10||c===13)i++;else break;}};
  const string=()=>{for(i++;i<n;i++){const c=text.charCodeAt(i);if(c===92)i++;else if(c===34){i++;return;}}};
  const value=()=>{
    const c=text.charCodeAt(i);
    if(c===34){string();return;}
    if(c===123||c===91){
      let depth=0;
      while(i<n){
        const d=text.charCodeAt(i);
        if(d===34){string();continue;}
        if(d===123||d===91)depth++;
        else if(d===125||d===93){depth--;if(depth===0){i++;return;}}
        i++;
      }
      return;
    }
    while(i<n){const d=text.charCodeAt(i);if(d===44||d===93||d===125||d===32||d===9||d===10||d===13)break;i++;}
  };
  blank();if(text.charCodeAt(i)!==123)return null;i++;
  for(;;){
    blank();
    if(text.charCodeAt(i)===125)return spans;
    if(text.charCodeAt(i)!==34)return null;
    const keyStart=i;string();const key=text.slice(keyStart,i);
    blank();if(text.charCodeAt(i)!==58)return null;i++;blank();
    if(key==='"data"'){
      if(spans!==null||text.charCodeAt(i)!==91)return null;
      spans=[];i++;
      for(;;){
        blank();
        if(text.charCodeAt(i)===93){i++;break;}
        const start=i;value();if(i===start)return null;
        spans.push([start,i]);blank();
        if(text.charCodeAt(i)===44){i++;continue;}
        if(text.charCodeAt(i)===93){i++;break;}
        return null;
      }
    }else{
      const start=i;value();if(i===start)return null;
    }
    blank();
    if(text.charCodeAt(i)===44){i++;continue;}
    if(text.charCodeAt(i)===125)return spans;
    return null;
  }
}
function parseVendorJson(text,options){
  // Refuse numeric lexemes which JSON.parse would silently round.
  if(!hasUnsafeNumber(text)){try{return JSON.parse(text);}catch{throw Error('VENDOR_JSON_INVALID');}}
  insist(options&&options.unsafeRowsByCaller===true,'VENDOR_NUMBER_UNSAFE');
  // TASKNO03: when every such number sits inside single rows of "data", only those rows are unusable. They are
  // handed over marked with their source text and the caller sets them aside; their rounded values are never used.
  // An inexact number anywhere else (envelope, count) still refuses the whole response.
  let body;try{body=JSON.parse(text);}catch{throw Error('VENDOR_NUMBER_UNSAFE');}
  const spans=dataRowSpans(text);
  insist(spans!==null&&body&&typeof body==='object'&&Array.isArray(body.data)&&spans.length===body.data.length,'VENDOR_NUMBER_UNSAFE');
  let envelope='',position=0;
  for(const [start,end] of spans){envelope+=text.slice(position,start)+'null';position=end;}
  insist(!hasUnsafeNumber(envelope+text.slice(position)),'VENDOR_NUMBER_UNSAFE');
  spans.forEach(([start,end],index)=>{
    const source=text.slice(start,end);
    if(!hasUnsafeNumber(source))return;
    const row=body.data[index];
    insist(row&&typeof row==='object'&&!Array.isArray(row),'VENDOR_NUMBER_UNSAFE');
    Object.defineProperty(row,UNSAFE_ROW_SOURCE,{value:source});
  });
  return body;
}
// Bounded queries; source endpoints and headers are server-side configuration, never UI URLs.
async function queryPage(config,query){
  const allowWildcard=Boolean(config?.autoDiscover);
  validateConfig(config);validateQuery(query,config.metric,config.timezoneOffsetMinutes,{allowWildcardLine:allowWildcard});
  const base=new URL(config.baseUrl);insist(['http:','https:'].includes(base.protocol)&&!base.username&&!base.password,'VENDOR_URL_INVALID');
  const url=new URL(config.path,base);insist(url.origin===base.origin&&!url.hash,'VENDOR_URL_INVALID');
  if(config.method==='GET')url.search=new URLSearchParams(Object.entries(query).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)])).toString();
  const response=await fetch(url,{method:config.method,headers:{...config.headers,...(config.method==='POST'?{'Content-Type':'application/json'}:{})},body:config.method==='POST'?JSON.stringify(query):undefined,redirect:'error',signal:AbortSignal.timeout(config.timeoutMs||5000)});
  insist(response.ok,'VENDOR_HTTP_'+response.status);
  const reader=response.body.getReader();const chunks=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;insist(size<=4194304,'VENDOR_RESPONSE_TOO_LARGE');chunks.push(Buffer.from(value));}}finally{await reader.cancel();}
  const wildcard=allowWildcard&&(query.lineId===undefined||query.lineId==='');
  const text=Buffer.concat(chunks).toString('utf8');const body=parseVendorJson(text,{unsafeRowsByCaller:wildcard&&config.rowChecksByCaller===true});
  insist(body?.code===200&&body.success===true,'VENDOR_BUSINESS_FAILURE');
  insist(typeof body.msg==='string'&&typeof body.timestamp==='string'&&/^\d+$/.test(body.timestamp)&&Array.isArray(body.data)&&Number.isSafeInteger(body.count)&&body.count>=0,'VENDOR_ENVELOPE_INVALID');
  insist(body.data.length<=query.limit&&body.count>=body.data.length,'VENDOR_COUNT_INVALID');
  // TASKNO03: with rowChecksByCaller the caller checks each row itself and sets a malformed one aside,
  // so that one bad row cannot fail the whole page (and with it the whole device) on every poll.
  if(!(wildcard&&config.rowChecksByCaller))for(const row of body.data){
    if(wildcard)insist(row?.lineId===null||row?.lineId===undefined||(typeof row?.lineId==='string'&&row.lineId.length<=128),'VENDOR_LINE_INVALID');
    else insist(row?.lineId===query.lineId,'VENDOR_LINE_MISMATCH');
    if(config.metric==='WIRE_GAP')insist(row.dataType===query.dataType,'VENDOR_TYPE_MISMATCH');
  }
  return body;
}
async function queryAll(config,query,onPage){
  const seen=new Map();let total=null;
  for(let page=1;page<=10000;page++){
    const b=await queryPage(config,{...query,page});
    if(total===null)total=b.count;else insist(b.count===total,'VENDOR_RESULT_CHANGED_RETRY_WINDOW');
    // Validate the whole page before its consumer can persist any rows. A short
    // non-final offset page would otherwise skip an unknown range on the source.
    const remaining=total-seen.size;
    insist(b.data.length<=remaining,'VENDOR_COUNT_INVALID');
    insist(b.data.length===Math.min(query.limit,remaining),'VENDOR_PAGE_INCOMPLETE');
    b.data.forEach((row,i)=>{
      // A row without a usable id still counts for paging; the caller sets it aside (rowChecksByCaller).
      const named=typeof row?.id==='string';
      const key=config.rowChecksByCaller?(named&&row.id.length>0&&row.id.length<=128?row.id:'\u0000page'+page+':'+i):named?row.id:null;
      insist(key!==null&&!seen.has(key),'VENDOR_PAGE_DUPLICATE_ID');seen.set(key,true);
    });
    await onPage(b.data,b);
    if(seen.size===total)return seen.size;
  }
  throw Error('VENDOR_PAGE_LIMIT');
}
module.exports={queryPage,queryAll,parseVendorJson,unsafeRowSource};
