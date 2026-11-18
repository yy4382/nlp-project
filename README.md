# Paper Studio

用 Pi Coding Agent 翻译论文并还原学术排版。主 Agent 调查来源、选择排版路线并检查产物。具体翻译由独立的 Pi 子 Agent 执行。两个角色可使用不同模型，工作台显示委派、工具活动和产物。

## 启动

需要 Node.js 22.19+。GitHub 私有仓库的成员可以用已配置 Git 凭据的终端运行：

```bash
gh auth setup-git
npx --yes --package=git+https://github.com/yy4382/nlp-project.git#pi-studio paper-translate
```

本地开发：

```bash
npm ci
npm start
npm test
```

在工作台输入目录路径，或点击「使用当前目录」选择启动命令所在目录。保存时会创建缺失的目录及其父目录。选择会保存到 `~/.config/paper-translate/settings.json`。点击「取消选择」可清空当前设置。重新选回原目录即可查看已有任务。也可以用 `--workspace <path>` 预选，或用 `--no-open` 只打印本地访问链接。每个任务建立一个 `paper-jobs/<id>/`，执行记录和产物均可在工作台查看。

## 模型和本地工具

Paper Studio 使用 Pi 的凭据和 `models.json`。已在 Pi 中配置默认模型时，可以直接使用。可用以下变量指定两个角色的模型，格式为 `provider/model-id`。翻译子 Agent 缺省时继承主 Agent 的模型。

```bash
export PAPER_AGENT_COORDINATOR_MODEL='provider/coordinator-model'
export PAPER_AGENT_TRANSLATOR_MODEL='provider/translator-model'
```

PDF 路线需要 Poppler 的 `pdfinfo`、`pdftotext` 和 `pdftohtml`。macOS 可用 `brew install poppler`。使用合成 DNS 代理（如 Surge）且抓取提示没有公开 IP 时，可显式设置 `PAPER_AGENT_SYNTHETIC_DNS=1` 信任系统 DNS 返回的 198.18.0.0/15 代理地址。

编译需要本地 Docker 和包含 `latexmk`、XeLaTeX、中文支持的镜像。可从本仓库构建：

```bash
docker build -t paper-studio-tex ./tex
PAPER_AGENT_TEX_IMAGE=paper-studio-tex npm start
```

编译容器在断网模式下只挂载任务的 TeX 副本。未配置编译环境时，已生成的译稿会保留，任务标记为待排版验收。Pi 会将所读论文片段发给配置的模型服务，会议查询会将用于检索的论文标题发送给 Crossref。

## 两条排版路线

| 输入 | 主 Agent 可以执行的操作 |
| --- | --- |
| arXiv ID、摘要、PDF 或 HTML 地址 | 获取对应版本的 `/src/`，保留原件，复制 LaTeX 和依赖，委派翻译正文，再从原入口编译 |
| 公开的直接 PDF 地址 | 保存原 PDF，用 Poppler 提取正文、字体和坐标，按标题查找发表会议，核实并下载官方模板，或按提取到的版式信息重建 TeX |

可以在新建任务时提供官方模板或会议网页。PDF 路线目前以重新排版为目标，扫描版 OCR、图像复位和编译前后版式的自动对比属于后续工作。编译成功表示生成了 PDF，版式仍需对照原件验收。

`inputs/` 保存原始材料和提取结果，`output/tex/` 是排版工作副本，`output/fragments/` 存放分段译稿，`output/layout-notes.md` 记录所用模板的证据和版式差异。两个角色分别保存 Pi 会话到 `sessions/`，工作台从 `activity.jsonl` 显示工具和委派事件。

[协作约定](AGENTS.md) · [课程报告草稿](report.md) · [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) · [Pi 模型配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md)
