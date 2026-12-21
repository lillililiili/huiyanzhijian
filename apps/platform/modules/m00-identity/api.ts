import {randomBytes,randomUUID,scrypt as scryptCb,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import type {PoolClient} from 'pg';
import {pool,timestamp} from '../../infrastructure/db';
import {sha} from '../../infrastructure/canonical';
import {redact} from '../../infrastructure/admin-query';
import {ApiError,requireValue} from '../../infrastructure/errors';
const scrypt=promisify(scryptCb);
export type Actor={id:string;kind:'USER'|'DEVICE';factory:string;permissions:string[];devices:string[];environment:string|null;csrfHash?:string;sessionHash?:string};
export type Context={actor:Actor;requestId:string};
export async function passwordHash(password:string){const salt=randomBytes(16).toString('hex');const hash=await scrypt(password,salt,64) as Buffer;return salt+':'+hash.toString('hex');}
async function checkPassword(password:string,stored:string){const [salt,value]=stored.split(':');const hash=await scrypt(password,salt,64) as Buffer;const target=Buffer.from(value,'hex');return target.length===hash.length&&timingSafeEqual(target,hash);}
const COMMON_WORDS=['password','passw0rd','admin','qwerty','asdf','zxcv','abc123','abcd1234','welcome','letmein','iloveyou','huiyan','123456','111111','888888','666666','000000','1q2w3e','qazwsx','test'];
/** 密码规则：12～128位，含字母和数字，不含账号名，不能是常见弱密码或同一字符/连续字符反复。返回问题说明，合格返回空。 */
export function passwordProblem(value:unknown,login?:string|null):string{
 if(typeof value!=='string'||value.length<12||value.length>128||!/[a-zA-Z]/.test(value)||!/\d/.test(value))return '密码须12～128位，包含字母和数字';
 const lower=value.toLowerCase();
 if(login&&login.length>=3&&lower.includes(login.toLowerCase()))return '密码不能包含账号名';
 if(new Set(lower).size<5)return '密码太简单：用到的不同字符至少5个';
 if(/(.)\1{3,}/.test(lower))return '密码太简单：不能有同一字符连续4次';
 const core=lower.replace(/[^a-z]/g,'');
 if(COMMON_WORDS.some(w=>{const c=w.replace(/[^a-z]/g,'');return c.length>=4&&(core===c||core===c.repeat(2));})||(core.length<=2&&/^(\d)\1*$|^(?:0123456789|1234567890|9876543210)/.test(lower.replace(/[^0-9]/g,''))))return '密码太常见，容易被猜中';
 if(/(0123|1234|2345|3456|4567|5678|6789|abcd|bcde|qwer|asdf)/.test(lower)&&new Set(lower.replace(/[^a-z0-9]/g,'')).size<9)return '密码太简单：不要用连续的数字或字母';
 return '';
}
export function allow(actor:Actor,permission:string,kind?:Actor['kind']){if((kind&&actor.kind!==kind)||!actor.permissions.includes(permission))throw new ApiError(403,'ACCESS_DENIED','当前身份无此操作权限');}
export function deviceScope(actor:Actor,deviceId:string,environment?:string){allow(actor,'device:ingest','DEVICE');if(!actor.devices.includes(deviceId)||(environment!==undefined&&actor.environment!==environment))throw new ApiError(403,'SOURCE_NOT_ALLOWED','设备或来源环境超出凭据范围');}
export class IdentityApi{
 async audit(ctx:Context,action:string,resourceType:string,resourceId:string|null,details:unknown={},db=pool as PoolClient|typeof pool,result='SUCCESS'){
  await db.query('INSERT INTO m00.audit_event(id,factory_id,actor_type,actor_id,action,resource_type,resource_id,request_id,result,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[randomUUID(),ctx.actor.factory,ctx.actor.kind,ctx.actor.id,action,resourceType,resourceId,ctx.requestId,result,JSON.stringify(redact(details))]);
 }
 async login(username:string,password:string,requestId:string){
  const r=await pool.query('SELECT * FROM m00.app_user WHERE login_name=$1',[username]);const user=r.rows[0];
  const ok=user?await checkPassword(password,user.password_hash):await checkPassword(password,'0123456789abcdef0123456789abcdef:'+ '00'.repeat(64));
  if(!user||!ok||user.status!=='ACTIVE'){await pool.query("INSERT INTO m00.audit_event(id,actor_type,action,resource_type,request_id,result,details) VALUES($1,'ANONYMOUS','LOGIN','SESSION',$2,'FAILURE',$3)",[randomUUID(),requestId,JSON.stringify({reason:'AUTHENTICATION_FAILED'})]);throw new ApiError(401,'AUTH_REQUIRED','账号或密码不正确，或账号已停用');}
  const token=randomBytes(32).toString('base64url'),csrf=randomBytes(32).toString('base64url');
  await pool.query("INSERT INTO m00.user_session(token_hash,user_id,csrf_hash,expires_at) VALUES($1,$2,$3,now()+interval '8 hours')",[sha(token),user.id,sha(csrf)]);
  const actor=await this.person(token);await this.audit({actor,requestId},'LOGIN','SESSION',null);return {token,csrf,user:{id:user.id,username:user.login_name,name:user.display_name,permissions:actor.permissions,factory_id:actor.factory}};
 }
 async person(token:string):Promise<Actor>{
  const r=await pool.query("SELECT s.*,u.status FROM m00.user_session s JOIN m00.app_user u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.status='ACTIVE'",[sha(token)]);if(!r.rowCount)throw new ApiError(401,'AUTH_REQUIRED','请重新登录');
  const roles=await pool.query('SELECT ur.factory_id,r.permission_codes FROM m00.user_role ur JOIN m00.app_role r ON r.code=ur.role_code WHERE user_id=$1 ORDER BY ur.factory_id,ur.role_code',[r.rows[0].user_id]);if(!roles.rowCount)throw new ApiError(403,'ACCESS_DENIED','账号未分配工厂权限');
  const factory=roles.rows.some(x=>x.factory_id===r.rows[0].active_factory)?r.rows[0].active_factory:roles.rows[0].factory_id;
  return {kind:'USER',id:r.rows[0].user_id,factory,permissions:[...new Set<string>(roles.rows.filter(x=>x.factory_id===factory).flatMap(x=>x.permission_codes))],devices:[],environment:null,csrfHash:r.rows[0].csrf_hash,sessionHash:sha(token)};
 }
 async device(token:string):Promise<Actor>{const r=await pool.query('SELECT * FROM m00.access_credential WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()',[sha(token)]);if(!r.rowCount)throw new ApiError(401,'AUTH_EXPIRED','设备凭据缺失、过期或已撤销');const c=r.rows[0];return {kind:'DEVICE',id:c.id,factory:c.factory_id,permissions:c.scopes,devices:c.device_ids,environment:c.data_environment};}
 async profile(actor:Actor,db:Pick<PoolClient,'query'>=pool){const r=await db.query('SELECT login_name,display_name FROM m00.app_user WHERE id=$1',[actor.id]);return {id:actor.id,username:r.rows[0]?.login_name||actor.id,name:r.rows[0]?.display_name||actor.id,permissions:actor.permissions,factory_id:actor.factory};}
 async resolveActors(ids:Array<string|null|undefined>,db:Pick<PoolClient,'query'>=pool):Promise<Record<string,string>>{
  const unique=[...new Set(ids.map(x=>typeof x==='string'?x.trim():'').filter(Boolean))];
  const out:Record<string,string>={SYSTEM:'系统自动',U001:'质量管理员（admin）'};
  const lookup=unique.filter(x=>x!=='SYSTEM');if(!lookup.length)return out;
  const users=await db.query('SELECT id::text AS id,login_name,display_name FROM m00.app_user WHERE id::text=ANY($1::text[]) OR login_name=ANY($1::text[])',[lookup]);
  for(const u of users.rows){const label=u.display_name&&u.login_name?`${u.display_name}（${u.login_name}）`:(u.display_name||u.login_name);out[u.id]=label;if(u.login_name)out[u.login_name]=label;}
  const creds=await db.query('SELECT id::text AS id,device_ids FROM m00.access_credential WHERE id::text=ANY($1::text[])',[lookup]);
  for(const c of creds.rows)if(!out[c.id])out[c.id]=`设备凭据（${Array.isArray(c.device_ids)&&c.device_ids.length?c.device_ids.join('、'):c.id}）`;
  return out;
 }
 async changeOwnPassword(ctx:Context,current:unknown,next:unknown){
  requireValue(ctx.actor.kind==='USER','ACCESS_DENIED','需要人员身份',403);requireValue(typeof current==='string'&&current.length<=256&&typeof next==='string','VALIDATION_FAILED','请填写原密码和新密码');
  const r=await pool.query('SELECT login_name,password_hash FROM m00.app_user WHERE id=$1',[ctx.actor.id]);const user=r.rows[0];
  if(!user||!await checkPassword(current as string,user.password_hash)){await this.audit(ctx,'PASSWORD_CHANGE','USER',ctx.actor.id,{reason:'CURRENT_PASSWORD_WRONG'},pool,'FAILURE');throw new ApiError(400,'CURRENT_PASSWORD_WRONG','原密码不对');}
  const problem=passwordProblem(next,user.login_name);if(problem)throw new ApiError(400,'PASSWORD_POLICY',problem);
  requireValue(current!==next,'PASSWORD_POLICY','新密码不能和原密码一样');
  const client=await pool.connect();try{await client.query('BEGIN');
   await client.query('UPDATE m00.app_user SET password_hash=$2,version=version+1,updated_at=now() WHERE id=$1',[ctx.actor.id,await passwordHash(next as string)]);
   await client.query('UPDATE m00.user_session SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL AND token_hash<>$2',[ctx.actor.id,ctx.actor.sessionHash]);
   await this.audit(ctx,'PASSWORD_CHANGE','USER',ctx.actor.id,{credentials_changed:true},client);await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  return {changed:true};
 }
 async logout(ctx:Context){await pool.query('UPDATE m00.user_session SET revoked_at=now() WHERE token_hash=$1',[ctx.actor.sessionHash]);await this.audit(ctx,'LOGOUT','SESSION',null);return {logged_out:true};}
 async factories(actor:Actor){return (await pool.query('SELECT DISTINCT factory_id FROM m00.user_role WHERE user_id=$1',[actor.id])).rows.map(r=>r.factory_id);}
 async switchFactory(ctx:Context,factory:string){requireValue((await this.factories(ctx.actor)).includes(factory),'ACCESS_DENIED','未分配该工厂',403);await pool.query('UPDATE m00.user_session SET active_factory=$2 WHERE token_hash=$1 AND revoked_at IS NULL',[ctx.actor.sessionHash,factory]);await this.audit(ctx,'FACTORY_SWITCH','SESSION',null,{from:ctx.actor.factory,to:factory});return {factory_id:factory};}
 csrf(actor:Actor,value:string){requireValue(actor.csrfHash&&sha(value)===actor.csrfHash,'ACCESS_DENIED','CSRF校验失败',403);}
 async audits(actor:Actor,limit:number,after:string){allow(actor,'audit:read','USER');return (await pool.query(`SELECT id,factory_id,actor_type,actor_id,action,resource_type,resource_id,request_id,result,details,${timestamp('occurred_at')} AS occurred_at FROM m00.audit_event WHERE factory_id=$1 AND ($2='' OR id::text>$2) ORDER BY id LIMIT $3`,[actor.factory,after,limit])).rows.map(redact);}
}
