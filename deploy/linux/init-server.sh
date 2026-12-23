#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$ROOT_DIR"

DO_BUILD=0
for arg in "$@"; do
  case "$arg" in
    --build) DO_BUILD=1 ;;
    -h|--help)
      echo "Usage: bash deploy/linux/init-server.sh [--build]"
      echo "  --build  Build business images (backend/web/admin-web) before starting"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root (needed for data directory ownership)." >&2
  exit 1
fi

command -v docker >/dev/null 2>&1 || { echo "docker is not installed." >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "docker compose v2 plugin is not installed." >&2; exit 1; }

if [ "$DO_BUILD" -eq 1 ]; then
  echo "[1/7] Building business images..."
  docker compose -f docker-compose.local.yml build
else
  echo "[1/7] Checking required local Docker images..."
  for img in \
    postgis/postgis:16-3.5 \
    influxdb:2.9.1 \
    huiyanzhijian-backend:latest \
    huiyanzhijian-web:latest \
    huiyanzhijian-admin-web:latest; do
    if ! docker image inspect "$img" >/dev/null 2>&1; then
      echo "Missing local image: $img (load offline images first or run with --build)" >&2
      exit 1
    fi
  done
fi

echo "[2/7] Preparing ./data and ./runtime directories..."
mkdir -p \
  data/postgres \
  data/influxdb/data \
  data/influxdb/config \
  data/evidence \
  data/archive \
  data/collector \
  runtime/b1 \
  runtime/ts01/secrets \
  runtime/edge-sync \
  runtime/inspur
chmod 700 data/postgres
chown -R 999:999 data/postgres
chown -R 1000:1000 data/evidence data/archive data/collector runtime/ts01/secrets
chmod -R a+rX adapters/inspur/http
chmod 755 runtime runtime/inspur
[ -f runtime/inspur/hy-jx-real-01.json ] && chmod 644 runtime/inspur/hy-jx-real-01.json

if [ -f infra/databases/postgresql/init/b1-init.sh ]; then
  sed -i 's/\r$//' infra/databases/postgresql/init/b1-init.sh
  chmod 755 infra/databases/postgresql/init/b1-init.sh
fi

echo "[3/7] Generating local credentials (existing files preserved)..."
docker run --rm --user root \
  -v "$ROOT_DIR/runtime:/run/hy-runtime" \
  huiyanzhijian-backend:latest \
  node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const secret = () => crypto.randomBytes(24).toString("base64url");
const hex32 = () => crypto.randomBytes(32).toString("hex");

const accessPath = "/run/hy-runtime/b1/access.json";
fs.mkdirSync("/run/hy-runtime/b1", { recursive: true });
fs.mkdirSync("/run/hy-runtime/ts01/secrets", { recursive: true });

if (!fs.existsSync(accessPath)) {
  const catalog = JSON.parse(fs.readFileSync("/app/platform/config/initial-catalog.json", "utf8"));
  const users = Object.fromEntries(catalog.users.map(u => [u.username, secret()]));
  fs.writeFileSync(accessPath, JSON.stringify({ users, device_token: secret() }, null, 2) + "\n", { mode: 0o600 });
  console.log("Created runtime/b1/access.json (values not printed).");
} else {
  console.log("Preserved existing runtime/b1/access.json.");
}

const influxEnvPath = "/run/hy-runtime/ts01/influx-init.env";
if (!fs.existsSync(influxEnvPath)) {
  fs.writeFileSync(
    influxEnvPath,
    [
      "DOCKER_INFLUXDB_INIT_MODE=setup",
      "DOCKER_INFLUXDB_INIT_USERNAME=huiyan-center",
      "DOCKER_INFLUXDB_INIT_PASSWORD=" + hex32(),
      "DOCKER_INFLUXDB_INIT_ADMIN_TOKEN=" + hex32(),
      "DOCKER_INFLUXDB_INIT_ORG=huiyan-center",
      "DOCKER_INFLUXDB_INIT_BUCKET=ovality-samples",
      "DOCKER_INFLUXDB_INIT_RETENTION=0",
    ].join("\n") + "\n",
    { mode: 0o600 }
  );
  console.log("Created runtime/ts01/influx-init.env (values not printed).");
} else {
  console.log("Preserved existing runtime/ts01/influx-init.env.");
}

const stackEnvPath = "/run/hy-runtime/stack.env";
if (!fs.existsSync(stackEnvPath)) {
  fs.writeFileSync(
    stackEnvPath,
    [
      "B1_MIGRATION_PASSWORD=" + secret(),
      "B1_RUNTIME_PASSWORD=" + secret(),
      "B1_CURSOR_SECRET=" + secret(),
      "ENABLED_METRICS=WIRE_GAP",
      "MEASUREMENT_RETENTION_DAYS=365",
    ].join("\n") + "\n",
    { mode: 0o600 }
  );
  console.log("Created runtime/stack.env (values not printed).");
} else {
  console.log("Preserved existing runtime/stack.env.");
}

fs.mkdirSync("/run/hy-runtime/inspur", { recursive: true });
const collectorEnvPath = "/run/hy-runtime/inspur/collector.env";
if (!fs.existsSync(collectorEnvPath)) {
  const token = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(collectorEnvPath, "DEVICE_TOKEN=" + token + "\n", { mode: 0o600 });
  console.log("Created runtime/inspur/collector.env (values not printed).");
} else {
  console.log("Preserved existing runtime/inspur/collector.env.");
}
'

COMPOSE=(docker compose --env-file runtime/stack.env -f docker-compose.server.yml)

echo "[4/7] Starting database and ovality-timeseries..."
"${COMPOSE[@]}" up -d --wait database ovality-timeseries

ROLE_EXISTS="$("${COMPOSE[@]}" exec -T database psql -U hy_migrator -d huiyan_b1 -tAc "SELECT 1 FROM pg_roles WHERE rolname='hy_runtime';" | tr -d '[:space:]')"
if [ "$ROLE_EXISTS" != "1" ]; then
  echo "Creating hy_runtime role from 10-b1.sh..."
  "${COMPOSE[@]}" exec -T database sh -c "tr -d '\r' < /docker-entrypoint-initdb.d/10-b1.sh | sh"
fi

echo "[5/7] Authorizing bucket-scoped InfluxDB token..."
"${COMPOSE[@]}" run --rm --no-deps --user root \
  -v "$ROOT_DIR/runtime/ts01:/run/ts01" \
  backend node -e '
const fs = require("node:fs");
const cfg = Object.fromEntries(
  fs.readFileSync("/run/ts01/influx-init.env", "utf8")
    .trim().split(/\r?\n/)
    .filter(l => l.includes("="))
    .map(l => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]; })
);
const url = "http://ovality-timeseries:8086";
const headers = { Authorization: "Token " + cfg.DOCKER_INFLUXDB_INIT_ADMIN_TOKEN, "Content-Type": "application/json" };
const tokenFile = "/run/ts01/secrets/runtime.token";
(async () => {
  fs.mkdirSync("/run/ts01/secrets", { recursive: true });
  if (fs.existsSync(tokenFile)) {
    fs.chownSync(tokenFile, 1000, 1000);
    fs.chmodSync(tokenFile, 0o600);
    console.log("Preserved existing runtime/ts01/secrets/runtime.token.");
    return;
  }
  const res = await fetch(url + "/api/v2/buckets?org=huiyan-center&name=ovality-samples", { headers });
  if (!res.ok) throw Error("Bucket lookup failed: HTTP " + res.status);
  const buckets = (await res.json()).buckets;
  if (!Array.isArray(buckets) || buckets.length !== 1) throw Error("Bucket unavailable");
  const b = buckets[0];
  const auth = await fetch(url + "/api/v2/authorizations", {
    method: "POST",
    headers,
    body: JSON.stringify({
      orgID: b.orgID,
      description: "TS01 center OVALITY read/write only",
      permissions: ["read", "write"].map(action => ({ action, resource: { type: "buckets", id: b.id, orgID: b.orgID } })),
    }),
  });
  if (!auth.ok) throw Error("Bucket authorization failed: HTTP " + auth.status);
  const a = await auth.json();
  fs.writeFileSync(tokenFile, a.token, { mode: 0o600 });
  fs.chownSync(tokenFile, 1000, 1000);
  fs.writeFileSync("/run/ts01/target.json", JSON.stringify({ orgID: b.orgID, bucketID: b.id, authorizationID: a.id }) + "\n");
  console.log("Created bucket-scoped runtime.token.");
})().catch(e => { console.error(e.message); process.exit(1); });
'

echo "[6/7] Running database migrations and fixed catalog bootstrap..."
B1_MIGRATION_PASSWORD="$(grep '^B1_MIGRATION_PASSWORD=' runtime/stack.env | cut -d= -f2-)"
export MIGRATION_DATABASE_URL="postgres://hy_migrator:${B1_MIGRATION_PASSWORD}@database:5432/huiyan_b1"
"${COMPOSE[@]}" run --rm --no-deps -e MIGRATION_DATABASE_URL backend node dist/db/migrate.js
"${COMPOSE[@]}" run --rm --no-deps -e MIGRATION_DATABASE_URL -e ACCESS_FILE=/run/b1-access.json \
  -v "$ROOT_DIR/runtime/b1/access.json:/run/b1-access.json:ro" \
  backend node dist/db/bootstrap.js
unset MIGRATION_DATABASE_URL

# Revoke simulator credential for production deployment (human accounts remain active).
"${COMPOSE[@]}" exec -T database psql -U hy_migrator -d huiyan_b1 -v ON_ERROR_STOP=1 \
  -c "UPDATE m00.access_credential SET revoked_at = now() WHERE id = 'b1-simulator' AND revoked_at IS NULL;" >/dev/null

# Remove simulated devices, register real device HY-JX-REAL-01, and sync collector credential.
COLLECTOR_TOKEN_HASH="$(grep '^DEVICE_TOKEN=' runtime/inspur/collector.env | cut -d= -f2- | tr -d '\r\n' | sha256sum | awk '{print $1}')"
if [ "${#COLLECTOR_TOKEN_HASH}" -ne 64 ]; then
  echo "Invalid DEVICE_TOKEN hash length in runtime/inspur/collector.env" >&2
  exit 1
fi
"${COMPOSE[@]}" exec -T database psql -U hy_migrator -d huiyan_b1 -v ON_ERROR_STOP=1 <<SQL >/dev/null
BEGIN;
DELETE FROM m01.device WHERE data_environment = 'SIMULATED';

INSERT INTO m01.device (
  id, factory_id, line_id, process_id, code, name, metric_code, model,
  enabled, data_environment, capability_version, raw_schema_versions,
  source_identification, source_metadata
) VALUES (
  'HY-JX-REAL-01', 'factory-local', 'line-jx', 'process-jx',
  'HY-JX-REAL-01', '铜丝屏蔽相邻铜丝间隙检测设备', 'WIRE_GAP', 'WIE-TS-3220',
  true, 'REAL', 'odm-http-v1', ARRAY['inspur-gap-http.v1'],
  'SAMPLE_ID',
  '{"id":"HY-JX-REAL-01","ip":"192.168.1.172:8100","line":"铜丝屏蔽工位","name":"铜丝屏蔽相邻铜丝间隙检测设备","image":"assets/images/device-jx.png","model":"WIE-TS-3220","metric":"jx","source":"设备自动采集"}'::jsonb
)
ON CONFLICT (id) DO UPDATE SET
  enabled = true,
  data_environment = 'REAL',
  capability_version = EXCLUDED.capability_version,
  raw_schema_versions = EXCLUDED.raw_schema_versions,
  source_metadata = EXCLUDED.source_metadata,
  updated_at = now();

INSERT INTO m00.access_credential (
  id, token_hash, factory_id, device_ids, data_environment, scopes, expires_at, revoked_at
) VALUES (
  'real-hy-jx-real-01', '${COLLECTOR_TOKEN_HASH}', 'factory-local', ARRAY['HY-JX-REAL-01'],
  'REAL', ARRAY['device:ingest'], now() + interval '3650 days', NULL
)
ON CONFLICT (id) DO UPDATE SET
  token_hash = EXCLUDED.token_hash,
  device_ids = EXCLUDED.device_ids,
  data_environment = EXCLUDED.data_environment,
  scopes = EXCLUDED.scopes,
  expires_at = EXCLUDED.expires_at,
  revoked_at = NULL,
  version = m00.access_credential.version + 1;
COMMIT;
SQL

echo "[7/7] Starting all 6 production services..."
"${COMPOSE[@]}" up -d --wait

echo "=== Health checks ==="
for u in \
  "http://127.0.0.1:4192/api/v1/health/ready" \
  "http://127.0.0.1:4181/healthz" \
  "http://127.0.0.1:4182/healthz"; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' "$u" || true)"
  echo "$u -> HTTP $code"
done

echo "=== Done ==="
echo "Initial credentials saved in: $ROOT_DIR/runtime/b1/access.json"
echo "Persistent data stored under: $ROOT_DIR/data/"
