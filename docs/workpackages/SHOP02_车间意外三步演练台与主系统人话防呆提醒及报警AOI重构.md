# SHOP02 · 车间意外三步演练台、主系统现场人话提醒与报警看图复核 AOI 灯箱重构（2026-12-20）

- **日期**：2026-12-20
- **会话类型**：会话 A（按用户批准方案落地 `SHOP02` 演练台、`SHOP03` 现场提醒与报警复核 AOI 灯箱布局重构，承接 `SHOP01` / `ALM04` / `DLV01`）
- **涉及模块**：`M01`（模拟设备演练停启归属校验）、`M02`（多轮任务单汇总、已结束任务更正单号、演练流与手动流并发防护）、`M04`（停车原地重拍、计米清零/倒车分段、停用暂拒恢复统计）、`M06`（归档报告追更提醒与误报剔除口径对齐）、`M08`（浪潮 HTTP 采集器默认单号暂存重放与演练收尾隔离）、`M10` 业务前台（`4181`）、管理后台（`4182`）及独立设备模拟器（`4196`）
- **数据库迁移**：**零新增 SQL DDL 迁移**（完整保留 `001`–`031` 既有迁移不变）
- **当前状态**：自测通过，本机 `4181` / `4182` / `4192` / `4196` 已更新常驻运行，**待用户验收，未冻结**

---

## 1. 背景与批准设计范围

1. **`4196` 车间意外三步演练台（`SHOP02`）**：
   - 将 `http://127.0.0.1:4196` 主屏升级为零技术黑话的**三步演练台**（`❶ 第 1 步：选一件车间发生的意外` → `❷ 第 2 步：看机台现场是怎么出事的` → `❸ 第 3 步：看主系统有没有处理对`），底层 100% 走厂家真机 25 字段 HTTP 协议（`模拟测试说明(1).zip`）与真实 `M08 AutoCollector` 采集链路。
   - 内置 **8 张大白话现场故事卡片**（中途插急单、停车未关相机连拍、一单分三盘收线、忘填/输错单号、断丝倒车退线/试车作废、中途改标准/反光负数/未接计米器、车间断网补传/电脑快钟、误停用设备/报告后补来超限与后补照片），每张卡支持 `⚙ 改条件` 自定义参数，顶部支持 **`查看全部 68 种细分情况`** 对照弹窗与 **`▶ 一键把全部意外自动体检一遍`** 批量实跑体检。
   - 演练过程左栏三幕时间轴动态回放现场发生经过，右栏实时查询 `4192` / PostgreSQL 给出大白话 `✓ / ✗` 核对结论与一键深链跳转 `4181` / `4182`；右上角保留 `手动高级发数` 与 `旧版高级联调 ▾` 完整兼容入口。
   - 具备未发完手动积压流确认握手（`NEEDS_CONFIRM` + `confirm_stream_token`）、SQLite `sim_drill_guard_state` 跨重启演练防护与 `sim_drill_recovery_journal_v3`（`INTENT -> PENDING -> RECOVERED / ADMIN_OVERRIDDEN`）崩溃安全恢复，绝不误关管理员手动停用的设备或未确认的手动在途任务。
2. **`4181` & `4182` 五处现场人话防呆提醒与纠错入口（`SHOP03`）**：
   - 正式系统（`4181` / `4182`）不放任何测试按钮，平时界面保持干净，仅在发生对应异常数据时自动浮现简明中文提醒：
     1. **`4181` 检测页**（[Measurements.tsx](file:///e:/huiyanzhijian/apps/web/src/live/Measurements.tsx)）：识别到停车未关相机原地重复抓拍（`stationary_repeat_count > 0`）时顶部弹出黄色提醒条，支持 `[查看这批停车记录]` 打开只读宽抽屉（单一“关闭”按钮）。
     2. **`4181` 任务详情页**（[ProductionPages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/ProductionPages.tsx)）与检测页：识别到生产中途计米清零（`METER_RESET`）或倒车退线回退（`METER_ROLLBACK`）时首屏前置分段提醒，明确区分“米数归零重算（疑似换盘未改单号）”与“断丝倒车回退”。
     3. **`4181` 综合监控页**（[OperationsPages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/OperationsPages.tsx)）与 **`4182` 数据接收记录**（[AdminPages.tsx](file:///e:/huiyanzhijian/apps/admin-web/src/AdminPages.tsx) `#audit?view=diagnostics`）：设备停用期间突出提醒来数暂拒待恢复；后台顶部汇总隔离/暂拒及“恢复后自动补传成功”计数，并提供服务端分页前 `[仅看异常批次]` 快捷筛选。
     4. **`4181` 任务详情页**（[LivePages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/LivePages.tsx)）：已结束铜丝间隙任务（`ENDED`）支持 `[更正单号]` 一键归入正确工单/任务单，不拆散历史轮次。
     5. **`4181` 已归档质量报告详情页**（[ReportingPages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/reporting/ReportingPages.tsx)）：保留原冻结报告快照不可变的同时，若归档后设备又补传了新记录或新超限，顶部醒目提示新增条数并提供 `[查看新增超限]` 与 `[重新统计并出新版]` 快捷入口。
3. **`4181` 报警看图复核抽屉 AOI 工业光学灯箱 + 2×2 处置卡片重构**：
   - 按用户批准方案重构 [AnomalyRecords.tsx](file:///e:/huiyanzhijian/apps/web/src/live/AnomalyRecords.tsx) 与 [alarms.css](file:///e:/huiyanzhijian/apps/web/src/live/alarms.css) 中的报警复核分栏卡片：
     - **左栏（`.alarm-photo-pane` 三段式 AOI 光学检视灯箱）**：①顶栏展示图像来源（`设备抓拍原图` / `设备示意图`）、`第 X / Y 张`、`峰值帧` 徽标及 `上一张 / 下一张 / 放大原图` 按钮；②中部深色光学灯箱舞台自适应居中呈现抓拍图；③底部三格遥测条并排展示 `米数位置`、`实测间隙 / 标准上限`（附超限差值红胶囊如 `+0.58 mm`）与 `抓拍时间`。**按用户明确指令移除了灯箱下方的多帧胶囊切换条**。
     - **右栏（`.alarm-judge-pane` 2×2 质检处置区）**：取消左标签挤压布局，改为顶部标题（`复核处理结论` + `单选 · 确认后一步归档`）、等高 2×2 单选处置卡片（`误报 报告自动剔除`、`现场已处理`、`让步接收`、`其他`，带语义高亮）、常用备注快捷词条（`+ 水珠反光`、`+ 停机拨匀复测正常`、`+ 接头过渡段`）、全宽备注框及底部状态栏（`✓ 已加载当前抓拍图像` / 待归档防盲结案保护 + 保留草稿的 `重新读取抓拍` 按钮 + `确认结案` 主按钮）。

---

## 2. 核心修改文件清单

| 归属 | 修改文件 | 主要变更说明 |
| --- | --- | --- |
| `4196` 模拟器 | [shopfloor-drills.ts](file:///e:/huiyanzhijian/tools/simulator/src/shopfloor-drills.ts)<br>[workbench.ts](file:///e:/huiyanzhijian/tools/simulator/src/workbench.ts)<br>[web-server.ts](file:///e:/huiyanzhijian/tools/simulator/src/web-server.ts)<br>[index.html](file:///e:/huiyanzhijian/tools/simulator/web/index.html)<br>[drills.js](file:///e:/huiyanzhijian/tools/simulator/web/drills.js)<br>[app.js](file:///e:/huiyanzhijian/tools/simulator/web/app.js)<br>[style.css](file:///e:/huiyanzhijian/tools/simulator/web/style.css) | 新增 8 卡三步演练引擎、68 项细分场景映射、一键全量自动体检、手动在途流确认握手（`confirm_stream_token`）、`sim_drill_guard_state` 持久化守卫及 `sim_drill_recovery_journal_v3` 崩溃恢复状态机。 |
| `M08` 采集器 | [auto-collector.cjs](file:///e:/huiyanzhijian/adapters/inspur/http/auto-collector.cjs) | 支持 `DEFAULT_FIXED_LINE_ID` `"1"` 补单重放、`finishActiveTask` 精确 `expectedTaskIds` / `onlyDrillPrefix` 保护及 `allowedRunningTaskIds` 多轮自动建单衔接。 |
| `M01` / `M02` / `M04` / `M06` 后端 | [management.ts](file:///e:/huiyanzhijian/apps/platform/modules/m01-catalog/management.ts)<br>[api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/api.ts)<br>[associations.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/associations.ts)<br>[odm-auto.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/odm-auto.ts)<br>[production.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/production.ts)<br>[queries.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/queries.ts)<br>[reporting-api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m02-tasks/reporting-api.ts)<br>[api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m04-measurements/api.ts)<br>[diagnostics.ts](file:///e:/huiyanzhijian/apps/platform/modules/m04-measurements/diagnostics.ts)<br>[reporting-api.ts](file:///e:/huiyanzhijian/apps/platform/modules/m04-measurements/reporting-api.ts)<br>[periodic-reports.ts](file:///e:/huiyanzhijian/apps/platform/modules/m06-quality/periodic-reports.ts)<br>[main.ts](file:///e:/huiyanzhijian/apps/platform/composition/main.ts) | 模拟设备演练停启 `operationId` 归属校验与 `saveDevice` 元数据保留；统一 `effectiveOrderSql` 与工单/盘组环境隔离校验；`lock(db, 'device-task:' + deviceId)` 内原子校验 `allowed_running_task_ids`；`persistBatchItem` 单语句原子回写批次状态与停用恢复统计；精确拆分 `meter_pure_reset_count` 与 `meter_rollback_count`；`periodic-reports` 事务内设备授权校验（含已作废轮次）及 `collect`/`detail` 误报剔除口径一致。 |
| `4181` 业务前台 | [AnomalyRecords.tsx](file:///e:/huiyanzhijian/apps/web/src/live/AnomalyRecords.tsx)<br>[alarms.css](file:///e:/huiyanzhijian/apps/web/src/live/alarms.css)<br>[Measurements.tsx](file:///e:/huiyanzhijian/apps/web/src/live/Measurements.tsx)<br>[ProductionPages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/ProductionPages.tsx)<br>[LivePages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/LivePages.tsx)<br>[OperationsPages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/OperationsPages.tsx)<br>[ReportingPages.tsx](file:///e:/huiyanzhijian/apps/web/src/live/reporting/ReportingPages.tsx)<br>[model.ts](file:///e:/huiyanzhijian/apps/web/src/live/reporting/model.ts)<br>[api.ts](file:///e:/huiyanzhijian/apps/web/src/shared/api.ts)<br>[live.css](file:///e:/huiyanzhijian/apps/web/src/live/live.css) | 落地 `SHOP03` 现场人话提醒、停车记录抽屉、计米分段首屏提示、已结束任务 `[更正单号]`、归档报告追更提醒，以及去掉底部多帧胶囊条后的三段式 AOI 光学灯箱 + 2×2 复核结案布局。 |
| `4182` 管理后台 | [AdminPages.tsx](file:///e:/huiyanzhijian/apps/admin-web/src/AdminPages.tsx)<br>[logs.css](file:///e:/huiyanzhijian/apps/admin-web/src/logs.css) | 数据接收记录页顶部异常/恢复补传汇总提醒条与服务端 `[仅看异常批次]` 筛选。 |
| 自动化测试 | [shop01-collector-anomalies.test.cjs](file:///e:/huiyanzhijian/tests/odm01/shop01-collector-anomalies.test.cjs)<br>[shop02-drill-bench.test.mjs](file:///e:/huiyanzhijian/tests/simulator/shop02-drill-bench.test.mjs)<br>[shop01-shopfloor-anomalies.test.ts](file:///e:/huiyanzhijian/tests/backend/shop01-shopfloor-anomalies.test.ts)<br>[shop03ShopfloorReminders.test.tsx](file:///e:/huiyanzhijian/apps/web/src/app/shop03ShopfloorReminders.test.tsx)<br>[Shop03DiagnosticsReminders.test.tsx](file:///e:/huiyanzhijian/apps/admin-web/src/Shop03DiagnosticsReminders.test.tsx) | 覆盖三步演练台 DOM 与状态机、手动积压保护、五处现场提醒及 AOI 报警一步结案回归。 |

---

## 3. 验证证据与三级口径诚实登记

1. **自动化测试与四端生产构建**：
   - `tools/simulator`、`apps/platform`、`apps/web`、`apps/admin-web` 四端 `npm run build` 全部 **0 错误**。
   - `node --test tests/odm01/shop01-collector-anomalies.test.cjs`：**`2 / 2` 通过**；`node --test tests/simulator/shop02-drill-bench.test.mjs`：**`2 / 2` 通过**；`tests/backend/shop01-shopfloor-anomalies.test.ts`（真实 PG16）：**`1 / 1` 通过**。
   - `apps/web` 定向及关联回归套件（`shop03ShopfloorReminders`、`m05Alarms`、`alm04SimpleShopfloorClosure`、`dlv01DeliveryHardening`、`ui18AlarmSimplification`、`alm02ReportAlarmReview`）：**`41 / 41` 通过**；`apps/admin-web` `Shop03DiagnosticsReminders`：**`1 / 1` 通过**。
2. **隔离 PostgreSQL 16 全栈实跑体检与真实浏览器核验**：
   - 独立临时库（`hy_shop02_e2e_*`，跑完即删不污染本机共享库）全栈实跑：**8 张主卡片 `24 / 24` 项核对点 + `default_one_then_fill` / `typo_then_correct` / `late_pic_only` 子变体 + 手动在途流 `NEEDS_CONFIRM` 握手与后续演练恢复 + 后台 `recovered_total: 1` 对账 + 归档报告 `post_report_updates` 追更全部通过**。
   - 内置真实 Chromium 浏览器在 `1600×960` 与 `1280×800` 双视口下实际点击验证 `4196` 三步演练台、`4181` 报警复核 AOI 灯箱（确认底部多帧胶囊条已移除、左灯箱三段式与右 2×2 卡片对齐、快捷备注词条填入并一步 `确认结案` 成功）及五处现场提醒，**Console Error = `0`、Page Error = `0`**。
   - 经 Codex（`gpt-6.3-astra / ultra`，thread `01a28eda`）多轮红队终审达成 **`FINAL_SIGN_OFF: PASS`（残余 `P0 / P1 = 0`）**。
3. **三级口径诚实登记**：
   - **UI 模拟**：已验证（前后台 Vitest、模拟器 JSDOM 与四端生产构建全通过）。
   - **API 真实后端**：已验证（隔离 PostgreSQL 16 全栈 8 卡 + 子变体端到端实跑、真实浏览器双视口联调及本机 `4181 / 4182 / 4192 / 4196` 常驻重启探针全绿）。
   - **HW 真机 / 客户 MES**：**未验证**（尚未接入车间物理相机工控机与客户现场生产 MES，不将模拟演练通过记作真机验收通过）。
   - **冻结状态**：自测通过，**待用户验收，未冻结**。
