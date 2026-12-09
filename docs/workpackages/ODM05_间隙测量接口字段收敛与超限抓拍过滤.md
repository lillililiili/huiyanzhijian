# ODM05 间隙测量接口字段收敛、容错入库与仅超限抓拍过滤工作包

## 1. 背景与目标

对照《间隙测量数据接口文档》（`POST /sys/copperStrip/getGapRealTimeData`）及线缆在线视觉质检行业实践：
1. 设备接口仅输出实测间隙值 `buildWidth`，不返回合格/不合格判定结论，且机台本地附带的班组（如 `"admin"`）、客户名称（如 `"1"`）、电压等级/公差（常为 `null`）及相机寻边像素坐标（`x0~y2`、`horspace`）不适合直接外显至质检业务界面与正式报告。
2. 车间质检与异常倒盘复绕刚需字段——**米数位置（`seat`）**与**当时线速度（`coreSpeed`）**——此前在 `4181` 实时检测/回看表、超限图片弹窗、测量详情抽屉首屏及 CSV 导出中存在漏展。
3. 采集端原先对附属字段非空强校验存在“次要字段为空连坐作废正常 `buildWidth`”隐患，且图片同步未按平台判定限值过滤合格记录，若真机逐帧返回图片 URL 易撑满中心存储。

本工作包在不改动数据库历史表结构与存量测量哈希（零 DDL 迁移）的前提下，完成采集容错、仅超限抓拍拉取及前台刚需字段补齐。

## 2. 涉及模块与核心改动

1. **`M08` 浪潮 HTTP 采集适配层（`adapters/inspur/http/`）**：
   - [contract.cjs](../../adapters/inspur/http/contract.cjs)：解耦实测主标量与附属字段校验。只要采样时间与实测间隙值 `buildWidth`（搭盖率为 `buildPercent`）为合法有限数值，即使 `seat`、`coreSpeed`、`workTableTeam`、`customerNames`、`createTime`、`buildPicPath` 等附属字段为 `null` 或缺省，记录仍按 `VALID` 正常入库参与平台配方判定，缺失项仅记入 `raw.data.field_issues` 供排障备查（无米数时存 `position_m: null`，严禁补 `0`）。本期保持仅拉取 `dataType: "GAP"`，不拉取 `PITCH` 节距数据。
   - [image-sync.cjs](../../adapters/inspur/http/image-sync.cjs)、[collector.cjs](../../adapters/inspur/http/collector.cjs)、[auto-collector.cjs](../../adapters/inspur/http/auto-collector.cjs)：新增高精度字符串/大整数十进制阈值比对 `compareExactDecimal` 与 `isRecordRuleFailure`，关联当前任务冻结 `rule_snapshot`，**仅当有效测量值超出任务限值（`FAIL`）时才向设备端发起 HTTP 图片拉取并上传 `/api/v1/evidence`**；合格（`PASS`，含临界值如 `3.00 mm <= 3 mm`）及无效/未批准规则记录直接标记 `SKIPPED`（`PASS_RECORD_SKIPPED` / `NON_VALID_RECORD_SKIPPED`），零废图网络与磁盘开销。
2. **`M10` 业务前台 `4181`（`apps/web/src/live/`）**：
   - [detectionDisplay.ts](../../apps/web/src/live/detectionDisplay.ts)：新增 `extractMeasurementCoreSpeed`，从 `raw_payload` 的 `vendor_record_json` 安全解析非负有限 `coreSpeed` 并格式化为 `m/min`（最多保留 2 位有效小数并去尾零，缺省返回 `null`）。
   - [Measurements.tsx](../../apps/web/src/live/Measurements.tsx)：
     - `#detection` 实时检测/回看页测量表格新增 `米数位置` 列（`["采样时间", "米数位置", "接收时间", "值 / 单位", "有效性 / 判定", "操作"]`）；
     - `#detection` 打开“异常记录与图片”弹窗时不再传 `timeOnly` 隐藏米数，统一外显 `来源米数`；
     - “原始测量记录”右侧详情抽屉首屏元数据区补齐 `米数位置` 与 `当时线速度`（未上报统一显示 `未上报`），底层像素坐标与机台原始字段保持默认折叠在底部“技术详情（原始报文）”中；
     - `#history` 历史检测数据导出 CSV 在 `来源米数(m)` 旁新增 `当时线速度(m/min)` 列。
   - [AnomalyRecords.tsx](../../apps/web/src/live/AnomalyRecords.tsx)：`#alarms?tab=raw_fails`“超限测量记录”详情抽屉同步补齐 `米数位置` 与 `当时线速度`。

## 3. 验证结果与三级口径登记

- **自动化测试**：
  - `M08` 采集与图像同步测试（`tests/odm01/{contract,collector,auto-collector,image-sync,source}.test.cjs` + `tests/odm02/reliability.test.cjs`）：**35 项全部通过**（含附属字段全 `null` 不误杀有效间隙值、合格及临界 `3.0 mm` 零图片请求仅 `3.0001 mm` 超限拉图上传）。
  - `4181` 业务前台测试（`apps/web`）：**39 项领域测试 + 5 项组件测试 + 68 套 384 项 UI 测试（共 428 项）全部通过**。
- **生产构建**：`npm.cmd --prefix apps/web run build`（`tsc -b && vite build`）零错误通过。
- **真实浏览器核验（`http://127.0.0.1:4181` 接本机 `4192` 真实后端与 PostgreSQL 数据）**：
  - `1600×960` 与 `1280×800` 双视口实测任务 `202612020003`（`#detection`）、`#history` 及 `#alarms?tab=raw_fails`：
    - 实时/回看表格准确渲染 `米数位置`（`30 m`、`25 m` 等）；
    - 实时页、历史页、报警超限页三处详情抽屉均准确外显 `米数位置`（如 `25 m`、`1000 m`、`741.6 m`）与 `当时线速度`（如 `16.5 m/min`、`8.17 m/min`、`7.71 m/min`），原始报文默认折叠，单一关闭出口；
    - “异常记录与图片” `920px` 宽弹窗准确显示 `来源米数: 25 m`，无横向滚动条；
    - `#history` 筛选栏各下拉框/时间框/按钮严格 `37px` 等高、分级定宽（`164px` / `234px` / `236px`）；
    - 全程 Console Error `0`、Page Error `0`。
- **三级验收口径**：
  - **UI 模拟 / API 真实后端**：已验证通过（自测通过待用户验收，未冻结）。
  - **HW 真机**：待现场真机联调验证浪潮设备实际 HTTP 返回报文与图片静态路径（不将本地模拟与存量库验证记为 HW 真机验收通过）。
