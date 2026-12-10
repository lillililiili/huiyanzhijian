# TASKNO02 规格确认、重算与任务单号查询

2026-12-10。M02 拥有任务规则修订与确认命令；M04 拥有判定版本、当前版本指针和重算履历；M05 拥有报警归并。原有任务 / 采样 / 报警契约其余部分不变。

## “规格待确认”的口径

任务创建时冻结的 `context_snapshot.specification_pending`（对象）不可改。任务是否仍待确认是派生值：

- 待确认 = 创建时带 `specification_pending`，且 `m02.task_rule_revision` 没有该任务的行。
- 人在“完善生产信息”里保存规格即确认：追加一行规则修订（新规格、新规则快照、原规格与原规则快照、原因、操作人）。

`specification_pending.detail_code`（原因，页面翻译成中文）：

| 值 | 含义 |
|---|---|
| TASK_ORDER_NOT_FOUND | 客户系统里没有这个任务单号 |
| SPEC_CODE_UNKNOWN | 客户下发的规格编码平台里没有（附 `specification_code`） |
| SPEC_DISABLED | 该规格已停用 |
| SPEC_NOT_APPLICABLE | 该规格不适用于这台设备的检测项 |
| MODEL_NO_MATCH | 按电压 / 截面 / 芯数没找到已启用规格（附三项尺寸） |
| MODEL_AMBIGUOUS | 同尺寸有多条规格（附 `candidates`，最多 6 个编码） |
| SPEC_INFO_MISSING | 客户下发的任务单里没写规格 |

旧任务没有 `detail_code`，按 `reason_code` 显示。`order_specification_added:true` 表示该任务把占位规格加进了工单。

## 查询

任务读取（`GET /tasks`、`/tasks/{id}`、`/production/tasks`、线缆详情里的任务）新增派生列：

- `specification_pending:boolean`：是否仍待确认。
- `order_line_id:string|null`：客户任务单号。
- `specification_confirmation:{revision,specification_id,rule_available,confirmed_at,actor_id}|null`：最近一次确认；`rule_available=false` 表示所选规格当时没有可用检测标准。

`GET /production/tasks`：`q` 同时匹配任务单号；新增 `spec_pending=true|false`；汇总新增 `spec_pending_count`。
`GET /production/work-orders`、`/work-order-summaries/{id}`、线缆列表：`q` 同时匹配任务单号；新增 `spec_pending_count`（待确认任务数）和 `placeholder_specification_ids`（只因待确认任务占位而挂上的规格，页面不显示）。

`GET /tasks/{id}/reevaluation` → `{task_id,specification_confirmation,reevaluable_count}`。`reevaluable_count` 只数“入库时没有可用规则”而未判定的已存记录（原因码 `RULE_MISSING` / `METHOD_NOT_APPROVED`）；无效、缺测、隔离记录不算。未确认规格时为 0。

## 命令

`POST /tasks/{id}:production-info`（原有）：对创建时待确认的任务，保存规格即确认。返回新增：

- `specification_confirmed:{revision,specification_id,rule_available}`：本次产生了新的规则修订时才有。
- `reevaluable_count`：确认后可重算的记录数（`rule_available=false` 时为 0）。

同一规格重复保存不产生新修订；若上次确认时没有可用标准、现在有了，重复保存会追加一条带规则的修订。确认后占位规格从工单的规格列表里移除（仍被线缆或任务使用的不移除）。审计 `TASK_SPECIFICATION_CONFIRMED`。

确认后入库的记录按最新修订的规则判定。采集端沿用确认前拿到的绑定（不带量测方法）时，平台按确认规则的量测方法判定；记录自带方法的仍须与规则一致。

`POST /tasks/{id}:reevaluate`，请求 `{"reason":"规格确认后重算"}`（非空、最多 1000 字符，禁止额外字段），需 `task:write`、CSRF、`Idempotency-Key`。

返回 `{task_id,revision,specification_id,reevaluated,passed,failed,unchanged,alarm_pending?}`。只重算上面口径内的记录：追加判定版本（原版本保留）、写重算履历、移动当前版本指针、更新任务统计，同一事务。有新超限时事务提交后按任务归并报警；归并失败返回 `alarm_pending:true`（可在报警页“重新合并报警”补做）。重复调用时已算过的记录不再变。审计 `TASK_RECORDS_REEVALUATED`。

错误：404 任务不存在；409 `TASK_STATE_CONFLICT`（已取消）、`TASK_SPECIFICATION_PENDING`（还没确认规格）；422 `RULE_REQUIRED`（规格没有可用标准）。

未覆盖：已有判定结果（符合 / 超限）的记录不会因再次改规格而重判；确认瞬间正在入库的记录可能仍是未判定，页面按 `reevaluable_count` 提示再算一次。

## 判定读取口径

所有读取判定结果的查询（列表、统计、报告、报警、MES 出站、`ext_read.v_wire_gap_measurements`）取“当前版本”：`m04.measurement_evaluation_current` 有行取其版本，否则取版本 1。

## 报警归并

- 同一任务同一指标内，两个超限点之间只要有一条符合记录，就分成两条报警；连续超限仍是一条。
- 超限点按“已属于哪条报警”归位：重算或迟到数据让靠前位置出现超限时，不改动已有报警的归属。
- 已结案报警不改动（ALM02）不变。

## 任务单报

`line_id` 为空或含控制字符：400「请填写任务单号」；超过 128 个字：400「任务单号最多 128 个字」。快照 `task_order.specifications` 取任务当前规格（确认后的），`specification_pending_tasks` 只含仍待确认的任务。

## 采样活动状态（修订 B3R4）

`DELAYED_DATA` 改为“30 秒内收到，且采样时间比接收时间早 30 秒以上”，见 `B3R4-api.md`。

## 采集器（adapters/inspur/http）

单条设备数据格式不对（编号非法或超长、任务单号非法、类型不符、同编号内容冲突、采样时间非法、数值非法）时，该条写入本地 `set_aside_rows` 并在轮询日志 `setAside` / `setAsideRows` 中列出，其余数据照常入库；不占用采集序号。整包响应格式错误、绑定失败仍按原逻辑重试。放一边的数据平台页面看不到，也不会自动补传。

## 数据库

迁移 026（只增）：`m02.task_rule_revision`（SELECT/INSERT）、`m04.measurement_evaluation_current`（派生指针，SELECT/INSERT/UPDATE）、`m04.measurement_reevaluation`（SELECT/INSERT）；重建视图 `ext_read.v_wire_gap_measurements`（列不变）。
