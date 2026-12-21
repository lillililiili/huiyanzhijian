/** Share a control-plane budget, but do not make independent authorized devices
 * compete for the same ingestion/heartbeat budget. Unknown IDs never open a bucket. */
export function deviceRateBucket(credential:string,allowed:string[],path:string,body:any):string{
 const scoped=path.match(/^\/api\/v1\/devices\/([^/]+)(?:\/|$)/)?.[1];
 const ids=Array.isArray(body?.records)?[...new Set(body.records.map((r:any)=>r?.device_id))]:[];
 const candidate=scoped??body?.device_id??(ids.length===1?ids[0]:null);
 return 'device:'+credential+':'+(typeof candidate==='string'&&allowed.includes(candidate)?candidate:'control');
}

// Three fixed budgets per IP. Never put the caller's token, device ID or
// arbitrary query values in a pre-authentication rate key.
export function ipRateBucket(ip:string,method:string,path:string,exportFlag:unknown,deviceRequest:boolean){
 const channel=deviceRequest?'device':
  method==='GET'&&path==='/api/v1/measurements'&&exportFlag==='1'?'export':'interactive';
 return 'ip:'+channel+':'+ip;
}

/** FT01: behind the bundled nginx every request comes from the proxy. Use the address the proxy saw
 * (X-Real-IP) only when the direct peer is a trusted proxy: loopback by default, or any private
 * address when TRUSTED_PROXY=private (docker network). Otherwise the direct peer is the client. */
export function clientAddress(peer:string|undefined,realIp:unknown,trusted=process.env.TRUSTED_PROXY||'loopback'):string{
 const direct=(peer||'unknown').replace(/^::ffff:/,'');
 const forwarded=typeof realIp==='string'?realIp.trim():'';
 if(!forwarded||!/^[0-9a-fA-F:.]{2,45}$/.test(forwarded))return direct;
 const loopback=direct==='127.0.0.1'||direct==='::1';
 const privateNet=/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:)/i.test(direct);
 return loopback||(trusted==='private'&&privateNet)?forwarded.replace(/^::ffff:/,''):direct;
}
/** True when the TCP peer is the reverse proxy we trust (loopback, or a private address with TRUSTED_PROXY=private). */
export function fromTrustedProxy(peer:string|undefined,trusted=process.env.TRUSTED_PROXY||'loopback'){const direct=(peer||'').replace(/^::ffff:/,'');return direct==='127.0.0.1'||direct==='::1'||(trusted==='private'&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:)/i.test(direct));}
/** Pre-authentication budget per address. Each signed-in browser gets its own budget, and one account (a shared
 * login used on several office PCs) a larger one, so colleagues sharing an account do not lock each other out. */
export const LIMITS={ipInteractive:3000,sessionInteractive:600,accountInteractive:3000,loginPerAddress:60,loginFailuresPerAccount:10,loginFailureWindowMs:15*60000};
