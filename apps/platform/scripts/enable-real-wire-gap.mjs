#!/usr/bin/env node
/**
 * Commissioning-day one-click cutover script for WIE-TS-3220 (HY-JX-01) REAL production mode.
 *
 * What it does idempotently:
 * 1. Switches device `HY-JX-01` (`WIE-TS-3220`) to `data_environment = 'REAL'`, `enabled = true`,
 *    and ensures `inspur-gap-http.v1` is registered in `raw_schema_versions`.
 * 2. Ensures an `APPROVED` formal `WIRE_GAP <= 3 mm` recipe (`JX-REAL-V1.0`) exists and is enabled,
 *    and configures `m02.discovery_profile` for `HY-JX-01` so scanned orders auto-bind with formal rules.
 * 3. Creates/updates a dedicated `REAL` device ingestion credential (`real-hy-jx-01`) and outputs:
 *    - Collector config: `runtime/inspur/hy-jx-01-real.json`
 *    - Collector token env file: `runtime/inspur/hy-jx-01-real.env`
 *
 * Usage:
 *   MIGRATION_DATABASE_URL=postgres://... node scripts/enable-real-wire-gap.mjs --vendor-url http://192.168.10.102:8080
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

function argVal(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

function normalizeForHash(v, key = '') {
  if (typeof v === 'string' && ['lower', 'upper'].includes(key)) {
    return v.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '').replace(/^-0$/, '0');
  }
  if (Array.isArray(v)) return v.map((x) => normalizeForHash(x));
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, normalizeForHash(v[k], k)])
    );
  }
  return v;
}

async function main() {
  const dbUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('MIGRATION_DATABASE_URL is required');
  }

  const vendorUrl = argVal('--vendor-url') || 'http://192.168.10.102:8080';
  const platformUrl = argVal('--platform-url') || 'http://127.0.0.1:4192';
  const outDir = path.resolve(argVal('--out-dir') || '../../runtime/inspur');
  const thresholdMm = argVal('--upper-mm') || '3';
  const defaultSpecId = argVal('--default-spec') || 'SP110-800';

  const pool = new Pool({ connectionString: dbUrl });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const devRes = await client.query('SELECT * FROM m01.device WHERE id = $1 FOR UPDATE', ['HY-JX-01']);
    if (!devRes.rowCount) {
      throw new Error('Device HY-JX-01 not found in m01.device; run bootstrap first');
    }
    const factoryId = devRes.rows[0].factory_id;

    // End any leftover SIMULATED running task on HY-JX-01 before switching data_environment to REAL
    await client.query(
      `UPDATE m02.inspection_task
       SET state = 'ENDED', ended_at = now(), end_reason = '切换至现场真机正式采集模式自动收尾', version = version + 1
       WHERE factory_id = $1 AND device_id = 'HY-JX-01' AND state = 'RUNNING'`,
      [factoryId]
    );

    await client.query(
      `UPDATE m01.device
       SET model = 'WIE-TS-3220',
           enabled = true,
           data_environment = 'REAL',
           raw_schema_versions = CASE
             WHEN 'inspur-gap-http.v1' = ANY(raw_schema_versions) THEN raw_schema_versions
             ELSE array_append(raw_schema_versions, 'inspur-gap-http.v1')
           END,
           version = version + 1
       WHERE id = 'HY-JX-01'`
    );

    // Ensure formal APPROVED recipe JX-REAL-V1.0 (<= thresholdMm mm) exists
    const recipeId = 'JX-REAL-V1.0';
    const ruleSnapshot = {
      schema_version: 'rule-snapshot.v1',
      method_id: 'gap-max-width.v1',
      method_version: '1.0',
      approval_state: 'APPROVED',
      comparison: { operator: 'LE', lower: null, upper: String(thresholdMm) },
      parameters: { unit: 'mm' },
    };
    const snapshotHash = createHash('sha256')
      .update(JSON.stringify(normalizeForHash(ruleSnapshot)))
      .digest('hex');

    await client.query(
      `INSERT INTO m03.recipe_version(id, factory_id, metric_code, revision, approval_state, rule_snapshot, source_metadata, snapshot_hash)
       VALUES($1, $2, 'WIRE_GAP', 'V1.0', 'APPROVED', $3, $4, $5)
       ON CONFLICT(id) DO NOTHING`,
      [
        recipeId,
        factoryId,
        JSON.stringify(ruleSnapshot),
        JSON.stringify({ name: '铜丝屏蔽间隙正式生产配方', enabled: true, standard: '≤ ' + thresholdMm + ' mm' }),
        snapshotHash,
      ]
    );

    await client.query(
      `INSERT INTO m03.recipe_metadata(recipe_version_id, factory_id, group_id, code, name, version_number, unit, specification_ids, standard_reference, reason, actor_id)
       VALUES($1, $2, 'GRP-JX-REAL', 'JX-REAL', '铜丝屏蔽间隙正式配方', 1, 'mm', '{}', '企业现场工艺要求 ≤ ' || $3 || ' mm', '现场真机投产初始化', 'SYSTEM')
       ON CONFLICT(recipe_version_id) DO NOTHING`,
      [recipeId, factoryId, String(thresholdMm)]
    );

    await client.query(
      `INSERT INTO m03.recipe_state(recipe_version_id, enabled, version)
       VALUES($1, true, 1)
       ON CONFLICT(recipe_version_id) DO UPDATE SET enabled = true`,
      [recipeId]
    );

    // Configure discovery_profile for HY-JX-01
    await client.query(
      `INSERT INTO m02.discovery_profile(factory_id, device_id, enabled, specification_id, recipe_version_id, version)
       VALUES($1, 'HY-JX-01', true, $2, $3, 1)
       ON CONFLICT(factory_id, device_id) DO UPDATE
       SET enabled = true, specification_id = EXCLUDED.specification_id, recipe_version_id = EXCLUDED.recipe_version_id, version = m02.discovery_profile.version + 1`,
      [factoryId, defaultSpecId, recipeId]
    );

    // Issue/rotate dedicated REAL access credential
    fs.mkdirSync(outDir, { recursive: true });
    const envFile = path.join(outDir, 'hy-jx-01-real.env');
    let rawToken = null;
    if (fs.existsSync(envFile)) {
      const m = fs.readFileSync(envFile, 'utf8').match(/^REAL_JX_DEVICE_TOKEN=(.+)$/m);
      if (m) rawToken = m[1].trim();
    }
    if (!rawToken) {
      rawToken = randomBytes(24).toString('base64url');
    }
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');

    await client.query(
      `INSERT INTO m00.access_credential(id, token_hash, factory_id, device_ids, data_environment, scopes, expires_at, revoked_at, version)
       VALUES('real-hy-jx-01', $1, $2, ARRAY['HY-JX-01'], 'REAL', ARRAY['device:ingest'], now() + interval '10 years', NULL, 1)
       ON CONFLICT(id) DO UPDATE
       SET token_hash = EXCLUDED.token_hash,
           device_ids = ARRAY['HY-JX-01'],
           data_environment = 'REAL',
           scopes = ARRAY['device:ingest'],
           expires_at = now() + interval '10 years',
           revoked_at = NULL,
           version = m00.access_credential.version + 1`,
      [tokenHash, factoryId]
    );

    await client.query('COMMIT');

    const configPath = path.join(outDir, 'hy-jx-01-real.json');
    const collectorConfig = {
      metric: 'WIRE_GAP',
      environment: 'REAL',
      confirmed: true,
      confirmationReference: '2026-12-02 设备厂家确认 getGapRealTimeData 支持不填 lineId 按时间窗拉取，单位 mm，采集频率平均 1~2 次/秒',
      baseUrl: vendorUrl,
      method: 'POST',
      path: '/sys/copperStrip/getGapRealTimeData',
      percentScale: 'UNKNOWN',
      gapUnit: 'mm',
      timezoneOffsetMinutes: 480,
      sampleTimeField: 'dataCreateTime',
      headerEnv: {},
      platformUrl,
      platformTokenEnv: 'REAL_JX_DEVICE_TOKEN',
      deviceId: 'HY-JX-01',
      pollIntervalMs: 10000,
      heartbeatIntervalMs: 15000,
      overlapMs: 10000,
      initialLookbackMs: 3600000,
      idleFinishMs: 0,
      limit: 200,
      queueFile: path.join(outDir, 'hy-jx-01-real.sqlite').replaceAll('\\', '/'),
    };
    fs.writeFileSync(configPath, JSON.stringify(collectorConfig, null, 2), 'utf8');
    fs.writeFileSync(envFile, `REAL_JX_DEVICE_TOKEN=${rawToken}\n`, 'utf8');

    console.log(
      JSON.stringify({
        event: 'REAL_WIRE_GAP_ENABLED',
        device_id: 'HY-JX-01',
        model: 'WIE-TS-3220',
        data_environment: 'REAL',
        recipe_version_id: recipeId,
        default_specification_id: defaultSpecId,
        config_file: configPath,
        env_file: envFile,
        start_command: `node --env-file=${envFile} adapters/inspur/http/auto-collector.cjs ${configPath}`,
      })
    );
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
