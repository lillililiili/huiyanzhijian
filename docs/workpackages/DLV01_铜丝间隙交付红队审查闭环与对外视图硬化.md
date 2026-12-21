# DLV01 · 铜丝屏蔽间隙交付红队审查闭环、对外只读视图硬化与四端重启（2026-12-20）

## 1. 背景与目标范围

围绕铜丝屏蔽间隙视觉检测一体机（`WIRE_GAP` / `WIE-TS-3220`）进场及中心管控平台部署至客户机房服务器（含客户 Ecode / MES 只读采数、A4 质量报告、检测明细导出与局域网 HTTP 访问），对红队双模型联合审计（Antigravity + Codex `gpt-6.3-astra / ultra`）识别的全部交付风险项完成代码闭环、追加 `031` 只增数据库迁移、同步更新客户数据库点位说明表 Excel，并完成本机四端重新构建、迁移升级与常驻重启核验。

- **涉及模块**：`M02`（规格来源打标）、`M04`（测量明细 `limit_upper` 投影、人工补录防线、报告全精度极值判定聚合）、`M08`（字符串小数兼容、慢时钟原子补偿与跨页闭合秒重试）、`M10`（局域网 HTTP `safeRandomUUID`、超 50 张报警图游标翻页、CSV 标准上限列、A4 报告设备中文名与动态 `processWidth` 一致性）、对外只读契约 `ext_read`（`031_ext_read_wire_gap_hardening.sql` + `provision-external-readonly.mjs`）。
- **历史迁移零改动**：`001`–`030` 历史 SQL 文件未做任何修改，仅新增 `031_ext_read_wire_gap_hardening.sql`。

---

## 2. 核心修复清单

1. **对外只读视图硬化（`031_ext_read_wire_gap_hardening.sql`）**：
   - `ext_read.v_wire_gap_measurements`（保持前 26 列原名原型兼容，末尾追加 `task_id`、`round_no`、`has_archived_image`、`alarm_conclusion_cn` 共 30 列）与 `ext_read.v_wire_gap_tasks`（末尾追加 `round_no`、`false_alarm_samples` 共 28 列）。
   - 未绑定派工单且未经人工确认规格的现场自动任务（`PLACEHOLDER_UNSPECIFIED`），5 个规格列诚实输出 `NULL`（消除默认占位规格 `SP110-800` 对外泄漏）。
   - 默认仅暴露真实设备采集（`REAL`）的有效样本（`EFFECTIVE`），自动剔除模拟测试数据、已作废/不计入报告轮次（`report_excluded = true`）及已取消任务。
   - `image_url` 仅在中心已归档保存证据图（`m04.evidence_file` 同环境 `AVAILABLE`）时输出 `/api/v1/measurements/<record_id>/image`，消除工控机本地 `E:\pic\...` 死路径。
2. **只读账号最小权限脚本硬化（`apps/platform/scripts/provision-external-readonly.mjs`）**：
   - 强制校验 `031_ext_read_wire_gap_hardening.sql` 已应用且视图列结构为 `30 / 28` 列，拒绝在旧 `022` 视图上误发凭据。
   - `hy_external_reader` 锁定 `default_transaction_read_only = on`，撤销 `ext_read.incoming_dispatch_order` 与全部内部 schema 权限；默认输出单账号纯只读 JSON，未显式传入 `--with-dispatch-sync` 时自动禁用历史遗留 `hy_external_dispatch` 登录权限。
3. **M08 采集器字符串小数兼容与慢时钟防漏（`adapters/inspur/http/`）**：
   - `contract.cjs` 与 `auto-collector.cjs`（含计米状态机 `seat` / `coreSpeed`）统一通过 `coerceFiniteNumber` + `decimalLexeme` 兼容字符串型小数，并限制指数范围防异常内存分配。
   - 默认 `overlapMs` 提升至 `120000`（120 秒）；`REAL` 模式下动态跟踪设备慢时钟偏移 `vendor_slow_skew_ms`（上限 1 小时，超 1 小时显式报 `VENDOR_CLOCK_SKEW_TOO_LARGE` 阻断盲目推进），偏移量与 `watermark_ms` 在同一 SQLite 事务内原子提交，跨页计数变化时自动退回设备闭合秒重试一次。
4. **前端局域网 HTTP 兼容、报警大图翻页、CSV 与 A4 报告一致性（`M10` + `M04`）**：
   - 新增 `apps/web/src/shared/uuid.ts`（`safeRandomUUID()`），全量替换 `apps/web` 内 7 处裸 `crypto.randomUUID()`，保障客户内网 `http://<服务器IP>:4181` 非 HTTPS 环境下写操作与报告生成不崩溃。
   - 修复 `AnomalyRecords.tsx` 超 50 张抓拍图翻页参数（`after_id` -> 签名 `cursor`）及重试错误态清理。
   - 测量列表接口投影逐条判定冻结上限 `limit_upper`；CSV 导出新增第 9 列 `"标准间隙上限(mm)"`（共 15 列），导出文件名改用可读任务单号。
   - A4 质量报告任务表展示 `设备中文名（设备编号）`；后端 `reporting-api.ts` 按完整 `NUMERIC` 精度计算 `min_is_failed / max_is_failed` 并在曲线抽样中保留动态 `processWidth` 跳变点与超限极值点，消除动态标准提高后的合格极值误标红。
5. **人工补录安全防线（`apps/platform/modules/m04-measurements/import.ts`）**：
   - 拦截空字符串转 `0`、拦截跨单位未换算输入、拒绝在 `DEVICE_PROCESS_WIDTH` 动态标准任务上盲目手工补录，全程按十进制原串校验与判定，并走 `M00` `identity.audit` 公开接口记录审计。
6. **客户交付文档同步**：
   - 更新 `慧眼智检_项目文档汇总/04_接口契约与数据库点位表/客户交付_数据库点位说明表/慧眼智检_铜丝屏蔽间隙数据库点位说明表.xlsx` 全部 4 张工作表（30/28 列契约、两套幂等同步 SQL 与 10 列派工单表真实 DDL）。

---

## 3. 验证证据与三级口径登记

- **UI 模拟 / 自动化单测**：
  - `M08` 采集器单测 `52 / 52` 通过（含字符串小数判定、15 秒慢时钟连续 12 轮 2 秒轮询 `0` 漏点）。
  - `apps/web` 领域 39 项 + 组件 5 项 + `dlv01DeliveryHardening` / `liveHistory` / `alm04SimpleShopfloorClosure` 30 项 Vitest 全通过。
  - `tools/simulator`、`apps/platform`、`apps/web`、`apps/admin-web` 四端生产构建 `0` 错误。
  - Codex（`gpt-6.3-astra / ultra`，thread `01a29225`）独立红队 Code Review 识别的 `P1` 项已逐条修复并复测通过。
- **API 真实后端 + PostgreSQL 16 + 真实浏览器**：
  - 隔离 PostgreSQL 16 实库跑通 `001`–`031` 全量迁移、`provision-external-readonly.mjs` 最小权限校验与 `MeasurementImportService` 实库回归（`dlv01-ext-read-hardening.test.ts` 通过）。
  - 本机运行库 `huiyan_b1_local_7303d46` 备份快照后应用 `030` + `031` 迁移（`pending=[]`），完成 `hy_external_reader` 硬化授权，16 路并发查询 `ext_read`（`85 ms`）与 `4192` 核心接口（`16/16 HTTP 200`，`143 ms`，`0` 个 `5xx`）全部通过。
  - 常驻重启 `4192`、`4181`、`4182`、`4196` 后，内置真实浏览器双视口（`1600×960` / `1280×800`）逐页核验监控、历史筛选（控件严格 `37px` 等高对齐）与 15 列 CSV 下载、报警看图抽屉、11 页 A4 质量报告预览、管理后台及车间演练台，**Console Error = `0`、Page Error = `0`**。
- **HW 真机 / 客户生产 Ecode & MES**：
  - **未验证**（待现场浪潮 `WIE-TS-3220` 物理真机到货及客户机房 `ecode 服务器` 实网联调后单独登记）。
- **当前状态**：**自测通过，待用户验收，未冻结。**
