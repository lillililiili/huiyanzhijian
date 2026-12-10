-- ALM02: 报警处理结论（误报 / 真实缺陷的处理方式），处理后直接结案，不再经主管复核。
-- 历史报警该列为空；旧状态值保留不变。
ALTER TABLE m05.alarm_event
  ADD COLUMN disposition text
    CHECK (disposition IN ('FALSE_ALARM', 'REWORK', 'CONCESSION', 'OTHER'));
