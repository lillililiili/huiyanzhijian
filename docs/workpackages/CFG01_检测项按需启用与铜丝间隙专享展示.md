# CFG01 检测项按需启用与铜丝间隙专享展示

日期：2026-11-29
会话类型：B（基于现有已部署系统的配置化裁剪与界面过滤重构）
当前状态：自测通过待用户验收，未冻结（本机 4181 / 4182 / 4192 已更新并经真实浏览器核验；无数据库删除/迁移，HW/MES 未验证）

## 1. 背景与确认结论

当前交付厂家仅采购并使用**铜丝屏蔽相邻铜丝间隙检测（`WIRE_GAP`）**设备，不需要金属屏蔽搭盖率（`SHIELD_OVERLAP_RATE`）、电缆不圆度（`OVALITY`）及护套厚度（`SHEATH_THICKNESS`）三项检测。经与用户逐项确认，确定以下范围与约束：

1. **配置化隐藏（默认仅启用 `WIRE_GAP`）**：
   - 通过统一配置项（前端 `VITE_ENABLED_METRICS`、后端可选 `ENABLED_METRICS` 及请求头 `X-Enabled-Metrics`）控制启用检测项，**默认值为 `WIRE_GAP`**。
   - 底层完整保留搭盖率、不圆度、护套厚度的业务代码、算法与 PostgreSQL / InfluxDB 库表结构及历史原数据（不删库、不破坏历史快照）；后续其他厂家需要多指标时，仅需配置 `VITE_ENABLED_METRICS=ALL`（或逗号分隔指标码）即可恢复。
2. **覆盖应用范围**：
   - **4181 业务前台（`apps/web`）**：导航菜单、工作台计数、综合监控、设备档案、产品规格、检测指标、配方与判定规则、工单与任务/批量计划、任务条码、线缆追溯、历史数据、报警事件、业务 CSV 导入模板及校验、质量统计分析与 A4 PDF/长图质量报告均只展示已启用检测项（默认仅“铜丝屏蔽间隙”），消除“四项检测”、“双测径同步”、“护套 95%”等无关文案与空列。
   - **4182 管理后台（`apps/admin-web`）**：当未启用双测径相关指标（`OVALITY` / `SHEATH_THICKNESS`）时，隐藏左侧导航中的“初始化配置（双测径仪安装距离配置）”入口，访问 `#initialization` 自动回退至 `#settings`。
   - **4196 数据模拟平台（`tools/simulator`）**：保持原样不变，供内部多指标开发测试使用；设备端鉴权（`DEVICE`）接口不受人员界面指标过滤影响。
3. **已有库内非启用指标数据的界面处理**：
   - 不删除数据库中已有的非启用指标设备、配方、任务和采样记录；
   - 前台与人员侧只读/统计查询按启用指标统一过滤，确保工作台概况、工单/线缆列表任务计数、线缆详情、历史查询、报警统计和报表汇总口径前后一致；
   - 工单物理删除资格仍按数据库真实外键引用校验，防止误删含隐藏历史任务的工单；规格编辑保存时自动保留未展示指标的原有关联，避免静默丢失历史适用关系。

## 2. 涉及模块与允许修改路径

- **共享配置与传输层**：
  - `apps/web/src/shared/metricScope.ts`（新增：统一解析启用指标、派生导航/文案/目录过滤规则）
  - `apps/web/src/shared/api.ts`（非全量指标模式下自动附带 `X-Enabled-Metrics` 请求头）
- **M10 业务前台与管理后台界面**：
  - `apps/web/src/app/nav.ts`、`apps/web/src/app/hashRoute.ts`、`apps/web/src/app/shell/AppShell.tsx`
  - `apps/web/src/live/LiveApp.tsx`、`LivePages.tsx`、`OperationsPages.tsx`、`CatalogPages.tsx`、`RecipesPage.tsx`、`TaskForms.tsx`、`ProductionPages.tsx`、`WorkOrderTaskGroups.tsx`、`TaskLabels.tsx`、`ServerLists.tsx`、`CableTrace.tsx`、`Measurements.tsx`、`AnomalyRecords.tsx`、`ImportConfiguration.tsx`、`importBusiness.ts`、`analyticsData.ts`
  - `apps/web/src/live/reporting/model.ts`、`ReportingPages.tsx`、`render.ts`
  - `apps/admin-web/src/AdminApp.tsx`
- **平台人员读模型范围过滤（不改库表、不影响设备端/模拟器接口）**：
  - `apps/platform/infrastructure/metric-scope.ts`（新增：基于请求头/环境变量的人员查询指标范围上下文）
  - `apps/platform/composition/main.ts` 及 `m02-tasks`、`m04-measurements`、`m05-alarms`、`m06-quality` 只读查询条件过滤
- **构建与部署参数透传**：
  - `docker/Dockerfile`、`docker/compose.yaml`、`apps/admin-web/Dockerfile`、`apps/admin-web/compose.yaml`
- **定向测试**：
  - `apps/web/src/app/cfg01MetricScope.test.tsx`、`apps/admin-web/src/AdminMetricScope.test.tsx`

## 3. 验收场景

1. **默认单指标（`WIRE_GAP`）界面核验**：
   - 4181 左侧“检测中心”仅保留“铜丝屏蔽相邻铜丝间隙检测”，“质量配置”显示“检测指标”，侧栏底部署名不含“四项”；
   - 工作台、综合监控、设备档案、检测指标、配方、任务列表、工单详情、线缆追溯、历史数据、报警事件均不再出现搭盖率、不圆度、护套厚度设备或历史任务；
   - 质量统计分析与质量报告（含 A4 Canvas/PDF 预览）仅展示铜丝屏蔽间隙单列汇总，表宽闭合无越界；
   - CSV 导入模板与说明在单指标模式下不暴露双测径护套专有字段，拒绝导入未启用指标。
2. **4182 管理后台核验**：
   - 默认不显示“初始化配置”菜单，`#initialization` 自动回退至系统设置。
3. **配置恢复多指标回归核验**：
   - 当配置 `VITE_ENABLED_METRICS=ALL` 时，四项检测入口、双测径护套联动、管理后台“初始化配置”及既有单元测试保持通过；
   - 4196 模拟器功能与现有数据库原始记录完全不受影响。

## 4. 自测与浏览器验收记录（2026-11-29）

- **构建与自动化测试**：
  - `apps/platform`：`tsc` 构建通过；后端 `cfg01-metric-scope.test.ts`、`bc01.test.ts`、`canonical.test.ts`、`sc01-sheath.test.ts`、`time01.test.ts` 共 **16 项**全部通过。
  - `apps/web`：`tsc -b && vite build` 生产构建通过；`test:components`（**5 项**）及 Vitest UI/配置范围测试（含 `cfg01MetricScope.test.tsx` 等 **27 项**）全部通过。
  - `apps/admin-web`：`tsc --noEmit && vite build` 生产构建通过；`AdminPages.test.tsx` 与 `AdminMetricScope.test.tsx` 共 **12 项**全部通过。
- **本机服务运行与真实浏览器核验（`127.0.0.1:4181` / `4182` / `4192` / `4196`）**：
  - `4192`（`/api/v1/health/ready` 返回 200，`database=UP`、`ovality_timeseries=UP`）、`4181`、`4182` 已加载最新构建产物，`4196` 模拟器保持原进程运行未改动。
  - **4181 业务前台**：登录页展示“聚焦铜丝屏蔽间隙关键量测”与单项卡片；登录后左侧菜单仅展示“铜丝屏蔽相邻铜丝间隙检测”及“检测指标”；`#dashboard`、`#monitor`、`#devices`、`#metrics`、`#recipes`、`#specs`、`#tasks`、`#connections`、`#history`、`#alarms`、`#analytics`、`#reports` 均仅展示 `HY-JX-01` / `铜丝屏蔽间隙`，`#detection?metric=by` 拦截提示“当前系统未启用该检测项目”，无“四项/搭盖率/不圆度/护套/双测径”文案及非启用指标采样记录泄露，无未捕获页面异常。
  - **4182 管理后台**：左侧菜单已隐藏“初始化配置”，访问 `#initialization` 自动回退至“系统设置与运行状态”，API 与 PostgreSQL 状态正常。
- **数据安全与边界说明**：
  - PostgreSQL 与 InfluxDB 原有表结构、迁移校验及全部历史数据完整保留（0 删除、0 覆盖）；模拟器（4196）与 `DEVICE` 鉴权写入链路未修改。
  - 当前状态为**自测通过待用户验收，未冻结**；真实硬件联调（HW）与 MES 对接不在本工作包验证范围。
