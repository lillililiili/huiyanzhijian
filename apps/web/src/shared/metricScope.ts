export const ALL_METRIC_CODES = [
  "SHIELD_OVERLAP_RATE",
  "WIRE_GAP",
  "OVALITY",
  "SHEATH_THICKNESS",
] as const;

export type MetricCode = (typeof ALL_METRIC_CODES)[number];

export const DEFAULT_ENABLED_METRICS: readonly MetricCode[] = ["WIRE_GAP"];

const SHORT_TO_CODE: Record<string, MetricCode> = {
  dg: "SHIELD_OVERLAP_RATE",
  jx: "WIRE_GAP",
  by: "OVALITY",
  ht: "SHEATH_THICKNESS",
};

const CODE_TO_SHORT: Record<MetricCode, string> = {
  SHIELD_OVERLAP_RATE: "dg",
  WIRE_GAP: "jx",
  OVALITY: "by",
  SHEATH_THICKNESS: "ht",
};

const METRIC_LABELS: Record<MetricCode, string> = {
  SHIELD_OVERLAP_RATE: "金属屏蔽搭盖率",
  WIRE_GAP: "铜丝屏蔽间隙",
  OVALITY: "电缆不圆度",
  SHEATH_THICKNESS: "护套厚度",
};

const SHORT_LABELS: Record<MetricCode, string> = {
  SHIELD_OVERLAP_RATE: "搭盖率",
  WIRE_GAP: "铜丝间隙",
  OVALITY: "不圆度",
  SHEATH_THICKNESS: "护套厚度",
};

const DETECTION_NAV_LABELS: Record<MetricCode, string> = {
  SHIELD_OVERLAP_RATE: "金属屏蔽搭盖率检测",
  WIRE_GAP: "铜丝屏蔽相邻铜丝间隙检测",
  OVALITY: "电缆不圆度检测",
  SHEATH_THICKNESS: "护套厚度检测",
};

function readEnvMetricConfig(): string | undefined {
  if (typeof process !== "undefined" && process.env && "VITE_ENABLED_METRICS" in process.env) {
    return process.env.VITE_ENABLED_METRICS;
  }
  const metaEnv = (import.meta as { env?: Record<string, string | undefined> }).env;
  if (metaEnv && "VITE_ENABLED_METRICS" in metaEnv) return metaEnv.VITE_ENABLED_METRICS;
  return undefined;
}

export function enabledMetrics(raw?: string): MetricCode[] {
  const source = raw !== undefined ? raw : readEnvMetricConfig();
  const trimmed = source?.trim() ?? "";
  if (!trimmed) return [...DEFAULT_ENABLED_METRICS];
  if (trimmed.toUpperCase() === "ALL" || trimmed === "*") return [...ALL_METRIC_CODES];
  const chosen = new Set<MetricCode>();
  for (const token of trimmed.split(/[,;\s]+/).filter(Boolean)) {
    const mapped =
      SHORT_TO_CODE[token.toLowerCase()] ??
      (ALL_METRIC_CODES.includes(token.toUpperCase() as MetricCode)
        ? (token.toUpperCase() as MetricCode)
        : undefined);
    if (!mapped) throw new Error(`VITE_ENABLED_METRICS 包含未知检测项：${token}`);
    chosen.add(mapped);
  }
  const ordered = ALL_METRIC_CODES.filter(code => chosen.has(code));
  if (!ordered.length) return [...DEFAULT_ENABLED_METRICS];
  return ordered;
}

export function isAllMetricsEnabled(raw?: string): boolean {
  return enabledMetrics(raw).length === ALL_METRIC_CODES.length;
}

export function isWireGapOnlyMode(raw?: string): boolean {
  const list = enabledMetrics(raw);
  return list.length === 1 && list[0] === "WIRE_GAP";
}

export function isMetricEnabled(code: string, raw?: string): boolean {
  return enabledMetrics(raw).includes(code as MetricCode);
}

export function isDualGaugeEnabled(raw?: string): boolean {
  return isMetricEnabled("OVALITY", raw) || isMetricEnabled("SHEATH_THICKNESS", raw);
}

export function isDeviceMetricEnabled(deviceMetricCode: string, raw?: string): boolean {
  return (
    isMetricEnabled(deviceMetricCode, raw) ||
    (deviceMetricCode === "OVALITY" && isMetricEnabled("SHEATH_THICKNESS", raw))
  );
}

export function enabledMetricNames(raw?: string): Record<string, string> {
  return Object.fromEntries(enabledMetrics(raw).map(code => [code, METRIC_LABELS[code]]));
}

export function enabledMetricShortLabels(raw?: string): Record<string, string> {
  return Object.fromEntries(enabledMetrics(raw).map(code => [code, SHORT_LABELS[code]]));
}

export function enabledShortCodes(raw?: string): Record<string, string> {
  return Object.fromEntries(enabledMetrics(raw).map(code => [CODE_TO_SHORT[code], code]));
}

export function defaultDetectionShortCode(raw?: string): string {
  return CODE_TO_SHORT[enabledMetrics(raw)[0]];
}

export function enabledDetectionNavItems(raw?: string): Array<[string, string]> {
  return enabledMetrics(raw).map(code => [
    `detection?metric=${CODE_TO_SHORT[code]}`,
    DETECTION_NAV_LABELS[code],
  ]);
}

export function metricsPageTitle(raw?: string): string {
  return isAllMetricsEnabled(raw) ? "四项检测指标" : "检测指标";
}

export function sidebarMetricTagline(raw?: string): string {
  const list = enabledMetrics(raw);
  if (list.length === ALL_METRIC_CODES.length) return "聚焦四项关键量测指标";
  if (list.length === 1) return `聚焦${METRIC_LABELS[list[0]]}关键量测`;
  return `聚焦${list.length}项关键量测指标`;
}

export function recipeStandardSummaryNote(raw?: string): string {
  if (isAllMetricsEnabled(raw)) {
    return "标准：搭盖率≥10%、间隙≤3 mm、不圆度≤8%、护套厚度≥标准值×95%。";
  }
  const parts: string[] = [];
  if (isMetricEnabled("SHIELD_OVERLAP_RATE", raw)) parts.push("搭盖率≥10%");
  if (isMetricEnabled("WIRE_GAP", raw)) parts.push("铜丝屏蔽间隙≤3 mm");
  if (isMetricEnabled("OVALITY", raw)) parts.push("不圆度≤8%");
  if (isMetricEnabled("SHEATH_THICKNESS", raw)) parts.push("护套厚度≥标准值×95%");
  const sheathExtra = isMetricEnabled("SHEATH_THICKNESS", raw) ? "" : "";
  return `标准：${parts.join("、")}。${sheathExtra}`;
}

export interface ScopedCatalogShape {
  device: Array<{ id: string; metric_code: string; process_id: string; line_id: string }>;
  recipes: Array<{ metric_code: string }>;
  inspection_process: Array<{ id: string }>;
  production_line: Array<{ id: string }>;
  specification_applicability: Array<{ process_id: string; metric_code: string }>;
}

export function filterCatalogByMetrics<T extends ScopedCatalogShape>(catalog: T, raw?: string): T {
  if (isAllMetricsEnabled(raw)) return catalog;
  const device = catalog.device.filter(d => isDeviceMetricEnabled(d.metric_code, raw)) as T["device"];
  const recipes = catalog.recipes.filter(r => isMetricEnabled(r.metric_code, raw)) as T["recipes"];
  const specification_applicability = catalog.specification_applicability.filter(a =>
    isDeviceMetricEnabled(a.metric_code, raw)
  ) as T["specification_applicability"];
  const processIds = new Set([
    ...device.map(d => d.process_id),
    ...specification_applicability.map(a => a.process_id),
  ]);
  const inspection_process = (
    processIds.size
      ? catalog.inspection_process.filter(p => processIds.has(p.id))
      : catalog.inspection_process
  ) as T["inspection_process"];
  const lineIds = new Set(device.map(d => d.line_id));
  const production_line = (
    lineIds.size ? catalog.production_line.filter(l => lineIds.has(l.id)) : catalog.production_line
  ) as T["production_line"];
  return {
    ...catalog,
    device,
    recipes,
    specification_applicability,
    inspection_process,
    production_line,
  };
}

export function filterWorkspaceByMetrics<
  T extends {
    catalog: ScopedCatalogShape;
    tasks: Array<{ metric_code: string; simultaneous_tasks?: Array<{ metric_code: string }> }>;
    devices: Array<{ device_id: string }>;
  }
>(workspace: T, raw?: string): T {
  if (isAllMetricsEnabled(raw)) return workspace;
  const catalog = filterCatalogByMetrics(workspace.catalog, raw);
  const tasks = workspace.tasks
    .filter(t => isMetricEnabled(t.metric_code, raw))
    .map(t =>
      t.simultaneous_tasks
        ? { ...t, simultaneous_tasks: t.simultaneous_tasks.filter(s => isMetricEnabled(s.metric_code, raw)) }
        : t
    ) as T["tasks"];
  const allowedDeviceIds = new Set(catalog.device.map(d => d.id));
  const devices = (
    workspace.catalog.device.length
      ? workspace.devices.filter(d => allowedDeviceIds.has(d.device_id))
      : workspace.devices
  ) as T["devices"];
  return { ...workspace, catalog, tasks, devices };
}
