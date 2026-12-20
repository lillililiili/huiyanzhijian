-- The source payload and receipt remain immutable. measurement_record.task_id
-- is the indexed, effective task reference for readers and task_statistics.
-- A maintenance transaction records each reassignment before refreshing both
-- task summaries. Device and application roles cannot issue corrections.
CREATE TABLE m04.measurement_association (
 id uuid PRIMARY KEY,
 factory_id text NOT NULL,
 record_id text NOT NULL REFERENCES m04.measurement_record(id),
 previous_task_id text NOT NULL,
 task_id text NOT NULL,
 actor_id text NOT NULL,
 reason text NOT NULL CHECK (btrim(reason) <> ''),
 request_id text NOT NULL,
 occurred_at timestamptz(6) NOT NULL DEFAULT now(),
 association_version bigint NOT NULL CHECK (association_version > 0),
 supersedes_id uuid,
 CHECK (previous_task_id <> task_id),
 CHECK ((association_version = 1) = (supersedes_id IS NULL)),
 UNIQUE (record_id, association_version),
 UNIQUE (record_id, request_id),
 UNIQUE (record_id, id),
 FOREIGN KEY (record_id, supersedes_id) REFERENCES m04.measurement_association(record_id, id)
);
CREATE INDEX measurement_association_batch ON m04.measurement_association(factory_id, request_id);
REVOKE ALL ON m04.measurement_association FROM hy_runtime;
GRANT SELECT ON m04.measurement_association TO hy_runtime;
