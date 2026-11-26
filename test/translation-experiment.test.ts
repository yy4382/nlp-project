import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadHoldout, registerConfig, sha256 } from '../evals/experiment-config.ts'
import { withIterationState } from '../evals/iteration-state.ts'

const fixtureRoot = fileURLToPath(new URL('../evals/experiment-examples/', import.meta.url))
const script = fileURLToPath(new URL('../evals/iterate-translation.ts', import.meta.url))
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'))

function cli(run: string, args: string[], options?: { preload: string; env: NodeJS.ProcessEnv }) {
  const preload = options ? ['--import', pathToFileURL(options.preload).href] : []
  const result = spawnSync(process.execPath, [...preload, script, 'experiment', ...args, '--run', run], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, ...options?.env, PAPER_EVAL_HOLDOUT_LEDGER: join(dirname(run), 'holdouts') },
  })
  if (result.error) throw result.error
  return result
}

function invoke(run: string, ...args: string[]) {
  const result = cli(run, args)
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`)
  return JSON.parse(result.stdout)
}

function rejects(run: string, message: RegExp, ...args: string[]) {
  const result = cli(run, args)
  assert.equal(result.status, 1, `${args.join(' ')}\n${result.stdout}`)
  assert.match(result.stderr, message)
}

for (const example of [
  { id: 'uncertainty', candidate: 'preserve-qualifiers', choice: 'adopt', sent: 26 },
  { id: 'structure', candidate: 'preserve-labels', choice: 'keep-baseline', sent: 20 },
]) {
  test(`experiment CLI completes ${example.id} using the same record format`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'translation-experiment-'))
    const run = join(directory, 'run')
    const files = join(directory, 'inputs')
    try {
      await cp(join(fixtureRoot, example.id), files, { recursive: true })
      const holdoutFile = join(files, 'holdout.json')
      await rename(holdoutFile, holdoutFile + '.sealed')
      invoke(run, 'register', join(files, 'experiment.json'))
      rejects(run, /Lock one candidate/, 'holdout')
      const baseline = invoke(run, 'baseline')
      assert.deepEqual(invoke(run, 'baseline'), baseline, 'retry must reuse the anonymous assignments and drafts')
      invoke(run, 'score', 'baseline')
      invoke(run, 'unblind', 'baseline')
      const prompt = join(files, `${example.candidate}.txt`)
      const original = await readFile(prompt, 'utf8')
      const candidate = invoke(run, 'add-candidate', example.candidate, prompt, 'Candidate hypothesis')
      await writeFile(prompt, 'Edited after registration')
      const development = invoke(run, 'compare', example.candidate)
      const packet = await json(development.review)
      assert.equal(packet.rows.length, baseline.rows * 2)
      for (const row of packet.rows) {
        assert.deepEqual(Object.keys(row).sort(), ['blindId', 'draftInput', 'glossary', 'source', 'status', 'translation'])
      }
      rejects(run, /Lock the blind scores/, 'unblind', example.candidate)
      invoke(run, 'score', example.candidate)
      assert.equal(invoke(run, 'unblind', example.candidate).result.gate.passed, true)
      assert.equal(invoke(run, 'lock', example.candidate).candidateSha256, candidate.sha256)
      rejects(run, /Development closed/, 'compare', example.candidate)
      if (example.choice === 'adopt') {
        const blocked = join(directory, 'blocked-run')
        await cp(run, blocked, { recursive: true })
        await withIterationState(blocked, async state => {
          await assert.rejects(state.send('prior-request', 12, async () => { throw new Error('lost response') }), { reason: 'unknown-charge' })
        })
        rejects(blocked, /结果或费用不明确/, 'holdout')
        const report = await json(invoke(blocked, 'export').report)
        assert.equal(report.stops.at(-1).reason, 'unknown-charge')
        assert.equal(report.stops.at(-1).phase, 'prepare')
        assert.equal(report.accounting.reserved, 12)
        assert.equal(report.batches.length, 2)
      }
      const unsealed = await readFile(holdoutFile + '.sealed', 'utf8')
      await writeFile(holdoutFile, unsealed + '\n')
      rejects(run, /SHA-256 mismatch/, 'holdout')
      const rejected = await json(invoke(run, 'export').report)
      assert.equal(rejected.stops.at(-1).phase, 'prepare')
      assert.match(rejected.stops.at(-1).detail, /SHA-256 mismatch/)
      await writeFile(holdoutFile, unsealed)
      const holdout = invoke(run, 'holdout')
      assert.deepEqual(invoke(run, 'holdout'), holdout)
      invoke(run, 'score', 'holdout')
      assert.equal(invoke(run, 'unblind', 'holdout').result.gate.passed, example.choice === 'adopt')
      if (example.choice === 'keep-baseline') rejects(run, /Adoption requires a passed/, 'decide', 'adopt', 'Invalid evidence')
      invoke(run, 'decide', example.choice, 'Fixture acceptance check')
      const report = await json(invoke(run, 'export').report)
      assert.equal(report.schemaVersion, 1)
      assert.equal(report.registration.config.transport.mode, 'mock')
      assert.equal(report.registration.config.id, example.id)
      assert.equal(report.accounting.sent, example.sent)
      assert.equal(report.accounting.estimated, example.sent * 12)
      assert.equal(report.decision.choice, example.choice)
      assert.equal(report.prompts[1].text, original)
      assert.match(report.prompts[1].diff, /^--- baseline\n\+\+\+ preserve-/)
      assert.equal(report.batches.length, 3)
      for (const batch of report.batches) {
        assert.equal(batch.trials.length, batch.scores.scores.rows.length)
        assert.equal(batch.trials.length, batch.unblinded.result.rows.length)
        assert.ok(batch.trials.every((trial: { costMicroCny: number }) => trial.costMicroCny === 12))
      }
      if (example.choice === 'adopt') {
        const next = join(directory, 'next-run')
        await writeFile(prompt, original)
        invoke(next, 'register', join(files, 'experiment.json'))
        invoke(next, 'baseline')
        invoke(next, 'score', 'baseline')
        invoke(next, 'unblind', 'baseline')
        invoke(next, 'add-candidate', example.candidate, prompt, 'A second registration')
        invoke(next, 'compare', example.candidate)
        invoke(next, 'score', example.candidate)
        invoke(next, 'unblind', example.candidate)
        invoke(next, 'lock', example.candidate)
        rejects(next, /already claimed by another run/, 'holdout')
        const nextReport = await json(invoke(next, 'export').report)
        assert.equal(nextReport.accounting.sent, 18)
        assert.equal(nextReport.stops.at(-1).reason, 'holdout-already-used')
        assert.equal(nextReport.batches.length, 2)
      }
    } finally { await rm(directory, { recursive: true, force: true }) }
  })
}

test('paired-only development skips standalone generation but still requires locked comparison scores', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-paired-only-'))
  const files = join(directory, 'files')
  const run = join(directory, 'run')
  try {
    await cp(join(fixtureRoot, 'uncertainty'), files, { recursive: true })
    const path = join(files, 'experiment.json')
    const config = await json(path)
    config.stop.pairedDevelopmentOnly = true
    await writeFile(path, JSON.stringify(config))
    const candidate = 'preserve-qualifiers'
    invoke(run, 'register', path)
    rejects(run, /paired development only/, 'baseline')
    invoke(run, 'add-candidate', candidate, join(files, `${candidate}.txt`), 'Supported by archived errors')
    rejects(run, /passed development/, 'lock', candidate)
    invoke(run, 'compare', candidate)
    rejects(run, /Lock the blind scores/, 'unblind', candidate)
    invoke(run, 'score', candidate)
    const compared = invoke(run, 'unblind', candidate)
    assert.equal(compared.result.gate.passed, true)
    assert.deepEqual(new Set(compared.result.rows.map((row: { arm: string }) => row.arm)), new Set(['baseline', candidate]))
    invoke(run, 'lock', candidate)
    invoke(run, 'holdout')
    invoke(run, 'score', 'holdout')
    invoke(run, 'unblind', 'holdout')
    invoke(run, 'decide', 'adopt', 'Both paired stages cleared the registered gates')
    const report = await json(invoke(run, 'export').report)
    assert.deepEqual(report.batches.map((batch: { batch: string }) => batch.batch), [candidate, 'holdout'])
    assert.equal(report.accounting.sent, 20)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a preregistered development tie can test holdout but cannot adopt without positive lift', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-tied-development-'))
  try {
    const files = join(directory, 'inputs')
    const run = join(directory, 'run')
    await cp(join(fixtureRoot, 'structure'), files, { recursive: true })
    const configFile = join(files, 'experiment.json')
    const config = await json(configFile)
    await writeFile(configFile, JSON.stringify({ ...config, stop: { ...config.stop, developmentMinGain: 0, holdoutMinGain: 1e-12 } }))
    for (const split of ['development', 'holdout']) {
      const fixtures = join(files, config.transport.fixtures, split)
      await cp(join(fixtures, 'baseline.json'), join(fixtures, 'preserve-labels.json'))
    }
    invoke(run, 'register', configFile)
    invoke(run, 'baseline')
    invoke(run, 'score', 'baseline')
    invoke(run, 'unblind', 'baseline')
    invoke(run, 'add-candidate', 'preserve-labels', join(files, 'preserve-labels.txt'), 'Fixture tie')
    invoke(run, 'compare', 'preserve-labels')
    invoke(run, 'score', 'preserve-labels')
    assert.deepEqual(invoke(run, 'unblind', 'preserve-labels').result.gate, {
      passed: true, minGain: 0, maxPaperRegression: config.stop.maxPaperRegression, gain: 0,
    })
    invoke(run, 'lock', 'preserve-labels')
    invoke(run, 'holdout')
    invoke(run, 'score', 'holdout')
    assert.equal(invoke(run, 'unblind', 'holdout').result.gate.passed, false)
    rejects(run, /Adoption requires a passed/, 'decide', 'adopt', 'A tie is not improvement')
    invoke(run, 'decide', 'keep-baseline', 'No gain on either split')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('holdout rejects a different excerpt from a registered development paper', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-paper-overlap-'))
  try {
    await cp(join(fixtureRoot, 'structure'), directory, { recursive: true })
    const development = await json(join(directory, 'development.json'))
    const manifest = join(directory, 'holdout.json')
    const holdout = await json(manifest)
    assert.ok(development.every((item: { id: string; sha256: string }) => item.id !== holdout[0].id && item.sha256 !== holdout[0].sha256))
    holdout[0].paper = development[0].paper
    const contents = JSON.stringify(holdout)
    await writeFile(manifest, contents)
    const file = join(directory, 'experiment.json')
    const config = await json(file)
    await writeFile(file, JSON.stringify({ ...config, holdout: { ...config.holdout, sha256: sha256(contents) } }))
    await assert.rejects(loadHoldout(await registerConfig(file)), /overlap on paper/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Pi CLI gates dispatch and meters native tools through a simulated route', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-cli-pi-'))
  try {
    const configFile = join(directory, 'experiment.json')
    const input = 'Synthetic input marker.'
    await writeFile(join(directory, 'source.txt'), input)
    await writeFile(join(directory, 'baseline.txt'), 'Translate the registered excerpt.')
    await writeFile(join(directory, 'development.json'), JSON.stringify([
      { id: 'excerpt', paper: 'development-paper', source: 'source.txt', sha256: sha256(input) },
    ]))
    await writeFile(configFile, JSON.stringify({
      schemaVersion: 1, id: 'pi-cli', objective: 'Offline native tool flow', baseline: 'baseline.txt',
      task: 'Read the source and write the translation.', development: 'development.json',
      holdout: { manifest: 'sealed-holdout.json', sha256: '0'.repeat(64) },
      transport: { mode: 'pi', model: 'fixture-model', baseUrl: 'https://offline.invalid/v1', keyEnv: 'PAPER_EXPERIMENT_TEST_KEY',
        tools: ['read', 'write'], rates: { input: 3, output: 6 }, contextWindow: 16_384,
        maxInputBytes: 8_000, maxOutputTokens: 512, maxRequestsPerTrial: 3 },
      repeats: { development: 1, holdout: 1 },
      rubric: { mode: 'manual', criteria: [{ id: 'fidelity', description: 'Check fidelity', weight: 1 }] },
      budgetMicroCny: 1_000_000, stop: { maxCandidates: 1, maxRequests: 10,
        developmentMinGain: 0.1, holdoutMinGain: 0.1, maxPaperRegression: 0.1 },
    }))
    const preload = join(directory, 'intercept.mjs')
    const calls = join(directory, 'calls.txt')
    await writeFile(preload, `import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
const nativeFetch = globalThis.fetch
const route = 'https://offline.invalid/v1'
const model = 'fixture-model'
let turn = 0
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return nativeFetch(input, init)
  assert.ok([route + '/models', route + '/chat/completions'].includes(url.href), 'Unexpected upstream URL')
  appendFileSync(process.env.PAPER_EXPERIMENT_TEST_CALLS, url.pathname + '\\n')
  if (url.href.endsWith('/models')) return Response.json({ data: [{ id: model }] })
  if (process.env.PAPER_EXPERIMENT_TEST_UNKNOWN === '1') throw new Error('Simulated lost response')
  const body = JSON.parse(init.body)
  assert.equal(body.model, model)
  assert.deepEqual(body.tools.map(tool => tool.function.name), ['read', 'write'])
  const tool = ['read', 'write'][turn++]
  if (tool === 'write') assert.match(JSON.stringify(body.messages), /Synthetic input marker/)
  const args = tool === 'read' ? { path: 'inputs/source/paper.txt' }
    : { path: 'output/fragments/translation.txt', content: '模拟产物' }
  const delta = tool ? { tool_calls: [{ index: 0, id: 'test-' + turn, type: 'function',
    function: { name: tool, arguments: JSON.stringify(args) } }] } : { content: '已保存。' }
  const frame = (delta, finish_reason) => ({ id: 'fixture', object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta, finish_reason }] })
  return new Response([frame({ role: 'assistant' }, null), frame(delta, null), frame({}, tool ? 'tool_calls' : 'stop'),
    { model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ].map(item => 'data: ' + JSON.stringify(item) + '\\n\\n').join('') + 'data: [DONE]\\n\\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}
`)
    const options = { preload, env: {
      PAPER_EXPERIMENT_TEST_CALLS: calls, PAPER_EXPERIMENT_TEST_KEY: 'not-a-real-evaluation-key', PAPER_EXPERIMENT_TEST_UNKNOWN: '',
    } }
    const run = join(directory, 'run')
    invoke(run, 'register', configFile)
    const blocked = cli(run, ['baseline'], options)
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /Pass --allow-live/)
    await assert.rejects(access(calls), { code: 'ENOENT' })
    const denied = await json(invoke(run, 'export').report)
    assert.equal(denied.accounting.sent, 0)
    assert.deepEqual([denied.stops[0].phase, denied.stops[0].reason], ['prepare', 'live-authorization-required'])

    const permitted = ['baseline', '--allow-live']
    const first = cli(run, permitted, options)
    assert.equal(first.status, 0, first.stderr)
    const packet = await json(JSON.parse(first.stdout).review)
    assert.equal(packet.rows[0].translation, '模拟产物')
    const expectedCalls = ['/v1/models', ...Array<string>(3).fill('/v1/chat/completions')].join('\n') + '\n'
    assert.equal(await readFile(calls, 'utf8'), expectedCalls)
    const replay = cli(run, permitted, options)
    assert.equal(replay.status, 0, replay.stderr)
    assert.equal(replay.stdout, first.stdout)
    assert.equal(await readFile(calls, 'utf8'), expectedCalls)
    const evidencePath = invoke(run, 'export').report
    const evidence = await json(evidencePath)
    assert.equal(evidence.accounting.sent, 3)
    assert.equal(evidence.batches[0].trials[0].costMicroCny, 180)
    assert.ok(evidence.requests.every((request: { responseModel: string }) => request.responseModel === 'fixture-model'))
    assert.doesNotMatch(await readFile(evidencePath, 'utf8'), /not-a-real-evaluation-key/)

    const unknownRun = join(directory, 'unknown-run')
    invoke(unknownRun, 'register', configFile)
    const unknownOptions = { ...options, env: { ...options.env, PAPER_EXPERIMENT_TEST_UNKNOWN: '1' } }
    const unknown = cli(unknownRun, permitted, unknownOptions)
    assert.equal(unknown.status, 1)
    assert.match(unknown.stderr, /未取得可靠响应/)
    const beforeRetry = await readFile(calls, 'utf8')
    const rejectedRetry = cli(unknownRun, permitted, options)
    assert.equal(rejectedRetry.status, 1)
    assert.match(rejectedRetry.stderr, /结果或费用不明确/)
    assert.equal(await readFile(calls, 'utf8'), beforeRetry)
    const report = await json(invoke(unknownRun, 'export').report)
    assert.equal(report.accounting.sent, 1)
    assert.equal(report.accounting.unpriced, 1)
    assert.equal(report.accounting.reserved, 8_000 * 3 + 512 * 6)
    assert.deepEqual(report.stops.map((stop: { reason: string }) => stop.reason), ['unknown-charge', 'unknown-charge'])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('manual scores bind to the anonymous packet before they can be unblinded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-review-'))
  try {
    const files = join(directory, 'input')
    const run = join(directory, 'run')
    const configFile = join(files, 'experiment.json')
    await cp(join(fixtureRoot, 'structure'), files, { recursive: true })
    const config = await json(configFile)
    await writeFile(configFile, JSON.stringify({ ...config, rubric: { ...config.rubric, mode: 'manual' } }))
    invoke(run, 'register', configFile)
    const packet = await json(invoke(run, 'baseline').review)
    const file = join(directory, 'scores.json')
    const rows = packet.rows.map((row: { blindId: string }) => ({ blindId: row.blindId, scores: {
      references: { value: 0, evidence: 'The original key is missing.' },
      terminology: { value: 1, evidence: 'The translation preserves the term.' },
    } }))
    const scores = { reviewer: 'Offline reviewer', rows }
    await writeFile(file, JSON.stringify({ ...scores, packetSha256: 'a'.repeat(64) }))
    rejects(run, /different review packet/, 'score', 'baseline', file)
    await writeFile(file, JSON.stringify({ ...scores, packetSha256: packet.packetSha256 }))
    invoke(run, 'score', 'baseline', file)
    rejects(run, /already locked/, 'score', 'baseline', file)
    assert.equal(invoke(run, 'unblind', 'baseline').result.arms[0].paperMean, 0.5)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('experiment rejects an existing shared run directory before creating its database', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-privacy-'))
  try {
    const run = join(directory, 'shared')
    await mkdir(run)
    await chmod(run, 0o755)
    rejects(run, /private, owner-only directory/, 'register', join(fixtureRoot, 'structure/experiment.json'))
    await assert.rejects(access(join(run, 'state.sqlite')), { code: 'ENOENT' })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a finalized incomplete batch exposes its mapping only in the private terminal audit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-audit-'))
  try {
    const run = join(directory, 'run')
    invoke(run, 'register', join(fixtureRoot, 'structure/experiment.json'))
    const baseline = invoke(run, 'baseline')
    const packet = await json(baseline.review)
    const before = await json(invoke(run, 'export').report)
    assert.equal(before.batches[0].terminalAudit, null)
    invoke(run, 'decide', 'keep-baseline', 'Cancelled before the blind scores were finished')
    const after = await json(invoke(run, 'export').report)
    const [batch] = after.batches
    assert.equal(batch.unblinded, null)
    assert.equal(batch.terminalAudit.trialMap.length, baseline.rows)
    const [trial] = batch.terminalAudit.trialMap
    assert.equal(trial.arm, 'baseline')
    assert.ok(trial.paper && trial.repeat)
    assert.equal(batch.trials.find((row: { blindId: string }) => row.blindId === trial.blindId).costMicroCny, 12)
    assert.deepEqual(await json(baseline.review), packet)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a required complete batch retains the first invalid draft and stops dispatch, including on restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-incomplete-'))
  try {
    const files = join(directory, 'input')
    const run = join(directory, 'run')
    const configFile = join(files, 'experiment.json')
    await cp(join(fixtureRoot, 'structure'), files, { recursive: true })
    const config = await json(configFile)
    await writeFile(configFile, JSON.stringify({ ...config, stop: { ...config.stop, stopOnInvalidDraft: true } }))
    const fixtureFile = join(files, config.transport.fixtures, 'development', 'baseline.json')
    const fixtures = await json(fixtureFile)
    const invalid = { status: 'invalid', translation: null }
    await writeFile(fixtureFile, JSON.stringify(Object.fromEntries(Object.keys(fixtures).map(id => [id, invalid]))))
    invoke(run, 'register', configFile)
    for (let attempt = 0; attempt < 2; attempt++) {
      rejects(run, /stopped before further dispatch/, 'baseline')
      const report = await json(invoke(run, 'export').report)
      assert.equal(report.accounting.sent, 1)
      assert.equal(report.accounting.unpriced, 0)
      const drafts = report.batches[0].trials.filter((trial: { draft: unknown }) => trial.draft)
      assert.equal(drafts.length, 1)
      assert.equal(drafts[0].draft.status, 'invalid')
      assert.equal(report.stops.at(-1).reason, 'incomplete-batch')
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('experiment stops before dispatch when a full batch exceeds its budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'translation-budget-'))
  try {
    const files = join(directory, 'input')
    const run = join(directory, 'run')
    const configFile = join(files, 'experiment.json')
    await cp(join(fixtureRoot, 'structure'), files, { recursive: true })
    const config = await json(configFile)
    await writeFile(configFile, JSON.stringify({ ...config, budgetMicroCny: 47 }))
    invoke(run, 'register', configFile)
    rejects(run, /Remaining budget cannot cover/, 'baseline')
    invoke(run, 'decide', 'keep-baseline', 'No affordable batch')
    const report = await json(invoke(run, 'export').report)
    assert.equal(report.accounting.sent, 0)
    assert.equal(report.stops[0].reason, 'budget-exhausted')
    assert.equal(report.decision.choice, 'keep-baseline')
  } finally { await rm(directory, { recursive: true, force: true }) }
})
