-- TASKNO01: allow immutable quality reports scoped to one customer task number (device lineId).
-- Existing report rows and snapshots are unchanged; only the allowed kind set is widened.
ALTER TABLE m06.periodic_report DROP CONSTRAINT periodic_report_kind_check;
ALTER TABLE m06.periodic_report ADD CONSTRAINT periodic_report_kind_check
 CHECK(kind IN('DAILY','WEEKLY','MONTHLY','QUARTERLY','YEARLY','WORK_ORDER','TASK_ORDER'));
