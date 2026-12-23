import type { Rule } from './api';
import { formatDisplayUnit, formatMeasured, formatMeter, minDecimalsForUnit } from '../shared/numericFormat';

function shiftPositiveDecimal(raw: string, shiftRight: number): string | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const intPart = m[1];
  const fracPart = m[2] || '';
  if (shiftRight === 0) return fracPart ? `${intPart}.${fracPart}` : intPart;
  const paddedFrac = fracPart.padEnd(shiftRight, '0');
  const nextInt = (intPart + paddedFrac.slice(0, shiftRight)).replace(/^0+(?=\d)/, '');
  const nextFrac = paddedFrac.slice(shiftRight).replace(/0+$/, '');
  return nextFrac ? `${nextInt}.${nextFrac}` : nextInt;
}

export function extractMeasurementProcessWidth(rawPayload: unknown): string | null {
  const rawData = (rawPayload as { raw?: { data?: Record<string, unknown> } } | null | undefined)?.raw?.data;
  if (!rawData || typeof rawData !== 'object') return null;
  let candidate: unknown = rawData.process_width;
  if ((candidate === undefined || candidate === null) && typeof rawData.vendor_record_json === 'string' && rawData.vendor_record_json.includes('processWidth')) {
    try {
      const parsed = JSON.parse(rawData.vendor_record_json) as Record<string, unknown>;
      const rawPw = parsed?.processWidth;
      if (rawPw !== null && rawPw !== undefined && rawPw !== '') {
        if (rawData.gap_unit === 'UNKNOWN') return null;
        const shift = rawData.gap_unit === 'cm' ? 1 : rawData.gap_unit === 'm' ? 3 : 0;
        candidate = shiftPositiveDecimal(String(rawPw), shift);
      }
    } catch {
      return null;
    }
  }
  if (candidate === null || candidate === undefined || candidate === '') return null;
  const text = String(candidate).trim();
  if (!/^\d+(\.\d+)?$/.test(text) || Number(text) <= 0) return null;
  const compact = compactDecimal(text);
  return compact === '—' ? null : compact;
}

export function extractMeasurementAvgGapWidth(recordOrRawPayload: unknown): string | null {
  const obj = recordOrRawPayload as { frame_avg_value?: unknown; raw_payload?: unknown; raw?: { data?: Record<string, unknown> } } | null | undefined;
  if (!obj || typeof obj !== 'object') return null;
  const direct = obj.frame_avg_value;
  if (direct !== undefined && direct !== null && String(direct).trim() !== '') {
    const s = String(direct).trim();
    if (/^\d+(\.\d+)?$/.test(s)) {
      const c = compactDecimal(s);
      if (c !== '—') return c;
    }
  }
  const rawPayload = (obj.raw_payload ?? obj) as { raw?: { data?: Record<string, unknown> } } | undefined;
  const rawData = rawPayload?.raw?.data;
  if (!rawData || typeof rawData !== 'object') return null;
  let candidate: unknown = rawData.avg_gap_width;
  if ((candidate === undefined || candidate === null || candidate === '') && typeof rawData.vendor_record_json === 'string' && rawData.vendor_record_json.includes('avgGapWidth')) {
    try {
      const parsed = JSON.parse(rawData.vendor_record_json) as Record<string, unknown>;
      const rawAvg = parsed?.avgGapWidth;
      if (rawAvg !== null && rawAvg !== undefined && rawAvg !== '') {
        if (rawData.gap_unit === 'UNKNOWN') return null;
        const shift = rawData.gap_unit === 'cm' ? 1 : rawData.gap_unit === 'm' ? 3 : 0;
        candidate = shiftPositiveDecimal(String(rawAvg), shift);
      }
    } catch {
      return null;
    }
  }
  if (candidate === null || candidate === undefined || candidate === '') return null;
  const text = String(candidate).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const compact = compactDecimal(text);
  return compact === '—' ? null : compact;
}

export function extractMeasurementCoreSpeed(rawPayload: unknown): string | null {
  const rawData = (rawPayload as { raw?: { data?: Record<string, unknown> } } | null | undefined)?.raw?.data;
  if (!rawData || typeof rawData !== 'object') return null;
  let candidate: unknown = rawData.coreSpeed;
  if (candidate === undefined && typeof rawData.vendor_record_json === 'string' && rawData.vendor_record_json.includes('coreSpeed')) {
    try {
      const parsed = JSON.parse(rawData.vendor_record_json) as Record<string, unknown>;
      candidate = parsed?.coreSpeed;
    } catch {
      return null;
    }
  }
  if (candidate === null || candidate === undefined || candidate === '') return null;
  if (typeof candidate === 'number') {
    if (!Number.isFinite(candidate) || candidate < 0) return null;
    const formatted = formatMeter(candidate, 2);
    return formatted === '—' ? null : formatted;
  }
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
    const formatted = formatMeter(trimmed, 2);
    return formatted === '—' ? null : formatted;
  }
  return null;
}

// String-only formatting: retain every non-zero decimal digit in the source value.
export function compactDecimal(value: string | null | undefined): string {
  if (value == null || value === '') return '—';
  const trimmed = value.trim();
  if (!/^[+-]?\d+\.\d+$/.test(trimmed)) return value;
  const stripped = trimmed.replace(/0+$/, '').replace(/\.$/, '');
  return stripped === '-0' || stripped === '+0' ? '0' : stripped;
}

// Industrial measured-value formatting: strip DB padding zeros while retaining at least `minDecimals` (default 2, e.g. 0.01 mm) and every deeper non-zero digit without rounding.
export function formatMeasuredValue(value: string | null | undefined, minDecimals = 2): string {
  if (value == null || value === '') return '—';
  return formatMeasured(value, minDecimals);
}

export function formatMeasuredWithUnit(value: string | null | undefined, unit?: string | null): string {
  if (value == null || value === '') return '—';
  const formatted = formatMeasured(value, minDecimalsForUnit(unit));
  if (formatted === '—') return '—';
  const u = formatDisplayUnit(unit);
  return u ? `${formatted} ${u}` : formatted;
}

export function detectionLimit(rule: Rule | undefined, unit: string): string {
  const c = rule?.comparison;
  if (!c) return rule?.parameters?.source === 'DEVICE_PROCESS_WIDTH' ? '按设备标准间隙' : '仅采集';
  const u = formatDisplayUnit(unit);
  const suffix = u ? ` ${u}` : '';
  if (c.operator === 'GE' && c.lower != null) return `≥ ${compactDecimal(c.lower)}${suffix}`;
  if (c.operator === 'LE' && c.upper != null) return `≤ ${compactDecimal(c.upper)}${suffix}`;
  if (c.lower != null && c.upper != null) return `${compactDecimal(c.lower)} – ${compactDecimal(c.upper)}${suffix}`;
  return '规则待核对';
}
