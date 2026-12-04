import type { Rule } from './api';

// String-only formatting: retain every non-zero decimal digit in the source value.
export function compactDecimal(value: string | null | undefined): string {
  if (value == null || value === '') return '—';
  if (!/^[+-]?\d+\.\d+$/.test(value)) return value;
  return value.replace(/0+$/, '').replace(/\.$/, '');
}

// Industrial measured-value formatting: strip DB padding zeros while retaining at least `minDecimals` (default 2, e.g. 0.01 mm) and every deeper non-zero digit without rounding.
export function formatMeasuredValue(value: string | null | undefined, minDecimals = 2): string {
  if (value == null || value === '') return '—';
  const trimmed = value.trim();
  const m = trimmed.match(/^([+-]?\d+)(?:\.(\d+))?$/);
  if (!m) return value;
  const intPart = m[1];
  const strippedFrac = (m[2] || '').replace(/0+$/, '');
  const frac = strippedFrac.length >= minDecimals ? strippedFrac : strippedFrac.padEnd(minDecimals, '0');
  return frac ? `${intPart}.${frac}` : intPart;
}

export function detectionLimit(rule: Rule | undefined, unit: string): string {
  const c = rule?.comparison;
  if (!c) return '仅采集';
  if (c.operator === 'GE' && c.lower != null) return `≥ ${compactDecimal(c.lower)} ${unit}`;
  if (c.operator === 'LE' && c.upper != null) return `≤ ${compactDecimal(c.upper)} ${unit}`;
  if (c.lower != null && c.upper != null) return `${compactDecimal(c.lower)} – ${compactDecimal(c.upper)} ${unit}`;
  return '规则待核对';
}
