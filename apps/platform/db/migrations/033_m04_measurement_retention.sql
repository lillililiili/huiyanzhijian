-- FT01: measurement detail is kept for a configured number of days (default 365, rose 2026-12-20).
-- Before a day is removed its rows are written to an archive file by the platform. Reports, alarms,
-- task summaries, per-minute summaries and the operation audit stay forever.
CREATE TABLE m04.retention_run (
 id uuid PRIMARY KEY,
 factory_id text NOT NULL,
 day_start timestamptz NOT NULL,
 day_end timestamptz NOT NULL,
 archive_file text NOT NULL,
 archived_rows bigint NOT NULL,
 deleted_rows bigint NOT NULL DEFAULT 0,
 state text NOT NULL CHECK (state IN ('ARCHIVED','PURGED')),
 started_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 UNIQUE (factory_id, day_start)
);
GRANT SELECT,INSERT,UPDATE ON m04.retention_run TO hy_runtime;
-- Lookups for the rows that point at a removed record.
CREATE INDEX ingestion_item_stored ON m04.ingestion_item(stored_id) WHERE stored_id IS NOT NULL;
CREATE INDEX ingestion_conflict_original ON m04.ingestion_conflict(original_record_id);
CREATE INDEX measurement_outbox_aggregate ON m04.measurement_outbox(aggregate_id);

-- Removes at most max_rows records sampled in [day_start, day_end) and everything that points at them.
-- Returns the evidence storage keys that are no longer referenced, so the caller can delete the files.
CREATE FUNCTION m04.purge_measurements(p_factory text, day_start timestamptz, day_end timestamptz, max_rows integer)
RETURNS TABLE(deleted bigint, storage_keys text[]) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,m04 AS $$
DECLARE ids text[]; keys text[];
BEGIN
 IF day_end > now() - interval '30 days' THEN RAISE EXCEPTION 'retention window too recent'; END IF;
 SELECT array_agg(id) INTO ids FROM (
  SELECT r.id FROM m04.measurement_record r
  WHERE r.factory_id=p_factory AND r.sample_time>=day_start AND r.sample_time<day_end
  ORDER BY r.derived_from_record_id IS NULL, r.ingest_order LIMIT max_rows) x;
 IF ids IS NULL THEN deleted:=0; storage_keys:='{}'; RETURN NEXT; RETURN; END IF;
 -- Derived rows of these records may sit outside the window; remove them together.
 ids := ids || COALESCE((SELECT array_agg(id) FROM m04.measurement_record WHERE derived_from_record_id=ANY(ids) AND NOT id=ANY(ids)),'{}');
 WITH gone AS (
  UPDATE m04.evidence_file f SET availability='EXPIRED'
  FROM m04.measurement_record r
  WHERE r.id=ANY(ids) AND f.factory_id=r.factory_id AND f.source_device_id=r.device_id AND f.source_record_key=r.source_record_key
   AND f.availability<>'EXPIRED'
  RETURNING f.storage_key)
 SELECT array_agg(DISTINCT storage_key) INTO keys FROM gone
  WHERE NOT EXISTS (SELECT 1 FROM m04.evidence_file o WHERE o.storage_key=gone.storage_key AND o.availability<>'EXPIRED');
 UPDATE m04.ingestion_item SET stored_id=NULL WHERE stored_id=ANY(ids);
 DELETE FROM m04.ingestion_conflict WHERE original_record_id=ANY(ids);
 DELETE FROM m04.measurement_association WHERE record_id=ANY(ids);
 DELETE FROM m04.measurement_outbox WHERE aggregate_id=ANY(ids);
 DELETE FROM m04.measurement_projection WHERE record_id=ANY(ids);
 DELETE FROM m04.measurement_qualification WHERE record_id=ANY(ids);
 DELETE FROM m04.measurement_evaluation WHERE record_id=ANY(ids);
 DELETE FROM m04.measurement_value WHERE record_id=ANY(ids);
 DELETE FROM m04.measurement_record WHERE id=ANY(ids) AND derived_from_record_id IS NOT NULL;
 DELETE FROM m04.measurement_record WHERE id=ANY(ids);
 deleted := array_length(ids,1); storage_keys := COALESCE(keys,'{}');
 RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION m04.purge_measurements(text,timestamptz,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION m04.purge_measurements(text,timestamptz,timestamptz,integer) TO hy_runtime;
