# GAPSPEC01 · 铜丝间隙免规格按设备标准自动判定与界面精简

- **日期**：2026-12-18
- **会话类型**：会话 A（业务改造与页面精简工作包，承接 `UI16`）
- **涉及模块**：`M08` 整机 HTTP 适配器、`M02` 检测任务与自动发现、`M03` 质量判定规则快照、`M04` 测量数据采集与判定、`M10` 业务前台（`4181`）、独立设备接口模拟器（`4196`）及对外对接结论文档
- **当前状态**：本机 `4181` / `4192` / `4196` 实测通过，**待用户验收，未冻结**（零新增 SQL DDL 迁移）

---

## 一、背景与定稿口径

1. **无需客户提供电缆规格档案，也无需对接派工同步中间表**：铜丝屏蔽间隙（`WIRE_GAP`）机台在每次上报测量数据时均携带 `lineId`（操作工开机/换盘时在机台录入的任务单号）、`buildWidth`（实测间隙）与 `processWidth`（机台设定的标准间隙上限）。
2. **直接按设备标准间隙判定合格**：平台直接按十进制全精度判定 **`buildWidth ≤ processWidth`**（含等于临界值判 `符合`，大于标准间隙判 `超限` 并由 `M08` 自动拉取归档缺陷抓拍图片；`processWidth` 缺失或非正数时存为 `未判定 / 设备未上报标准间隙`；`buildWidth` 缺测存 `null` 绝不补零或判合格）。无需在平台手工维护铜丝间隙配方阈值。
3. **默认铜丝间隙模式（`VITE_ENABLED_METRICS=WIRE_GAP`）全链路去规格/去规则配置**：在 `UI16` 隐藏列表与报告规格列的基础上，进一步隐藏侧边栏“产品规格档案”与“质量配置（检测指标/配方规则）”、手工补录任务与完善任务信息弹窗中的规格/配方选择、设备档案“自动发现配置”入口及 CSV 批量导入中的规格/配方分类与字段（保留 `VITE_ENABLED_METRICS=ALL` 多指标模式完整能力与底层外键兼容）。
4. **`4196` 模拟器单栏化**：移除原左栏“第一块 · 客户方数据：任务单号 ↔ 线缆规格对应表”与新增客户任务单规格弹窗，收敛为单栏“检测设备接口模拟器”（直接输入/自动生成 `lineId` 与 `processWidth` 并实时对账 `4192`/`4181` 入库与判定回执，保留右上角历史兼容抽屉）。
5. **对外对接文档重写**：重写 `docs/reports/铜丝屏蔽间隙检测对接问答与结论.docx`，删除向客户索要规格参数表/派工中间表及向厂家追问公差公式的冗余问题，仅保留设备端录入任务单号（`lineId`）与接入计米器信号（`seat`）两项现场落地事项。

---

## 二、核心修改清单

| 归属 | 修改文件 | 主要变更说明 |
| --- | --- | --- |
| `M08` 适配器 | `adapters/inspur/http/contract.cjs`<br>`adapters/inspur/http/image-sync.cjs`<br>`adapters/inspur/http/auto-collector.cjs` | 解析 `processWidth`（随 `gapUnit` 统一换算 `mm`）存入 `raw.data.process_width`，按十进制精确比较 `buildWidth ≤ processWidth` 生成 `source_quality_result`；`image-sync` 优先按设备标准超限拉取上传缺陷图（缺失 `processWidth` 时兼容回退任务 `rule_snapshot`）；`auto-collector` 自动绑定携带 `process_width_mm`。 |
| `M02` / `M03` / `M04` 后端 | `apps/platform/modules/m03-rules/api.ts`<br>`apps/platform/modules/m02-tasks/api.ts`<br>`apps/platform/modules/m02-tasks/odm-auto.ts`<br>`apps/platform/modules/m04-measurements/api.ts` | 新增 `buildWireGapDeviceRuleSnapshot`（`method_id: 'device-process-width'`）；`WIRE_GAP` 手工建单允许 `recipe_version_id: null`；`odm-auto` 对 `WIRE_GAP` 不再查派工表匹配规格、不产生 `specification_pending` / `UNAPPROVED`，并在首次收到 `process_width_mm` 时回填任务限值摘要；`M04` 入库直接按单条 `process_width`（或回退任务快照）精确判定，缺省标 `DEVICE_PROCESS_WIDTH_MISSING`。事务内严守同一 `db` 句柄透传，零二次借池。 |
| `M10` 业务前台（`4181`） | `apps/web/src/shared/metricScope.ts`<br>`apps/web/src/app/nav.ts`<br>`apps/web/src/app/shell/AppShell.tsx`<br>`apps/web/src/shared/api.ts`<br>`apps/web/src/live/detectionDisplay.ts`<br>`apps/web/src/live/Measurements.tsx`<br>`apps/web/src/live/DefectExamples.tsx`<br>`apps/web/src/live/TaskForms.tsx`<br>`apps/web/src/live/ProductionPages.tsx`<br>`apps/web/src/live/LivePages.tsx`<br>`apps/web/src/live/OperationsPages.tsx`<br>`apps/web/src/live/ImportConfiguration.tsx`<br>`apps/web/src/live/importBusiness.ts`<br>`apps/web/src/live/importRegistry.ts`<br>`apps/web/src/live/importValidation.ts`<br>`apps/web/src/live/reporting/model.ts`<br>`apps/web/src/live/reporting/render.ts`<br>`apps/web/src/live/reporting/reporting.css` | 新增 `isWireGapOnlyMode()`；单指标模式隐藏侧栏“产品规格档案”与“质量配置”；测量抽屉与异常图片弹窗展示单条记录“设备标准间隙: ≤ X mm”及完整中文判定原因（消除 `VENDOR_REQUIRED_FIELDS_INVALID` 等英文码裸露）；“手工补录任务”简化为仅填任务单号、执行设备、计划长度；“完善任务信息”隐藏规格选择；“设备档案”隐藏“自动发现配置”；“数据导入配置”收敛为单一 `检测任务补录` 3 列 CSV 模板（`任务单号,设备编号,计划长度m`）；报表页 `任务单号` 输入框定宽 `244px` 防止长单号截断，映射 `device-process-width` 为“按设备上报标准间隙判定”。 |
| `4196` 模拟器 | `tools/simulator/src/vendor-http.ts`<br>`tools/simulator/src/workbench.ts`<br>`tools/simulator/web/index.html`<br>`tools/simulator/web/workbench.js`<br>`tools/simulator/web/models.js`<br>`tools/simulator/web/style.css` | 移除左栏“任务单号 ↔ 线缆规格对应表”与新增客户单弹窗，改为单栏“检测设备接口模拟器”；首屏自动填充当日未占用任务单号，支持一键递增生成新单号、空单号暖机测试及 `processWidth` 标准间隙设置，列表直接回显“标准 ≤ X mm”与平台入库判定结果。 |
| 对外交付文档 | `docs/reports/铜丝屏蔽间隙检测对接问答与结论.docx` | 按最新免规格、按设备 `processWidth` 自动判定方案完整重写 Word 文档与核心接口字段对照表，精简给厂家（2 项）与给客户的对接确认话术。 |

---

## 三、验证证据与三级口径诚实登记

### 1. 自动化测试与生产构建
- **`M08` 适配器与边界测试**：`tests/odm01/{contract,collector,auto-collector,auto-collector-rounds,auto-collector-startup,image-sync,gap-process-width}.test.cjs` + `tests/odm02/reliability.test.cjs` 共 **46 项全部通过**（覆盖 `2.9999 / 3.0000 / 3.0001` 十进制临界判定、`processWidth: null` 未判定、`buildWidth: null` 缺测不补零、`cm -> mm` 单位同比例换算及仅超限拉图）。
- **`4196` 模拟器测试与构建**：`npm --prefix tools/simulator run build` 零错误；`tests/simulator/{sim-wb01-workbench,sim-wb02-autogen-line-id,det07-workbench-status,odm-rounds}.test.mjs` 共 **5 项大型端到端与 DOM 套件全部通过**。
- **`4192` 后端构建与 PostgreSQL 集成测试**：`npm --prefix apps/platform run build` 零错误；`tests/backend/taskno01-task-order.test.ts` 连接本机真实 PostgreSQL（`4193`）**2/2 通过**（验证 `WIRE_GAP` 无派工单直接冻结 `device-process-width`、`specification_pending === null`、首次上报 `process_width_mm` 自动回填限值，同时保留 `SHIELD_OVERLAP_RATE` 多指标派工规格匹配）。
- **`4181` 业务前台全量测试与生产构建**：`npm --prefix apps/web test` 共 **558 项测试全部通过**（39 领域 + 5 组件 + 80 个 UI 测试文件 514 项用例，含更新后的 `imp03.test.ts` 与 `cfg01MetricScope.test.tsx`）；`npm --prefix apps/web run build` 生产构建零错误。

### 2. 真实浏览器双视口（`1600×960` / `1280×800`）联动核验
- 使用真实 Microsoft Edge 浏览器执行 `4196` → `4192` → `4181` 全链路实测（任务单号 `SIM-RW-20261218-02-EEL3`，设定 `processWidth = 4.00 mm`）：
  - 在 `4196` 发送正常值（`~3.50 mm ≤ 4 mm`，旧 `3 mm` 规则下会判超限）与超限值（`~4.35 mm > 4 mm`），实测前者入库判 `符合` 且不拉图，后者入库判 `超限` 且自动上传归档模拟缺陷 PNG 图；报文详情弹窗宽度 `920px`、单一“关闭”按钮。
  - 在 `4181` 逐页核验：侧边栏已隐藏“产品规格档案”与“质量配置”；`#tasks` 自动出现新任务（限值 `≤ 4 mm`，无“规格待确认”徽标，筛选栏控件 `37px` 等高对齐）；“手工补录任务”与“完善任务信息”弹窗均无规格/配方输入项；`#detection` 测量详情抽屉显示 `设备标准间隙 ≤ 4 mm`；`#connections` 仅保留 `检测任务补录` 3 列字段说明；`#devices` 无“自动发现配置”按钮；`#reports` 任务单报输入 `SIM-RW-20261218-02-EEL3`（`244px` 输入框完整显示不截断）准确统计 `共 2 条记录（1 个任务单）。超限 1 条：待处理 1 条。符合率 50.00%（按已判定 2 条计）。`
  - 双视口 `0` 横向溢出、`0` Console Error、`0` Page Error、`0` HTTP 5xx、零英文枚举或内部代码裸露。

### 3. 独立对抗代码审查闭环
- 独立 `research` 审查代理逐文件核查事务借池安全（`0` 问题）、模块表边界（`0` 问题）与多指标/UI 红线，检出并全部闭环修复 `3` 项 `P1` 与 `4` 项 `P2`：①补齐 `VENDOR_REQUIRED_FIELDS_INVALID` 等缺测原因中文映射并消除测量抽屉与 CSV 导出原始英文码兜底；②显式绑定 `recipe_version_id` 的多指标（`ALL`）任务保持原冻结配方不可变判定与超限拉图；③同单号二次复检（`repeatScanInTransaction`）、预启动运行任务及异常图片弹窗均按当轮/当条 `processWidth` 准确同步限值；④前端 `cm/m` 单位换算改用纯十进制移位消除浮点尾差，模拟器连续流支持空 `processWidth` 透传测试。

### 4. 三级口径登记
- **UI 界面模拟**：通过（`558` 项前端测试 + `1600×960` / `1280×800` 双视口真实浏览器核验）。
- **API 真实后端**：通过（本机 `4196` 模拟器经 `M08 AutoCollector` 写入 `4192` 平台 API 与 `4193` PostgreSQL，并在 `4181` 前台实时查询与出具任务单报告验证）。
- **HW 现场真机 / 客户 MES**：**未验证**（现场机台录入任务单号界面改造与产线计米器信号接入待设备厂家现场联调确认；不能将模拟通过记作真机验收通过）。
- **冻结状态**：自测通过，**待用户验收，未冻结**。
