# Paper Translate 论文翻译

将公开的学术论文 HTML 或本地 HTML / Markdown 文件翻译为简体中文 Markdown，并输出逐块审校记录。项目用于 NLP 课程，重点是术语一致性、结构保留和可追踪的局部修订。

## 项目范围

- arXiv ID 或摘要、PDF、HTML 链接统一尝试 arXiv 的 HTML 全文。其他站点使用静态 HTML，并允许指定正文 CSS 选择器。
- Agent A 提议论文词表并审校译文，Agent B 翻译与局部修订。程序负责获取、解析、索引、校验、导出。
- 首版输出 Markdown。独立 PDF 解析、LaTeX 源码重编译、术语联网查证和前端属于后续工作。

## 协作入口

实现约定见 [AGENTS.md](AGENTS.md)，课程报告见 [report.md](report.md)。

## 运行

需要 Node.js 22+、npm、Git 和模型 API 凭据。GitHub 仓库采用私有可见性，使用仓库成员的 GitHub 凭据访问。

```bash
gh auth login --hostname github.com
gh auth setup-git
npx --yes --package=git+https://github.com/yy4382/nlp-project.git paper-translate --help
```

将 DeepSeek 密钥设为当前终端的 `DEEPSEEK_API_KEY` 环境变量，然后运行：

```bash
npx --yes --package=git+https://github.com/yy4382/nlp-project.git paper-translate https://arxiv.org/abs/2401.04088v1 --out mixtral.zh.md
```

在本地克隆运行时：

```bash
npm ci
node bin/paper-translate.js ./paper.html --selector 'main .paper-body' --out paper.zh.md
node bin/paper-translate.js ./paper.md --out local.zh.md
npm test
```

| 环境变量 | 用途 |
| --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek 密钥 |
| `PAPER_TRANSLATE_API_KEY` | 自定义服务密钥，优先于 DeepSeek 密钥 |
| `PAPER_TRANSLATE_BASE_URL` | 支持 JSON 模式的兼容 API 的基础地址，程序追加 `/chat/completions` |
| `PAPER_TRANSLATE_MODEL_A` | 词表和审校模型，默认 `deepseek-flash` |
| `PAPER_TRANSLATE_MODEL_B` | 翻译和修订模型，默认 `deepseek-flash` |

正文片段会发送给配置的模型服务。

## 输出和退出码

写入指定的 Markdown 文件，以及同目录的 `*.review.json`。审校记录含词表、模型、提示词版本、用量、逐项状态和问题原因。可用 `--out` 指定新文件，已存在的输出文件会触发报错。

- `0` 导出完成，待处理片段为零。
- `1` 抓取、配置、模型请求或写入等执行失败。
- `2` 导出完成，待处理片段以原文保留，可按 JSON 中的 ID、章节和原因复查。

arXiv 链接需要有对应版本的 HTML 全文。普通网页需在初始 HTML 中提供正文，默认选择 `article`、`main` 或 `body`。Markdown 会经过 HTML 中间层，排版支持常规标题、列表、链接、图片和代码块。LaTeX 转换取决于 MathML 的 TeX 元数据。图片保留链接，复杂表格、跨段公式和内部锚点的渲染取决于源结构及 Markdown 阅读器。

[DeepSeek JSON 模式文档](https://api-docs.deepseek.com/guides/json_mode/) · [npx 命令文档](https://docs.npmjs.com/cli/v7/commands/npx/)
