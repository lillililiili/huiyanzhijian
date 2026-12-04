-- M05: expand alarm_event metric_code check constraint to include SHEATH_THICKNESS
ALTER TABLE m05.alarm_event
  DROP CONSTRAINT IF EXISTS alarm_event_metric_code_check,
  ADD CONSTRAINT alarm_event_metric_code_check
    CHECK (metric_code IN ('SHIELD_OVERLAP_RATE', 'WIRE_GAP', 'OVALITY', 'SHEATH_THICKNESS'));
