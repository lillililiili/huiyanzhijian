import { ApiError, type ApiClient, type Measurement, type Page } from "./api";
import { csvCell } from "../ui/download";

const PAGE_INTERVAL_MS = 200;
const RETRIES = 3;
const csvHeader = ["采样时间（北京时间）","任务单号","设备","指标","来源米数(m)","当时线速度(m/min)","实测值","单位","标准间隙上限(mm)","数据有效性","判定结论","判定说明","接收时间（北京时间）","查询截止（北京时间）","记录编号"];

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function requestPage(api: ApiClient, path: string, signal: AbortSignal, progress: (value:string)=>void) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await api.request<Page<Measurement>>(path, undefined, {}, signal);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 429 || attempt >= RETRIES) throw error;
      const wait = Math.max(PAGE_INTERVAL_MS, error.retryAfterMs ?? 1000 * 2 ** attempt);
      if (wait > 120000) throw error;
      progress("请求较多，" + Math.ceil(wait / 1000) + " 秒后自动重试（" + (attempt + 1) + "/" + RETRIES + "）");
      await pause(wait, signal);
    }
  }
}

/** 复用首屏签名游标。逐页编码，全部校验通过后才交给浏览器下载。 */
export async function buildMeasurementExport(
  api: ApiClient, search: URLSearchParams, first: Page<Measurement>, format: "json" | "csv",
  csvValues: (row: Measurement) => unknown[], signal: AbortSignal, progress: (value:string)=>void,
) {
  const json = format === "json";
  const parts: BlobPart[] = [json
    ? JSON.stringify({as_of:first.as_of, filters:Object.fromEntries(search), scope:first.scope}).slice(0,-1) + ',"records":['
    : "\uFEFF" + csvHeader.map(csvCell).join(",")];
  const query = new URLSearchParams(search);
  query.set("export", "1");
  query.set("limit", "100");
  const ids = new Set<string>(), cursors = new Set<string>();
  const invalid = () => new Error("记录不完整或查询范围已变化，请刷新查询后重试。");
  let page = first;
  const exact = first.total != null && !first.total_capped;
  for (;;) {
    signal.throwIfAborted();
    if (page.as_of !== first.as_of || page.total !== first.total || page.scope?.scope_hash !== first.scope?.scope_hash) throw invalid();
    const chunk = page.items.map(row => {
      if (!row.id || ids.has(row.id)) throw invalid();
      ids.add(row.id);
      return json ? (ids.size > 1 ? "," : "") + JSON.stringify(row) : "\r\n" + csvValues(row).map(csvCell).join(",");
    }).join("");
    // 大批量导出不保留原始响应，也不拼接整份 JSON 长字符串。
    parts.push(ids.size > 1000 ? new Blob([chunk]) : chunk);
    progress("已读取 " + ids.size + (exact ? " / " + first.total : "") + " 条");
    if (!page.has_more) break;
    if (!page.items.length || !page.next_cursor || cursors.has(page.next_cursor)) throw invalid();
    if (cursors.size) await pause(PAGE_INTERVAL_MS, signal);
    cursors.add(page.next_cursor);
    query.set("cursor", page.next_cursor);
    page = await requestPage(api, "/measurements?" + query, signal, progress);
  }
  if (exact && ids.size !== first.total) throw invalid();
  if (json) parts.push("]}");
  return ids.size > 1000 ? new Blob(parts) : parts.join("");
}
