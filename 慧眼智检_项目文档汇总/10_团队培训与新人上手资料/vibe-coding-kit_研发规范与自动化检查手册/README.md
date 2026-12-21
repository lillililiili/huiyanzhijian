# 团队 Vibe Coding 标准化研发套件（Starter Kit）

本目录沉淀了团队经过三个项目实战打磨出的 **Vibe Coding 工程体系、派工模板与新人带教手册**，既服务于当前仓库日常迭代，也可在启动第 4 个及后续新项目时一键复制复用。

新开发人员可从 [知识资产与第一次交付练习](knowledge-assets/README.md) 进入，或下载 [可直接分发的离线压缩包](../交付/慧眼智检_新人知识资产包_v1.0.zip)。

## 目录资产清单

| 文件 / 目录 | 用途说明 | 目标读者 |
| :--- | :--- | :--- |
| [团队Vibe_Coding研发规范与新人上手手册.md](团队Vibe_Coding研发规范与新人上手手册.md) | 7 阶段全研发流程、AI 资产四层分工、测试缺陷三步沉淀法、日常五步标准动作、新员工 Day 1～Day 5 带教 SOP 与桌头“四不准” | 全员必读 / 新人入职首日教材 |
| [AGENTS.template.md](AGENTS.template.md) | **新项目根目录 `AGENTS.md` 启动母版**（严格控制在 `8 KB` 内防 24KB 截断，分离常驻红线与历史验收日志） | 项目负责人 / 技术主程 |
| [TASK_CARDS.template.md](TASK_CARDS.template.md) | **五类标准 AI 会话派单卡与交接单模板**（`C` 契约设计 / `G00` 公共底座 / `A` 模块开发 / `B` 缺陷修复 / `R` 独立挑刺审查） | 全体开发人员日常复制使用 |
| `../../.agents/skills/` | **四大跨项目通用场景技能（Skills）**：<br/>1. `external-confirmation-filter`（对外客户/厂家免问筛查）<br/>2. `bridging-prototype-to-contracts`（原型转契约与 G00 拆包）<br/>3. `auditing-b2b-ui-delivery`（B端前端交付四维走查）<br/>4. `guarding-backend-db-concurrency`（后端连接池、慢查与迁移防坑） | AI 按需自动激活 + 开发提测前对照自检 |

## 新项目一键拷贝命令（PowerShell 示例）

假设新项目目录为 `E:\new-project`，在 PowerShell 中执行以下命令即可 10 秒完成初始化：

```powershell
$Target = "E:\new-project"
New-Item -ItemType Directory -Force -Path "$Target\.agents\skills", "$Target\docs\vibe-coding-kit", "$Target\docs\workpackages" | Out-Null
Copy-Item -Path "e:\huiyanzhijian\.agents\skills\*" -Destination "$Target\.agents\skills\" -Recurse -Force
Copy-Item -Path "e:\huiyanzhijian\docs\vibe-coding-kit\*" -Destination "$Target\docs\vibe-coding-kit\" -Recurse -Force
Copy-Item -Path "e:\huiyanzhijian\docs\vibe-coding-kit\AGENTS.template.md" -Destination "$Target\AGENTS.md"
Set-Content -Path "$Target\docs\WORKPACKAGE_HISTORY.md" -Value "# 工作包交付与验收历史台账`r`n" -Encoding UTF8
```
