# SIMWB01 数据模拟器重构：客户方任务单与检测设备接口双栏工作台

## 1. 背景与目标

针对原有数据模拟器（`tools/simulator/`，`http://127.0.0.1:4196`）7 个平铺页签（`单项配置`、`四项预设`、`线缆目录`、`设备模拟`、`去送料`、`扫码枪模拟`、`设置`）概念混杂、内部术语多、与现场实际流程脱节的问题，按用户确认的**“无死角融合版”**完成重构：

1. **左栏（块一：客户方数据）**：直观呈现并维护**客户任务单号（`lineId`）↔ 线缆规格**、工单号、盘号与计划米数对应关系，实时联动主平台（`4192`）规格目录、已绑定任务与判定限值（严格区分任务已冻结 `rule_snapshot` 限值与创建前预估配方限值）。
2. **右栏（块二：检测设备接口数据）**：默认聚焦**铜丝屏蔽间隙（`WIRE_GAP`）**，支持一键切换**金属屏蔽搭盖率（`SHIELD_OVERLAP_RATE`）**与**外径不圆度/护套厚度（`OVALITY`）**；直接模拟并透视设备接口真实返回字段（`lineId`、`buildWidth`/`buildPercent`、`seat`、`coreSpeed`、`buildPicPath`、双轴测径报文及完整 HTTP JSON 原文），并实时回读中心平台入库回执、合格/超限结论与异常抓拍图归档状态。
3. **100% 保留原有底层工程优势与向后兼容**：
   - 保持真实厂家 HTTP 协议 + 内嵌 `M08 AutoCollector` 轮询拉取 + 仅超限（`FAIL`）抓拍图归档 + Go 边缘端（`4198`）双阶段托管链路，绝不退化为旁路直接插库；
   - 保留可折叠“物理采样与窄缺陷漏检仿真”引擎（固定随机种子 `seed` 可复现、线速度×采样周期决定步进、窄缺陷真实漏检）；
   - 保留 SQLite WAL 持久化队列、断网积压补传、设备级租约互斥、`SIMULATED` 环境与设备凭据硬隔离；
   - 右上角“高级与旧版兼容工具”抽屉完整保留原 7 页签、`#tab` 路由、166 个旧版 DOM ID、旧 `/api/*` 接口及 CLI `dist/cli.js`。
4. **数据库硬约束**：**零新增 PostgreSQL DDL 迁移**（未创建 `026_*.sql`，不触碰任何历史迁移文件，亦不向只读外部视图底座 `ext_read.incoming_dispatch_order` 写入或删除模拟数据）。

---

## 2. 涉及模块与核心改动

1. **`M01` 规格目录与 `M02` 任务/客户派工模拟（`apps/platform/modules/`）**：
   - [api.ts](../../apps/platform/modules/m01-catalog/api.ts)：`CatalogApi.list` 增加可选事务连接参数 `db = pool`，确保只读快照事务内复用同一连接，严守不重复借池红线。
   - [sim-dispatch-own.ts](../../apps/platform/modules/m02-tasks/sim-dispatch-own.ts)：模拟客户派工单统一持久化于 `m02.command_receipt`（`actor_id = 'SIMULATED_DISPATCH_STORE'`，按 `factory_id` 作用域隔离），不写不删 `ext_read.incoming_dispatch_order`；支持既有外部行防碰撞校验与按工厂隔离过滤。
   - [simulation.ts](../../apps/platform/modules/m02-tasks/simulation.ts)、[odm-auto.ts](../../apps/platform/modules/m02-tasks/odm-auto.ts)：提供 `REPEATABLE READ READ ONLY` 派工上下文读取（`GET` 零副作用写入）、服务端分页筛选、已绑定任务保护、`TASK_FROZEN` 与 `PREDICTED` 限值区分、无碰撞建议任务单号生成，以及自动建单时工单/合并子盘（`canonical_spool_id`）跨环境硬隔离。
2. **`M04` 测量判定只读核验与组合层路由（`apps/platform/`）**：
   - [storage-api.ts](../../apps/platform/modules/m04-measurements/storage-api.ts)、[api.ts](../../apps/platform/modules/m04-measurements/api.ts)：新增任务摘要读取及按 `(factory_id, device_id, data_environment)` 严格鉴权的测量记录中心判定核验接口（`POST /api/v1/measurements:evaluations` 与仅限 `SIMULATED` 的 `POST /api/v1/simulator/measurement-evaluations`）。
   - [main.ts](../../apps/platform/composition/main.ts)、[runtime-log.ts](../../apps/platform/infrastructure/runtime-log.ts)：接入 `/api/v1/simulator/dispatch-orders`（`GET`/`POST`）、`/api/v1/simulator/dispatch-orders:delete`（`POST`）、`/api/v1/simulator/measurement-evaluations` 与 `/api/v1/measurements:evaluations`。
3. **`M08` 浪潮 HTTP 采集适配层（`adapters/inspur/http/`）**：
   - [auto-collector.cjs](../../adapters/inspur/http/auto-collector.cjs)、[image-sync.cjs](../../adapters/inspur/http/image-sync.cjs)：增加平台请求与抓拍上传前租约校验钩子（`onBeforePlatformRequest` / `beforePlatformUpload`），防止租约切换后滞空协程越权发包；强化同库历史混合行下的 `device_id` 归属隔离、空白填充 `lineId` 幂等恢复、新绑定后重置 `MISSING_LINE_BINDING_EVALUATION_PENDING` 退避计时，以及轮询游标预算（`bgImageCursorRowId`）与无快照时回查中心权威判定结论，确保超限抓拍图零漏传、合格图零误传。
4. **`4196` 数据模拟器前后端（`tools/simulator/`）**：
   - [workbench.ts](../../tools/simulator/src/workbench.ts)、[vendor-http.ts](../../tools/simulator/src/vendor-http.ts)、[edge-client.ts](../../tools/simulator/src/edge-client.ts)、[client.ts](../../tools/simulator/src/client.ts)、[web-manager.ts](../../tools/simulator/src/web-manager.ts)、[web-server.ts](../../tools/simulator/src/web-server.ts)：实现双栏工作台服务端引擎——按 `deviceId` 哈希隔离内嵌 `M08 AutoCollector` SQLite 队列与旧库无损自愈迁移、`PRAGMA data_version` 热路径缓存（10 万行队列下状态刷新约 `12 ms`）、`OVALITY` 边缘双阶段托管与奇异毒丸样本单条降级隔离（区分 `EDGE_REJECTED` 与网络断连重试）、设备凭据实时吊销零缓存窗口拦截，以及 `BEGIN IMMEDIATE` + 只读 `DatabaseSync({ readOnly: true })` + 严格 `ENOENT` 判定的 `100,000` 条跨队列原子容量硬上限守卫。
   - [index.html](../../tools/simulator/web/index.html)、[workbench.js](../../tools/simulator/web/workbench.js)、[style.css](../../tools/simulator/web/style.css)、[app.js](../../tools/simulator/web/app.js)、[models.js](../../tools/simulator/web/models.js)、[catalog.js](../../tools/simulator/web/catalog.js)、[scanner.js](../../tools/simulator/web/scanner.js)、[README.md](../../tools/simulator/README.md)：实现双栏主工作台界面、单帧快速发送/连续流送/物理窄缺陷仿真面板、接口原始 JSON 报文与抓拍图检视抽屉、断连积压与一键排空控制，以及右上角旧版 7 页签兼容抽屉。

---

## 3. 验证结果与三级口径登记

- **生产构建与语法核验**：
  - `npm.cmd --prefix apps/platform run build`（`tsc`）：**0 错误**；
  - `npm.cmd --prefix tools/simulator run build`（`tsc`）：**0 错误**；
  - `node --check tools/simulator/web/*.js`：**0 错误**。
- **自动化测试（共 72 项全部通过）**：
  - 模拟器与 `M08` ODM 测试套件（`tests/simulator/*.test.{cjs,mjs}`、`tests/odm01/*.test.*`、`tests/odm02/*.test.*` 除离线原件示例脚本外）：**64/64 全部通过**（含新建 [sim-wb01-workbench.test.mjs](../../tests/simulator/sim-wb01-workbench.test.mjs) 覆盖双栏全链路、10 万行性能、断网补传、设备吊销、物理窄缺陷漏检、旧库升级自愈与 `99,999 → 100,000` 并发原子容量锁）；
  - 平台后端隔离 PostgreSQL + 适配器集成套件（[simwb01-dispatch-security.test.ts](../../tests/backend/simwb01-dispatch-security.test.ts)、[img06-evidence.test.ts](../../tests/backend/img06-evidence.test.ts)、[inspur.test.ts](../../tests/adapters/inspur.test.ts)、[taskno01-task-order.test.ts](../../tests/backend/taskno01-task-order.test.ts)）：**8/8 全部通过**。
- **异构对抗代码审查（Codex `gpt-6.2-astra / ultra`）**：
  - 经多轮红队审查与 24 组极端并发/锁冲突/权限反例独立重放，达成 **`0 P0 / 0 P1` 准予放行**，且核实 `apps/platform/db/migrations/` 最新迁移保持 `025_m05_alarm_disposition.sql`（**零 `026_*.sql`**）。
- **真实浏览器端到端验证（`http://127.0.0.1:4196/` 联动 `http://127.0.0.1:4192/` 与 `http://127.0.0.1:4181/`）**：
  - 左栏新增并切换客户任务单↔线缆规格，核验已匹配规格与冻结/预估判定限值展示；
  - 右栏发送合格帧与超限帧、测试预热无任务单号帧、暂停采集模拟断网积压并恢复补传、展开物理采样面板触发窄缺陷漏检提示、抽屉查看真实接口原始 JSON 报文与抓拍图；
  - 跨端打开 `4181` 业务前台 `#detection` 实时检测页与“异常记录与图片” `920px` 宽弹窗，确认模拟设备经过真实 HTTP 采集链路入库、判定结论与异常抓拍图双向对账一致；
  - 打开右上角“高级与旧版兼容工具”抽屉核验原 7 页签完整可用；全程 **Console Error `0`、Page Error `0`**，无英文枚举裸露。
- **三级验收口径**：
  - **UI 模拟**：已验证（`4196` 双栏工作台、旧版兼容抽屉与 `4181` 联动页面真实浏览器验证通过）。
  - **API 真实后端**：已验证（`4192` PostgreSQL + 中心 InfluxDB 2.9.1 + 内嵌 `M08 AutoCollector` 真实 HTTP 采集 + 边缘双阶段回执链路验证通过）。
  - **HW 真机 / MES**：未验证（现场真实检测设备与客户 ERP/MES 推送待现场联调，严禁将模拟器验收记作真机或 MES 验收通过）。
  - **当前冻结状态**：**自测通过待用户验收，未冻结**。
