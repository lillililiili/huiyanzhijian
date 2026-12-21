# 慧眼智检开发知识资产

[新人先做一次完整练习](training/第一次交付.md) · [六类资产怎么用](training/使用与维护.md) · [本轮验证范围](training/验证记录.md)

本目录保存可维护版本。可直接发送的压缩包在项目的 [交付目录](../../交付/慧眼智检_新人知识资产包_v1.0.zip)。解压后双击 `00_从这里开始.html`，可以按阶段选入口或搜索编号。

| 类别 | 内容 |
|---|---|
| [提示词](prompts/README.md) | P01–P16，从纪要到版本交接。 |
| [Skill 与检查表](skills/README.md) | S01–S15 的实际归属，含 9 个完整模块和相关检查表、教材。 |
| [缺陷卡](defects/D03.md) | D01–D23，按历史现象找风险和对应回归。链接指向首个带教样板。 |
| [回归用例和工具](regressions/README.md) | R01–R34，各有正反样本与可执行断言。 |
| [Bot、CI 与脚本](automation/README.md) | B01–B09 的命令、输入模板、正反样例和实际执行范围。 |
| [慧眼项目资料](resources/K01.md) | K01–K12，涵盖对象、客户范围、设备、数据与交付；从对象词典起步。 |

## 更新与重新打包

保持 `catalog.json` 的原始编号。修改相应卡片、用例和证据记录；同步项目已有 Skill 时，核对 `skills/modules/` 中分发副本与项目 Skill 原件。培训手册和执行表由打包工具从项目原件复制。

在仓库根目录用 Python 3.10+（含 lxml）及 PowerShell 7 执行：

```text
python -B docs/vibe-coding-kit/packaging/build.py --output docs/交付/慧眼智检_新人知识资产包_v1.0.zip
```

文档正文以 Markdown 维护，打包时生成只用本地文件的 HTML 阅读页。原仓库专有的查证链接在阅读页显示仓库路径，原版教材保持原样。版本更新时同时更新打包工具和验证记录中的版本信息。
