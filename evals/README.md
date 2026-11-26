# 论文翻译提示词评测

新实验使用 `node evals/iterate-translation.ts experiment --help`。按照[配置与执行指南](experiment-examples/README.md)，可用两套本地样例演练登记、盲评、冻结留出和决策，也可准备自己的论文清单与提示词文件。

## 历史迭代记录

本轮只在[默认翻译提示词](../src/paper-prompts.ts)中加一条规则：已完成训练得到的结果译为「学得的」或「通过训练得到的」；描述可训练能力时，保留「可学习」或「可训练」。协调提示词不变。历史基线和早期 `training-state` 候选保存在 [translation-variants.ts](translation-variants.ts)，与本轮最终候选分开。

## 运行和复核

从仓库根目录使用 Node.js 22.19+。以下命令只打印计划，不获取论文、不发送模型请求，也不创建计费账本：

```bash
node evals/short-translation.ts --dry-run --context --relay
```

```bash
node evals/iterate-translation.ts --dry-run
```

短样例入口使用升级前的固定基线和早期候选。自动迭代入口可预览较早的 ¥5 复现方案；升级后的默认提示词不再是该方案所需的基线，因此此版本拒绝该方案的 `--execute` 和 `--resume`。它们都不会重跑本次验收。复现本轮真实结果所用的本地分批运行器、原始账本、盲评记录和论文工作区未随源码提交。[样例、评分表与历史入口](translation-cases/README.md)中也保留了早期方案与本轮不同的门槛。

已有本地任务可直接复算整篇检查。将参数替换为含 `job.json`、`activity.jsonl` 与 `output/` 的实际任务目录；系统需有 Python 3 和 Poppler 的 `pdftotext`、`pdfinfo`。复核不调用模型：

```bash
python3 -I evals/grade.py --promotion-route tex "$TEX_JOB_DIR"
```

```bash
python3 -I evals/grade.py --promotion-route pdf "$PDF_JOB_DIR"
```

## 本轮放行证据

| 阶段 | 基线与候选 | 可得出的结论 |
| --- | --- | --- |
| GLU 委派初稿 | 1/4 → 3/4；基线复用保存稿 | 目标通过率提高 50 个百分点，未发现登记的关键回归；仍有一次误译。 |
| 独立样例：SimCLR 与 LoRA | 4/4 → 4/4 | 没有观察到关键回归。 |
| 一次性留出：H01–H06，每版每条两次 | 12/12 → 12/12 | 冻结候选保真，未测出优势。 |
| TeX 整篇：[Attention Is All You Need](https://arxiv.org/abs/1706.03762v1) | 真实交付，既定检查 10/10 | 14 页中文版，核对同版本 TeX、公式、引用、结构、表格和英语到德语/法语的 BLEU 对应。 |
| 纯 PDF 整篇：[Linguistic Regularities](https://aclanthology.org/N13-1090/) | 真实交付，既定检查 9/9 | 7 页、两张原图，核对章节、学得的词表示、词向量类比、近 40% 和 SemEval-2012 Task 2。 |

整篇正式验收复用了先前批次的译稿与来源记录，并做限定范围补验；不是从头重跑，也没有同篇基线对照。自动评分不等于全文逐句审校。详见[报告](../report.md#纯-pdf-正式验收通过并更新默认规则)。

## 下次迭代与回滚

先登记候选要解决的问题、基线、独立验证、一次性留出、整篇门槛和停机条件。留出结果不得用于同一候选的改写和复测。付费批次启动前独立批准预算；复用已有证据，不重复发送已完成的请求。计量传输在发送前预留、在收到用量后入账；结果或费用未知时保留预留并停机。历史记录的费用是本地估算，以中转站账单为准。新一轮不继承本轮的支出授权。

若需要回滚本轮措辞，只删除 `src/paper-prompts.ts` 中这次追加的规则，保留该文件其余改动。原验收机另有 Git 忽略的 `local/prompt-eval/iteration/convergence-promotion-v1.previous.ts` 和推广哈希记录；其他检出不依赖这些文件。回滚后重新运行类型检查、测试和构建。`local/`、本地环境文件、任务材料及会话日志均不进入 Git。
