import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { lock, pool, timestamp, transaction } from '../../infrastructure/db';
import { instantMicros } from '../../infrastructure/canonical';
import { ApiError, object, requireValue } from '../../infrastructure/errors';
import { parseJson, validate } from '../../infrastructure/schema';
import { allow, deviceScope, type Actor, type Context } from '../m00-identity/api';
import type { CatalogApi } from '../m01-catalog/api';
import { currentMetricScope } from '../../infrastructure/metric-scope';

export const MAX_EVIDENCE_BYTES = 8388608; // 8 MiB per device-ingestion.schema.json EvidenceMetadata
export const MAX_IMAGE_DIMENSION = 16384;

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ParsedEvidenceUpload {
  metadata: {
    schema_version: '1.0';
    upload_id: string;
    device_id: string;
    data_environment: 'SIMULATED' | 'REAL';
    source_record_key: string;
    captured_at: string | null;
    content_type: 'image/png' | 'image/jpeg';
    byte_size: number;
    sha256: string;
    evidence_kind: 'IMAGE';
  };
  fileBytes: Buffer;
  sourceReference: string | null;
}

export function resolveEvidenceStorageDir(): string {
  if (process.env.EVIDENCE_STORAGE_DIR && process.env.EVIDENCE_STORAGE_DIR.trim()) {
    return resolve(process.env.EVIDENCE_STORAGE_DIR.trim());
  }
  const cwd = process.cwd();
  if (existsSync(resolve(cwd, 'apps', 'platform'))) {
    return resolve(cwd, 'runtime', 'evidence');
  }
  return resolve(cwd, '..', '..', 'runtime', 'evidence');
}

function safePathSegment(input: string): string {
  const cleaned = input.replace(/[^A-Za-z0-9._-]/g, '_');
  requireValue(cleaned.length > 0 && cleaned !== '.' && cleaned !== '..', 'REQUEST_INVALID', '存储作用域标识无效');
  return cleaned;
}

export function resolveInsideBase(baseDir: string, storageKey: string): string {
  const normalizedBase = resolve(baseDir);
  const fullPath = resolve(normalizedBase, storageKey);
  const prefix = normalizedBase.endsWith(sep) ? normalizedBase : normalizedBase + sep;
  requireValue(fullPath.startsWith(prefix), 'ACCESS_DENIED', '证据存储路径越界', 403);
  return fullPath;
}

export function detectImageContentType(bytes: Buffer): 'image/png' | 'image/jpeg' | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

/**
 * Validates complete structural integrity and bounded dimensions of PNG / JPEG images
 * so truncated or malformed payloads cannot be marked AVAILABLE.
 */
export function validateImageStructure(bytes: Buffer, contentType: 'image/png' | 'image/jpeg') {
  if (contentType === 'image/png') {
    requireValue(detectImageContentType(bytes) === 'image/png' && bytes.length >= 33, 'RECORD_INVALID', 'PNG文件结构不完整');
    let offset = 8;
    let sawIhdr = false;
    let sawIdat = false;
    let sawIend = false;
    while (offset < bytes.length) {
      requireValue(!sawIend && offset + 12 <= bytes.length, 'RECORD_INVALID', 'PNG数据块被截断或包含尾部脏数据');
      const chunkLen = bytes.readUInt32BE(offset);
      const chunkEnd = offset + 12 + chunkLen;
      requireValue(chunkEnd <= bytes.length, 'RECORD_INVALID', 'PNG数据块长度超出文件末尾（截断图像）');
      const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      requireValue(/^[A-Za-z]{4}$/.test(type), 'RECORD_INVALID', 'PNG数据块标识不合法');
      const expectedCrc = bytes.readUInt32BE(offset + 8 + chunkLen);
      const actualCrc = crc32(bytes.subarray(offset + 4, offset + 8 + chunkLen));
      requireValue(actualCrc === expectedCrc, 'RECORD_INVALID', `PNG数据块(${type})CRC校验失败`);

      if (!sawIhdr) {
        requireValue(type === 'IHDR' && chunkLen === 13, 'RECORD_INVALID', 'PNG首块必须为13字节IHDR');
        const width = bytes.readUInt32BE(offset + 8);
        const height = bytes.readUInt32BE(offset + 12);
        requireValue(
          width >= 1 && width <= MAX_IMAGE_DIMENSION && height >= 1 && height <= MAX_IMAGE_DIMENSION,
          'RECORD_INVALID',
          'PNG图像尺寸超出允许范围'
        );
        sawIhdr = true;
      } else if (type === 'IDAT') {
        if (chunkLen > 0) sawIdat = true;
      } else if (type === 'IEND') {
        requireValue(chunkLen === 0, 'RECORD_INVALID', 'PNG结束块IEND长度必须为0');
        sawIend = true;
      }
      offset = chunkEnd;
    }
    requireValue(sawIhdr && sawIdat && sawIend && offset === bytes.length, 'RECORD_INVALID', 'PNG缺少图像数据或结束块IEND');
    return;
  }

  // image/jpeg structural validation: SOI -> segments (including SOF with valid dimensions) -> SOS -> EOI (FF D9)
  requireValue(detectImageContentType(bytes) === 'image/jpeg' && bytes.length >= 20, 'RECORD_INVALID', 'JPEG文件结构不完整');
  let offset = 2;
  let sawSof = false;
  let sawEoi = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new ApiError(400, 'RECORD_INVALID', 'JPEG段标记损坏');
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    requireValue(offset < bytes.length, 'RECORD_INVALID', 'JPEG末尾截断');
    const marker = bytes[offset++];

    if (marker === 0xd9) {
      // EOI
      sawEoi = true;
      // Allow optional trailing zero padding bytes only
      for (let t = offset; t < bytes.length; t++) {
        requireValue(bytes[t] === 0x00, 'RECORD_INVALID', 'JPEG结束标记后存在非法数据');
      }
      break;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) {
      continue;
    }
    requireValue(offset + 2 <= bytes.length, 'RECORD_INVALID', 'JPEG段长度截断');
    const segLen = bytes.readUInt16BE(offset);
    requireValue(segLen >= 2 && offset + segLen <= bytes.length, 'RECORD_INVALID', 'JPEG段内容截断');

    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      requireValue(segLen >= 8, 'RECORD_INVALID', 'JPEG帧头SOF长度不合法');
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      requireValue(
        width >= 1 && width <= MAX_IMAGE_DIMENSION && height >= 1 && height <= MAX_IMAGE_DIMENSION,
        'RECORD_INVALID',
        'JPEG图像尺寸超出允许范围'
      );
      sawSof = true;
    }

    offset += segLen;

    if (marker === 0xda) {
      // SOS: scan entropy-coded stream until unescaped marker (FF followed by non-00, non-RST0..RST7, non-FF)
      let foundPostScanMarker = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset++;
          continue;
        }
        let ffPos = offset;
        while (ffPos < bytes.length && bytes[ffPos] === 0xff) ffPos++;
        requireValue(ffPos < bytes.length, 'RECORD_INVALID', 'JPEG扫描流末尾截断');
        const nextByte = bytes[ffPos];
        if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
          offset = ffPos + 1;
          continue;
        }
        // Reached next real marker (e.g. D9 EOI or another SOS in progressive JPEG)
        offset = ffPos - 1;
        foundPostScanMarker = true;
        break;
      }
      requireValue(foundPostScanMarker, 'RECORD_INVALID', 'JPEG缺少结束标记EOI（截断图像）');
    }
  }

  requireValue(sawSof && sawEoi, 'RECORD_INVALID', 'JPEG缺少有效帧头SOF或结束标记EOI');
}

export function parseMultipartEvidenceBuffer(rawBuf: Buffer, boundary: string): ParsedEvidenceUpload {
  const delim = Buffer.from(`--${boundary}`, 'utf8');
  const nextDelim = Buffer.from(`\r\n--${boundary}`, 'utf8');
  let pos = rawBuf.indexOf(delim, 0);
  requireValue(pos !== -1, 'REQUEST_INVALID', 'multipart请求缺少起始边界');

  let metadata: any = undefined;
  let fileBytes: Buffer | undefined = undefined;
  let sourceReference: string | null = null;
  const seenFields = new Set<string>();

  while (pos !== -1) {
    let partStart = pos + delim.length;
    if (partStart + 2 <= rawBuf.length && rawBuf[partStart] === 0x2d && rawBuf[partStart + 1] === 0x2d) {
      break; // `--boundary--`
    }
    if (partStart + 2 <= rawBuf.length && rawBuf[partStart] === 0x0d && rawBuf[partStart + 1] === 0x0a) {
      partStart += 2;
    } else if (partStart + 1 <= rawBuf.length && rawBuf[partStart] === 0x0a) {
      partStart += 1;
    } else {
      throw new ApiError(400, 'REQUEST_INVALID', 'multipart分段头部换行格式不合法');
    }

    const nextPos = rawBuf.indexOf(nextDelim, partStart);
    requireValue(nextPos !== -1, 'REQUEST_INVALID', 'multipart请求缺少结束边界');

    const part = rawBuf.subarray(partStart, nextPos);
    const sepIdx = part.indexOf('\r\n\r\n');
    requireValue(sepIdx !== -1, 'REQUEST_INVALID', 'multipart分段缺少头部结束符');

    const headerBlock = part.subarray(0, sepIdx).toString('utf8');
    const content = part.subarray(sepIdx + 4);
    const nameMatch = headerBlock.match(/content-disposition\s*:[^\r\n]*?\bname="([^"]+)"/i);
    requireValue(Boolean(nameMatch), 'REQUEST_INVALID', 'multipart分段缺少字段名');
    const fieldName = nameMatch![1];
    requireValue(!seenFields.has(fieldName), 'REQUEST_INVALID', `multipart重复字段: ${fieldName}`);
    seenFields.add(fieldName);

    if (fieldName === 'metadata') {
      metadata = parseJson(content.toString('utf8'));
    } else if (fieldName === 'file') {
      fileBytes = Buffer.from(content);
    } else if (fieldName === 'source_reference') {
      sourceReference = content.toString('utf8').trim().slice(0, 512) || null;
    } else {
      throw new ApiError(400, 'REQUEST_INVALID', `不支持的证据上传字段: ${fieldName}`);
    }

    pos = nextPos + 2; // advance past `\r\n` onto `--boundary`
  }

  requireValue(metadata !== undefined && fileBytes !== undefined, 'REQUEST_INVALID', '证据上传必须同时包含metadata与file分段');
  return { metadata, fileBytes: fileBytes!, sourceReference };
}

export async function parseEvidenceRequest(req: Request): Promise<ParsedEvidenceUpload> {
  requireValue(!req.headers['content-encoding'], 'MEDIA_TYPE_UNSUPPORTED', '不支持压缩请求', 415);
  const rawCt = String(req.headers['content-type'] || '');
  const mime = rawCt.split(';')[0].trim().toLowerCase();

  if (mime === 'multipart/form-data') {
    const boundaryMatch = rawCt.match(/;\s*boundary=(?:"([^"]+)"|([^;,\s]+))/i);
    const boundary = boundaryMatch?.[1] || boundaryMatch?.[2] || '';
    requireValue(boundary.length > 0 && boundary.length <= 200, 'MEDIA_TYPE_UNSUPPORTED', 'multipart缺少有效boundary', 415);
    const maxWireBytes = MAX_EVIDENCE_BYTES + 65536;
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      requireValue(size <= maxWireBytes, 'PAYLOAD_TOO_LARGE', '证据上传请求体超过8MiB上限', 413);
      chunks.push(Buffer.from(chunk));
    }
    return parseMultipartEvidenceBuffer(Buffer.concat(chunks), boundary);
  }

  if (mime === 'application/json') {
    const maxJsonBytes = Math.ceil(MAX_EVIDENCE_BYTES * 1.38) + 65536;
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      requireValue(size <= maxJsonBytes, 'PAYLOAD_TOO_LARGE', '证据上传请求体超过上限', 413);
      chunks.push(Buffer.from(chunk));
    }
    const payload = parseJson(Buffer.concat(chunks).toString('utf8'));
    object(payload, ['metadata', 'file_base64'], ['source_reference']);
    requireValue(
      typeof payload.file_base64 === 'string' && /^[A-Za-z0-9+/=\r\n]+$/.test(payload.file_base64),
      'REQUEST_INVALID',
      'file_base64编码不合法'
    );
    const fileBytes = Buffer.from(payload.file_base64, 'base64');
    const sourceReference =
      typeof payload.source_reference === 'string' ? payload.source_reference.trim().slice(0, 512) || null : null;
    return { metadata: payload.metadata, fileBytes, sourceReference };
  }

  throw new ApiError(415, 'MEDIA_TYPE_UNSUPPORTED', '证据上传必须使用multipart/form-data或application/json');
}

export async function storeDeviceEvidence(
  ctx: Context,
  catalog: CatalogApi,
  parsed: ParsedEvidenceUpload
) {
  const { metadata, fileBytes, sourceReference } = parsed;
  validate('EvidenceMetadata', metadata);
  deviceScope(ctx.actor, metadata.device_id, metadata.data_environment);

  const device = await catalog.getDevice(ctx.actor.factory, metadata.device_id);
  requireValue(device.enabled, 'ACCESS_DENIED', '设备已停用；禁止上传证据', 403);
  requireValue(device.data_environment === metadata.data_environment, 'SOURCE_NOT_ALLOWED', '设备环境不匹配', 403);

  requireValue(fileBytes.length > 0 && fileBytes.length <= MAX_EVIDENCE_BYTES, 'PAYLOAD_TOO_LARGE', '证据文件大小超出限制', 413);
  requireValue(fileBytes.length === metadata.byte_size, 'RECORD_INVALID', '证据实际字节数与byte_size不一致', 400);

  const detectedMime = detectImageContentType(fileBytes);
  requireValue(detectedMime !== null, 'RECORD_INVALID', '仅支持真实PNG或JPEG图像文件', 400);
  requireValue(detectedMime === metadata.content_type, 'RECORD_INVALID', '图像文件头与声明content_type不一致', 400);
  validateImageStructure(fileBytes, detectedMime);

  const actualSha256 = createHash('sha256').update(fileBytes).digest('hex');
  requireValue(actualSha256 === metadata.sha256.toLowerCase(), 'RECORD_INVALID', '图像SHA-256摘要校验不匹配', 400);

  // Guarding Red Line 1: Write file atomically to content-addressed path OUTSIDE any DB transaction.
  const ext = detectedMime === 'image/png' ? 'png' : 'jpg';
  const storageKey = `${safePathSegment(ctx.actor.factory)}/${actualSha256}.${ext}`;
  const baseDir = resolveEvidenceStorageDir();
  const targetPath = resolveInsideBase(baseDir, storageKey);

  let alreadyOnDisk = false;
  try {
    const st = await stat(targetPath);
    alreadyOnDisk = st.isFile() && st.size === fileBytes.length;
  } catch {
    alreadyOnDisk = false;
  }

  let wroteNewFile = false;
  if (!alreadyOnDisk) {
    await mkdir(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp.${randomUUID()}`;
    try {
      await writeFile(tmpPath, fileBytes);
      await rename(tmpPath, targetPath);
      wroteNewFile = true;
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  try {
    // Short atomic DB transaction passing `tx` exclusively (zero pool.query, zero external/disk IO).
    return await transaction(async tx => {
      await lock(tx, `evidence:${ctx.actor.factory}:${metadata.device_id}:${metadata.upload_id}`);
      const existing = await tx.query(
        `SELECT id, sha256, content_type, byte_size, source_record_key, ${timestamp('captured_at')} AS captured_at_iso
         FROM m04.evidence_file
         WHERE factory_id = $1 AND source_device_id = $2 AND upload_id = $3`,
        [ctx.actor.factory, metadata.device_id, metadata.upload_id]
      );

      if (existing.rowCount && existing.rowCount > 0) {
        const row = existing.rows[0];
        const sameCapturedAt =
          (row.captured_at_iso === null && metadata.captured_at === null) ||
          (row.captured_at_iso !== null &&
            metadata.captured_at !== null &&
            instantMicros(row.captured_at_iso) === instantMicros(metadata.captured_at));
        const samePayload =
          String(row.sha256).trim() === actualSha256 &&
          row.source_record_key === metadata.source_record_key &&
          row.content_type === metadata.content_type &&
          Number(row.byte_size) === metadata.byte_size &&
          sameCapturedAt;
        requireValue(samePayload, 'EVIDENCE_PAYLOAD_CONFLICT', '同upload_id的证据内容、采集时间或关联记录键冲突', 409);
        return {
          evidence_id: row.id as string,
          upload_id: metadata.upload_id,
          sha256: actualSha256,
          availability: 'AVAILABLE' as const,
          duplicate: true,
        };
      }

      const evidenceId = `ev-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      await tx.query(
        `INSERT INTO m04.evidence_file(
          id, factory_id, source_device_id, data_environment, upload_id, source_record_key,
          evidence_kind, storage_key, content_type, byte_size, sha256, captured_at,
          retention_class, availability, source_reference
        ) VALUES ($1,$2,$3,$4,$5,$6,'IMAGE',$7,$8,$9,$10,$11,'STANDARD','AVAILABLE',$12)`,
        [
          evidenceId,
          ctx.actor.factory,
          metadata.device_id,
          metadata.data_environment,
          metadata.upload_id,
          metadata.source_record_key,
          storageKey,
          metadata.content_type,
          metadata.byte_size,
          actualSha256,
          metadata.captured_at,
          sourceReference,
        ]
      );

      return {
        evidence_id: evidenceId,
        upload_id: metadata.upload_id,
        sha256: actualSha256,
        availability: 'AVAILABLE' as const,
        duplicate: false,
      };
    });
  } catch (err) {
    if (wroteNewFile) {
      try {
        const refCheck = await pool.query('SELECT 1 FROM m04.evidence_file WHERE storage_key = $1 LIMIT 1', [storageKey]);
        if (!refCheck.rowCount) {
          await rm(targetPath, { force: true });
        }
      } catch {}
    }
    throw err;
  }
}

export async function verifyMeasurementEvidenceRefs(
  factory: string,
  deviceId: string,
  dataEnvironment: string,
  sourceRecordKey: string,
  evidenceRefs: string[],
  db: Pick<PoolClient, 'query'> = pool
) {
  if (!evidenceRefs.length) return;
  const uniqueIds = [...new Set(evidenceRefs)];
  const res = await db.query(
    `SELECT id, source_device_id, data_environment, source_record_key, availability
     FROM m04.evidence_file
     WHERE factory_id = $1 AND id = ANY($2::text[])`,
    [factory, uniqueIds]
  );
  const byId = new Map(res.rows.map(r => [r.id as string, r]));
  for (const id of uniqueIds) {
    const row = byId.get(id);
    requireValue(row && row.availability === 'AVAILABLE', 'EVIDENCE_NOT_READY', `证据引用(${id})不存在或尚未可用`, 400);
    const scopeMatches =
      row!.source_device_id === deviceId &&
      row!.data_environment === dataEnvironment &&
      row!.source_record_key === sourceRecordKey;
    requireValue(scopeMatches, 'EVIDENCE_SCOPE_MISMATCH', `证据引用(${id})来源设备、环境或记录键不匹配`, 400);
  }
}

export function extractVendorPicPath(rawPayload: any): string | null {
  const rawData = rawPayload?.raw?.data;
  if (!rawData || typeof rawData !== 'object') return null;
  if (typeof rawData.buildPicPath === 'string' && rawData.buildPicPath.trim()) {
    return rawData.buildPicPath.trim();
  }
  if (typeof rawData.vendor_record_json === 'string' && rawData.vendor_record_json.includes('buildPicPath')) {
    try {
      const parsed = JSON.parse(rawData.vendor_record_json);
      if (typeof parsed?.buildPicPath === 'string' && parsed.buildPicPath.trim()) {
        return parsed.buildPicPath.trim();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function hydrateEvidenceFlags(
  factory: string,
  items: any[],
  db: Pick<PoolClient, 'query'> = pool
) {
  if (!items.length) return items;
  const devices: string[] = [];
  const envs: string[] = [];
  const keys: string[] = [];
  for (const item of items) {
    const devId = item.device_id || item.raw_payload?.device_id;
    const env = item.data_environment || item.raw_payload?.data_environment;
    const recKey = item.source_record_key || item.raw_payload?.record_id;
    if (typeof devId === 'string' && typeof env === 'string' && typeof recKey === 'string' && devId && env && recKey) {
      devices.push(devId);
      envs.push(env);
      keys.push(recKey);
    }
  }

  const availableKeys = new Set<string>();
  if (devices.length > 0) {
    const res = await db.query(
      `SELECT DISTINCT ev.source_device_id, ev.data_environment, ev.source_record_key
       FROM m04.evidence_file ev
       JOIN UNNEST($2::text[], $3::text[], $4::text[]) AS lookup(device_id, data_env, record_key)
         ON ev.source_device_id = lookup.device_id
        AND ev.data_environment = lookup.data_env
        AND ev.source_record_key = lookup.record_key
       WHERE ev.factory_id = $1 AND ev.availability = 'AVAILABLE'`,
      [factory, devices, envs, keys]
    );
    for (const r of res.rows) {
      availableKeys.add(`${r.source_device_id}\0${r.data_environment}\0${r.source_record_key}`);
    }
  }

  for (const item of items) {
    const devId = item.device_id || item.raw_payload?.device_id || '';
    const env = item.data_environment || item.raw_payload?.data_environment || '';
    const recKey = item.source_record_key || item.raw_payload?.record_id || '';
    item.has_image = Boolean(devId && env && recKey && availableKeys.has(`${devId}\0${env}\0${recKey}`));
    const picPath = extractVendorPicPath(item.raw_payload);
    if (picPath) item.vendor_pic_path = picPath;
  }
  return items;
}

export async function readMeasurementEvidenceImage(actor: Actor, recordId: string) {
  allow(actor, 'data:read', 'USER');
  const metricScope = actor.kind === 'USER' ? currentMetricScope() : null;

  const res = await pool.query(
    `SELECT r.id, r.device_id, r.data_environment, r.source_record_key, v.metric_code,
            ev.id AS evidence_id, ev.storage_key, ev.content_type, ev.sha256
     FROM m04.measurement_record r
     JOIN m04.measurement_value v ON v.record_id = r.id
     LEFT JOIN LATERAL (
       SELECT id, storage_key, content_type, sha256
       FROM m04.evidence_file f
       WHERE f.factory_id = r.factory_id
         AND f.source_device_id = r.device_id
         AND f.data_environment = r.data_environment
         AND f.source_record_key = r.source_record_key
         AND f.availability = 'AVAILABLE'
       ORDER BY f.created_at DESC
       LIMIT 1
     ) ev ON true
     WHERE r.factory_id = $1 AND r.id = $2`,
    [actor.factory, recordId]
  );

  if (!res.rowCount) {
    throw new ApiError(404, 'RESOURCE_NOT_FOUND', '测量记录不存在');
  }
  const row = res.rows[0];
  if (metricScope && !metricScope.includes(row.metric_code)) {
    throw new ApiError(404, 'RESOURCE_NOT_FOUND', '测量记录不存在');
  }
  if (!row.storage_key) {
    throw new ApiError(404, 'EVIDENCE_NOT_FOUND', '该测量记录未归档现场抓拍图片');
  }

  const baseDir = resolveEvidenceStorageDir();
  const fullPath = resolveInsideBase(baseDir, row.storage_key);
  let buffer: Buffer;
  try {
    buffer = await readFile(fullPath);
  } catch {
    throw new ApiError(404, 'EVIDENCE_NOT_FOUND', '现场抓拍图片文件缺失或不可读');
  }

  return {
    evidenceId: row.evidence_id as string,
    contentType: row.content_type as string,
    sha256: String(row.sha256).trim(),
    buffer,
  };
}
