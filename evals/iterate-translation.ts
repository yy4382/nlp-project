import { createHash, randomInt, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { paperPrompts } from '../src/paper-prompts.ts'
import { saveJson } from '../src/workspace.ts'
import { gradeShort, validationCases, type Grade } from './iteration-grading.ts'
import { withIterationState, IterationState, IterationStop } from './iteration-state.ts'
import { IterationTransport } from './iteration-transport.ts'
import { fullPapers, fullTrial, gluDraftTrial, gluWorkflowTrial, promoteTranslator, translatorFile } from './iteration-paper.ts'
import { readShortCases, relay, type ShortSample } from './short-translation.ts'
import { historicalBaselinePrompts, trainingStateRule } from './translation-variants.ts'
import { experimentCli } from './translation-experiment.ts'

const directory = fileURLToPath(new URL('../local/prompt-eval/iteration', import.meta.url))
// ¥0.0127296 + ¥0.027968 in context runs, plus two unknown attempts at ¥0.016384 each.
export const approvedBudget = { cap: 5_000_000, opening: 73_466 }
const baselineRepeats = 2
const expandedRepeats = 4
const defaults = { maxRounds: 3, minGain: 0.10 }
const policyFiles = [
  './iterate-translation.ts', './iteration-state.ts', './iteration-grading.ts', './iteration-transport.ts',
  './iteration-paper.ts', './grade.py', './paper-translation.ts', './short-translation.ts', './translation-variants.ts',
  './translation-cases/tune.jsonl', './translation-cases/context.jsonl', './translation-cases/holdout.jsonl',
  '../src/agent.ts', '../src/pi-profile.ts', '../src/pi-files.ts', '../src/source.ts',
  '../src/tex-compiler.ts', '../src/workspace.ts', '../pnpm-lock.yaml',
]
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

export type TranslationCase = { key: string; sample: ShortSample; route: 'short' | 'pi' | 'glu-workflow' | 'glu-draft' }
type Completion = { translation: string | null; status: string }
type Scored = { key: string; repeat: number; version: string; grade: Grade; status: string }
type Proposal = { rule: string; reason: string }
type Baseline = { translator: string; coordinator: string; sourceHash: string }
type FullResult = { route: string; passed: boolean; checks: Record<string, boolean>; evidence: Record<string, string | null>; artifact?: string }
type Limits = { maxRounds: number; minGain: number }
export type Suite = {
  calibration: { sample: ShortSample; output: string; expected: Grade['verdict'] }[]
  replay: TranslationCase; workflowReplay?: TranslationCase;
  tune: TranslationCase[]; validation: TranslationCase[]; holdout: () => Promise<TranslationCase[]>
}
export type IterationOptions = {
  suite: Suite; identity: string; baseline: Baseline; mode: 'relay' | 'simulated'; resume: boolean; limits?: Limits;
  budget?: typeof approvedBudget;
  translate: (id: string, test: TranslationCase, prompt: string) => Promise<Completion>;
  grade?: typeof gradeShort;
  full: (id: string, paper: typeof fullPapers[number], prompts: typeof paperPrompts) => Promise<FullResult>;
  promote: (baseline: Baseline, prompt: string) => Promise<void>;
}

const asShort = (sample: ShortSample): TranslationCase => ({ key: sample.id, sample, route: 'short' })
export async function makeIterationSuite(): Promise<Suite> {
  const [tune, context] = await Promise.all([readShortCases('tune'), readShortCases('context')])
  const sentence = context.find(sample => sample.id === 'C00')!
  const fullIntroduction = context.find(sample => sample.id === 'C01')!
  const counterexample = context.find(sample => sample.id === 'C02')!
  const learned = 'FFN 接收一个向量 $x$（序列中某一位置的隐藏表示），并将其通过两个学习到的线性变换（由矩阵 $W_1$ 和 $W_2$ 以及偏置向量 $b_1$ 和 $b_2$ 表示）。'
  const trainable = String.raw`\section{模型参数}
前馈块通过两个可学习的线性变换将 $x$ 映射，分别由 $W_1$ 和 $W_2$ 表示。训练前，二者均以随机方式初始化；此处不指定它们的最终取值。一个单独的投影 $P$ 已在源语料上学习得到，并在当前训练阶段保持固定。
\begin{equation}
y = P W_2 W_1 x
\end{equation}
本阶段仅更新 $W_1$ 和 $W_2$。`
  return {
    calibration: [
      { sample: sentence, output: learned, expected: 'pass' },
      { sample: sentence, output: learned.replace('隐藏表示', '隐表示'), expected: 'pass' },
      { sample: sentence, output: learned.replace('学习到的', '可学习的'), expected: 'fail' },
      { sample: counterexample, output: trainable, expected: 'pass' },
      { sample: counterexample, output: trainable.replace('可学习的', '训练得到的'), expected: 'fail' },
      { sample: counterexample, output: trainable.replace('P W_2 W_1', 'P W_1 W_2'), expected: 'fail' },
    ],
    replay: { key: 'GLU-file', sample: fullIntroduction, route: 'pi' },
    workflowReplay: { key: 'GLU-draft', sample: fullIntroduction, route: 'glu-draft' },
    tune: [...tune.filter(sample => sample.text !== sentence.text), ...context].map(asShort), validation: validationCases.map(asShort),
    holdout: async () => (await readShortCases('holdout')).map(asShort),
  }
}

// The proposer only receives a category from the adjustment results. No paper text or
// verdict details from either validation split enter the edit, and it needs no model call.
const edits: Proposal[] = [
  { rule: trainingStateRule, reason: '区分已经取得的训练结果与可训练的性质。' },
  { rule: '提交译稿前，逐处核对描述参数或表示的过去分词，明确其所指的是已形成的状态、训练过程还是架构允许的能力。', reason: '保存前针对参数状态进行语义核对。' },
  { rule: '翻译描述模型组件的句子时，用周围句子确定参数的训练阶段和冻结状态，并在译文中保留该时间关系。', reason: '通过训练阶段和上下文判断状态。' },
]
function stableGrade(score: typeof gradeShort, sample: ShortSample, translation: string | null) {
  const first = score(sample, translation)
  const second = score(sample, translation)
  const agrees = JSON.stringify(first) === JSON.stringify(second)
  return { grade: agrees ? first : { verdict: 'uncertain', checks: [] } satisfies Grade, agrees, readings: [first, second] }
}

function targetError(row: Scored) {
  return row.grade.verdict === 'fail' && row.grade.checks.some(check => check.id === 'training-result' && check.verdict === 'fail') &&
    row.grade.checks.every(check => check.id === 'training-result' || check.verdict === 'pass')
}

function measurable(rows: Scored[]) {
  return rows.every(row => row.status === 'ok' && ['pass', 'fail'].includes(row.grade.verdict))
}

function statistics(rows: Scored[]) {
  const byRepeat = new Map<number, Scored[]>()
  for (const row of rows) byRepeat.set(row.repeat, [...(byRepeat.get(row.repeat) ?? []), row])
  const rates = [...byRepeat.values()].map(group => group.filter(row => row.grade.verdict === 'pass').length / group.length)
  const counts = { pass: 0, fail: 0, uncertain: 0, invalid: 0 }
  for (const row of rows) counts[row.grade.verdict]++
  return { counts, mean: counts.pass / rows.length, repeatRates: rates, range: Math.max(...rates) - Math.min(...rates) }
}

function makesProgress(rows: Scored[], target: string, minGain: number) {
  const before = rows.filter(row => row.version === 'before')
  const after = rows.filter(row => row.version === 'after')
  const left = statistics(before)
  const right = statistics(after)
  const gain = right.mean - left.mean
  const targetBefore = before.filter(row => row.key === target)
  const targetAfter = after.filter(row => row.key === target)
  const regressed = before.some(row => {
    const trial = after.find(compared => compared.key === row.key && compared.repeat === row.repeat)!
    return (row.grade.verdict === 'pass' && trial.grade.verdict !== 'pass') ||
      row.grade.checks.some(check => check.verdict === 'pass' && !trial.grade.checks.some(item => item.id === check.id && item.verdict === 'pass'))
  })
  return { before: left, after: right, gain, regressed,
    accepted: measurable(rows) && targetBefore.length > 0 && targetBefore.every(targetError) &&
      targetAfter.every(row => row.grade.verdict === 'pass') && gain + 1e-9 >= minGain && gain > Math.max(left.range, right.range) + 1e-9 && !regressed }
}

export async function runIteration(state: IterationState, options: IterationOptions) {
  const { suite, identity, resume, mode, grade = gradeShort, baseline, limits = defaults, budget = approvedBudget } = options
  if (!Number.isInteger(limits.maxRounds) || limits.maxRounds < 1 || limits.maxRounds > 20 ||
      !Number.isFinite(limits.minGain) || limits.minGain <= 0 || limits.minGain > 1) throw new Error('轮次或最小改进幅度无效。')
  type Config = { identity: string; limits: Limits; baseline: Baseline; mode: string }
  const initialConfig = state.get<Config>('config')
  if (resume !== Boolean(initialConfig)) throw new IterationStop('resume-mode', initialConfig ? '已有运行，请用 --resume。' : '没有可续跑的记录。')
  const initialReport = state.get<ReturnType<typeof summary>>('finished')
  // A completed introduction-only run can be extended once. Its requests and verdicts
  // remain intact, and the added work uses the same locked, cumulative budget.
  const extend = !!(suite.workflowReplay && initialReport?.final && initialReport.reason === 'baseline-saturated')
  const configKey = extend ? 'config/workflow-continuation' : 'config'
  const finishedKey = extend ? 'finished/workflow-continuation' : 'finished'
  const config = extend ? state.get<Config>(configKey) : initialConfig
  const executed = config ?? initialConfig
  if (executed && (mode !== executed.mode || JSON.stringify(limits) !== JSON.stringify(executed.limits) ||
        (config !== undefined && identity !== config.identity))) {
    throw new IterationStop('configuration-changed', '评测代码、样例、模式或门槛在上次运行后改变。')
  }
  const original: Baseline = executed?.baseline ?? baseline
  const finished = state.get<ReturnType<typeof summary>>(finishedKey)
  if (finished) return finished
  if (!config) {
    if (extend) {
      if (baseline.sourceHash !== original.sourceHash) throw new IterationStop('source-changed', '无法用不同的默认提示词延续原对照。')
      await saveJson(join(state.directory, 'report.introduction-only.json'), initialReport)
    }
    if (!state.get('budget')) state.put('budget', budget)
    state.put(configKey, { identity, limits, baseline: original, mode, model: relay.model, provider: 'apikey-fan' })
  }
  const rounds: unknown[] = []
  const diagnostics: Record<string, unknown> = extend ? { introductionOnly: initialReport?.diagnostics.replay } : {}
  let phase = 'calibration'
  let accepted = original.translator
  let promoted = false

  function summary(reason: string, detail: string, final: boolean) {
    return { mode, provider: 'apikey-fan', model: relay.model, phase, reason, detail, final, promoted,
      estimatedAccountingMicroCny: state.accounting(), diagnostics, rounds,
      prompts: { baseline: original.translator, testedCandidate: accepted === original.translator ? null : accepted,
        selected: promoted ? accepted : original.translator } }
  }
  async function report(reason: string, detail: string, final = true) {
    const result = summary(reason, detail, final)
    await saveJson(join(state.directory, 'report.json'), result)
    if (final) state.put(finishedKey, result)
    return result
  }

  async function evaluate(batch: string, cases: TranslationCase[], versions: Record<string, string>, repeats: number) {
    type Trial = { blindId: string; key: string; repeat: number; version: string }
    let assignments = state.get<Trial[]>(`batch/${batch}`)
    if (!assignments) {
      assignments = cases.flatMap(test => Object.keys(versions).flatMap(version => Array.from({ length: repeats }, (_, repeat) => ({
        blindId: randomUUID(), key: test.key, repeat: repeat + 1, version,
      }))))
      for (let i = assignments.length - 1; i > 0; i--) {
        const j = randomInt(i + 1)
        ;[assignments[i], assignments[j]] = [assignments[j], assignments[i]]
      }
      state.put(`batch/${batch}`, assignments)
    }
    const results = []
    for (const trial of assignments) {
      const test = cases.find(test => test.key === trial.key)!
      const id = `${batch}/${trial.blindId}`
      let row = state.get<{ blindId: string; key: string; repeat: number; status: string; source: string; translation: string | null; assessment: ReturnType<typeof stableGrade> }>(`score/${id}`)
      if (!row) {
        const completion = await options.translate(id, test, versions[trial.version])
        const assessment = stableGrade(grade, test.sample, completion.status === 'ok' ? completion.translation : null)
        row = { blindId: trial.blindId, key: trial.key, repeat: trial.repeat, status: completion.status,
          source: test.sample.text, translation: completion.translation, assessment }
        state.put(`score/${id}`, row)
      }
      results.push(row)
    }
    const output = join(state.directory, 'batches', batch)
    await mkdir(output, { recursive: true, mode: 0o700 })
    await saveJson(join(output, 'blind-scores.json'), results)
    await saveJson(join(output, 'version-map.json'), assignments)
    return results.map((row, index) => ({ key: row.key, repeat: row.repeat, status: row.status, grade: row.assessment.grade, version: assignments[index].version }))
  }

  async function checkBaseline(name: string, cases: TranslationCase[], target: string, repeats: number) {
    const first = await evaluate(name, cases, { before: original.translator }, repeats)
    const targets = first.filter(row => row.key === target)
    const mixed = targets.some(targetError) && !targets.every(targetError)
    if (repeats === expandedRepeats || !measurable(first) || (!mixed && statistics(first).range + 1e-9 < limits.minGain)) return first
    const more = await evaluate(`${name}-confirm`, cases, { before: original.translator }, expandedRepeats - repeats)
    return [...first, ...more.map(row => ({ ...row, repeat: row.repeat + repeats }))]
  }

  try {
    state.assertNoUnknown()
    const calibration = suite.calibration.map(item => ({ ...item, score: stableGrade(grade, item.sample, item.output) }))
    await saveJson(join(state.directory, extend ? 'calibration.workflow-continuation.json' : 'calibration.json'), calibration)
    if (calibration.some(item => !item.score.agrees || item.expected !== item.score.grade.verdict)) {
      return await report('grader-unstable', '盲评器重复评分不一致，或未通过已核对译文和反例校准。')
    }
    phase = 'reproduction'
    let target = suite.replay
    let replay = extend ? [] : await checkBaseline('baseline-replay', [target], target.key, baselineRepeats)
    if (replay.length) diagnostics.replay = statistics(replay)
    if (suite.workflowReplay && (extend || (measurable(replay) && !replay.every(targetError)))) {
      phase = 'workflow-reproduction'
      target = suite.workflowReplay
      replay = await checkBaseline(target.route === 'glu-draft' ? 'baseline-draft' : 'baseline-workflow', [target], target.key, baselineRepeats)
      diagnostics.workflowReplay = statistics(replay)
    }
    if (replay.every(row => row.grade.verdict === 'pass')) {
      return target.route !== 'pi'
        ? await report('workflow-baseline-saturated', target.route === 'glu-draft' ? '整篇 GLU 翻译初稿的基线重复通过，保留基线。' : '整篇 GLU 工作流的基线重复通过，保留基线。')
        : await report('baseline-saturated', '基线两次均通过 GLU 文件任务，当前复现范围没有可优化的信号。')
    }
    if (!measurable(replay)) return await report('insufficient-evidence', '复现任务输出或判分不确定，无法区分翻译错误和执行问题。')
    if (!replay.every(targetError)) return await report('unstable-baseline', '基线的目标误译未能稳定复现。')
    const repeats = replay.length
    phase = 'baseline'
    const validationTarget = suite.validation[0].key
    const validationBefore = await checkBaseline('baseline-validation', suite.validation, validationTarget, repeats)
    const validationStats = statistics(validationBefore)
    diagnostics.validation = validationStats
    if (!measurable(validationBefore)) return await report('insufficient-evidence', '验证集上存在执行失败或无可靠语义结论的样本。')
    if (!validationBefore.filter(row => row.key === validationTarget).every(targetError)) {
      return await report('validation-no-headroom', '独立验证集的目标错误没有重复复现，无法检验候选能否泛化。')
    }
    if (validationStats.range + 1e-9 >= limits.minGain) return await report('unstable-baseline', '验证集的基线波动超过启用迭代的门槛。')
    const tuneCases = [target, ...suite.tune]
    const regressionBaseline = await evaluate('baseline-adjustment', suite.tune, { before: original.translator }, repeats)
    let tuneBefore = [...replay, ...regressionBaseline]
    if (measurable(tuneBefore) && repeats < expandedRepeats && statistics(tuneBefore).range + 1e-9 >= limits.minGain) {
      const extra = await evaluate('baseline-adjustment-confirm', tuneCases, { before: original.translator }, expandedRepeats - repeats)
      tuneBefore = [...tuneBefore, ...extra.map(row => ({ ...row, repeat: row.repeat + repeats }))]
    }
    const tuneStats = statistics(tuneBefore)
    diagnostics.adjustment = tuneStats
    diagnostics.baselineNoise = Math.max(tuneStats.range, validationStats.range)
    if (!measurable(tuneBefore) || tuneStats.range + 1e-9 >= limits.minGain ||
        !tuneBefore.filter(row => row.key === target.key).every(targetError)) {
      return await report('unstable-baseline', '调整集的基线波动或不确定评分超过门槛，或目标错误未能重复复现。')
    }

    // Measured unit costs from the baseline batches, so a stage starts only when it can finish.
    const perTrial = (batches: string[], trials: number) => trials ? batches.reduce((total, batch) => total + state.spent(batch + '/'), 0) / trials : 0
    const targetBatch = target.route === 'pi' ? 'baseline-replay' : target.route === 'glu-draft' ? 'baseline-draft' : 'baseline-workflow'
    const targetUnit = perTrial([targetBatch, targetBatch + '-confirm'], replay.length)
    const shortUnit = perTrial(['baseline-adjustment', 'baseline-adjustment-confirm', 'baseline-validation', 'baseline-validation-confirm'],
      regressionBaseline.length + validationBefore.length)
    const affordable = (estimate: number) => state.accounting().remaining >= Math.ceil(estimate * 1.25)
    // Full-paper gates cost at least as much as the most expensive finished whole-paper baseline.
    const wholePaper = (state.get<{ blindId: string }[]>('batch/baseline-workflow') ?? [])
      .filter(trial => state.get<{ finished: boolean }>(`baseline-workflow/${trial.blindId}`)?.finished)
      .map(trial => state.spent(`baseline-workflow/${trial.blindId}/`))
    const fullUnit = Math.max(targetUnit, ...wholePaper)
    diagnostics.unitCostMicroCny = { target: Math.round(targetUnit), short: Math.round(shortUnit), fullPaper: Math.round(fullUnit) }

    phase = 'rounds'
    let stalls = 0
    for (let round = 1; round <= limits.maxRounds; round++) {
      // Proposal selection only sees adjustment evidence. Reconstruct the same choices
      // from the fixed stage checkpoints after restart.
      const misses = tuneBefore.filter(targetError).length
      const edit = edits.find(option => !accepted.includes(option.rule) && !state.get(`tried/${hash(option.rule)}`))
      const planned = state.get<Proposal>(`proposal/${round}`) ?? (edit && {
        rule: edit.rule, reason: `调整集共确认 ${misses} 次训练状态误译。${edit.reason}`,
      })
      if (!planned) break
      // Every round compares against the unchanged baseline, so the baseline runs serve as its before arm.
      if (!state.get(`proposal/${round}`) && !affordable(targetUnit * repeats + shortUnit * (suite.tune.length + suite.validation.length) * repeats)) {
        return await report('budget-insufficient', `剩余额度不足以完成第 ${round} 轮候选对照，已在发送前停止。`, false)
      }
      state.put(`proposal/${round}`, planned)
      state.put(`tried/${hash(planned.rule)}`, true)
      const next = accepted + '\n' + planned.rule
      const versions = { before: accepted, after: next }
      const adjustment = [...tuneBefore, ...await evaluate(`round-${round}-adjustment`, tuneCases, { after: next }, tuneBefore.length / tuneCases.length)]
      const validation = [...validationBefore, ...await evaluate(`round-${round}-validation`, suite.validation, { after: next }, validationBefore.length / suite.validation.length)]
      const tuneDecision = makesProgress(adjustment, target.key, limits.minGain)
      const validationDecision = makesProgress(validation, suite.validation[0].key, limits.minGain)
      const adopt = tuneDecision.accepted && validationDecision.accepted
      const roundResult = { round, change: { added: planned.rule, reason: planned.reason }, prompts: versions,
        decision: adopt ? 'accept' : 'revert', adjustment: tuneDecision, validation: validationDecision }
      rounds.push(roundResult)
      await saveJson(join(state.directory, `round-${round}.json`), roundResult)
      if (adopt) {
        accepted = next
        // The targeted error is now gone on both splits. Freeze the tested version for the one-time holdout.
        break
      }
      const failures = adjustment.filter(row => row.version === 'after' && row.grade.verdict !== 'pass')
      diagnostics.remainingAdjustmentFailures = failures.map(row => ({ case: row.key, kind: row.status !== 'ok' ? 'execution'
        : row.grade.verdict === 'uncertain' ? 'ambiguous-or-grader' : 'translation-or-structure' }))
      if (++stalls >= 2) break
    }
    if (accepted === original.translator) return await report('no-measurable-gain', '候选未同时改善调整集和验证集，保留原始基线。')

    phase = 'holdout'
    state.put('frozen', accepted)
    const holdout = await evaluate('final-holdout', await suite.holdout(), { before: original.translator, after: accepted }, repeats)
    diagnostics.holdout = { before: statistics(holdout.filter(row => row.version === 'before')), after: statistics(holdout.filter(row => row.version === 'after')) }
    const independentlyFixed = ['H01', 'H03'].some(key => {
      const before = holdout.filter(row => row.version === 'before' && row.key === key)
      return before.length > 0 && before.every(targetError)
    })
    if (!measurable(holdout) || !independentlyFixed || holdout.some(row => row.version === 'after' && row.grade.verdict !== 'pass')) {
      return await report('holdout-gate', '独立留出集没有确认可重复的修正，或出现了回归和不确定结果。')
    }

    phase = 'full-paper'
    if (!state.get('full/started') && !affordable(fullUnit * fullPapers.length)) {
      return await report('budget-insufficient', '候选已通过留出集，但剩余额度不足以完成两篇整篇验收，已在发送前停止。', false)
    }
    state.put('full/started', true)
    const full: FullResult[] = []
    for (const paper of fullPapers) {
      const id = `full/${paper.split}`
      const result = await state.job(id, () => options.full(id, paper, { coordinator: original.coordinator, translator: accepted }))
      full.push(result)
      diagnostics.fullPaper = full
    }
    if (!full.every(item => item.passed)) return await report('full-paper-gate', '整篇评测有编译、来源路线或关键内容检查未通过。')
    phase = 'promotion'
    if (mode === 'relay') {
      await options.promote(original, accepted)
      promoted = true
    }
    return await report('accepted', mode === 'relay' ? '候选通过全部验收，已写入默认提示词。' : '模拟候选通过全部验收。')
  } catch (error) {
    if (error instanceof IterationStop) return report(error.reason, error.message, false)
    await report('execution-error', '执行器出现未处理的本地错误。已保留预算和各阶段检查点。', false)
    throw error
  }
}

if (import.meta.main && process.argv[2] === 'experiment') {
  try { await experimentCli(process.argv.slice(3)) }
  catch (error) {
    console.error(error instanceof Error ? error.message : '实验执行失败。')
    process.exitCode = 1
  }
} else if (import.meta.main) {
  try {
    const [command = '--dry-run', ...args] = process.argv.slice(2)
    if (!['--dry-run', '--execute', '--resume'].includes(command) || args.length > 2 || (args.length && args[0] !== '--max-rounds') || args.length === 1) {
      throw new Error('用法：node evals/iterate-translation.ts --dry-run | --execute | --resume [--max-rounds N]')
    }
    const limits = { ...defaults, maxRounds: args.length ? Number(args[1]) : defaults.maxRounds }
    if (!Number.isInteger(limits.maxRounds) || limits.maxRounds < 1 || limits.maxRounds > 20) throw new Error('轮次须为 1–20 的整数。')
    const historicalBaselineActive = paperPrompts.translator === historicalBaselinePrompts.translator
    if (command !== '--dry-run' && !historicalBaselineActive) {
      throw new IterationStop('historical-baseline-only', '该入口只适用于规则升级前的历史基线。当前版本仅支持离线预览；新一轮需登记新的样例、候选及预算。')
    }
    const suite = await makeIterationSuite()
    const identity = hash(JSON.stringify(await Promise.all(policyFiles.map(file => readFile(new URL(file, import.meta.url)).then(hash)))))
    if (command === '--dry-run') {
      console.log(JSON.stringify({ mode: 'dry-run', provider: 'apikey-fan', model: relay.model,
        limits, sent: 0, historicalBaselineActive, historicalBudgetCny: 5, openingCommitmentCny: approvedBudget.opening / 1_000_000,
        reproduction: [suite.replay.key, suite.workflowReplay?.key].filter(Boolean),
        adjustmentRegressions: suite.tune.map(test => test.key),
        validationCases: suite.validation.map(test => test.key), finalHoldoutCount: 6,
        fullPapers, state: directory, policySha256: identity }, null, 2))
    } else {
      const result = await withIterationState(directory, async state => {
        const saved = state.get<{ baseline: Baseline; limits: Limits }>('config')
        const baseline = { ...paperPrompts, sourceHash: hash(await readFile(translatorFile)) }
        if (saved && baseline.sourceHash !== saved.baseline.sourceHash && !state.get('finished') && !state.get('frozen')) {
          throw new IterationStop('source-changed', '默认提示词源文件已改变。')
        }
        const transport = new IterationTransport(state, process.env[relay.keyName] ?? '')
        return runIteration(state, {
          baseline, suite, identity, mode: 'relay', resume: command === '--resume', limits: args.length ? limits : saved?.limits ?? limits,
          translate: (id, test, prompt) => {
            if (test.route === 'glu-draft') {
              return state.job(id, () => gluDraftTrial(state.directory, id, { coordinator: saved?.baseline.coordinator ?? baseline.coordinator, translator: prompt }, transport))
            }
            if (test.route === 'glu-workflow') {
              return state.job(id, () => gluWorkflowTrial(state.directory, id, { coordinator: saved?.baseline.coordinator ?? baseline.coordinator, translator: prompt }, transport))
            }
            return test.route === 'pi' ? transport.replay(id, test.sample, prompt) : transport.short(id, test.sample, prompt)
          },
          full: (id, paper, prompts) => fullTrial(state.directory, id, paper, prompts, transport),
          promote: promoteTranslator,
        })
      })
      const { prompts: _prompts, rounds, diagnostics: _diagnostics, ...status } = result
      console.log(JSON.stringify({ ...status, rounds: rounds.length, report: join(directory, 'report.json') }, null, 2))
      if (!result.final) process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof IterationStop || error instanceof Error ? error.message : '迭代执行失败。')
    process.exitCode = 1
  }
}