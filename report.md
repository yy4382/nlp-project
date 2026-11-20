# 多 Agent 学术论文翻译与排版

NLP 课程项目报告草稿。作者、课程和提交日期待补充。

## 摘要

学术论文的译文需要保留原文语义，也要能对应原论文的公式、引用、图表和章节结构。我们设计了一个基于 Pi Coding Agent 的本地工作台。主 Agent 依据来源和可用材料决定排版路线，翻译子 Agent 在独立会话中交付译文，主 Agent 将其回填并尝试编译。系统保留每个任务的输入、工作副本、两个角色的会话记录和生成文件，便于核对翻译和排版结果。

## 1. 多 Agent 架构

```mermaid
flowchart LR
    W[本地工作台] --> J[任务工作目录]
    J --> A[Pi 主 Agent]
    A -->|arXiv 源码| T[原 TeX 工作副本]
    A -->|PDF| P[文本、坐标、字体和会议模板]
    T --> D[委派具体翻译]
    P --> D
    D --> B[独立 Pi 翻译子 Agent]
    B -->|写入译稿| A
    A --> C[回填 TeX 并编译]
    C --> O[译稿、PDF 和版式记录]
```

主 Agent 通过 `spawn_subagent` 把任务交给独立的 Pi 会话，可以选择翻译、术语研究或通用角色。它通过任务说明传递文件路径、范围和要交付的产物。术语研究按需委派，已有词表可以直接交给翻译子 Agent 参考。每次委派返回会话 ID 和结果，主 Agent 审阅后可以用 `send_subagent_message` 把反馈发回原会话。各角色可按职责使用不同模型，保留各自的上下文和会话记录。 [Pi 官方子 Agent 示例](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/examples/extensions/subagent) · [Claude Code 子 Agent 续接](https://code.claude.com/docs/en/sub-agents#resume-subagents)

## 2. 排版保真

有 arXiv LaTeX 源码时，系统保存同版本原件，并复制源码、宏文件和资源到编译工作副本。翻译尽量保留文档类、节标题命令以及公式、引用和标签，主 Agent 在修改入口和文献相关配置后尝试 XeLaTeX 编译。 [arXiv TeX 文档](https://info.arxiv.org/help/submit_tex.html)

PDF 通过 Poppler 导出纯文本和带坐标的 XHTML，以及含页面、字体和文本定位的 XML。主 Agent 可结合题名、PDF 元数据与 Crossref 候选结果识别学术会议，并查证官方模板。证据不足时，它依据提取的版面信息重建，记录估计项。这条路线受分栏抽取、字体替换、长短变化和图表恢复影响。 [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/)

## 3. 架构验收与后续评测

Node.js 22 的三项测试通过。独立的 Pi 主、子会话使用模拟模型服务，验证了委派、工具范围和产物交接。独立的 Chrome for Testing 验证了工作目录选择、任务活动、文件下载和重新加载后的任务记录。

来源工具验证了 Mixtral of Experts 同版本 arXiv 源包的 17 个文件与 TeX 工作副本，以及 13 页 PDF 的结构提取。非 arXiv 路线验证了 ACL Anthology 的 8 页 PDF、Crossref 候选会议和当前 ACL 官方模板的下载。这次模板下载用于验证工具，历史版式匹配仍待评测。 [arXiv 样例](https://arxiv.org/abs/2401.04088v1) · [ACL Anthology 样例](https://aclanthology.org/P02-1040/) · [ACL 官方模板](https://github.com/acl-org/acl-style-files)

真实模型翻译、XeLaTeX 编译和译稿与原版的版式比对仍待实测。

框架审核后，计划选择一篇有原始 TeX 的 arXiv 论文和一篇有会议模板证据的 PDF。提示词迭代固定论文版本、模型和评测片段，每轮保留具体失败样例。比较译文忠实度和术语一致性，并以公式和引用保留、页宽和分栏、图表对应关系组织版式核对。两轮迭代结果将在实跑后填入报告。 [Automating eval design and hillclimbing](https://claude.dev/blog/automating-eval-design-and-hillclimbing/)
