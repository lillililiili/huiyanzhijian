# 34 组回归操作单

R01–R34 对应同版资产工作簿。按变动选择直接相关的编号，在每张操作单找到输入、观测对象和可以判定的预期；将结果登记到团队验收记录。文中项目根目录路径用于完整慧眼仓库，离线包自带的脚本与训练夹具均在本目录。

## 运行分层

| 验证层 | 使用范围 | 执行前准备 |
| --- | --- | --- |
| 本地定向用例 | R03、R09、R14、R16、R17 的已有局部断言可先跑 | 使用锁文件对应的依赖；R03 启动本机临时 HTTP 与 SQLite。页面实测另留证据。 |
| 隔离集成与浏览器 | R01、R02、R04–R06、R08、R10–R13、R15、R18–R28、R30、R32、R33 的完整场景 | 单独的训练工厂、测试账号、设备绑定、数据库与可区分的版本。迁移、导入和队列重试使用隔离数据。 |
| 有外部验收条件 | R07、R29、R31、R34 | 在隔离环境先查逻辑。目标机真实耐久、客户 MES 业务回执、实体扫码枪和联合恢复分别登记实际环境及责任人。 |

## 独立离线验收

34 组都有随包判定脚本与正反对照；R18、R27、R28 复用下述专用核验。全量入口为 `python -B self_test_all.py`，逐一以子进程实跑 34 × 2 条命令；单组示例为 `python -B check_observations.py R11 --sample good`。传入 `--input 文件路径` 可代入同结构的脱敏实测数据。

通用输入中的 `before` / `after`、`source` / `restored`、`baseline` / `projected` 表示独立观察的前后数据；记录与设备标识应从对应的端读取。R07、R29、R31、R34 的 `evidence_meta` 需与运行号、环境类型、设备或接收方、材料编号相符；`FIELD` 还需 `site_acceptance_ref`。联合恢复另核切点，扫码核绑定设备，MES核业务键。随包数值和材料编号是合成样例；脚本只校验观测之间的业务关系，现场签收真实性、故障实际时长和文件原本仍需外部复查。


有 Python 3.8 或更新版本即可。打开本目录，在终端运行：

```text
python -B self_test.py
```

它通过独立子进程检查三条好路径和三条坏路径，并要求退出码分别为 0、1。它只读本目录文件。逐案入口如下：

```text
python -B verify_cases.py d03 fixtures/d03-good.json
python -B verify_cases.py d19 fixtures/d19-expected.json fixtures/d19-good.csv
python -B verify_cases.py r28 fixtures/r28-good.json --report RPT-TRAIN-01 --metric WIRE_GAP
```

替换为同名 `bad` 文件应失败。D19 仅替换第二个输入（CSV）。这些检查给出**离线证据**；当前业务界面的结果需按操作单另行复核。

### 样本依据

- **D03 / R18** 的训练模型固定四个源点。两段各两点及峰值来自历史专项脚本。坏例第二轮的两条错误计数提取自同轮历史 JSON。教学中的事件和成员ID、首轮正确观测以及好例第二轮为合成；故意不把两轮写成历史现场连续抓取记录。脚本核唯一成员、每段统计和事件身份。
- **D19 / R27** 从训练范围的 LOW、EQ、HIGH、ZERO、NEG、PART 六份历史护套 CSV 与六份历史 JSON 按原记录身份关联后匿名化。100 条中 45 条正值、15 条零、15 条负值、25 条空。坏例保留原数字列，15 个负数含前导单引号；好例按 JSON 数值重建。顺序沿用各历史 CSV，在金样本里固定；两套历史查询本身并非同一排序。备注字段是合成的文本保护、引号、逗号、换行对照。真实记录ID、厂家信息、账号及原报文均未收入包。
- **R28** 采用合成报告 RPT-TRAIN-01、工单 WO-TRAIN-01、盘 SPL-TRAIN-01、任务 TSK-TRAIN-01、设备订单 ODM-TRAIN-01。复核人只拿报告号与指标，从固定归档读任务，再查同任务3个历史ID和冻结规则。坏例指向另一盘同值的记录，所有计数仍正确，只有身份反查才能揭示差错。

## 如何复验本轮已有测试

本次使用现有依赖；38项通过，分为13项后端条码/范围/配对/时间、5项数值/连接复用、7项CSV与历史查询领域用例、7项采集器回环HTTP和6项并行送料模拟。项目库和真实设备均未参与这38项。Windows PowerShell 可分别在以下目录运行。

**从 `apps/platform` 执行 18 项**，以此工作目录定位设备契约。初次从仓库根尝试 TIME01 时未能定位该文件；回到工程目录后通过。

```powershell
$env:TSX_DISABLE_CACHE = '1'
node --import ./node_modules/tsx/dist/loader.mjs --test ../../tests/backend/bc01.test.ts ../../tests/backend/cfg01-metric-scope.test.ts ../../tests/backend/sc01-sheath.test.ts ../../tests/backend/time01.test.ts ../../tests/backend/canonical.test.ts ../../tests/backend/perf02.test.ts
```

**从仓库根执行前台领域用例和本机模拟用例**。R03 的测试进程使用本机回环端口；首次在受限环境被拒绝连接，按权限重跑后 7 项通过。R33 需要当前构建的模拟器 `dist` 目录。临时目录与业务数据目录分开。

```powershell
$env:TSX_DISABLE_CACHE = '1'
node --import ./apps/web/node_modules/tsx/dist/loader.mjs --test apps/web/src/domain/csv.test.ts apps/web/src/domain/historyQuery.test.ts
node --test tests/odm02/reliability.test.cjs
$env:PAR01_SOURCE = (Resolve-Path -LiteralPath 'tools/simulator/dist').Path
node --test tests/simulator/par01.test.cjs
```

D19 还直接调用了当前导出函数。传入负数 -0.01，实际字段是带前导单引号的 `'-0.01`；零、正数和空值样例保持对应含义。这是现版本共享纯函数的复现，当前浏览器下载和全面产品回归另验。详见 [R27](R27.md)。
