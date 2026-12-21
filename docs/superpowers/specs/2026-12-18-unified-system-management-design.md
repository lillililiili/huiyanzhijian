# 管理后台与业务前台统一合并设计规格说明（系统管理大模块）

- **日期**：2026-12-18
- **状态**：已获用户确认方案 A，待规格审阅后进入实施计划
- **会话类型**：前端单应用整合工作包（零后端 API 变更、零数据库 DDL 迁移）
- **涉及模块**：`M10`（前端壳与主导航装配）、`M00`（前端身份权限、审计、日志与系统设置视图消费公开接口）、`M09`（边缘双测径初始化配置面板消费公开接口）

---

## 1. 背景与目标

当前系统前端拆分为两个独立站点：
- `4181` 业务前台（`apps/web/`）：承载综合监控、检测中心、检测任务、历史数据、报警事件、统计与质量报告、设备与接口，并在侧栏底部通过外链 `管理后台` 跨端口跳往 `4182`；访问 `#users`、`#audit`、`#settings` 时由 `AdminRedirect` 强制跳离 `4181`。
- `4182` 管理后台（`apps/admin-web/`）：直接跨目录复用 `apps/web/src/` 的 `AppShell`、`LoginPage`、UI 组件与 `ApiClient`，承载用户角色与权限、操作审计、运行日志（含数据接收记录）、初始化配置与系统设置。

本次合并目标：
1. **单入口单会话**：将原管理后台全部页面收口合入 `4181` 统一前端应用（`apps/web/`），消除跨端口跳转、重复加载与双站点割裂感。
2. **一级折叠分组 `系统管理`**：左侧导航移除原“管理后台”外链，替换为与“设备与接口”同级的可展开大模块 **`系统管理`**，展开后展示各管理子模块。
3. **按账号权限与指标范围动态过滤子菜单**：管理员看到全部授权子项；普通质检员/只读账号仅看到自身有权限的子项（如“系统设置”用于修改个人表格密度与每页条数），不暴露无权访问的管理菜单。
4. **保持独立 Docker 构建与旧书签兼容**：`apps/web` 单包内自包含编译（兼容 `docker/Dockerfile` 仅复制 `apps/web/` 的构建边界），原 `4182`（`apps/admin-web/`）转为轻量兼容层，携带 `#hash` 自动跳转至 `4181` 对应页面并保留重导出供既有单测验证。

---

## 2. 导航结构与权限过滤设计

### 2.1 左侧主导航层级（业务运行态 `application="business"`）

在 `apps/web/src/app/nav.ts` 与 `apps/web/src/app/shell/AppShell.tsx` 中，保留离线原型模式（`!application`）导航不变；正式运行态（`application="business"`）将 `key: "system"`（图标 `settings`，标题 **`系统管理`**）按标准可折叠导航组渲染，不再特殊拦截为外链。

`系统管理` 子菜单项与可见条件按顺序定义如下：

| 子菜单名称 | 路由（Hash） | 显示条件（权限与 `CFG01` 指标范围） | 对应页面组件 |
| :--- | :--- | :--- | :--- |
| **用户角色与权限** | `users` | `permissions.includes("users:manage")` | `AdminUsers` |
| **操作审计** | `audit` | `permissions.includes("audit:read")` | `AdminEvents`（`audits` 模式） |
| **运行日志** | `audit?view=logs` | `permissions.includes("logs:read")` | `AdminEvents`（含“系统运行日志”与“数据接收记录”双页签，兼容 `audit?view=diagnostics`） |
| **初始化配置** | `initialization` | `isDualGaugeEnabled() && permissions.includes("settings:write")` | `EdgeSyncSettings` |
| **系统设置** | `settings` | `permissions.includes("data:read") \|\| permissions.includes("settings:write")` | `AdminSettings` |

> **兜底与空分组隐藏规则**：
> - 若会话对象未携带 `permissions` 数组（如纯组件级测试传入最小 `SessionUser`），按 `session.role === "admin"` 回退展示完整子项（受 `isDualGaugeEnabled()` 约束），其余角色回退展示 `[["settings", "系统设置"]]`。
> - 若某极端受限账号过滤后子项为空（`items.length === 0`），自动隐藏整个 `系统管理` 一级分组，不渲染空折叠壳。

### 2.2 分组自动展开与子项精确高亮

1. **自动展开**：当路由为 `users`、`audit`、`initialization`、`settings` 时，`groupsForRoute(route)` 自动将 `"system"` 加入展开集合，`groupActive(group, current)` 返回 `true`（父级按钮应用 `nav-item group-open` 样式）。
2. **同路由双入口精确高亮**：`businessSubActive(itemRoute, current, params)` 对 `current === "audit"` 按 `adminEventMode(params)` 区分：
   - `adminEventMode(params) === "audits"`（如 `#audit`、`#audit?request_id=...`）→ 仅高亮 **`操作审计`**；
   - `adminEventMode(params)` 为 `"logs"` 或 `"diagnostics"`（如 `#audit?view=logs`、`#audit?view=diagnostics&request_id=...`）→ 仅高亮 **`运行日志`**。
3. **面包屑与窗口标题**：
   - `#users` → `慧眼智检 / 用户角色与权限`
   - `#audit` → `慧眼智检 / 操作审计`
   - `#audit?view=logs` 及 `#audit?view=diagnostics` → `慧眼智检 / 运行日志`
   - `#initialization` → `慧眼智检 / 初始化配置`
   - `#settings` → `慧眼智检 / 系统设置与运行状态`

---

## 3. 组件收口与路由状态衔接

### 3.1 源码目录收口

将原 `apps/admin-web/src/` 下的后台业务视图迁入 `apps/web/src/live/admin/`，调整相对导入路径为 `apps/web/src/` 内部路径：
- `apps/web/src/live/admin/AdminPages.tsx`（导出 `AdminUsers`、`AdminSettings`、`AdminEvents`）
- `apps/web/src/live/admin/LogDetail.tsx`（导出 `LogDialog`）
- `apps/web/src/live/admin/EdgeSyncSettings.tsx`（导出 `EdgeSyncSettings`）
- `apps/web/src/live/admin/adminLabels.tsx`（中文枚举字典、`<ShortIdCopy />`、`AdminReadDialog` 等）
- `apps/web/src/live/admin/logs.css`（960px 只读宽弹窗、双页签、高级筛选栏样式）

### 3.2 `LiveApp` 与 `LivePages` 原生挂载

1. **`LiveApp.tsx`**：
   - 删除 `if (['users','audit','settings'].includes(parsed.route)) return <AdminRedirect .../>;` 强跳逻辑；未登录直接访问 `#users`、`#audit?view=logs`、`#settings` 等深链时，留在 `4181` 展示统一登录页，登录成功后按 `target.current` 自动直达原目标深链。
   - 在 `listOnly` 轻量路由数组中加入 `"initialization"`，确保访问全部系统管理子页时仅拉取轻量基础目录/设备心跳/健康状态，不拉取全量 `spools` 与 `work-orders`。
   - 角色徽标判定统一为 `user.permissions.includes("users:manage") || user.permissions.includes("audit:read") ? "admin" : user.permissions.includes("task:write") ? "quality" : "viewer"`。
   - `AdminSettings` 保存平台设置或个人偏好触发 `window.dispatchEvent(new Event('huiyan-settings-changed'))` 时，`LiveApp` 已监听该事件递增 `settingsTick`，左侧平台标题、底栏机构名及 `AdminPreferences`（分页条数、紧凑/舒适表格密度）即时热更新。
2. **`LivePages.tsx`**：
   - 删除 `AdminRedirect` 分支及 `pending` 字典中“请在管理后台维护…”残留提示文案。
   - 新增路由分发：
     - `route === "users"` → `<AdminUsers api={api} commands={commands} user={user} params={params} />`
     - `route === "audit"` → `<AdminEvents api={api} commands={commands} user={user} params={params} />`
     - `route === "initialization"` → 若 `isDualGaugeEnabled()` 为真则渲染 `<><PageTitle title="初始化配置" subtitle="保存后自动推送到边缘设备" /><EdgeSyncSettings api={api} commands={commands} user={user} /></>`；若单指标 `WIRE_GAP` 模式下未启用双测径，则回退渲染 `<AdminSettings ... />` 并同步路由至 `#settings`（与 `CFG01` 既有行为一致）。
     - `route === "settings"` → `<AdminSettings api={api} commands={commands} user={user} params={params} />`

### 3.3 后台轮询与 UI 红线加固

- `EdgeSyncSettings.tsx` 原 `setInterval(..., 10000)` 替换为 `startVisiblePolling(() => setTick(v => v + 1), 10000)`，浏览器标签页隐藏时自动暂停轮询，符合 `AGENTS.md` 第 3 条按需轮询红线。
- 保持 `UI08`–`UI12` 与 `LOG03` 全部 B2B 交付标准不变：筛选控件 `37px` 等高分级定宽（每页条数 `88px`、状态枚举 `164px`、长下拉 `236px`、日期时间 `214–234px`）、960px 只读宽弹窗单一关闭出口、零裸英文枚举、`<ShortIdCopy />` 短码复制与北京时间展示。

---

## 4. 原 `4182`（`apps/admin-web`）兼容与收敛策略

1. **薄重导出层**：`apps/admin-web/src/AdminPages.tsx`、`LogDetail.tsx`、`EdgeSyncSettings.tsx`、`adminLabels.tsx` 改为从 `../../web/src/live/admin/*` 重导出，消除双份代码维护。
2. **旧端口自动跳转**：`apps/admin-web/src/AdminApp.tsx` 简化为统一入口跳转组件——读取当前 `window.location.hash`（无 hash 时默认 `#settings`），通过 `applicationUrl('business', routeWithQuery)` 自动执行 `window.location.replace(href)` 并渲染简洁中文提示与直达链接（`管理功能已合并至统一平台，正在跳转…`），保证历史书签或仍在运行的 `4182` 容器无缝落入 `4181` 对应子模块。
3. **共享辅助清理**：`apps/web/src/shared/AdminRedirect.tsx` 不再由 `4181` 调用；检查无外部依赖后移除或标记废弃，更新 `applicationLinks.ts` 相关测试。

---

## 5. 允许修改路径清单

- `apps/web/src/domain/types.ts`（`SessionUser` 补充可选 `permissions?: string[]`）
- `apps/web/src/app/nav.ts`
- `apps/web/src/app/hashRoute.ts`
- `apps/web/src/app/shell/AppShell.tsx`
- `apps/web/src/live/LiveApp.tsx`
- `apps/web/src/live/LivePages.tsx`
- `apps/web/src/live/admin/AdminPages.tsx`（自 `apps/admin-web/src/` 迁入）
- `apps/web/src/live/admin/LogDetail.tsx`（自 `apps/admin-web/src/` 迁入）
- `apps/web/src/live/admin/EdgeSyncSettings.tsx`（自 `apps/admin-web/src/` 迁入并改用 `startVisiblePolling`）
- `apps/web/src/live/admin/adminLabels.tsx`（自 `apps/admin-web/src/` 迁入）
- `apps/web/src/live/admin/logs.css`（自 `apps/admin-web/src/` 迁入）
- `apps/web/src/shared/AdminRedirect.tsx`（移除旧 `4181 -> 4182` 跳转组件）
- `apps/web/src/app/*.test.ts(x)`（更新 `adminRedirect.test.tsx`、`cfg01MetricScope.test.tsx`，迁入并新增 `系统管理` 导航权限、日志双页签及可读性回归测试）
- `apps/admin-web/src/AdminApp.tsx`、`AdminPages.tsx`、`LogDetail.tsx`、`EdgeSyncSettings.tsx`、`adminLabels.tsx` 及对应 `*.test.tsx`（改为重导出 + `4182 -> 4181` 跳转回归测试）
- `docs/12_页面开发与测试台账.md`、`docs/WORKPACKAGE_HISTORY.md`、`docs/workpackages/UI17_管理后台合入统一平台系统管理模块.md`

**严禁触碰路径**：`apps/platform/**`、`infra/databases/**`、`adapters/**`、`tools/simulator/**`、以及工作区中其他未提交的无关文件。

---

## 6. 验证计划

1. **自动化单元与集成测试**：
   - `apps/web`：`npm test`（`test:domain` + `test:components` + `test:ui` 全量通过），新增覆盖：
     - 管理员账号展开 `系统管理` 显示 `用户角色与权限 / 操作审计 / 运行日志 / 系统设置`（`ALL` 模式下增加 `初始化配置`，`WIRE_GAP` 模式下隐藏 `初始化配置` 且 `#initialization` 自动回退 `#settings`）；
     - 普通账号（仅 `data:read` / `task:write`）展开 `系统管理` 仅显示 `系统设置`，隐藏无权限菜单；直接手输 `#users` / `#audit` 显示明确中文无权限提示且不发越权请求；
     - `#audit`、`#audit?view=logs`、`#audit?view=diagnostics` 侧栏子菜单高亮、面包屑、双页签切换与筛选重置保持不串页；
     - 未登录访问 `#audit?view=logs&request_id=req-1` 先展示登录表单，登录后直达原深链。
   - `apps/admin-web`：`npm test` 全量通过（验证组件重导出兼容与 `4182 -> 4181` 携带 hash 跳转）。
2. **双端生产构建**：
   - `apps/web`：`npm run build`（`tsc -b && vite build` 零错误）
   - `apps/admin-web`：`npm run build`（`tsc --noEmit && vite build` 零错误）
3. **真实浏览器视觉与几何闭环（必过）**：
   - 在 `1600×960` 与 `1280×800` 双视口打开真实浏览器连接 `4192` 后端，实测侧栏 **`系统管理`** 展开/收起、无单字折行、四个子模块切换、运行日志双页签切换、筛选栏 `37px` 等高定宽、详情 960px 只读宽弹窗单关闭按钮、修改个人偏好即时生效，确认 `Console Error = 0`、`Page Error = 0`。
