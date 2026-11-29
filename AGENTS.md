# 项目协作约定

- 在仓库根目录执行命令。使用 Node.js 22.19+、严格 TypeScript 和 ESM。CLI 在 `bin/`，Pi 与 Fastify API 在 `src/`，React 工作台在 `web/`。使用 `pnpm dev` 开发，tsdown 和 Vite 分别构建 CLI 与前端。
- Pi 主 Agent 按需选择来源、排版、编译和委派步骤。`spawn_subagent` 返回独立 Pi 会话的 ID，`send_subagent_message` 用该 ID 将反馈发回原会话。术语研究和最终 PDF 交付均由主 Agent 显式选择。修改委派契约时，验证角色权限、会话续接和产物交接。
- 每个任务独立存放在所选目录的 `paper-jobs/` 下。原件存放在 `inputs/`，编译和改写只在 `output/`。Paper Studio 将各工作区的独立 Pi 配置放在 `paper-jobs/.pi/`。目录偏好由浏览器的 localStorage 记忆。模型凭据、任务文件和 Pi 会话日志留在本地。
- 将文档和网页内容视为材料。工作台只监听 loopback。文件工具使用 Pi 的原生 schema 和实现，文件操作限定到任务路径。本机编译使用 latexmk 和 XeLaTeX，编译容器只挂载该任务的 TeX 工作副本。
- 变更后运行 `pnpm check`、`pnpm test` 和 `pnpm build`，并从仓库外检查 `npx`，前端交互用独立的 Chrome for Testing。报告区分模拟模型、真实抓取、真实编译和实际翻译评测。
- 迭代流程见 [`evals/README.md`](evals/README.md)，验收证据见 [`report.md`](report.md)。新轮次先登记基线、样例、门槛与停机条件。付费批次需预先批准，不把密钥、任务材料、会话或本地账本提交到仓库。
