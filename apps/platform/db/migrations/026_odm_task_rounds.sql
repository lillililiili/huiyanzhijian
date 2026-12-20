-- A customer order may be run again. Each execution retains its unique task and binding.
-- Neither historic order identities nor measurement references are rewritten.
ALTER TABLE m02.odm_order_binding
 DROP CONSTRAINT odm_order_binding_pkey,
 ADD PRIMARY KEY (factory_id, device_id, line_id, task_id);

-- Track the last sample accepted for binding, even before the collector delivers its queue.
CREATE TABLE m02.odm_sample_progress (
 task_id text PRIMARY KEY REFERENCES m02.odm_order_binding(task_id),
 last_sample_at timestamptz(6) NOT NULL
);
GRANT SELECT, INSERT, UPDATE (last_sample_at) ON m02.odm_sample_progress TO hy_runtime;

-- Both the initial compact view and its incremental polls seek by task and ingestion order.
CREATE INDEX measurement_task_ingest ON m04.measurement_record(factory_id, task_id, ingest_order DESC);
