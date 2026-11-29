import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sha256, v2WordCount, type Sample } from '../evals/experiment-config.ts'
import type { Trial } from '../evals/experiment-review.ts'
import { summarizeV2, type V2Submission } from '../evals/experiment-v2.ts'

const entry = fileURLToPath(new URL('../evals/iterate-translation.ts', import.meta.url))
const issue = (type: 'role-state' | 'evidence-attribution' | 'number-symbol', source: string, translation: string, severity: 'minor' | 'major' | 'critical' = 'major') =>
  ({ type, severity, source, translation, reason: 'Synthetic controlled error.' })

function dataset(split: 'development' | 'holdout') {
  return Array.from({ length: split === 'development' ? 8 : 12 }, (_, index) => {
    const id = `${split}-case-${index}`
    const input = `Paper ${String.fromCharCode(97 + index + (split === 'holdout' ? 8 : 0))} ` + 'paper '.repeat(98)
    return { id, paper: `${split}-paper-${Math.floor(index / 2)}`, source: `${id}.txt`, sha256: sha256(input), input,
      terms: null, draftInput: null, routine: index % 2 === 0, englishWords: v2WordCount(input), domain: `domain-${Math.floor(index / 2) % 3}` }
  }) satisfies Sample[]
}

function comparison() {
  const samples = dataset('holdout')
  const trials: Trial[] = samples.flatMap(sample => [1, 2].flatMap(repeat => ['baseline', 'candidate'].map(arm =>
    ({ blindId: randomUUID(), caseId: sample.id, paper: sample.paper, arm, repeat }))))
  const byId = new Map(samples.map(sample => [sample.id, sample]))
  const score = (adjust?: (trial: Trial, item: { readability: number; issues: ReturnType<typeof issue>[] }) => void) => {
    const grades = new Map(trials.map(trial => {
      const sample = byId.get(trial.caseId)!
      const grade = { readability: 4.5, issues: trial.arm === 'baseline' && !sample.routine
        ? [issue('role-state', 'Paper', '译稿'), issue('evidence-attribution', 'paper', '某词')] : [] }
      adjust?.(trial, grade)
      return [trial.blindId, grade] as const
    }))
    return { trials, grades, samples }
  }
  return score
}

test('v2 retains independent paper, routine, repetition, coverage, and critical-error gates', () => {
  const score = comparison()
  const { trials, grades, samples } = score()
  const result = summarizeV2(trials, grades, samples, 'holdout')
  assert.equal(result.gate?.passed, true)
  assert.equal(result.overall?.gain, 3)
  assert.deepEqual(result.repetitionGains, [3, 3])
  assert.equal(result.papers[0].baseline.englishWords, 400)
  assert.equal(result.routine[0].baseline.D, 0)

  const read = score((trial, grade) => { if (trial.arm !== 'baseline' && trial.paper.endsWith('-0')) grade.readability = 3.5 })
  assert.equal(summarizeV2(read.trials, read.grades, read.samples, 'holdout').gate?.checks.perPaperReadability, false)
  const routine = score((trial, grade) => {
    if (trial.arm !== 'baseline' && trial.caseId.endsWith('-0')) grade.issues.push(issue('number-symbol', 'Paper', '译稿', 'minor'))
  })
  assert.equal(summarizeV2(routine.trials, routine.grades, routine.samples, 'holdout').gate?.checks.routine, false)
  const critical = score((trial, grade) => {
    if (trial.arm !== 'baseline' && trial.caseId.endsWith('-1') && trial.repeat === 1) grade.issues.push(issue('number-symbol', 'Paper', '译稿', 'critical'))
  })
  assert.equal(summarizeV2(critical.trials, critical.grades, critical.samples, 'holdout').gate?.checks.noCritical, false)
  const repeats = score((trial, grade) => { if (trial.arm === 'baseline' && trial.repeat === 2) grade.issues.length = 0 })
  assert.equal(summarizeV2(repeats.trials, repeats.grades, repeats.samples, 'holdout').gate?.checks.repeatGain, false)
  const category = score((_trial, grade) => { grade.issues = grade.issues.filter(item => item.type === 'role-state') })
  assert.equal(summarizeV2(category.trials, category.grades, category.samples, 'holdout').gate?.checks.errorSpread, false)
  const domains = samples.map(sample => ({ ...sample, domain: 'one-domain' }))
  assert.equal(summarizeV2(trials, grades, domains, 'holdout').gate?.checks.domainSpread, false)
  grades.delete(trials[0].blindId)
  const blocked = summarizeV2(trials, grades, samples, 'holdout')
  assert.equal(blocked.gate?.verdict, 'insufficient-evidence')
  assert.equal(blocked.papers[0].baseline.D, null)
})

test('v2 treats an existing critical error differently from a newly introduced one in development', () => {
  const { trials, grades, samples } = comparison()()
  const pair = trials.filter(trial => trial.caseId === samples[0].id && trial.repeat === 1)
  grades.get(pair[0].blindId)!.issues.push(issue('role-state', 'Paper', '译稿', 'critical'))
  grades.get(pair[1].blindId)!.issues.push(issue('role-state', 'Paper', '译稿', 'critical'))
  assert.equal(summarizeV2(trials, grades, samples, 'development').gate?.checks.noNewCritical, true)
  assert.equal(summarizeV2(trials, grades, samples, 'holdout').gate?.checks.noCritical, false)
  grades.get(pair[1].blindId)!.issues[0].type = 'number-symbol'
  assert.equal(summarizeV2(trials, grades, samples, 'development').gate?.checks.noNewCritical, false)
  assert.equal(summarizeV2(trials, grades, samples, 'development').gate?.passed, false)
})

test('v2 CLI locks independent reviewer stages before unblinding and never adopts excerpt evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-experiment-v2-'))
  const run = join(directory, 'run')
  const save = async (path: string, data: unknown) => writeFile(path, JSON.stringify(data, null, 2) + '\n')
  const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
  function cli(...args: string[]) {
    const result = spawnSync(process.execPath, [entry, 'experiment', ...args, '--run', run], { encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, PAPER_EVAL_HOLDOUT_LEDGER: join(directory, 'ledger') } })
    if (result.error) throw result.error
    return result
  }
  function launch(...args: string[]) {
    const result = cli(...args)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  function reject(message: RegExp, ...args: string[]) {
    const result = cli(...args)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, message)
  }
  try {
    await writeFile(join(directory, 'baseline.txt'), 'Baseline prompt')
    await writeFile(join(directory, 'candidate.txt'), 'Candidate prompt')
    for (const split of ['development', 'holdout'] as const) {
      const samples = dataset(split)
      const fixtureDir = join(directory, 'fixtures', split)
      await mkdir(fixtureDir, { recursive: true })
      await Promise.all(samples.map(sample => writeFile(join(directory, sample.source), sample.input)))
      const manifests = samples.map(({ input: _input, terms: _terms, draftInput: _draftInput, ...sample }) => sample)
      await save(join(directory, `${split}.json`), manifests)
      for (const arm of ['baseline', 'candidate']) {
        await save(join(fixtureDir, `${arm}.json`), Object.fromEntries(samples.map(sample => [sample.id,
          arm === 'baseline' && !sample.routine ? '译稿。两处错误。' : '译稿。'])))
      }
    }
    const holdout = join(directory, 'holdout.json')
    const config = join(directory, 'experiment.json')
    await save(config, { schemaVersion: 1, id: 'v2-fixtures', objective: 'Synthetic scoring integration', baseline: 'baseline.txt',
      development: 'development.json', holdout: { manifest: 'holdout.json', sha256: sha256(await readFile(holdout)) },
      task: 'Translate the excerpt.', transport: { mode: 'mock', model: 'mock', tools: ['read', 'write'], fixtures: 'fixtures', costMicroCny: 1 },
      rubric: { mode: 'v2' }, repeats: { development: 2, holdout: 2 }, budgetMicroCny: 1000, stop: { maxCandidates: 1, maxRequests: 100 } })
    launch('register', config)
    const submission = join(directory, 'submission.json')
    async function finishReview(batch: string, first: ReturnType<typeof launch>, disputes = false) {
      let review = first
      let readabilityC = false
      let semanticsC = false
      while (!review.readyToUnblind) {
        for (const item of review.reviews) {
          const packet = await json(item.path)
          assert.ok(packet.rows.length)
          type PacketRow = { blindId: string; source?: string; translation: string }
          const labels = { reviewer: item.reviewer, packetSha256: item.packetSha256 }
          const grade: V2Submission = item.stage === 'readability' ? { ...labels, stage: 'readability',
            rows: packet.rows.map((row: PacketRow) => {
              assert.equal(Object.hasOwn(row, 'source'), false)
              return { blindId: row.blindId, grade: { evidence: '译稿', score: disputes && item.reviewer === 'a' ? 3 : 5 } }
            }) } : { ...labels, stage: 'semantics', rows: packet.rows.map((row: PacketRow) => {
              assert.ok(row.source)
              const issues = row.translation.includes('两处错误') ? [issue('role-state', 'Paper', '译稿'), issue('evidence-attribution', 'paper', '两处错误')] : []
              if (disputes && item.reviewer === 'a') issues.pop()
              return { blindId: row.blindId, grade: { issues, fidelityVerified: true } }
            }) }
          await save(submission, grade)
          launch('score', batch, submission)
          if (item.reviewer === 'c' && item.stage === 'readability') readabilityC = true
          if (item.reviewer === 'c' && item.stage === 'semantics') semanticsC = true
        }
        review = launch('review', batch)
      }
      if (disputes) assert.ok(readabilityC && semanticsC)
      return launch('unblind', batch).result
    }
    const baseline = launch('baseline')
    assert.equal(baseline.reviews.length, 2)
    await save(submission, { reviewer: 'a', stage: 'semantics', packetSha256: baseline.reviews[0].packetSha256, rows: [] })
    reject(/open v2 packet/, 'score', 'baseline', submission)
    reject(/Lock independent v2 reviews/, 'unblind', 'baseline')
    assert.equal((await finishReview('baseline', baseline)).complete, true)
    launch('add-candidate', 'candidate', join(directory, 'candidate.txt'), 'Synthetic hypothesis')
    const development = await finishReview('candidate', launch('compare', 'candidate'), true)
    assert.equal(development.gate.passed, true)
    launch('lock', 'candidate')
    reject(/passed, unblinded v2 holdout/, 'decide', 'qualify-candidate', 'Premature')
    const final = await finishReview('holdout', launch('holdout'))
    assert.equal(final.gate.passed, true)
    assert.equal(final.counts.valid, 48)
    reject(/whole-paper acceptance/, 'decide', 'adopt', 'Good excerpt scores')
    launch('decide', 'qualify-candidate', 'Advance only to whole-paper evaluation')
    const report = await json(launch('export').report)
    assert.equal(report.decision.choice, 'qualify-candidate')
    assert.equal(report.accounting.sent, 96)
    assert.ok(report.batches[1].scores['readability-c'])
    assert.ok(report.batches[1].scores['semantics-c'])
  } finally { await rm(directory, { recursive: true, force: true }) }
})
