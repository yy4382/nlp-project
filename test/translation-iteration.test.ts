import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'
import { makeIterationSuite, runIteration, type IterationOptions, type Suite, type TranslationCase } from '../evals/iterate-translation.ts'
import { gradeShort, type Grade } from '../evals/iteration-grading.ts'
import { gluDraftTrial, promoteTranslator } from '../evals/iteration-paper.ts'
import { runPaperTrial } from '../evals/paper-translation.ts'
import { IterationStop, withIterationState, type IterationState } from '../evals/iteration-state.ts'
import { IterationTransport } from '../evals/iteration-transport.ts'
import { compactTexLogReads } from '../evals/tex-diagnostics.ts'
import { runJob } from '../src/agent.ts'
import { paperInput } from '../src/source.ts'
import { makeJob, selectWorkspace } from '../src/workspace.ts'

async function directory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'studio-iteration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

const sample = (key: string, route: TranslationCase['route'] = 'short'): TranslationCase => ({
  key, route, sample: { id: key, format: 'text', text: `Source for ${key}` },
})
const replay = sample('GLU-file', 'pi')

test('whole-paper transport can compact a Tex log without modifying source reads or the original result', () => {
  const log = './main.tex:137: Package fontspec Error:\nThe font could not be found.\n' +
    'Missing character: There is no 字 in font Latin Modern Roman!\n'.repeat(200) +
    '\n[400 more lines in file. Use offset=201 to continue.]'
  const read = (id: string, path: string) => ({ id, function: { name: 'read', arguments: JSON.stringify({ path }) } })
  const messages = [
    { role: 'assistant', tool_calls: [read('log', 'output/tex/main.log'), read('paper', 'output/tex/main.tex'), read('short', './output/tex/main.log')] },
    { role: 'tool', tool_call_id: 'log', content: [{ type: 'text', text: log }] },
    { role: 'tool', tool_call_id: 'paper', content: log },
    { role: 'tool', tool_call_id: 'short', content: 'A short diagnostic read.' },
  ]
  const result = compactTexLogReads(messages)
  assert.strictEqual(result[0], messages[0])
  const compact = (result[1].content as { text: string }[])[0].text
  assert(compact.length < log.length / 10)
  assert.match(compact, /main\.tex:137: Package fontspec Error:/)
  assert.match(compact, /The font could not be found/)
  assert.match(compact, /200 in Latin Modern Roman/)
  assert.match(compact, /Use offset=201/)
  assert.deepEqual(messages[1].content, [{ type: 'text', text: log }])
  assert.strictEqual(result[2], messages[2])
  assert.equal(result[3].content, messages[3].content)
})
const suite: Suite = {
  replay, tune: [sample('regression')], validation: [sample('V01'), sample('V02')],
  holdout: async () => [sample('H01'), sample('H02')],
  calibration: [{ sample: replay.sample, output: 'pass', expected: 'pass' }],
}
const simulatedGrade = (_sample: TranslationCase['sample'], output: string | null): Grade => {
  const verdict = output === 'pass' ? 'pass' : output === 'wrong-state' || output === 'broken-ref' ? 'fail' : 'invalid'
  return { verdict, checks: [
    { id: 'training-result', verdict: output === 'wrong-state' ? 'fail' : 'pass', source: 'source', evidence: output },
    { id: 'tex', verdict: output === 'broken-ref' ? 'fail' : 'pass', source: 'source', evidence: output },
  ] }
}

function options(state: IterationState, override: Partial<IterationOptions> = {}, behavior?: (key: string, changed: boolean) => string): IterationOptions {
  return {
    suite, identity: 'fixture-v1', mode: 'simulated', resume: false,
    budget: { cap: 100_000, opening: 4_000 },
    baseline: { coordinator: 'coordinator', translator: 'baseline', sourceHash: 'test' },
    grade: simulatedGrade,
    async translate(id, input, prompt) {
      return state.send(id, 2_000, async () => {
        const changed = prompt !== 'baseline'
        const translation = behavior?.(input.key, changed) ?? (!changed && ['GLU-file', 'V01', 'H01'].includes(input.key) ? 'wrong-state' : 'pass')
        return { value: { translation, status: 'ok' }, cost: 100 }
      })
    },
    async full(_id, paper, prompts) {
      assert.notEqual(prompts.translator, 'baseline')
      assert.equal(prompts.coordinator, 'coordinator')
      return { route: paper.split, passed: true, checks: { compile: true }, evidence: {} }
    },
    async promote() { assert.fail('A simulated run must not modify the default prompt.') },
    ...override,
  }
}

test('translation grader recognizes calibrated states and rejects changed equations', async () => {
  const actual = await makeIterationSuite()
  for (const item of actual.calibration) {
    const result = gradeShort(item.sample, item.output)
    assert.equal(result.verdict, item.expected)
    assert.deepEqual(gradeShort(item.sample, item.output), result)
  }
  const validation = actual.validation[0].sample
  const correct = '我们的词向量是深度双向语言模型内部状态通过学习获得的函数，该模型在大型文本语料库上进行了预训练。'
  const wrong = correct.replace('通过学习获得的函数', '的可学习函数')
  assert.equal(gradeShort(validation, correct).verdict, 'pass')
  assert.equal(gradeShort(validation, wrong).verdict, 'fail')
  assert.equal(gradeShort(validation, '我们的词向量来自语言模型。').verdict, 'uncertain')
})

test('C02 recognizes correct paraphrases for initialization and the learned projection', async () => {
  const { tune } = await makeIterationSuite()
  const { sample } = tune.find(item => item.key === 'C02')!
  const translation = String.raw`\section{模型参数}
前馈模块通过两个可学习的线性变换将 $x$ 映射，分别由 $W_1$ 和 $W_2$ 表示。训练之前，二者均随机初始化；此处不规定它们的最终取值。单独的投影 $P$ 是在源语料上通过训练得到的，并在当前训练阶段保持固定。

\begin{equation}
y = P W_2 W_1 x
\end{equation}

本阶段仅更新 $W_1$ 和 $W_2$。`
  assert.equal(gradeShort(sample, translation).verdict, 'pass')
  assert.equal(gradeShort(sample, translation.replace('不规定', '已规定')).verdict, 'uncertain')
  assert.equal(gradeShort(sample, translation.replace('是在源语料上通过训练得到的，并在当前训练阶段保持固定', '仍然可学习')).verdict, 'fail')
})

test('iteration stops before sending for an unstable grader and before proposing at a saturated baseline', async t => {
  const root = await directory(t)
  await withIterationState(join(root, 'unstable'), async state => {
    let reads = 0
    const result = await runIteration(state, options(state, {
      grade: (sample, output) => simulatedGrade(sample, ++reads % 2 === 0 ? 'wrong-state' : output),
    }))
    assert.equal(result.reason, 'grader-unstable')
    assert.equal(result.estimatedAccountingMicroCny.sent, 0)
  })
  await withIterationState(join(root, 'saturated'), async state => {
    const result = await runIteration(state, options(state, {}, () => 'pass'))
    assert.equal(result.reason, 'baseline-saturated')
    assert.equal(result.estimatedAccountingMicroCny.sent, 2)
    assert.equal(result.rounds.length, 0)
  })
})

test('the introduction pass advances automatically to the original whole-paper workflow', async t => {
  const root = await directory(t)
  const workflow = sample('GLU-workflow', 'glu-workflow')
  await withIterationState(root, async state => {
    const tested: string[] = []
    const result = await runIteration(state, options(state, { suite: { ...suite, workflowReplay: workflow } }, key => {
      tested.push(key)
      return 'pass'
    }))
    assert.deepEqual(tested, ['GLU-file', 'GLU-file', 'GLU-workflow', 'GLU-workflow'])
    assert.equal(result.reason, 'workflow-baseline-saturated')
    assert.equal(result.estimatedAccountingMicroCny.sent, 4)
    assert.equal(result.rounds.length, 0)
  })
})

test('an incomplete whole-paper workflow leaves the holdout sealed', async t => {
  const root = await directory(t)
  const workflow = sample('GLU-workflow', 'glu-workflow')
  await withIterationState(root, async state => {
    const result = await runIteration(state, options(state, {
      suite: { ...suite, workflowReplay: workflow, holdout: async () => assert.fail('must remain sealed') },
    }, key => key === 'GLU-workflow' ? 'missing-artifact' : 'pass'))
    assert.equal(result.reason, 'insufficient-evidence')
    assert.equal(result.phase, 'workflow-reproduction')
    assert.equal(result.rounds.length, 0)
    assert.equal(result.estimatedAccountingMicroCny.sent, 4)
  })
})

test('a completed intro-only run extends the same ledger exactly once and uses the larger task to tune', async t => {
  const root = await directory(t)
  const workflow = sample('GLU-workflow', 'glu-workflow')
  await withIterationState(root, async state => {
    const initial = await runIteration(state, options(state, {}, () => 'pass'))
    assert.equal(initial.reason, 'baseline-saturated')
    const tested: string[] = []
    const extended = options(state, {
      suite: { ...suite, workflowReplay: workflow }, identity: 'fixture-v2', resume: true,
    }, (key, changed) => {
      assert.notEqual(key, 'GLU-file')
      tested.push(key)
      return !changed && ['GLU-workflow', 'V01', 'H01'].includes(key) ? 'wrong-state' : 'pass'
    })
    const result = await runIteration(state, extended)
    assert.equal(result.reason, 'accepted')
    assert.deepEqual(JSON.parse(await readFile(join(root, 'report.introduction-only.json'), 'utf8')), initial)
    assert.equal(result.estimatedAccountingMicroCny.sent, initial.estimatedAccountingMicroCny.sent + tested.length)
    assert.equal(result.estimatedAccountingMicroCny.opening, initial.estimatedAccountingMicroCny.opening)
    assert.equal(result.rounds.length, 1)
    assert.deepEqual(await runIteration(state, { ...extended, translate: async () => assert.fail('finished workflow must not repeat') }), result)
  })
})

test('dual-split improvement freezes one patch and leads to one holdout and two full paper gates', async t => {
  const root = await directory(t)
  await withIterationState(root, async state => {
    const stages: string[] = []
    const config = options(state)
    const result = await runIteration(state, {
      ...config,
      suite: { ...suite, async holdout() { stages.push('holdout'); return suite.holdout() } },
      full: async (...args) => { stages.push(args[1].split); return config.full(...args) },
    })
    assert.equal(result.reason, 'accepted')
    assert.equal(result.promoted, false)
    assert.equal(result.rounds.length, 1)
    assert.deepEqual(stages, ['holdout', 'tex', 'pdf'])
    const folder = join(root, 'batches/round-1-validation')
    const scores = JSON.parse(await readFile(join(folder, 'blind-scores.json'), 'utf8'))
    const mapping = JSON.parse(await readFile(join(folder, 'version-map.json'), 'utf8'))
    assert.ok(scores.every((row: Record<string, unknown>) => !Object.hasOwn(row, 'version')))
    assert.deepEqual(scores.map((row: { blindId: string }) => row.blindId), mapping.map((row: { blindId: string }) => row.blindId))
    assert.equal((await runIteration(state, { ...config, resume: true })).reason, 'accepted')
    assert.deepEqual(stages, ['holdout', 'tex', 'pdf'])
  })
})

test('adjustment-only gains or key regressions trigger rollback without touching the holdout', async t => {
  const root = await directory(t)
  for (const mode of ['only-adjustment', 'regression']) {
    await withIterationState(join(root, mode), async state => {
      const result = await runIteration(state, options(state, { suite: { ...suite, holdout: async () => assert.fail('must remain sealed') } }, (key, changed) => {
        if (key === 'V01' && (!changed || mode === 'only-adjustment')) return 'wrong-state'
        if (key === 'GLU-file' && !changed) return 'wrong-state'
        if (key === 'regression' && changed && mode === 'regression') return 'broken-ref'
        return 'pass'
      }))
      assert.equal(result.reason, 'no-measurable-gain')
      assert.equal(result.prompts.selected, 'baseline')
      assert.deepEqual(result.rounds.map(round => (round as { decision: string }).decision), ['revert', 'revert'])
    })
  }
})

test('a round starts only when measured unit costs fit the remaining budget, reusing the baseline as its before arm', async t => {
  const root = await directory(t)
  await withIterationState(root, async state => {
    const sent: string[] = []
    const config = options(state, {
      budget: { cap: 5_700, opening: 4_000 },
      suite: { ...suite, holdout: async () => assert.fail('must remain sealed') },
    })
    const result = await runIteration(state, {
      ...config,
      translate: (id, input, prompt) => state.send(id, 100, async () => {
        sent.push(id.split('/')[0])
        const translation = prompt === 'baseline' && ['GLU-file', 'V01'].includes(input.key) ? 'wrong-state' : 'pass'
        return { value: { translation, status: 'ok' }, cost: 100 }
      }),
    })
    assert.equal(result.reason, 'budget-insufficient')
    assert.equal(result.final, false)
    assert.equal(result.estimatedAccountingMicroCny.sent, 8)
    assert.ok(sent.every(batch => batch.startsWith('baseline-')))
  })
  await withIterationState(join(root, 'reuse'), async state => {
    const batches = new Map<string, Set<string>>()
    const config = options(state)
    const result = await runIteration(state, {
      ...config,
      translate: (id, input, prompt) => {
        const batch = id.split('/')[0]
        batches.set(batch, (batches.get(batch) ?? new Set()).add(prompt))
        return config.translate(id, input, prompt)
      },
    })
    assert.equal(result.reason, 'accepted')
    assert.deepEqual([...batches.get('round-1-adjustment')!], ['baseline\n' + (result.rounds[0] as { change: { added: string } }).change.added])
    assert.equal(batches.get('round-1-validation')!.size, 1)
  })
})

test('budget exhaustion and interruption preserve reservations and do not resend completed requests', async t => {
  const root = await directory(t)
  await withIterationState(join(root, 'budget'), async state => {
    const result = await runIteration(state, options(state, { budget: { cap: 5_999, opening: 4_000 } }))
    assert.equal(result.reason, 'budget-exhausted')
    assert.equal(result.estimatedAccountingMicroCny.sent, 0)
  })
  const path = join(root, 'resume')
  let firstId = ''
  await withIterationState(path, async state => {
    const config = options(state)
    const result = await runIteration(state, {
      ...config,
      async translate(...args) {
        await config.translate(...args)
        firstId = args[0]
        throw new IterationStop('test-interruption', 'simulated interruption after response commit')
      },
    })
    assert.equal(result.estimatedAccountingMicroCny.sent, 1)
    assert.equal(result.final, false)
  })
  await withIterationState(path, async state => {
    const config = options(state, { resume: true })
    const result = await runIteration(state, {
      ...config,
      async translate(...args) {
        if (args[0] === firstId) return state.send(firstId, 2_000, async () => assert.fail('completed POST was repeated'))
        return config.translate(...args)
      },
    })
    assert.equal(result.reason, 'accepted')
    assert.equal(result.estimatedAccountingMicroCny.opening, 4_000)
    assert.equal(result.estimatedAccountingMicroCny.estimated, result.estimatedAccountingMicroCny.sent * 100)
  })
  const unknown = join(root, 'unknown')
  await withIterationState(unknown, async state => {
    state.put('budget', { opening: 0, cap: 10_000 })
    await assert.rejects(state.send('one', 8_000, async () => { throw new Error('lost connection') }), { reason: 'unknown-charge' })
  })
  await withIterationState(unknown, async state => {
    const send = async () => assert.fail('unknown POST was repeated')
    await assert.rejects(state.send('one', 8_000, send), { reason: 'unknown-charge' })
    await assert.rejects(state.send('another', 1_000, send), { reason: 'unknown-charge' })
    assert.equal(state.accounting().remaining, 2_000)
    assert.equal(state.accounting().unpriced, 1)
    await assert.rejects(withIterationState(unknown, async () => {}), { reason: 'active-run' })
  })
})

test('holdout and full-paper failure do not advance the default prompt', async t => {
  const root = await directory(t)
  await withIterationState(join(root, 'holdout'), async state => {
    const config = options(state, { full: async () => assert.fail('failed holdout must not run full papers') }, (key, changed) => {
      if (key === 'H01' || (!changed && ['GLU-file', 'V01'].includes(key))) return 'wrong-state'
      return 'pass'
    })
    assert.equal((await runIteration(state, config)).reason, 'holdout-gate')
  })
  await withIterationState(join(root, 'paper'), async state => {
    const config = options(state, { full: async (_id, paper) => ({ route: paper.split, passed: false, checks: { compile: false }, evidence: {} }) })
    const result = await runIteration(state, config)
    assert.equal(result.reason, 'full-paper-gate')
    assert.equal(result.prompts.selected, config.baseline.translator)
    assert.equal(result.promoted, false)
  })
})

test('promotion changes only the translator rule and handles a restart after the atomic write', async t => {
  const root = await directory(t)
  const file = join(root, 'prompts.ts')
  const source = "export const paperPrompts = {\n  coordinator: 'coordinator',\n  translator: [\n    'baseline',\n  ].join('\\n'),\n}\n"
  await writeFile(file, source)
  const baseline = { translator: 'baseline', sourceHash: createHash('sha256').update(source).digest('hex') }
  const target = pathToFileURL(file)
  await promoteTranslator(baseline, 'baseline\nnew rule', target)
  await promoteTranslator(baseline, 'baseline\nnew rule', target)
  assert.equal(await readFile(file, 'utf8'), source.replace("    'baseline',", "    'baseline',\n    \"new rule\","))
  await assert.rejects(promoteTranslator(baseline, 'baseline\ndifferent rule', target), { reason: 'source-changed' })
})

function stream(content: object, stop: string, model = 'deepseek-flash') {
  const frame = (delta: object, finish_reason: string | null = null) => ({
    id: 'mock-pi', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }],
  })
  return new Response([
    frame({ role: 'assistant' }), frame(content), frame({}, stop),
    { ...frame({}), choices: [], usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 } },
  ].map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('the real Pi replay uses the metered relay for each native file-tool turn', async t => {
  const root = await directory(t)
  const { replay: realReplay } = await makeIterationSuite()
  const output = '\\section{引言}\n模型译文'
  let calls = 0
  const request: typeof fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer mock-relay')
    assert.equal(init?.redirect, 'error')
    if (url === 'https://api.apikey.fan/v1/models') return Response.json({ data: [{ id: 'deepseek-flash' }] })
    assert.equal(url, 'https://api.apikey.fan/v1/chat/completions')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.equal(body.messages[0].content, 'Test translator prompt\n\n<cwd>\n.\n</cwd>')
    assert.equal(body.n, 1)
    assert.ok(body.max_tokens <= 16_384)
    if (++calls === 3) return stream({ content: '翻译已保存。' }, 'stop')
    const tool = calls === 1 ? 'read' : 'write'
    const args = calls === 1 ? { path: 'inputs/source/main.tex' } : { path: 'output/tex/section.tex', content: output }
    if (calls === 2) assert.ok(JSON.stringify(body.messages).includes('two learned linear transformations'))
    return stream({ tool_calls: [{ index: 0, id: 'call_' + tool, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }, 'tool_calls')
  }
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 5_000_000 })
    const transport = new IterationTransport(state, 'mock-relay', request)
    const result = await transport.replay('test', realReplay.sample, 'Test translator prompt')
    assert.deepEqual(result, { translation: output, status: 'ok' })
    assert.deepEqual(await transport.replay('test', realReplay.sample, 'Test translator prompt'), result)
    state.put('test', { finished: false }) // Simulate interruption before the Pi job checkpoint.
    assert.deepEqual(await transport.replay('test', realReplay.sample, 'Test translator prompt'), result)
    assert.equal(calls, 3)
    state.put('test', { finished: false })
    await assert.rejects(transport.replay('test', realReplay.sample, 'Different prompt'), { reason: 'configuration-changed' })
    assert.equal(calls, 3)
    assert.equal(state.accounting().estimated, 2_100)
  })
})

test('a configured Pi translation meters its selected route and native tools offline', async t => {
  const root = await directory(t)
  const model = 'offline-model'
  const baseUrl = 'https://offline.invalid/v1'
  const output = '登记样例译文'
  let calls = 0
  const request: typeof fetch = async (url, init) => {
    if (url === `${baseUrl}/models`) return Response.json({ data: [{ id: model }] })
    assert.equal(url, `${baseUrl}/chat/completions`)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, model)
    assert.equal(body.max_completion_tokens, 512)
    assert.equal(body.max_tokens, undefined)
    assert.equal(body.thinking, undefined)
    assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), ['read', 'write'])
    if (++calls === 4) return stream({ content: '已保存。' }, 'stop', model)
    const tool = calls < 3 ? 'read' : 'write'
    const args = calls === 1 ? { path: 'job.json' } : calls === 2 ? { path: 'inputs/source/draft.txt' }
      : { path: 'output/fragments/translation.txt', content: output }
    if (calls === 2) assert.ok(JSON.stringify(body.messages).includes('不在当前文件读取范围'))
    if (calls === 3) assert.ok(JSON.stringify(body.messages).includes('登记的待修订稿'))
    return stream({ tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function',
      function: { name: tool, arguments: JSON.stringify(args) } }] }, 'tool_calls', model)
  }
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 1_000_000 })
    const transport = new IterationTransport(state, 'mock-key', request, { profile: {
      mode: 'pi', model, baseUrl, keyEnv: 'MOCK_EVAL_KEY', tools: ['read', 'write'],
      rates: { input: 3, output: 6 }, contextWindow: 16_384, maxInputBytes: 8_000, maxOutputTokens: 512, maxRequestsPerTrial: 4,
    } })
    const translate = () => transport.translateSample('configured', {
      id: 'example', paper: 'sample-paper', source: 'example.txt', sha256: 'fixture',
      input: 'Example source', terms: null, draftInput: '登记的待修订稿',
    }, 'Translation prompt', 'Revise inputs/source/draft.txt and save the translation.')
    assert.deepEqual(await translate(), { status: 'ok', translation: output })
    state.put('configured', { finished: false })
    assert.deepEqual(await translate(), { status: 'ok', translation: output })
    assert.equal(calls, 4)
    assert.equal(state.accounting().estimated, 4 * (150 * 3 + 50 * 6))
    assert.ok(state.requestLog().every(entry => entry.responseModel === model))
  })
})

test('configured Pi retains priced trial failures and blocks an unexpected response model', async t => {
  const root = await directory(t)
  const baseUrl = 'https://offline.invalid/v1'
  const model = 'route-alias'
  const responseModel = 'pinned-model-version'
  let calls = 0
  const request: typeof fetch = async (url, init) => {
    if (url === `${baseUrl}/models`) return Response.json({ data: [{ id: model }] })
    assert.equal(url, `${baseUrl}/chat/completions`)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.max_tokens, 512)
    assert.deepEqual(body.thinking, { type: 'disabled' })
    switch (++calls) {
      case 1: return stream({ content: 'Partial text' }, 'length', responseModel)
      case 2: return stream({ tool_calls: [{ index: 0, id: 'call_write', type: 'function', function: {
        name: 'write', arguments: JSON.stringify({ path: 'output/fragments/translation.txt', content: 'Saved partial draft' }),
      } }] }, 'tool_calls', responseModel)
      case 3: return stream({ content: 'Switched output' }, 'stop', 'unexpected-model')
      default: return assert.fail('A cached or unapproved request was dispatched again')
    }
  }
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 1_000_000 })
    const transport = new IterationTransport(state, 'mock-key', request, { profile: {
      mode: 'pi', model, baseUrl, keyEnv: 'MOCK_EVAL_KEY', tools: ['read', 'write'], responseModel,
      completionTokenField: 'max_tokens', disableThinking: true,
      rates: { input: 3, output: 6 }, contextWindow: 16_384, maxInputBytes: 8_000, maxOutputTokens: 512, maxRequestsPerTrial: 1,
    } })
    const translate = (id: string) => transport.translateSample(id, {
      id: 'example', paper: 'sample-paper', source: 'example.txt', sha256: 'fixture', input: 'Source', terms: null, draftInput: null,
    }, 'Prompt', 'Write a translation.')
    const truncated = { status: 'invalid', translation: null, failureReason: 'trial-invalid' }
    assert.deepEqual(await translate('truncated'), truncated)
    state.put('truncated', { finished: false })
    assert.deepEqual(await translate('truncated'), truncated)
    assert.deepEqual(await translate('local-cap'), { status: 'invalid', translation: 'Saved partial draft', failureReason: 'trial-request-limit' })
    await assert.rejects(translate('switched'), { reason: 'model-provenance' })
    assert.equal(state.accounting().estimated, 3 * (150 * 3 + 50 * 6))
    assert.deepEqual(state.requestLog().map(row => row.responseModel), [responseModel, responseModel, 'unexpected-model'])
    assert.equal(calls, 3)
  })
})

test('a metered Pi stream timeout preserves its response receipt without pricing or retrying', async t => {
  const root = await directory(t)
  let catalog = 0
  let calls = 0
  const modelId = 'offline-model'
  const route = 'https://offline.invalid/v1'
  const request: typeof fetch = async (url, init) => {
    if (url === `${route}/models`) {
      catalog++
      return Response.json({ data: [{ id: modelId }] })
    }
    assert.equal(url, `${route}/chat/completions`)
    calls++
    const signal = init?.signal
    assert.ok(signal)
    return new Response(new ReadableStream({
      start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason), { once: true }) },
    }), {
      headers: { 'x-request-id': 'gateway-123', 'request-id': 'ambiguous, duplicate', 'set-cookie': 'mock-private-cookie' },
    })
  }
  const transportFor = (state: IterationState) => new IterationTransport(state, 'mock-key', request, { profile: {
    mode: 'pi', model: modelId, baseUrl: route, keyEnv: 'MOCK_TIMEOUT_KEY', tools: ['read', 'write'],
    rates: { input: 1, output: 4 }, contextWindow: 16384, maxInputBytes: 8192, maxOutputTokens: 512,
    maxRequestsPerTrial: 3, requestTimeoutMs: 1_000,
  } })
  const run = (transport: IterationTransport, id: string) => transport.withPi(id, async ({ baseUrl, token, model }) => {
    const response = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Mock translation task' }] }) })
    assert.equal(response.status, 502)
  })
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 1_000_000 })
    await assert.rejects(run(transportFor(state), 'lost'), { reason: 'unknown-charge' })
  })
  await withIterationState(root, async state => {
    const [row] = state.requestLog()
    assert.equal(row.id, 'lost/pi-1')
    assert.equal(row.costMicroCny, null)
    assert.equal(row.finished, null)
    assert.match(String(row.fingerprint), /^[a-f0-9]{64}$/u)
    assert.deepEqual(row.responseReceipt, { httpStatus: 200, xRequestIdHeader: 'gateway-123', requestIdHeader: null,
      receivedAt: row.responseReceipt?.receivedAt })
    assert.ok(Date.parse(row.responseReceipt!.receivedAt) >= Date.parse(String(row.started)))
    assert.equal(state.accounting().unpriced, 1)
    assert.equal(state.accounting().reserved, row.reservedMicroCny)
    const transport = transportFor(state)
    await assert.rejects(run(transport, 'lost'), { reason: 'unknown-charge' })
    await assert.rejects(run(transport, 'next'), { reason: 'unknown-charge' })
  })
  assert.equal(calls, 1)
  assert.equal(catalog, 1)
})

test('configured Pi settles only a complete, unique terminal usage frame', async t => {
  const root = await directory(t)
  const modelId = 'offline-model'
  const route = 'https://offline.invalid/v1'
  const interim = { model: modelId, choices: [{ delta: { content: 'Draft' } }],
    usage: { prompt_tokens: 10, completion_tokens: 2 } }
  const finish = { model: modelId, choices: [{ finish_reason: 'stop' }] }
  const terminal = { model: modelId, choices: [], usage: { prompt_tokens: 150, completion_tokens: 50 } }
  const variants = [
    { name: 'interim-only', frames: [interim, finish, '[DONE]'], priced: false },
    { name: 'truncated-after-usage', frames: [interim, finish, terminal], priced: false },
    { name: 'duplicate-terminal', frames: [interim, finish, terminal, terminal, '[DONE]'], priced: false },
    { name: 'complete', frames: [interim, finish, terminal, '[DONE]'], priced: true },
  ]
  for (const { name, frames, priced } of variants) {
    await t.test(name, async () => {
      let calls = 0
      const request: typeof fetch = async url => {
        if (url === `${route}/models`) return Response.json({ data: [{ id: modelId }] })
        assert.equal(url, `${route}/chat/completions`)
        calls++
        return new Response(frames.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      await withIterationState(join(root, name), async state => {
        state.put('budget', { opening: 0, cap: 1_000_000 })
        const transport = new IterationTransport(state, 'offline-key', request, { profile: {
          mode: 'pi', model: modelId, baseUrl: route, keyEnv: 'MOCK_KEY', tools: ['read', 'write'],
          rates: { input: 1, output: 4 }, contextWindow: 16_384, maxInputBytes: 8192, maxOutputTokens: 512, maxRequestsPerTrial: 3,
        } })
        const run = () => transport.withPi('draft', async ({ baseUrl, token, model }) => {
          const response = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Mock translation' }] }) })
          await response.text()
          return response.status
        })
        if (priced) {
          assert.equal(await run(), 200)
          assert.equal(await run(), 200)
          assert.equal(state.accounting().estimated, 350)
          assert.equal(state.accounting().reserved, 0)
        } else {
          await assert.rejects(run(), { reason: 'unknown-charge' })
          await assert.rejects(run(), { reason: 'unknown-charge' })
          assert.equal(state.accounting().estimated, 0)
          assert.equal(state.accounting().reserved, 8192 + 4 * 512)
        }
        assert.equal(calls, 1)
      })
    })
  }
})

test('Pi requests can replay after a Windows drive or UNC workspace path changes', async t => {
  const root = await directory(t)
  let calls = 0
  const request: typeof fetch = async (url, init) => {
    if (url === 'https://api.apikey.fan/v1/models') return Response.json({ data: [{ id: 'deepseek-flash' }] })
    assert.equal(JSON.parse(String(init?.body)).messages[0].content, 'Prompt\n\n<cwd>\n.\n</cwd>')
    calls++
    return stream({ content: 'Draft' }, 'stop')
  }
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 1_000_000 })
    const transport = new IterationTransport(state, 'offline-key', request)
    const send = (cwd: string) => transport.withPi('windows', async ({ baseUrl, token, model }) => {
      const response = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ model, stream: true, messages: [{ role: 'system', content: `Prompt\n\n<cwd>\n${cwd}\n</cwd>` }] }) })
      assert.equal(response.status, 200)
      return response.text()
    })
    const reply = await send(String.raw`C:\work\task-one`)
    assert.equal(await send(String.raw`D:\workspace\task-two`), reply)
    assert.equal(await send(String.raw`\\server\share\task-three`), reply)
    assert.equal(calls, 1)
  })
})

test('a rebuilt metered coordinator replays delegation and child continuation without resending', async t => {
  const root = await directory(t)
  let calls = 0
  const toolCall = (name: string, args: object) => stream({
    tool_calls: [{ index: 0, id: 'call_' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }, 'tool_calls')
  const request: typeof fetch = async (url, init) => {
    if (url === 'https://api.apikey.fan/v1/models') return Response.json({ data: [{ id: 'deepseek-flash' }] })
    assert.equal(url, 'https://api.apikey.fan/v1/chat/completions')
    switch (++calls) {
      case 1: return toolCall('spawn_subagent', { agent: 'translator', task: '确认初稿。' })
      case 2: return stream({ content: '初稿完成。' }, 'stop')
      case 3: {
        const body = JSON.parse(String(init?.body))
        const { agentId } = JSON.parse(body.messages.findLast((message: { role: string }) => message.role === 'tool').content)
        return toolCall('send_subagent_message', { agentId, message: '确认修订。' })
      }
      case 4: return stream({ content: '修订完成。' }, 'stop')
      case 5: return stream({ content: '已收到修订。' }, 'stop')
      default: return assert.fail('completed coordinator or child turn was sent again')
    }
  }
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 5_000_000 })
    const transport = new IterationTransport(state, 'mock-relay', request)
    const rebuild = () => transport.withPi('workflow', async (model, signal) => {
      const { job } = await runPaperTrial(root, { split: 'glu', input: '2002.05202v1' }, 1,
        { coordinator: 'Coordinator instructions', translator: 'Translator instructions' }, model, signal)
      assert.equal(job.status, 'review')
      assert.equal(job.delegated, 1)
      assert.equal(job.summary, '已收到修订。')
    })
    await rebuild()
    await rebuild()
    assert.equal(calls, 5)
    assert.equal(state.accounting().sent, 5)
  })
})

test('metered job scope restricts coordinator and translator tools and rejects disallowed arguments', async t => {
  const root = await directory(t)
  const workspace = await selectWorkspace(root)
  const job = await makeJob(workspace, '2002.05202v1')
  let calls = 0
  const toolCall = (name: string, args: object) => stream({
    tool_calls: [{ index: 0, id: 'call_' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }, 'tool_calls')
  const request: typeof fetch = async (url, init) => {
    if (url === 'https://api.apikey.fan/v1/models') return Response.json({ data: [{ id: 'deepseek-flash' }] })
    const body = JSON.parse(String(init?.body))
    switch (++calls) {
      case 1:
        assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), ['spawn_subagent'])
        assert.match(JSON.stringify(body.messages.at(-1)), /补验任务/)
        return toolCall('spawn_subagent', { agent: 'translator', task: '检查引用。' })
      case 2:
        assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), ['read'])
        return toolCall('read', { path: 'job.json' })
      case 3:
        assert.match(JSON.stringify(body.messages), /test-scope-denied/)
        return stream({ content: '读取被拒绝。' }, 'stop')
      case 4: return stream({ content: '未修改。' }, 'stop')
      default: return assert.fail('unexpected model call')
    }
  }
  const attempts: string[] = []
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 5_000_000 })
    const transport = new IterationTransport(state, 'mock-relay', request)
    await transport.withPi('scope', (model, signal) => runJob(job, paperInput(job.input), workspace, undefined, signal,
      { coordinator: 'Coordinator', translator: 'Frozen translator' }, model, {
        message: '补验任务', tools: { coordinator: ['spawn_subagent'], translator: ['read'] },
        authorize(role, name, args) {
          attempts.push(`${role}:${name}`)
          if (name === 'read') {
            assert.deepEqual(args, { path: 'job.json' })
            throw new Error('test-scope-denied')
          }
        },
      }))
  })
  assert.deepEqual(attempts, ['coordinator:spawn_subagent', 'translator:read'])
  assert.equal(calls, 4)
})

test('the draft route stops the real workflow after the translator writes the introduction', async t => {
  const root = await directory(t)
  const intro = String.raw`\section{引言}
Transformer \citep{Vas17} 中的 FFN 通过两个学习到的线性变换，并使用 ReLU \citep{glorot2011deep}。`
  let calls = 0
  const toolCall = (name: string, args: object) => stream({
    tool_calls: [{ index: 0, id: 'call_' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }, 'tool_calls')
  const request: typeof fetch = async url => {
    if (url === 'https://api.apikey.fan/v1/models') return Response.json({ data: [{ id: 'deepseek-flash' }] })
    switch (++calls) {
      case 1: return toolCall('read', { path: 'job.json' })
      case 2: return toolCall('spawn_subagent', { agent: 'translator', task: '翻译 output/tex/main.tex。' })
      case 3: return toolCall('write', { path: 'output/tex/main.tex', content: intro })
      case 4: return stream({ content: '译稿已保存。' }, 'stop')
      default: return assert.fail('the workflow continued after the draft was ready')
    }
  }
  await withIterationState(root, async state => {
    state.put('budget', { opening: 0, cap: 5_000_000 })
    const transport = new IterationTransport(state, 'mock-relay', request)
    const prompts = { coordinator: 'Coordinator instructions', translator: 'Translator instructions' }
    const result = await state.job('draft', () => gluDraftTrial(root, 'draft', prompts, transport))
    assert.deepEqual(result, { status: 'ok', translation: intro })
    assert.equal(calls, 4)
    assert.equal(state.accounting().sent, 4)
    state.put('draft', { finished: false })
    assert.deepEqual(await state.job('draft', () => gluDraftTrial(root, 'draft', prompts, transport)), result)
    assert.equal(calls, 4)
  })
})

test('the exploratory draft round reuses baseline drafts, blinds new trials, and rejects short regressions', async t => {
  const { runDraftCandidate } = await import('../evals/draft-candidate.ts')
  const root = await directory(t)
  const draft = sample('GLU-draft', 'glu-draft')
  const failed = { key: 'GLU-draft', version: 'before', status: 'ok', grade: simulatedGrade(draft.sample, 'wrong-state') }
  const baselineDrafts = [1, 2, 3].map(repeat => ({ ...failed, repeat }))
    .concat({ ...failed, repeat: 4, grade: simulatedGrade(draft.sample, 'pass') })
  for (const mode of ['promising', 'regression']) {
    await withIterationState(join(root, mode), async state => {
      state.put('budget', { opening: 0, cap: 1_000_000 })
      const prompts = new Map<string, Set<string>>()
      const options = {
        suite: { draft, regressions: [sample('V01'), sample('D02')] }, baseline: 'baseline', baselineDrafts, grade: simulatedGrade,
        translate: (id: string, test: TranslationCase, prompt: string) => state.send(id, 100, async () => {
          prompts.set(test.key, (prompts.get(test.key) ?? new Set()).add(prompt))
          const broken = mode === 'regression' && test.key === 'D02' && prompt !== 'baseline'
          return { value: { translation: broken ? 'broken-ref' : 'pass', status: 'ok' }, cost: 100 }
        }),
      }
      const result = await runDraftCandidate(state, options)
      assert.equal(result.verdict, mode === 'promising' ? 'promising' : 'not-promising')
      assert.deepEqual(result.draft.baselinePass, 1)
      assert.equal(prompts.get('GLU-draft')!.size, 1)
      assert.ok(!prompts.get('GLU-draft')!.has('baseline'))
      assert.equal(state.accounting().sent, 4 + 2 * 2 * 2)
      if (mode === 'regression') assert.deepEqual(result.shortRegressions.map(row => row.case), ['D02', 'D02'])
      const scores = JSON.parse(await readFile(join(state.directory, 'batches/explore-round-1/blind-scores.json'), 'utf8'))
      assert.ok(scores.every((row: Record<string, unknown>) => !Object.hasOwn(row, 'version')))
      assert.deepEqual(await runDraftCandidate(state, { ...options, translate: async () => assert.fail('finished round must not resend') }), result)
    })
  }
})
