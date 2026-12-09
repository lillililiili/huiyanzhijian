import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  detectImageContentType,
  parseMultipartEvidenceBuffer,
  validateImageStructure,
} from '../../apps/platform/modules/m04-measurements/evidence';

const require = createRequire(resolve('package.json'));
const { Pool } = require('pg');
const { buildMultipartEvidenceBody } = require('../../adapters/inspur/http/image-sync.cjs');
const { renderSimulatedDefectPng } = require('../../tools/simulator/dist/vendor-http.js');

function buildValidTestPng(): Buffer {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc(body), 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(4 * (1 + 4 * 3), 0x7f);
  for (let y = 0; y < 4; y++) raw[y * 13] = 0; // filter byte 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const VALID_PNG = buildValidTestPng();
const VALID_PNG_SHA = createHash('sha256').update(VALID_PNG).digest('hex');

test('IMG06 multipart parser & magic-byte detector validate binary PNG/JPEG without corrupting bytes', () => {
  assert.equal(detectImageContentType(VALID_PNG), 'image/png');
  assert.doesNotThrow(() => validateImageStructure(VALID_PNG, 'image/png'));
  const simPng = renderSimulatedDefectPng('WIRE_GAP', { id: 'sim-test-1', buildWidth: '3.45', lineId: 'ORDER-01' });
  assert.doesNotThrow(() => validateImageStructure(simPng, 'image/png'));
  assert.equal(detectImageContentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), 'image/jpeg');
  assert.equal(detectImageContentType(Buffer.from('not-an-image', 'utf8')), null);

  const meta = {
    schema_version: '1.0',
    upload_id: 'upload-unit-01',
    device_id: 'HY-JX-01',
    data_environment: 'SIMULATED',
    source_record_key: 'rec-unit-01',
    captured_at: '2026-12-08T02:00:00Z',
    content_type: 'image/png',
    byte_size: VALID_PNG.length,
    sha256: VALID_PNG_SHA,
    evidence_kind: 'IMAGE',
  };
  const mp = buildMultipartEvidenceBody(meta, VALID_PNG, '/sys/copperStrip/pic/rec-unit-01.png');
  const boundary = mp.contentType.split('boundary=')[1];
  const parsed = parseMultipartEvidenceBuffer(mp.body, boundary);
  assert.deepEqual(parsed.metadata, meta);
  assert.ok(parsed.fileBytes.equals(VALID_PNG));
  assert.equal(parsed.sourceReference, '/sys/copperStrip/pic/rec-unit-01.png');
});

test('IMG06 isolated PostgreSQL end-to-end evidence upload, immutability, same-origin image streaming, and 16x concurrency', { timeout: 90000 }, async t => {
  const root = resolve('../..');
  const local = Object.fromEntries(
    readFileSync(resolve(root, 'runtime/b1/local.env'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(s => s && !s.startsWith('#') && s.includes('='))
      .map(s => {
        const i = s.indexOf('=');
        return [s.slice(0, i), s.slice(i + 1)];
      })
  );
  const access = JSON.parse(readFileSync(resolve(root, 'runtime/b1/access.json'), 'utf8'));
  const dbName = 'hy_img06_test_' + Date.now();
  const replaceDb = (u: string) => u.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
  const storageDir = mkdtempSync(join(tmpdir(), 'hy-img06-store-'));
  const port = '4226';
  const env = {
    ...process.env,
    ...local,
    DATABASE_URL: replaceDb(local.DATABASE_URL),
    MIGRATION_DATABASE_URL: replaceDb(local.MIGRATION_DATABASE_URL),
    EVIDENCE_STORAGE_DIR: storageDir,
    PORT: port,
  };

  const adminDbUrl = replaceDb(local.MIGRATION_DATABASE_URL).replace(`/${dbName}`, '/postgres');
  const bootstrapPool = new Pool({ connectionString: adminDbUrl });
  await bootstrapPool.query('CREATE DATABASE ' + dbName);
  await bootstrapPool.end();

  for (const script of ['migrate', 'bootstrap']) {
    execFileSync(process.execPath, ['--import', 'tsx', 'db/' + script + '.ts'], { env, stdio: 'pipe' });
  }

  const owner = new Pool({ connectionString: env.MIGRATION_DATABASE_URL });
  let api: ChildProcess | undefined;
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

  let apiLogs = '';
  try {
    api = spawn(process.execPath, ['dist/composition/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    api.stdout!.on('data', s => (apiLogs += s));
    api.stderr!.on('data', s => (apiLogs += s));
    let ready = false;
    for (let n = 0; n < 80; n++) {
      try {
        if ((await fetch(baseUrl + '/health/live')).ok) {
          ready = true;
          break;
        }
      } catch {}
      await pause(120);
    }
    assert.ok(ready, 'Platform API should start ready: ' + apiLogs);

    // Login as admin user
    const loginRes = await fetch(baseUrl + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: access.users.admin }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody: any = await loginRes.json();
    const userHeaders = {
      Cookie: loginRes.headers.getSetCookie().map(s => s.split(';')[0]).join('; '),
      'X-CSRF-Token': loginBody.data.csrf_token,
    };
    const deviceHeaders = { Authorization: 'Bearer ' + access.device_token };

    const cmd = async (path: string, body: any) => {
      const r = await fetch(baseUrl + path, {
        method: 'POST',
        headers: { ...userHeaders, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify(body),
      });
      const json: any = await r.json();
      assert.equal(r.status, 200, JSON.stringify(json));
      return json.data;
    };

    // Create work order -> spool -> WIRE_GAP task -> start -> bind session
    const wo = await cmd('/work-orders', { external_code: 'WO-IMG06-01', specification_id: 'SP110-800' });
    const spool = await cmd('/spools', { work_order_id: wo.id, spool_code: 'SP-IMG06-01' });
    const task = await cmd('/tasks', {
      work_order_id: wo.id,
      spool_id: spool.id,
      specification_id: 'SP110-800',
      process_id: 'process-jx',
      device_id: 'HY-JX-01',
      metric_code: 'WIRE_GAP',
      recipe_version_id: 'JX-V1.0',
      planned_length_m: '500',
    });
    const startRes = await fetch(`${baseUrl}/tasks/${task.id}:start`, {
      method: 'POST',
      headers: { ...userHeaders, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'If-Match': '1' },
      body: '{}',
    });
    assert.equal(startRes.status, 200);

    const assignRes: any = await (await fetch(`${baseUrl}/devices/HY-JX-01/assignment`, { headers: deviceHeaders })).json();
    const a = assignRes.data.assignment;
    const sessRes: any = await (
      await fetch(`${baseUrl}/device-sessions`, {
        method: 'POST',
        headers: { ...deviceHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schema_version: '1.0',
          device_id: 'HY-JX-01',
          data_environment: 'SIMULATED',
          client_session_id: 'img06-sess-1',
          producer_version: 'test',
        }),
      })
    ).json();
    const ackNowMs = Date.now();
    const ackRes = await fetch(`${baseUrl}/devices/HY-JX-01/assignment-acks`, {
      method: 'POST',
      headers: { ...deviceHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1.0',
        ack_id: 'ack-img06-1',
        connection_id: sessRes.data.connection_id,
        binding_id: a.binding_id,
        binding_version: a.binding_version,
        snapshot_hash: a.snapshot_hash,
        result: 'APPLIED',
        effective_at: new Date(ackNowMs).toISOString(),
        capture_session_id: 'cap-img06-1',
        first_capture_sequence: '1',
        reason_code: null,
      }),
    });
    assert.equal(ackRes.status, 200);

    // 1. Evidence-first upload before measurement arrives (Contract 15 §6.4)
    const uploadEvidence = async (
      uploadId: string,
      sourceRecordKey: string,
      bytes: Buffer,
      capturedAt: string | null = '2026-12-08T02:00:00Z',
      sha = createHash('sha256').update(bytes).digest('hex')
    ) => {
      const metadata = {
        schema_version: '1.0',
        upload_id: uploadId,
        device_id: 'HY-JX-01',
        data_environment: 'SIMULATED',
        source_record_key: sourceRecordKey,
        captured_at: capturedAt,
        content_type: 'image/png',
        byte_size: bytes.length,
        sha256: sha,
        evidence_kind: 'IMAGE',
      };
      const mp = buildMultipartEvidenceBody(metadata, bytes, '/sys/copperStrip/pic/' + sourceRecordKey + '.png');
      return fetch(`${baseUrl}/evidence`, {
        method: 'POST',
        headers: { ...deviceHeaders, 'Content-Type': mp.contentType },
        body: mp.body,
      });
    };

    const evFirst = await uploadEvidence('upload-img06-1', 'rec-fail-with-photo', VALID_PNG);
    assert.equal(evFirst.status, 200);
    const evFirstBody: any = await evFirst.json();
    assert.equal(evFirstBody.data.availability, 'AVAILABLE');
    assert.equal(evFirstBody.data.duplicate, false);

    // Idempotent duplicate retry with same upload_id
    const evDup = await uploadEvidence('upload-img06-1', 'rec-fail-with-photo', VALID_PNG);
    assert.equal(evDup.status, 200);
    assert.equal(((await evDup.json()) as any).data.duplicate, true);

    // Conflicting payload on same upload_id -> 409 EVIDENCE_PAYLOAD_CONFLICT
    const evConflict = await uploadEvidence('upload-img06-1', 'rec-other-key', VALID_PNG);
    assert.equal(evConflict.status, 409);
    assert.equal(((await evConflict.json()) as any).code, 'EVIDENCE_PAYLOAD_CONFLICT');

    // Conflicting captured_at on same upload_id -> 409 EVIDENCE_PAYLOAD_CONFLICT
    const evTimeConflict = await uploadEvidence('upload-img06-1', 'rec-fail-with-photo', VALID_PNG, '2026-12-08T02:05:00Z');
    assert.equal(evTimeConflict.status, 409);

    // Truncated PNG (missing IEND) -> 400 RECORD_INVALID
    const truncatedPng = VALID_PNG.subarray(0, VALID_PNG.length - 8);
    const evTruncated = await uploadEvidence('upload-trunc-1', 'rec-trunc', truncatedPng);
    assert.equal(evTruncated.status, 400);

    // Fake non-image bytes -> 400 RECORD_INVALID
    const fakeBytes = Buffer.from('plain text pretending to be png');
    const evInvalid = await uploadEvidence('upload-fake-1', 'rec-fake', fakeBytes);
    assert.equal(evInvalid.status, 400);

    // 2. Ingest FAIL measurements including explicit `evidence_refs` validation (Contract 15 §6.4 & §7.2)
    const makeRecord = (recordId: string, seq: string, val: string, evidenceRefs: string[] = []) => ({
      record_id: recordId,
      device_id: 'HY-JX-01',
      capture_session_id: 'cap-img06-1',
      capture_sequence: seq,
      source_record_id: recordId,
      source_session_id: null,
      source_sequence: null,
      sample_kind: 'NEW_SAMPLE',
      task_id: task.id,
      binding_id: a.binding_id,
      binding_version: a.binding_version,
      sample_time: new Date(ackNowMs + Number(seq) * 10).toISOString(),
      time_source: 'SIMULATOR',
      position_m: '12.5',
      position_quality: 'KNOWN',
      position_segment_id: 'seg-1',
      source_type: 'DEVICE',
      data_environment: 'SIMULATED',
      data_status: 'VALID',
      recipe_version_id: a.recipe_version_id,
      values: [
        {
          metric_code: 'WIRE_GAP',
          value: val,
          unit: 'mm',
          data_status: 'VALID',
          source_quality_result: 'NOT_EVALUATED',
          method_id: 'test-jx',
          window: { kind: 'INSTANT', definition_id: null, start: null, end: null, position_from_m: null, position_to_m: null },
          reason_code: null,
        },
      ],
      raw: { schema_version: 'wire-gap-sim.v1', data: { test: true } },
      evidence_refs: evidenceRefs,
    });

    const ingestRes = await fetch(`${baseUrl}/measurements:ingest`, {
      method: 'POST',
      headers: { ...deviceHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1.0',
        batch_id: 'batch-img06-1',
        sent_at: new Date().toISOString(),
        records: [
          makeRecord('rec-fail-with-photo', '1', '3.10', [evFirstBody.data.evidence_id]),
          makeRecord('rec-fail-no-photo', '2', '3.25', []),
          makeRecord('rec-bad-ref-missing', '3', '3.30', ['ev-missing-id']),
          makeRecord('rec-bad-ref-scope', '4', '3.35', [evFirstBody.data.evidence_id]),
        ],
      }),
    });
    assert.equal(ingestRes.status, 200);
    const ingestBody: any = await ingestRes.json();
    assert.equal(ingestBody.data.counts.stored, 2, JSON.stringify(ingestBody));
    assert.equal(ingestBody.data.items[2].receipt_status, 'REJECTED');
    assert.equal(ingestBody.data.items[2].error_code, 'EVIDENCE_NOT_READY');
    assert.equal(ingestBody.data.items[3].receipt_status, 'REJECTED');
    assert.equal(ingestBody.data.items[3].error_code, 'EVIDENCE_SCOPE_MISMATCH');
    const hashBefore = (
      await owner.query("SELECT payload_hash FROM m04.measurement_record WHERE source_record_key='rec-fail-with-photo'")
    ).rows[0].payload_hash;

    // 3. Query measurements as user -> `has_image` is true for `rec-fail-with-photo` and false for `rec-fail-no-photo`
    const listRes: any = await (
      await fetch(`${baseUrl}/measurements?task_id=${task.id}&order=asc`, { headers: userHeaders })
    ).json();
    assert.equal(listRes.data.items.length, 2);
    const itemWithPhoto = listRes.data.items[0];
    const itemNoPhoto = listRes.data.items[1];
    assert.equal(itemWithPhoto.has_image, true);
    assert.equal(itemNoPhoto.has_image, false);

    // Verify measurement_record.payload_hash remained 100% untouched
    const hashAfter = (
      await owner.query("SELECT payload_hash FROM m04.measurement_record WHERE source_record_key='rec-fail-with-photo'")
    ).rows[0].payload_hash;
    assert.equal(hashAfter, hashBefore);

    // 4. Fetch binary image via GET /api/v1/measurements/:id/image
    const imgRes = await fetch(`${baseUrl}/measurements/${itemWithPhoto.id}/image`, { headers: userHeaders });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    const fetchedBytes = Buffer.from(await imgRes.arrayBuffer());
    assert.ok(fetchedBytes.equals(VALID_PNG));

    // Missing image returns 404 EVIDENCE_NOT_FOUND, unauthenticated returns 401
    const missingImgRes = await fetch(`${baseUrl}/measurements/${itemNoPhoto.id}/image`, { headers: userHeaders });
    assert.equal(missingImgRes.status, 404);
    const unauthImgRes = await fetch(`${baseUrl}/measurements/${itemWithPhoto.id}/image`);
    assert.equal(unauthImgRes.status, 401);

    // 5. Concurrency gate (16 parallel measurement list + image stream requests -> 0 503/500 errors)
    const parallelResponses = await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        idx % 2 === 0
          ? fetch(`${baseUrl}/measurements?task_id=${task.id}&quality=FAIL&limit=25`, { headers: userHeaders })
          : fetch(`${baseUrl}/measurements/${itemWithPhoto.id}/image`, { headers: userHeaders })
      )
    );
    assert.ok(parallelResponses.every(r => r.status === 200));
  } finally {
    if (api && !api.killed) {
      api.kill();
      await pause(400);
    }
    await owner.end();
    const dropPool = new Pool({ connectionString: adminDbUrl });
    await dropPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await dropPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  }
});
