-- FT01: derived per-minute summaries for periodic reports (day/week/month/quarter/year).
-- Original records, evaluations and archived reports stay unchanged. Each stored projection
-- adds one sample to its (task, minute, metric) row; a periodic report then reads at most
-- one row per task-minute instead of every sample in the period.
-- Columns mirror every figure the exact report computes (ALM04/DLV01: limit values, failed
-- extremes, stationary repeats, moving-only totals, chart points with their limit).
CREATE TABLE m04.measurement_minute_rollup (
 factory_id text NOT NULL, task_id text NOT NULL, minute timestamptz NOT NULL,
 metric_code text NOT NULL, unit text NOT NULL, method_id text NOT NULL,
 total bigint NOT NULL, valid bigint NOT NULL, passed bigint NOT NULL, failed bigint NOT NULL,
 invalid bigint NOT NULL, unevaluated bigint NOT NULL, quarantined bigint NOT NULL,
 value_sum numeric NOT NULL, minimum numeric, maximum numeric,
 min_limit_upper numeric, max_limit_upper numeric, min_failed_value numeric, max_failed_value numeric,
 stationary_count bigint NOT NULL, moving_valid bigint NOT NULL, moving_passed bigint NOT NULL, moving_failed bigint NOT NULL,
 upper_min_any numeric, upper_max_any numeric, upper_nulls bigint NOT NULL,
 first_at timestamptz NOT NULL, first_id text NOT NULL, first_value numeric, first_result text, first_upper numeric,
 last_at timestamptz NOT NULL, last_id text NOT NULL, last_value numeric, last_result text, last_upper numeric,
 low_at timestamptz, low_id text, low_value numeric, low_result text, low_upper numeric,
 high_at timestamptz, high_id text, high_value numeric, high_result text, high_upper numeric,
 fail_high_at timestamptz, fail_high_id text, fail_high_value numeric, fail_high_upper numeric,
 first_failed_at timestamptz, last_failed_at timestamptz,
 max_ingest_order bigint NOT NULL,
 PRIMARY KEY (factory_id, minute, task_id, metric_code, unit, method_id)
);
CREATE INDEX measurement_minute_rollup_task ON m04.measurement_minute_rollup(factory_id, task_id, minute);

-- One row per sample, with the same rules the exact report uses.
CREATE VIEW m04.measurement_rollup_input AS
SELECT m.id, m.factory_id, m.task_id, date_trunc('minute',m.sample_time) AS minute, m.sample_time AS ts, m.ingest_order,
 v.metric_code, v.unit, coalesce(v.method_id,'') AS method_id, e.quality_result AS res,
 m.receipt_status='QUARANTINED' AS quarantined,
 (v.data_status='VALID' AND p.numeric_value IS NOT NULL AND m.receipt_status='STORED') AS usable,
 CASE WHEN v.data_status='VALID' AND p.numeric_value IS NOT NULL AND m.receipt_status='STORED' THEN p.numeric_value END AS val,
 CASE WHEN (e.rule_snapshot #>> '{comparison,upper}') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (e.rule_snapshot #>> '{comparison,upper}')::numeric END AS upper,
 COALESCE(COALESCE(m.raw_payload->'raw'->'data'->>'motion_state',m.raw_payload->'data'->>'motion_state')='STATIONARY_REPEAT',false) AS stationary
FROM m04.measurement_record m
JOIN m04.measurement_value v ON v.record_id=m.id
JOIN m04.measurement_evaluation e ON e.record_id=m.id AND e.version=1
LEFT JOIN m04.measurement_projection p ON p.record_id=m.id
WHERE m.task_id IS NOT NULL;

CREATE FUNCTION m04.rollup_projection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record; fail boolean;
BEGIN
 SELECT * INTO r FROM m04.measurement_rollup_input WHERE id=NEW.record_id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 fail := r.usable AND r.res='FAIL';
 INSERT INTO m04.measurement_minute_rollup AS s VALUES(
  r.factory_id,r.task_id,r.minute,r.metric_code,r.unit,r.method_id,
  1,r.usable::int,(r.usable AND r.res='PASS')::int,fail::int,(NOT r.usable)::int,
  COALESCE(r.usable AND r.res NOT IN ('PASS','FAIL'),false)::int,r.quarantined::int,
  coalesce(r.val,0),r.val,r.val,
  CASE WHEN r.usable THEN r.upper END,CASE WHEN r.usable THEN r.upper END,
  CASE WHEN fail THEN r.val END,CASE WHEN fail THEN r.val END,
  r.stationary::int,(r.usable AND NOT r.stationary)::int,(r.usable AND r.res='PASS' AND NOT r.stationary)::int,(fail AND NOT r.stationary)::int,
  r.upper,r.upper,(r.upper IS NULL)::int,
  r.ts,r.id,r.val,r.res,r.upper,
  r.ts,r.id,r.val,r.res,r.upper,
  CASE WHEN r.usable THEN r.ts END,CASE WHEN r.usable THEN r.id END,r.val,CASE WHEN r.usable THEN r.res END,CASE WHEN r.usable THEN r.upper END,
  CASE WHEN r.usable THEN r.ts END,CASE WHEN r.usable THEN r.id END,r.val,CASE WHEN r.usable THEN r.res END,CASE WHEN r.usable THEN r.upper END,
  CASE WHEN fail THEN r.ts END,CASE WHEN fail THEN r.id END,CASE WHEN fail THEN r.val END,CASE WHEN fail THEN r.upper END,
  CASE WHEN fail THEN r.ts END,CASE WHEN fail THEN r.ts END,
  r.ingest_order)
 ON CONFLICT(factory_id,minute,task_id,metric_code,unit,method_id) DO UPDATE SET
  total=s.total+1,valid=s.valid+EXCLUDED.valid,passed=s.passed+EXCLUDED.passed,failed=s.failed+EXCLUDED.failed,
  invalid=s.invalid+EXCLUDED.invalid,unevaluated=s.unevaluated+EXCLUDED.unevaluated,quarantined=s.quarantined+EXCLUDED.quarantined,
  value_sum=s.value_sum+EXCLUDED.value_sum,minimum=LEAST(s.minimum,EXCLUDED.minimum),maximum=GREATEST(s.maximum,EXCLUDED.maximum),
  min_limit_upper=LEAST(s.min_limit_upper,EXCLUDED.min_limit_upper),max_limit_upper=GREATEST(s.max_limit_upper,EXCLUDED.max_limit_upper),
  min_failed_value=LEAST(s.min_failed_value,EXCLUDED.min_failed_value),max_failed_value=GREATEST(s.max_failed_value,EXCLUDED.max_failed_value),
  stationary_count=s.stationary_count+EXCLUDED.stationary_count,moving_valid=s.moving_valid+EXCLUDED.moving_valid,
  moving_passed=s.moving_passed+EXCLUDED.moving_passed,moving_failed=s.moving_failed+EXCLUDED.moving_failed,
  upper_min_any=LEAST(s.upper_min_any,EXCLUDED.upper_min_any),upper_max_any=GREATEST(s.upper_max_any,EXCLUDED.upper_max_any),upper_nulls=s.upper_nulls+EXCLUDED.upper_nulls,
  first_at=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_at ELSE s.first_at END,
  first_id=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_id ELSE s.first_id END,
  first_value=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_value ELSE s.first_value END,
  first_result=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_result ELSE s.first_result END,
  first_upper=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_upper ELSE s.first_upper END,
  last_at=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_at ELSE s.last_at END,
  last_id=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_id ELSE s.last_id END,
  last_value=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_value ELSE s.last_value END,
  last_result=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_result ELSE s.last_result END,
  last_upper=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_upper ELSE s.last_upper END,
  low_at=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_at ELSE s.low_at END,
  low_id=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_id ELSE s.low_id END,
  low_value=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_value ELSE s.low_value END,
  low_result=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_result ELSE s.low_result END,
  low_upper=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_upper ELSE s.low_upper END,
  high_at=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_at ELSE s.high_at END,
  high_id=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_id ELSE s.high_id END,
  high_value=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_value ELSE s.high_value END,
  high_result=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_result ELSE s.high_result END,
  high_upper=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_upper ELSE s.high_upper END,
  fail_high_at=CASE WHEN EXCLUDED.fail_high_value IS NOT NULL AND (s.fail_high_value IS NULL OR EXCLUDED.fail_high_value>s.fail_high_value OR (EXCLUDED.fail_high_value=s.fail_high_value AND (EXCLUDED.fail_high_at,EXCLUDED.fail_high_id)<(s.fail_high_at,s.fail_high_id))) THEN EXCLUDED.fail_high_at ELSE s.fail_high_at END,
  fail_high_id=CASE WHEN EXCLUDED.fail_high_value IS NOT NULL AND (s.fail_high_value IS NULL OR EXCLUDED.fail_high_value>s.fail_high_value OR (EXCLUDED.fail_high_value=s.fail_high_value AND (EXCLUDED.fail_high_at,EXCLUDED.fail_high_id)<(s.fail_high_at,s.fail_high_id))) THEN EXCLUDED.fail_high_id ELSE s.fail_high_id END,
  fail_high_value=CASE WHEN EXCLUDED.fail_high_value IS NOT NULL AND (s.fail_high_value IS NULL OR EXCLUDED.fail_high_value>s.fail_high_value OR (EXCLUDED.fail_high_value=s.fail_high_value AND (EXCLUDED.fail_high_at,EXCLUDED.fail_high_id)<(s.fail_high_at,s.fail_high_id))) THEN EXCLUDED.fail_high_value ELSE s.fail_high_value END,
  fail_high_upper=CASE WHEN EXCLUDED.fail_high_value IS NOT NULL AND (s.fail_high_value IS NULL OR EXCLUDED.fail_high_value>s.fail_high_value OR (EXCLUDED.fail_high_value=s.fail_high_value AND (EXCLUDED.fail_high_at,EXCLUDED.fail_high_id)<(s.fail_high_at,s.fail_high_id))) THEN EXCLUDED.fail_high_upper ELSE s.fail_high_upper END,
  first_failed_at=LEAST(s.first_failed_at,EXCLUDED.first_failed_at),last_failed_at=GREATEST(s.last_failed_at,EXCLUDED.last_failed_at),
  max_ingest_order=GREATEST(s.max_ingest_order,EXCLUDED.max_ingest_order);
 RETURN NEW;
END $$;
CREATE TRIGGER projection_minute_rollup AFTER INSERT ON m04.measurement_projection
 FOR EACH ROW EXECUTE FUNCTION m04.rollup_projection();

-- The same per-minute figures computed from raw rows. Used once for the backfill below; the
-- platform runs the same aggregate for the few minutes that hold records a report leaves out.
CREATE FUNCTION m04.rollup_rows_sql(source text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$
SELECT 'SELECT factory_id,task_id,minute,metric_code,unit,method_id,
 count(*),count(*) FILTER(WHERE usable),count(*) FILTER(WHERE usable AND res=''PASS''),count(*) FILTER(WHERE usable AND res=''FAIL''),
 count(*) FILTER(WHERE NOT usable),count(*) FILTER(WHERE usable AND res NOT IN (''PASS'',''FAIL'')),count(*) FILTER(WHERE quarantined),
 coalesce(sum(val),0),min(val),max(val),
 min(upper) FILTER(WHERE usable),max(upper) FILTER(WHERE usable),
 min(val) FILTER(WHERE usable AND res=''FAIL''),max(val) FILTER(WHERE usable AND res=''FAIL''),
 count(*) FILTER(WHERE stationary),count(*) FILTER(WHERE usable AND NOT stationary),
 count(*) FILTER(WHERE usable AND res=''PASS'' AND NOT stationary),count(*) FILTER(WHERE usable AND res=''FAIL'' AND NOT stationary),
 min(upper),max(upper),count(*) FILTER(WHERE upper IS NULL),
 (array_agg(ts ORDER BY ts,id))[1],(array_agg(id ORDER BY ts,id))[1],(array_agg(val ORDER BY ts,id))[1],(array_agg(res ORDER BY ts,id))[1],(array_agg(upper ORDER BY ts,id))[1],
 (array_agg(ts ORDER BY ts DESC,id DESC))[1],(array_agg(id ORDER BY ts DESC,id DESC))[1],(array_agg(val ORDER BY ts DESC,id DESC))[1],(array_agg(res ORDER BY ts DESC,id DESC))[1],(array_agg(upper ORDER BY ts DESC,id DESC))[1],
 (array_agg(ts ORDER BY val,ts,id) FILTER(WHERE usable))[1],(array_agg(id ORDER BY val,ts,id) FILTER(WHERE usable))[1],(array_agg(val ORDER BY val,ts,id) FILTER(WHERE usable))[1],(array_agg(res ORDER BY val,ts,id) FILTER(WHERE usable))[1],(array_agg(upper ORDER BY val,ts,id) FILTER(WHERE usable))[1],
 (array_agg(ts ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],(array_agg(id ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],(array_agg(val ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],(array_agg(res ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],(array_agg(upper ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],
 (array_agg(ts ORDER BY val DESC,ts,id) FILTER(WHERE usable AND res=''FAIL''))[1],(array_agg(id ORDER BY val DESC,ts,id) FILTER(WHERE usable AND res=''FAIL''))[1],(array_agg(val ORDER BY val DESC,ts,id) FILTER(WHERE usable AND res=''FAIL''))[1],(array_agg(upper ORDER BY val DESC,ts,id) FILTER(WHERE usable AND res=''FAIL''))[1],
 min(ts) FILTER(WHERE usable AND res=''FAIL''),max(ts) FILTER(WHERE usable AND res=''FAIL''),max(ingest_order)
FROM '||source||' GROUP BY factory_id,task_id,minute,metric_code,unit,method_id'
$f$;
DO $$ BEGIN
 EXECUTE 'INSERT INTO m04.measurement_minute_rollup '||m04.rollup_rows_sql('(SELECT i.* FROM m04.measurement_rollup_input i JOIN m04.measurement_projection p ON p.record_id=i.id) x');
END $$;

-- Exceptions and over-limit lists only need the few rows that are not plain passes.
CREATE INDEX measurement_evaluation_not_pass ON m04.measurement_evaluation(record_id) WHERE version=1 AND quality_result<>'PASS';
CREATE INDEX measurement_value_not_valid ON m04.measurement_value(record_id) WHERE data_status<>'VALID';
CREATE INDEX measurement_projection_no_value ON m04.measurement_projection(record_id) WHERE numeric_value IS NULL;
-- History queries by time read the matching ingest range from this index.
CREATE INDEX measurement_sample_time ON m04.measurement_record(factory_id, sample_time, ingest_order);
CREATE INDEX measurement_record_not_stored ON m04.measurement_record(factory_id, task_id) WHERE receipt_status<>'STORED';
-- Meter resets are rare; reports count them through this index instead of reading every sample.
CREATE INDEX measurement_record_meter_reset ON m04.measurement_record(factory_id, task_id, sample_time)
 WHERE COALESCE(raw_payload->'raw'->'data'->>'position_event',raw_payload->'data'->>'position_event') IN ('METER_RESET','METER_ROLLBACK');

GRANT SELECT ON m04.measurement_rollup_input TO hy_runtime;
GRANT SELECT,INSERT,UPDATE ON m04.measurement_minute_rollup TO hy_runtime;
