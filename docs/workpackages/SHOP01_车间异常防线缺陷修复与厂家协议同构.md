# SHOP01：车间异常防线缺陷修复与 4196 厂家协议同构

## 1. 背景与目标

针对线缆车间从早班开机到出报告全流程梳理的 18 项真实异常场景（`T01`–`T18`），首轮隔离库实测基线仅通过 `1 / 18` 项（`T04`），暴露了 17 项涉及数据守恒、单号切换、计米分段、报警聚合、异常抓拍重试、质量报告事后补传提醒及厂家模拟协议兼容的缺陷。

本工作包按**会话 B（缺陷修复）**执行最小范围修复，**零新增数据库 DDL 迁移**，严守 `M00–M10` 单表归属与事务连接安全红线，并完整保留工作区既有 `RP01` / `ALM04` 未提交改动。

## 2. 修改文件与修复要点

1. **`M08` 浪潮 HTTP 采集适配层**
   - [contract.cjs](file:///e:/huiyanzhijian/adapters/inspur/http/contract.cjs)：拦截负测量值（`buildWidth < 0` → `INVALID` / `NOT_EVALUATED` / `VENDOR_NEGATIVE_VALUE_INVALID`）；提取画面帧键 `frame_key`；支持未接计米器恒零模式（`position_m = null`、`meter_state = 'UNCONNECTED_ZERO'`，保留 `vendor_record_json` 原文不变）及停车重拍 `motion_state`、计米清零/倒车 `position_event` 标注。
   - [image-sync.cjs](file:///e:/huiyanzhijian/adapters/inspur/http/image-sync.cjs)：将抓拍图 HTTP `404` 与 `0` 字节响应改为有界可重试；`DEVICE_PROCESS_WIDTH` 模式下单条缺失 `processWidth` 时不向任务旧上限借标准拉图。
   - [auto-collector.cjs](file:///e:/huiyanzhijian/adapters/inspur/http/auto-collector.cjs)：
     - 推迟 `skipped_unlabeled` 删除时机至 `outbox` 入队事务内，杜绝补单时间戳解析异常导致双表丢数；
     - 默认未派工产线号 `"1"` 暂存至 `skipped_unlabeled(reason='DEFAULT_FIXED_LINE_ID')` 并在后续轮询支持主动重放；
     - 新增按 `(device_id, id)` 主键隔离的 `clock_wait` 快钟暂存表（支持旧表无损事务迁移、报文指纹冲突拒写防覆盖及时钟追平后本地主动重放），且 `createTime` 快钟封顶不越过 `window.endMs`；
     - 同秒记录按 `(sampleMs, dataCreateTime, <rid>-<seq>)` 升序还原采样先后顺序；
     - 新增 `session_meter_state` 与 `session_meter_segments` 追踪未接计米器、计米清零/倒车分段（迟到历史记录按采样时刻定位历史所属分段，不污染当前正向分段）与跨批次停车原地连拍；
     - 同记录号后补 `buildPicPath` 安全更新 `outbox.source_json` 并重置 `evidence_sync`，后台取图采用 `source_json` 乐观条件写回与独立 `http_404_attempts`（5 次指数退避后转 `FAILED`）；
     - 空闲自动收尾向平台透传 `finished_at`。
2. **`M02` 任务自动绑单与单号报告上下文**
   - [odm-auto.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/odm-auto.ts)：支持同秒不同单号切换及同秒 `A → B → A` 开启新一轮任务；`WIRE_GAP` 未预建且未派工的固定默认 `"1"` 返回 `422 ODM_DEFAULT_LINE_UNASSIGNED`；`finishIdle` 支持可选 `finished_at`（含服务器 `+5s` 时钟偏差校验）并允许收尾同刻续跑开启第 2 轮。
   - [reporting-api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/reporting-api.ts)：`taskOrderReportContext` 支持【更正生产信息】后的新工单/任务单号查询且防止跨单重名盘号误合并；导出 `readTaskAttributionsForAlarms` 供 `M05` 跨模块只读取数。
3. **`M04` 测量逐条判定、停用可重试回执与公开只读接口**
   - [api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m04-measurements/api.ts)：`evaluateWireGapDeviceRecord` 移除单条缺 `processWidth` 时向旧任务快照借上限的回退逻辑；负值落库统一归一为 `INVALID` / `null`（不污染有效数、极值与均值）；设备误停用期间 `ingest` 返回 `retryable: true` 回执保留边缘 `PENDING` 队列待恢复启用后重送。
   - [reporting-api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m04-measurements/reporting-api.ts)：按帧去重统计 `meter_reset_count`，输出 `stationary_repeat_count` 与 `moving_only_totals`；新增 `countPostCaptureMeasurements`（综合 `received_at`、`ingest_order > high_watermark` 与快照计数差值）。
   - [alarm-context-api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m04-measurements/alarm-context-api.ts)：导出 `readFailPointsForAlarmAggregation`、`readGroupFailPointsForAlarmAggregation` 与 `readGroupTimelineForAlarmAggregation`。
4. **`M05` 按相机帧与计米段推进的报警顺序聚类**
   - [service.ts](file:///e:/huiyanzhijian/apps/platform/modules/m05-alarms/service.ts)：彻底移除跨模块访问 `m04.*`/`m02.*` 的直接 SQL，统一通过 `M04`/`M02` 公共只读接口并透传同一事务句柄 `tx`；在组级 `pg_advisory_xact_lock` 内重读最新超限点，按 `frame_key` 全局归并画面帧（残帧不误截断），中间完整 `PASS` 正常帧或 `position_segment_id` 变化均拆分为独立报警段；未结案报警支持迟到正常帧自动拆分与迟到中间超限帧自动桥接合并，已结案报警严格不可变，`:R`（同段续开）与 `:SEG`（独立新段）精确区分，每个超限测点全局唯一归属。
5. **`M06` 归档报告事后补传复核提醒**
   - [periodic-reports.ts](file:///e:/huiyanzhijian/apps/platform/modules/m06-quality/periodic-reports.ts)：`detail` 不改动冻结归档快照与 `snapshot_hash`，只读附加 `post_report_updates`（覆盖新增轮次任务与迟到补传超限记录；查询异常时 Fail-Closed 返回 `check_failed: true, needs_recheck: true`）。
6. **`4196` 模拟器厂家 `mes_mock_server.py` 41/41 协议同构**
   - [vendor-http.ts](file:///e:/huiyanzhijian/tools/simulator/src/vendor-http.ts) & [web-server.ts](file:///e:/huiyanzhijian/tools/simulator/src/web-server.ts)：在保持内部 `Bearer SIM_VENDOR_TOKEN` + `x-sim-device-id` 工作台采集路径零改动的前提下，外部标准调用 `/sys/copperStrip/getGapRealTimeData` 支持 `GET`/`POST`、一帧多缝 `GAP`（`<rid>-0..<k>`）与 `PITCH`（`<rid>`）25 字段精确对齐、倒序分页、大小写无关 `lineId`、HTTP `200` `{code: 400|401}` 业务错误包及 `/mock/image/<id>.png` `800×400` PNG 输出。

## 3. 验证结果与三级口径登记

- **UI 模拟与单元回归**：
  - `M08` 适配器全套 `ODM01` / `ODM02` 测试：`50 / 50` 通过（含新增 [shop01-collector-anomalies.test.cjs](file:///e:/huiyanzhijian/tests/odm01/shop01-collector-anomalies.test.cjs)）。
  - `4181` 业务前台全量测试：`614 / 614` 通过（39 领域 + 5 组件 + 570 UI）。
  - 生产构建：`tools/simulator`、`apps/platform`、`apps/web`、`apps/admin-web` 四端 `build` 零错误通过。
- **API 真实后端（隔离 PostgreSQL 16 + 本机 4196 实测）**：
  - 厂家原版自测套件 `python mes_mock_server.py client --url http://127.0.0.1:4196 --suite`：**`通过 41 / 41 项`**。
  - 车间 18 项核心异常全链路实测（`T01`–`T18`）：由基线 `1 / 18` 提升至 **`18 / 18` 全通过**。
  - 隔离 PostgreSQL 后端集成与回归测试：[shop01-shopfloor-anomalies.test.ts](file:///e:/huiyanzhijian/tests/backend/shop01-shopfloor-anomalies.test.ts)、[det07-odm-rounds.test.ts](file:///e:/huiyanzhijian/tests/backend/det07-odm-rounds.test.ts)、[alm04-simple-closure.test.ts](file:///e:/huiyanzhijian/tests/backend/alm04-simple-closure.test.ts)、[odm08-alarm-members.test.ts](file:///e:/huiyanzhijian/tests/backend/odm08-alarm-members.test.ts) 全数通过。
  - 真实浏览器回读：内置浏览器实际访问并点击交互 `http://127.0.0.1:4196/`、`http://127.0.0.1:4196/sys/copperStrip/getGapRealTimeData?dataType=GAP&limit=2&page=1`、`http://127.0.0.1:4196/mock/image/11004-4.png`（`800×400` 正常解码渲染）与 `http://127.0.0.1:4181/`，**Console Error = `0`、Page Error = `0`**。
  - 经 Codex（`gpt-6.3-astra / ultra`）多轮红军独立挑刺审查并逐项闭环。
- **HW 真机 / 客户 MES**：未接入现场浪潮物理真机与客户生产 MES 验证。
- **当前状态**：自测通过，**待用户验收，未冻结**。
