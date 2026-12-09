# NUM01 全系统数字显示与计量精度统一整改工作包

## 1. 背景与计量规范依据

原系统中 PostgreSQL `NUMERIC(24,10)`、`NUMERIC(10,3)`、`NUMERIC(16,4)` 及聚合查询 `AVG()` 的十进制字符串在多处页面直接原样渲染，导致“异常记录与图片”弹窗及历史/报表/后台审计中出现 `3.1000000000 mm`、`110.000 kV`、19 位循环均值及超限 `> 0` 时合格率被四舍五入为 `100.00%` 等问题。

参照同类型在线工业测量与 QMS 系统（SIKORA / ISRA VISION / Hikrobot VM / Hexagon Q-DAS）及 ISO 80000-1 有效数字规范，确立全系统分层数字显示契约（**先全精度十进制判定，后格式化展示**，绝不篡改底层存储与合格/超限结论）：

1. **规格公称值、冻结限值与配置参数（`formatNominal`）**：去除全部无意义垫位尾零（如 `3.0000` → `3 mm`，`110.000` → `110 kV`）。
2. **现场实测值、极值与偏差（`formatMeasured`）**：`mm` 与 `%` 最少保留 **2 位有效小数**（如 `3.1000000000` → `3.10 mm`，视觉体现 `0.01 mm` 分辨率），真实深位有效小数（如 `3.125`、临界微差 `3.0000000001`）最多保留至 4 位且不在等于限值时伪装合格；仅当实际存在被截断的非零深位小数时提供悬停 `title` 原值提示。
3. **统计均值（`formatStatMean`）**：消除 SQL `AVG()` 产生的 16–20 位尾数，按 `minDecimals + 1`（常规最多 3 位小数）纯十进制四舍五入并截除冗余尾零，后端 `reporting-api.ts` 同步 `ROUND(AVG(value), 10)`。
4. **计米位置与长度（`formatMeter`）**：去除垫位尾零、最多保留 2 位小数并统一补齐单位 `m`。
5. **QMS 合格率边界防虚报（`clampPassRateNumber` / `formatPassRate`）**：当 `failed > 0` 且四舍五入达 `100.00%` 时封顶展示 `99.99%`；当 `passed > 0` 且四舍五入为 `0.00%` 时保底展示 `0.01%`；已归档历史报告保留冻结快照原值不重算。
6. **管理后台审计与日志（`4182`）**：按显式数值字段白名单格式化规格/任务/配方变更值并补齐单位（保留固件版本号等字符串如 `"1.10"` 原貌），非 HTTP 内部运行事件显示 `内部事件`（不再误标 `耗时 0 ms`），补齐 `TASK_PRODUCTION_INFO_UPDATED`、`ODM_ORDER_AUTO_BOUND` 等审计动作与关联字段中文映射。

## 2. 涉及模块与修改范围

- **`M10` 业务前台（`apps/web/`）**：
  - 新增纯十进制字符串工具 `apps/web/src/shared/numericFormat.ts`
  - 更新 `apps/web/src/shared/api.ts`、`apps/web/src/live/detectionDisplay.ts`、`DefectRecordGraphic.tsx`、`DefectExamples.tsx`、`detectionTrend.ts`、`ProductionPages.tsx`、`TaskSamples.tsx`、`CableTrace.tsx`、`OperationsPages.tsx`、`RecipesPage.tsx`、`Measurements.tsx`、`SheathResult.tsx`、`SheathDetection.tsx`、`AnomalyRecords.tsx`、`AnalyticsCharts.tsx`、`ReportsLivePage.tsx`、`ReportSummaryVisuals.tsx`、`reporting/model.ts`、`reporting/render.ts`
- **`M10` 管理后台（`apps/admin-web/`）**：
  - 更新 `apps/admin-web/src/AdminPages.tsx`、`LogDetail.tsx`、`adminLabels.tsx`
- **`M04 / M05 / M06` 平台后端（`apps/platform/`）**：
  - `apps/platform/modules/m04-measurements/reporting-api.ts`（均值 `ROUND(AVG(value), 10)`）
  - `apps/platform/modules/m05-alarms/service.ts`（报警聚类 `peak_value` / `start_position_m` / `end_position_m` 改用 `Decimal` 精确十进制防二进制浮点误差）
  - `apps/platform/modules/m06-quality/service.ts`（新生成质量报告快照合格率边界防 `100.00%` 虚报）

## 3. 验证结果与三级口径状态

- **自动化测试与构建**：
  - `apps/web`：39 项领域 + 5 项组件 + 383 项 UI 测试（含新增 `num01PrecisionAudit.test.tsx`）全部通过，`tsc -b && vite build` 零错误。
  - `apps/admin-web`：19 项测试（含审计字段与日志耗时回归）全部通过，`tsc --noEmit && vite build` 零错误。
  - `apps/platform`：`m05-alarms.test.ts` 与 `tsc` 构建全部通过。
- **真实浏览器核验（`4181` & `4182`）**：
  - `1600×960` 与 `1280×800` 双视口核验 `#tasks`、异常记录弹窗、`#history`、`#reports`、`4182/#audit` 及运行日志页，确认零 10 位尾零、零英文裸枚举、`console.error = 0`、`pageerror = 0`。
- **三级验收口径**：
  - **UI 模拟 / API 真实后端**：已验证通过。
  - **HW 真机 / MES**：不涉及硬件协议改动；自测通过待用户验收，未冻结。
