---
name: guarding-backend-db-concurrency
description: >-
  Use when implementing, refactoring, or debugging backend API endpoints,
  database transactions, connection pool usage, list or summary queries over
  high-volume or time-series tables, frontend polling loops, or SQL schema
  migrations.
---

# 后端并发、连接池与数据存储防坑规范（Backend & DB Concurrency Guard）

## Overview

在编写后端查询、事务、高频数据接入与数据库迁移脚本时，提前阻断“事务内嵌套借连接死锁、列表全表扫描慢查询、轮询打满连接池、迁移脚本哈希漂移、精度与历史规则篡改”五类生产级事故。

## When to Use

- 编写或修改数据库事务、Repository 查询、批量写入或导出接口
- 设计包含高频采样/日志/时序明细的列表页、统计卡片或前端轮询机制
- 新增 SQL 迁移文件、回填脚本或修改数据判定逻辑

---

## 核心工程红线与正向模式

### 1. 连接池与事务不变量（防低并发 503 死锁）

1. **严禁事务内二次借池**：一旦从连接池借出事务连接 `client`（开启 `BEGIN`），事务内调用的所有子函数/辅助查询**必须显式传入同一个 `tx / client`**，严禁在事务未提交前再次调用全局 `pool.query()`！**硬判据：事务块内凡调用未显式接收 `tx` 参数的数据库查询/Service 函数，一律判定为二次借池违规。**
   - *事故机理*：当连接池上限为 `N`，只要同时进来 `N` 个并发请求（或同页多组件并行拉取）各自占住 1 条事务连接并等待池内第 2 条连接，服务会在极低并发下瞬间死锁报 `503`。
2. **事务内零外部 IO**：严禁在数据库事务块内发起外部 HTTP 请求、文件读写或长耗时计算；先在事务外准备数据，事务内只做原子落库。
3. **运行日志隔离降级**：请求日志/审计异步落库使用独立小连接池（如 2 连接 + `1s` 超时 + 有界队列），写库超时退回 `stdout`，绝不拖垮主业务请求；高频成功轮询接口默认 `DEBUG` 级别，不刷爆日志表。

```typescript
// ❌ 错误：事务内隐式再向全局 pool 借连接，并发即死锁
await db.withTransaction(async (tx) => {
  await tx.query('INSERT INTO tasks ...');
  const meta = await pool.query('SELECT ...'); // 致命：二次借池！
});

// ✅ 正确：尾参默认 pool 零破坏兼容旧调用方，事务内显式透传 tx
async function loadTaskMeta(taskId: string, db: Queryable = pool) {
  return db.query('SELECT ... WHERE id = $1', [taskId]);
}
await db.withTransaction(async (tx) => {
  await tx.query('INSERT INTO tasks ...');
  const meta = await loadTaskMeta(taskId, tx); // 复用同一事务连接
});
```

### 2. 大表/时序查询与前端轮询边界（防 20 秒慢查询）

1. **写时/导入时持久化统计投影**：列表页（工单列表、任务列表、设备列表）**严禁在查询期对高频采样/时序明细大表做任何实时聚合关联（含 `LEFT JOIN`、`LATERAL` 子查询及相关标量子查询求 `COUNT / MAX / MIN / ORDER BY`），无论外层是否带分页 `LIMIT`**。必须在数据接收或导入入库时同步更新任务级统计摘要表，列表查询只读摘要表（保持 `< 200ms`），点进单任务详情才按需读取完整时序曲线。
2. **按页按需刷新与隐藏暂停**：
   - 普通静态配置页、历史查询页、报表页**不挂定时自动重载轮询**；
   - 实时监控/采集中页面仅增量拉取最新点或轻量状态接口；
   - 前端轮询必须监听 `document.visibilityState === 'hidden'` 自动暂停，切回前台再恢复。
3. **服务端硬分页与批量配额**：所有列表与导出查询必须带服务端 `LIMIT` 上限与必要复合索引；多设备共用接入通道时按设备独立分配限流额度并采用每秒批量上报。

### 3. 数据精度、空值与历史快照不可变性

- **先全精度判定，后格式化展示**：合格/超限判定必须基于完整十进制原值执行，严禁先 `toFixed` 四舍五入再比对阈值。
- **缺测与无效严禁补零**：无数据、传感器断联、缺配对存 `null` 与明确状态码，**严禁补 `0` 或静默归入“合格”**。
- **规则快照冻结**：创建任务或归档报告时冻结当时的配方阈值与模板快照；后续修改配方生成新版本，**严禁静默重算并篡改历史已完成任务的判定结论**。

### 4. 数据库迁移只增不改（Append-Only Migrations）

- **严禁原地修改已提交的旧迁移文件**（避免线上迁移表 checksum 校验失败）；兼容换行符（`CRLF`/`LF`）归一化计算哈希。
- 表结构调整、视图更新、字段扩容一律新增下一个序号的增量迁移脚本，并支持迁移前只读预检（`dry-run`）。
- 生产应用运行账号仅保留 `SELECT/INSERT/UPDATE/DELETE` 最小权限，启动时仅做只读 schema 版本核验，不给运行时业务进程开放任意 `DROP/ALTER` 权限。

---

## 提测验证门禁

凡改动涉及连接池、聚合 SQL 或新增数据库查询：
1. 编写覆盖边界（空集、阈值等号、无效值、重复幂等重试）的自动化测试；
2. 对核心查询接口执行至少一轮 `10–20` 并发有界压测（确认 `0` 个 `503/500`、延迟无退化）；
3. 核对迁移脚本在已有存量数据上可无损执行，且存量记录数与关键投影哈希不变。

## Red Flags & 常见借口反制

| 常见借口 | 真实后果与强制动作 |
| :--- | :--- |
| “数据量现在才几百条 / 外层加了 `LIMIT 20` 配 `LATERAL` 子查询不算全表扫” | 单任务采样上万或按极值排序时照样卡死 20 秒以上；列表查询期严禁任何形态的明细大表实时聚合。 |
| “辅助查询函数现成调 `pool.query`，怕改坏其他调用方 / 今晚单人演示并发为 1 不会死锁” | 用尾参默认值 `db: Queryable = pool` 改造零破坏现有调用方；页面多请求并行或连点两次即刻触发 503 翻车，必须当场透传 `tx`。 |
| “刚提交的 `015_init.sql` 漏了个字段，直接改原文件吧” | 已跑过 `015` 的联调库与测试库会全部卡死在迁移校验漂移；必须新建 `016_add_xxx.sql`。 |
