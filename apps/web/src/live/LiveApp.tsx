import {startVisiblePolling,watchesTask} from '../shared/refreshPolicy';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppShell } from "../app/shell/AppShell";
import { LoginPage } from "../app/shell/LoginPage";
import { businessDocumentTitle, currentHash, navigate, parseHash, subscribeHash } from "../app/hashRoute";
import { Note } from "../ui/Note";
import { Button } from "../ui/Button";
import { ToastViewport, toast } from "../ui/Toast";
import { ApiClient, ApiError, Commands, emptyWorkspace, labelSecond, type Person, type Workspace, type Catalog, type Task, type WorkOrder, type Spool, type DeviceStatus } from "./api";
import './ux02.css';
import { LivePages } from "./LivePages";
import {AdminPreferences} from '../shared/preferences';
import {filterWorkspaceByMetrics,isMetricEnabled,isWireGapOnlyMode} from '../shared/metricScope';
import {useRead} from '../shared/useRead';
import {useSessionWatch} from '../shared/useSessionWatch';
import {AdminRedirect} from '../shared/AdminRedirect';

// 兼容旧的超限明细书签。历史页的盘号参数名与旧报警页不同。
export function businessRedirect({route,params}:ReturnType<typeof parseHash>){
  if (!isWireGapOnlyMode()) return "";
  if (route==="connections") return "devices";
  if (route!=="alarms" || params.get("tab")!=="raw_fails") return "";
  const next=new URLSearchParams({quality:"FAIL"});
  for(const key of ["task_id","metric_code","device_id","from","to","limit","spool_id"]){
    const value=params.get(key);
    if(value)next.set(key==="spool_id"?"spool":key,value);
  }
  if(!next.has("from")&&!next.has("to"))next.set("watch","1");
  next.set("return_to","alarms");
  return "history?"+next;
}

export function LiveApp() {
  const api = useMemo(() => {const client=new ApiClient();client.guardSession=true;return client;}, []);
  const commands = useMemo(() => new Commands(api), [api]);
  const hash = useSyncExternalStore(subscribeHash, currentHash, () => "#login");
  const requested = useMemo(() => parseHash(hash), [hash]);
  const redirect = businessRedirect(requested);
  const parsed = redirect ? parseHash(redirect) : requested;
  useEffect(() => {
    if (redirect) window.location.replace("#"+redirect);
  }, [redirect]);
  const [user, setUser] = useState<Person | null>(null);
  const [checking, setChecking] = useState(true);
  const [data, setData] = useState<Workspace>(emptyWorkspace);
  const [workspaceStatus,setWorkspaceStatus]=useState<"loading"|"ready"|"failed">("loading");
  const [connection,setConnection]=useState("正在读取平台状态");
  const [error, setError] = useState("");
  const [settingsTick,setSettingsTick]=useState(0);
  const [clockNow, setClockNow] = useState(() => labelSecond(new Date().toISOString()));
  const [openAlarmCount, setOpenAlarmCount] = useState(0);
  const alarmCountSeq = useRef(0);
  const settings=useRead<any>(api,user?'/admin/settings':null,settingsTick+':'+user?.id);
  useEffect(()=>{const changed=()=>setSettingsTick(n=>n+1);window.addEventListener('huiyan-settings-changed',changed);return()=>window.removeEventListener('huiyan-settings-changed',changed);},[]);
  useEffect(()=>{if(!user)return;return startVisiblePolling(()=>setClockNow(labelSecond(new Date().toISOString())),1000);},[user]);
  useEffect(()=>{
    if(!user||!user.permissions.includes("alarms:read")||!user.permissions.includes("data:read")){
      alarmCountSeq.current++;
      setOpenAlarmCount(0);
      return;
    }
    let alive=true;
    const fetchOpenCount=()=>{
      const seq=++alarmCountSeq.current;
      void api.request<{items?:{id:string;metric_code:string;handling_state?:string}[];summary?:{open?:number}}>("/alarms?limit=1")
        .then(res=>{
          if(!alive||seq!==alarmCountSeq.current)return;
          if(typeof res?.summary?.open==="number"){
            setOpenAlarmCount(res.summary.open);
          }else if(Array.isArray(res?.items)){
            setOpenAlarmCount(res.items.filter(a=>isMetricEnabled(a.metric_code)&&a.handling_state!=="REVIEWED").length);
          }
        })
        .catch(()=>{});
    };
    fetchOpenCount();
    window.addEventListener("huiyan-alarms-changed",fetchOpenCount);
    const stop=startVisiblePolling(fetchOpenCount,15000);
    return()=>{alive=false;window.removeEventListener("huiyan-alarms-changed",fetchOpenCount);stop();};
  },[api,user?.id,user?.factory_id,user?.permissions.join(","),parsed.raw]);
  const generation = useRef(0), loading = useRef(false);
  const target = useRef(parsed.route === "login" ? "monitor" : parsed.raw);
  const clear = useCallback(() => { generation.current++; alarmCountSeq.current++; setOpenAlarmCount(0); setUser(null); setData(emptyWorkspace); setWorkspaceStatus("loading"); api.csrf = ""; }, [api]);
  api.onExpired = clear;
  useSessionWatch(api,Boolean(user),()=>{});
  const isMonitor=parsed.route==="monitor"||parsed.route==="dashboard";
  const listOnly=["login","connections","users","settings","audit","workorders","monitor","dashboard","devices","metrics","recipes","specs"].includes(parsed.route)||(parsed.route==='trace'&&!parsed.params.get('spool'))||(parsed.route==='tasks'&&!parsed.params.get('plan')&&parsed.params.get('view')!=='auto')||(parsed.route==='detection'&&!parsed.params.get('task'));
  const refresh = useCallback(async (forceWorkspace=false):Promise<void> => {
    if (loading.current) { if(forceWorkspace){await new Promise(r=>setTimeout(r,100));return refresh(true);} return; }
    loading.current = true; const gen = generation.current;
    const needFullWorkspace = !listOnly || forceWorkspace;
    const needTasks = needFullWorkspace || isMonitor;
    try {
      const [catalog, tasks, spools, orders, devices, health] = await Promise.all([
        api.request<Catalog>("/catalog"), needTasks?api.all<Task>("/tasks"):Promise.resolve(null), needFullWorkspace?api.all<Spool>("/spools"):Promise.resolve(null), needFullWorkspace?api.all<WorkOrder>("/work-orders"):Promise.resolve(null), api.request<DeviceStatus[]>("/device-status"),api.request<{database:string;ovality_timeseries?:string;analysis_worker:{healthy:boolean}}>("/health/ready")
      ]);
      if (gen === generation.current) { if(tasks && (!needFullWorkspace || (spools && orders)))setWorkspaceStatus("ready"); setData(previous=>filterWorkspaceByMetrics({catalog,tasks:tasks||previous.tasks,spools:spools||previous.spools,orders:orders||previous.orders,devices})); setError("");setConnection(isMetricEnabled("OVALITY")&&health.ovality_timeseries==="DOWN"?"不圆度历史存储异常 · 其他服务状态见监控":health.database==="UP"&&health.analysis_worker.healthy?"平台运行正常":"平台部分服务异常"); }
    } catch (e) { if (gen === generation.current) {setError(e instanceof Error ? e.message : "刷新失败");setWorkspaceStatus(s=>s==="ready"?s:"failed");} if(forceWorkspace)throw e; }
    finally { loading.current = false; }
  }, [api,listOnly,isMonitor]);
  useEffect(() => {
    let disposed = false;
    api.request<{user: Person; csrf_token: string}>("/auth/me").then(result => { if (!disposed) { api.csrf = result.csrf_token; setUser(result.user); } }).catch(e => { if (!disposed && (!(e instanceof ApiError) || e.status !== 401)) setError(e.message); }).finally(() => { if (!disposed) setChecking(false); });
    return () => { disposed = true; };
  }, [api]);
  useEffect(() => { if (user && parsed.route !== "login") void refresh(); }, [user, refresh, parsed.route, parsed.raw]);
  const selectedId=parsed.route==='task'?parsed.params.get('id'):parsed.route==='detection'?parsed.params.get('task'):null;
  const selectedState=data.tasks.find(t=>t.id===selectedId)?.state;
  useEffect(()=>{
    if(!user)return;
    if(selectedId&&watchesTask(selectedState)){
      let active=true;
      const stop=startVisiblePolling(async()=>{try{const t=await api.request<Task>('/tasks/'+encodeURIComponent(selectedId));if(active)setData(old=>({...old,tasks:old.tasks.map(v=>v.id===t.id?t:v)}));}catch(e){if(active)setError(e instanceof Error?e.message:'任务状态读取失败');}},5000);
      return()=>{active=false;stop();};
    }
    if(isMonitor)return startVisiblePolling(()=>refresh(),5000);
  },[api,user,isMonitor,selectedId,selectedState,refresh]);
  useEffect(() => { document.title = businessDocumentTitle(parsed.route); if (user && parsed.route === "login") navigate(target.current); }, [parsed.route, user]);
  if (['users','audit','settings'].includes(parsed.route)) return <AdminRedirect route={parsed.route} params={parsed.params}/>;
  if (checking) return <div className="shell-proof"><h1>慧眼智检</h1><p>正在验证平台会话…</p></div>;
  if (!user) return <><LoginPage authenticate={async (username, password) => {
    const result = await api.request<{user: Person; csrf_token: string}>("/auth/login", { username, password });
    generation.current++; api.csrf = result.csrf_token; setUser(result.user); setError(""); navigate(target.current);
  }} />{error && <Note>{error}</Note>}<ToastViewport /></>;
  const session = { ...user, role: user.permissions.includes("audit:read") ? "admin" as const : user.permissions.includes("task:write") ? "quality" as const : "viewer" as const };
  return <><AppShell application="business" session={session} state={{ settings: { platformName: settings.value?.platform?.platform_name||"线缆质量管控平台", organization: settings.value?.platform?.organization_name||undefined, demoTime: clockNow } }} parsed={parsed} connectionLabel={error?"平台刷新失败 · 显示上次数据":connection} alarmsAvailable={true} openAlarmCount={openAlarmCount} onChangePassword={async(current,next)=>{await api.request('/auth/password',{current_password:current,new_password:next});toast('密码已改好。其他电脑上的登录已退出。');}} onLogout={async () => {
    try { await api.request("/auth/logout", {}); clear(); navigate("login"); }
    catch (e) { setError(e instanceof Error ? e.message : "退出失败，请重试"); }
  }}>
    {error && <Note><span role="alert">刷新失败，当前显示上次数据：{error}</span> <Button onClick={() => void refresh()}>重试</Button></Note>}
    {settings.error&&<Note>显示偏好读取失败，暂用默认显示：{settings.error}</Note>}
    <AdminPreferences.Provider value={{pageSize:settings.value?.personal?.page_size||settings.value?.platform?.default_page_size||20,density:settings.value?.personal?.density||'comfortable'}}><div className={settings.value?.personal?.density==='compact'?'live-page-content admin-compact':'live-page-content'}><LivePages workspaceStatus={workspaceStatus} key={parsed.raw} route={parsed.route} params={parsed.params} api={api} commands={commands} user={user} data={data} refresh={refresh} prepareForms={()=>refresh(true)} /></div></AdminPreferences.Provider>
  </AppShell><ToastViewport /></>;
}

