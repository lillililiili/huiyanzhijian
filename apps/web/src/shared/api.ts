import { labelSecond } from "../live/displayTime";
import { enabledMetrics, isAllMetricsEnabled } from "./metricScope";
import { formatDisplayUnit, formatNominal, roundDecimalString } from "./numericFormat";
import { safeRandomUUID } from "./uuid";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly requestId = "", readonly retryAfterMs?: number) { super(message); }
}

function retryAfterMs(header?: string | null): number | undefined {
  const raw = header?.trim();
  if (!raw) return undefined;
  if (/^[0-9]+$/.test(raw)) return Number(raw) * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function errorMessage(message: unknown, fallback: string) {
  return typeof message === "string" && message.trim()
    ? message.replace("请凭请求号核查", "请联系管理员核查")
    : fallback;
}

export class ApiClient {
  csrf = "";
  guardSession = false;
  private identity = "";
  onExpired: () => void = () => {};
  constructor(private readonly send: typeof fetch = fetch) {}
  async checkSession(signal?: AbortSignal) {
    const previous = this.identity;
    const session = await this.request<{user: Person; csrf_token: string}>("/auth/me",undefined,{},signal);
    if(previous && previous !== this.identity){
      this.onExpired();
      throw new ApiError("账号、工厂或权限已变化，请刷新页面后再操作",409,"SESSION_CHANGED");
    }
    return session;
  }
  async request<T>(path: string, body?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal, timeoutMs = 20000): Promise<T> {
    if(this.guardSession && body !== undefined && path !== '/auth/login') await this.checkSession(signal);
    let response: Response;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, timeoutMs);
    try {
      const scopeHeaders: Record<string, string> = isAllMetricsEnabled() ? {} : { "X-Enabled-Metrics": enabledMetrics().join(",") };
      response = await this.send.call(globalThis, `/api/v1${path}`, { method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store",
        headers: body === undefined ? { ...scopeHeaders, ...headers } : { "Content-Type": "application/json", "X-CSRF-Token": this.csrf, ...scopeHeaders, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
    } catch (e) { if (signal?.aborted) throw e; throw new ApiError("网络请求失败，请重试", 0, "NETWORK_ERROR"); }
    finally { clearTimeout(timeout); signal?.removeEventListener("abort", abort); }
    const value = await response.json().catch(() => null);
    if (!response.ok || !value || value.code !== "OK") {
      if (response.status === 401 && path !== "/auth/login") this.onExpired();
      throw new ApiError(errorMessage(value?.message, "服务响应异常"), response.status, value?.code || "INVALID_RESPONSE", value?.request_id,
        response.status === 429 ? retryAfterMs(response.headers?.get?.("Retry-After")) : undefined);
    }
    if(path === '/auth/me' || path === '/auth/login') {
      const {user,csrf_token}=value.data;
      this.csrf=csrf_token;
      this.identity=JSON.stringify([user.id,user.factory_id,[...user.permissions].sort()]);
    }
    if(path === '/auth/logout'){this.csrf='';this.identity='';}
    return value.data as T;
  }
  async requestBlob(path: string, signal?: AbortSignal, timeoutMs = 20000): Promise<Blob> {
    let response: Response;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, timeoutMs);
    try {
      const scopeHeaders: Record<string, string> = isAllMetricsEnabled() ? {} : { "X-Enabled-Metrics": enabledMetrics().join(",") };
      try {
        response = await this.send.call(globalThis, `/api/v1${path}`, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: scopeHeaders,
          signal: controller.signal,
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        throw new ApiError("图像读取请求未完成，请重试", 0, "NETWORK_ERROR");
      }
      if (!response.ok) {
        const value = await response.json().catch(() => null);
        if (response.status === 401) this.onExpired();
        throw new ApiError(errorMessage(value?.message, "抓拍图像暂不可读"), response.status, value?.code || "EVIDENCE_NOT_FOUND", value?.request_id);
      }
      try {
        return await response.blob();
      } catch (e) {
        if (signal?.aborted) throw e;
        throw new ApiError("图像内容读取未完成，请重试", 0, "NETWORK_ERROR");
      }
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
  async all<T>(path: string): Promise<T[]> {
    const items: T[] = []; let after = "";
    do {
      const page: Page<T> = await this.request(`${path}?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ""}`);
      items.push(...page.items); after = page.has_more ? page.next_cursor || "" : "";
    } while (after);
    return items;
  }
}
export interface Page<T> { items: T[]; total?: number; total_capped?: boolean; has_more: boolean; next_cursor: string | null; as_of?: string; scope?: {root_id:string;task_count:number;scope_hash:string;members:Spool[]} | null }
export interface Person { id: string; name: string; username: string; factory_id: string; permissions: string[] }
export interface WorkOrder { specification_ids?: string[]; id: string; external_code: string; specification_id: string; source_system?: string; created_at: string }
export interface Spool { specification_id?: string; id: string; spool_code: string; work_order_id: string; version?: string; canonical_spool_id?: string | null; created_at: string }
export interface Specification { code?: string; id: string; name: string; voltage_kv: string; conductor_area_mm2: string; core_count: number; shield_structure: string; enabled: boolean }
export interface Device { id: string; name: string; model: string; metric_code: string; process_id: string; line_id: string; enabled: boolean; data_environment: string }
export interface Rule { parameters?:Record<string,unknown>; approval_state: string; method_id: string | null; method_version: string | null; comparison: { operator: string; lower: string | null; upper: string | null } | null }
export interface Recipe { code?:string; name?:string; group_id?:string; version_number?:number; unit?:string; specification_ids?:string[]; standard_reference?:string; reason?:string; actor_id?:string; created_at?:string; enabled?:boolean; version?:string; id: string; revision: string; metric_code: string; approval_state: string; rule_snapshot: Rule }
export interface ShopfloorHints { meter_reset_count:number; stationary_repeat_count:number; stationary_position_count?:number; stationary_position_m:string|null; unconnected_meter:boolean }
export interface SampleSummary {task_id:string;total:number;valid:number;invalid:number;passed:number;failed:number;unevaluated:number;quarantined:number;first_sample_at:string|null;latest_sample_at:string|null;minimum:string|null;maximum:string|null;mean:string|null;unit:string|null;shopfloor_hints?:ShopfloorHints}
export interface Task { false_alarm_count?: number; effective_task_order_no?: string | null; report_excluded?: boolean; report_excluded_at?: string | null; report_exclude_reason?: string | null; odm_line_id?: string | null; acquisition_source_task_id?:string|null; simultaneous_tasks?:Task[]; activity?:TaskActivity; measurements?:SampleSummary; current_order_code?:string; original_spool_id?: string; original_work_order_id?: string; association_version?: string; current_spool_code?: string; canonical_spool_id?: string; creation_source?: string; reported_length_m?: string | null; length_status?: string; plan_id?: string; plan_name?: string; id: string; task_code: string; work_order_id: string; spool_id: string; specification_id: string; process_id: string; device_id: string; metric_code: string; recipe_version_id: string | null; planned_length_m: string | null; state: string; version: string; rule_snapshot: Rule; data_environment: string; created_at: string; started_at: string | null; ended_at: string | null; end_reason?: string; context_snapshot: { odm_line_id?: string | null; scan_execution?: {source_task_id:string;source_task_code:string;previous_task_id:string;round:number}; specification: Specification; device: Device; spool_code: string; external_code: string; specification_pending?: { reason_code: string; message: string } | null } }
export interface Catalog { product_specification: Specification[]; device: Device[]; recipes: Recipe[]; inspection_process: { id: string; name: string }[]; production_line: { id: string; name: string }[]; specification_applicability: { specification_id: string; process_id: string; metric_code: string }[] }
export interface RawRecord { task_id: string | null; device_id: string; record_id: string; sample_time: string; position_m: string | null; position_quality: string; data_status: string; data_environment: string; capture_sequence: string; recipe_version_id: string | null; raw?: { schema_version?: string; data?: Record<string, unknown> }; values: { metric_code: string; value: string | null; unit: string; data_status: string; reason_code: string | null }[] }
export interface BusinessContext { effective_task_order_no?: string | null; odm_line_id?: string | null; task_id:string; task_code:string; spool_id:string; spool_code:string; work_order_id:string; external_code:string; original_spool_id:string; original_work_order_id:string; original_spool_code:string; association_version:string }
export interface Measurement { false_alarm?: boolean; limit_upper?: string | null; frame_avg_value?: string | null; rule_snapshot?: { comparison?: { operator: string; lower?: string | null; upper?: string | null } | null; parameters?: Record<string, unknown> } | null; sheath_result?: {status:string;value:string|null;unit:string;method:string;validation_version:string;reason:string;pair:Record<string,unknown>|null}; task_id?:string|null; business_context?:BusinessContext|null; has_image?:boolean; vendor_pic_path?:string|null; id: string; ingest_order: string; raw_payload: RawRecord; value: string | null; unit: string; metric_code: string; quality_result: string; evaluation_reason: string | null; receipt_status: string; eligibility: string; position_eligibility: string; received_at: string }
export interface DeviceStatus { device_id: string; online: boolean; last_heartbeat_at: string; heartbeat_payload: { last_sample_time?: string | null; acquisition_state?: string } }
export interface Workspace { catalog: Catalog; tasks: Task[]; spools: Spool[]; orders: WorkOrder[]; devices: DeviceStatus[] }
export const emptyWorkspace: Workspace = { catalog: { product_specification: [], device: [], recipes: [], inspection_process: [], production_line: [], specification_applicability: [] }, tasks: [], spools: [], orders: [], devices: [] };
export const names: Record<string, string> = { SHIELD_OVERLAP_RATE: "金属屏蔽搭盖率", WIRE_GAP: "铜丝屏蔽间隙", OVALITY: "电缆不圆度", SHEATH_THICKNESS: "护套厚度" };
export const codes: Record<string, string> = { dg: "SHIELD_OVERLAP_RATE", jx: "WIRE_GAP", by: "OVALITY", ht: "SHEATH_THICKNESS" };
export const shortCode = (code: string) => Object.keys(codes).find(key => codes[key] === code) || "dg";
export { labelTime, labelSecond } from "../live/displayTime";

// 先用客户任务单号，再用现场盘号、工单，旧任务缺少业务标识时才回退。
export function taskOrderLabel(task?: Partial<Task> | null, ctx?: Partial<BusinessContext> | null, fallbackSpool?: string | null, fallbackOrder?: string | null): string {
  const snapshot = task?.context_snapshot;
  const hasOdmLine = Boolean(task?.odm_line_id?.trim() || snapshot?.odm_line_id?.trim() || ctx?.odm_line_id?.trim());
  const orderCorrected = Boolean(
    hasOdmLine && (
      (ctx?.work_order_id && ctx?.original_work_order_id && ctx.work_order_id !== ctx.original_work_order_id) ||
      (!ctx?.work_order_id && task?.work_order_id && task?.original_work_order_id && task.work_order_id !== task.original_work_order_id)
    )
  );
  const candidates = orderCorrected
    ? [
        ctx?.effective_task_order_no, task?.effective_task_order_no,
        ctx?.external_code, task?.current_order_code, fallbackOrder,
        ctx?.spool_code, task?.current_spool_code, fallbackSpool,
        task?.odm_line_id, snapshot?.odm_line_id, ctx?.odm_line_id,
        snapshot?.spool_code, snapshot?.external_code
      ]
    : [
        ctx?.effective_task_order_no, task?.effective_task_order_no,
        task?.odm_line_id, snapshot?.odm_line_id, ctx?.odm_line_id,
        ctx?.spool_code, task?.current_spool_code, fallbackSpool, snapshot?.spool_code,
        ctx?.external_code, task?.current_order_code, fallbackOrder, snapshot?.external_code
      ];
  const number = candidates.map(value => value?.trim()).find(value => value && value !== '—');
  if (number) return number;
  const id = task?.id || ctx?.task_id;
  const code = task?.task_code?.trim() || ctx?.task_code?.trim();
  if (code && code !== id && !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(code)) return code;
  return id || code ? '#' + (id || code)!.slice(0, 8) + '…' : '—';
}

export function taskOrderOptions(tasks: Task[], data: Workspace, singleMetric: boolean) {
  const spools = new Map(data.spools.map(s => [s.id, s.spool_code]));
  const orders = new Map(data.orders.map(w => [w.id, w.external_code]));
  const repeated = new Set(tasks.map(t => t.context_snapshot?.scan_execution?.source_task_id).filter(Boolean));
  const counts = new Map<string, number>();
  const labels = tasks.map(t => {
    const number = taskOrderLabel(t, null, spools.get(t.spool_id), orders.get(t.work_order_id));
    const label = singleMetric ? number : number + ' · ' + names[t.metric_code];
    counts.set(label, (counts.get(label) || 0) + 1);
    return label;
  });
  const seen = new Map<string, number>();
  return tasks.map((t, i) => {
    let label = labels[i];
    if (counts.get(label)! > 1) {
      const round = t.context_snapshot?.scan_execution?.round ?? (repeated.has(t.id) ? 1 : undefined);
      if (round) label += ' · 第 ' + round + ' 轮';
      label += ' · ' + labelSecond(round && t.started_at ? t.started_at : t.created_at);
      const index = (seen.get(label) || 0) + 1;
      seen.set(label, index);
      if (index > 1) label += ' · 第' + index + '条';
    }
    if (t.report_excluded) label += '（已作废）';
    return { id: t.id, label };
  });
}

export const taskState: Record<string, string> = { CREATED: "待开始", RUNNING: "任务运行中", ENDED: "已结束", CANCELLED: "已取消" };
export const quality: Record<string, string> = { PASS: "符合", FAIL: "超限", NOT_EVALUATED: "未判定" };
const ruleNumber=(v:string|null)=>v===null?'—':formatNominal(v);
export function trimNumber(value?: string | number | null, maxDecimals?: number): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number" && !Number.isFinite(value)) return "—";
  const str = typeof value === "number" && Object.is(value, -0) ? "0" : String(value).trim();
  if (str === "") return "—";
  if (!/^[+-]?\d+(\.\d+)?$/.test(str)) return str;
  if (typeof maxDecimals === "number" && str.includes(".")) {
    return formatNominal(roundDecimalString(str, maxDecimals));
  }
  return formatNominal(str);
}
export function shieldStructureLabel(code?: string | null): string {
  if (!code) return "—";
  const map: Record<string, string> = {
    tape: "铜带绕包屏蔽",
    wire: "铜丝疏绕屏蔽",
    combined: "铜带+铜丝复合屏蔽",
    none: "无金属屏蔽"
  };
  return map[code] || code;
}
export function eligibilityLabel(code?: string | null): string {
  if (!code) return "—";
  const map: Record<string, string> = {
    EFFECTIVE: "正式有效",
    TEST_ONLY: "有效记录",
    QUARANTINED: "隔离不计",
    UNVERIFIED: "位置未验证",
    VERIFIED: "位置已核验"
  };
  return map[code] || code;
}
export function reasonDisplayLabel(code?: string | null): string {
  if (!code || code === "NONE") return "—";
  const map: Record<string, string> = {
    OUT_OF_TOLERANCE: "超出判定界限",
    BELOW_LOWER: "低于配方下限",
    ABOVE_UPPER: "超出配方上限",
    WITHIN_TOLERANCE: "符合允许界限",
    RULE_MISSING: "任务未配置判定标准",
    RULE_UNAPPROVED: "判定标准未就绪",
    UNAPPROVED_RECIPE: "判定标准未就绪",
    DEVICE_PROCESS_WIDTH_MISSING: "设备未上报标准间隙",
    METHOD_NOT_APPROVED: "历史规则或测量方法待核对",
    METHOD_MISMATCH: "测量方法与任务规则不一致",
    UNIT_MISMATCH: "测量单位与规则不一致",
    TASK_BINDING_UNVERIFIED: "任务绑定未核实",
    SAMPLE_TIME_UNVERIFIED: "采样时间超出容差",
    VENDOR_UNIT_UNCONFIRMED: "来源单位未确认",
    VENDOR_VALUE_MISSING: "缺测数据",
    VENDOR_VALUE_INVALID: "来源数值无效",
    VENDOR_NEGATIVE_VALUE_INVALID: "设备上报负值（反光或干扰）",
    ODM_DEFAULT_LINE_UNASSIGNED: "设备未录入任务单号",
    DEVICE_DISABLED: "设备已停用暂缓入库",
    VENDOR_REQUIRED_FIELDS_INVALID: "缺测或无效数据",
    VENDOR_NUMBER_PRECISION_UNSUPPORTED: "超出协议精度",
    INVALID_DATA: "无效数据",
    DATA_INVALID: "无效数据",
    DATA_MISSING: "缺测数据",
    SENSOR_NO_OBJECT_ERR6_7: "传感器空料缺测",
    OPTICAL_SENSOR_BLOCKED: "探头遮挡缺测",
    SHEATH_NOT_PROVIDED: "未携带护套配对",
    SHEATH_INVALID: "护套配对校验失败",
    SHEATH_UNAVAILABLE: "未完成护套配对",
    RECORD_PAYLOAD_CONFLICT: "同编号采样内容冲突",
    CAPTURE_SEQUENCE_CONFLICT: "采集序号重复冲突",
    RECORD_INVALID: "采样数据格式或指标校验未通过",
    RAW_SCHEMA_UNSUPPORTED: "设备原始报文版本未登记",
    RAW_LIMIT_EXCEEDED: "原始数据大小或层级超限",
    WINDOW_INVALID: "位置或时间统计区间起止倒序",
    EVIDENCE_NOT_READY: "当前阶段暂未开通附件证据上传",
    ACCESS_DENIED: "设备已停用或无当前操作权限",
    SOURCE_NOT_ALLOWED: "数据来源与设备凭据范围不一致",
    REQUEST_INVALID: "上报字段格式有误",
    SCHEMA_VERSION_UNSUPPORTED: "接入协议版本不支持",
    BATCH_LIMIT_EXCEEDED: "单批上报条数超过上限"
  };
  if (map[code]) return map[code];
  return /^[A-Za-z0-9_.:-]+$/.test(code) ? "判定原因待核查" : code;
}
export function taskEndReasonLabel(reason?: string | null): string {
  if (!reason) return "—";
  const map: Record<string, string> = {
    done: "采集完成正常结束",
    scan_switch: "换盘扫码自动切换结束",
    order_switch: "机台切换单号自动收尾",
    idle_timeout: "超过空闲时间自动收尾",
    edge_stop: "设备关机/停机同步结束",
    plan_remove: "批量计划移除未执行项",
    cancelled: "人工取消任务"
  };
  return map[reason] || reason;
}
export function deviceDisplayLabel(data: Workspace, id?: string | null): string {
  if (!id) return "—";
  const d = data.catalog.device.find(item => item.id === id);
  return d?.name ? `${d.name}（${d.id}）` : id;
}
export function ruleText(rule: Rule, unit?: string | null) {
  const c = rule.comparison;
  if (!c) {
    if (rule?.parameters?.source === "DEVICE_PROCESS_WIDTH") return "按设备标准间隙判定";
    return "仅采集";
  }
  const base = c.operator === "GE" ? `≥ ${ruleNumber(c.lower)}` : c.operator === "LE" ? `≤ ${ruleNumber(c.upper)}` : `${ruleNumber(c.lower)} ～ ${ruleNumber(c.upper)}`;
  const u = formatDisplayUnit(unit);
  return u ? `${base} ${u}` : base;
}
// Keep keys for unknown outcomes; an explicit changed command gets a new key.
export class Commands {
  private keys = new Map<string, string>();
  constructor(private api: ApiClient) {}
  async run<T>(path: string, body: unknown, version?: string): Promise<T> {
    const signature = JSON.stringify([path, body, version]);
    let key = this.keys.get(signature); if (!key) { key = safeRandomUUID(); this.keys.set(signature, key); }
    const result = await this.api.request<T>(path, body, { "Idempotency-Key": key, ...(version ? { "If-Match": version } : {}) });
    this.keys.delete(signature); return result;
  }
}

export const specificationLabel = (s?: Specification) => s ? `${s.code||s.id} · ${trimNumber(s.voltage_kv)}kV · ${trimNumber(s.conductor_area_mm2)}mm² · ${s.core_count}芯` : "—";

export const spoolMembers = (data: Workspace, id: string) => { const root = data.spools.find(s => s.id === id)?.canonical_spool_id || id; return data.spools.filter(s => s.id === root || s.canonical_spool_id === root).map(s => s.id); };

export interface TaskActivity {as_of:string;observation_seconds:number;task_state:string;communication:string;last_heartbeat_at:string|null;sampling:string;received_age_seconds:number|null;sample_age_seconds:number|null;latest:{record_id:string;received_at:string;sample_time:string;value:string|null;unit:string;data_status:string;receipt_status:string;quality_result:string}|null}
export const environmentLabel=(v:string)=>v==='SIMULATED'?'外部输入':v==='REAL'?'设备采集':v;

export function measurementJudgment(row: Pick<Measurement,'quality_result'|'evaluation_reason'|'receipt_status'> & {raw_payload:Pick<RawRecord,'data_status'>}){
 if(row.receipt_status!=='STORED')return '隔离记录';
 if(row.raw_payload.data_status!=='VALID')return row.raw_payload.data_status==='MISSING'?'缺测':'无效数据';
 if(row.quality_result==='PASS'||row.quality_result==='FAIL')return quality[row.quality_result];
 const reasons:Record<string,string>={RULE_MISSING:'任务未配置判定标准',DEVICE_PROCESS_WIDTH_MISSING:'设备未上报标准间隙',METHOD_NOT_APPROVED:'规则未审批',METHOD_MISMATCH:'测量方法与任务规则不一致',UNIT_MISMATCH:'单位与规则不一致',SHEATH_NOT_PROVIDED:'未携带护套配对',SHEATH_INVALID:'护套配对校验失败',SHEATH_UNAVAILABLE:'未完成护套配对'};
 return reasons[row.evaluation_reason||'']||'未判定，见详情';
}
