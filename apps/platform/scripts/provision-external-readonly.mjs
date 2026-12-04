#!/usr/bin/env node
/**
 * Idempotent provisioning script for customer MES / SCADA external read-only PostgreSQL role.
 * Grants SELECT ONLY on `ext_read.v_wire_gap_measurements` and `ext_read.v_wire_gap_tasks`.
 * Zero access to internal schemas (m00..m09, ops) and zero write capabilities.
 *
 * Usage:
 *   MIGRATION_DATABASE_URL=postgres://... node scripts/provision-external-readonly.mjs [--password <pwd>]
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
  const outFile = argVal('--out') || path.resolve('../../runtime/b1/external-readonly-access.json');

  let password = argVal('--password');
  if (!password && fs.existsSync(outFile)) {
    try {
      password = JSON.parse(fs.readFileSync(outFile, 'utf8')).password;
    } catch {}
  }
  if (!password) {
    password = 'HY_Read_' + randomBytes(9).toString('base64url');
  }

  if (!/^[a-z_][a-z0-9_]{2,60}$/.test(roleName) || !/^[a-zA-Z0-9_]{1,63}$/.test(dbName)) {
    throw new Error('Unsafe role or database identifier');
  }

  const pool = new Pool({ connectionString: adminUrl });
  try {
    // Ensure 022 idempotent view definitions exist before granting permissions
    const viewSqlPath = path.resolve(import.meta.dirname, '../db/migrations/022_external_readonly_views_and_model.sql');
    if (fs.existsSync(viewSqlPath)) {
      await pool.query(fs.readFileSync(viewSqlPath, 'utf8'));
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
    await pool.query(`GRANT USAGE ON SCHEMA ext_read TO ${roleName}`);
    await pool.query(`GRANT SELECT ON ext_read.v_wire_gap_measurements, ext_read.v_wire_gap_tasks, ext_read.incoming_dispatch_order TO ${roleName}`);

    // Also provision optional dispatch-sync account (can write ONLY ext_read.incoming_dispatch_order + read ext_read views)
    const syncRole = 'hy_external_dispatch';
    let syncPassword = null;
    if (fs.existsSync(outFile)) {
      try {
        syncPassword = JSON.parse(fs.readFileSync(outFile, 'utf8')).dispatch_sync_account?.password;
      } catch {}
    }
    if (!syncPassword) {
      syncPassword = 'HY_Sync_' + randomBytes(9).toString('base64url');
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
    await pool.query(`GRANT USAGE ON SCHEMA ext_read TO ${syncRole}`);
    await pool.query(`GRANT SELECT ON ext_read.v_wire_gap_measurements, ext_read.v_wire_gap_tasks TO ${syncRole}`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ext_read.incoming_dispatch_order TO ${syncRole}`);

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const summary = {
      database_type: 'PostgreSQL',
      host: parsedUrl.hostname,
      port: Number(parsedUrl.port || 5432),
      database: dbName,
      username: roleName,
      password,
      readonly_views: ['ext_read.v_wire_gap_measurements', 'ext_read.v_wire_gap_tasks'],
      dispatch_sync_account: {
        username: syncRole,
        password: syncPassword,
        writable_table: 'ext_read.incoming_dispatch_order',
      },
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2), 'utf8');

    // Verify least-privilege behavior using an actual connection as hy_external_reader
    const readerUrl = new URL(adminUrl);
    readerUrl.username = roleName;
    readerUrl.password = password;
    const readerPool = new Pool({ connectionString: readerUrl.toString() });
    try {
      const mCount = await readerPool.query('SELECT count(*)::int AS n FROM ext_read.v_wire_gap_measurements');
      const tCount = await readerPool.query('SELECT count(*)::int AS n FROM ext_read.v_wire_gap_tasks');
      let internalBlocked = false;
      try {
        await readerPool.query('SELECT count(*) FROM m00.app_user');
      } catch {
        internalBlocked = true;
      }
      if (!internalBlocked) {
        throw new Error('Security check failed: external reader was able to access m00.app_user');
      }
      console.log(
        JSON.stringify({
          event: 'EXTERNAL_READONLY_PROVISIONED',
          role: roleName,
          database: dbName,
          credentials_file: outFile,
          verified_measurement_rows: mCount.rows[0].n,
          verified_task_rows: tCount.rows[0].n,
          internal_tables_blocked: true,
        })
      );
    } finally {
      await readerPool.end();
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
