-- FT01: derived per-minute summaries for periodic reports (day/week/month/quarter/year).
-- Original records, evaluations and archived reports stay unchanged. Each stored projection
-- adds one sample to its (task, minute, metric) row; a periodic report then reads at most
-- one row per task-minute instead of every sample in the period.
CREATE TABLE m04.measurement_minute_rollup (
 factory_id text NOT NULL, task_id text NOT NULL, minute timestamptz NOT NULL,
 metric_code text NOT NULL, unit text NOT NULL, method_id text NOT NULL,
 total bigint NOT NULL, valid bigint NOT NULL, passed bigint NOT NULL, failed bigint NOT NULL,
 invalid bigint NOT NULL, unevaluated bigint NOT NULL, quarantined bigint NOT NULL,
 value_sum numeric NOT NULL, minimum numeric, maximum numeric,
 first_at timestamptz NOT NULL, first_id text NOT NULL, first_value numeric, first_result text,
 last_at timestamptz NOT NULL, last_id text NOT NULL, last_value numeric, last_result text,
 low_at timestamptz, low_id text, low_value numeric, low_result text,
 high_at timestamptz, high_id text, high_value numeric, high_result text,
 first_failed_at timestamptz, last_failed_at timestamptz,
 max_ingest_order bigint NOT NULL,
 PRIMARY KEY (factory_id, minute, task_id, metric_code, unit, method_id)
);
CREATE INDEX measurement_minute_rollup_task ON m04.measurement_minute_rollup(factory_id, task_id, minute);

CREATE FUNCTION m04.rollup_projection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record; usable boolean; val numeric; res text;
BEGIN
 SELECT m.id,m.factory_id,m.task_id,m.sample_time,m.ingest_order,m.receipt_status,
  v.metric_code,v.unit,coalesce(v.method_id,'') method_id,v.data_status,e.quality_result INTO STRICT r
 FROM m04.measurement_record m JOIN m04.measurement_value v ON v.record_id=m.id
 JOIN m04.measurement_evaluation e ON e.record_id=m.id AND e.version=1 WHERE m.id=NEW.record_id;
 IF r.task_id IS NULL THEN RETURN NEW; END IF;
 usable := r.data_status='VALID' AND NEW.numeric_value IS NOT NULL AND r.receipt_status='STORED';
 val := CASE WHEN usable THEN NEW.numeric_value END;
 res := r.quality_result;
 INSERT INTO m04.measurement_minute_rollup AS s(factory_id,task_id,minute,metric_code,unit,method_id,
  total,valid,passed,failed,invalid,unevaluated,quarantined,value_sum,minimum,maximum,
  first_at,first_id,first_value,first_result,last_at,last_id,last_value,last_result,
  low_at,low_id,low_value,low_result,high_at,high_id,high_value,high_result,
  first_failed_at,last_failed_at,max_ingest_order)
 VALUES(r.factory_id,r.task_id,date_trunc('minute',r.sample_time),r.metric_code,r.unit,r.method_id,
  1,usable::int,(usable AND res='PASS')::int,(usable AND res='FAIL')::int,(NOT usable)::int,
  (usable AND res NOT IN ('PASS','FAIL'))::int,(r.receipt_status='QUARANTINED')::int,
  coalesce(val,0),val,val,
  r.sample_time,r.id,val,res,r.sample_time,r.id,val,res,
  CASE WHEN usable THEN r.sample_time END,CASE WHEN usable THEN r.id END,val,CASE WHEN usable THEN res END,
  CASE WHEN usable THEN r.sample_time END,CASE WHEN usable THEN r.id END,val,CASE WHEN usable THEN res END,
  CASE WHEN usable AND res='FAIL' THEN r.sample_time END,CASE WHEN usable AND res='FAIL' THEN r.sample_time END,
  r.ingest_order)
 ON CONFLICT(factory_id,minute,task_id,metric_code,unit,method_id) DO UPDATE SET
  total=s.total+1,valid=s.valid+EXCLUDED.valid,passed=s.passed+EXCLUDED.passed,failed=s.failed+EXCLUDED.failed,
  invalid=s.invalid+EXCLUDED.invalid,unevaluated=s.unevaluated+EXCLUDED.unevaluated,quarantined=s.quarantined+EXCLUDED.quarantined,
  value_sum=s.value_sum+EXCLUDED.value_sum,minimum=LEAST(s.minimum,EXCLUDED.minimum),maximum=GREATEST(s.maximum,EXCLUDED.maximum),
  first_at=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_at ELSE s.first_at END,
  first_id=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_id ELSE s.first_id END,
  first_value=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_value ELSE s.first_value END,
  first_result=CASE WHEN (EXCLUDED.first_at,EXCLUDED.first_id)<(s.first_at,s.first_id) THEN EXCLUDED.first_result ELSE s.first_result END,
  last_at=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_at ELSE s.last_at END,
  last_id=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_id ELSE s.last_id END,
  last_value=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_value ELSE s.last_value END,
  last_result=CASE WHEN (EXCLUDED.last_at,EXCLUDED.last_id)>(s.last_at,s.last_id) THEN EXCLUDED.last_result ELSE s.last_result END,
  low_at=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_at ELSE s.low_at END,
  low_id=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_id ELSE s.low_id END,
  low_result=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_result ELSE s.low_result END,
  low_value=CASE WHEN EXCLUDED.low_value IS NOT NULL AND (s.low_value IS NULL OR (EXCLUDED.low_value,EXCLUDED.low_at,EXCLUDED.low_id)<(s.low_value,s.low_at,s.low_id)) THEN EXCLUDED.low_value ELSE s.low_value END,
  high_at=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_at ELSE s.high_at END,
  high_id=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_id ELSE s.high_id END,
  high_result=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_result ELSE s.high_result END,
  high_value=CASE WHEN EXCLUDED.high_value IS NOT NULL AND (s.high_value IS NULL OR EXCLUDED.high_value>s.high_value OR (EXCLUDED.high_value=s.high_value AND (EXCLUDED.high_at,EXCLUDED.high_id)<(s.high_at,s.high_id))) THEN EXCLUDED.high_value ELSE s.high_value END,
  first_failed_at=LEAST(s.first_failed_at,EXCLUDED.first_failed_at),last_failed_at=GREATEST(s.last_failed_at,EXCLUDED.last_failed_at),
  max_ingest_order=GREATEST(s.max_ingest_order,EXCLUDED.max_ingest_order);
 RETURN NEW;
END $$;
CREATE TRIGGER projection_minute_rollup AFTER INSERT ON m04.measurement_projection
 FOR EACH ROW EXECUTE FUNCTION m04.rollup_projection();

-- Backfill existing samples once, with the same rules as the trigger.
INSERT INTO m04.measurement_minute_rollup(factory_id,task_id,minute,metric_code,unit,method_id,
 total,valid,passed,failed,invalid,unevaluated,quarantined,value_sum,minimum,maximum,
 first_at,first_id,first_value,first_result,last_at,last_id,last_value,last_result,
 low_at,low_id,low_value,low_result,high_at,high_id,high_value,high_result,
 first_failed_at,last_failed_at,max_ingest_order)
SELECT factory_id,task_id,minute,metric_code,unit,method_id,
 count(*),count(*) FILTER(WHERE usable),count(*) FILTER(WHERE usable AND res='PASS'),count(*) FILTER(WHERE usable AND res='FAIL'),
 count(*) FILTER(WHERE NOT usable),count(*) FILTER(WHERE usable AND res NOT IN ('PASS','FAIL')),count(*) FILTER(WHERE quarantined),
 coalesce(sum(val),0),min(val),max(val),
 (array_agg(ts ORDER BY ts,id))[1],(array_agg(id ORDER BY ts,id))[1],(array_agg(val ORDER BY ts,id))[1],(array_agg(res ORDER BY ts,id))[1],
 (array_agg(ts ORDER BY ts DESC,id DESC))[1],(array_agg(id ORDER BY ts DESC,id DESC))[1],(array_agg(val ORDER BY ts DESC,id DESC))[1],(array_agg(res ORDER BY ts DESC,id DESC))[1],
 (array_agg(ts ORDER BY val,ts,id) FILTER(WHERE usable))[1],(array_agg(id ORDER BY val,ts,id) FILTER(WHERE usable))[1],(array_agg(val ORDER BY val,ts,id) FILTER(WHERE usable))[1],(array_agg(res ORDER BY val,ts,id) FILTER(WHERE usable))[1],
 (array_agg(ts ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],(array_agg(id ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],(array_agg(val ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],(array_agg(res ORDER BY val DESC,ts,id) FILTER(WHERE usable))[1],
 min(ts) FILTER(WHERE usable AND res='FAIL'),max(ts) FILTER(WHERE usable AND res='FAIL'),max(ingest_order)
FROM (
 SELECT m.factory_id,m.task_id,date_trunc('minute',m.sample_time) AS minute,v.metric_code,v.unit,coalesce(v.method_id,'') method_id,
  m.sample_time AS ts,m.id,m.ingest_order,e.quality_result res,m.receipt_status='QUARANTINED' quarantined,
  (v.data_status='VALID' AND p.numeric_value IS NOT NULL AND m.receipt_status='STORED') usable,
  CASE WHEN v.data_status='VALID' AND p.numeric_value IS NOT NULL AND m.receipt_status='STORED' THEN p.numeric_value END val
 FROM m04.measurement_projection p JOIN m04.measurement_record m ON m.id=p.record_id
 JOIN m04.measurement_value v ON v.record_id=m.id
 JOIN m04.measurement_evaluation e ON e.record_id=m.id AND e.version=1
 WHERE m.task_id IS NOT NULL
) x GROUP BY factory_id,task_id,minute,metric_code,unit,method_id;

-- Exceptions and over-limit lists only need the few rows that are not plain passes.
CREATE INDEX measurement_evaluation_not_pass ON m04.measurement_evaluation(record_id) WHERE version=1 AND quality_result<>'PASS';
CREATE INDEX measurement_value_not_valid ON m04.measurement_value(record_id) WHERE data_status<>'VALID';
CREATE INDEX measurement_projection_no_value ON m04.measurement_projection(record_id) WHERE numeric_value IS NULL;
-- History queries by time read the matching ingest range from this index.
CREATE INDEX measurement_sample_time ON m04.measurement_record(factory_id, sample_time, ingest_order);
CREATE INDEX measurement_record_not_stored ON m04.measurement_record(factory_id, task_id) WHERE receipt_status<>'STORED';

GRANT SELECT ON m04.measurement_minute_rollup TO hy_runtime;
GRANT INSERT,UPDATE ON m04.measurement_minute_rollup TO hy_runtime;
