-- 034: WIRE_GAP limit evaluation switches to per-frame average (avgGapWidth / frame average of valid buildWidth).
-- Preserves immutable raw_payload / payload_hash and original per-point m04.measurement_value.value.

ALTER TABLE m04.measurement_projection
  ADD COLUMN IF NOT EXISTS frame_avg_value numeric;

CREATE OR REPLACE FUNCTION m04.safe_nonneg_numeric(raw text) RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF raw IS NULL OR btrim(raw) = '' THEN RETURN NULL; END IF;
  IF btrim(raw) !~ '^\d+(?:\.\d+)?$' THEN RETURN NULL; END IF;
  RETURN btrim(raw)::numeric;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION m04.safe_json_text(raw text, key text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE j jsonb;
BEGIN
  IF raw IS NULL OR btrim(raw) = '' THEN RETURN NULL; END IF;
  j := raw::jsonb;
  RETURN j ->> key;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

-- 1. Backfill m04.measurement_projection.frame_avg_value for all existing WIRE_GAP records.
WITH base AS (
  SELECT
    r.id AS record_id,
    r.factory_id,
    r.device_id,
    COALESCE(r.task_id, '') AS task_scope,
    COALESCE(
      NULLIF(r.raw_payload->'raw'->'data'->>'frame_key', ''),
      CASE
        WHEN r.source_record_id ~ '^.+-\d+$'
          THEN COALESCE(r.task_id, '') || '|' || to_char(r.sample_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || regexp_replace(r.source_record_id, '-\d+$', '')
        ELSE r.id
      END
    ) AS frame_key,
    v.data_status,
    v.value AS point_value,
    COALESCE(
      m04.safe_nonneg_numeric(r.raw_payload->'raw'->'data'->>'avg_gap_width'),
      CASE COALESCE(r.raw_payload->'raw'->'data'->>'gap_unit', 'mm')
        WHEN 'cm' THEN m04.safe_nonneg_numeric(m04.safe_json_text(r.raw_payload->'raw'->'data'->>'vendor_record_json', 'avgGapWidth')) * 10
        WHEN 'm'  THEN m04.safe_nonneg_numeric(m04.safe_json_text(r.raw_payload->'raw'->'data'->>'vendor_record_json', 'avgGapWidth')) * 1000
        WHEN 'mm' THEN m04.safe_nonneg_numeric(m04.safe_json_text(r.raw_payload->'raw'->'data'->>'vendor_record_json', 'avgGapWidth'))
        ELSE NULL
      END
    ) AS explicit_avg
  FROM m04.measurement_record r
  JOIN m04.measurement_value v ON v.record_id = r.id
  WHERE v.metric_code = 'WIRE_GAP'
),
frame_stats AS (
  SELECT
    factory_id,
    device_id,
    task_scope,
    frame_key,
    ROUND(AVG(point_value) FILTER (WHERE data_status = 'VALID' AND point_value IS NOT NULL AND point_value >= 0), 6) AS calc_avg
  FROM base
  GROUP BY factory_id, device_id, task_scope, frame_key
),
resolved AS (
  SELECT
    b.record_id,
    COALESCE(b.explicit_avg, fs.calc_avg) AS final_avg
  FROM base b
  JOIN frame_stats fs
    ON fs.factory_id = b.factory_id
   AND fs.device_id = b.device_id
   AND fs.task_scope = b.task_scope
   AND fs.frame_key = b.frame_key
)
UPDATE m04.measurement_projection p
SET frame_avg_value = res.final_avg
FROM resolved res
WHERE p.record_id = res.record_id
  AND res.final_avg IS NOT NULL;

-- 2. Re-evaluate existing STORED VALID WIRE_GAP evaluations (version=1) using frame_avg_value.
UPDATE m04.measurement_evaluation e
SET quality_result = CASE
      WHEN (e.rule_snapshot #>> '{comparison,operator}') = 'LE'
        THEN CASE WHEN p.frame_avg_value <= (e.rule_snapshot #>> '{comparison,upper}')::numeric THEN 'PASS' ELSE 'FAIL' END
      WHEN (e.rule_snapshot #>> '{comparison,operator}') = 'GE'
        THEN CASE WHEN p.frame_avg_value >= (e.rule_snapshot #>> '{comparison,lower}')::numeric THEN 'PASS' ELSE 'FAIL' END
      WHEN (e.rule_snapshot #>> '{comparison,operator}') = 'BETWEEN'
        THEN CASE WHEN p.frame_avg_value >= (e.rule_snapshot #>> '{comparison,lower}')::numeric
                   AND p.frame_avg_value <= (e.rule_snapshot #>> '{comparison,upper}')::numeric
                  THEN 'PASS' ELSE 'FAIL' END
      ELSE e.quality_result
    END,
    reason_code = CASE
      WHEN (e.rule_snapshot #>> '{comparison,operator}') IN ('LE', 'GE', 'BETWEEN') THEN NULL
      ELSE e.reason_code
    END
FROM m04.measurement_record r
JOIN m04.measurement_value v ON v.record_id = r.id
JOIN m04.measurement_projection p ON p.record_id = r.id
WHERE e.record_id = r.id
  AND e.version = 1
  AND r.receipt_status = 'STORED'
  AND v.metric_code = 'WIRE_GAP'
  AND v.data_status = 'VALID'
  AND p.frame_avg_value IS NOT NULL
  AND (e.rule_snapshot #>> '{comparison,operator}') IS NOT NULL
  AND (
    ((e.rule_snapshot #>> '{comparison,operator}') = 'LE' AND m04.safe_nonneg_numeric(e.rule_snapshot #>> '{comparison,upper}') IS NOT NULL)
    OR ((e.rule_snapshot #>> '{comparison,operator}') = 'GE' AND m04.safe_nonneg_numeric(e.rule_snapshot #>> '{comparison,lower}') IS NOT NULL)
    OR ((e.rule_snapshot #>> '{comparison,operator}') = 'BETWEEN'
        AND m04.safe_nonneg_numeric(e.rule_snapshot #>> '{comparison,lower}') IS NOT NULL
        AND m04.safe_nonneg_numeric(e.rule_snapshot #>> '{comparison,upper}') IS NOT NULL)
  );

-- 3. Rebuild derived m04.task_statistics from current facts/evaluations/projections.
TRUNCATE TABLE m04.task_statistics;
INSERT INTO m04.task_statistics(
  factory_id, task_id, total, valid, invalid, passed, failed, unevaluated, quarantined,
  first_sample_at, latest_sample_at, metric_code, unit,
  value_count, value_sum, minimum, maximum,
  all_value_count, all_value_sum, all_minimum, all_maximum,
  updated_at, calculation_version
)
SELECT
  r.factory_id,
  r.task_id,
  count(*)::bigint AS total,
  count(*) FILTER (WHERE v.data_status = 'VALID')::bigint AS valid,
  count(*) FILTER (WHERE v.data_status <> 'VALID')::bigint AS invalid,
  count(*) FILTER (WHERE e.quality_result = 'PASS')::bigint AS passed,
  count(*) FILTER (WHERE e.quality_result = 'FAIL')::bigint AS failed,
  count(*) FILTER (WHERE e.quality_result = 'NOT_EVALUATED')::bigint AS unevaluated,
  count(*) FILTER (WHERE r.receipt_status = 'QUARANTINED')::bigint AS quarantined,
  min(r.sample_time) AS first_sample_at,
  max(r.sample_time) AS latest_sample_at,
  min(v.metric_code) AS metric_code,
  min(v.unit) AS unit,
  count(*) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status = 'STORED')::bigint AS value_count,
  COALESCE(sum(p.numeric_value) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status = 'STORED'), 0) AS value_sum,
  min(p.numeric_value) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status = 'STORED') AS minimum,
  max(p.numeric_value) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL AND r.receipt_status = 'STORED') AS maximum,
  count(*) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL)::bigint AS all_value_count,
  COALESCE(sum(p.numeric_value) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL), 0) AS all_value_sum,
  min(p.numeric_value) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL) AS all_minimum,
  max(p.numeric_value) FILTER (WHERE v.data_status = 'VALID' AND p.numeric_value IS NOT NULL) AS all_maximum,
  now() AS updated_at,
  'PERF01.v1' AS calculation_version
FROM m04.measurement_record r
JOIN m04.measurement_value v ON v.record_id = r.id
JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = 1
JOIN m04.measurement_projection p ON p.record_id = r.id
WHERE r.task_id IS NOT NULL
GROUP BY r.factory_id, r.task_id;

-- 4. Rebuild derived m04.measurement_minute_rollup.
TRUNCATE TABLE m04.measurement_minute_rollup;
DO $$ BEGIN
  EXECUTE 'INSERT INTO m04.measurement_minute_rollup ' ||
    m04.rollup_rows_sql('(SELECT i.* FROM m04.measurement_rollup_input i JOIN m04.measurement_projection p ON p.record_id = i.id) x');
END $$;

-- 5. Remove unclosed legacy WIRE_GAP alarms so alarms:aggregate rebuilds them under the frame-average rule.
DELETE FROM m05.alarm_action
WHERE alarm_id IN (
  SELECT id FROM m05.alarm_event
  WHERE metric_code = 'WIRE_GAP' AND handling_state IN ('PENDING', 'PROCESSING')
);
DELETE FROM m05.alarm_event
WHERE metric_code = 'WIRE_GAP' AND handling_state IN ('PENDING', 'PROCESSING');
