import {useEffect,useMemo,useState,useSyncExternalStore} from 'react';
import {AppShell} from '../../web/src/app/shell/AppShell';
import {LoginPage} from '../../web/src/app/shell/LoginPage';
import {currentHash,parseHash,subscribeHash,navigate} from '../../web/src/app/hashRoute';
import {ApiClient,ApiError,Commands,type Person} from '../../web/src/shared/api';
import {useRead} from '../../web/src/shared/useRead';
import {AdminPreferences} from '../../web/src/shared/preferences';
import {useSessionWatch} from '../../web/src/shared/useSessionWatch';
import {Note} from '../../web/src/ui/Note';
import {ToastViewport,toast} from '../../web/src/ui/Toast';
import {EdgeSyncSettings} from './EdgeSyncSettings';
import {isDualGaugeEnabled} from '../../web/src/shared/metricScope';
import {labelSecond} from '../../web/src/live/displayTime';
import {PageTitle} from '../../web/src/ui/PageTitle';
import {AdminUsers,AdminSettings,AdminEvents} from './AdminPages';

export function AdminApp(){
  const api=useMemo(()=>{const client=new ApiClient();client.guardSession=true;return client;},[]);
  const commands=useMemo(()=>new Commands(api),[api]);
  const hash=useSyncExternalStore(subscribeHash,currentHash,()=> '#settings');
  const parsed=useMemo(()=>parseHash(hash),[hash]);
  const [user,setUser]=useState<Person|null>(null),[checking,setChecking]=useState(true),[error,setError]=useState(''),[tick,setTick]=useState(0);
  const [nowLabel,setNowLabel]=useState(()=>labelSecond(new Date().toISOString()));
  const settings=useRead<any>(api,user?'/admin/settings':null,tick+':'+user?.id);
  api.onExpired=()=>{setUser(null);api.csrf='';};
  useSessionWatch(api,Boolean(user),()=>setTick(n=>n+1));
  useEffect(()=>{let active=true;api.request<{user:Person;csrf_token:string}>('/auth/me').then(r=>{if(active)setUser(r.user);}).catch(e=>{if(active&&(!(e instanceof ApiError)||e.status!==401))setError(e.message);}).finally(()=>{if(active)setChecking(false);});return()=>{active=false;};},[api]);
  useEffect(()=>{const changed=()=>setTick(n=>n+1);window.addEventListener('huiyan-settings-changed',changed);return()=>window.removeEventListener('huiyan-settings-changed',changed);},[]);
  useEffect(()=>{const timer=window.setInterval(()=>setNowLabel(labelSecond(new Date().toISOString())),1000);return()=>window.clearInterval(timer);},[]);
  useEffect(()=>{document.title='慧眼智检 · 管理后台';},[]);
  if(checking)return <div className="shell-proof">加载中…</div>;
  if(!user)return <><LoginPage applicationName="管理后台" authenticate={async(username,password)=>{const r=await api.request<{user:Person;csrf_token:string}>('/auth/login',{username,password});setUser(r.user);setError('');if(parsed.route==='login')navigate('settings');}}/>{error&&<Note>{error}</Note>}<ToastViewport/></>;
  const can=(p:string)=>user.permissions.includes(p);
  const allowedRoutes=[...(can('users:manage')?['users']:[]),...(can('audit:read')||can('logs:read')?['audit']:[]),'settings',...(isDualGaugeEnabled()&&(can('settings:write')||can('users:manage'))?['initialization']:[])];
  const adminNav=[...(can('users:manage')?['users']:[]),...(can('audit:read')?['audit']:[]),...(can('logs:read')?['audit?view=logs']:[]),...(isDualGaugeEnabled()&&(can('settings:write')||can('users:manage'))?['initialization']:[]),'settings'];
  const route=allowedRoutes.includes(parsed.route)?parsed.route:'settings';
  const session={...user,role:user.permissions.includes('users:manage')?'admin' as const:user.permissions.includes('task:write')?'quality' as const:'viewer' as const};
  const props={api,commands,user,params:parsed.params};
  const platformTitle=settings.value?.platform?.platform_name?`${settings.value.platform.platform_name} · 管理后台`:'管理后台';
  return <><AppShell application="admin" adminRoutes={adminNav} session={session} parsed={{...parsed,route}} state={{alarms:[],settings:{platformName:platformTitle,demoTime:nowLabel,organization:settings.value?.platform?.organization_name}}} connectionLabel={settings.error?'管理后台读取异常':'管理后台运行正常'} alarmsAvailable={false} onChangePassword={async(current,next)=>{await api.request('/auth/password',{current_password:current,new_password:next});toast('密码已改好。其他电脑上的登录已退出。');}} onLogout={async()=>{try{await api.request('/auth/logout',{});api.onExpired();navigate('login');}catch(e){setError((e as Error).message);}}}>
    {error&&<Note><span role="alert">{error}</span></Note>}
    <AdminPreferences.Provider value={{pageSize:settings.value?.personal?.page_size||settings.value?.platform?.default_page_size||20,density:settings.value?.personal?.density||'comfortable'}}><div className={settings.value?.personal?.density==='compact'?'live-page-content admin-compact':'live-page-content'} key={parsed.raw}>{route==='users'?<AdminUsers {...props}/>:route==='audit'?<AdminEvents {...props}/>:route==='initialization'?<><PageTitle title="初始化配置" subtitle="保存后自动推送到边缘设备"/><EdgeSyncSettings {...props}/></>:<AdminSettings {...props}/>}</div></AdminPreferences.Provider>
  </AppShell><ToastViewport/></>;
}
