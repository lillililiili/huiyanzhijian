# S08　导出文件与原数据核对

S07 的文件核对子流程 · P0。

## 何时使用

CSV 中负值变文本，历史全量、多页 PDF 与归档的数据语义也可能改变。

**入口**　这是 [S07 跨角色业务回读与对账](S07-business-readback.md) 的可选分支。独立使用时可直接打开[文件核对步骤和双样本](modules/reconcile-business-traces/references/export-check.md)。

## 试跑与签收

准备字段读数 -1.25、0、空值及大于一页的列表，分别用解析器读数与业务身份核对；PDF选择跨页长名称样本。 完整输入、操作顺序、输出和人工判断见上方子流程。复核标准为同事盲测含负值 CSV 和正常对照，能定位失败列；PDF 另核任务计数、页尾和长表，分别记结论。

## 配套入口

[S07 跨角色业务回读与对账](S07-business-readback.md) · [P12 从新工单到报告反查的独立测试员](../prompts/P12-end-to-end-tester.md) · [P15 按报告读者核对范围、数值和分页](../prompts/P15-report-review.md)

## 项目依据

[本轮测试报告.md](../../../../output/playwright/全链路实测-20261128/本轮测试报告.md) · [REP06_实际大范围报告分页复核.md](../../../../docs/workpackages/REP06_实际大范围报告分页复核.md)
