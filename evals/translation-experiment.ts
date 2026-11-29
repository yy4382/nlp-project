import { randomInt, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { saveJson } from '../src/workspace.ts'
import { draftSchema, identifier, loadHoldout, readJsonFile, readPrompt, registerConfig, sha256,
  type Draft, type ExperimentConfig, type Prompt, type Registration, type Sample } from './experiment-config.ts'
import { checkScores, reviewPacket, summarizeReviews, validateScores,
  type BlindRow, type ReviewPacket, type Scores, type Trial, type Unblinded } from './experiment-review.ts'
import { IterationState, IterationStop, withIterationState } from './iteration-state.ts'
import { IterationTransport, reservedPiCost } from './iteration-transport.ts'
import { summarizeV2, v2ReviewWorkflow, validateV2Submission, type ReviewOrders, type V2Submission } from './experiment-v2.ts'

const key = 'experiment-v1'
const privateDirectory = { privateDirectory: true }
const runnerRuntime = { node: process.versions.node, platform: process.platform, arch: process.arch }
const control = 'baseline'
const finalBatch = 'holdout'
const fixture = z.union([z.string(), draftSchema])
const fixtures = z.record(identifier, z.union([fixture, z.array(fixture)]))
type Split = 'development' | 'holdout'
type Plan = { createdAt: string; split: Split; samples: Sample[]; trials: Trial[]; reviewOrder: string[];
  v2Orders?: ReviewOrders; mockDrafts?: Record<string, Draft> }
type LockedScores = { lockedAt: string; scores: Scores }
type LockedV2Scores = Record<string, { lockedAt: string; scores: V2Submission }>
type Reveal = { revealedAt: string; result: Unblinded | ReturnType<typeof summarizeV2> }
type Lock = { lockedAt: string; candidate: string; candidateSha256: string; baselineSha256: string; manifestSha256: string }
const decisions = ['adopt', 'keep-baseline', 'qualify-candidate'] as const
type Decision = { recordedAt: string; choice: typeof decisions[number]; candidate: string | null; reason: string }
type RegisteredRun = Registration & { runnerSha256: string; runtime: typeof runnerRuntime; runId: string; holdoutLedger: string }
type HoldoutClaim = { runId: string; directory: string; claimedAt: string }

const usage = `node evals/iterate-translation.ts experiment <command> --run <directory>
  register <config.json>
  baseline [--allow-live]
  add-candidate <id> <prompt-file> <reason>
  compare <id> [--allow-live]
  review <baseline|candidate-id|holdout>
  score <baseline|candidate-id|holdout> [scores.json]
  unblind <baseline|candidate-id|holdout>
  lock <candidate-id>
  holdout [--allow-live]
  decide <adopt|keep-baseline|qualify-candidate> <reason>
  export`

function shuffle<T>(entries: T[]) {
  const result = [...entries]
  for (let index = result.length - 1; index > 0; index--) {
    const swap = randomInt(index + 1)
    ;[result[index], result[swap]] = [result[swap], result[index]]
  }
  return result
}

async function runnerDigest() {
  const paths = ['./iterate-translation.ts', './translation-experiment.ts', './experiment-config.ts', './experiment-review.ts',
    './experiment-v2.ts', './iteration-state.ts', './iteration-transport.ts', './short-translation.ts', './translation-variants.ts',
    './tex-diagnostics.ts', '../package.json', '../pnpm-lock.yaml']
  const sources = await readdir(new URL('../src/', import.meta.url), { recursive: true })
  paths.push(...sources.filter(path => path.endsWith('.ts')).map(path => `../src/${path.replaceAll('\\', '/')}`).sort())
  const files = await Promise.all(paths.map(async path => [path, sha256(await readFile(new URL(path, import.meta.url)))]))
  return sha256(JSON.stringify([runnerRuntime, files]))
}

function must<T>(value: T | undefined, message: string) {
  if (value === undefined) throw new Error(message)
  return value
}

class Experiment {
  private readonly config: ExperimentConfig
  private readonly state: IterationState
  private readonly registration: RegisteredRun

  constructor(state: IterationState, registration: RegisteredRun) {
    this.state = state
    this.registration = registration
    this.config = registration.config
    if (!this.state.get('budget')) this.state.put('budget', { cap: this.config.budgetMicroCny, opening: 0 })
  }

  private get<T>(name: string) { return this.state.get<T>(`${key}/${name}`) }
  private put(name: string, value: unknown) { this.state.put(`${key}/${name}`, value) }
  private get candidates() { return this.get<Prompt[]>('candidates') ?? [] }
  private get lock() { return this.get<Lock>('lock') }
  private get decision() { return this.get<Decision>('decision') }
  private candidate(id: string) { return must(this.candidates.find(item => item.id === id), `Register candidate ${id} first.`) }
  private plan(batch: string) { return must(this.get<Plan>(`plan/${batch}`), `Run batch ${batch} first.`) }
  private assertOpen() { if (this.decision) throw new Error('This experiment has a final decision.') }
  private assertDevelopment() {
    this.assertOpen()
    if (this.lock) throw new Error('Development closed when the holdout was locked.')
  }

  async addCandidate(id: string, file: string, reason: string) {
    this.assertDevelopment()
    identifier.parse(id)
    const known = this.candidates
    if ([control, finalBatch].includes(id) || known.some(item => item.id === id)) throw new Error(`Candidate ID is reserved or already registered: ${id}`)
    if (known.length >= this.config.stop.maxCandidates) throw new Error('Candidate registration limit reached.')
    const prompt = await readPrompt(id, resolve(file), reason, this.registration.baseline)
    if ([this.registration.baseline, ...known].some(item => item.sha256 === prompt.sha256)) throw new Error('Prompt content is already registered.')
    this.put('candidates', [...known, prompt])
    return { candidate: id, sha256: prompt.sha256 }
  }

  lockHoldout(id: string) {
    this.assertDevelopment()
    const candidate = this.candidate(id)
    const development = this.get<Reveal>(`reveal/${id}`)
    if (!development?.result.gate?.passed) throw new Error('Lock requires a candidate that passed development and was unblinded.')
    const lock: Lock = { lockedAt: new Date().toISOString(), candidate: id, candidateSha256: candidate.sha256,
      baselineSha256: this.registration.baseline.sha256, manifestSha256: this.config.holdout.sha256 }
    this.put('lock', lock)
    return lock
  }

  private async planBatch(split: Split, samples: Sample[], prompts: Prompt[]): Promise<Plan> {
    const trials = shuffle(samples).flatMap(sample => {
      const arms = shuffle(prompts)
      return Array.from({ length: this.config.repeats[split] }, (_, index) => {
        const order = index % 2 ? [...arms].reverse() : arms
        return order.map(prompt => ({ blindId: randomUUID(), caseId: sample.id, paper: sample.paper, repeat: index + 1, arm: prompt.id }))
      }).flat()
    })
    const ids = trials.map(trial => trial.blindId)
    const result: Plan = { createdAt: new Date().toISOString(), split, samples, trials, reviewOrder: shuffle(ids) }
    if (this.config.rubric.mode === 'v2') {
      result.v2Orders = { 'readability-a': shuffle(ids), 'readability-b': shuffle(ids), 'readability-c': shuffle(ids),
        'semantics-a': shuffle(ids), 'semantics-b': shuffle(ids), 'semantics-c': shuffle(ids) }
    }
    const transport = this.config.transport
    if (transport.mode === 'mock') {
      const outputs = await Promise.all(prompts.map(async prompt => {
        const file = resolve(this.registration.directory, transport.fixtures, split, `${prompt.id}.json`)
        const data = fixtures.parse(await readJsonFile(file))
        if (Object.keys(data).length !== samples.length || samples.some(sample => !Object.hasOwn(data, sample.id))) {
          throw new Error(`Mock fixtures must cover exactly the registered cases: ${file}`)
        }
        return [prompt.id, data] as const
      }))
      const byArm = new Map(outputs)
      result.mockDrafts = Object.fromEntries(trials.map(trial => {
        const output = byArm.get(trial.arm)![trial.caseId]
        if (Array.isArray(output) && output.length !== this.config.repeats[split]) {
          throw new Error(`Mock repeats do not match the config: ${trial.caseId}, ${trial.arm}`)
        }
        const selected = Array.isArray(output) ? output[trial.repeat - 1] : output
        const draft = typeof selected === 'string' ? draftSchema.parse({ status: 'ok', translation: selected }) : selected
        return [trial.blindId, draft]
      }))
    }
    return result
  }

  private async claimHoldout(plan: Plan) {
    const { runId, holdoutLedger } = this.registration
    const { transport, holdout } = this.config
    const directory = await realpath(this.state.directory)
    const ledgerKey = `${key}/${transport.mode}/holdouts`
    const entries = new Set([`manifest/${holdout.sha256}`, ...plan.samples.flatMap(sample =>
      [`paper/${sample.paper}`, `source/${sample.sha256}`])])
    await withIterationState(holdoutLedger, async ledger => {
      const claims = ledger.get<Record<string, HoldoutClaim>>(ledgerKey) ?? {}
      const current = { runId, directory, claimedAt: new Date().toISOString() }
      for (const entry of entries) {
        const prior = claims[entry]
        if (prior && (prior.runId !== runId || prior.directory !== directory)) {
          throw new IterationStop('holdout-already-used', 'A registered holdout paper or input is already claimed by another run in the custodian ledger.')
        }
        claims[entry] = prior ?? current
      }
      ledger.put(ledgerKey, claims)
    }, privateDirectory)
  }

  private trialPrefix(batch: string, id: string) { return `${key}/${batch}/${id}` }
  private draft(batch: string, trial: Trial) { return this.get<BlindRow>(`draft/${batch}/${trial.blindId}`) }

  private preflight(batch: string, plan: Plan) {
    const { transport, stop } = this.config
    const perTrial = transport.mode === 'pi' ? transport.maxRequestsPerTrial : 1
    const reserve = transport.mode === 'pi' ? reservedPiCost(transport, transport.maxInputBytes, transport.maxOutputTokens)
      : Math.max(1, transport.costMicroCny)
    const calls = plan.trials.filter(trial => !this.draft(batch, trial)).reduce((sum, trial) =>
      sum + Math.max(0, perTrial - this.state.jobRequests(this.trialPrefix(batch, trial.blindId))), 0)
    const account = this.state.accounting()
    if (calls > stop.maxRequests - account.sent) throw new IterationStop('request-limit', 'Remaining request allowance cannot cover this batch.')
    if (calls > Math.floor(account.remaining / reserve)) throw new IterationStop('budget-exhausted', 'Remaining budget cannot cover this batch at the registered ceilings.')
  }

  async runBatch(batch: string, allowLive: boolean) {
    this.assertOpen()
    const split = batch === finalBatch ? 'holdout' : 'development'
    const prompts = [this.registration.baseline]
    if (split === 'holdout') {
      prompts.push(this.candidate(must(this.lock, 'Lock one candidate before running holdout.').candidate))
    } else {
      this.assertDevelopment()
      const pairedOnly = 'pairedDevelopmentOnly' in this.config.stop && this.config.stop.pairedDevelopmentOnly
      if (batch === control && pairedOnly) throw new Error('This experiment registered paired development only; use compare to generate its baseline arm.')
      if (batch !== control) {
        if (!pairedOnly && !this.get<Reveal>('reveal/baseline')?.result.complete) throw new Error('Complete and unblind the development baseline first.')
        prompts.push(this.candidate(batch))
      }
    }
    let phase = 'prepare'
    try {
      if (this.config.transport.mode === 'pi' && !allowLive) {
        throw new IterationStop('live-authorization-required', 'This batch uses a live model. Pass --allow-live to authorize requests under the registered budget.')
      }
      this.state.assertNoUnknown()
      const saved = this.get<Plan>(`plan/${batch}`)
      const plan = saved ?? await this.planBatch(split, split === 'holdout'
        ? (await loadHoldout(this.registration)).samples : this.registration.development.samples, prompts)
      this.preflight(batch, plan)
      if (!saved) {
        if (split === 'holdout') await this.claimHoldout(plan)
        this.put(`plan/${batch}`, plan)
      }
      const { transport, task } = this.config
      const pi = transport.mode === 'pi'
        ? new IterationTransport(this.state, process.env[transport.keyEnv] ?? '', fetch, { profile: transport }) : undefined
      const samples = new Map(plan.samples.map(sample => [sample.id, sample]))
      const versions = new Map(prompts.map(prompt => [prompt.id, prompt]))
      phase = 'dispatch'
      const checkDraft = (draft: Draft | undefined) => {
        if (this.config.stop.stopOnInvalidDraft && draft && draft.status !== 'ok') {
          throw new IterationStop('incomplete-batch', 'An invalid or missing draft makes the registered batch incomplete; stopped before further dispatch.')
        }
      }
      for (const trial of plan.trials) checkDraft(this.draft(batch, trial))
      for (const trial of plan.trials) {
        if (this.draft(batch, trial)) continue
        const sample = samples.get(trial.caseId)!
        const prompt = versions.get(trial.arm)!
        const prefix = this.trialPrefix(batch, trial.blindId)
        const mockDraft = plan.mockDrafts?.[trial.blindId]
        const output = transport.mode === 'mock' ? await this.state.send(`${prefix}/mock`, Math.max(1, transport.costMicroCny),
          async () => ({ value: mockDraft!, cost: transport.costMicroCny }), {
            fingerprint: sha256(JSON.stringify([prompt.sha256, sample.sha256, sample.glossary?.sha256, sample.draft?.sha256, mockDraft, task])),
          }) : await pi!.translateSample(prefix, sample, prompt.text, task)
        this.put(`draft/${batch}/${trial.blindId}`, { ...output, blindId: trial.blindId, source: sample.input,
          glossary: sample.terms, draftInput: sample.draftInput } satisfies BlindRow)
        checkDraft(output)
      }
      phase = 'review'
      return await this.writeReview(batch)
    } catch (error) {
      const event = { batch, phase, recordedAt: new Date().toISOString(), reason: error instanceof IterationStop ? error.reason : `${phase}-error`,
        detail: error instanceof Error ? error.message : 'Local execution failed.' }
      this.put('stops', [...(this.get<typeof event[]>('stops') ?? []), event])
      throw error
    }
  }

  private reviewRows(batch: string) {
    const plan = this.plan(batch)
    const rows = new Map(plan.trials.map(trial => [trial.blindId, this.draft(batch, trial)]))
    return plan.reviewOrder.map(id => must(rows.get(id), `Complete batch ${batch} before review.`))
  }

  private packet(batch: string): ReviewPacket {
    const { rubric, objective, schemaVersion } = this.config
    if (rubric.mode === 'v2') throw new Error('v2 reviews use staged reviewer packets.')
    return reviewPacket({ rubric, objective, schemaVersion }, this.reviewRows(batch))
  }

  private v2Scores(batch: string) { return this.get<LockedV2Scores>(`scores-v2/${batch}`) ?? {} }

  private v2Workflow(batch: string, scores = this.v2Scores(batch)) {
    return v2ReviewWorkflow(this.reviewRows(batch), must(this.plan(batch).v2Orders, 'Missing v2 review orders.'), scores)
  }

  async writeReview(batch: string) {
    const directory = join(this.state.directory, 'review', identifier.parse(batch))
    if (this.config.rubric.mode === 'v2') {
      // Do not release a new private packet after a terminal decision.
      this.assertOpen()
      const { packets, grades } = this.v2Workflow(batch)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const reviews = await Promise.all(packets.map(async packet => {
        const path = join(directory, `${packet.stage}-${packet.reviewer}.json`)
        await saveJson(path, packet)
        return { stage: packet.stage, reviewer: packet.reviewer, path, packetSha256: packet.packetSha256, rows: packet.rows.length }
      }))
      return { batch, reviews, readyToUnblind: grades !== undefined }
    }
    const packet = this.packet(batch)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const file = join(directory, 'packet.json')
    await saveJson(file, packet)
    return { batch, review: file, rows: packet.rows.length, packetSha256: packet.packetSha256 }
  }

  async score(batch: string, file?: string) {
    this.assertOpen()
    if (batch !== finalBatch) this.assertDevelopment()
    if (this.config.rubric.mode === 'v2') {
      const current = this.v2Scores(batch)
      const scores = validateV2Submission(await readJsonFile(must(file, 'v2 requires a reviewer score file.')), this.v2Workflow(batch, current).packets)
      const lockedAt = new Date().toISOString()
      this.put(`scores-v2/${batch}`, { ...current, [`${scores.stage}-${scores.reviewer}`]: { lockedAt, scores } })
      return { batch, stage: scores.stage, reviewer: scores.reviewer, lockedAt, reviewed: scores.rows.length }
    }
    if (this.get<LockedScores>(`scores/${batch}`)) throw new Error('Scores are already locked for this batch.')
    const packet = this.packet(batch)
    const plan = this.plan(batch)
    const scores = this.config.rubric.mode === 'checks' ? checkScores(packet, plan.samples, plan.trials)
      : validateScores(await readJsonFile(must(file, 'Manual scoring requires a scores.json file.')), packet)
    if (this.config.rubric.mode === 'checks' && file) throw new Error('This experiment uses the registered literal checks without a score file.')
    const locked: LockedScores = { lockedAt: new Date().toISOString(), scores }
    this.put(`scores/${batch}`, locked)
    return { batch, lockedAt: locked.lockedAt, reviewed: scores.rows.length }
  }

  unblind(batch: string) {
    const existing = this.get<Reveal>(`reveal/${batch}`)
    if (existing) return existing
    this.assertOpen()
    if (batch !== finalBatch) this.assertDevelopment()
    const plan = this.plan(batch)
    const { rubric, stop } = this.config
    let result: Reveal['result']
    if (rubric.mode === 'v2') {
      const grades = must(this.v2Workflow(batch).grades, 'Lock independent v2 reviews and any adjudications before unblinding.')
      result = summarizeV2(plan.trials, grades, plan.samples, plan.split)
    } else {
      const scores = must(this.get<LockedScores>(`scores/${batch}`), 'Lock the blind scores before unblinding.')
      if (!('developmentMinGain' in stop)) throw new Error('Missing weighted rubric thresholds.')
      result = summarizeReviews(plan.trials, scores.scores, rubric,
        plan.split === 'holdout' ? stop.holdoutMinGain : stop.developmentMinGain, stop.maxPaperRegression)
    }
    const reveal: Reveal = { revealedAt: new Date().toISOString(), result }
    this.put(`reveal/${batch}`, reveal)
    return reveal
  }

  decide(choice: Decision['choice'], reason: string) {
    this.assertOpen()
    const holdout = this.get<Reveal>('reveal/holdout')
    const v2 = this.config.rubric.mode === 'v2'
    if (choice === 'adopt' && v2) throw new Error('v2 excerpt evidence can only qualify a candidate for separate paired whole-paper acceptance.')
    if (choice === 'qualify-candidate' && !v2) throw new Error('qualify-candidate is only supported for v2.')
    if (choice === 'adopt' && !holdout?.result.gate?.passed) throw new Error('Adoption requires a passed, unblinded holdout.')
    if (choice === 'qualify-candidate' && !holdout?.result.gate?.passed) throw new Error('Qualification requires a passed, unblinded v2 holdout.')
    const decision: Decision = { recordedAt: new Date().toISOString(), choice, candidate: this.lock?.candidate ?? null, reason }
    this.put('decision', decision)
    return decision
  }

  async export() {
    const requests = this.state.requestLog()
    const requestsByTrial = new Map<string, typeof requests>()
    for (const request of requests) {
      const prefix = String(request.id).split('/').slice(0, 3).join('/')
      const group = requestsByTrial.get(prefix) ?? []
      group.push(request)
      requestsByTrial.set(prefix, group)
    }
    const batches = [control, ...this.candidates.map(item => item.id), finalBatch].flatMap(batch => {
      const plan = this.get<Plan>(`plan/${batch}`)
      if (!plan) return []
      const unblinded = this.get<Reveal>(`reveal/${batch}`) ?? null
      const trials = plan.trials.map(trial => {
        const entries = requestsByTrial.get(this.trialPrefix(batch, trial.blindId)) ?? []
        return { blindId: trial.blindId, draft: this.draft(batch, trial) ?? null,
          costMicroCny: entries.some(entry => entry.costMicroCny === null) ? null : entries.reduce((sum, entry) => sum + Number(entry.costMicroCny), 0),
          pendingReserveMicroCny: entries.reduce((sum, entry) => sum + (entry.costMicroCny === null ? Number(entry.reservedMicroCny) : 0), 0),
          requestError: entries.find(entry => entry.error)?.error ?? null, dispatched: entries.length > 0 }
      })
      const terminalAudit = this.decision && !unblinded ? {
        trialMap: plan.trials,
        sources: plan.samples.map(({ id, paper, source, sha256 }) => ({ id, paper, source, sha256 })),
      } : null
      const scores = this.config.rubric.mode === 'v2' ? this.v2Scores(batch) : this.get<LockedScores>(`scores/${batch}`) ?? null
      return [{ batch, split: plan.split, createdAt: plan.createdAt, trials, scores,
        unblinded, sources: unblinded ? plan.samples : null, terminalAudit }]
    })
    const report = join(this.state.directory, 'experiment.json')
    await saveJson(report, { schemaVersion: this.config.schemaVersion,
      registration: { registeredAt: this.registration.registeredAt, runnerSha256: this.registration.runnerSha256,
        runtime: this.registration.runtime, runId: this.registration.runId, holdoutLedger: this.registration.holdoutLedger,
        config: this.config, developmentManifestSha256: this.registration.development.sha256 },
      prompts: [this.registration.baseline, ...this.candidates], lock: this.lock ?? null,
      accounting: this.state.accounting(), requests, batches, stops: this.get('stops') ?? [], decision: this.decision ?? null })
    return { report, mode: this.config.transport.mode, decision: this.decision ?? null }
  }
}

export async function experimentCli(args: string[]) {
  if (!args.length || (args.length === 1 && args[0] === '--help')) { console.log(usage); return }
  const { positionals, values } = parseArgs({ args, allowPositionals: true,
    options: { run: { type: 'string' }, 'allow-live': { type: 'boolean' } } })
  const [command, ...operands] = positionals
  const arity = new Map([['register', [1]], ['baseline', [0]], ['add-candidate', [3]], ['compare', [1]], ['review', [1]],
    ['score', [1, 2]], ['unblind', [1]], ['lock', [1]], ['holdout', [0]], ['decide', [2]], ['export', [0]]])
  if (!values.run?.trim() || !arity.get(command)?.includes(operands.length) ||
      (values['allow-live'] && !['baseline', 'compare', 'holdout'].includes(command)) || operands.some(item => !item.trim())) {
    throw new Error(usage)
  }
  const directory = resolve(values.run)
  if (command !== 'register') await access(join(directory, 'state.sqlite'))
  const result = await withIterationState(directory, async state => {
    const existing = state.get<RegisteredRun>(`${key}/registration`)
    if (command === 'register') {
      if (existing || state.get('config') || state.get('budget')) throw new Error('Use an unused run directory for registration.')
      const registration = await registerConfig(operands[0])
      const holdoutLedger = resolve(process.env.PAPER_EVAL_HOLDOUT_LEDGER || join(homedir(), '.paper-studio', 'eval-holdouts'))
      state.put(`${key}/registration`, { ...registration, runnerSha256: await runnerDigest(),
        runtime: runnerRuntime, runId: randomUUID(), holdoutLedger } satisfies RegisteredRun)
      state.put('budget', { cap: registration.config.budgetMicroCny, opening: 0 })
      return { experiment: registration.config.id, mode: registration.config.transport.mode, directory }
    }
    const registered = must(existing, 'Register this run first.')
    if (!['export', 'review'].includes(command) && await runnerDigest() !== registered.runnerSha256) {
      throw new Error('Runner or dependency lock changed since registration. Register a new experiment.')
    }
    const experiment = new Experiment(state, registered)
    const [value, file, reason] = operands
    switch (command) {
      case 'add-candidate': return experiment.addCandidate(value, file, reason)
      case 'baseline': return experiment.runBatch(control, Boolean(values['allow-live']))
      case 'compare': {
        if ([control, finalBatch].includes(value)) throw new Error('compare requires a registered candidate ID.')
        return experiment.runBatch(identifier.parse(value), Boolean(values['allow-live']))
      }
      case 'review': return experiment.writeReview(identifier.parse(value))
      case 'score': return experiment.score(identifier.parse(value), file)
      case 'unblind': return experiment.unblind(identifier.parse(value))
      case 'lock': return experiment.lockHoldout(identifier.parse(value))
      case 'holdout': return experiment.runBatch(finalBatch, Boolean(values['allow-live']))
      case 'decide': return experiment.decide(z.enum(decisions).parse(value), file)
      case 'export': return experiment.export()
    }
  }, privateDirectory)
  console.log(JSON.stringify(result, null, 2))
}
