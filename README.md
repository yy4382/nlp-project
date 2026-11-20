# Paper Studio

用 Pi Coding Agent 翻译论文并还原学术排版。主 Agent 调查来源、选择排版路线并检查产物。具体翻译由独立的 Pi 子 Agent 执行。术语子 Agent 会在翻译前研究常见中文译法。工作台显示委派、工具活动和产物。

## 用户快速开始

需要 Node.js 22.19+ 和此私有仓库的访问权限。已用 GitHub CLI 登录的成员可以先运行 `gh auth setup-git` 配置 Git 凭据。使用默认模型翻译时，在启动终端中设置 `DEEPSEEK_API_KEY`。

```bash
npx --yes --package=git+https://github.com/yy4382/nlp-project.git#pi-studio paper-translate
```

1. 在打开的工作台中选择工作目录。点击「使用当前目录」可选中运行命令时所在的目录。
2. 输入 arXiv ID、arXiv 链接或 PDF 链接，然后创建任务。
3. 在任务详情查看产物。编译完成后可以下载译文 PDF，或并排阅读原文和译文。 已有主 Agent 会话的任务可点击「继续会话」，发送提示让它在同一目录接着处理。

也可以在启动命令末尾加 `--workspace <path>` 直接指定目录，或加 `--no-open` 只打印工作台地址。默认可访问 `http://127.0.0.1:7367` 或 `http://localhost:7367`，可通过 `--port <number>` 修改端口。工作台按浏览器地址记住目录，点击「取消选择」可清除记录。每次任务的文件保存在 `paper-jobs/<id>/`。

## 开发者快速开始

使用 Node.js 22.19+ 和 pnpm 12.15.0。首次从私有仓库克隆时，先按上节配置 Git 凭据。

```bash
git clone --branch pi-studio https://github.com/yy4382/nlp-project.git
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

## 模型和本地工具

本地运行时，`pnpm dev` 和 `pnpm start` 会读取项目目录里的 `.env`。在其中设置 `DEEPSEEK_API_KEY` 后，各 Agent 默认使用 `deepseek/deepseek-flash`。通过 npx 运行时，在启动终端中设置环境变量。

Paper Studio 在各工作目录的 `paper-jobs/.pi/` 下使用独立的 Pi 配置。要使用自定义模型或持久凭据，在该目录放置独立的 `models.json`、`auth.json` 和 `settings.json`。个人 Pi 的配置路径独立。可用以下环境变量覆盖两个角色的模型，格式为 `provider/model-id`。术语子 Agent 使用主 Agent 的模型。翻译子 Agent 缺省时也使用主 Agent 的模型。

```bash
export PAPER_AGENT_COORDINATOR_MODEL='provider/coordinator-model'
export PAPER_AGENT_TRANSLATOR_MODEL='provider/translator-model'
```

PDF 路线需要 Poppler 的 `pdfinfo`、`pdftotext` 和 `pdftohtml`。macOS 可用 `brew install poppler`。下载使用 Node.js 原生 `fetch`。

工作台会自动查找本机的 `xelatex`。安装了 `latexmk` 时还可自动处理多轮编译。macOS 支持 MacTeX 的 `/Library/TeX/texbin`，Linux 支持发行版提供的命令以及 `/usr/local/texlive` 下的独立安装。自定义安装可将命令所在目录加入启动环境的 `PATH`。中文排版还需要 TeX 安装提供相应宏包和字体。

主 Agent 可以调用 `xelatex` 或 `latexmk`，以参数数组指定编译方式。例如，`latexmk` 可接收 `["-xelatex", "-interaction=nonstopmode", "main.tex"]` 并自动处理多轮编译。若 Homebrew 列出了 `mactex-no-gui` 但 `/Library/TeX/texbin/xelatex` 缺失，可执行 `brew reinstall --cask mactex-no-gui` 重新运行系统安装器。

设置 `PAPER_AGENT_TEX_IMAGE` 后优先使用指定的 Docker 镜像。可从本仓库构建：

```bash
docker build -t paper-studio-tex ./tex
PAPER_AGENT_TEX_IMAGE=paper-studio-tex pnpm start
```

编译容器在断网模式下只挂载任务的 TeX 副本。未检测到编译环境时，已生成的译稿会保留，任务标记为待排版验收。Pi 会将所读论文片段发给配置的模型服务，会议查询会将用于检索的论文标题发送给 Crossref。

编译成功后，任务详情会显示「下载最终 PDF」以及可独立翻页的原文、译文对比阅读器。已有任务如果尚未缓存原文 PDF，打开预览时会从任务的原始链接下载。主 Agent 的总结以 Markdown 显示，包括表格、列表和代码。

## 两条排版路线

| 输入 | 主 Agent 可以执行的操作 |
| --- | --- |
| arXiv ID、摘要、PDF 或 HTML 地址 | 获取对应版本的 `/src/`，保留原件，复制 LaTeX 和依赖，委派翻译正文，再从原入口编译 |
| 直接 PDF 地址 | 保存原 PDF，用 Poppler 提取正文、字体和坐标，按标题查找发表会议，核实并下载官方模板，或按提取到的版式信息重建 TeX |

可以在新建任务时提供官方模板或会议网页。PDF 路线目前以重新排版为目标，扫描版 OCR、图像复位和编译前后版式的自动对比属于后续工作。编译成功表示生成了 PDF，版式仍需对照原件验收。

`inputs/` 保存原始材料和提取结果，`output/tex/` 是排版工作副本，`output/fragments/` 存放分段译稿，`output/layout-notes.md` 记录所用模板的证据和版式差异。各 Agent 分别保存 Pi 会话到 `sessions/`，工作台从 `activity.jsonl` 显示工具和委派事件。

首次委派翻译前，术语子 Agent 读取论文并保存 `output/glossary.md`。有 DeepSeek 凭据时，它使用 Search API 查找中文资料，为推荐译法记录依据链接。每个翻译片段使用同一份词表。缺少搜索凭据或依据不足时，词条标记为待核验。搜索只发送术语查询，每次返回有效结果的请求按 ¥0.005 估算，计入任务费用。 [DeepSeek Search API 与计费](https://api-docs.deepseek.com/zh-cn/guides/search/#计费)

任务详情从主、子 Agent 的 Pi 会话汇总 token、缓存命中率和费用。命中率按缓存读取 token 占总输入 token 的比例计算。直连 DeepSeek 时，按当前官方人民币单价和每次请求的北京时间计算峰谷费用。法定假日日历覆盖 2026 和 2027 年。其他服务商按 Pi 记录的美元金额换算，默认估算汇率为 7.2，可用 `PAPER_AGENT_USD_CNY_RATE` 设置。历史任务也按当前价目表估算。 [DeepSeek 人民币价目表](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [全国年节及纪念日放假办法](https://xzfg.moj.gov.cn/law/download?LawID=1737&type=pdf)

[协作约定](AGENTS.md) · [课程报告草稿](report.md) · [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) · [Pi 模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)
