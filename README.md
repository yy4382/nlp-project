# Paper Studio

Paper Studio 把学术论文译成中文，生成可以和原文并排阅读的 PDF。相比按固定步骤抽取、翻译、回填 PDF 文本的程序，Paper Studio 用 Pi Coding Agent 根据每篇论文的来源和版式选择做法。

- **有 TeX 源码时，沿用作者的排版。** 主 Agent 可以从 arXiv 下载与论文版本对应的 LaTeX 源文件、图片和样式文件，翻译正文后用原模板重新编译。中文段落可以自然换行、分页，公式、图表和交叉引用则沿用原稿结构，减少双栏文字提取时的串行和译文回填时的溢出。
- **只有 PDF 时，也能重建排版。** 主 Agent 可以提取文字、字体和页面坐标，查找论文发表会议的官方模板，或依据原件重建 TeX。读者可以在工作台并排翻阅原文和译文，核对栏序、图表位置和分页。
- **同一篇论文可以分工，也可以返修。** 遇到有歧义的术语，主 Agent 可以委派术语查证，让各段翻译共用一份带出处的词表。审校时发现漏译或误译，可以把具体段落退回原翻译会话修改。读者也可以在任务里继续会话，指出需要调整的地方。
- **用对照实验迭代翻译提示词。** 团队可用实际的翻译子 Agent 比较候选提示词和当前版本，再用独立论文验收。[翻译质量评测](#翻译质量评测)

## 翻译流程

一篇可对照阅读的中文论文，既要译准正文，也要让读者能沿着公式、图表和引用核对原文。主 Agent 先判断原稿中哪些结构可以沿用，再把需要翻译的正文交给子 Agent。

```mermaid
flowchart TD
    Input["提交 arXiv ID 或论文链接"] --> Source{"主 Agent 能取得同版本 TeX 吗？"}
    Source -->|能| Reuse["复制源码与依赖，沿用原模板"]
    Source -->|只有 PDF| Rebuild["提取正文与版式，套用官方模板<br/>或依原件重建排版"]
    Reuse --> Assign["主 Agent 划定待译范围"]
    Rebuild --> Assign
    Assign --> Translate["翻译子 Agent 翻译正文<br/>保留公式、标签和引用"]
    Assign -.->|术语需要查证| Terms["术语子 Agent 查证译法并记录依据"]
    Terms -.->|提供词表| Translate
    Translate --> Review{"主 Agent 审校译稿"}
    Review -->|需要返修：反馈给原会话| Translate
    Review -->|通过| Compile["主 Agent 编译译稿"]
    Compile -->|生成 PDF| Publish["主 Agent 检查产物，选定最终 PDF"]
    Publish --> Read["在工作台并排阅读原文与译文"]
    Compile -->|缺少编译工具| Draft["交付 TeX 译稿，待排版验收"]
```

## 用户快速开始

需要 Node.js 22.19+。使用默认模型翻译时，在启动终端中设置 `DEEPSEEK_API_KEY`。

```bash
npx --yes --package=git+https://github.com/yy4382/nlp-project.git#main paper-translate
```

1. 在打开的工作台中选择工作目录。点击「使用当前目录」可选中运行命令时所在的目录。
2. 点击左栏的 **New task**，输入 arXiv ID、arXiv 链接或 PDF 链接，然后创建任务。
3. 从左栏打开运行记录。流程图跟随主 Agent 的阶段汇报更新，面板同时显示进展日志和已写入的论文词表。右上角可切换全屏，交付文件和任务总结可在日志旁的标签页查看。成功编译后可预览最近编译稿；正式发布后可下载译文 PDF，或并排阅读原文和译文。
4. 运行中可点「停止任务」，只停止当前任务并保留已有产物。已中断且已有主 Agent 会话的任务可点「继续任务」；也可在「追加指令」中指定如何接续原会话。

普通工作台任务记录 token 用量，但不按累计 token 或总轮数自动停止。主 Agent 或子 Agent 若连续多轮重复近期工具操作、且没有新结果，会保留现有产物并报告停滞；单次失败或排版警告不会触发停机。仍可手动停止，单次运行的最长时间为 25 分钟。此规则不改变计量评测的预算设置。工作台的编译和发布日志会区分错误与排版警告，优先展示最大的超宽，并尽量依据最后一次 TeX 日志统计，避免把中间编译轮次的警告算作交付问题。

也可以在启动命令末尾加 `--workspace <path>` 直接指定目录，或加 `--no-open` 只打印工作台地址。默认可访问 `http://127.0.0.1:7367` 或 `http://localhost:7367`，可通过 `--port <number>` 修改端口。工作台按浏览器地址记住目录，点击「取消选择」可清除记录。每次任务的文件保存在 `paper-jobs/<id>/`。

## 开发者快速开始

使用 Node.js 22.19+ 和 pnpm 12.15.0。

```bash
git clone https://github.com/yy4382/nlp-project.git
cd nlp-project
pnpm install --frozen-lockfile
pnpm dev
```

打开终端打印的地址查看工作台。Fastify 后端由 Node 监听文件变化，开发入口在同一个端口接入 Vite，提供 React 热更新。测试真实翻译时，在仓库根目录的 `.env` 中设置 `DEEPSEEK_API_KEY`。

运行检查与预览发布构建：

```bash
pnpm check
pnpm test
pnpm build
pnpm start --no-open --port 0
```

`--port 0` 会分配一个空闲端口。打开最后一条命令打印的地址即可预览发布构建。发布入口用 Fastify 提供构建好的静态文件。

### Windows（PowerShell）

在仓库根目录使用 Node.js 22.19+ 和 pnpm 12.15.0。如果已有 pnpm 12.15.0，可直接执行后两条命令。使用 `pnpm.cmd` 可以避开 PowerShell 对 `pnpm.ps1` 的执行策略限制。

```powershell
npm.cmd install --global pnpm@12.15.0
pnpm.cmd install --frozen-lockfile
pnpm.cmd start --no-open --workspace .
```

安装依赖时会构建工作台。已有可用的 Corepack 时，也可以用 `corepack pnpm` 替代 `pnpm.cmd`。打开终端打印的地址，默认是 [http://127.0.0.1:7367](http://127.0.0.1:7367)。翻译前按下节配置仓库根目录的 `.env`。如果通过 `npx` 启动，则在同一 PowerShell 会话中用 `$env:DEEPSEEK_API_KEY = '<你的密钥>'` 设置环境变量。

- **提取 PDF 正文与坐标**需要 [Poppler](https://poppler.freedesktop.org/) 的 `pdfinfo.exe`、`pdftotext.exe` 和 `pdftohtml.exe`。如果本机已有这三个命令，可以直接使用。
- **编译中文译文 PDF**可安装 [TeX Live](https://tug.org/texlive/windows.html)，并确保安装包含 XeLaTeX、中文排版所需的宏包和字体（例如 `ctex` 和 Fandol）。`latexmk.exe` 可用于多轮编译；单次编译使用 `xelatex.exe`。
- 将所需工具的可执行文件目录加入 Windows 用户 `PATH`，然后重新打开 PowerShell 再启动工作台。可用 `Get-Command pdfinfo.exe,pdftotext.exe,pdftohtml.exe` 和 `Get-Command xelatex.exe,latexmk.exe` 分别检查两组工具。

## 模型和本地工具

本地运行时，`pnpm dev` 和 `pnpm start` 会读取项目目录里的 `.env`。在其中设置 `DEEPSEEK_API_KEY` 后，各 Agent 默认使用 `deepseek/deepseek-flash`。通过 npx 运行时，在启动终端中设置环境变量。

Paper Studio 在各工作目录的 `paper-jobs/.pi/` 下使用独立的 Pi 配置。要使用自定义模型或持久凭据，在该目录放置独立的 `models.json`、`auth.json` 和 `settings.json`。个人 Pi 的配置路径独立。可用以下环境变量覆盖两个角色的模型，格式为 `provider/model-id`。术语与通用子 Agent 使用主 Agent 的模型。翻译子 Agent 缺省时也使用主 Agent 的模型。

```bash
export PAPER_AGENT_COORDINATOR_MODEL='provider/coordinator-model'
export PAPER_AGENT_TRANSLATOR_MODEL='provider/translator-model'
```

PDF 路线需要 Poppler 的 `pdfinfo`、`pdftotext` 和 `pdftohtml`。macOS 可用 `brew install poppler`。下载使用 Node.js 原生 `fetch`。

工作台会自动查找本机的 `xelatex`。安装了 `latexmk` 时还可自动处理多轮编译。Windows 在 `PATH` 中查找相应的 `.exe`。macOS 支持 MacTeX 的 `/Library/TeX/texbin`，Linux 支持发行版提供的命令以及 `/usr/local/texlive` 下的独立安装。自定义安装可将命令所在目录加入启动环境的 `PATH`。中文排版还需要 TeX 安装提供相应宏包和字体。

主 Agent 可以调用 `xelatex` 或 `latexmk`，以参数数组指定编译方式。例如，`latexmk` 可接收 `["-xelatex", "-interaction=nonstopmode", "main.tex"]` 并自动处理多轮编译。若 Homebrew 列出了 `mactex-no-gui` 但 `/Library/TeX/texbin/xelatex` 缺失，可执行 `brew reinstall --cask mactex-no-gui` 重新运行系统安装器。

设置 `PAPER_AGENT_TEX_IMAGE` 后优先使用指定的 Docker 镜像。可从本仓库构建：

```bash
docker build -t paper-studio-tex ./tex
PAPER_AGENT_TEX_IMAGE=paper-studio-tex pnpm start
```

编译容器在断网模式下只挂载任务的 TeX 副本。未检测到编译环境时，已生成的译稿会保留，任务标记为待排版验收。Pi 会将所读论文片段发给配置的模型服务，会议查询会将用于检索的论文标题发送给 Crossref。

主 Agent 通过 `publish_pdf` 选定交付版本后，任务详情会显示「下载最终 PDF」以及可独立翻页的原文、译文对比阅读器。已有任务如果尚未缓存原文 PDF，打开预览时会从任务的原始链接下载。主 Agent 的总结以 Markdown 显示，包括表格、列表和代码。

## 两条排版路线

| 输入 | 主 Agent 可以执行的操作 |
| --- | --- |
| arXiv ID、摘要、PDF 或 HTML 地址 | 获取对应版本的 `/src/`，保留原件，复制 LaTeX 和依赖，委派翻译正文，再从原入口编译 |
| 直接 PDF 地址 | 保存原 PDF，用 Poppler 提取正文、字体和坐标，按标题查找发表会议，核实并下载官方模板，或按提取到的版式信息重建 TeX |

可以在新建任务时提供官方模板或会议网页。PDF 路线目前以重新排版为目标，扫描版 OCR、图像复位和编译前后版式的自动对比属于后续工作。编译成功表示生成了 PDF，版式仍需对照原件验收。

`inputs/` 保存原始材料和提取结果，`output/tex/` 是排版工作副本，`output/fragments/` 存放分段译稿，`output/layout-notes.md` 记录所用模板的证据和版式差异。各 Agent 分别保存 Pi 会话到 `sessions/`，工作台从 `activity.jsonl` 显示工具和委派事件。

主 Agent 可用 `spawn_subagent` 委派术语研究，并让翻译子 Agent 读取 `output/glossary.md`。有 DeepSeek 凭据时，它使用 Search API 查找中文资料，为推荐译法记录依据链接。翻译委派可以指定词表路径和待译范围。缺少搜索凭据或依据不足时，词条标记为待核验。搜索只发送术语查询，每次返回有效结果的请求按 ¥0.005 估算，计入任务费用。 [DeepSeek Search API 与计费](https://api-docs.deepseek.com/zh-cn/guides/search/#计费)

任务详情从主、子 Agent 的 Pi 会话汇总 token、缓存命中率和费用。命中率按缓存读取 token 占总输入 token 的比例计算。直连 DeepSeek 时，按当前官方人民币单价和每次请求的北京时间计算峰谷费用。法定假日日历覆盖 2026 和 2027 年。其他服务商按 Pi 记录的美元金额换算，默认估算汇率为 7.2，可用 `PAPER_AGENT_USD_CNY_RATE` 设置。历史任务也按当前价目表估算。 [DeepSeek 人民币价目表](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [全国年节及纪念日放假办法](https://xzfg.moj.gov.cn/law/download?LawID=1737&type=pdf)

## 翻译质量评测

从仓库根目录运行 `node evals/iterate-translation.ts experiment --help` 查看实验命令。开发者登记论文、提示词、评分标准和预算，比较匿名译稿，再冻结候选并开启留出评测。两套离线样例可以直接演练完整流程。真实模型批次需要配置凭据并显式传入 `--allow-live`。日常翻译使用已发布的提示词。[实验运行指南](evals/experiment-examples/README.md)

最近一次真实实验选取四篇论文的摘录。候选提示词在两篇开发论文上的得分由 0.925 升至 0.975。在另两篇留出论文上，两版均为 0.800，因此保留原提示词。留出每篇每版只译一次，结论限于本轮摘录。[实验数据与局限](report.md#正式对照原文未给出的备选措辞) · [早期实验与回滚指南](evals/README.md)

[协作约定](AGENTS.md) · [课程报告草稿](report.md) · [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) · [Pi 模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)
