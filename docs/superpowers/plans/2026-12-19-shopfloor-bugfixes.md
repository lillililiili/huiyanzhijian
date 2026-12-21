# 车间异常场景实测缺陷修复执行计划（SHOP01 Bugfixes: T01–T18）

> **会话类型**：会话 B（缺陷修复 / 局部重构，零新增数据库 DDL 迁移，严禁覆盖并行工作区未提交的 `RP01` / `ALM04` 改动）
> **关联设计文档**：`docs/superpowers/specs/2026-12-19-shopfloor-anomaly-simulator-and-guardrails-design.md`

## 1. 修复分组与精确文件映射

### Group A：`M08` 采集适配层与 `M04` 逐条判定/回执（修复 `T02, T03, T07, T08, T09, T10, T12, T13, T15, T16, T17`）
1. **`adapters/inspur/http/contract.cjs`**
   - `GAP` 负测量值（`buildWidth < 0`）标记 `data_status = 'INVALID'`、`value = null`、`reason_code = 'VENDOR_NEGATIVE_VALUE_INVALID'`、`source_quality_result = 'NOT_EVALUATED'`（`T12`）。
   - 提取 `frame_key`（由 `<rid>-<seq>` 帧号前缀或记录号 + `lineId` + 采样时间构成）写入 `raw.data.frame_key`（`T02`）。
   - 支持 `context.meter_unconnected === true`：将恒 `0` 未接计米器映射为 `position_m = null`、`position_quality = 'UNKNOWN'`、`position_segment_id = null`、`raw.data.meter_state = 'UNCONNECTED_ZERO'`，保留 `vendor_record_json` 原文不变（`T03`）。
   - 支持记录 `context.motion_state`（`'STATIONARY_REPEAT'`）与 `context.position_event`（`'METER_RESET' | 'METER_ROLLBACK'`）入 `raw.data`（`T07, T08, T09`）。
2. **`adapters/inspur/http/image-sync.cjs`**
   - `fetchBoundedImage`：将 HTTP `404` 标为 `err.retryable = true`（由采集端 `evidence_sync.attempts` 控制最多 5 次退避重试后转 `FAILED`）；`0` 字节响应抛可重试 `EMPTY_IMAGE_BODY`（`T16`）。
3. **`adapters/inspur/http/auto-collector.cjs`**
   - SQLite 建表补齐 `clock_wait`、`session_meter_state` 及 `evidence_sync.attempts`。
   - **空单号补单防丢与默认 `"1"` 待确认（`T10`）**：禁止在 `sampleMillis` 与 `outbox` 事务提交前提前 `DELETE FROM skipped_unlabeled`；遇到 `422 ODM_DEFAULT_LINE_UNASSIGNED` 时写入 `skipped_unlabeled(reason='DEFAULT_FIXED_LINE_ID')`，不中断后续单号采集。
   - **同秒排序确定性恢复（`T05`）**：`sampleMs` 相同时先比 `dataCreateTime`，再按 `<rid>-<seq>` 数值升序排，将厂家倒序分页还原为真实采样先后顺序。
   - **快钟暂存自愈与水位封顶（`T15`）**：`maxObservedQueryMs` 封顶不超过 `window.endMs`；遇到 `409 ODM_CLOCK_AHEAD` 存入 `clock_wait` 表，后续轮询自动重放并在绑单成功后移除。
   - **同 ID 后补图片路径（`T16`）**：已入 `outbox` 的记录若其余业务字段一致、仅 `buildPicPath` 由空变非空，更新 `outbox.source_json` 并重置 `evidence_sync` 为 `PENDING`；图片 `404` 按 `5s/15s/45s/120s/300s` 最多重试 5 次后标 `FAILED`。
   - **空闲收尾透传观测时间（`T06`）**：调用 `/odm-auto-finish` 时传入 `finished_at: new Date(Math.min(Date.now(), nowMs)).toISOString()`。
   - **每会话计米与停车追踪（`T03, T07, T08, T09`）**：追踪 `seen_motion`、`last_seat`、`segment_no`、`stationary_count`，生成 `meter_unconnected`、新 `position_segment_id`（`${capture_session_id}:seg${segment_no}`）与 `STATIONARY_REPEAT` 标记。
4. **`apps/platform/modules/m04-measurements/api.ts`**
   - `evaluateWireGapDeviceRecord`：移除 `processWidthMm === null` 时向 `baseRule.comparison.upper` 借旧标准的回退逻辑（`T13`）；对负数值兜底拦截为 `NOT_EVALUATED`（`T12`）。
   - `ingest`：当 `!d.enabled`（`ACCESS_DENIED`）时返回 `retryable: true, retry_after_ms: 5000` 的单条 `REJECTED` 回执，使采集端保留 `PENDING` 待设备恢复启用后重送（`T17`）。

### Group B：`M02` 绑单切单/报告上下文与 `M06` 报告补传提醒（修复 `T05, T06, T07, T10, T11, T15, T18`）
1. **`apps/platform/modules/m02-tasks/odm-auto.ts`**
   - 时钟超前 `> 5s` 抛 `409 ODM_CLOCK_AHEAD`（与历史时段冲突 `ODM_TIME_CONFLICT` 区分）（`T15`）。
   - `createAutoTask`：当 `lineId === '1'` 且既未匹配预建 `CREATED` 任务也未匹配外部/模拟派工单时，抛 `422 ODM_DEFAULT_LINE_UNASSIGNED`（`T10`）。
   - 同秒切换不同 `lineId`（`T05`）：当 `running` 为不同单号且 `$2::timestamptz >= edge` 时允许收尾切换；`firstSampleTime > edge` 保持 `ended_at = firstSampleTime - 1us`，`firstSampleTime === edge` 设 `ended_at = GREATEST(started_at, edge)`。
   - `finishIdle`（`T06`）：可选接收 `finished_at`（省略时默认当前时间以兼容既有 `DET07` 契约），按 `GREATEST(started_at, latest, last_sample_at, finished_at)` 收口 `ended_at`。
2. **`apps/platform/modules/m02-tasks/reporting-api.ts`**
   - `taskOrderReportContext`（`T11`）：匹配 `w.external_code = $2 OR s.spool_code = $2 OR (o.line_id = $2 AND COALESCE(t.association_version, 0) = 0)`，使【更正生产信息】后的新单号可准确查出报告，同时保留原错单号下已作废轮次的追溯。
3. **`apps/platform/modules/m04-measurements/reporting-api.ts` & `apps/platform/modules/m06-quality/periodic-reports.ts`**
   - `reportMeasurements` 增加 `stationary_repeat_count` 与 `meter_reset_count` 统计（`T07`）。
   - `m04/reporting-api.ts` 新增公开只读函数 `countPostCaptureMeasurements(db, factory, taskIds, capturedAt)`；`PeriodicReports.detail` 调用该函数附加 `post_report_updates`（`T18`，不跨模块写 SQL）。

### Group C：`M05` 按帧与计米段的时间顺序报警聚类（修复 `T02, T03, T08, T09, T14`）
1. **`apps/platform/modules/m05-alarms/service.ts`**
   - `aggregateFailMeasurements` 查询任务内全部有效顺序采样点（含 `PASS` / `FAIL` / `NOT_EVALUATED` 与 `position_segment_id`），按 `sample_time ASC, capture_sequence ASC NULLS LAST, id ASC` 排序。
   - 先归并同一相机帧（`frame_key`），再按时间推进构建连续缺陷段（Episode）：
     - 遇到无 `FAIL` 的正常帧（含 `PASS`）立即关闭当前连续缺陷段（`T02, T09`）。
     - `position_segment_id` 变化（计米清零/倒车分段）立即开启新缺陷段（`T08, T09`）。
     - 仅当同计米段、无中间正常帧、`timeDiffSec <= windowSeconds` 且（双方均有非空 `position_m` 时 `posDiff <= windowMeters`）才归入同一缺陷段（`T03` 未接计米器 `position_m=null` 仅按时间窗口合并，跨 4 小时必拆为 2 起）。
   - 保留 `ALM04` 的 `pg_advisory_xact_lock`、`ownedRecords` 全局唯一归属（`T14`）及已结案报警不可变红线。

### Group D：`4196` 模拟器厂家 `mes_mock_server.py` 41/41 协议同构（修复 `T01`）
1. **`tools/simulator/src/vendor-http.ts` & `tools/simulator/src/web-server.ts`**
   - 保留内部 `Bearer SIM_VENDOR_TOKEN` + `x-sim-device-id` 路径行为 100% 不变（确保既有工作台与 `ODM01` 用例零回归）。
   - 对未带内部 `Bearer` 的外部厂家标准请求：
     - `/sys/copperStrip/getGapRealTimeData` 同时支持 `GET` 与 `POST`；支持可选 `SIM_VENDOR_X_TOKEN`（`X-Token` 请求头，未配置时默认免鉴权开放）；参数校验失败或 Token 不匹配返回 **HTTP 200** + `{code: 400|401, msg, data: [], success: false, timestamp, count: 0}`。
     - 内置当日回填与一帧多缝（`GAP` `<rid>-0..<k>`，`processWidth: 4.0`）+ 节距（`PITCH` `<rid>`，`processWidth: 35.0`）标准 25 字段（`DOC_ITEM_KEYS`），按 `(dataCreateTime, id)` 倒序分页，`lineId` 不区分大小写。
     - 支持 `GET /mock/image/<id>.png` 返回 `800×400` RGB PNG 模拟抓拍图。
