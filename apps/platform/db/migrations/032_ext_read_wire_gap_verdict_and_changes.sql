-- 032: 铜丝屏蔽间隙对外只读视图口径补充（只追加，不改原有列）
-- 1. ext_read.v_wire_gap_tasks 前 28 列与 031 完全一致，末尾追加 6 列：
--    effective_failed_samples / pending_alarm_samples / unevaluated_samples / compliance_rate / verdict / verdict_cn
--    口径与平台质量报告一致：已正式结案为误报的超限点不计入超限与符合率分母。
-- 2. 新增 ext_read.v_wire_gap_task_changes：列出任务结束、取消、作废、恢复计入、报警结案、补图归档等变动，
--    供外部系统按变动时间增量回查，已同步的作废轮次不会无声消失。
-- 3. 仅追加时间索引，不改任何业务表结构与数据。

CREATE OR REPLACE VIEW ext_read.v_wire_gap_tasks AS
SELECT
  base.task_id,
  base.task_code,
  base.work_order_code,
  base.spool_code,
  base.odm_line_id,
  base.specification_code,
  base.specification_name,
  base.voltage_kv,
  base.conductor_area_mm2,
  base.core_count,
  base.device_code,
  base.device_name,
  base.device_model,
  base.task_state,
  base.task_state_cn,
  base.limit_upper_mm,
  base.started_time_bjt,
  base.ended_time_bjt,
  base.total_samples,
  base.valid_samples,
  base.passed_samples,
  base.failed_samples,
  base.min_gap_mm,
  base.max_gap_mm,
  base.mean_gap_mm,
  base.updated_time_bjt,
  base.round_no,
  base.false_alarm_samples,
  base.effective_failed_samples,
  base.pending_alarm_samples,
  base.unevaluated_samples,
  CASE
    WHEN base.passed_samples + base.effective_failed_samples = 0 THEN NULL
    WHEN base.effective_failed_samples > 0
      AND ROUND(base.passed_samples * 100.0 / (base.passed_samples + base.effective_failed_samples), 2) >= 100
      THEN 99.99
    WHEN base.passed_samples > 0
      AND ROUND(base.passed_samples * 100.0 / (base.passed_samples + base.effective_failed_samples), 2) <= 0
      THEN 0.01
    ELSE ROUND(base.passed_samples * 100.0 / (base.passed_samples + base.effective_failed_samples), 2)
  END::numeric(5,2) AS compliance_rate,
  verdict_calc.verdict,
  CASE verdict_calc.verdict
    WHEN 'NOT_FINISHED' THEN '未结束'
    WHEN 'NOT_EVALUATED' THEN '未判定'
    WHEN 'PENDING_REVIEW' THEN '待处理'
    WHEN 'FAIL' THEN '不合格'
    ELSE '合格'
  END AS verdict_cn
FROM (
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
    COALESCE(fa.false_alarm_samples, 0)::bigint AS false_alarm_samples,
    GREATEST(COALESCE(st.failed, 0) - COALESCE(fa.false_alarm_samples, 0), 0)::bigint AS effective_failed_samples,
    GREATEST(
      GREATEST(COALESCE(st.failed, 0) - COALESCE(fa.false_alarm_samples, 0), 0) - COALESCE(cc.concluded_samples, 0),
      0
    )::bigint AS pending_alarm_samples,
    GREATEST(
      GREATEST(COALESCE(st.total, 0) - COALESCE(st.quarantined, 0), 0) - COALESCE(st.passed, 0) - COALESCE(st.failed, 0),
      0
    )::bigint AS unevaluated_samples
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
  -- 已正式结案为误报，且没有任何非误报结论的超限点（与 031 一致）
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
  -- 已有非误报处置结论（现场已处理、让步接收、其他、旧流程已处理）的超限点
  LEFT JOIN LATERAL (
    SELECT COUNT(DISTINCT rec_id.val)::bigint AS concluded_samples
    FROM m05.alarm_event ae
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(ae.trigger_snapshot -> 'records') = 'array' THEN ae.trigger_snapshot -> 'records' ELSE '[]'::jsonb END
    ) AS rec_id(val)
    WHERE ae.factory_id = t.factory_id
      AND ae.task_id = t.id
      AND ae.handling_state IN ('HANDLED', 'REVIEWED')
      AND COALESCE(ae.disposition, '') <> 'FALSE_ALARM'
  ) cc ON true
  WHERE t.metric_code = 'WIRE_GAP'
    AND NOT COALESCE(t.report_excluded, false)
    AND t.state <> 'CANCELLED'
    AND (
      t.data_environment = 'REAL'
      OR current_setting('hy.ext_include_simulated', true) = 'on'
    )
) base
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN base.task_state <> 'ENDED' THEN 'NOT_FINISHED'
    WHEN base.passed_samples + base.effective_failed_samples = 0 THEN 'NOT_EVALUATED'
    WHEN base.pending_alarm_samples > 0 THEN 'PENDING_REVIEW'
    WHEN base.effective_failed_samples > 0 THEN 'FAIL'
    ELSE 'PASS'
  END AS verdict
) verdict_calc;

-- 变动记录视图：作废的轮次在汇总视图里不再返回，但在这里留有作废记录
CREATE OR REPLACE VIEW ext_read.v_wire_gap_task_changes AS
WITH wire_tasks AS (
  SELECT
    t.id AS task_id,
    t.factory_id,
    t.task_code,
    CASE
      WHEN COALESCE(t.association_version, 0) > 0 AND t.work_order_id IS DISTINCT FROM t.original_work_order_id
      THEN w.external_code::text
      ELSE COALESCE(NULLIF(btrim(o.line_id), ''), s.spool_code)::text
    END AS odm_line_id,
    CASE
      WHEN (t.context_snapshot #>> '{scan_execution,round}') ~ '^[0-9]+$'
      THEN (t.context_snapshot #>> '{scan_execution,round}')::integer
      ELSE 1
    END AS round_no,
    t.data_environment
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
  WHERE t.metric_code = 'WIRE_GAP'
    AND (
      t.data_environment = 'REAL'
      OR current_setting('hy.ext_include_simulated', true) = 'on'
    )
),
changes AS (
  -- 任务结束与取消
  SELECT
    ('TRANSITION:' || tr.id::text) AS change_id,
    tr.occurred_at AS changed_at,
    tr.task_id,
    CASE tr.to_state WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'ENDED' END AS change_type,
    NULL::text AS record_id,
    NULLIF(btrim(tr.reason), '') AS note
  FROM m02.task_transition tr
  WHERE tr.to_state IN ('ENDED', 'CANCELLED')

  UNION ALL
  -- 作废与恢复计入
  SELECT
    ('INCLUSION:' || ic.id::text),
    ic.occurred_at,
    ic.task_id,
    CASE WHEN ic.excluded THEN 'VOIDED' ELSE 'RESTORED' END,
    NULL::text,
    NULLIF(btrim(ic.reason), '')
  FROM m02.task_report_inclusion_change ic

  UNION ALL
  -- 报警结案（含误报确认）
  SELECT
    ('ALARM:' || aa.id::text),
    aa.occurred_at,
    ae.task_id,
    'ALARM_CLOSED',
    NULL::text,
    (CASE COALESCE(ae.disposition, '')
      WHEN 'FALSE_ALARM' THEN '误报'
      WHEN 'REWORK' THEN '现场已处理'
      WHEN 'CONCESSION' THEN '让步接收'
      WHEN 'OTHER' THEN '其他处理'
      ELSE '已处理'
    END) || '，' || ae.sample_count::text || ' 个超限点'
  FROM m05.alarm_action aa
  JOIN m05.alarm_event ae ON ae.id = aa.alarm_id
  WHERE aa.action IN ('HANDLE', 'REVIEW')
    AND aa.to_state = 'REVIEWED'
    AND ae.task_id IS NOT NULL

  UNION ALL
  -- 抓拍图归档（可能晚于测量点到达）
  SELECT
    ('IMAGE:' || ef.id),
    ef.created_at,
    r.task_id,
    'IMAGE_ARCHIVED',
    r.id,
    NULL::text
  FROM m04.evidence_file ef
  JOIN m04.measurement_record r
    ON r.factory_id = ef.factory_id
   AND r.device_id = ef.source_device_id
   AND r.source_record_key = ef.source_record_key
   AND r.data_environment = ef.data_environment
  WHERE ef.availability = 'AVAILABLE'
    AND r.task_id IS NOT NULL
)
SELECT
  c.change_id,
  (c.changed_at AT TIME ZONE 'Asia/Shanghai')::timestamp(6) AS change_time_bjt,
  c.task_id,
  wt.task_code,
  wt.odm_line_id,
  wt.round_no,
  c.change_type,
  CASE c.change_type
    WHEN 'ENDED' THEN '检测结束'
    WHEN 'CANCELLED' THEN '任务取消'
    WHEN 'VOIDED' THEN '作废（不计入报告）'
    WHEN 'RESTORED' THEN '恢复计入报告'
    WHEN 'ALARM_CLOSED' THEN '超限处置结案'
    WHEN 'IMAGE_ARCHIVED' THEN '抓拍图已归档'
    ELSE '其他变动'
  END AS change_type_cn,
  c.record_id,
  c.note
FROM changes c
JOIN wire_tasks wt ON wt.task_id = c.task_id;

-- 变动视图按时间窗口读取时使用的时间索引（只加索引，不改表结构）
CREATE INDEX IF NOT EXISTS task_transition_occurred_idx
  ON m02.task_transition(occurred_at);
CREATE INDEX IF NOT EXISTS task_report_inclusion_occurred_idx
  ON m02.task_report_inclusion_change(occurred_at);
CREATE INDEX IF NOT EXISTS alarm_action_occurred_idx
  ON m05.alarm_action(occurred_at);
CREATE INDEX IF NOT EXISTS evidence_file_created_idx
  ON m04.evidence_file(created_at);

GRANT SELECT ON ext_read.v_wire_gap_tasks, ext_read.v_wire_gap_task_changes TO hy_runtime;

-- 已开通的外部只读账号同步获得新视图读取权限（账号不存在时跳过）
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hy_external_reader') THEN
    GRANT SELECT ON ext_read.v_wire_gap_task_changes TO hy_external_reader;
  END IF;
END $$;
