-- 022: Align WIE-TS-3220 contract model and create external read-only data acquisition views (ext_read).

UPDATE m01.device
SET model = 'WIE-TS-3220', version = version + 1
WHERE id = 'HY-JX-01' AND model = 'HY-JX';

CREATE SCHEMA IF NOT EXISTS ext_read;

CREATE OR REPLACE FUNCTION ext_read.try_vendor_json(raw_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE txt text;
BEGIN
  txt := raw_payload #>> '{raw,data,vendor_record_json}';
  IF txt IS NULL OR length(txt) = 0 THEN
    RETURN NULL;
  END IF;
  RETURN txt::jsonb;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END $$;

-- 1. 铜丝屏蔽间隙 · 逐点测量明细对外只读视图
CREATE OR REPLACE VIEW ext_read.v_wire_gap_measurements AS
SELECT
  r.ingest_order,
  r.id AS record_id,
  w.external_code AS work_order_code,
  s.spool_code,
  COALESCE(o.line_id, vj ->> 'lineId', s.spool_code) AS odm_line_id,
  t.task_code,
  sp.code AS specification_code,
  sp.name AS specification_name,
  sp.voltage_kv,
  sp.conductor_area_mm2,
  sp.core_count,
  d.code AS device_code,
  d.name AS device_name,
  d.model AS device_model,
  (r.sample_time AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS sample_time_bjt,
  (r.received_at AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS received_time_bjt,
  ROUND(r.position_m, 4) AS position_m,
  CASE
    WHEN (vj ->> 'coreSpeed') ~ '^-?[0-9]+(\.[0-9]+)?$'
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
  NULLIF(vj ->> 'buildPicPath', '') AS image_url
FROM m04.measurement_record r
JOIN m04.measurement_value v ON v.record_id = r.id
JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = 1
LEFT JOIN m02.inspection_task t ON t.id = r.task_id
LEFT JOIN m02.cable_spool s ON s.id = t.spool_id
LEFT JOIN m02.work_order w ON w.id = t.work_order_id
LEFT JOIN m02.odm_order_binding o ON o.binding_id = r.binding_id
LEFT JOIN m01.product_specification sp ON sp.id = t.specification_id
LEFT JOIN m01.device d ON d.id = r.device_id
LEFT JOIN LATERAL (SELECT ext_read.try_vendor_json(r.raw_payload) AS vj) vendor_doc ON true
WHERE v.metric_code = 'WIRE_GAP'
  AND r.receipt_status = 'STORED';

-- 2. 铜丝屏蔽间隙 · 分盘检测任务汇总对外只读视图
CREATE OR REPLACE VIEW ext_read.v_wire_gap_tasks AS
SELECT
  t.id AS task_id,
  t.task_code,
  w.external_code AS work_order_code,
  s.spool_code,
  COALESCE(o.line_id, s.spool_code) AS odm_line_id,
  sp.code AS specification_code,
  sp.name AS specification_name,
  sp.voltage_kv,
  sp.conductor_area_mm2,
  sp.core_count,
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
    WHEN (t.rule_snapshot #>> '{comparison,upper}') ~ '^-?[0-9]+(\.[0-9]+)?$'
    THEN ROUND((t.rule_snapshot #>> '{comparison,upper}')::numeric, 4)
    ELSE NULL
  END AS limit_upper_mm,
  (t.started_at AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS started_time_bjt,
  (t.ended_at AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS ended_time_bjt,
  COALESCE(st.total, 0)::bigint AS total_samples,
  COALESCE(st.valid, 0)::bigint AS valid_samples,
  COALESCE(st.passed, 0)::bigint AS passed_samples,
  COALESCE(st.failed, 0)::bigint AS failed_samples,
  ROUND(st.minimum, 4) AS min_gap_mm,
  ROUND(st.maximum, 4) AS max_gap_mm,
  CASE
    WHEN COALESCE(st.value_count, 0) > 0
    THEN ROUND(st.value_sum / st.value_count, 4)
    ELSE NULL
  END AS mean_gap_mm,
  (COALESCE(st.updated_at, t.created_at) AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS updated_time_bjt
FROM m02.inspection_task t
JOIN m02.cable_spool s ON s.id = t.spool_id
JOIN m02.work_order w ON w.id = t.work_order_id
LEFT JOIN m02.odm_order_binding o ON o.task_id = t.id
LEFT JOIN m01.product_specification sp ON sp.id = t.specification_id
LEFT JOIN m01.device d ON d.id = t.device_id
LEFT JOIN m04.task_statistics st ON st.factory_id = t.factory_id AND st.task_id = t.id
WHERE t.metric_code = 'WIRE_GAP';

GRANT USAGE ON SCHEMA ext_read TO hy_runtime;
GRANT SELECT ON ext_read.v_wire_gap_measurements, ext_read.v_wire_gap_tasks TO hy_runtime;

-- 3. 客户 ERP / 排产系统派工单同步接收中间表（可选双向对接：扫码自动匹配工单、盘号、规格与计划米数）
CREATE TABLE IF NOT EXISTS ext_read.incoming_dispatch_order (
  line_id varchar(128) PRIMARY KEY CHECK (length(trim(line_id)) BETWEEN 1 AND 128),
  work_order_code varchar(128) NOT NULL CHECK (length(trim(work_order_code)) BETWEEN 1 AND 128),
  spool_code varchar(128),
  specification_code varchar(64),
  voltage_kv numeric(10,3),
  conductor_area_mm2 numeric(16,4),
  core_count integer DEFAULT 1,
  cable_model varchar(128),
  planned_length_m numeric(24,4),
  updated_at timestamptz(6) NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON ext_read.incoming_dispatch_order TO hy_runtime;
