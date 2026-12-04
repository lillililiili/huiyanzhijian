# FIX01 双阶段全链路测试缺陷集中修复

日期：2026-11-30
会话类型：B（基于全角色功能对账与实机体验测试证据的缺陷集中修复）
当前状态：自测通过待用户验收，未冻结（本机 4181 / 4182 / 4192 / 4196 已重新构建运行并经真实浏览器核验；保留既有 CFG01 配置与全部历史业务数据；HW/MES 真机未验证）

## 1. 修复范围与根因对照

| 缺陷编号 | 根因定位 | 修复措施与修改路径 |
| :--- | :--- | :--- |
| `ALM-001` | `m05.alarm_event` 表检查约束漏列 `SHEATH_THICKNESS`；下限指标峰值误用 `Math.max`；实时接收未纳入配对护套任务 | 新增并由 `hy_migrator` 执行 [021_m05_alarm_sheath_metric.sql](../../apps/platform/db/migrations/021_m05_alarm_sheath_metric.sql)；更新 [service.ts](../../apps/platform/modules/m05-alarms/service.ts) 护套最薄值 `Math.min` 与 [main.ts](../../apps/platform/composition/main.ts) 配对任务触发 |
| `ALM-002` | 同任务多段独立超限共用固定 `ALARM:设备:任务:指标` 唯一键导致后续分段无法独立落库 | 更新 [service.ts](../../apps/platform/modules/m05-alarms/service.ts)，首段保持原键兼容既有数据，同任务后续分段追加 `:SEG2` 等序号 |
| `ALM-004` | 报警轨迹抽屉仅渲染已发生节点、缺后续阶段占位且暴露英文状态码；抽屉内点击操作后 `selectedAlarm` 未同步；重复防抖聚类累加 `sample_count` 且漏传事务句柄 | 更新 [alarmTypes.ts](../../apps/web/src/live/alarmTypes.ts)、[AnomalyRecords.tsx](../../apps/web/src/live/AnomalyRecords.tsx)、[alarms.css](../../apps/web/src/live/alarms.css) 补齐四阶进度条与虚线待办时间线、中文化状态流转并实时同步抽屉状态；更新 [service.ts](../../apps/platform/modules/m05-alarms/service.ts) 按 `record_id` 幂等去重计数、解析操作人姓名（账号）、保留纠正预防方案并复用事务连接 |
| `CFG-001` | 单指标请求头 `X-Enabled-Metrics` 下 `plans()` 在未传 `q` 搜索词时提前向 SQL 参数数组推入未引用参数触发 PG `42P18` (`503`) | 更新 [queries.ts](../../apps/platform/modules/m02-tasks/queries.ts)，仅在 `q.q` 存在时推入 `qScope` 参数 |
| `SEC-MES-001` | `POST /api/v1/mes/outbox/process` 仅校验 `data:read` 且未按当前工厂过滤，只读 `viewer` 可越权驱动队列消费 | 更新 [main.ts](../../apps/platform/composition/main.ts) 强制校验 `task:write` 并向 [service.ts](../../apps/platform/modules/m07-mes/service.ts) 传入 `actor.factory` |
| `ODM-001` | 浪潮 HTTP 采集器首次绑定将 `effective_at` 设为脚本启动当前时间，导致闭合时间窗内早于脚本启动的历史样本全部被判 `TASK_BINDING_UNVERIFIED` 隔离 | 更新 [collector.cjs](../../adapters/inspur/http/collector.cjs)，取 `min(now, startTime)` 作为绑定确认 `effective_at` |
| `IMP-001` | 第 6 类「线缆编号与归组」将子盘归并入主盘后，子盘不再出现在顶层 `/production/spools` 列表导致回读失败并锁死全部导入分类 | 更新 [importRegistry.ts](../../apps/web/src/live/importRegistry.ts)，顶层列表未命中时自动回退 `/spool-summaries/:id` 成员集合核对 |
| `SCAN-UX-001` | 条码弹窗缺少可复制条码串；模拟器首次隐藏订单号、输 12 位任务号报错无引导、扫码后顶部卡片不自动刷新 | 更新 [TaskLabels.tsx](../../apps/web/src/live/TaskLabels.tsx)、[web-manager.ts](../../tools/simulator/src/web-manager.ts)、[index.html](../../tools/simulator/web/index.html)、[scanner.js](../../tools/simulator/web/scanner.js) |
| `DET-002` & `NAV-001` | 点击「暂停自动刷新」触发额外列表请求致总数与曲线分裂；`#history` 返回链接未携带当前判定筛选与页容量；详情抽屉缺冻结限值 | 更新 [Measurements.tsx](../../apps/web/src/live/Measurements.tsx)，同步暂停口径、保留返回筛选并在详情抽屉展示任务冻结限值与中文原因 |
| `HT-001` | 护套详情硬编码「未配置护套质量限值」与超限结论矛盾，并裸露 `STORED` | 更新 [sheath.ts](../../apps/platform/modules/m04-measurements/sheath.ts)、[SheathResult.tsx](../../apps/web/src/live/SheathResult.tsx)、[SheathDetection.tsx](../../apps/web/src/live/SheathDetection.tsx) |
| `RPT-001` | 周期/工单质量报告 `generated_by` 直接写入 36 位内部用户 UUID | 更新 [periodic-reports.ts](../../apps/platform/modules/m06-quality/periodic-reports.ts)，通过公开 `IdentityApi.profile` 格式化为 `姓名（账号）` |
| `RBAC-UI-001` & `ALM-003` | 只读账号可见「管理后台」「触发防抖聚类」「编制质量报告」按钮；报警页超限明细未点击前误显 `0` | 更新 [AppShell.tsx](../../apps/web/src/app/shell/AppShell.tsx)、[AnomalyRecords.tsx](../../apps/web/src/live/AnomalyRecords.tsx)、[ReportingPages.tsx](../../apps/web/src/live/reporting/ReportingPages.tsx)、[LivePages.tsx](../../apps/web/src/live/LivePages.tsx) |
| `MODAL-001` & `INFRA-001` & 时区/中文化 | 登记线缆/派工全部成功后弹窗不自动关闭；断库网络错误误报缺表；4182 与顶栏时区混排及诊断状态英文码 | 更新 [TaskForms.tsx](../../apps/web/src/live/TaskForms.tsx)、[database-readiness.ts](../../apps/platform/infrastructure/database-readiness.ts)、[api.ts](../../apps/web/src/shared/api.ts)、[LiveApp.tsx](../../apps/web/src/live/LiveApp.tsx)、[AdminApp.tsx](../../apps/admin-web/src/AdminApp.tsx)、[AdminPages.tsx](../../apps/admin-web/src/AdminPages.tsx) |
| `UI-POLISH-001`（全系统展示审查整改） | 跨模块存在内部 UUID（任务/操作人/生成人）、原始英文枚举（`EFFECTIVE`/`STORED`/`OUT_OF_TOLERANCE`/`WIRE_GAP_METHOD_V1`）、字面占位文案（`（本指标单位）`/`未知 m`）、规格与测量值 10–19 位小数撑破列宽、档案版本履历裸露原始 JSON、任务履历缺可视化时间线、单指标模式登录页与统计柱状图失衡、`4182` 漏引 `live.css` 且动作/回执缺少中文解析、`4196` 实时测量值隐藏及信息提示误用红底 | 后端更新 [api.ts](../../apps/platform/modules/m00-identity/api.ts) 新增 `IdentityApi.resolveActors` 并在 `M00`/`M01`/`M02`/`M03`/`M04`/`M05`/`M06` 只读返回 `actor_name`/`task_code`；前端更新 [ProductionPages.tsx](../../apps/web/src/live/ProductionPages.tsx)（任务三阶可视化时间线与真实单位）、[CatalogPages.tsx](../../apps/web/src/live/CatalogPages.tsx)（版本结构化卡片）、[Measurements.tsx](../../apps/web/src/live/Measurements.tsx)、[CableTrace.tsx](../../apps/web/src/live/CableTrace.tsx)、[ReportingPages.tsx](../../apps/web/src/live/reporting/ReportingPages.tsx)（单指标分时段趋势图与方法中文名）、[AdminPages.tsx](../../apps/admin-web/src/AdminPages.tsx) 与模拟器 [index.html](../../tools/simulator/web/index.html) / [style.css](../../tools/simulator/web/style.css) / [parallel-feed.js](../../tools/simulator/web/parallel-feed.js) |

## 2. 构建、自动化测试与真实浏览器回归证据

1. **四端编译构建**：`apps/platform`、`tools/simulator`、`apps/web`、`apps/admin-web` 全部 `tsc` + `vite build` 零错误通过。
2. **自动化单元测试**：
   - 平台后端：`db01`、`cfg01-metric-scope`、`bc01`、`canonical`、`sc01-sheath`、`time01` 共 **19/19 通过**。
   - 管理后台：`AdminPages.test.tsx`、`AdminMetricScope.test.tsx` 共 **12/12 通过**。
   - 业务前台：`imp01`/`imp01.ui`/`imp02`/`imp03`（51 项）、`liveHistory`（14 项）、`sheathDetection`（7 项）、`detectionTrend`（7 项）、`cfg01MetricScope`（4 项）、`workOrders`（8 项）、`ux03`（6 项）全部通过。
3. **真实后端 + PostgreSQL + 独立采集器回归（`POST-FIX-REGRESSION.json`）**：
   - `CFG-001`：带 `X-Enabled-Metrics: WIRE_GAP` 查询计划列表与搜索均返回 `200 OK`；
   - `SEC-MES-001`：`qa-viewer` 调 `POST /api/v1/mes/outbox/process` 被 `403 ACCESS_DENIED` 拦截，`qa-planner` 返回 `200`；
   - `ALM-001` & `ALM-002`：全局防抖聚合返回 `200`，成功写入 `SHEATH_THICKNESS` 报警（最薄峰值 `2.55 mm`），同任务两段独立超限生成 `2` 条独立报警（含 `:SEG2`）；
   - `ODM-001`：`collector.cjs` 首次拉取过去时间窗内 3 条样本全部 `STORED` 入库并完成 `PASS`/`FAIL` 判定；
   - `RPT-001`：报告快照 `generated_by` 输出 `QA生产计划员（qa-planner）`。
4. **真实浏览器四端回读核验（`4181` / `4182` / `4196` 及全指标预览）**：
   - `4181` 批量计划列表正常展示无 `503`；报警页未切页即显示真实超限数 `22`，点击「触发防抖聚类」成功更新报警；条码窗一键复制条码串、登记线缆自动关窗、历史筛选返回保留、只读账号隐藏全部越权入口均核验通过；
   - 第 6 类「线缆编号与归组」CSV 归并导入返回 `已保存并回读 1/1 项` 且左侧 8 个分类无锁死；护套超限记录详情显示冻结限值 `≥ 2.85 mm` 与 `已存储` 且移除矛盾文案；报告第 8 页显示 `生成账号 质量管理员（admin）`；
   - `4182` 采集诊断统一显示北京时间与中文状态；`4196` 扫码页前置显示订单号、输 12 位任务号给出复制条码串引导、真扫码后设备卡片自动刷新。

## 3. 边界与待验收说明

- 数据库原有历史采样、冻结快照及已登记迁移哈希 `001`–`020` 完整保留（0 删除、0 篡改），仅追加 `021_m05_alarm_sheath_metric.sql`。
- 早期迁移前入库的历史遗留样本（如 `202611040002`/`0003` 原生 `UNVERIFIED` 数据）按仓库“不覆盖或重算历史事实”红线保留原状；新采集与新导入样本均正常有效。
- 当前状态为**自测通过待用户验收，未冻结**；真实硬件（HW）、Go 独立边缘进程与客户 MES 联调不在本轮验证范围。
