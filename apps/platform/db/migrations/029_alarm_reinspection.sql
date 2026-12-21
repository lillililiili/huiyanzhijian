-- RP01. Only add projections and a closure snapshot. No update to original facts.
CREATE INDEX task_scan_family ON m02.inspection_task
  (factory_id, (context_snapshot #>> '{scan_execution,source_task_id}'), started_at)
  WHERE context_snapshot #>> '{scan_execution,source_task_id}' IS NOT NULL;

ALTER TABLE m05.alarm_event ADD COLUMN reinspection_at_close jsonb;

-- M04: aggregate repeating samples by source metre. Only evaluated, effective
-- samples with an explicit meter segment can support a retest result.
CREATE TABLE m04.reinspection_meter (
  factory_id text NOT NULL, task_id text NOT NULL, metric_code text NOT NULL,
  position_m numeric(24,10), segment_id text, verdict text NOT NULL,
  samples bigint NOT NULL CHECK (samples >= 0),
  UNIQUE NULLS NOT DISTINCT (factory_id,task_id,metric_code,verdict,position_m,segment_id)
);
CREATE INDEX reinspection_segment ON m04.reinspection_meter
  (factory_id,task_id,metric_code,segment_id) WHERE samples > 0;

CREATE VIEW m04.reinspection_input AS
SELECT r.id, r.factory_id, r.task_id, v.metric_code,
  CASE WHEN r.position_quality='KNOWN' AND r.position_m>=0
         AND NULLIF(btrim(r.position_segment_id),'') IS NOT NULL THEN r.position_m END AS position_m,
  r.position_segment_id AS segment_id,
  CASE WHEN r.receipt_status='STORED' AND r.sample_kind='NEW_SAMPLE'
         AND r.data_status='VALID' AND v.data_status='VALID'
         AND q.eligibility='EFFECTIVE' AND e.quality_result IN ('FAIL','PASS')
       THEN e.quality_result ELSE 'UNUSABLE' END AS verdict
FROM m04.measurement_record r
JOIN m04.measurement_value v ON v.record_id=r.id
JOIN m04.measurement_evaluation e ON e.record_id=r.id AND e.version=1
JOIN m04.measurement_qualification q ON q.record_id=r.id AND q.version=1;

CREATE FUNCTION m04.record_reinspection_meter() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record; key_id text;
BEGIN
  IF TG_OP='UPDATE' THEN key_id:=NEW.id; ELSE key_id:=NEW.record_id; END IF;
  SELECT * INTO p FROM m04.reinspection_input WHERE id=key_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    UPDATE m04.reinspection_meter SET samples=samples-1
    WHERE factory_id=p.factory_id AND task_id=OLD.task_id AND metric_code=p.metric_code
      AND verdict=p.verdict AND position_m IS NOT DISTINCT FROM p.position_m
      AND segment_id IS NOT DISTINCT FROM p.segment_id;
  END IF;
  IF p.task_id IS NOT NULL THEN
    INSERT INTO m04.reinspection_meter AS s
      VALUES(p.factory_id,p.task_id,p.metric_code,p.position_m,p.segment_id,p.verdict,1)
    ON CONFLICT(factory_id,task_id,metric_code,verdict,position_m,segment_id)
      DO UPDATE SET samples=s.samples+1;
  END IF;
  RETURN NEW;
END $$;

-- The initial qualification follows value + evaluation. Later projection
-- backfills must never count a historical sample twice.
CREATE TRIGGER record_reinspection_meter AFTER INSERT ON m04.measurement_qualification
  FOR EACH ROW WHEN (NEW.version=1) EXECUTE FUNCTION m04.record_reinspection_meter();
CREATE TRIGGER move_reinspection_meter AFTER UPDATE OF task_id ON m04.measurement_record
  FOR EACH ROW WHEN (OLD.task_id IS DISTINCT FROM NEW.task_id)
  EXECUTE FUNCTION m04.record_reinspection_meter();

INSERT INTO m04.reinspection_meter
  SELECT factory_id,task_id,metric_code,position_m,segment_id,verdict,count(*)
    FROM m04.reinspection_input WHERE task_id IS NOT NULL
    GROUP BY factory_id,task_id,metric_code,position_m,segment_id,verdict;
GRANT SELECT ON m04.reinspection_input TO hy_runtime;
GRANT SELECT,INSERT,UPDATE(samples) ON m04.reinspection_meter TO hy_runtime;
