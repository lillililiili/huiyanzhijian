# TASKNO01 任务单号驱动规格匹配、按任务单出报告与手工建单降级

2026-12-09。用户确认：现场设备接口 `lineId` 即客户任务单号；设备只回传任务单号与实测值，规格来自客户系统中的“任务单号 ↔ 规格”对应关系。

## 目标流程

1. 客户系统维护任务单号与规格 / 工单 / 盘号 / 计划长度，写入 `ext_read.incoming_dispatch_order`（同步账号，见 `provision-external-readonly.mjs`）。
2. 现场设备按任务单号检测；M08 自动采集器轮询设备，遇到新 `lineId` 调用 `odm-auto-bind`。
3. 平台按任务单号匹配规格并冻结规则，自动建工单 / 线缆 / 任务；匹配不上时不出合格判定。
4. 质量报告按任务单号出具。手工建单保留为兜底（客户系统未下发、补录、更正）。

## 改动

| 模块 | 文件 | 内容 |
|---|---|---|
| M02 | `apps/platform/modules/m02-tasks/odm-auto.ts` | 未查到派工或规格未匹配时：设备默认规格仅作结构占位，冻结 `UNAPPROVED` 规则（记录一律未判定），`context_snapshot.specification_pending` 记原因（`DISPATCH_NOT_FOUND` / `DISPATCH_SPEC_UNMATCHED`）。删除“按型号自动新建规格”和“自动启用已停用规格”（原为 M02 越界写 M01 表）；按电压/截面/芯数仅匹配唯一、已启用且适用当前工序的规格，多条命中不猜。匹配成功时按该规格选取适用配方。 |
| M02 | `apps/platform/modules/m02-tasks/reporting-api.ts` | 新增只读 `taskOrderReportContext`：经 `odm_order_binding` 汇总同一任务单号在各设备上的任务、盘、工单，附匹配规格和规格待确认任务。 |
| M06 | `report-scope.ts`、`periodic-reports.ts` | 新增报告类型 `TASK_ORDER`（任务单报，`line_id` 必填 1～128 字符、无控制字符），全周期统计，报告号前缀 `HY-TO-`，快照附 `task_order`。 |
| DB | `024_task_order_report_kind.sql` | 仅放宽 `m06.periodic_report.kind` 检查约束；历史报告不变。 |
| M10 | `reporting/ReportingPages.tsx`、`model.ts` | 报告类型新增“任务单报”（首个页签，默认仍为日报），输入任务单号查询；摘要区显示匹配规格和规格待确认任务数。 |
| M10 | `LivePages.tsx` | 任务详情“规格”在待确认时显示“规格待确认”，提示在“完善生产信息”中指定。 |
| M10 | `WorkOrders.tsx`、`ProductionPages.tsx`、`ServerLists.tsx` | “新建工单 / 新建检测任务 / 登记线缆”降为非主按钮“手工补录工单 / 手工补录任务 / 手工补录线缆”，副标题说明正常由任务单号自动建立。弹窗与后端接口不变。 |

## 验证（三级口径）

- **UI 模拟**：`apps/web` vitest 68 套 385 项（含新增任务单报告用例）、领域 39 项、组件 5 项通过；`npm run build` 通过。未做真实浏览器点击回读。
- **API 真实后端**：本地 PostgreSQL 16 全新库执行 001–024 迁移与 bootstrap 通过；`tests/backend/taskno01-task-order.test.ts`（需 `TASKNO01_DATABASE_URL`）用真实 `OdmAutoBinding` 与报告上下文验证三种情况：无派工 → 未批准规则 + 待确认；型号无匹配 → 待确认且规格数不变；显式规格码 → 冻结该规格适用配方且工单/盘号取自派工。旧实现下该用例失败（按默认规格冻结 TEST_ONLY 规则）。未启动 4192 完整服务做 HTTP 端到端。
- **HW 真机**：未验证。客户系统写入派工表的方式与频率仍待确认（风险 T05）；自动采集器尚未纳入 docker 常驻部署。

自测通过待用户验收，未冻结。

## 遗留

- 规格待确认的任务在“完善生产信息”改规格后，冻结规则不会自动改为新规格配方（历史快照不可变原则）；需另定“更正后重新冻结/重新判定”的规则。
- A4 报告 PDF 页面尚未单独排版任务单匹配规格信息（标题与范围标签已含任务单号）。
