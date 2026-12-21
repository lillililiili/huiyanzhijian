#!/usr/bin/env node
/**
 * Idempotent provisioning script for customer Ecode / MES / SCADA external read-only PostgreSQL role.
 * Grants SELECT ONLY on `ext_read.v_wire_gap_measurements` and `ext_read.v_wire_gap_tasks`.
 * - Never re-executes older migration 022 (preserving 031+ view definitions).
 * - Never grants access to `ext_read.incoming_dispatch_order` or internal schemas (m00..m09, ops).
 * - Outputs a pure read-only single-account JSON file (never mixing writable credentials in the same file).
 *
 * Usage:
 *   MIGRATION_DATABASE_URL=postgres://... node scripts/provision-external-readonly.mjs [--password <pwd>] [--with-dispatch-sync]
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');

function argVal(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

async function main() {
  const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL;
  if (!adminUrl) {
    throw new Error('MIGRATION_DATABASE_URL (or ADMIN_DATABASE_URL) is required to provision external read-only role.');
  }

  const parsedUrl = new URL(adminUrl);
  const dbName = parsedUrl.pathname.replace(/^\//, '');
  const roleName = argVal('--role') || 'hy_external_reader';
  const withDispatchSync = process.argv.includes('--with-dispatch-sync');
  const outFile = argVal('--out') || path.resolve(import.meta.dirname, '../../../runtime/b1/external-readonly-access.json');
  const dispatchOutFile = argVal('--dispatch-out') || path.resolve(path.dirname(outFile), 'external-dispatch-sync-access.json');

  let password = argVal('--password');
  if (!password && fs.existsSync(outFile)) {
    try {
      password = JSON.parse(fs.readFileSync(outFile, 'utf8')).password;
    } catch {}
  }
  if (!password) {
    password = 'HY_Read_' + randomBytes(12).toString('base64url');
  }

  if (!/^[a-z_][a-z0-9_]{2,60}$/.test(roleName) || !/^[a-zA-Z0-9_]{1,63}$/.test(dbName)) {
    throw new Error('Unsafe role or database identifier');
  }
  if (roleName === 'hy_external_dispatch') {
    throw new Error('Read-only role name must be distinct from writable dispatch sync role hy_external_dispatch');
  }
  if (path.resolve(outFile) === path.resolve(dispatchOutFile)) {
    throw new Error('--out and --dispatch-out paths must be distinct to prevent overwriting read-only credentials');
  }

  const pool = new Pool({ connectionString: adminUrl });
  try {
    const migCheck = await pool.query(
      `SELECT 1
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'hy_schema_migration'`
    );
    if (!migCheck.rowCount) {
      throw new Error('Missing public.hy_schema_migration. Run database migrations through 031_ext_read_wire_gap_hardening.sql first.');
    }
    const ver031 = await pool.query(
      `SELECT 1 FROM public.hy_schema_migration WHERE version = '031_ext_read_wire_gap_hardening.sql'`
    );
    if (!ver031.rowCount) {
      throw new Error('Migration 031_ext_read_wire_gap_hardening.sql is not applied yet. Refusing to provision unhardened 022 views.');
    }
    const ver032 = await pool.query(
      `SELECT 1 FROM public.hy_schema_migration WHERE version = '032_ext_read_wire_gap_verdict_and_changes.sql'`
    );
    if (!ver032.rowCount) {
      throw new Error('Migration 032_ext_read_wire_gap_verdict_and_changes.sql is not applied yet. Run database migrations first.');
    }
    const colCheck = await pool.query(
      `SELECT table_name::text AS table_name, array_agg(column_name::text ORDER BY ordinal_position) AS cols
       FROM information_schema.columns
       WHERE table_schema = 'ext_read'
         AND table_name IN ('v_wire_gap_measurements', 'v_wire_gap_tasks', 'v_wire_gap_task_changes')
       GROUP BY table_name`
    );
    const colMap = new Map(colCheck.rows.map(r => [r.table_name, r.cols]));
    const mCols = colMap.get('v_wire_gap_measurements') || [];
    const tCols = colMap.get('v_wire_gap_tasks') || [];
    const cCols = colMap.get('v_wire_gap_task_changes') || [];
    if (
      mCols.length !== 30 ||
      !mCols.includes('has_archived_image') ||
      !mCols.includes('alarm_conclusion_cn') ||
      tCols.length !== 34 ||
      !tCols.includes('round_no') ||
      !tCols.includes('false_alarm_samples') ||
      !tCols.includes('compliance_rate') ||
      !tCols.includes('verdict_cn') ||
      !cCols.includes('change_type')
    ) {
      throw new Error('ext_read views do not match expected 032 column contract (30/34 columns + task changes view).');
    }

    const escapedPwd = password.replaceAll("'", "''");
    const exists = await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
    if (!exists.rowCount) {
      await pool.query(`CREATE ROLE ${roleName} LOGIN PASSWORD '${escapedPwd}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    } else {
      await pool.query(`ALTER ROLE ${roleName} WITH LOGIN PASSWORD '${escapedPwd}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    }

    await pool.query(`ALTER ROLE ${roleName} SET default_transaction_read_only = on`);
    await pool.query(`ALTER ROLE ${roleName} SET timezone = 'Asia/Shanghai'`);
    await pool.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${roleName}`);
    await pool.query(`REVOKE ALL ON SCHEMA public FROM ${roleName}`);
    for (const internalSchema of ['m00', 'm01', 'm02', 'm03', 'm04', 'm05', 'm06', 'm07', 'm09', 'ops']) {
      const hasSchema = await pool.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [internalSchema]);
      if (hasSchema.rowCount) {
        await pool.query(`REVOKE ALL ON SCHEMA ${internalSchema} FROM ${roleName}`);
      }
    }
    await pool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ext_read FROM ${roleName}`);
    await pool.query(`GRANT USAGE ON SCHEMA ext_read TO ${roleName}`);
    await pool.query(`GRANT SELECT ON ext_read.v_wire_gap_measurements, ext_read.v_wire_gap_tasks, ext_read.v_wire_gap_task_changes TO ${roleName}`);

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const summary = {
      database_type: 'PostgreSQL',
      host: parsedUrl.hostname,
      port: Number(parsedUrl.port || 5432),
      database: dbName,
      username: roleName,
      password,
      readonly_views: ['ext_read.v_wire_gap_measurements', 'ext_read.v_wire_gap_tasks', 'ext_read.v_wire_gap_task_changes'],
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2), 'utf8');

    if (withDispatchSync) {
      const syncRole = 'hy_external_dispatch';
      let syncPassword = null;
      if (fs.existsSync(dispatchOutFile)) {
        try {
          syncPassword = JSON.parse(fs.readFileSync(dispatchOutFile, 'utf8')).password;
        } catch {}
      }
      if (!syncPassword) {
        syncPassword = 'HY_Sync_' + randomBytes(12).toString('base64url');
      }
      const escapedSyncPwd = syncPassword.replaceAll("'", "''");
      const syncExists = await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [syncRole]);
      if (!syncExists.rowCount) {
        await pool.query(`CREATE ROLE ${syncRole} LOGIN PASSWORD '${escapedSyncPwd}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
      } else {
        await pool.query(`ALTER ROLE ${syncRole} WITH LOGIN PASSWORD '${escapedSyncPwd}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
      }
      await pool.query(`ALTER ROLE ${syncRole} SET timezone = 'Asia/Shanghai'`);
      await pool.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${syncRole}`);
      await pool.query(`REVOKE ALL ON SCHEMA public FROM ${syncRole}`);
      for (const internalSchema of ['m00', 'm01', 'm02', 'm03', 'm04', 'm05', 'm06', 'm07', 'm09', 'ops']) {
        const hasSchema = await pool.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [internalSchema]);
        if (hasSchema.rowCount) {
          await pool.query(`REVOKE ALL ON SCHEMA ${internalSchema} FROM ${syncRole}`);
        }
      }
      await pool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ext_read FROM ${syncRole}`);
      await pool.query(`GRANT USAGE ON SCHEMA ext_read TO ${syncRole}`);
      await pool.query(`GRANT SELECT ON ext_read.v_wire_gap_measurements, ext_read.v_wire_gap_tasks, ext_read.v_wire_gap_task_changes TO ${syncRole}`);
      await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ext_read.incoming_dispatch_order TO ${syncRole}`);
      fs.writeFileSync(
        dispatchOutFile,
        JSON.stringify(
          {
            database_type: 'PostgreSQL',
            host: parsedUrl.hostname,
            port: Number(parsedUrl.port || 5432),
            database: dbName,
            username: syncRole,
            password: syncPassword,
            writable_table: 'ext_read.incoming_dispatch_order',
            updated_at: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf8'
      );
    } else {
      // Ensure any previously provisioned writable dispatch role cannot stay active without explicit --with-dispatch-sync
      const legacySyncExists = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = 'hy_external_dispatch'`);
      if (legacySyncExists.rowCount) {
        await pool.query(`ALTER ROLE hy_external_dispatch WITH NOLOGIN`);
      }
      if (fs.existsSync(dispatchOutFile)) {
        fs.rmSync(dispatchOutFile, { force: true });
      }
    }

    // Verify strict least-privilege behavior using an actual connection as hy_external_reader
    const readerUrl = new URL(adminUrl);
    readerUrl.username = roleName;
    readerUrl.password = password;
    const readerPool = new Pool({ connectionString: readerUrl.toString() });
    try {
      const mSample = await readerPool.query('SELECT * FROM ext_read.v_wire_gap_measurements ORDER BY ingest_order DESC LIMIT 5');
      const tSample = await readerPool.query('SELECT * FROM ext_read.v_wire_gap_tasks LIMIT 5');
      const cSample = await readerPool.query('SELECT * FROM ext_read.v_wire_gap_task_changes ORDER BY change_time_bjt DESC, change_id LIMIT 5');
      for (const forbidden of ['m00.app_user', 'm02.inspection_task', 'm04.measurement_record', 'ext_read.incoming_dispatch_order']) {
        let blocked = false;
        try {
          await readerPool.query(`SELECT 1 FROM ${forbidden} LIMIT 1`);
        } catch {
          blocked = true;
        }
        if (!blocked) {
          throw new Error(`Security check failed: external reader was able to access ${forbidden}`);
        }
      }
      console.log(
        JSON.stringify({
          event: 'EXTERNAL_READONLY_PROVISIONED',
          role: roleName,
          database: dbName,
          credentials_file: outFile,
          dispatch_sync_provisioned: withDispatchSync,
          verified_views: {
            'ext_read.v_wire_gap_measurements_sampled': mSample.rowCount,
            'ext_read.v_wire_gap_tasks_sampled': tSample.rowCount,
            'ext_read.v_wire_gap_task_changes_sampled': cSample.rowCount,
          },
          internal_and_dispatch_tables_blocked: true,
        })
      );
    } finally {
      await readerPool.end();
    }
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
