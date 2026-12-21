import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {vendorContract,externalVendorGapQuery} from './vendor-http';
import {ModelError} from './cable-model';

const {dateText}=vendorContract;

export type DrillCheckStatus='PASS'|'FAIL'|'UNVERIFIED';

export interface DrillCheckItem {
 index:number;
 status:DrillCheckStatus;
 title:string;
 detail:string;
}

export interface DrillGapPill {
 label:string;
 valueText:string;
 tone:'ok'|'fail'|'warn';
}

export interface DrillAct {
 actNo:number;
 timeLabel:string;
 title:string;
 tag:string;
 tone:'red'|'blue'|'amber'|'green';
 lines:string[];
 pills?:DrillGapPill[];
}

export interface DrillResult {
 run_id:string;
 scenario_id:string;
 scenario_title:string;
 subtitle:string;
 started_at:string;
 finished_at:string;
 total_emitted_records:number;
 total_frames:number;
 overall_status:'PASS'|'FAIL'|'UNVERIFIED';
 pass_count:number;
 total_checks:number;
 acts:DrillAct[];
 checks:DrillCheckItem[];
 links:{
  primary_url:string;
  primary_label:string;
  secondary_url?:string;
  secondary_label?:string;
 };
 raw_debug:{
  line_ids:string[];
  vendor_samples:any[];
  collector_summaries:any[];
  platform_inspect:any;
 };
}

export interface DrillCardSpec {
 id:string;
 badge:string;
 badge_tone:'blue'|'red'|'amber'|'purple'|'slate'|'green';
 icon:string;
 title:string;
 story:string;
 options:Array<{
  key:string;
  label:string;
  type:'boolean'|'select'|'number';
  defaultValue:any;
  choices?:Array<{value:string;label:string}>;
  min?:number;
  max?:number;
 }>;
}

export const DRILL_CARDS:DrillCardSpec[]=[
 {
  id:'rush_insert',
  badge:'最常发生',
  badge_tone:'blue',
  icon:'🏭',
  title:'生产中途插了个急单',
  story:'甲线盘做到一半先停下，插做急单乙线盘；做完再把甲线盘吊回来接着做完。看会不会串单、漏照片。',
  options:[
   {key:'delay_photo',label:'吊回生产时故意让超限照片慢半拍（先报 404 再生成）',type:'boolean',defaultValue:true},
   {key:'reset_meter_on_resume',label:'甲线盘吊回重新上机时计米器归零',type:'boolean',defaultValue:true},
   {key:'out_of_order_network',label:'叠加“断网乱序补传”一起测',type:'boolean',defaultValue:false},
  ],
 },
 {
  id:'stationary_camera',
  badge:'极易拉爆统计',
  badge_tone:'red',
  icon:'📷',
  title:'车停了，相机还在一直拍',
  story:'停机接头线根本没动，相机在铜丝开缝处原地连拍多帧。看会不会刷出多条重复报警、主系统有没有停车提醒。',
  options:[
   {key:'repeat_frames',label:'停机原地连续抓拍次数',type:'number',defaultValue:6,min:3,max:20},
   {key:'park_seat_m',label:'停车发生米数位置（米）',type:'number',defaultValue:120,min:5,max:2000},
   {key:'park_on_defect',label:'停在超限开缝处（关闭则停在正常处）',type:'boolean',defaultValue:true},
  ],
 },
 {
  id:'three_spools_one_order',
  badge:'大单常见',
  badge_tone:'amber',
  icon:'🧵',
  title:'一张单子分了三盘收线',
  story:'大订单连换 3 个收线盘，工人在屏幕上没改单号，只按了计米清零。看三盘同位置的超限会不会混成一条报警。',
  options:[
   {key:'spool_count',label:'连续分盘数量',type:'select',defaultValue:'3',choices:[{value:'2',label:'分 2 盘收线'},{value:'3',label:'分 3 盘收线'}]},
   {key:'defect_each_spool',label:'每盘都在相同米数（18 米处）出现 1 处超限',type:'boolean',defaultValue:true},
  ],
 },
 {
  id:'order_typo_or_blank',
  badge:'工人手误',
  badge_tone:'amber',
  icon:'📝',
  title:'工人忘填 / 输错了单号',
  story:'开机忘了填单号（或设备重启变回默认“1”）就跑了一段；或者手抖输错一位数字跑完需要改回正确单号。',
  options:[
   {
    key:'mistake_mode',
    label:'选择工人手误类型',
    type:'select',
    defaultValue:'blank_then_fill',
    choices:[
     {value:'blank_then_fill',label:'开机忘填单号空跑 → 补填单号自动追回'},
     {value:'default_one_then_fill',label:'设备重启恢复默认“1” → 拦截不建废单，补填后追回'},
     {value:'typo_then_correct',label:'手抖输错单号跑完 → 更正单号后自动归入正确报告'},
    ],
   },
  ],
 },
 {
  id:'wire_break_or_void',
  badge:'现场返工',
  badge_tone:'purple',
  icon:'🛠️',
  title:'断丝倒车退线 / 剥掉重做',
  story:'早上穿线试车跑出一轮废数据需标记作废；正式盘跑到 150 米断丝倒车退回 138 米重绕。看作废轮会不会混进报告。',
  options:[
   {key:'include_void_trial',label:'先跑一轮早班试车废线并标记作废',type:'boolean',defaultValue:true},
   {key:'rollback_to_m',label:'150 米断丝后倒车退回米数',type:'number',defaultValue:138,min:10,max:148},
  ],
 },
 {
  id:'threshold_neg_unconnected',
  badge:'设备异常',
  badge_tone:'red',
  icon:'⚙️',
  title:'中途改标准 / 报负数坏值',
  story:'按厂家真机 1 帧 10 处缝隙上报，夹杂铜带反光 -0.5 毫米负数、漏传标准间隙、中途改标准或未接计米器米数恒为 0。',
  options:[
   {
    key:'meter_mode',
    label:'计米器接入模式（参照厂家真机现状）',
    type:'select',
    defaultValue:'unconnected_zero',
    choices:[
     {value:'unconnected_zero',label:'真机未接计米器模式（米数速度恒传 0）'},
     {value:'connected_moving',label:'已接计米器模式（正常递增米数）'},
    ],
   },
   {key:'gaps_per_frame',label:'单张照片同时输出缝隙条数',type:'select',defaultValue:'10',choices:[{value:'10',label:'1 帧 10 处缝隙（厂家真机标准）'},{value:'4',label:'1 帧 4 处缝隙（快速精简）'}]},
  ],
 },
 {
  id:'network_outage_fast_clock',
  badge:'网络与断电',
  badge_tone:'slate',
  icon:'🔌',
  title:'车间断网 / 断电 / 电脑快钟',
  story:'网线断了期间先收到前后超限、后补来中间合格记录（验证未结案报警自动拆分）；以及机台电脑时间快了暂存回放。',
  options:[
   {key:'test_fast_clock',label:'同时模拟机台电脑时间快了 6 秒（超 5 秒容差）自动暂存回放',type:'boolean',defaultValue:true},
  ],
 },
 {
  id:'misdisabled_and_post_report',
  badge:'管理防呆',
  badge_tone:'red',
  icon:'📄',
  title:'误停用设备 / 报告后补来超限',
  story:'质检员刚生成归档报告，后台又误把设备点成停用，期间产出的超限记录在恢复启用后自动补齐，并在旧报告上醒目提醒重出。',
  options:[
   {key:'simulate_misdisable',label:'模拟中途后台误点“停用设备”再恢复启用',type:'boolean',defaultValue:true},
   {key:'late_pic_path',label:'补来的超限记录先无照片路径、随后后补路径追回照片',type:'boolean',defaultValue:true},
  ],
 },
];

export const FULL_68_CATALOG=[
 {
  stage:'① 工人录单、换单、插单',
  count:10,
  drill_id:'rush_insert',
  items:[
   '做一半插急单，做完再吊回来接着做','一张 3000 米大单分 3 个线盘收线（单号没改）','开机忘填单号空跑','设备重启变回默认固定产线号“1”','换盘忘改单号串单',
   '单号手抖输错一位数字','两单同一秒极速切换','同一秒内 A → B → A 往返切单','单号大小写混输（如 sim-01 与 SIM-01）','停机超空闲阈值自动收单后同秒复产',
  ],
 },
 {
  stage:'② 开停机、试车与断丝返工',
  count:10,
  drill_id:'stationary_camera',
  items:[
   '车停了 5 分钟接头，相机没关原地连拍','停在铜丝开缝处连拍不刷爆报警','停在合格处连拍不虚增分母（报告走线去重）','早上穿线调焦试车跑出废数据标记作废','作废轮次一键恢复计入',
   '断丝倒车退回 12 米剥掉坏铜丝重绕','整盘剥掉重做（旧轮作废、新轮计入）','换盘点动低速微调','超空闲窗口自动收单','跨班次接续同一任务单',
  ],
 },
 {
  stage:'③ 计米轮与车速意外',
  count:8,
  drill_id:'three_spools_one_order',
  items:[
   '真机现状未接计米器（米数与车速恒传 0）','未接计米器跨时段超限不乱合成同一条报警','跑到半途误碰清零键，米数突然变回 0 米','换了新收线盘只按计米清零未改单号',
   '计米器断线未上报米数（null）','断丝倒车米数回退分段','车速为 0 原地重拍识别','乱序补传点自动归入对应历史计米段',
  ],
 },
 {
  stage:'④ 相机镜头与标准值意外',
  count:10,
  drill_id:'threshold_neg_unconnected',
  items:[
   '真机拍 1 张照片同时返回 8～10 条缝隙记录','同一帧多处超限夹杂合格缝只算 1 次报警','同一帧部分缝缺标准不误关报警','铜带强反光报出 -0.5 毫米负数判无效（绝不判 0 合格）','传感器空料缺测（null）',
   '单条记录设备漏传标准间隙（processWidth 为空不借旧任务上限）','生产中途修改设备标准间隙（3.0 → 2.5）','实测值恰好等于标准上限（≤ 3.00 毫米精确十进制合格）','节距（PITCH）记录混入时不干扰间隙采集','超长小数位不丢精度判定',
  ],
 },
 {
  stage:'⑤ 异常现场照片慢、丢、坏',
  count:7,
  drill_id:'rush_insert',
  items:[
   '数值先到了，照片晚几秒才写完硬盘（首次拉取 404 自动指数退避重拉）','首轮上报没给照片路径，几秒后设备回填 buildPicPath 自动补拉','返回 0 字节空图片文件自动重试','非图片错误响应拦截不入库',
   '合格记录不浪费带宽拉图','厂家外部 /mock/image 800×400 标准缺陷图直出','超过最大重试上限标记失败不死循环卡队列',
  ],
 },
 {
  stage:'⑥ 断网、断电、电脑快钟与误停用',
  count:12,
  drill_id:'network_outage_fast_clock',
  items:[
   '网线断了期间先到首尾超限、后补中间合格帧（自动把未结案报警一拆二）','先到首尾超限、后补中间超限帧（自动把两条未结案报警合并为一）','已人工结案报警遇迟到帧保持历史冻结不篡改','机台电脑时间比服务器快（暂存 clock_wait 到点自动回放）',
   '机台快钟绝不把拉取游标推向未来导致漏采','后台管理员误把在产设备点成“停用”后又恢复启用（可重试暂拒 0 丢数）','模拟器或采集进程异常重启后自动恢复设备原启用状态','设备工控机重启后记录 ID 从 1 重新编号不误删旧暂存区','重复轮询同一时间窗幂等去重','厂家接口倒序翻页稳定采集','GET / POST 双方式与 X-Token 鉴权兼容','单批大页拉取游标防跳页',
  ],
 },
 {
  stage:'⑦ 质检消警、出报告与后悔药',
  count:11,
  drill_id:'misdisabled_and_post_report',
  items:[
   '报告刚归档生成完，断网积压的超限才补传上来（旧报告醒目提示追更）','插单吊回跑第 2 轮后，旧归档报告自动提示新增轮次','原报告内任务被事后作废或改单移出时旧报告提示重核','日报等按日报告绝不被次日新任务误触发重出提醒',
   '手抖输错单号跑完后点“更正单号”一键归入正确报告','试车废线点“作废”自动从新报告剔除且留底备查','已结案确认误报自动从质量报告剔除','单人一步看图四选一结案','并发结案版本校验防覆盖','4181 平时零测试按钮零干扰、出事才弹人话提醒','4182 数据接收记录一键筛选隔离/暂拒与已自动补传批次',
  ],
 },
 {
  stage:'★ 连环叠加意外（必测 6 大组合）',
  count:6,
  drill_id:'rush_insert',
  items:[
   '1. 中途插急单 + 吊回计米清零 + 超限照片晚存好 404 追回','2. 停车原地连拍 6 帧 + 计米清零 + 恢复开车','3. 一单分三盘收线 + 每盘同米数超限 + 独立报警分段',
   '4. 早班试车作废 + 正式盘断丝退线重绕 + 报告自动剔除作废轮','5. 1 帧 10 缝双超限 + 反光负数 + 漏传标准 + 未接计米器恒 0','6. 报告先归档 + 设备误停用暂存恢复 + 迟到照片路径后补 + 报告追更提醒',
  ],
 },
];

export interface DrillHost {
 readonly db:DatabaseSync;
 readonly apiUrl:string;
 readonly platformUrl:string;
 readonly deviceToken:string;
 hasActiveStream(deviceId:string):boolean;
 activeStreamLineId(deviceId:string):string;
 prepareForDrill(deviceId:string,allowStopStream?:boolean,confirmedStreamToken?:string|null):Promise<{wasCollectorPaused:boolean;streamActiveBlocked?:boolean;streamLine?:string;streamToken?:string}>;
 inspectManualBacklog?(deviceId:string):{ids:string[];lines:string[];taskIds?:string[]};
 beginFormalDrillGuard?(deviceId:string):void;
 restoreAfterDrill(wasCollectorPaused:boolean,protectGuard?:{deviceId:string;allowedIds:string[]}|null):void;
 pollDeviceNow(deviceId:string,opts?:{keepSession?:boolean;allowedRunningTaskIds?:string[]}):Promise<any>;
 getOdmCollector(deviceId:string):any;
 syncHandled(deviceId:string):void;
 bumpCount(deviceId:string,delta:number):void;
 nextWorkbenchSeq():number;
}

function sleep(ms:number){
 return new Promise(resolve=>setTimeout(resolve,ms));
}

function bjtClock(ms:number):string{
 const parts=new Intl.DateTimeFormat('zh-CN',{
  timeZone:'Asia/Shanghai',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,
 }).formatToParts(new Date(ms));
 const g=(t:string)=>parts.find(p=>p.type===t)?.value||'00';
 return `${g('hour')}:${g('minute')}:${g('second')}`;
}

export class ShopfloorDrillRunner {
 private activePromise:Promise<any>|null=null;
 private recoveryInitPromise:Promise<void>;
 private cancelRequested=false;
 private lastResult:DrillResult|null=null;
 private lastDrillTimelineEndMs=0;
 private suiteStatus:{
  running:boolean;
  cancelled:boolean;
  run_id:string;
  completed:number;
  total:number;
  current_title:string;
  results:DrillResult[];
  vendor_suite:{passed:number;total:number;ok:boolean}|null;
  started_at:string|null;
  finished_at:string|null;
 }={
  running:false,
  cancelled:false,
  run_id:'',
  completed:0,
  total:DRILL_CARDS.length,
  current_title:'',
  results:[],
  vendor_suite:null,
  started_at:null,
  finished_at:null,
 };

 constructor(private readonly host:DrillHost){
  this.host.db.exec(`
   CREATE TABLE IF NOT EXISTS sim_drill_seq(
    id INTEGER PRIMARY KEY CHECK(id=1),
    next_rid INTEGER NOT NULL DEFAULT 910000
   );
   INSERT INTO sim_drill_seq(id,next_rid) VALUES(1,910000) ON CONFLICT(id) DO NOTHING;
   CREATE TABLE IF NOT EXISTS sim_drill_recovery_journal_v2(
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    disabled_version TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    recovered_at TEXT
   );
   CREATE TABLE IF NOT EXISTS sim_drill_recovery_journal_v3(
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    pre_version TEXT NOT NULL,
    disabled_version TEXT,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    recovered_at TEXT
   );
  `);
  this.recoveryInitPromise=this.recoverPendingState().catch(()=>{});
 }

 getCatalog(){
  return {
   cards:DRILL_CARDS,
   full_68:FULL_68_CATALOG,
   vendor_facts:{
    endpoint:'/sys/copperStrip/getGapRealTimeData',
    field_count:25,
    multi_gap_example:'10001-0 ～ 10001-9（1 帧 10 处缝隙）',
   },
  };
 }

 getStatus(){
  return {
   busy:Boolean(this.activePromise),
   last_result:this.lastResult,
   suite:this.suiteStatus,
  };
 }

 requestCancel(){
  this.cancelRequested=true;
  return {cancel_requested:true};
 }

 async recoverPendingState(){
  const pendingV3=this.host.db.prepare("SELECT * FROM sim_drill_recovery_journal_v3 WHERE state IN ('INTENT','PENDING') ORDER BY created_at ASC").all() as any[];
  for(const row of pendingV3){
   try{
    await this.platformPost('/simulator/drill-action',{
     action:'set_device_enabled',
     device_id:row.device_id,
     enabled:true,
     ...(row.disabled_version?{expected_version:String(row.disabled_version)}:{}),
     operation_id:String(row.id),
     reason:'模拟器演练按停用版本与操作号安全恢复启用',
    });
    const check=await this.platformPost('/simulator/drill-inspect',{line_ids:[],device_id:row.device_id});
    if(check?.device?.enabled===true){
     this.host.db.prepare("UPDATE sim_drill_recovery_journal_v3 SET state='RECOVERED',recovered_at=? WHERE id=?").run(new Date().toISOString(),row.id);
    }
   }catch(err:any){
    if(err?.status===412||err?.status===409||err?.status===400||err?.code==='RESOURCE_VERSION_MISMATCH'){
     this.host.db.prepare("UPDATE sim_drill_recovery_journal_v3 SET state='ADMIN_OVERRIDDEN',recovered_at=? WHERE id=?").run(new Date().toISOString(),row.id);
    }
   }
  }
  // Legacy v2 rows lacked operation_id ownership proof; never attempt version-only re-enable that could override an admin disable.
  this.host.db.prepare("UPDATE sim_drill_recovery_journal_v2 SET state='LEGACY_UNOWNED_SKIPPED',recovered_at=? WHERE state='PENDING'").run(new Date().toISOString());
 }

 private allocRid():number{
  const row=this.host.db.prepare('SELECT next_rid FROM sim_drill_seq WHERE id=1').get() as any;
  const rid=Number(row?.next_rid||910000);
  this.host.db.prepare('UPDATE sim_drill_seq SET next_rid=? WHERE id=1').run(rid+1);
  return rid;
 }

 private makeDrillLineId(tag:string):string{
  const stamp=new Date().toISOString().slice(11,19).replace(/:/g,'');
  const rand=randomUUID().slice(0,4).toUpperCase();
  return `SIM-DRILL-${tag}-${stamp}-${rand}`;
 }

 private async platformPost(path:string,body:Record<string,unknown>):Promise<any>{
  const res=await fetch(`${this.host.apiUrl.replace(/\/+$/,'')}/api/v1${path}`,{
   method:'POST',
   headers:{
    'Content-Type':'application/json',
    Authorization:`Bearer ${this.host.deviceToken}`,
   },
   body:JSON.stringify(body),
   signal:AbortSignal.timeout(15000),
  });
  const json:any=await res.json().catch(()=>({}));
  if(!res.ok){
   throw new ModelError(res.status,json?.code||'PLATFORM_ERROR',json?.message||`主平台接口返回 HTTP ${res.status}`);
  }
  return json?.data;
 }

 private emitVendorFrame(params:{
  deviceId?:string;
  lineId:string;
  sampleMs:number;
  seatM:number|null;
  coreSpeed:number|null;
  processWidth:number|null;
  gaps:Array<number|null>;
  withPic?:boolean;
  omitPicPathInitially?:boolean;
  delay404Reads?:number;
  note?:string;
 }){
  const deviceId=params.deviceId||'HY-JX-01';
  const rid=this.allocRid();
  const timeText=dateText(params.sampleMs,480);
  const multi=params.gaps.length>1;
  const inserted:any[]=[];
  const primaryId=multi?`${rid}-0`:`${rid}`;
  const sharedPicPath=params.withPic&&!params.omitPicPathInitially
   ?`/sys/copperStrip/pic/${encodeURIComponent(primaryId)}.png`
   :'';

  if(params.withPic&&!params.omitPicPathInitially&&params.delay404Reads&&params.delay404Reads>0){
   this.host.db.prepare('INSERT OR REPLACE INTO vendor_pic_delay(record_id,remaining_404,updated_at) VALUES(?,?,?)').run(
    primaryId,
    params.delay404Reads,
    new Date().toISOString()
   );
  }

  for(let i=0;i<params.gaps.length;i++){
   const val=params.gaps[i];
   const recId=multi?`${rid}-${i}`:`${rid}`;
   const picPath=sharedPicPath;
   if(multi&&i>0&&params.withPic&&!params.omitPicPathInitially){
    // Ensure /sys/copperStrip/pic/<primaryId>.png resolves from primaryId row
   }
   const x1=120+i*58;
   const x2=val!==null&&val>0?Number((x1+val*12).toFixed(2)):x1+18;
   const wire:Record<string,unknown>={
    id:recId,
    workTableTeam:'甲班',
    customerNames:'车间演练客户',
    lineId:params.lineId,
    dataType:'GAP',
    voltageLevel:'35kV',
    processStandard:'JB/T-GAP',
    dataDate:timeText.slice(0,10),
    dataTime:timeText.slice(11),
    seat:params.seatM,
    processWidth:params.processWidth,
    buildWidth:val,
    createTime:timeText,
    buildPicPath:picPath,
    x1,
    y1:180,
    x2,
    y2:180,
    x0:Number(((x1+x2)/2).toFixed(2)),
    y0:180,
    horspace:val!==null&&val>=0?Number((val*12).toFixed(2)):null,
    toleranceTop:params.processWidth,
    toleranceBottom:0,
    dataCreateTime:String(params.sampleMs),
    coreSpeed:params.coreSpeed,
   };
   const context={
    source_mode:'WORKBENCH_POOL',
    metric:'WIRE_GAP',
    device_id:deviceId,
    lineId:params.lineId,
    drill_frame_rid:rid,
    drill_note:params.note||'',
   };
   const seq=this.host.nextWorkbenchSeq();
   const dataStatus=val===null||val<0?'INVALID':'VALID';
   this.host.db.prepare(
    'INSERT INTO vendor_http_sample(record_id,device_id,line_id,metric,sample_ms,wire_json,context_json) VALUES(?,?,?,?,?,?,?)'
   ).run(recId,deviceId,params.lineId,'WIRE_GAP',params.sampleMs,JSON.stringify(wire),JSON.stringify(context));
   this.host.db.prepare(
    `INSERT INTO sim_workbench_sample(
      record_id,seq,device_id,metric,line_id,selected_customer_line_id,sample_ms,
      value_text,unit,data_status,position_m,core_speed,has_pic,handled_in_collector,wire_json,extra_json,created_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`
   ).run(
    recId,
    seq,
    deviceId,
    'WIRE_GAP',
    params.lineId,
    params.lineId,
    params.sampleMs,
    val===null?null:String(val),
    'mm',
    dataStatus,
    params.seatM===null?null:String(params.seatM),
    params.coreSpeed===null?null:String(params.coreSpeed),
    picPath?1:0,
    JSON.stringify(wire),
    JSON.stringify({drill:true,note:params.note||''}),
    new Date().toISOString()
   );
   this.host.bumpCount(deviceId,1);
   inserted.push({record_id:recId,primary_pic_id:primaryId,wire});
  }
  return {rid,primaryId,inserted};
 }

 private patchVendorRecord(recordId:string,patch:{lineId?:string;buildPicPath?:string}){
  const row=this.host.db.prepare('SELECT device_id,sample_ms,wire_json,context_json FROM vendor_http_sample WHERE record_id=?').get(recordId) as any;
  if(!row)return;
  const wire=JSON.parse(row.wire_json);
  const ctx=JSON.parse(row.context_json||'{}');
  if(patch.lineId!==undefined){
   wire.lineId=patch.lineId;
   ctx.lineId=patch.lineId;
  }
  if(patch.buildPicPath!==undefined){
   wire.buildPicPath=patch.buildPicPath;
  }
  this.host.db.prepare('UPDATE vendor_http_sample SET line_id=?,wire_json=?,context_json=? WHERE record_id=?').run(
   String(wire.lineId||''),
   JSON.stringify(wire),
   JSON.stringify(ctx),
   recordId
  );
  this.host.db.prepare('UPDATE sim_workbench_sample SET line_id=?,has_pic=?,wire_json=?,handled_in_collector=0 WHERE record_id=?').run(
   String(wire.lineId||''),
   wire.buildPicPath?1:0,
   JSON.stringify(wire),
   recordId
  );
  const col=this.host.getOdmCollector(String(row.device_id||'HY-JX-01'));
  if(col&&Number.isFinite(Number(row.sample_ms))){
   const curWm=col.getMeta('watermark_ms');
   if(curWm!==null&&Number(curWm)>Number(row.sample_ms)){
    col.setMeta('watermark_ms',String(Math.max(0,Number(row.sample_ms)-1000)));
   }
  }
 }

 private async finishActiveDrillTaskOnDevice(deviceId='HY-JX-01',atMs?:number,extraTaskIds?:string[]){
  const collector=this.host.getOdmCollector(deviceId);
  if(!collector||typeof collector.finishActiveTask!=='function'){
   throw new ModelError(500,'COLLECTOR_FINISH_UNAVAILABLE','采集器收尾接口不可用');
  }
  const effectiveFinishMs=atMs!==undefined?Math.min(Date.now(),atMs):Date.now();
  const explicitIds=Array.isArray(extraTaskIds);
  const res=await collector.finishActiveTask({
   ...(explicitIds?{expectedTaskIds:extraTaskIds}:{onlyDrillPrefix:true}),
   finishedAt:effectiveFinishMs,
   reason:'车间意外演练轮次收尾',
  });
  if(atMs!==undefined||(Array.isArray(res?.ended_task_ids)&&res.ended_task_ids.length>0)){
   this.lastDrillTimelineEndMs=Math.max(this.lastDrillTimelineEndMs,effectiveFinishMs);
  }
  return res;
 }

 private async allocTimelineStartMs(spanMs:number):Promise<number>{
  const minStart=this.lastDrillTimelineEndMs>0?this.lastDrillTimelineEndMs+1000:Date.now()-240000;
  const maxAllowedStart=Date.now()-spanMs-400;
  if(minStart>maxAllowedStart){
   await sleep(minStart-maxAllowedStart+250);
  }
  const now=Date.now();
  const start=this.lastDrillTimelineEndMs>0
   ?Math.min(Math.max(this.lastDrillTimelineEndMs+1000,now-240000),now-spanMs-300)
   :(now-240000);
  this.lastDrillTimelineEndMs=Math.max(this.lastDrillTimelineEndMs,start+spanMs);
  return start;
 }

 private base4181Url():string{
  return (this.host.platformUrl||'http://127.0.0.1:4181').replace(/\/+$/,'');
 }

 private base4182Url():string{
  if(process.env.SIM_ADMIN_URL)return process.env.SIM_ADMIN_URL.replace(/\/+$/,'');
  return this.base4181Url().replace(':4181',':4182').replace(':4187',':4188');
 }

 vendorProtocolSelfCheck(){
  // Honest 10-item in-process self-check against externalVendorGapQuery (never inflating check count).
  const prevTok=process.env.SIM_VENDOR_X_TOKEN;
  try{
   delete process.env.SIM_VENDOR_X_TOKEN;
   const r1=externalVendorGapQuery(this.host.db,{page:1,limit:15,dataType:'GAP'},'http://127.0.0.1:4196');
   const r2=externalVendorGapQuery(this.host.db,{page:1,limit:5,dataType:'PITCH'},'http://127.0.0.1:4196');
   const missingType=externalVendorGapQuery(this.host.db,{page:1,limit:10},'http://127.0.0.1:4196');
   const overLimit=externalVendorGapQuery(this.host.db,{page:1,limit:5000,dataType:'GAP'},'http://127.0.0.1:4196');
   const badType=externalVendorGapQuery(this.host.db,{page:1,limit:5,dataType:'INVALID_TYPE'},'http://127.0.0.1:4196');
   const sample0=Array.isArray(r1.data)&&r1.data[0]?r1.data[0]:null;
   const caseUpper=sample0?externalVendorGapQuery(this.host.db,{page:1,limit:5,dataType:'GAP',lineId:String(sample0.lineId||'1').toUpperCase()},'http://127.0.0.1:4196'):null;
   const caseLower=sample0?externalVendorGapQuery(this.host.db,{page:1,limit:5,dataType:'GAP',lineId:String(sample0.lineId||'1').toLowerCase()},'http://127.0.0.1:4196'):null;
   process.env.SIM_VENDOR_X_TOKEN='drill-self-check-token';
   const unauth=externalVendorGapQuery(this.host.db,{page:1,limit:5,dataType:'GAP'},'http://127.0.0.1:4196','wrong-token');
   const authed=externalVendorGapQuery(this.host.db,{page:1,limit:5,dataType:'GAP'},'http://127.0.0.1:4196','drill-self-check-token');

   const checks=[
    r1.code===200&&r1.success===true,
    Boolean(sample0&&Object.keys(sample0).length===25),
    Boolean(Array.isArray(r1.data)&&r1.data.some((x:any)=>String(x.id||'').includes('-'))),
    Boolean(Array.isArray(r1.data)&&r1.data.length>=2&&Number(r1.data[0].dataCreateTime)>=Number(r1.data[1].dataCreateTime)),
    r2.code===200&&Array.isArray(r2.data),
    missingType.code===400,
    overLimit.code===200&&String(overLimit.msg||'').includes('超过上限'),
    badType.code===400,
    Boolean(caseUpper&&caseLower&&caseUpper.code===200&&caseLower.code===200&&caseUpper.count===caseLower.count),
    unauth.code===401&&authed.code===200,
   ];
   const passed=checks.filter(Boolean).length;
   return {passed,total:checks.length,ok:passed===checks.length};
  }finally{
   if(prevTok!==undefined)process.env.SIM_VENDOR_X_TOKEN=prevTok;
   else delete process.env.SIM_VENDOR_X_TOKEN;
  }
 }

 async runSingle(input:{scenario_id:string;options?:Record<string,any>;allow_finish_current?:boolean;confirm_task_ids?:string[];confirm_stream_token?:string;confirm_backlog_ids?:string[]}):Promise<any>{
  if(this.activePromise){
   throw new ModelError(409,'DRILL_BUSY','当前正在执行另一项车间意外演练，请稍候几秒完成后再试');
  }
  const card=DRILL_CARDS.find(c=>c.id===input?.scenario_id);
  if(!card)throw new ModelError(400,'UNKNOWN_SCENARIO','未找到指定的车间意外场景');
  this.cancelRequested=false;
  const strictAllow=input?.allow_finish_current===true;
  const confirmedTaskIds=strictAllow&&Array.isArray(input?.confirm_task_ids)?input.confirm_task_ids.filter((x:any)=>typeof x==='string').map(x=>x.trim()):[];
  const confirmedStreamToken=strictAllow&&typeof input?.confirm_stream_token==='string'&&input.confirm_stream_token.trim()?input.confirm_stream_token.trim():null;
  const confirmedBacklogIds=strictAllow&&Array.isArray(input?.confirm_backlog_ids)?input.confirm_backlog_ids.filter((x:any)=>typeof x==='string').map(x=>x.trim()):[];
  const runPromise=this.executeScenario(card,input.options||{},strictAllow,confirmedTaskIds,confirmedStreamToken,confirmedBacklogIds);
  this.activePromise=runPromise;
  try{
   const res=await runPromise;
   if(res&&res.run_id)this.lastResult=res;
   return res;
  }finally{
   this.activePromise=null;
  }
 }

 async runSuite(input:{allow_finish_current?:boolean;confirm_task_ids?:string[];confirm_stream_token?:string;confirm_backlog_ids?:string[]}={}):Promise<any>{
  if(this.activePromise){
   throw new ModelError(409,'DRILL_BUSY','当前正在执行演练，请稍候');
  }
  this.cancelRequested=false;
  const suiteId=`suite-${Date.now()}`;
  this.suiteStatus={
   running:true,
   cancelled:false,
   run_id:suiteId,
   completed:0,
   total:DRILL_CARDS.length,
   current_title:'正在检查设备状态与厂家协议同构…',
   results:[],
   vendor_suite:this.vendorProtocolSelfCheck(),
   started_at:new Date().toISOString(),
   finished_at:null,
  };
  const job=(async()=>{
   try{
    const strictAllow=input?.allow_finish_current===true;
    const suiteConfirmedTasks=strictAllow&&Array.isArray(input?.confirm_task_ids)?input.confirm_task_ids.filter((x:any)=>typeof x==='string').map(x=>x.trim()):[];
    const suiteStreamToken=strictAllow&&typeof input?.confirm_stream_token==='string'&&input.confirm_stream_token.trim()?input.confirm_stream_token.trim():null;
    const suiteBacklogIds=strictAllow&&Array.isArray(input?.confirm_backlog_ids)?input.confirm_backlog_ids.filter((x:any)=>typeof x==='string').map(x=>x.trim()):[];
    for(const card of DRILL_CARDS){
     if(this.cancelRequested){
      this.suiteStatus.cancelled=true;
      break;
     }
     this.suiteStatus.current_title=card.title;
     const defaults:Record<string,any>={};
     for(const opt of card.options)defaults[opt.key]=opt.defaultValue;
     const res=await this.executeScenario(card,defaults,strictAllow,suiteConfirmedTasks,suiteStreamToken,suiteBacklogIds);
     if(res?.status==='NEEDS_CONFIRM'){
      this.suiteStatus.running=false;
      return res;
     }
     this.suiteStatus.results.push(res);
     this.lastResult=res;
     this.suiteStatus.completed=this.suiteStatus.results.length;
    }
    this.suiteStatus.finished_at=new Date().toISOString();
    return {status:this.suiteStatus.cancelled?'CANCELLED':'COMPLETED',suite:this.suiteStatus};
   }finally{
    this.suiteStatus.running=false;
    this.suiteStatus.current_title='';
   }
  })();
  this.activePromise=job;
  try{
   return await job;
  }finally{
   this.activePromise=null;
  }
 }

 private async executeScenario(
  card:DrillCardSpec,
  rawOpts:Record<string,any>,
  allowFinishCurrent:boolean,
  confirmedTaskIds:string[]=[],
  confirmedStreamToken:string|null=null,
  confirmedBacklogIds:string[]=[],
 ):Promise<any>{
  const deviceId='HY-JX-01';
  await this.recoveryInitPromise;
  await this.recoverPendingState();

  const prep=await this.host.prepareForDrill(deviceId,allowFinishCurrent===true,confirmedStreamToken);
  if(prep.streamActiveBlocked){
   const streamLine=prep.streamLine||'连续发数';
   return {
    status:'NEEDS_CONFIRM',
    confirm_stream_token:prep.streamToken||'',
    confirm_task_ids:[],
    confirm_backlog_ids:[],
    running_task:{effective_task_order_no:streamLine},
    message:`当前手动工作台正在对“${streamLine}”连续产出模拟数据。为避免打断您的手动测试，请确认是否先停止连续发数并收尾该模拟任务，再开始演练？`,
   };
  }
  const {wasCollectorPaused}=prep;
  let exitGuardAllowedIds:string[]|null=allowFinishCurrent===true?[...confirmedTaskIds]:[];
  try{
   let preInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:[],device_id:deviceId});
   let latestTaskMs=Number(preInspect?.device?.latest_task_ms||0);
   if(latestTaskMs>0){
    this.lastDrillTimelineEndMs=Math.max(this.lastDrillTimelineEndMs,latestTaskMs);
   }
   const initiallyEnabled=preInspect?.device?.enabled!==false;
   if(!initiallyEnabled){
    throw new ModelError(409,'DEVICE_MANUALLY_DISABLED','当前铜丝间隙设备（HY-JX-01）已被管理员手动停用。请先在设备档案启用后再启动演练。');
   }
   const backlog=typeof this.host.inspectManualBacklog==='function'?this.host.inspectManualBacklog(deviceId):{ids:[],lines:[]};
   let runningTasks=(preInspect?.device?.running_tasks||[]) as any[];
   let nonDrillTasks=runningTasks.filter((t:any)=>{
    const code=String(t.effective_task_order_no||t.odm_line_id||'').trim().toUpperCase();
    return !code.startsWith('SIM-DRILL-');
   });
   const unconfirmedTasks=nonDrillTasks.length>0&&(allowFinishCurrent!==true||!nonDrillTasks.every((t:any)=>confirmedTaskIds.includes(String(t.id))));
   const unconfirmedBacklog=backlog.ids.length>0&&(allowFinishCurrent!==true||!backlog.ids.every((id:string)=>confirmedBacklogIds.includes(id)));
   if(unconfirmedTasks||unconfirmedBacklog){
    const activeNonDrill=nonDrillTasks[0];
    const lineSummary=activeNonDrill
     ?(activeNonDrill.effective_task_order_no||activeNonDrill.odm_line_id||activeNonDrill.task_code)
     :(backlog.lines.join('、')||'手动待采集数据');
    return {
     status:'NEEDS_CONFIRM',
     running_task:activeNonDrill||{effective_task_order_no:lineSummary},
     confirm_stream_token:confirmedStreamToken||'',
     confirm_task_ids:nonDrillTasks.map((t:any)=>String(t.id)),
     confirm_backlog_ids:backlog.ids,
     message:unconfirmedBacklog&&!activeNonDrill
      ?`当前手动工作台还有 ${backlog.ids.length} 条未上传模拟数据（${lineSummary}）。为防止与演练混在一起，请确认是否先将该批数据采集入库并收尾该模拟任务，再开始演练？`
      :`当前模拟设备上有一盘非演练任务“${lineSummary}”正在采集中${backlog.ids.length>0?`（另有 ${backlog.ids.length} 条未上传手动样本）`:''}。为防止误断您的手动测试，请确认是否先自动收尾该模拟任务再开始演练？`,
    };
   }
   if(backlog.ids.length>0){
    const flushRes=await this.host.pollDeviceNow(deviceId,{allowedRunningTaskIds:confirmedTaskIds});
    if(!flushRes||flushRes.polled!==true){
     if(String(flushRes?.error||'').includes('未经确认的运行中任务')||String(flushRes?.error||'').includes('UNCONFIRMED_RUNNING_TASK_CONFLICT')){
      const reCheck=await this.platformPost('/simulator/drill-inspect',{line_ids:[],device_id:deviceId});
      const nowTasks=((reCheck?.device?.running_tasks||[]) as any[]).filter((t:any)=>!String(t.effective_task_order_no||t.odm_line_id||'').trim().toUpperCase().startsWith('SIM-DRILL-'));
      if(nowTasks.length>0){
       const unexpected=nowTasks[0];
       const curBl=typeof this.host.inspectManualBacklog==='function'?this.host.inspectManualBacklog(deviceId):{ids:[]};
       return {
        status:'NEEDS_CONFIRM',
        running_task:unexpected,
        confirm_stream_token:confirmedStreamToken||'',
        confirm_task_ids:nowTasks.map((t:any)=>String(t.id)),
        confirm_backlog_ids:curBl.ids,
        message:`清理手动积压期间发现新启动的非演练任务“${unexpected.effective_task_order_no||unexpected.odm_line_id||unexpected.task_code}”。请再次确认是否收尾该任务再开始演练？`,
       };
      }
     }
     throw new ModelError(409,'MANUAL_BACKLOG_FLUSH_BLOCKED',flushRes?.error||`模拟设备当前正被其他送料任务占用（${flushRes?.reason||'无法轮询'}），已中止演练以保护未上传手动数据。`);
    }
    const afterBacklog=typeof this.host.inspectManualBacklog==='function'?this.host.inspectManualBacklog(deviceId):{ids:[],lines:[],taskIds:[]};
    if(afterBacklog.ids.length>0){
     throw new ModelError(409,'MANUAL_BACKLOG_STILL_PENDING',`手动积压或超前时钟数据尚未完全入库（剩余 ${afterBacklog.ids.length} 条），请待其入库清空后再启动演练。`);
    }
    const allowedPostFlushTaskIds=new Set<string>([
     ...confirmedTaskIds,
     ...((flushRes.summary?.bindingsUsed||[]).filter((b:any)=>b?.auto_created===true).map((b:any)=>String(b?.task_id||'')).filter(Boolean)),
    ]);
    preInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:[],device_id:deviceId});
    latestTaskMs=Number(preInspect?.device?.latest_task_ms||0);
    if(latestTaskMs>0){
     this.lastDrillTimelineEndMs=Math.max(this.lastDrillTimelineEndMs,latestTaskMs);
    }
    runningTasks=(preInspect?.device?.running_tasks||[]) as any[];
    nonDrillTasks=runningTasks.filter((t:any)=>{
     const code=String(t.effective_task_order_no||t.odm_line_id||'').trim().toUpperCase();
     return !code.startsWith('SIM-DRILL-');
    });
    const unexpectedTasks=nonDrillTasks.filter((t:any)=>!allowedPostFlushTaskIds.has(String(t.id)));
    if(unexpectedTasks.length>0){
     const unexpected=unexpectedTasks[0];
     return {
      status:'NEEDS_CONFIRM',
      running_task:unexpected,
      confirm_stream_token:confirmedStreamToken||'',
      confirm_task_ids:nonDrillTasks.map((t:any)=>String(t.id)),
      confirm_backlog_ids:[],
      message:`清理手动积压后发现另一盘未确认的非演练任务“${unexpected.effective_task_order_no||unexpected.odm_line_id||unexpected.task_code}”正在运行。请再次确认是否收尾该任务再开始演练？`,
     };
    }
   }
   if(runningTasks.length>0){
    await this.finishActiveDrillTaskOnDevice(deviceId,undefined,runningTasks.map(t=>String(t.id)));
   }
   // Persist empty allowed-running guard to SQLite BEFORE writing any drill frames so a mid-drill crash/restart remains protected.
   exitGuardAllowedIds=[];
   this.host.beginFormalDrillGuard?.(deviceId);

   const opts:Record<string,any>={};
   for(const def of card.options)opts[def.key]=rawOpts[def.key]!==undefined?rawOpts[def.key]:def.defaultValue;

   const startedAt=new Date().toISOString();
   const collectorSummaries:any[]=[];
   const vendorSamples:any[]=[];
   const poll=async()=>{
    const r=await this.host.pollDeviceNow(deviceId,{allowedRunningTaskIds:[]});
    if(!r||r.polled!==true){
     if(String(r?.error||'').includes('未经确认的运行中任务')||String(r?.error||'').includes('UNCONFIRMED_RUNNING_TASK_CONFLICT')){
      throw new ModelError(409,'UNCONFIRMED_RUNNING_TASK_CONFLICT','演练执行期间设备上新启动了未经确认的手动任务，已立即中止演练以保护该任务不被误关。');
     }
     throw new ModelError(409,'DRILL_POLL_BLOCKED',r?.error||`演练轮询未完成（${r?.reason||'设备繁忙'}）`);
    }
    collectorSummaries.push(r?.summary||r);
    return r;
   };

   const acts:DrillAct[]=[];
   let checks:DrillCheckItem[]=[];
   let lineIds:string[]=[];
   let primaryUrl=`${this.base4181Url()}/#tasks`;
   let primaryLabel='点此打开主系统（4181）查看检测结果';
   let secondaryUrl:string|undefined;
   let secondaryLabel:string|undefined;
   let totalFrames=0;
   let platformInspect:any=null;

   const spanMs=card.id==='rush_insert'?13500
    :card.id==='stationary_camera'?(5500+Math.max(3,Math.min(20,Number(opts.repeat_frames)||6))*1000)
    :card.id==='three_spools_one_order'?((Number(opts.spool_count)===2?2:3)*5000+2000)
    :card.id==='wire_break_or_void'?9500
    :card.id==='threshold_neg_unconnected'?11000
    :7000;
   const baseMs=await this.allocTimelineStartMs(spanMs);

   if(card.id==='rush_insert'){
    const lineA=this.makeDrillLineId('JIA');
    const lineB=this.makeDrillLineId('YI');
    lineIds=[lineA,lineB];
    const delayPhoto=Boolean(opts.delay_photo);
    const resetOnResume=Boolean(opts.reset_meter_on_resume);
    const outOfOrder=Boolean(opts.out_of_order_network);

    const f1=this.emitVendorFrame({lineId:lineA,sampleMs:baseMs+1000,seatM:12,coreSpeed:18,processWidth:3.0,gaps:[3.42],withPic:true,note:'甲线盘首段超限'});
    const f2=this.emitVendorFrame({lineId:lineB,sampleMs:baseMs+4000,seatM:5,coreSpeed:20,processWidth:3.0,gaps:[2.55],withPic:false,note:'中途插做急单乙线盘'});
    totalFrames+=2;
    vendorSamples.push(...f1.inserted.map(x=>x.wire),...f2.inserted.map(x=>x.wire));
    await poll();

    const seat3=resetOnResume?0:24;
    const seat4=resetOnResume?2:26;
    const seat5=resetOnResume?4:28;
    const f3=this.emitVendorFrame({lineId:lineA,sampleMs:baseMs+7000,seatM:seat3,coreSpeed:18,processWidth:3.0,gaps:[3.60],withPic:true,delay404Reads:delayPhoto?1:0,note:'甲线盘吊回第1帧超限'});
    const f5=this.emitVendorFrame({lineId:lineA,sampleMs:baseMs+11000,seatM:seat5,coreSpeed:18,processWidth:3.0,gaps:[3.50],withPic:true,note:'甲线盘吊回第3帧超限'});
    if(!outOfOrder){
     const f4=this.emitVendorFrame({lineId:lineA,sampleMs:baseMs+9000,seatM:seat4,coreSpeed:18,processWidth:3.0,gaps:[2.68],withPic:false,note:'甲线盘中间合格隔开报警'});
     vendorSamples.push(...f3.inserted.map(x=>x.wire),...f4.inserted.map(x=>x.wire),...f5.inserted.map(x=>x.wire));
    }else{
     vendorSamples.push(...f3.inserted.map(x=>x.wire),...f5.inserted.map(x=>x.wire));
     await poll();
     const f4Late=this.emitVendorFrame({lineId:lineA,sampleMs:baseMs+9000,seatM:seat4,coreSpeed:18,processWidth:3.0,gaps:[2.68],withPic:false,note:'断网后迟到补传的中间合格帧'});
     vendorSamples.push(...f4Late.inserted.map(x=>x.wire));
    }
    totalFrames+=3;
    await poll();
    if(delayPhoto){
     await sleep(5250);
     await poll();
    }
    await this.finishActiveDrillTaskOnDevice(deviceId,baseMs+13000);

    platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
    const tasksA=(platformInspect.tasks||[]).filter((t:any)=>t.effective_task_order_no===lineA);
    const tasksB=(platformInspect.tasks||[]).filter((t:any)=>t.effective_task_order_no===lineB);
    const alarmsA=(platformInspect.alarms||[]).filter((a:any)=>tasksA.some((t:any)=>t.id===a.task_id));
    const repA=platformInspect.reports?.[lineA];
    const mTot=platformInspect.measurements?.totals||{};

    acts.push(
     {
      actNo:1,
      timeLabel:bjtClock(baseMs+1000),
      title:`正在生产“甲线盘”（${lineA}）`,
      tag:'发生 1 处超限',
      tone:'red',
      lines:[`跑到 12.0 米处，铜丝间隙达到 3.42 毫米（超过标准 3.00 毫米），相机拍下第 1 张异常照片。随后车间主任喊停，先吊下甲线盘。`],
      pills:[{label:'12.0m 实测',valueText:'3.42mm 超限',tone:'fail'}],
     },
     {
      actNo:2,
      timeLabel:bjtClock(baseMs+4000),
      title:`中途插做急单“乙线盘”（${lineB}）`,
      tag:'机台换填乙单号',
      tone:'blue',
      lines:[`工人在机台屏幕上改成乙线盘单号，实测间隙 2.55 毫米（合格）。急单做完立即下机。`],
      pills:[{label:'5.0m 实测',valueText:'2.55mm 合格',tone:'ok'}],
     },
     {
      actNo:3,
      timeLabel:bjtClock(baseMs+7000),
      title:`把“甲线盘”吊回来接着做${resetOnResume?'，且计米器归零':''}`,
      tag:delayPhoto?'2 处超限 + 照片慢半拍追回':'2 处超限独立分段',
      tone:'amber',
      lines:[
       `工人重新填回甲线盘单号${resetOnResume?'，计米器从 0 米重新起算':''}：`,
       `• ${seat3} 米处超限（3.60 毫米${delayPhoto?'，首次取图返回 404 模拟照片尚未写完硬盘':''}）；`,
       `• ${seat4} 米处正常合格（2.68 毫米${outOfOrder?'，模拟断网迟到乱序补传':''}）；`,
       `• ${seat5} 米处再次超限（3.50 毫米）。`,
      ],
      pills:[
       {label:`${seat3}m`,valueText:'3.60mm 超限',tone:'fail'},
       {label:`${seat4}m`,valueText:'2.68mm 合格',tone:'ok'},
       {label:`${seat5}m`,valueText:'3.50mm 超限',tone:'fail'},
      ],
     }
    );

    checks=[
     {
      index:1,
      status:mTot.total===5?'PASS':'FAIL',
      title:'一条数据都没丢',
      detail:`机台现场一共拍了 5 次，主系统实际入库 ${mTot.total??0} 条（0 漏采、0 卡死）。`,
     },
     {
      index:2,
      status:tasksA.length===2&&tasksB.length===1?'PASS':'FAIL',
      title:'插单没有串单子',
      detail:`主系统自动建立 ${tasksA.length+tasksB.length} 个任务——甲线盘分成第 1 轮与第 2 轮（共 ${tasksA.length} 轮），中间插的乙线盘单独成 ${tasksB.length} 轮。`,
     },
     {
      index:3,
      status:alarmsA.length===3?'PASS':'FAIL',
      title:'报警没有乱合并',
      detail:`甲线盘 3 处不同位置的超限，准确生成了 ${alarmsA.length} 条独立报警（中间 ${seat4} 米处的合格记录把前后两次超限清晰隔开）。`,
     },
     {
      index:4,
      status:mTot.evidence_count===3?'PASS':'FAIL',
      title:'慢半拍的照片追回来了',
      detail:`3 处超限抓拍图（含首次 404 延迟生成的照片）已自动重试拉齐，主系统实存 ${mTot.evidence_count??0} / 3 张超限照片全部可看。`,
     },
     {
      index:5,
      status:repA?.found&&repA.totals?.total===4&&repA.totals?.failed===3?'PASS':'FAIL',
      title:'质量报告没算混',
      detail:repA?.found
       ?`甲线盘汇总报告自动合并前后两轮共 ${repA.totals.total} 条记录（符合 ${repA.totals.passed} 条、超限 ${repA.totals.failed} 条），完全没把乙线盘混进来。`
       :'未能读取甲线盘汇总报告。',
     },
    ];
    if(tasksA[1]?.id||tasksA[0]?.id){
     const targetTask=tasksA[1]?.id||tasksA[0]?.id;
     primaryUrl=`${this.base4181Url()}/#detection?metric=jx&task=${encodeURIComponent(targetTask)}`;
     primaryLabel='点此打开主系统（4181）查看甲线盘检测记录';
     secondaryUrl=`${this.base4181Url()}/#reports?kind=TASK_ORDER&line_id=${encodeURIComponent(lineA)}`;
     secondaryLabel='查看甲线盘合并质量报告';
    }
   }else if(card.id==='stationary_camera'){
    const lineId=this.makeDrillLineId('PARK');
    lineIds=[lineId];
    const repeats=Math.max(3,Math.min(20,Number(opts.repeat_frames)||6));
    const parkSeat=Number(opts.park_seat_m)||120;
    const parkDefect=opts.park_on_defect!==false;
    const parkVal=parkDefect?3.58:1.82;

    const fStart=this.emitVendorFrame({lineId,sampleMs:baseMs+1000,seatM:parkSeat-4,coreSpeed:16,processWidth:3.0,gaps:[1.75],withPic:false,note:'停车前正常走线'});
    vendorSamples.push(...fStart.inserted.map(x=>x.wire));
    totalFrames++;
    for(let i=0;i<repeats;i++){
     const fp=this.emitVendorFrame({lineId,sampleMs:baseMs+2500+i*1000,seatM:parkSeat,coreSpeed:0,processWidth:3.0,gaps:[parkVal],withPic:parkDefect,note:`停车原地第${i+1}拍`});
     vendorSamples.push(...fp.inserted.map(x=>x.wire));
     totalFrames++;
    }
    const fResume=this.emitVendorFrame({lineId,sampleMs:baseMs+3000+repeats*1000,seatM:parkSeat+3,coreSpeed:16,processWidth:3.0,gaps:[1.80],withPic:false,note:'接头完成重新开车'});
    vendorSamples.push(...fResume.inserted.map(x=>x.wire));
    totalFrames++;

    await poll();
    await this.finishActiveDrillTaskOnDevice(deviceId,baseMs+5000+repeats*1000);
    platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
    const task=(platformInspect.tasks||[])[0];
    const alarms=platformInspect.alarms||[];
    const mTot=platformInspect.measurements?.totals||{};
    const expectedStat=repeats; // auto-collector tags all >=2 frames in a coreSpeed=0 stationary run as STATIONARY_REPEAT

    acts.push(
     {
      actNo:1,
      timeLabel:bjtClock(baseMs+1000),
      title:`正常走线生产至 ${parkSeat-4} 米`,
      tag:'正常走线',
      tone:'blue',
      lines:[`线速度 16 m/min，实测间隙 1.75 毫米（合格）。`],
     },
     {
      actNo:2,
      timeLabel:bjtClock(baseMs+2500),
      title:`在 ${parkSeat}.0 米处停车接头，相机未关原地连拍 ${repeats} 次`,
      tag:parkDefect?'原地连拍超限缝':'原地连拍合格处',
      tone:'red',
      lines:[
       `电缆停在 ${parkSeat}.0 米处一动没动（车速 0），相机对着同一处连续拍了 ${repeats} 次（每次 ${parkVal.toFixed(2)} 毫米）。`,
      ],
      pills:[{label:`${parkSeat}.0m × ${repeats}次`,valueText:`${parkVal.toFixed(2)}mm ${parkDefect?'超限':'合格'}`,tone:parkDefect?'fail':'warn'}],
     },
     {
      actNo:3,
      timeLabel:bjtClock(baseMs+3000+repeats*1000),
      title:`接头完毕重新开车走线至 ${parkSeat+3} 米`,
      tag:'恢复正常采集',
      tone:'green',
      lines:[`车速恢复 16 m/min，实测间隙 1.80 毫米（合格）。`],
     }
    );

    checks=[
     {
      index:1,
      status:mTot.total===repeats+2?'PASS':'FAIL',
      title:'原始记录完整留底',
      detail:`机台共上报 ${repeats+2} 条记录，主系统全部入库保存（不静默删原始证据）。`,
     },
     {
      index:2,
      status:mTot.stationary_repeat_count===expectedStat?'PASS':'FAIL',
      title:'自动识别出“停车原地重拍”',
      detail:`停在 ${parkSeat}.0 米处连拍的 ${mTot.stationary_repeat_count??0} 条记录已全部自动打上“停车重拍”标记，主系统检测页自动弹出黄色提醒条。`,
     },
     {
      index:3,
      status:(parkDefect?alarms.length===1:alarms.length===0)?'PASS':'FAIL',
      title:parkDefect?'原地连拍没有刷出多条重复报警':'正常处停车没有误报警',
      detail:parkDefect
       ?`虽然原地连续拍了 ${repeats} 次超限，主系统准确聚合成 ${alarms.length} 条报警，没有刷出 ${repeats} 条垃圾报警轰炸质检员。`
       :`全程 ${alarms.length} 条报警，无误报。`,
     },
    ];
    if(task?.id){
     primaryUrl=`${this.base4181Url()}/#detection?metric=jx&task=${encodeURIComponent(task.id)}`;
     primaryLabel='点此打开主系统（4181）亲眼看“停车未关相机”提醒条';
    }
   }else if(card.id==='three_spools_one_order'){
    const lineId=this.makeDrillLineId('3SPOOL');
    lineIds=[lineId];
    const spoolCount=Number(opts.spool_count)===2?2:3;
    const withDefects=opts.defect_each_spool!==false;
    let curMs=baseMs+1000;

    for(let s=1;s<=spoolCount;s++){
     const fa=this.emitVendorFrame({lineId,sampleMs:curMs,seatM:0,coreSpeed:22,processWidth:3.0,gaps:[1.90],withPic:false,note:`第${s}盘0m起算正常`});
     curMs+=1500;
     const fb=this.emitVendorFrame({lineId,sampleMs:curMs,seatM:18,coreSpeed:22,processWidth:3.0,gaps:[withDefects?3.55:2.05],withPic:withDefects,note:`第${s}盘18m`});
     curMs+=1500;
     const fc=this.emitVendorFrame({lineId,sampleMs:curMs,seatM:50,coreSpeed:22,processWidth:3.0,gaps:[1.95],withPic:false,note:`第${s}盘50m满盘`});
     curMs+=2000;
     vendorSamples.push(...fa.inserted.map(x=>x.wire),...fb.inserted.map(x=>x.wire),...fc.inserted.map(x=>x.wire));
     totalFrames+=3;
     acts.push({
      actNo:s,
      timeLabel:bjtClock(curMs-5000),
      title:`第 ${s} 个收线盘（单号仍是 ${lineId}${s>1?'，工人只按了计米清零':''}）`,
      tag:s>1?'米数从 50m 归零重算':'首盘 0m 起跑',
      tone:s===2?'amber':(withDefects?'red':'blue'),
      lines:[
       `从 0 米跑到 50 米${withDefects?'，其中 18 米处发生 1 次 3.55 毫米超限':''}。${s<spoolCount?'满盘换下后工人没改任务单号，直接按了计米器归零。':''}`,
      ],
      pills:[
       {label:'0m',valueText:'1.90mm',tone:'ok'},
       {label:'18m',valueText:withDefects?'3.55mm 超限':'2.05mm',tone:withDefects?'fail':'ok'},
       {label:'50m',valueText:'1.95mm',tone:'ok'},
      ],
     });
    }

    await poll();
    await this.finishActiveDrillTaskOnDevice(deviceId,curMs+1000);
    platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
    const task=(platformInspect.tasks||[])[0];
    const alarms=platformInspect.alarms||[];
    const mTot=platformInspect.measurements?.totals||{};
    const expectedResets=spoolCount-1;

    checks=[
     {
      index:1,
      status:mTot.total===spoolCount*3?'PASS':'FAIL',
      title:'多盘记录全部入库',
      detail:`${spoolCount} 个收线盘共 ${spoolCount*3} 条记录，主系统实收 ${mTot.total??0} 条。`,
     },
     {
      index:2,
      status:mTot.meter_pure_reset_count===expectedResets&&Number(mTot.meter_rollback_count||0)===0?'PASS':'FAIL',
      title:'自动识别出中途计米清零并分段',
      detail:`检测到 ${mTot.meter_pure_reset_count??0} 次米数归零重算（METER_RESET），自动切分为 ${expectedResets+1} 个独立计米段，并在任务详情页给出分盘核实提醒。`,
     },
     {
      index:3,
      status:(withDefects?alarms.length===spoolCount:alarms.length===0)?'PASS':'FAIL',
      title:'各盘同米数超限没有混成同一条报警',
      detail:withDefects
       ?`${spoolCount} 盘各自在 18 米处的超限，准确生成了 ${alarms.length} 条独立报警（绝不会因为都是“18 米”而错合在一起）。`
       :`全程无误报警。`,
     },
    ];
    if(task?.id){
     primaryUrl=`${this.base4181Url()}/#task?id=${encodeURIComponent(task.id)}`;
     primaryLabel='点此打开主系统（4181）查看任务详情的“计米清零分段提醒”';
    }
   }else if(card.id==='order_typo_or_blank'){
    const mode=String(opts.mistake_mode||'blank_then_fill');
    if(mode==='typo_then_correct'){
     const typoLine=this.makeDrillLineId('TYPO9');
     const rightLine=typoLine.replace('TYPO9','RIGHT0');
     lineIds=[typoLine,rightLine];

     const f1=this.emitVendorFrame({lineId:typoLine,sampleMs:baseMs+1000,seatM:10,coreSpeed:18,processWidth:3.0,gaps:[2.10],withPic:false,note:'输错单号第1帧'});
     const f2=this.emitVendorFrame({lineId:typoLine,sampleMs:baseMs+3000,seatM:20,coreSpeed:18,processWidth:3.0,gaps:[3.45],withPic:true,note:'输错单号第2帧超限'});
     vendorSamples.push(...f1.inserted.map(x=>x.wire),...f2.inserted.map(x=>x.wire));
     totalFrames=2;
     await poll();
     await this.finishActiveDrillTaskOnDevice(deviceId,baseMs+5000);

     const beforeInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
     const typoTask=(beforeInspect.tasks||[])[0];
     if(typoTask?.id){
      await this.platformPost('/simulator/drill-action',{
       action:'correct_order_no',
       task_id:typoTask.id,
       new_line_id:rightLine,
       reason:'车间演练：工人手抖输错单号，完工后更正回正确单号',
      });
     }
     platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
     const repTypo=platformInspect.reports?.[typoLine];
     const repRight=platformInspect.reports?.[rightLine];
     const updatedTask=(platformInspect.tasks||[])[0];

     acts.push(
      {
       actNo:1,
       timeLabel:bjtClock(baseMs+1000),
       title:`工人手抖把单号输成“${typoLine}”开机生产`,
       tag:'单号打错字',
       tone:'red',
       lines:[`跑了 2 条数据（其中 20 米处 3.45 毫米超限），整盘完工收尾。`],
      },
      {
       actNo:2,
       timeLabel:bjtClock(baseMs+6000),
       title:`质检员在任务详情点【更正单号】改为“${rightLine}”`,
       tag:'一键改单纠错',
       tone:'blue',
       lines:[`保留设备原始上报单号留底备查，把业务有效单号更正为“${rightLine}”。`],
      },
      {
       actNo:3,
       timeLabel:bjtClock(baseMs+7000),
       title:`按正确单号“${rightLine}”查询质量报告`,
       tag:'自动归集成功',
       tone:'green',
       lines:[`新单号报告完整收录刚才的 2 条数据，旧错单号不再误出报告。`],
      }
     );
     checks=[
      {
       index:1,
       status:updatedTask?.effective_task_order_no===rightLine?'PASS':'FAIL',
       title:'任务单号已更正为正确单号',
       detail:`当前任务有效单号已变为“${updatedTask?.effective_task_order_no||'—'}”（设备原始单号“${updatedTask?.odm_line_id||'—'}”保留备查）。`,
      },
      {
       index:2,
       status:repRight?.found&&repRight.totals?.total===2&&!repTypo?.found?'PASS':'FAIL',
       title:'质量报告已按新单号准确归集',
       detail:`正确单号“${rightLine}”汇总报告含 ${repRight?.totals?.total??0} 条记录，旧错单号“${typoLine}”已无残留报告任务。`,
      },
     ];
     if(updatedTask?.id){
      primaryUrl=`${this.base4181Url()}/#task?id=${encodeURIComponent(updatedTask.id)}`;
      primaryLabel='点此打开主系统（4181）查看已更正单号的任务详情';
     }
    }else{
     const initialBad=mode==='default_one_then_fill'?'1':'';
     const realLine=this.makeDrillLineId(mode==='default_one_then_fill'?'DEF1':'BLANK');
     lineIds=[realLine];

     const f1=this.emitVendorFrame({lineId:initialBad,sampleMs:baseMs+1000,seatM:5,coreSpeed:15,processWidth:3.0,gaps:[2.05],withPic:false,note:'未填单号第1帧'});
     const f2=this.emitVendorFrame({lineId:initialBad,sampleMs:baseMs+2500,seatM:10,coreSpeed:15,processWidth:3.0,gaps:[3.48],withPic:true,note:'未填单号第2帧超限'});
     vendorSamples.push(...f1.inserted.map(x=>x.wire),...f2.inserted.map(x=>x.wire));
     totalFrames=2;
     const firstPoll=await poll();

     // Worker realizes and fills/patches the order number on the machine
     for(const it of [...f1.inserted,...f2.inserted]){
      this.patchVendorRecord(it.record_id,{lineId:realLine});
     }
     const f3=this.emitVendorFrame({lineId:realLine,sampleMs:baseMs+4500,seatM:15,coreSpeed:15,processWidth:3.0,gaps:[2.12],withPic:false,note:'补填单号后继续生产'});
     vendorSamples.push(...f3.inserted.map(x=>x.wire));
     totalFrames++;
     await poll();
     await this.finishActiveDrillTaskOnDevice(deviceId,baseMs+6500);

     platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
     const tasks=platformInspect.tasks||[];
     const mTot=platformInspect.measurements?.totals||{};
     const labelBad=mode==='default_one_then_fill'?'出厂默认单号“1”':'空单号';

     acts.push(
      {
       actNo:1,
       timeLabel:bjtClock(baseMs+1000),
       title:`开机以${labelBad}跑了 2 条数据（含 1 处超限）`,
       tag:'拦截废单并本地暂存',
       tone:'amber',
       lines:[`采集端自动识别为${labelBad}，暂存在本地待确认队列，没有在主系统乱建名叫“1”或空白的垃圾任务。`],
      },
      {
       actNo:2,
       timeLabel:bjtClock(baseMs+4500),
       title:`工人补填真实单号“${realLine}”继续生产`,
       tag:'自动回放补齐',
       tone:'blue',
       lines:[`机台补齐单号并跑到 15 米（2.12 毫米合格），采集端自动把前 2 条暂存记录追回同一任务。`],
      },
      {
       actNo:3,
       timeLabel:bjtClock(baseMs+6500),
       title:`主系统入库对账完成`,
       tag:'3 条记录零丢失',
       tone:'green',
       lines:[`共 3 条记录（含补单前 10 米处的 3.48 毫米超限及照片）完整归入“${realLine}”。`],
      }
     );

     checks=[
      {
       index:1,
       status:(firstPoll?.summary?.skippedUnlabeled??0)>=2?'PASS':'FAIL',
       title:`${labelBad}被安全拦截，没建垃圾任务`,
       detail:`首轮采集自动暂存 ${firstPoll?.summary?.skippedUnlabeled??0} 条未归属记录，主系统零垃圾工单。`,
      },
      {
       index:2,
       status:tasks.length===1&&mTot.total===3&&mTot.evidence_count===1?'PASS':'FAIL',
       title:'补填单号后前序记录与超限照片全部追回',
       detail:`正式任务“${realLine}”完整收齐 ${mTot.total??0} / 3 条记录及 ${mTot.evidence_count??0} / 1 张超限抓拍图。`,
      },
     ];
     if(tasks[0]?.id){
      primaryUrl=`${this.base4181Url()}/#detection?metric=jx&task=${encodeURIComponent(tasks[0].id)}`;
      primaryLabel='点此打开主系统（4181）查看追回后的完整记录';
     }
    }
   }else if(card.id==='wire_break_or_void'){
    const lineId=this.makeDrillLineId('REWORK');
    lineIds=[lineId];
    const includeVoid=opts.include_void_trial!==false;
    const rollbackTo=Number(opts.rollback_to_m)||138;
    let curMs=baseMs+1000;

    if(includeVoid){
     const ft1=this.emitVendorFrame({lineId,sampleMs:curMs,seatM:2,coreSpeed:10,processWidth:3.0,gaps:[4.20],withPic:true,note:'早班试车废线超限'});
     vendorSamples.push(...ft1.inserted.map(x=>x.wire));
     totalFrames++;
     await poll();
     await this.finishActiveDrillTaskOnDevice(deviceId,curMs+1500);
     const snap1=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
     const trialTask=(snap1.tasks||[])[0];
     if(trialTask?.id){
      await this.platformPost('/simulator/drill-action',{
       action:'void_task',
       task_id:trialTask.id,
       reason:'车间演练：早班穿线调焦试车废线，标记作废不进正式报告',
      });
     }
     curMs+=3000;
    }

    const fr1=this.emitVendorFrame({lineId,sampleMs:curMs,seatM:150,coreSpeed:20,processWidth:3.0,gaps:[2.15],withPic:false,note:'正式生产跑到150m'});
    const fr2=this.emitVendorFrame({lineId,sampleMs:curMs+1500,seatM:rollbackTo,coreSpeed:15,processWidth:3.0,gaps:[3.46],withPic:true,note:`断丝倒车退回${rollbackTo}m重绕`});
    const fr3=this.emitVendorFrame({lineId,sampleMs:curMs+3000,seatM:152,coreSpeed:20,processWidth:3.0,gaps:[2.08],withPic:false,note:'重绕通过152m'});
    vendorSamples.push(...fr1.inserted.map(x=>x.wire),...fr2.inserted.map(x=>x.wire),...fr3.inserted.map(x=>x.wire));
    totalFrames+=3;
    await poll();
    await this.finishActiveDrillTaskOnDevice(deviceId,curMs+4500);

    platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
    const allTasks=platformInspect.tasks||[];
    const voidedTasks=allTasks.filter((t:any)=>t.report_excluded);
    const activeTasks=allTasks.filter((t:any)=>!t.report_excluded);
    const rep=platformInspect.reports?.[lineId];
    const mByActive=activeTasks[0]?platformInspect.measurements?.by_task?.[activeTasks[0].id]:null;

    acts.push(
     ...(includeVoid
      ?[{
         actNo:1,
         timeLabel:bjtClock(baseMs+1000),
         title:`早班穿线试车跑出 4.20 毫米废数据，质检员点【作废】`,
         tag:'第 1 轮标记作废',
         tone:'amber' as const,
         lines:[`试车轮次收尾后标记为“已作废（不计入报告）”，原始记录留底备查，但绝不拉低正式出厂合格率。`],
        }]
      :[]),
     {
      actNo:includeVoid?2:1,
      timeLabel:bjtClock(curMs),
      title:`正式盘跑到 150.0 米突然断丝，倒车退回 ${rollbackTo}.0 米重绕`,
      tag:'计米回退自动分段',
      tone:'red',
      lines:[`米数从 150.0 米退回 ${rollbackTo}.0 米（重绕接缝处 3.46 毫米超限），随后正常跑到 152.0 米（2.08 毫米合格）。`],
     },
     {
      actNo:includeVoid?3:2,
      timeLabel:bjtClock(curMs+4500),
      title:`生成正式质量报告核对`,
      tag:'作废轮已自动排除',
      tone:'green',
      lines:[`质量报告仅统计正式生产轮次的 3 条记录${includeVoid?'，并明确注明“已排除作废 1 轮”':''}。`],
     }
    );

    checks=[
     ...(includeVoid
      ?[{
         index:1,
         status:(voidedTasks.length===1&&rep?.excluded_task_count===1?'PASS':'FAIL') as DrillCheckStatus,
         title:'试车废线轮次已排除出正式报告',
         detail:`共 ${allTasks.length} 轮任务，其中试车轮已标“已作废”，质量报告仅计入正式轮 ${rep?.totals?.total??0} 条记录（排除作废 ${rep?.excluded_task_count??0} 轮）。`,
        }]
      :[]),
     {
      index:includeVoid?2:1,
      status:Number(mByActive?.meter_rollback_count||0)===1&&Number(mByActive?.meter_pure_reset_count||0)===0?'PASS':'FAIL',
      title:'断丝倒车退线自动切分新计米段',
      detail:`正式轮次检测到 ${mByActive?.meter_rollback_count??0} 次米数回退（150m → ${rollbackTo}m），前后记录分段保存不覆盖。`,
     },
    ];
    if(activeTasks[0]?.id){
     primaryUrl=`${this.base4181Url()}/#task?id=${encodeURIComponent(activeTasks[0].id)}`;
     primaryLabel='点此打开主系统（4181）查看正式轮次详情';
     secondaryUrl=`${this.base4181Url()}/#tasks?q=${encodeURIComponent(lineId)}`;
     secondaryLabel='查看作废轮与正式轮对照';
    }
   }else if(card.id==='threshold_neg_unconnected'){
    const lineId=this.makeDrillLineId('10GAP');
    lineIds=[lineId];
    const unconnected=opts.meter_mode!=='connected_moving';
    const gapCount=Number(opts.gaps_per_frame)===4?4:10;

    // Frame 1: 10 gaps in 1 photo, with 2 fails separated by normal gaps (Figure 5 exact scenario!)
    const frame1Gaps=gapCount===10
     ?[4.80,2.10,5.20,2.05,1.98,2.20,1.95,2.12,2.08,1.90]
     :[4.80,2.10,5.20,2.05];
    const f1=this.emitVendorFrame({
     lineId,
     sampleMs:baseMs+1000,
     seatM:unconnected?0:10,
     coreSpeed:unconnected?0:18,
     processWidth:4.0,
     gaps:frame1Gaps,
     withPic:true,
     note:'1帧多缝含2处超限',
    });

    // Frame 2: negative reflection (-0.50mm) + missing processWidth (null)
    const f2=this.emitVendorFrame({
     lineId,
     sampleMs:baseMs+3000,
     seatM:unconnected?0:14,
     coreSpeed:unconnected?0:18,
     processWidth:4.0,
     gaps:[-0.50],
     withPic:false,
     note:'铜带反光负数-0.5mm',
    });
    const f3=this.emitVendorFrame({
     lineId,
     sampleMs:baseMs+5000,
     seatM:unconnected?0:18,
     coreSpeed:unconnected?0:18,
     processWidth:null,
     gaps:[3.50],
     withPic:false,
     note:'设备单条漏传标准间隙',
    });
    const f3Pass=this.emitVendorFrame({
     lineId,
     sampleMs:baseMs+6800,
     seatM:unconnected?0:21,
     coreSpeed:unconnected?0:18,
     processWidth:4.0,
     gaps:[2.20],
     withPic:false,
     note:'改标准前正常合格帧（分隔前后两处独立异常）',
    });
    // Frame 5: mid-run threshold tightened from 4.0mm -> 2.5mm, gap 2.80mm now fails!
    const f4=this.emitVendorFrame({
     lineId,
     sampleMs:baseMs+8800,
     seatM:unconnected?0:28,
     coreSpeed:unconnected?0:18,
     processWidth:2.5,
     gaps:[2.80],
     withPic:true,
     note:'中途改严标准至2.5mm触发超限',
    });

    vendorSamples.push(
     ...f1.inserted.map(x=>x.wire),
     ...f2.inserted.map(x=>x.wire),
     ...f3.inserted.map(x=>x.wire),
     ...f3Pass.inserted.map(x=>x.wire),
     ...f4.inserted.map(x=>x.wire)
    );
    totalFrames=5;
    await poll();
    await this.finishActiveDrillTaskOnDevice(deviceId,baseMs+10500);

    platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
    const task=(platformInspect.tasks||[])[0];
    const alarms=platformInspect.alarms||[];
    const mTot=platformInspect.measurements?.totals||{};
    const expectedTotal=gapCount+4;

    acts.push(
     {
      actNo:1,
      timeLabel:bjtClock(baseMs+1000),
      title:`第 1 帧照片同时检出 ${gapCount} 处铜丝缝隙（标准 ≤ 4.0 毫米${unconnected?'，未接计米器米数传 0':''}）`,
      tag:'同一画面 2 处超限',
      tone:'red',
      lines:[`完全按厂家真机格式输出 <id>-0 ～ <id>-${gapCount-1}：缝 1（4.80mm 超限）与缝 3（5.20mm 超限）之间夹着正常缝。`],
      pills:[
       {label:'缝1',valueText:'4.80mm 超限',tone:'fail'},
       {label:'缝2',valueText:'2.10mm',tone:'ok'},
       {label:'缝3',valueText:'5.20mm 超限',tone:'fail'},
       {label:`缝4~缝${gapCount}`,valueText:'均 ≤4.0mm 正常',tone:'ok'},
      ],
     },
     {
      actNo:2,
      timeLabel:bjtClock(baseMs+3000),
      title:`铜带强反光报出 -0.50 毫米负数，随后 1 条漏传标准间隙`,
      tag:'坏值与缺标准防呆',
      tone:'amber',
      lines:[`• 反光报出 -0.50 毫米：必须判“无效数据”，绝不能当小于 4.0 毫米判合格；`,`• 漏传 processWidth（标准为空）：必须判“未判定”，绝不能偷借上一条的 4.0 毫米。`],
      pills:[
       {label:'反光坏值',valueText:'-0.50mm → 无效',tone:'warn'},
       {label:'缺标准值',valueText:'3.50mm → 未判定',tone:'warn'},
      ],
     },
     {
      actNo:3,
      timeLabel:bjtClock(baseMs+8000),
      title:`中途把标准从 4.0 改严到 2.5 毫米，实测 2.80 毫米`,
      tag:'新标准即时生效',
      tone:'blue',
      lines:[`按当条新标准 2.5 毫米准确判超限并生成第 2 条独立报警${unconnected?'（未因米数恒为 0 与第 1 帧错合成同一条报警）':''}。`],
     }
    );

    checks=[
     {
      index:1,
      status:mTot.total===expectedTotal&&mTot.failed===3?'PASS':'FAIL',
      title:`1 帧 ${gapCount} 缝与后续帧全部精准入库判定`,
      detail:`共入库 ${mTot.total??0} 条记录：符合 ${mTot.passed??0} 条、超限 ${mTot.failed??0} 条（第 1 帧 2 处 + 改标准后 1 处）。`,
     },
     {
      index:2,
      status:mTot.invalid===1&&mTot.unevaluated===2?'PASS':'FAIL',
      title:'反光负数未误判合格，缺标准记录未偷借旧上限',
      detail:`反光负数记为无效 ${mTot.invalid??0} 条（未判定累计 ${mTot.unevaluated??0} 条，含 1 条负数无效 + 1 条缺设备标准）。`,
     },
     {
      index:3,
      status:alarms.length===2?'PASS':'FAIL',
      title:'同帧双超限合并为 1 次报警，跨帧超限独立分条',
      detail:`第 1 张照片内夹着合格缝的 2 处超限只触发 1 次报警；与第 3 幕超限合计 ${alarms.length} 条报警（不乱拆也不乱合）。`,
     },
     ...(unconnected
      ?[{
         index:4,
         status:(mTot.unconnected_meter&&mTot.stationary_repeat_count===0?'PASS':'FAIL') as DrillCheckStatus,
         title:'未接计米器（米数恒 0）已识别，未误判成停车',
         detail:`全部 ${mTot.unconnected_null_position_count??0} 条恒 0 米数记录已识别为“未接计米器”（位置存未上报），停车重拍误报数 ${mTot.stationary_repeat_count??0} 条。`,
        }]
      :[]),
    ];
    if(task?.id){
     primaryUrl=`${this.base4181Url()}/#detection?metric=jx&task=${encodeURIComponent(task.id)}`;
     primaryLabel='点此打开主系统（4181）查看多缝、负数与改标准判定明细';
    }
   }else if(card.id==='network_outage_fast_clock'){
    const lineId=this.makeDrillLineId('NETCLK');
    lineIds=[lineId];
    const testFastClock=opts.test_fast_clock!==false;

    // Act 1: 10.0m FAIL and 14.0m FAIL (4.0m <= 5.0m window!) arrive first while 12.0m PASS is stuck in disconnected buffer
    const f1=this.emitVendorFrame({lineId,sampleMs:baseMs+1000,seatM:10,coreSpeed:18,processWidth:3.0,gaps:[3.55],withPic:true,note:'断网前10m超限'});
    const f3=this.emitVendorFrame({lineId,sampleMs:baseMs+5000,seatM:14,coreSpeed:18,processWidth:3.0,gaps:[3.62],withPic:true,note:'重连先传最新14m超限'});
    vendorSamples.push(...f1.inserted.map(x=>x.wire),...f3.inserted.map(x=>x.wire));
    totalFrames=2;
    await poll();
    const midInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
    const alarmsBeforeSplit=(midInspect.alarms||[]).length;

    // Act 2: Late 12.0m PASS arrives out of order -> genuinely splits the 1 open alarm into 2 alarms!
    const f2Late=this.emitVendorFrame({lineId,sampleMs:baseMs+3000,seatM:12,coreSpeed:18,processWidth:3.0,gaps:[2.25],withPic:false,note:'网通后补传中间12m合格帧'});
    vendorSamples.push(...f2Late.inserted.map(x=>x.wire));
    totalFrames++;
    await poll();

    // Act 3: Fast machine clock (+5800ms ahead of server now, exceeding M02/M04 +5000ms skew tolerance!) -> genuinely parked in clock_wait then replayed!
    let clockWaitBefore=0;
    let clockWaitAfter=0;
    if(testFastClock){
     const collector=this.host.getOdmCollector(deviceId);
     const futureMs=Date.now()+5800;
     const fFast=this.emitVendorFrame({lineId,sampleMs:futureMs,seatM:18,coreSpeed:18,processWidth:3.0,gaps:[2.18],withPic:false,note:'机台时钟快了5.8秒'});
     vendorSamples.push(...fFast.inserted.map(x=>x.wire));
     totalFrames++;
     // Poll with window covering futureMs so AutoCollector observes the +5.8s row and parks it in clock_wait
     if(collector){
      await collector.pollOnce(futureMs+500,{backgroundImages:false,allowedRunningTaskIds:[]});
      clockWaitBefore=Number((collector.db.prepare('SELECT count(*) AS n FROM clock_wait WHERE device_id=?').get(deviceId) as any)?.n||0);
     }
     await sleep(6100);
     await poll();
     if(collector){
      clockWaitAfter=Number((collector.db.prepare('SELECT count(*) AS n FROM clock_wait WHERE device_id=?').get(deviceId) as any)?.n||0);
     }
     this.lastDrillTimelineEndMs=Math.max(this.lastDrillTimelineEndMs,futureMs+500);
    }
    await this.finishActiveDrillTaskOnDevice(deviceId);

    platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
    const task=(platformInspect.tasks||[])[0];
    const alarmsAfter=platformInspect.alarms||[];
    const mTot=platformInspect.measurements?.totals||{};
    const expectedRecords=testFastClock?4:3;

    acts.push(
     {
      actNo:1,
      timeLabel:bjtClock(baseMs+1000),
      title:`网线闪断重连后，10 米与 14 米两处相邻超限先到达主系统`,
      tag:`先合并为 ${alarmsBeforeSplit} 条报警`,
      tone:'red',
      lines:[`中间 12 米处的合格记录还在边缘缓存排队，10 米与 14 米间距 4 米（≤ 5 米合并窗），主系统先按可见数据合成 ${alarmsBeforeSplit} 条报警。`],
     },
     {
      actNo:2,
      timeLabel:bjtClock(baseMs+3000),
      title:`断网期间积压的“12 米处合格记录（2.25mm）”乱序补传到达`,
      tag:'未结案报警自动一拆二',
      tone:'blue',
      lines:[`主系统发现 10 米与 14 米之间其实是合格的，自动将未结案报警拆分为 2 条独立报警（10 米 1 条、14 米 1 条）。`],
     },
     ...(testFastClock
      ?[{
         actNo:3,
         timeLabel:bjtClock(Date.now()),
         title:`机台电脑时间比服务器快了 5.8 秒（超出 5 秒时钟容差）`,
         tag:'暂存 clock_wait 到点回放',
         tone:'amber' as const,
         lines:[`采集端将该条超前记录暂存在本地 clock_wait 队列（实测暂存 ${clockWaitBefore} 条），未污染拉取游标；到点后自动无损回放清空（剩余 ${clockWaitAfter} 条）。`],
        }]
      :[])
    );

    checks=[
     {
      index:1,
      status:alarmsBeforeSplit===1&&alarmsAfter.length===2?'PASS':'FAIL',
      title:'迟到合格记录成功把未结案报警自动拆分',
      detail:`补传前 10m 与 14m 合并为 ${alarmsBeforeSplit} 条报警，12m 合格帧补到后自动修正为 ${alarmsAfter.length} 条独立位置报警。`,
     },
     {
      index:2,
      status:mTot.total===expectedRecords&&mTot.quarantined===0&&(!testFastClock||(clockWaitBefore>=1&&clockWaitAfter===0))?'PASS':'FAIL',
      title:testFastClock?'快钟记录真实进入暂存区并到点回放，0 漏采 0 隔离':'乱序记录全部无损入库',
      detail:`共 ${mTot.total??0} / ${expectedRecords} 条记录正常入库（隔离 ${mTot.quarantined??0} 条${testFastClock?`，clock_wait 暂存 ${clockWaitBefore} 条 → 回放后剩余 ${clockWaitAfter} 条`:''}）。`,
     },
    ];
    if(task?.id){
     primaryUrl=`${this.base4181Url()}/#alarms`;
     primaryLabel='点此打开主系统（4181）查看自动拆分后的 2 条报警';
    }
   }else if(card.id==='misdisabled_and_post_report'){
    const lineId=this.makeDrillLineId('POSTREP');
    lineIds=[lineId];
    const simMisdisable=opts.simulate_misdisable!==false;
    const latePicPath=opts.late_pic_path!==false;

    // Act 1: Normal production (binds lineId in collector SQLite) + archive periodic report
    const f1=this.emitVendorFrame({lineId,sampleMs:baseMs+1000,seatM:10,coreSpeed:18,processWidth:3.0,gaps:[2.05],withPic:false,note:'出报告前正常记录1'});
    const f2=this.emitVendorFrame({lineId,sampleMs:baseMs+2500,seatM:20,coreSpeed:18,processWidth:3.0,gaps:[2.15],withPic:false,note:'出报告前正常记录2'});
    vendorSamples.push(...f1.inserted.map(x=>x.wire),...f2.inserted.map(x=>x.wire));
    totalFrames=2;
    await poll();
    const archived=await this.platformPost('/simulator/drill-action',{
     action:'archive_task_order_report',
     line_id:lineId,
    });
    const reportId=archived?.id;

    const f3=this.emitVendorFrame({
     lineId,
     sampleMs:baseMs+4500,
     seatM:30,
     coreSpeed:18,
     processWidth:3.0,
     gaps:[3.72],
     withPic:true,
     omitPicPathInitially:latePicPath,
     note:'报告归档后补传的超限记录',
    });
    vendorSamples.push(...f3.inserted.map(x=>x.wire));
    totalFrames++;

    // Act 2: Persist INTENT journal BEFORE disabling simulated device right as AutoCollector sends /measurements:ingest
    const col=this.host.getOdmCollector(deviceId);
    const prevHook=col?col.onBeforePlatformRequest:undefined;
    try{
     if(simMisdisable){
      let hookedOnce=false;
      if(col){
       col.onBeforePlatformRequest=async(route:string)=>{
        if(typeof prevHook==='function')await prevHook(route);
        if(!hookedOnce&&route==='/measurements:ingest'){
         hookedOnce=true;
         const curInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:[],device_id:deviceId});
         if(curInspect?.device?.enabled===false){
          throw new ModelError(409,'DEVICE_ALREADY_DISABLED','模拟设备已被管理员手动停用，停止演练覆盖');
         }
         const preVer=String(curInspect?.device?.version||'');
         const opId=`jrnl-${randomUUID()}`;
         this.host.db.prepare(
          "INSERT INTO sim_drill_recovery_journal_v3(id,device_id,pre_version,disabled_version,state,created_at) VALUES(?,?,?,NULL,'INTENT',?)"
         ).run(opId,deviceId,preVer,new Date().toISOString());
         const disRes=await this.platformPost('/simulator/drill-action',{
          action:'set_device_enabled',
          device_id:deviceId,
          enabled:false,
          expected_version:preVer,
          operation_id:opId,
          reason:'车间演练：模拟管理员误点停用正在生产的设备',
         });
         const disabledVersion=String(disRes?.version||'');
         this.host.db.prepare(
          "UPDATE sim_drill_recovery_journal_v3 SET disabled_version=?,state='PENDING' WHERE id=?"
         ).run(disabledVersion,opId);
        }
       };
      }
      const disPoll=await this.host.pollDeviceNow(deviceId,{keepSession:true,allowedRunningTaskIds:[]});
      if(!disPoll||disPoll.polled!==true){
       throw new ModelError(409,'UNCONFIRMED_RUNNING_TASK_CONFLICT',disPoll?.error||'演练停用测试期间发现未经确认的运行中任务，已中止演练。');
      }
      collectorSummaries.push(disPoll?.summary||disPoll);
     }
    }finally{
     if(col)col.onBeforePlatformRequest=prevHook;
     if(simMisdisable){
      await this.recoverPendingState();
     }
    }

    // First poll stores f3 while buildPicPath is STILL omitted (when latePicPath=true), proving initial 0-image ingestion!
    await sleep(250);
    await poll();
    let prePicStoredTotal=0;
    let prePicEvidenceCount=-1;
    if(latePicPath){
     const prePicInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds});
     prePicStoredTotal=Number(prePicInspect?.measurements?.totals?.total??0);
     prePicEvidenceCount=Number(prePicInspect?.measurements?.totals?.evidence_count??-1);
     const picUrl=`/sys/copperStrip/pic/${encodeURIComponent(f3.primaryId)}.png`;
     this.patchVendorRecord(f3.primaryId,{buildPicPath:picUrl});
     await poll();
    }
    await this.finishActiveDrillTaskOnDevice(deviceId,baseMs+6500);

    platformInspect=await this.platformPost('/simulator/drill-inspect',{line_ids:lineIds,report_id:reportId});
    const mTot=platformInspect.measurements?.totals||{};
    const arch=platformInspect.archived_report;
    const upd=arch?.post_report_updates;

    acts.push(
     {
      actNo:1,
      timeLabel:bjtClock(baseMs+2500),
      title:`质检员对单号“${lineId}”生成并归档了质量报告`,
      tag:'已归档 2 条合格记录',
      tone:'blue',
      lines:[`报告生成时包含前 2 条合格记录（10 米、20 米），历史归档快照已冻结。`],
     },
     {
      actNo:2,
      timeLabel:bjtClock(baseMs+4500),
      title:`${simMisdisable?'后台误把设备点成“停用”，期间':'报告刚出完，'}30 米处产生 1 条 3.72 毫米超限`,
      tag:simMisdisable?'误停用暂拒 + 恢复补齐':'迟到超限补入',
      tone:'red',
      lines:[
       simMisdisable
        ?`设备被误停用期间，采集端向主系统上报时收到“可重试暂拒”回执，记录保留在本地队列；设备恢复启用后自动重传成功！`
        :`断网积压的 3.72 毫米超限记录补传进入主系统。`,
       ...(latePicPath?[`同时该记录首次上报未带照片路径，机台后补 buildPicPath 后系统自动追回了超限照片。`]:[]),
      ],
     },
     {
      actNo:3,
      timeLabel:bjtClock(baseMs+6500),
      title:`打开刚才已归档的质量报告查看`,
      tag:'醒目提示追更重出',
      tone:'amber',
      lines:[`旧报告原快照保持不被篡改，同时顶部自动亮起醒目提醒：“本报告生成后新补入 1 条超限记录（旧报告未包含），请核查后重新生成新版报告”。`],
     }
    );

    checks=[
     {
      index:1,
      status:mTot.total===3&&mTot.failed===1&&(!simMisdisable||Number(mTot.rejected_then_recovered_count)>=1)?'PASS':'FAIL',
      title:simMisdisable?'误停用暂拒记录在恢复启用后 100% 自动重传补齐':'迟到超限记录完整入库',
      detail:simMisdisable
       ?`全部 ${mTot.total??0} / 3 条记录正常入库（主系统实测记录到 ${mTot.rejected_then_recovered_count??0} 条“停用暂拒 → 恢复后同键补传成功”闭环，0 丢失）。`
       :`全部 ${mTot.total??0} / 3 条记录正常入库。`,
     },
     {
      index:2,
      status:mTot.evidence_count===1&&(!latePicPath||(prePicStoredTotal===3&&prePicEvidenceCount===0))?'PASS':'FAIL',
      title:latePicPath?'后补路径的超限照片已自动追回':'超限照片已同步归档',
      detail:latePicPath
       ?`首次无图入库核实 ${prePicStoredTotal} 条记录、${prePicEvidenceCount} 张照片；机台后补路径后主系统已追回归档 ${mTot.evidence_count??0} / 1 张超限抓拍图。`
       :`主系统已成功归档 ${mTot.evidence_count??0} / 1 张超限抓拍图。`,
     },
     {
      index:3,
      status:Boolean(upd?.has_updates&&Number(upd?.added_fail_records)>=1&&Number(arch?.totals?.total)===2)?'PASS':'FAIL',
      title:'已归档报告既保住历史快照，又准确亮起“新增超限追更提醒”',
      detail:upd
       ?`原归档报告快照仍固定为 ${arch?.totals?.total??0} 条；追更检测准确识别出归档后新增 ${upd.added_records} 条记录（其中超限 ${upd.added_fail_records} 条）。`
       :'未能读取归档报告追更状态。',
     },
    ];
    if(reportId){
     primaryUrl=`${this.base4181Url()}/#report?periodic=${encodeURIComponent(reportId)}`;
     primaryLabel='点此打开主系统（4181）亲眼看旧报告顶部的“新增超限追更提醒”';
     secondaryUrl=`${this.base4182Url()}/#audit?view=diagnostics&has_anomalies=true`;
     secondaryLabel='去管理后台（4182）看停用暂拒与自动补传记录';
    }
   }

   this.host.syncHandled(deviceId);
   const passCount=checks.filter(c=>c.status==='PASS').length;
   const hasFail=checks.some(c=>c.status==='FAIL');
   const overall:'PASS'|'FAIL'|'UNVERIFIED'=hasFail?'FAIL':(passCount===checks.length&&checks.length>0?'PASS':'UNVERIFIED');

   const result:DrillResult={
    run_id:`drill-${Date.now()}-${randomUUID().slice(0,6)}`,
    scenario_id:card.id,
    scenario_title:card.title,
    subtitle:card.story,
    started_at:startedAt,
    finished_at:new Date().toISOString(),
    total_emitted_records:vendorSamples.length,
    total_frames:totalFrames,
    overall_status:overall,
    pass_count:passCount,
    total_checks:checks.length,
    acts,
    checks,
    links:{
     primary_url:primaryUrl,
     primary_label:primaryLabel,
     ...(secondaryUrl?{secondary_url:secondaryUrl,secondary_label:secondaryLabel}:{}),
    },
    raw_debug:{
     line_ids:lineIds,
     vendor_samples:vendorSamples.slice(0,30),
     collector_summaries:collectorSummaries,
     platform_inspect:platformInspect,
    },
   };
   exitGuardAllowedIds=null;
   return result;
  }finally{
   await this.recoverPendingState();
   this.host.restoreAfterDrill(wasCollectorPaused,exitGuardAllowedIds!==null?{deviceId,allowedIds:exitGuardAllowedIds}:null);
  }
 }
}
