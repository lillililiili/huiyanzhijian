# SIMWB02 · 修复数据模拟器新增客户任务单「自动生成」点击无响应

- **会话类型**：会话 B（缺陷修复）
- **状态**：已落盘本机 `4196`，自测通过待用户验收，未冻结
- **日期**：2026-12-13
- **涉及范围**：独立数据模拟器前端（`tools/simulator/web/`），不触碰 `M00–M10` 后端业务模块与数据库（零 SQL 迁移）

---

## 一、问题现象与根因定位

1. **现象复现**：
   - 在 `http://127.0.0.1:4196` 点击「`+ 新增模拟客户单`」打开弹窗（`#wb-order-dialog`），点击「客户任务单号」右侧的「`自动生成`」按钮（`#wb-gen-line-id`）时，界面任何输入项均不发生变化。
2. **根因分析**：
   - **无状态重复生成同一单号**：`openOrderDialog(null)` 打开弹窗时已调用 `makeMockLineId()` 预填首个可用单号（如 `SIM-RW-20261214-04`）；点击「自动生成」时再次无参调用 `makeMockLineId()`，既未感知输入框当前值，也未递增偏移量，每次均返回与输入框完全相同的字符串，导致视觉与数值零变化。此外原实现未纳入 `unbound_auto_tasks` 已占用单号，且盘号固定写死 `P-01`。
   - **HTML `<label>` 嵌套双控件冲突**：[index.html](../../tools/simulator/web/index.html) 原先将 `<input id="wb-form-line-id">` 与 `<button id="wb-gen-line-id">` 一并包裹在同一个无 `for` 属性的 `<label>` 内，违反 HTML5 `<label>` 单一受控元素规范并存在标签默认激活抢焦点隐患。

---

## 二、修复内容

1. **单号递增生成与字段同步（[workbench.js](../../tools/simulator/web/workbench.js)）**：
   - `makeMockLineId(afterLineId)` 合并 `wbDispatch.orders` 与 `wbDispatch.unbound_auto_tasks` 已占用单号集合（大小写无关），并跳过保留示例号 `-99`。
   - 当输入框已有当日 `SIM-RW-YYYYMMDD-NN` 单号时，每次点击「自动生成」自动向后递增至下一个未占用序号（如 `04 → 05 → 06 → 07`，`98 → 100`）；当输入框被清空或改为非标准文本时，点击「自动生成」恢复为当日首个可用基准单号。
   - 新增 `applyGeneratedOrderFields`：默认模板格式的「关联工单号」（`WO-RW-YYYYMMDD-NN`）与「盘号」（`P-NN`）随新单号同步递增更新，同时保留用户手工填写的自定义工单号或盘号不被覆盖；点击后自动清空残留校验报错提示并触发输入框高亮闪烁反馈。
2. **表单标签语义解耦与等高对齐（[index.html](../../tools/simulator/web/index.html)、[style.css](../../tools/simulator/web/style.css)）**：
   - 将包裹输入框与按钮的外层 `<label>` 拆分为 `.wb-field` 容器 + 显式 `<label for="wb-form-line-id">`，使 `#wb-gen-line-id` 彻底脱离 `<label>` 嵌套。
   - 锁定 `.wb-input-with-btn input` 与 `button` 同为 `40px` 等高对齐，补充 `.wb-gen-flash` 边框与底色高亮过渡反馈。
3. **回归测试（[sim-wb02-autogen-line-id.test.mjs](../../tests/simulator/sim-wb02-autogen-line-id.test.mjs)）**：
   - 基于 JSDOM 加载真实 `tools/simulator/web/index.html` 与 `workbench.js`，覆盖 `<label>` 解耦断言、弹窗初始避让 `orders` + `unbound_auto_tasks`、连续点击递增、跳过 `-99`、自定义工单/盘号保留及清空后恢复基准号。

---

## 三、验证证据与三级口径登记

| 验证层级 | 验证结果与边界说明 |
| --- | --- |
| **UI 模拟** | `node --check tools/simulator/web/*.js` 全部 `0` 错误；`npm.cmd --prefix tools/simulator run build` `0` 错误；模拟器自动化测试套件 **31 / 31 全部通过**（含新增 `sim-wb02-autogen-line-id.test.mjs` 2 项先红后绿验证与 `sim-wb01-workbench.test.mjs` 全链路回归）。真实浏览器在 `1600×960` 与 `1280×800` 双视口实测点击「自动生成」连续递增（`04 → 05 → 06 → 07`）与清空恢复，`#wb-form-line-id`、`#wb-gen-line-id`、`#wb-form-wo` 顶边坐标差 `0.00px`、高度同为 `40px`，Console Error `0`、Page Error `0`。 |
| **API 真实后端** | 本机 `4196` 模拟器实时连通 `4192` 平台 `/api/v1/simulator/dispatch-orders` 读取 11 条真实模拟派工单与 `next_suggested_line_id` 完成端到端联动回读；本轮无后端接口或数据库表变更。 |
| **HW 真机** | 本轮为独立模拟器前端交互修复，未连接现场检测真机及客户 ERP/MES，不记作真机或 MES 验收通过。 |
| **当前冻结状态** | **自测通过待用户验收，未冻结** |
