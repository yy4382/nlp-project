# 配置驱动的论文翻译实验

通用实验支持字面检查（`checks`）和人工定稿评分（`manual`），两者均按论文等权汇总，并要求冻结后才运行最终留出。需要论文级错误密度、分阶段双评审和候选资格判定时，参见 [v2 评分模式](v2-scoring.md)。

从仓库根目录使用 Node.js 22.19+ 和已安装的项目依赖。只有显式运行 `node evals/iterate-translation.ts experiment …` 才会进入实验。`paper-translate` 和工作台按正常入口启动。`experiment` 子命令保存一套从登记到决策的记录。每次实验使用一个独立的私有目录，建议放在 Git 忽略的 `local/prompt-eval/` 下，由 CLI 创建。已有运行目录在 POSIX 系统上必须仅所有者可访问。Windows 上请使用当前用户的私有目录。实验登记会记录运行器摘要和 Node.js 版本，执行期间使用同一检出与运行环境。模拟模式使用本地译稿夹具，费用为模拟入账值。

## 组员验收：用同一入口换题

这项验收从干净检出开始，只需要已安装的项目依赖，不需要 API 密钥、论文工作区或作者的本地账本。按下面的步骤在两个独立目录运行 `uncertainty` 和 `structure`，只替换配置、样例和提示词，不修改执行器。两次都应导出 `experiment.json`；前者决策为 `adopt`，后者为 `keep-baseline`。核对导出中有候选差异、逐例评分依据、锁分与解盲、冻结留出以及最终决策。如此可验证入口可复跑、可换题；模拟结果不代表翻译质量。一次真实模型的完整实验和局限另见[项目报告](../../report.md#6-通用翻译实验验收进度)。

## 跑完两套模拟配置

先运行 `uncertainty`，目标是保留因果、未测因素和推理界限。它含 2 篇开发论文、2 篇留出论文，候选在两个阶段均通过。以下命令适用于 Bash 或 Zsh，每次演练为合成样例创建独立账本。

```bash
mkdir -p local/prompt-eval
DEMO=$(mktemp -d local/prompt-eval/experiment-demo.XXXXXX)
export PAPER_EVAL_HOLDOUT_LEDGER="$DEMO/holdouts"
E=evals/experiment-examples/uncertainty
RUN="$DEMO/uncertainty"
C=preserve-qualifiers
experiment() { node evals/iterate-translation.ts experiment "$@" --run "$RUN"; }
experiment register "$E/experiment.json"
experiment baseline
experiment score baseline
experiment unblind baseline
experiment add-candidate "$C" "$E/$C.txt" '逐句核对推理限定与数字单位'
experiment compare "$C"
experiment score "$C"
experiment unblind "$C"
experiment lock "$C"
experiment holdout
experiment score holdout
experiment unblind holdout
experiment decide adopt '模拟开发与留出均达到注册门槛'
experiment export
```

在同一演练目录中将 `E`、`RUN`、`C` 分别改为 `evals/experiment-examples/structure`、`$DEMO/structure`、`preserve-labels`，从 `experiment register` 开始按相同流程执行。此目标使用另一组论文，考查现有草稿修订时的 TeX 引用键和工程术语。候选通过开发对照，留出出现术语回归。在 `decide` 步骤执行 `experiment decide keep-baseline '模拟留出出现术语回归'`。两套演练都会生成相同结构的 `experiment.json`，其中 `decision.choice` 分别为 `adopt` 和 `keep-baseline`。样例论文、译稿与费用均为合成数据，决策只反映演练流程。

## 换题所需文件

1. 建立新目录，复制一份 [实验配置](uncertainty/experiment.json)。修改 `id`、`objective`、`task` 与 `baseline`，并写入完整基线提示词。`task` 是各试验臂共用的 Pi 用户消息。`baseline` 与候选文件是各自的系统提示词。
2. 准备开发和最终留出的论文级清单，参考 [开发清单](uncertainty/development.json)。同论文的各摘录、版本及复用材料使用同一个 `paper` ID。清单条目中的 `id` 为摘录 ID，`source` 指向 UTF-8 源文；可用 `glossary` 和 `draft` 登记术语输入与待修订词稿。它们各自含 `file` 与 `sha256`。相对路径以各自配置或清单所在目录为准。运行 `shasum -a 256 path/to/file` 计算原始字节摘要。将最终留出清单的摘要登记到 `holdout.sha256`。立项时由保管者把最终清单和对应材料保存在候选作者无访问权的位置。CLI 到冻结候选后的 `holdout` 步骤才读取这些文件，并检查摘要以及两个划分中重复的论文 ID、摘录 ID 和源文字节。版本或摘录近重复须由保管者事先归组。
3. 在 `rubric.criteria` 登记每一项的 `id`、说明和正整数权重。可选 `checks` 或 `manual` 模式。`checks` 要求每个摘录为每项登记 `contains` 或 `absent` 字面检查。同一项全部匹配计 1，否则计 0。字面规则适用于格式与夹具验证。对语义、行文、保真等需要判断的目标使用 `manual`，在说明中写清 0–1 的赋分标准。评分先对一份译稿按权重汇总，再对每篇论文的全部摘录与重复取均值，最后按论文等权算候选增益。任一译稿缺失或不可评时，门槛不通过。
4. 设置 `repeats.development`、`repeats.holdout`，以及整数 `budgetMicroCny`。`stop` 登记候选上限 `maxCandidates`、全实验请求上限 `maxRequests`、各阶段最小增益 `developmentMinGain` / `holdoutMinGain`，和每篇论文允许的最大降幅 `maxPaperRegression`。增益和回归采用 0–1 分数的绝对差。登记 `developmentMinGain: 0` 表示开发集可以用无退步的平局作为进入独立检验的条件，而不是把平局认作改善；`holdoutMinGain` 仍必须大于 0。每轮 `compare` 新跑一批成对的基线与候选；独立 `baseline` 批可先了解基线和试评分。批次从剩余预算和请求限额按最坏情况预检，留出需留有两臂的预算。如果已有足够的独立基线证据，可在加权评分配置中预登记 `stop.pairedDevelopmentOnly: true`：此时直接执行 `compare`，禁止单跑 `baseline`，开发对照仍同时生成原版和候选且需要锁分、解盲才能冻结。默认以及 v2 流程不变。设置 `stop.stopOnInvalidDraft: true` 可在首份缺失或无效译稿后保存状态并停止后续派发；默认仍执行其余已登记试次。
5. 将每个新候选的完整提示词放在任意 UTF-8 文本文件中，用 `add-candidate` 登记 ID、文件和改动理由。登记冻结提示词字节，保存 SHA-256 和相对基线的统一格式差异。模拟模式还要在 `transport.fixtures` 下分别准备 `development/<候选 ID>.json` 和 `holdout/<候选 ID>.json`。每份文件以摘录 ID 为键，值可为一份字符串译稿、一份含 `status` 和 `translation` 的对象，或长度等于重复次数的这两类值的数组。可用 `status: "missing"` 与 `translation: null` 演练缺稿。

## 人工盲评、冻结与导出

- `baseline`、`compare`、`holdout` 生成本批的 `packet.json`。评审只收到这份文件，其中有随机匿名 ID、源文、可选词稿或术语、译稿和评分标准。运行目录、请求日志、候选身份和候选文件由实验操作者或保管者管理。`review <批名>` 可重新生成同一份匿名材料。
- 对 `manual` 模式，为每份译稿用匿名 ID 填写一行评分。顶层字段为 `packetSha256`（原样抄录）、`reviewer` 和 `rows`。每行有 `blindId` 和 `scores`。`scores` 以评分项 ID 为键，每项填 `{"value": 0.75, "evidence": "引用原句和译文说明依据"}`。缺稿或不可评分时让 `scores` 为 `null`。准备好后运行 `experiment score <批名> <scores.json>`。如需多人裁决，保管者先在盲态留存原始评分与裁决依据，再导入一份定稿。`score` 锁定后，`unblind` 才能查看匿名 ID 与论文、重复、试验臂的对应关系及分组结果。
- `lock <候选 ID>` 只接受通过并解盲的开发候选，每个运行目录只能冻结一次。它关闭该目录中的开发迭代，并固定基线、候选和留出清单摘要。`holdout` 通过预检后，在保管者账本中为本次运行占用留出清单摘要、论文 ID 及源文摘要，再执行两臂对照。同一账本拒绝其他运行使用重叠的留出材料。真实实验使用保管者长期保存的账本目录，默认 `~/.paper-studio/eval-holdouts`。团队可在登记前把 `PAPER_EVAL_HOLDOUT_LEDGER` 指向同一个私有目录，沿用稳定的论文 ID。模拟与真实传输使用各自的登记空间。重跑同一执行命令可恢复断点，使用原批次计划及已入账响应。遇到用量未知时保留预留并停止。
- `decide adopt <理由>` 需要留出通过；`decide keep-baseline <理由>` 可记录留出未通过、预算不足或主动终止。决策写入运行记录，`src/paper-prompts.ts` 由团队另行维护。`export` 可在任一阶段导出私有的 `experiment.json`，包含配置、提示词快照和差异、逐例译稿和费用、锁定评分、解盲后的对应关系、停机事件和最终决定。已决策但未解盲的批次会在私有的 `terminalAudit` 中保存试次与费用的对应关系，以便审计终止的运行。尚未作出决策时 `decision` 为 `null`。每次导出会刷新同一文件。

## 配置计量 Pi 传输

使用以下 `transport` 字段替换模拟传输，选择 `manual` 评分即可用同样的命令接入受控的 Pi 翻译子 Agent。此入口按登记的源文和可选辅助材料做文件级翻译或修订。

```json
{
  "mode": "pi",
  "model": "your-model-id",
  "tools": ["read", "write"],
  "baseUrl": "https://provider.example/v1",
  "keyEnv": "PAPER_EVAL_API_KEY",
  "rates": {"input": 2, "output": 8},
  "contextWindow": 32768,
  "maxInputBytes": 14000,
  "maxOutputTokens": 2048,
  "maxRequestsPerTrial": 5
}
```

模型路由需提供 `/models` 和 OpenAI 兼容的流式 `/chat/completions`，在响应中提供模型标识，并在结束帧之后、`[DONE]` 之前返回一条 `choices` 为空的最终计费用量帧。缺失、截断或多条最终用量帧不结算，保留预留并停止。请求 `model` 是目录中的模型 ID，响应默认也须报告同一 ID。如果路由返回不同的固定版本标识，用 `responseModel` 登记该标识。响应模型与登记不符会停止该批，账本保留实际标识。默认发送 `max_completion_tokens`。接受旧字段的路由可设置 `"completionTokenField": "max_tokens"`。需要 DeepSeek 请求字段来关闭推理的路由可设置 `"disableThinking": true`。可在登记前设置 `requestTimeoutMs`（1,000–300,000，默认 120,000），限制单次请求等待响应头和完整响应流的总时间；它不增加请求额度，也不启用重试。

使用当前账户适用的最高费率，`rates` 以每百万 token 的人民币计价，费率表中的数字仅为示意。包括工具 schema 和工具读写结果的序列化请求须满足 `maxInputBytes`，运行器另留 1024 字节开销余量。`maxRequestsPerTrial` 是每份译稿可用的模型请求次数。已计费的截断、内容过滤或达到单例请求上限会记录为无效译稿，同批其他试次继续执行。Pi 工具可选 `read`、`write`、`edit`，其中 `read` 和 `write` 为必需。工具读取范围为 `inputs/source/paper.txt`、可选的 `inputs/source/glossary.txt` 与 `inputs/source/draft.txt` 以及译稿。`task` 要求把完整译稿写到 `output/fragments/translation.txt`，该文件是可写产物。

凭据通过 `keyEnv` 指定的环境变量读取。批准批次后，在 `baseline`、`compare` 或 `holdout` 命令附加 `--allow-live`，允许向已登记路由发送材料。缺少授权开关的执行尝试会记入 `stops`。账本存在费用未明的请求时，批次在读取留出和派发前暂停，并保留预留金额。计量 Pi 在读取响应正文前，把 HTTP 状态、收头时间和供应商提供的 `request-id` / `x-request-id`（如有）保存到私有账本，导出为 `responseReceipt`。这是对账线索，不是费用证明或可回放响应；若在收到响应头之前超时，此字段仍为空。登记、评分、解盲、决策和导出均在本地完成。费用为按注册费率和响应报告用量算出的本地估计，最后以供应方账单为准。
