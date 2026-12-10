-- 026 TASKNO02: 规格待确认的任务由人指定规格后，后续数据按新规格判定；已有的未判定数据经人确认后重算。
-- 只增不改：原判定（version 1）保留，重算追加新版本，并登记重算履历。

-- M02：任务判定规则修订。人工确认规格时冻结的新规则，只插入不更新；原规则快照一并留存。
CREATE TABLE m02.task_rule_revision (
  id text PRIMARY KEY,
  factory_id text NOT NULL,
  task_id text NOT NULL REFERENCES m02.inspection_task(id),
  revision integer NOT NULL CHECK (revision >= 1),
  specification_id text NOT NULL,
  recipe_version_id text,
  rule_snapshot jsonb NOT NULL,
  previous_specification_id text NOT NULL,
  previous_recipe_version_id text,
  previous_rule_snapshot jsonb NOT NULL,
  reason varchar(1000) NOT NULL CHECK (length(trim(reason)) > 0),
  actor_id text NOT NULL,
  request_id text NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE (task_id, revision)
);
GRANT SELECT, INSERT ON m02.task_rule_revision TO hy_runtime;

-- M04：当前生效的判定版本指针。只有被重算过的记录才有行；没有行的记录仍取 version 1。
-- 属派生指针（同 task_statistics），允许更新；判定事实本身仍只增不改。
CREATE TABLE m04.measurement_evaluation_current (
  record_id text PRIMARY KEY REFERENCES m04.measurement_record(id),
  version bigint NOT NULL CHECK (version > 1),
  updated_at timestamptz(6) NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON m04.measurement_evaluation_current TO hy_runtime;

-- M04：重算履历，记录每条记录从哪个判定版本、哪个结果改到哪个。
CREATE TABLE m04.measurement_reevaluation (
  id text PRIMARY KEY,
  factory_id text NOT NULL,
  task_id text NOT NULL,
  record_id text NOT NULL REFERENCES m04.measurement_record(id),
  from_version bigint NOT NULL,
  to_version bigint NOT NULL,
  from_result text NOT NULL,
  to_result text NOT NULL,
  reason varchar(1000) NOT NULL CHECK (length(trim(reason)) > 0),
  actor_id text NOT NULL,
  request_id text NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE (record_id, to_version)
);
CREATE INDEX measurement_reevaluation_task ON m04.measurement_reevaluation(factory_id, task_id, created_at);
GRANT SELECT, INSERT ON m04.measurement_reevaluation TO hy_runtime;

-- 对外只读视图改为取当前生效的判定版本（列不变）。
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
LEFT JOIN m04.measurement_evaluation_current ec ON ec.record_id = r.id
JOIN m04.measurement_evaluation e ON e.record_id = r.id AND e.version = COALESCE(ec.version, 1)
LEFT JOIN m02.inspection_task t ON t.id = r.task_id
LEFT JOIN m02.cable_spool s ON s.id = t.spool_id
LEFT JOIN m02.work_order w ON w.id = t.work_order_id
LEFT JOIN m02.odm_order_binding o ON o.binding_id = r.binding_id
LEFT JOIN m01.product_specification sp ON sp.id = t.specification_id
LEFT JOIN m01.device d ON d.id = r.device_id
LEFT JOIN LATERAL (SELECT ext_read.try_vendor_json(r.raw_payload) AS vj) vendor_doc ON true
WHERE v.metric_code = 'WIRE_GAP'
  AND r.receipt_status = 'STORED';
