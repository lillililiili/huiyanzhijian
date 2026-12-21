-- 031: Harden external read-only views (ext_read) for production Ecode / MES consumption:
-- 1. Suppress unconfirmed fallback placeholder specifications (e.g. SP110-800) as NULL.
-- 2. Default to REAL equipment data only (SIMULATED isolated unless session opt-in hy.ext_include_simulated='on').
-- 3. Exclude voided rounds (report_excluded = true), cancelled tasks, and non-EFFECTIVE qualifications.
-- 4. Resolve latest evaluation/qualification version, effective reassigned task order, and central archived image availability.
-- 5. Preserve original 26 columns (exact names, order, and types) for backward compatibility; append new trace columns at end.

CREATE OR REPLACE FUNCTION ext_read.has_confirmed_specification(
  recipe_version_id text,
  specification_id text,
  association_version bigint,
  context_snapshot jsonb
) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT
    recipe_version_id IS NOT NULL
    OR COALESCE(context_snapshot ->> 'specification_source', '') IN ('DISPATCH_MATCHED', 'USER_CONFIRMED')
    OR (
      COALESCE(association_version, 1) > 1
      AND NULLIF(btrim(context_snapshot #>> '{specification,id}'), '') IS NOT NULL
      AND specification_id IS DISTINCT FROM (context_snapshot #>> '{specification,id}')
    );
$$;

-- 1. 铜丝屏蔽间隙 · 逐点测量明细对外只读视图（保持前 26 列原名原型兼容，末尾追加 4 列）
CREATE OR REPLACE VIEW ext_read.v_wire_gap_measurements AS
SELECT
  r.ingest_order,
  r.id AS record_id,
  w.external_code AS work_order_code,
  s.spool_code,
  CASE
    WHEN COALESCE(t.association_version, 0) > 0 AND t.work_order_id IS DISTINCT FROM t.original_work_order_id
    THEN w.external_code::text
    ELSE COALESCE(NULLIF(btrim(o.line_id), ''), NULLIF(btrim(vj ->> 'lineId'), ''), s.spool_code)::text
  END AS odm_line_id,
  t.task_code,
  CASE WHEN spec_flag.confirmed THEN sp.code ELSE NULL END::text AS specification_code,
  CASE WHEN spec_flag.confirmed THEN sp.name ELSE NULL END::text AS specification_name,
  CASE WHEN spec_flag.confirmed THEN sp.voltage_kv ELSE NULL END::numeric(10,3) AS voltage_kv,
  CASE WHEN spec_flag.confirmed THEN sp.conductor_area_mm2 ELSE NULL END::numeric(16,4) AS conductor_area_mm2,
  CASE WHEN spec_flag.confirmed THEN sp.core_count ELSE NULL END::integer AS core_count,
  d.code AS device_code,
  d.name AS device_name,
  d.model AS device_model,
  (r.sample_time AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS sample_time_bjt,
  (r.received_at AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS received_time_bjt,
  ROUND(r.position_m, 4) AS position_m,
  CASE
    WHEN (vj ->> 'coreSpeed') ~ '^-?[0-9]+(\.[0-9]+)?$' AND (vj ->> 'coreSpeed')::numeric >= 0
    THEN ROUND((vj ->> 'coreSpeed')::numeric, 2)
    ELSE NULL
  END AS core_speed_m_min,
  ROUND(v.value, 4) AS gap_width_mm,
  v.unit,
  CASE
    WHEN (e.rule_snapshot #>> '{comparison,upper}') ~ '^-?[0-9]+(\.[0-9]+)?$'
    THEN ROUND((e.rule_snapshot #>> '{comparison,upper}')::numeric, 4)
    ELSE NULL
  END AS limit_upper_mm,
  r.data_status,
  CASE r.data_status
    WHEN 'VALID' THEN '有效'
    WHEN 'INVALID' THEN '无效'
    WHEN 'MISSING' THEN '缺测'
    ELSE r.data_status
  END AS data_status_cn,
  e.quality_result,
  CASE e.quality_result
    WHEN 'PASS' THEN '符合'
    WHEN 'FAIL' THEN '超限'
    ELSE '未判定'
  END AS quality_result_cn,
  CASE
    WHEN img.has_archived_image THEN ('/api/v1/measurements/' || r.id || '/image')::text
    ELSE NULL::text
  END AS image_url,
  t.id AS task_id,
  CASE
    WHEN (t.context_snapshot #>> '{scan_execution,round}') ~ '^[0-9]+$'
    THEN (t.context_snapshot #>> '{scan_execution,round}')::integer
    ELSE 1
  END AS round_no,
  img.has_archived_image,
  CASE
    WHEN e.quality_result = 'FAIL' AND r.task_id IS NOT NULL
    THEN COALESCE(alarm_conc.conclusion_cn, '待处理')
    ELSE NULL::text
  END AS alarm_conclusion_cn
FROM m04.measurement_record r
JOIN m04.measurement_value v ON v.record_id = r.id
JOIN LATERAL (
  SELECT me.quality_result, me.rule_snapshot
  FROM m04.measurement_evaluation me
  WHERE me.record_id = r.id
  ORDER BY me.version DESC
  LIMIT 1
) e ON true
JOIN LATERAL (
  SELECT mq.eligibility
  FROM m04.measurement_qualification mq
  WHERE mq.record_id = r.id
  ORDER BY mq.version DESC
  LIMIT 1
) q ON q.eligibility = 'EFFECTIVE'
LEFT JOIN m02.inspection_task t ON t.id = r.task_id
LEFT JOIN m02.cable_spool s ON s.id = t.spool_id
LEFT JOIN m02.work_order w ON w.id = t.work_order_id
LEFT JOIN m02.odm_order_binding o ON o.binding_id = r.binding_id
LEFT JOIN m01.product_specification sp ON sp.id = t.specification_id
LEFT JOIN m01.device d ON d.id = r.device_id
LEFT JOIN LATERAL (SELECT ext_read.try_vendor_json(r.raw_payload) AS vj) vendor_doc ON true
LEFT JOIN LATERAL (
  SELECT
    t.id IS NOT NULL
    AND ext_read.has_confirmed_specification(t.recipe_version_id, t.specification_id, t.association_version, t.context_snapshot) AS confirmed
) spec_flag ON true
LEFT JOIN LATERAL (
  SELECT EXISTS (
    SELECT 1
    FROM m04.evidence_file ef
    WHERE ef.factory_id = r.factory_id
      AND ef.source_device_id = r.device_id
      AND ef.source_record_key = r.source_record_key
      AND ef.data_environment = r.data_environment
      AND ef.availability = 'AVAILABLE'
  ) AS has_archived_image
) img ON true
LEFT JOIN LATERAL (
  SELECT CASE COALESCE(best.conclusion, 'PENDING')
    WHEN 'REWORK' THEN '现场已处理'
    WHEN 'CONCESSION' THEN '让步接收'
    WHEN 'OTHER' THEN '其他处理'
    WHEN 'UNSPECIFIED' THEN '已处理'
    WHEN 'FALSE_ALARM' THEN '误报'
    ELSE '待处理'
  END AS conclusion_cn
  FROM (
    SELECT
      CASE
        WHEN ae.handling_state = 'REVIEWED' THEN COALESCE(ae.disposition, 'UNSPECIFIED')
        WHEN COALESCE(ae.disposition, '') = 'FALSE_ALARM' THEN 'PENDING'
        ELSE COALESCE(ae.disposition, 'UNSPECIFIED')
      END AS conclusion
    FROM m05.alarm_event ae
    WHERE ae.factory_id = r.factory_id
      AND ae.task_id = r.task_id
      AND ae.handling_state IN ('HANDLED', 'REVIEWED')
      AND (ae.trigger_snapshot -> 'records') ? r.id
    ORDER BY
      CASE
        WHEN ae.handling_state = 'REVIEWED' AND ae.disposition = 'REWORK' THEN 4
        WHEN ae.handling_state = 'REVIEWED' AND ae.disposition = 'CONCESSION' THEN 3
        WHEN ae.handling_state = 'REVIEWED' AND ae.disposition = 'OTHER' THEN 2
        WHEN ae.handling_state IN ('HANDLED', 'REVIEWED') AND COALESCE(ae.disposition, '') <> 'FALSE_ALARM' THEN 1
        WHEN ae.handling_state = 'REVIEWED' AND ae.disposition = 'FALSE_ALARM' THEN 0
        ELSE -1
      END DESC,
      ae.updated_at DESC,
      ae.id DESC
    LIMIT 1
  ) best
) alarm_conc ON e.quality_result = 'FAIL' AND r.task_id IS NOT NULL
WHERE v.metric_code = 'WIRE_GAP'
  AND r.receipt_status = 'STORED'
  AND r.sample_kind = 'NEW_SAMPLE'
  AND (
    r.data_environment = 'REAL'
    OR current_setting('hy.ext_include_simulated', true) = 'on'
  )
  AND (t.id IS NULL OR (NOT COALESCE(t.report_excluded, false) AND t.state <> 'CANCELLED'));

-- 2. 铜丝屏蔽间隙 · 分盘检测任务汇总对外只读视图（保持前 26 列原名原型兼容，末尾追加 2 列）
CREATE OR REPLACE VIEW ext_read.v_wire_gap_tasks AS
SELECT
  t.id AS task_id,
  t.task_code,
  w.external_code AS work_order_code,
  s.spool_code,
  CASE
    WHEN COALESCE(t.association_version, 0) > 0 AND t.work_order_id IS DISTINCT FROM t.original_work_order_id
    THEN w.external_code::text
    ELSE COALESCE(NULLIF(btrim(o.line_id), ''), s.spool_code)::text
  END AS odm_line_id,
  CASE WHEN spec_flag.confirmed THEN sp.code ELSE NULL END::text AS specification_code,
  CASE WHEN spec_flag.confirmed THEN sp.name ELSE NULL END::text AS specification_name,
  CASE WHEN spec_flag.confirmed THEN sp.voltage_kv ELSE NULL END::numeric(10,3) AS voltage_kv,
  CASE WHEN spec_flag.confirmed THEN sp.conductor_area_mm2 ELSE NULL END::numeric(16,4) AS conductor_area_mm2,
  CASE WHEN spec_flag.confirmed THEN sp.core_count ELSE NULL END::integer AS core_count,
  d.code AS device_code,
  d.name AS device_name,
  d.model AS device_model,
  t.state AS task_state,
  CASE t.state
    WHEN 'CREATED' THEN '待开始'
    WHEN 'RUNNING' THEN '检测中'
    WHEN 'ENDED' THEN '已结束'
    WHEN 'CANCELLED' THEN '已取消'
    ELSE t.state
  END AS task_state_cn,
  CASE
    WHEN (t.rule_snapshot #>> '{parameters,source}') = 'DEVICE_PROCESS_WIDTH' AND t.recipe_version_id IS NULL
    THEN NULL
    WHEN (t.rule_snapshot #>> '{comparison,upper}') ~ '^-?[0-9]+(\.[0-9]+)?$'
    THEN ROUND((t.rule_snapshot #>> '{comparison,upper}')::numeric, 4)
    ELSE NULL
  END AS limit_upper_mm,
  (t.started_at AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS started_time_bjt,
  (t.ended_at AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS ended_time_bjt,
  GREATEST(COALESCE(st.total, 0) - COALESCE(st.quarantined, 0), 0)::bigint AS total_samples,
  COALESCE(st.value_count, 0)::bigint AS valid_samples,
  COALESCE(st.passed, 0)::bigint AS passed_samples,
  COALESCE(st.failed, 0)::bigint AS failed_samples,
  ROUND(st.minimum, 4) AS min_gap_mm,
  ROUND(st.maximum, 4) AS max_gap_mm,
  CASE
    WHEN COALESCE(st.value_count, 0) > 0
    THEN ROUND(st.value_sum / st.value_count, 4)
    ELSE NULL
  END AS mean_gap_mm,
  (GREATEST(COALESCE(st.updated_at, t.created_at), COALESCE(t.ended_at, t.created_at), t.created_at) AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS updated_time_bjt,
  CASE
    WHEN (t.context_snapshot #>> '{scan_execution,round}') ~ '^[0-9]+$'
    THEN (t.context_snapshot #>> '{scan_execution,round}')::integer
    ELSE 1
  END AS round_no,
  COALESCE(fa.false_alarm_samples, 0)::bigint AS false_alarm_samples
FROM m02.inspection_task t
JOIN m02.cable_spool s ON s.id = t.spool_id
JOIN m02.work_order w ON w.id = t.work_order_id
LEFT JOIN LATERAL (
  SELECT ob.line_id
  FROM m02.odm_order_binding ob
  WHERE ob.factory_id = t.factory_id AND ob.task_id = t.id
  ORDER BY ob.created_at DESC
  LIMIT 1
) o ON true
LEFT JOIN m01.product_specification sp ON sp.id = t.specification_id
LEFT JOIN m01.device d ON d.id = t.device_id
LEFT JOIN m04.task_statistics st ON st.factory_id = t.factory_id AND st.task_id = t.id
LEFT JOIN LATERAL (
  SELECT ext_read.has_confirmed_specification(t.recipe_version_id, t.specification_id, t.association_version, t.context_snapshot) AS confirmed
) spec_flag ON true
LEFT JOIN LATERAL (
  SELECT COUNT(DISTINCT rec_id.val)::bigint AS false_alarm_samples
  FROM m05.alarm_event ae
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(ae.trigger_snapshot -> 'records') = 'array' THEN ae.trigger_snapshot -> 'records' ELSE '[]'::jsonb END
  ) AS rec_id(val)
  WHERE ae.factory_id = t.factory_id
    AND ae.task_id = t.id
    AND ae.handling_state = 'REVIEWED'
    AND ae.disposition = 'FALSE_ALARM'
    AND NOT EXISTS (
      SELECT 1
      FROM m05.alarm_event ae2
      WHERE ae2.factory_id = t.factory_id
        AND ae2.task_id = t.id
        AND ae2.handling_state IN ('HANDLED', 'REVIEWED')
        AND COALESCE(ae2.disposition, '') <> 'FALSE_ALARM'
        AND (ae2.trigger_snapshot -> 'records') ? rec_id.val
    )
) fa ON true
WHERE t.metric_code = 'WIRE_GAP'
  AND NOT COALESCE(t.report_excluded, false)
  AND t.state <> 'CANCELLED'
  AND (
    t.data_environment = 'REAL'
    OR current_setting('hy.ext_include_simulated', true) = 'on'
  );

GRANT USAGE ON SCHEMA ext_read TO hy_runtime;
GRANT EXECUTE ON FUNCTION ext_read.has_confirmed_specification(text, text, bigint, jsonb) TO PUBLIC;
GRANT SELECT ON ext_read.v_wire_gap_measurements, ext_read.v_wire_gap_tasks TO hy_runtime;
