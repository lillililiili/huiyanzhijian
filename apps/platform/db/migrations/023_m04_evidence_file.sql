-- 023 (IMG06): M04 device defect snapshot evidence archive (Contract 15 §6.4 I09 & Doc 04 §M04 evidence_file).
-- Links to m04.measurement_record via (factory_id, source_device_id, source_record_key) without mutating immutable measurement payload_hash.

CREATE TABLE IF NOT EXISTS m04.evidence_file (
  id text PRIMARY KEY,
  factory_id text NOT NULL,
  source_device_id text NOT NULL,
  data_environment text NOT NULL CHECK (data_environment IN ('SIMULATED', 'REAL')),
  upload_id text NOT NULL,
  source_record_key text NOT NULL,
  evidence_kind text NOT NULL DEFAULT 'IMAGE' CHECK (evidence_kind IN ('IMAGE')),
  storage_key text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
  byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 8388608),
  sha256 char(64) NOT NULL,
  captured_at timestamptz(6),
  retention_class text NOT NULL DEFAULT 'STANDARD',
  availability text NOT NULL DEFAULT 'AVAILABLE' CHECK (availability IN ('AVAILABLE', 'MISSING', 'EXPIRED')),
  source_reference text,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE (factory_id, source_device_id, upload_id)
);

CREATE INDEX IF NOT EXISTS evidence_file_record_lookup
  ON m04.evidence_file (factory_id, source_device_id, source_record_key)
  WHERE availability = 'AVAILABLE';

CREATE INDEX IF NOT EXISTS evidence_file_sha256
  ON m04.evidence_file (sha256);

GRANT SELECT, INSERT, UPDATE ON m04.evidence_file TO hy_runtime;
