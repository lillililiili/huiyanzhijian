# Phase 0：测试环境、角色账号与主数据准备基线记录（2026-11-27）

## 1. 环境与构建基线（`TC-ENV-01` ~ `TC-ENV-05`）

| 检查编号 | 检查对象 | 实测结果 | 备注与已知边界定性 |
| :--- | :--- | :--- | :--- |
| `TC-ENV-01` | Git 基线与数据备份 | **通过** | 分支 `docs/project-definition`，提交 `7303d463873fc518d0ae821ae98b76655e214c92`；模拟器 SQLite 已备份至 `backup/`；全程只读数据库连接强制开启 `SET default_transaction_read_only = on` |
| `TC-ENV-02` | 平台 API 与双库就绪 | **通过（含已知缺口核实）** | `GET /api/v1/health/live` = `200 (alive=true)`；`GET /api/v1/health/ready` = `200`，`database="UP"`、`ovality_timeseries="UP"`、`analysis_worker.healthy=true`（`capabilities="health-only"`）。<br>**发现点记录**：① 复现已知缺口 `D22`（`not_implemented` 静态数组仍含 `"reports"`、`"MES"`）；② **新发现诊断误报缺陷 `INFRA-001`**：当 PostgreSQL 容器未启动导致 `ECONNREFUSED` 时，启动探针 `database-readiness` 捕获连接异常却记录错误码 `DATABASE_SCHEMA_NOT_READY (object: m04.measurement_raw)`，误导运维以为表结构缺失而非数据库未连通 |
| `TC-ENV-03` | 三端门户在线与 Cookie | **通过** | `http://127.0.0.1:4181` = `200`；`http://127.0.0.1:4182` = `200`；`http://127.0.0.1:4196/health` = `200 (ready=true, auto_capture=false)`；`hy_session`（`HttpOnly, SameSite=Strict, 8h`）与 `sim_session`（`8h`）校验正常 |
| `TC-ENV-04` | `4198` Go 边缘终端状态 | **环境阻塞（符合 `D02`）** | `127.0.0.1:4198` 未部署连接本中心的 Go 边缘二进制（且 `backend.env` 未配置 `OVALITY_EDGE_TOKEN`），因此“双测径经 Go 边缘实时写入新采样点”单列为**环境阻塞**；双测径配对任务生成、边缘令牌 `403 EDGE_REQUIRED` 防绕过拦截、`4182` 间距配置及库内既有双测径/护套历史数据对账均正常纳入测试 |
| `TC-ENV-05` | 浪潮整机 HTTP 适配器 | **通过** | [contract.cjs](file:///E:/huiyanzhijian/adapters/inspur/http/contract.cjs) 与 `4196` 模拟厂家接口连通就绪 |

---

## 2. 工厂、角色与隔离测试账号矩阵（`TC-ENV-06` ~ `TC-ENV-07`）

- **工厂主数据现状（诚实登记缺前置数据，严禁手工插库伪造）**：当前 PostgreSQL `m01.factory` 仅预置 1 个工厂 `factory-local`（`本地联调工厂`，`Asia/Shanghai`）。因此：
  - 向不存在或未管辖工厂授权（`POST /api/v1/admin/users` 传 `factory-other-unmanaged`）实测返回 `403 ACCESS_DENIED`；
  - 切换至未授权工厂（`POST /api/v1/auth/factory`）实测返回 `403 ACCESS_DENIED`；
  - “两个真实已启用工厂之间的 UI 切换与 `F1=viewer + F2=quality` 双厂实操”因库内未预置第二工厂，如实登记为 **缺少第二工厂种子数据（未违规直写 `m01.factory`）**。
- **已通过 `4182` 管理接口创建的测试专属隔离账号**：
  - `qa-planner`（`factory-local` 角色 `quality` / 操作员，`ACTIVE`）：登录 `200`
  - `qa-inspector`（`factory-local` 角色 `quality` / 操作员，`ACTIVE`）：登录 `200`
  - `qa-viewer`（`factory-local` 角色 `viewer` / 只读，`ACTIVE`）：登录 `200`
  - `qa-disabled`（`factory-local` 角色 `viewer`，`DISABLED`）：登录实测返回 `401 AUTH_REQUIRED`（验证 `SC01` 停用拦截通过）

---

## 3. 测试专用规格与配方基线（`TC-ENV-08`）

原有 `SP035-400` 等历史数据保持零修改，新增测试专用主数据：
- **规格**：`QA-SPEC-110`（全工序启用）、`QA-SPEC-35-DG`（仅启用搭盖率）、`QA-SPEC-NO-HT`（启用双测径但故意不绑护套配方）
- **配方**：`QA-RCP-DG`（`≥ 10%`）、`QA-RCP-DG-RNG`（闭区间 `[10%, 25%]`）、`QA-RCP-JX`（`≤ 3.0 mm`）、`QA-RCP-BY`（`≤ 8.0%`）、`QA-RCP-HT-110`（标称 `3.00 mm` → `≥ 2.85 mm`）
