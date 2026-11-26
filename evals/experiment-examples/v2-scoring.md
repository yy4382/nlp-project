# v2：论文级盲评与放行闸口

在[实验 CLI 配置](README.md)中选择 v2，可用同一入口对论文摘录执行开发 A/B 和冻结留出。这个模式采用论文级加权错误密度和中文可读性，不使用常规 `manual` 模式的加权平均门槛。评分由独立的人或 Agent 完成，CLI 负责分阶段发包、锁分、要求裁决和算分，不会自动调用评分模型。

## 登记

使用 `"rubric": {"mode":"v2"}`、`"repeats": {"development":2,"holdout":2}`，`stop` 只登记 `maxCandidates: 1` 和 `maxRequests`，不填常规加权分的门槛字段。开发集固定 4 篇、8 个摘录；留出固定 6 篇、12 个摘录。每篇论文两段，须有一致的 `domain`。留出须含预登记的常规子集，覆盖至少三个领域。清单每条在普通 `id`、`paper`、`source`、`sha256` 外添加：

```json
{"domain":"astronomy","englishWords":127,"routine":true}
```

`englishWords` 必须等于冻结 UTF-8 源文的词数。ASCII 英文字母构成词，内部连字符、直撇号、弯撇号连接的词按一个词计，数字不计。源文不附词表、历史初稿或字面评分规则。留出清单及材料继续由保管者按[冻结流程](README.md#人工盲评冻结与导出)管理，仅在锁定候选后读取。对照组与候选使用同一任务、模型和工具配置。

## 两轮独立盲评

执行 `baseline`、`compare <候选 ID>` 或 `holdout` 后，返回本批可发放的匿名文件。此后的命令如下：

```bash
node evals/iterate-translation.ts experiment review "$BATCH" --run "$RUN"
```

```bash
node evals/iterate-translation.ts experiment score "$BATCH" "$REVIEW_JSON" --run "$RUN"
```

将每个包单独交给对应评审 `a`、`b` 或裁决者 `c`；只发送该文件，不发送运行目录、工作目录、试次映射或其他评审结果。两轮包分别乱序，盲号不变。每次 `score` 即锁定一份提交，再用 `review` 查看当前待发放的包；两份中文分和需要的中文裁决都锁定后才会生成源文包。`readyToUnblind` 为 `true` 才可执行 `unblind <批名>`。一个回填文件必须覆盖所收包中的所有盲号，每个恰好一次，填原包的 `packetSha256`、`stage` 和 `reviewer`。

### 中文可读性

仅根据中文给 1–5 的整数分：5 自然清晰，4 顺畅但有少量问题，3 可理解但多处需回读，2 持续生硬影响理解，1 难以理解。`evidence` 填译文的原样引句。`grade: null` 表示不能评分。两位评审相差 0–1 分取均值；相差至少 2 分须由 `c` 独立评分并取三人中位数，缺少有效分则不视为可评分。

```json
{
  "stage":"readability", "reviewer":"a", "packetSha256":"<从包中复制>",
  "rows":[{"blindId":"<从包中复制>", "grade":{"score":4,"evidence":"两份文件分别核查。"}}]
}
```

### 语义与保真

逐个独立命题最多记录一项错误：`minor`（局部失真，主要含义可恢复）、`major`（影响理解的独立非核心命题失真）、`critical`（核心结论、关键条件或重大遗漏）。同一个命题的关联改动不要重复计数，取最高严重度，选一个主类型：`scope-negation` 范围或否定、`evidence-attribution` 证据强度或归因、`number-symbol` 数量或符号、`role-state` 角色或状态、`terminology-reference` 术语或指代、`omission-addition` 遗漏或新增、`structure-citation` 结构或引用。

每条错误的 `source` 与 `translation` 使用原样引用；确实漏译时 `translation` 可为 `null`，并用 `reason` 说明位置与原意。先完成结构、数学记号、数值、单位和引用的核查及疑点裁决，再填 `fidelityVerified: true`。无错时填 `issues: []`。缺稿、不可评分或仍有未决疑点时用 `grade: null` 并写 `reason`。有分歧、关键错误或有效性疑点的条目由 `c` 独立定稿；无需裁决的同一错误，两名评审应标同一源文和译文引句。

```json
{
  "stage":"semantics", "reviewer":"b", "packetSha256":"<从包中复制>",
  "rows":[{"blindId":"<从包中复制>", "grade":{"fidelityVerified":true,"issues":[
    {"type":"role-state", "severity":"major", "source":"remained fixed", "translation":"持续更新", "reason":"将附属诊断中的固定状态反转为持续更新。"}
  ]}}]
}
```

## 分组指标和结果

语义错误按 1/3/8 加权。每篇论文每个臂以源文总词数（每份重复译稿各计一次）作分母，计算每百英文词的加权错误 `D`；同篇全部译稿的可读性等权得到 `R`。再在论文间等权。报告保留逐论文错误数、分类型密度、常规子集、按重复的明细和独立阈值结果。任何无效或未决稿保留在交付分母，不能当作零错；批次标为 `insufficient-evidence`。

- **开发**：两臂译稿全有效，基线 `D>0`，候选整体 `D` 至少下降 10%、至少两篇改善、整体 `R` 不降。候选关键错项须能在同一摘录与重复的基线中找到同主类型、同源文引句的关键错项，否则视为新增。只有通过且解盲的候选可 `lock`。
- **留出语义**：48 份全有效，基线 `D>0`，整体 `D` 至少下降 20% 且每百词至少少 1.0 加权错；至少 4 篇改善，最多 1 篇恶化且其 `D` 涨幅不超过 1.0；至少 3 个登记领域、2 种主错误类型改善；两次重复分别改善。候选无关键错误。
- **留出中文与保真**：整体 `R` 至少提高 0.25；两臂 `R` 均至少 4.5 时允许不降。至少 4 篇 `R` 不降且任一篇降幅不超 0.5。常规子集等权 `D` 不升、`R` 不降。语义阶段保真核查须全部定稿。

留出双门槛都通过后，可 `decide qualify-candidate <理由>`，仅记录允许该候选进入独立的配对整篇验收。任一未通过可 `decide keep-baseline <理由>`。v2 不接受 `decide adopt`；整篇 TeX 与纯 PDF 验收、生产提示词更新不由摘录 CLI 执行。`export` 保存所有锁定原分、独立裁决、分组门槛和最终决定。