-- ALM04: Report inclusion eligibility for ended inspection tasks.
-- Keeps state = 'ENDED' (so late packet ingestion does not fail) and leaves
-- immutable context_snapshot untouched (so repeat rounds do not inherit void state).
ALTER TABLE m02.inspection_task
  ADD COLUMN report_excluded boolean NOT NULL DEFAULT false,
  ADD COLUMN report_excluded_at timestamptz(6),
  ADD COLUMN report_excluded_by text,
  ADD COLUMN report_exclude_reason text;

CREATE TABLE m02.task_report_inclusion_change (
  id uuid PRIMARY KEY,
  factory_id text NOT NULL,
  task_id text NOT NULL REFERENCES m02.inspection_task(id),
  excluded boolean NOT NULL,
  reason text,
  actor_id text NOT NULL,
  request_id text NOT NULL,
  task_version bigint NOT NULL,
  occurred_at timestamptz(6) NOT NULL DEFAULT now()
);

CREATE INDEX task_report_inclusion_task_idx
  ON m02.task_report_inclusion_change(factory_id, task_id, occurred_at DESC);

GRANT SELECT, INSERT ON m02.task_report_inclusion_change TO hy_runtime;
