'use strict';
// M08 vendor defect snapshot fetcher & M04 I09 (/api/v1/evidence) uploader (IMG06).
// Supports both full same-host HTTP URLs (http://192.168.10.102:8080/pic/a.jpg)
// and baseUrl-relative paths (/pic/a.jpg), while safely skipping empty or Windows local disk paths.

const { createHash, randomUUID } = require('node:crypto');

const MAX_IMAGE_BYTES = 8388608; // 8 MiB per EvidenceMetadata schema

function compareExactDecimal(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  const sa = String(a).trim();
  const sb = String(b).trim();
  const ma = sa.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  const mb = sb.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if (!ma || !mb) return null;
  const scale = Math.max((ma[3] || '').length, (mb[3] || '').length);
  const toBig = m => {
    const raw = BigInt(m[2] + (m[3] || '').padEnd(scale, '0'));
    return m[1] === '-' && raw !== 0n ? -raw : raw;
  };
  const va = toBig(ma);
  const vb = toBig(mb);
  return va < vb ? -1 : va > vb ? 1 : 0;
}

function extractGapAvgValueForRule(record) {
  const v = record?.values?.[0];
  if (!v || v.metric_code !== 'WIRE_GAP') return v?.value;
  const rawData = record?.raw?.data;
  if (rawData && typeof rawData === 'object') {
    if (rawData.avg_gap_width !== undefined && rawData.avg_gap_width !== null && String(rawData.avg_gap_width).trim() !== '') {
      const s = String(rawData.avg_gap_width).trim();
      if (/^\d+(?:\.\d+)?$/.test(s)) return s;
    }
    if (typeof rawData.vendor_record_json === 'string' && rawData.vendor_record_json.includes('avgGapWidth')) {
      try {
        const parsed = JSON.parse(rawData.vendor_record_json);
        const avg = parsed?.avgGapWidth;
        if (avg !== undefined && avg !== null && String(avg).trim() !== '') {
          const s = String(avg).trim();
          if (/^\d+(?:\.\d+)?$/.test(s)) {
            if (rawData.gap_unit === 'cm') return String(Number(s) * 10);
            if (rawData.gap_unit === 'm') return String(Number(s) * 1000);
            if (rawData.gap_unit !== 'UNKNOWN') return s;
          }
        }
      } catch {}
    }
  }
  return v.value;
}

function isRecordRuleFailure(record, ruleSnapshot) {
  if (!record || typeof record !== 'object') {
    return { isFail: false, reason: 'INVALID_RECORD_SKIPPED' };
  }
  if (record.data_status !== undefined && record.data_status !== 'VALID') {
    return { isFail: false, reason: 'NON_VALID_RECORD_SKIPPED' };
  }
  const val = record.values?.[0]?.value;
  if (val === null || val === undefined || val === '') {
    return { isFail: false, reason: 'MISSING_VALUE_SKIPPED' };
  }
  const judgedVal = extractGapAvgValueForRule(record);
  const isDeviceRule = !ruleSnapshot
    || typeof ruleSnapshot !== 'object'
    || !ruleSnapshot.comparison
    || ruleSnapshot.parameters?.source === 'DEVICE_PROCESS_WIDTH';
  const srcRes = record.values?.[0]?.source_quality_result;
  if (isDeviceRule) {
    if (srcRes === 'FAIL') {
      return { isFail: true, reason: null };
    }
    if (srcRes === 'PASS') {
      return { isFail: false, reason: 'PASS_RECORD_SKIPPED' };
    }
    if (
      ruleSnapshot?.parameters?.source === 'DEVICE_PROCESS_WIDTH' &&
      record.raw?.data &&
      typeof record.raw.data === 'object' &&
      'process_width' in record.raw.data &&
      (record.raw.data.process_width === null || record.raw.data.process_width === undefined)
    ) {
      return { isFail: false, reason: 'DEVICE_PROCESS_WIDTH_MISSING_SKIPPED' };
    }
  }
  if (ruleSnapshot === undefined) {
    return { isFail: true, reason: null };
  }
  const c = ruleSnapshot && typeof ruleSnapshot === 'object' ? ruleSnapshot.comparison : null;
  if (!c || typeof c !== 'object') {
    return { isFail: false, reason: 'UNAPPROVED_RULE_SKIPPED' };
  }
  if (c.operator === 'GE') {
    const cmp = compareExactDecimal(judgedVal, c.lower);
    if (cmp === null) return { isFail: false, reason: 'INVALID_RULE_BOUND_SKIPPED' };
    return cmp < 0 ? { isFail: true, reason: null } : { isFail: false, reason: 'PASS_RECORD_SKIPPED' };
  }
  if (c.operator === 'LE') {
    const cmp = compareExactDecimal(judgedVal, c.upper);
    if (cmp === null) return { isFail: false, reason: 'INVALID_RULE_BOUND_SKIPPED' };
    return cmp > 0 ? { isFail: true, reason: null } : { isFail: false, reason: 'PASS_RECORD_SKIPPED' };
  }
  const cmpLo = c.lower !== null && c.lower !== undefined ? compareExactDecimal(judgedVal, c.lower) : 0;
  const cmpHi = c.upper !== null && c.upper !== undefined ? compareExactDecimal(judgedVal, c.upper) : 0;
  if (cmpLo === null || cmpHi === null) return { isFail: false, reason: 'INVALID_RULE_BOUND_SKIPPED' };
  return cmpLo < 0 || cmpHi > 0
    ? { isFail: true, reason: null }
    : { isFail: false, reason: 'PASS_RECORD_SKIPPED' };
}

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

function resolveVendorImageUrl(baseUrl, buildPicPath, options = {}) {
  if (typeof buildPicPath !== 'string' || !buildPicPath.trim()) {
    return { url: null, skipReason: 'EMPTY' };
  }
  const raw = buildPicPath.trim();

  // Field equipment still configured with Windows local disk / UNC path instead of HTTP static path
  if (/^[A-Za-z]:[\\/]/.test(raw) || /^\\\\/.test(raw)) {
    return { url: null, skipReason: 'LOCAL_DISK_PATH_UNSUPPORTED' };
  }
  if (/^\/\//.test(raw)) {
    return { url: null, skipReason: 'CROSS_HOST_BLOCKED' };
  }

  let vendorApiOrigin = null;
  try {
    const apiBase = new URL(baseUrl);
    if (['http:', 'https:'].includes(apiBase.protocol) && !apiBase.username && !apiBase.password) {
      vendorApiOrigin = apiBase.origin;
    }
  } catch {}

  let base;
  try {
    base = new URL(options.imageBaseUrl || baseUrl);
  } catch {
    return { url: null, skipReason: 'INVALID_BASE_URL', sameOriginAsVendorApi: false };
  }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    return { url: null, skipReason: 'INVALID_BASE_URL', sameOriginAsVendorApi: false };
  }

  const allowedHosts = new Set([
    base.hostname.toLowerCase(),
    ...((options.allowedImageHosts || []).map(h => String(h).trim().toLowerCase()).filter(Boolean)),
  ]);

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    let target;
    try {
      target = new URL(raw);
    } catch {
      return { url: null, skipReason: 'INVALID_URL', sameOriginAsVendorApi: false };
    }
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      return { url: null, skipReason: 'UNSUPPORTED_PROTOCOL', sameOriginAsVendorApi: false };
    }
    if (!allowedHosts.has(target.hostname.toLowerCase())) {
      return { url: null, skipReason: 'CROSS_HOST_BLOCKED', sameOriginAsVendorApi: false };
    }
    return {
      url: target.toString(),
      skipReason: null,
      sameOriginAsVendorApi: vendorApiOrigin !== null && target.origin === vendorApiOrigin,
    };
  }

  let resolved;
  try {
    resolved = new URL(raw, base);
  } catch {
    return { url: null, skipReason: 'INVALID_URL', sameOriginAsVendorApi: false };
  }
  if (resolved.origin !== base.origin) {
    return { url: null, skipReason: 'CROSS_HOST_BLOCKED', sameOriginAsVendorApi: false };
  }
  return {
    url: resolved.toString(),
    skipReason: null,
    sameOriginAsVendorApi: vendorApiOrigin !== null && resolved.origin === vendorApiOrigin,
  };
}

function extractBuildPicPath(vendorRow, record) {
  if (vendorRow && typeof vendorRow.buildPicPath === 'string') {
    return vendorRow.buildPicPath;
  }
  const rawJson = record?.raw?.data?.vendor_record_json;
  if (typeof rawJson === 'string' && rawJson.includes('buildPicPath')) {
    try {
      const parsed = JSON.parse(rawJson);
      if (typeof parsed?.buildPicPath === 'string') return parsed.buildPicPath;
    } catch {
      return '';
    }
  }
  return '';
}

function buildMultipartEvidenceBody(metadata, fileBytes, sourceReference) {
  const boundary = '----HuiyanEvidence' + randomUUID().replace(/-/g, '');
  const ext = metadata.content_type === 'image/png' ? 'png' : 'jpg';
  const parts = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(metadata)}\r\n`,
      'utf8'
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="evidence.${ext}"\r\nContent-Type: ${metadata.content_type}\r\n\r\n`,
      'utf8'
    ),
    fileBytes,
    Buffer.from('\r\n', 'utf8'),
  ];
  if (typeof sourceReference === 'string' && sourceReference.trim()) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="source_reference"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${sourceReference.trim().slice(0, 512)}\r\n`,
        'utf8'
      )
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(parts),
  };
}

async function fetchBoundedImage(url, headers = {}, timeoutMs = 8000) {
  const r = await fetch(url, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) {
    const err = new Error(`VENDOR_IMAGE_HTTP_${r.status}`);
    err.status = r.status;
    err.retryable = r.status >= 500 || r.status === 429 || r.status === 404;
    throw err;
  }
  const reader = r.body?.getReader ? r.body.getReader() : null;
  if (!reader) {
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) {
      const err = new Error('VENDOR_IMAGE_TOO_LARGE');
      err.retryable = false;
      throw err;
    }
    return buf;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel().catch(() => {});
      const err = new Error('VENDOR_IMAGE_TOO_LARGE');
      err.retryable = false;
      throw err;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function syncRecordEvidence({
  baseUrl,
  platformUrl,
  platformToken,
  deviceId,
  environment,
  vendorHeaders = {},
  imageHeaders = {},
  record,
  vendorRow,
  ruleSnapshot,
  timeoutMs = 8000,
  imageBaseUrl,
  allowedImageHosts,
  beforePlatformUpload,
  imageCache,
}) {
  if (record && (record.data_status !== undefined || ruleSnapshot !== undefined)) {
    const evalCheck = isRecordRuleFailure(record, ruleSnapshot);
    if (!evalCheck.isFail) {
      return { status: 'SKIPPED', permanent: true, reason: evalCheck.reason };
    }
  }
  const rawPicPath = extractBuildPicPath(vendorRow, record);
  const resolved = resolveVendorImageUrl(baseUrl, rawPicPath, { imageBaseUrl, allowedImageHosts });
  if (!resolved.url) {
    return { status: 'SKIPPED', permanent: true, reason: resolved.skipReason };
  }

  // Never forward vendor API credentials to a different origin/port static server.
  const requestHeaders = resolved.sameOriginAsVendorApi ? vendorHeaders : imageHeaders;
  let imageBytes;
  if (imageCache instanceof Map) {
    const cacheKey = resolved.url;
    let pendingFetch = imageCache.get(cacheKey);
    if (pendingFetch) {
      imageCache.delete(cacheKey);
      imageCache.set(cacheKey, pendingFetch);
    } else {
      while (imageCache.size >= 24) {
        const oldestKey = imageCache.keys().next().value;
        if (oldestKey === undefined) break;
        imageCache.delete(oldestKey);
      }
      pendingFetch = fetchBoundedImage(cacheKey, requestHeaders, timeoutMs).catch(err => {
        if (imageCache.get(cacheKey) === pendingFetch) imageCache.delete(cacheKey);
        throw err;
      });
      imageCache.set(cacheKey, pendingFetch);
    }
    imageBytes = await pendingFetch;
    if (imageBytes.length === 0 && imageCache.get(cacheKey) === pendingFetch) {
      imageCache.delete(cacheKey);
    }
  } else {
    imageBytes = await fetchBoundedImage(resolved.url, requestHeaders, timeoutMs);
  }
  if (imageBytes.length === 0) {
    const err = new Error('EMPTY_IMAGE_BODY');
    err.retryable = true;
    throw err;
  }

  const contentType = detectImageMime(imageBytes);
  if (!contentType) {
    return { status: 'SKIPPED', permanent: true, reason: 'UNSUPPORTED_IMAGE_FORMAT' };
  }

  const sha256 = createHash('sha256').update(imageBytes).digest('hex');
  const uploadId =
    'ev-' +
    createHash('sha256')
      .update(JSON.stringify([deviceId, record.record_id, sha256]))
      .digest('hex')
      .slice(0, 40);

  const metadata = {
    schema_version: '1.0',
    upload_id: uploadId,
    device_id: deviceId,
    data_environment: environment,
    source_record_key: record.record_id,
    captured_at: record.sample_time || null,
    content_type: contentType,
    byte_size: imageBytes.length,
    sha256,
    evidence_kind: 'IMAGE',
  };

  const multipart = buildMultipartEvidenceBody(metadata, imageBytes, rawPicPath);
  if (typeof beforePlatformUpload === 'function') {
    await beforePlatformUpload();
  }
  const resp = await fetch(platformUrl.replace(/\/$/, '') + '/api/v1/evidence', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + platformToken,
      'Content-Type': multipart.contentType,
    },
    body: multipart.body,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });

  let payload = null;
  try {
    payload = await resp.json();
  } catch {}

  if (!resp.ok || payload?.code !== 'OK' || !payload?.data) {
    const err = new Error(payload?.code || `PLATFORM_EVIDENCE_HTTP_${resp.status}`);
    err.status = resp.status;
    err.retryable = resp.status >= 500 || resp.status === 429;
    throw err;
  }

  return {
    status: 'UPLOADED',
    permanent: true,
    evidence_id: payload.data.evidence_id,
    duplicate: Boolean(payload.data.duplicate),
    sha256,
  };
}

module.exports = {
  MAX_IMAGE_BYTES,
  compareExactDecimal,
  isRecordRuleFailure,
  detectImageMime,
  resolveVendorImageUrl,
  extractBuildPicPath,
  buildMultipartEvidenceBody,
  syncRecordEvidence,
};
