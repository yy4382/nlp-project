// Exploratory candidate round on the GLU translator draft, added after the registered
// runner stopped with unstable-baseline. It shares the ledger and never changes the
// default prompt, the final holdout, or the full-paper gates.
import { randomInt, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { saveJson } from '../src/workspace.ts'
import { gradeShort, type Grade } from './iteration-grading.ts'
import { IterationState, IterationStop } from './iteration-state.ts'
import type { TranslationCase } from './iterate-translation.ts'
import { trainingStateRule } from './translation-variants.ts'

export const plan = {
  candidate: 'baseline translator + trainingStateRule (the first prepared edit)',
  draftRepeats: 4,
  shortRepeats: 2,
  rule: 'Promising only if all 4 candidate drafts pass every check and no short regression case or check that passed at baseline fails with the candidate. Baseline drafts: the 4 stored baseline-draft rows. Default prompt, final holdout and full-paper gates are untouched.',
}

type Completion = { translation: string | null; status: string }
type Trial = { blindId: string; key: string; repeat: number; version: 'before' | 'after' }
type Row = { key: string; repeat: number; version: string; status: string; grade: Grade }
export type DraftCandidateOptions = {
  suite: { draft: TranslationCase; regressions: TranslationCase[] }
  baseline: string; baselineDrafts: Row[]
  translate: (id: string, test: TranslationCase, prompt: string) => Promise<Completion>
  grade?: typeof gradeShort
}

function stable(score: typeof gradeShort, test: TranslationCase, completion: Completion): Grade {
  const text = completion.status === 'ok' ? completion.translation : null
  const [first, second] = [score(test.sample, text), score(test.sample, text)]
  return JSON.stringify(first) === JSON.stringify(second) ? first : { verdict: 'uncertain', checks: [] }
}

function passedChecks(row: Row) {
  return new Set(row.grade.checks.filter(check => check.verdict === 'pass').map(check => check.id))
}

export async function runDraftCandidate(state: IterationState, options: DraftCandidateOptions) {
  const { suite, baseline, baselineDrafts, grade = gradeShort } = options
  const finished = state.get<ReturnType<typeof decide>>('explore/finished')
  if (finished) return finished
  if (baselineDrafts.length !== plan.draftRepeats) throw new IterationStop('baseline-missing', '缺少 4 份已评分的初稿基线。')
  const candidate = baseline + '\n' + trainingStateRule
  const registered = state.get<typeof plan & { candidate: string }>('explore/plan')
  if (registered && registered.candidate !== candidate) throw new IterationStop('configuration-changed', '候选提示词与登记时不同。')
  if (!registered) state.put('explore/plan', { ...plan, candidate, registeredAt: new Date().toISOString() })
  let trials = state.get<Trial[]>('explore/trials')
  if (!trials) {
    trials = [
      ...Array.from({ length: plan.draftRepeats }, (_, i) => ({ key: suite.draft.key, repeat: i + 1, version: 'after' as const })),
      ...suite.regressions.flatMap(test => (['before', 'after'] as const).flatMap(version =>
        Array.from({ length: plan.shortRepeats }, (_, i) => ({ key: test.key, repeat: i + 1, version })))),
    ].map(trial => ({ ...trial, blindId: randomUUID() }))
    for (let i = trials.length - 1; i > 0; i--) {
      const j = randomInt(i + 1)
      ;[trials[i], trials[j]] = [trials[j], trials[i]]
    }
    state.put('explore/trials', trials)
  }
  const cases = [suite.draft, ...suite.regressions]
  const blind = []
  for (const trial of trials) {
    const test = cases.find(item => item.key === trial.key)!
    const id = `explore-round-1/${trial.blindId}`
    let row = state.get<{ blindId: string; key: string; status: string; translation: string | null; grade: Grade }>(`score/${id}`)
    if (!row) {
      const completion = await options.translate(id, test, trial.version === 'after' ? candidate : baseline)
      row = { blindId: trial.blindId, key: trial.key, status: completion.status, translation: completion.translation, grade: stable(grade, test, completion) }
      state.put(`score/${id}`, row)
    }
    blind.push(row)
  }
  const output = join(state.directory, 'batches', 'explore-round-1')
  await mkdir(output, { recursive: true, mode: 0o700 })
  await saveJson(join(output, 'blind-scores.json'), blind)
  await saveJson(join(output, 'version-map.json'), trials)
  const rows: Row[] = blind.map((row, i) => ({ key: row.key, repeat: trials[i].repeat, version: trials[i].version, status: row.status, grade: row.grade }))
  const result = decide(rows, baselineDrafts, suite.draft.key, candidate)
  await saveJson(join(state.directory, 'explore-round-1.json'), { plan: state.get('explore/plan'), ...result })
  state.put('explore/finished', result)
  return result
}

export function decide(rows: Row[], baselineDrafts: Row[], draftKey: string, candidate: string) {
  const drafts = rows.filter(row => row.key === draftKey)
  const shorts = rows.filter(row => row.key !== draftKey)
  const clean = (row: Row) => row.status === 'ok' && row.grade.verdict === 'pass'
  const regressions = shorts.filter(row => row.version === 'before').flatMap(before => {
    const after = shorts.find(row => row.version === 'after' && row.key === before.key && row.repeat === before.repeat)!
    const lost = [...passedChecks(before)].filter(id => !passedChecks(after).has(id))
    return clean(before) && !clean(after) || lost.length ? [{ case: before.key, repeat: before.repeat, lost, after: after.grade.verdict }] : []
  })
  const measurable = shorts.every(row => row.status === 'ok' && ['pass', 'fail'].includes(row.grade.verdict)) &&
    drafts.every(row => row.status === 'ok' && row.grade.verdict !== 'uncertain')
  const candidatePass = drafts.filter(clean).length
  const verdict = !measurable ? 'insufficient-evidence'
    : candidatePass === plan.draftRepeats && regressions.length === 0 ? 'promising' : 'not-promising'
  const failures = (list: Row[]) => list.filter(row => !clean(row)).map(row => ({ status: row.status, verdict: row.grade.verdict,
    checks: row.grade.checks.filter(check => check.verdict !== 'pass').map(check => check.id) }))
  return {
    verdict, candidate,
    draft: { baselinePass: baselineDrafts.filter(clean).length, candidatePass, total: plan.draftRepeats,
      baselineFailures: failures(baselineDrafts), candidateFailures: failures(drafts) },
    shortRegressions: regressions,
    shortPass: { before: shorts.filter(row => row.version === 'before' && clean(row)).length,
      after: shorts.filter(row => row.version === 'after' && clean(row)).length, each: shorts.length / 2 },
  }
}

if (import.meta.main) {
  console.error('此历史实验入口已停用。新实验请运行 node evals/iterate-translation.ts experiment --help。')
  process.exitCode = 1
}
