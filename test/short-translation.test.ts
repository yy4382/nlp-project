import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { makeShortPlan, runShortComparison } from '../evals/short-translation.ts'
import { historicalBaselinePrompts, trainingStateRule } from '../evals/translation-variants.ts'

function response(text: string | null, finish = 'stop') {
  return Response.json({
    choices: [{ message: { content: text }, finish_reason: finish }],
    usage: { prompt_tokens: 200, completion_tokens: 32, prompt_cache_hit_tokens: 100 },
  })
}

async function records(directory: string, name: string) {
  return (await readFile(join(directory, name), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
}

test('short translation plans two independent attempts per variant and adjustment sample', async () => {
  const plan = await makeShortPlan()
  assert.equal(plan.requests, 24)
  assert.ok(Math.abs(plan.estimatedPeakCny - 0.196608) < 1e-9)
  const cases = new Map<string, Set<string>>()
  for (const task of plan.tasks) {
    assert.match(task.sample.id, /^D0[1-6]$/)
    const versions = cases.get(task.sample.id) ?? new Set<string>()
    versions.add(`${task.version}/${task.repeat}`)
    cases.set(task.sample.id, versions)
  }
  assert.equal(cases.size, 6)
  assert.equal(createHash('sha256').update(historicalBaselinePrompts.translator).digest('hex'),
    '17ac70e1450e228c600a38f6fccda9c7ddb0fec457979c271da935644852d0cf')
  for (const versions of cases.values()) assert.deepEqual([...versions].sort(), ['baseline/1', 'baseline/2', 'training-state/1', 'training-state/2'])
  for (const [a, b] of Array.from({ length: 12 }, (_, i) => plan.tasks.slice(2 * i, 2 * i + 2))) {
    assert.equal(a.message, b.message)
    assert.equal(a.prompt, historicalBaselinePrompts.translator)
    assert.equal(b.prompt, `${a.prompt}\n${trainingStateRule}`)
    assert.ok(!a.message.includes(a.sample.id))
  }
})

test('context plans pair the exact GLU sentence with the full introduction and a near counterexample', async t => {
  const plan = await makeShortPlan('context')
  const output = await mkdtemp(join(tmpdir(), 'studio-short-context-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  assert.equal(plan.requests, 12)
  assert.ok(Math.abs(plan.estimatedPeakCny - 0.196608) < 1e-9)
  assert.equal(plan.maxOutput, 1024)
  const texts = new Map(plan.tasks.map(task => [task.sample.id, task.sample.text]))
  assert.deepEqual([...texts.keys()], ['C00', 'C01', 'C02'])
  assert.equal(texts.get('C00'), (await makeShortPlan()).tasks[0].sample.text)
  assert.ok(texts.get('C01')!.includes(texts.get('C00')!))
  assert.match(texts.get('C01')!, /\\citep\{Vas17\}.*[\s\S]+\\end\{equation\}/)
  assert.match(texts.get('C02')!, /two learnable linear transformations/)
  const result = await runShortComparison(plan, {
    budgetCny: 0.20, key: 'mock-context', output,
    request: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      assert.equal(body.max_tokens, 1024)
      assert.equal(body.messages.length, 2)
      return response('模拟译文')
    },
  })
  assert.match(result.directory, /context-[^/]+$/)
  assert.equal(result.sent, 12)
  assert.equal(result.valid, 12)
})

test('short translation gates spending, reports cutoffs without retries, and writes a blind review', async t => {
  const output = await mkdtemp(join(tmpdir(), 'studio-short-eval-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  const plan = await makeShortPlan()
  const key = 'fake-key-for-mock'
  let calls = 0
  const request: typeof fetch = async (url, init) => {
    calls++
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${key}`)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'deepseek-flash')
    assert.equal(body.max_tokens, 512)
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.deepEqual(body.messages.map((message: { role: string }) => message.role), ['system', 'user'])
    assert.equal(body.tools, undefined)
    assert.ok(plan.tasks.some(task => task.prompt === body.messages[0].content && task.message === body.messages[1].content))
    return calls === 1 ? response('截断的译文', 'length') : response('正常译文')
  }
  await assert.rejects(runShortComparison(plan, { budgetCny: 0.19, key, output, request }), /估算预算/)
  await assert.rejects(runShortComparison(plan, { budgetCny: 0.20, key: '', output, request }), /DEEPSEEK_API_KEY/)
  assert.equal(calls, 0)
  const result = await runShortComparison(plan, { budgetCny: 0.20, key, output, request })
  assert.equal(calls, 24)
  assert.equal(result.sent, 24)
  assert.equal(result.valid, 23)
  assert.equal(result.unpriced, 0)
  assert.equal(result.skipped, 0)
  assert.ok(result.costCny > 0 && result.costCny < 0.20)
  const privateRows = await records(result.directory, 'private-results.jsonl')
  const review = await records(result.directory, 'review.jsonl')
  assert.equal(privateRows[0].status, 'finish-length')
  assert.equal(review[0].translation, null)
  assert.equal(review[1].translation, '正常译文')
  assert.equal(new Set(review.map(row => row.blindId)).size, 24)
  assert.deepEqual(review.map(row => row.blindId), privateRows.map(row => row.blindId))
  for (const row of review) assert.deepEqual(Object.keys(row).sort(), ['blindId', 'id', 'repeat', 'source', 'translation', 'verdict'])
  assert.ok(!(await readFile(join(result.directory, 'private-config.json'), 'utf8')).includes(key))
})

test('short translation stops on provider rate limits without retrying or assuming zero cost', async t => {
  const output = await mkdtemp(join(tmpdir(), 'studio-short-limit-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  const result = await runShortComparison(await makeShortPlan(), {
    budgetCny: 0.20, key: 'fake-key', output,
    request: async () => new Response(null, { status: 429 }),
  })
  assert.equal(result.sent, 1)
  assert.equal(result.valid, 0)
  assert.equal(result.unpriced, 1)
  assert.equal(result.skipped, 23)
})

test('relay verifies the selected model before translating and uses relay peak estimates', async t => {
  const output = await mkdtemp(join(tmpdir(), 'studio-short-relay-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  const plan = await makeShortPlan('context', 'apikey-fan')
  const key = 'mock-relay-key'
  let calls = 0
  const request: typeof fetch = async (url, init) => {
    calls++
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${key}`)
    if (calls === 1) {
      assert.equal(url, 'https://api.apikey.fan/v1/models')
      assert.equal(init?.body, undefined)
      return Response.json({ data: [{ id: 'deepseek-flash' }] })
    }
    assert.equal(url, 'https://api.apikey.fan/v1/chat/completions')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.equal(body.max_tokens, 1024)
    assert.equal(body.messages.length, 2)
    return response('模拟译文')
  }
  assert.ok(Math.abs(plan.estimatedPeakCny - 0.196608) < 1e-9)
  const options = { budgetCny: 0.20, key, output, request }
  await assert.rejects(runShortComparison(plan, { ...options, budgetCny: 0.19 }), /估算预算/)
  await assert.rejects(runShortComparison(plan, { ...options, key: '' }), /APIKEY_FAN_API_KEY/)
  assert.equal(calls, 0)
  const result = await runShortComparison(plan, options)
  assert.equal(calls, 13)
  assert.equal(result.sent, 12)
  assert.equal(result.valid, 12)
  assert.ok(Math.abs(result.costCny - 12 * (200 * 2 + 32 * 8) / 1_000_000) < 1e-9)
  const config = await readFile(join(result.directory, 'private-config.json'), 'utf8')
  assert.equal(JSON.parse(config).provider, 'apikey-fan')
  assert.ok(!config.includes(key))
})

test('relay stops when the model is unavailable or a completion has unexpected reasoning', async t => {
  const output = await mkdtemp(join(tmpdir(), 'studio-short-relay-stop-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  const plan = await makeShortPlan('context', 'apikey-fan')
  const options = { budgetCny: 0.20, key: 'mock-relay-key', output }
  await assert.rejects(runShortComparison(plan, {
    ...options,
    request: async url => {
      assert.equal(url, 'https://api.apikey.fan/v1/models')
      return Response.json({ data: [{ id: 'deepseek-flash-economy' }] })
    },
  }), /未列出 deepseek-flash/)
  const result = await runShortComparison(plan, {
    ...options,
    request: async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: 'deepseek-flash' }] }) : Response.json({
      choices: [{ message: { content: '模拟译文' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 200, completion_tokens: 32, completion_tokens_details: { reasoning_tokens: 8 } },
    }),
  })
  assert.equal(result.sent, 1)
  assert.equal(result.valid, 0)
  assert.equal(result.skipped, 11)
  const attempts = await records(result.directory, 'private-results.jsonl')
  assert.equal(attempts[0].status, 'unexpected-reasoning')
  assert.ok(result.costCny > 0)
})
