// Unified industrial metrology numeric formatting utilities (NUM01).
// Pure string / BigInt decimal operations avoid IEEE-754 binary floating-point drift
// while stripping PostgreSQL NUMERIC(24,10) / NUMERIC(10,3) / NUMERIC(16,4) padding zeros.

const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;

function normalizeInputString(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (Object.is(value, -0) || value === 0) return '0';
    const raw = String(value);
    if (/[eE]/.test(raw)) {
      return value.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
    }
    return raw;
  }
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

export function roundDecimalString(input: string, maxDecimals: number): string {
  const m = input.trim().match(DECIMAL_RE);
  if (!m) return input;
  const sign = m[1] === '-' ? '-' : '';
  const intDigits = m[2].replace(/^0+(?=\d)/, '');
  const fracDigits = m[3] || '';
  const decimals = Math.max(0, Math.trunc(maxDecimals));

  if (fracDigits.length <= decimals) {
    const allZero = /^0+$/.test(intDigits) && (!fracDigits || /^0+$/.test(fracDigits));
    return `${allZero ? '' : sign}${intDigits}${fracDigits ? `.${fracDigits}` : ''}`;
  }

  const kept = fracDigits.slice(0, decimals);
  const nextDigit = Number(fracDigits[decimals] || '0');
  const base = BigInt(intDigits + kept);
  const rounded = nextDigit >= 5 ? base + 1n : base;

  if (decimals === 0) {
    return `${rounded === 0n ? '' : sign}${rounded.toString()}`;
  }

  const digits = rounded.toString().padStart(decimals + 1, '0');
  const nextInt = digits.slice(0, -decimals);
  const nextFrac = digits.slice(-decimals);
  return `${rounded === 0n ? '' : sign}${nextInt}.${nextFrac}`;
}

/**
 * Tier 3: Recipe thresholds, specification nameplate values (kV, mm²), and exact deltas.
 * Strips all trailing fractional zeros without rounding any non-zero digit.
 */
export function formatNominal(value: string | number | null | undefined): string {
  const s = normalizeInputString(value);
  if (s === null) return '—';
  const m = s.match(DECIMAL_RE);
  if (!m) return s;
  const sign = m[1] === '-' ? '-' : m[1] === '+' ? '+' : '';
  const intDigits = m[2];
  const strippedFrac = (m[3] || '').replace(/0+$/, '');
  const isZero = /^0+$/.test(intDigits) && strippedFrac === '';
  if (isZero) return '0';
  return strippedFrac ? `${sign}${intDigits}.${strippedFrac}` : `${sign}${intDigits}`;
}

/**
 * Tier 1: Single measured values, task/alarm extrema (min, max, peak).
 * Strips DB padding zeros while retaining at least `minDecimals` (default 2, e.g. 3.10 mm;
 * 3 for unit === '1' roundness ratio) and preserving ALL deeper non-zero digits without rounding.
 */
export function formatMeasured(value: string | number | null | undefined, minDecimals = 2): string {
  const s = normalizeInputString(value);
  if (s === null) return '—';
  const m = s.match(DECIMAL_RE);
  if (!m) return typeof value === 'string' ? value : s;
  const rawSign = m[1] === '-' ? '-' : m[1] === '+' ? '+' : '';
  const intDigits = m[2];
  const strippedFrac = (m[3] || '').replace(/0+$/, '');
  const isZero = /^0+$/.test(intDigits) && strippedFrac === '';
  const sign = isZero ? '' : rawSign;
  const minDec = Math.max(0, Math.trunc(minDecimals));
  const frac = strippedFrac.length >= minDec ? strippedFrac : strippedFrac.padEnd(minDec, '0');
  return frac ? `${sign}${intDigits}.${frac}` : `${sign}${intDigits}`;
}

export function minDecimalsForUnit(unit?: string | null): number {
  return unit === '1' ? 3 : 2;
}

/**
 * Tier 2: Derived statistical averages / standard deviations.
 * Rounds repeating decimals (such as PostgreSQL AVG() 19-digit outputs) to `maxDecimals` (default 3)
 * and pads to `minDecimals` (default 2).
 */
export function formatStatMean(
  value: string | number | null | undefined,
  maxDecimals = 3,
  minDecimals = 2
): string {
  const s = normalizeInputString(value);
  if (s === null) return '—';
  const m = s.match(DECIMAL_RE);
  if (!m) return s;
  const rounded = roundDecimalString(s, maxDecimals);
  return formatMeasured(rounded, minDecimals);
}

/**
 * Tier 4: Meter positions and cable lengths.
 * Rounds to at most `maxDecimals` (default 2) and strips trailing zeros.
 */
export function formatMeter(value: string | number | null | undefined, maxDecimals = 2): string {
  const s = normalizeInputString(value);
  if (s === null) return '—';
  const m = s.match(DECIMAL_RE);
  if (!m) return s;
  const rounded = roundDecimalString(s, maxDecimals);
  return formatNominal(rounded);
}

/**
 * Tier 5: QMS pass / compliance rate clamping.
 * Never rounds to 100% when failed > 0 (caps at 99.99% for 2 decimals, 99.9% for 1 decimal),
 * and never rounds to 0% when passed > 0 (floors at 0.01% / 0.1%).
 */
export function clampPassRateNumber(passed: number, failed: number, decimals = 2): number | null {
  const p = Math.max(0, Number(passed) || 0);
  const f = Math.max(0, Number(failed) || 0);
  const judged = p + f;
  if (!Number.isFinite(judged) || judged <= 0) return null;
  const dec = Math.max(0, Math.trunc(decimals));
  const step = Math.pow(10, -dec);
  const raw = (p / judged) * 100;
  let rounded = Number(raw.toFixed(dec));
  if (f > 0 && rounded >= 100) {
    rounded = Number((100 - step).toFixed(dec));
  } else if (p > 0 && rounded <= 0) {
    rounded = Number(step.toFixed(dec));
  }
  return rounded;
}

export function formatPassRate(passed: number, failed: number, decimals = 2): string {
  const clamped = clampPassRateNumber(passed, failed, decimals);
  if (clamped === null) return '—';
  return `${clamped.toFixed(Math.max(0, Math.trunc(decimals)))}%`;
}

export function formatDisplayUnit(unit?: string | null): string {
  if (!unit) return '';
  return unit === '1' ? '比值' : unit;
}

/**
 * Tier 6: Suppresses redundant hover tooltips that only expose DB padding zeros (e.g. 3.1000000000).
 * Returns a tooltip string only when `rawValue` has deeper non-zero digits than `displayedValue`.
 */
export function precisionHoverTitle(
  rawValue: string | number | null | undefined,
  displayedValue: string,
  unit?: string | null
): string | undefined {
  const exact = formatNominal(rawValue);
  if (exact === '—') return undefined;
  const displayedCompact = formatNominal(displayedValue);
  if (exact === displayedCompact) return undefined;
  const u = formatDisplayUnit(unit);
  return u ? `${exact} ${u}` : exact;
}
