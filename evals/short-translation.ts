import { randomInt, randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { deepseekCostCny } from '../src/deepseek-pricing.ts'
import { historicalBaselinePrompts, trainingStatePrompts } from './translation-variants.ts'

export const relay = {
  model: 'deepseek-flash', baseUrl: 'https://api.apikey.fan/v1', keyName: 'APIKEY_FAN_API_KEY',
  // Public peak base tariff without group or cache discounts (2026-11-21).
  rates: { input: 2, output: 8 },
} as const
const model = relay.model
const providers = {
  deepseek: { baseUrl: 'https://api.deepseek.com', keyName: 'DEEPSEEK_API_KEY' },
  'apikey-fan': relay,
} as const
type Provider = keyof typeof providers
const repeats = 2
const datasets = {
  tune: { ids: ['D01', 'D02', 'D03', 'D04', 'D05', 'D06'], estimatedInputLimit: 2048, maxOutput: 512 },
  context: { ids: ['C00', 'C01', 'C02'], estimatedInputLimit: 4096, maxOutput: 1024 },
}
type Dataset = keyof typeof datasets
const peak = Date.parse('2026-11-18T09:00:00+08:00') // Peak-rate example for budget estimates.
const versions = {
  baseline: historicalBaselinePrompts.translator,
  'training-state': trainingStatePrompts.translator,
}
const fixture = z.strictObject({ id: z.string().regex(/^[CDH]\d{2}$/), format: z.enum(['text', 'tex']), text: z.string().trim().min(1) })
export type ShortSample = z.infer<typeof fixture>
const count = z.number().int().nonnegative()
const usageSchema = z.object({
  prompt_tokens: count, completion_tokens: count, prompt_cache_hit_tokens: count.default(0),
  completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
}).refine(usage => usage.prompt_cache_hit_tokens <= usage.prompt_tokens)
const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().nullable(),
    message: z.object({
      content: z.string().nullable(), refusal: z.string().nullish(), reasoning_content: z.string().nullish(),
    }),
  })).length(1),
  usage: z.unknown().optional(),
})
const modelList = z.object({ data: z.array(z.object({ id: z.string() })) })

export function relayCost(input: number, output: number) {
  return input * relay.rates.input + output * relay.rates.output // Millionths of CNY.
}

function estimateCost(provider: Provider, timestamp: number, input: number, output: number, cacheHit: number) {
  if (provider === 'apikey-fan') return relayCost(input, output) / 1_000_000
  return deepseekCostCny(model, timestamp, { input: input - cacheHit, output, cacheRead: cacheHit, cacheWrite: 0 })!
}

export async function readShortCases(dataset: Dataset | 'holdout') {
  const ids = dataset === 'holdout' ? ['H01', 'H02', 'H03', 'H04', 'H05', 'H06'] : datasets[dataset].ids
  const raw = await readFile(new URL(`./translation-cases/${dataset}.jsonl`, import.meta.url), 'utf8')
  const cases = raw.trim().split(/\r?\n/).map(line => fixture.parse(JSON.parse(line)))
  const actualIds = new Set(cases.map(sample => sample.id))
  if (cases.length !== ids.length || !ids.every(id => actualIds.has(id))) {
    throw new Error('样例缺失、编号不符或重复。')
  }
  return cases
}

export function shortMessage(sample: ShortSample) {
  const format = sample.format === 'tex' ? '保留 TeX 命令、公式和引用键，只返回翻译后的 TeX 片段。' : '只返回简体中文译文。'
  return `请直接翻译以下短段落，不读写文件。${format}\n\n${sample.text}`
}

export async function makeShortPlan(dataset: Dataset = 'tune', provider: Provider = 'deepseek') {
  const { estimatedInputLimit, maxOutput } = datasets[dataset]
  const cases = await readShortCases(dataset)
  const reserve = estimateCost(provider, peak, estimatedInputLimit, maxOutput, 0)
  const tasks = cases.flatMap(sample => Array.from({ length: repeats }, (_, index) =>
    Object.entries(versions).map(([version, prompt]) => {
      const message = shortMessage(sample)
      if (Buffer.byteLength(prompt + message) + 128 > estimatedInputLimit) {
        throw new Error('样例或提示词超出预算估算的输入空间。')
      }
      return { version, prompt, message, sample, repeat: index + 1 }
    }),
  ).flat())
  return { provider, dataset, tasks, maxOutput, reserve, requests: tasks.length, estimatedPeakCny: tasks.length * reserve }
}

type ShortPlan = Awaited<ReturnType<typeof makeShortPlan>>
type Trial = ShortPlan['tasks'][number]
type Attempt = { status: string; translation: string | null; terminal?: boolean; costCny?: number; inputTokens?: number; outputTokens?: number; cacheHitTokens?: number }

export async function verifyRelayModel(key: string, request: typeof fetch) {
  let response: Response
  try {
    response = await request(`${providers['apikey-fan'].baseUrl}/models`, {
      redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${key}` },
    })
  } catch {
    throw new Error('APIKEY.FAN 模型目录请求失败。')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`APIKEY.FAN 模型目录请求返回 HTTP ${response.status}。`)
  }
  const catalog = modelList.safeParse(await response.json().catch(() => null))
  if (!catalog.success) throw new Error('APIKEY.FAN 模型目录返回格式无效。')
  if (!catalog.data.data.some(entry => entry.id === model)) {
    throw new Error(`当前 APIKEY.FAN 密钥的模型目录未列出 ${model}。`)
  }
}

export async function translate(task: Pick<Trial, 'prompt' | 'message'>, plan: Pick<ShortPlan, 'provider' | 'maxOutput' | 'reserve'>, key: string, request: typeof fetch): Promise<Attempt> {
  const { provider, maxOutput } = plan
  const relay = provider === 'apikey-fan'
  const start = Date.now()
  let response: Response
  try {
    response = await request(`${providers[provider].baseUrl}/chat/completions`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model, stream: false, thinking: { type: 'disabled' }, max_tokens: maxOutput,
        messages: [{ role: 'system', content: task.prompt }, { role: 'user', content: task.message }],
      }),
    })
  } catch {
    return { status: 'transport-error', translation: null, terminal: relay || undefined }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return { status: `http-${response.status}`, translation: null, terminal: relay || [401, 403, 429].includes(response.status) }
  }
  const parsed = completion.safeParse(await response.json().catch(() => null))
  if (!parsed.success) return { status: 'invalid-response', translation: null, terminal: relay || undefined }
  const usage = usageSchema.safeParse(parsed.data.usage)
  const charge = usage.success ? {
    inputTokens: usage.data.prompt_tokens, outputTokens: usage.data.completion_tokens, cacheHitTokens: usage.data.prompt_cache_hit_tokens,
    costCny: estimateCost(provider, start, usage.data.prompt_tokens, usage.data.completion_tokens, usage.data.prompt_cache_hit_tokens),
  } : {}
  const { finish_reason, message } = parsed.data.choices[0]
  if (relay) {
    if (message.reasoning_content?.trim() || (usage.data?.completion_tokens_details?.reasoning_tokens ?? 0) > 0) {
      return { status: 'unexpected-reasoning', translation: null, terminal: true, ...charge }
    }
    if (charge.costCny === undefined) return { status: 'unpriced-response', translation: null, terminal: true }
    if (charge.costCny > plan.reserve) return { status: 'usage-exceeds-estimate', translation: null, terminal: true, ...charge }
  }
  const text = message.content?.trim()
  if (finish_reason !== 'stop') return { status: `finish-${finish_reason}`, translation: null, ...charge }
  if (message.refusal || !text) return { status: message.refusal ? 'refused' : 'empty', translation: null, ...charge }
  return { status: 'ok', translation: text, ...charge }
}

export async function runShortComparison(
  plan: ShortPlan, { budgetCny, key, output, request = fetch }: { budgetCny: number; key: string; output: string; request?: typeof fetch },
) {
  const { provider, dataset, maxOutput, reserve } = plan
  if (!Number.isFinite(budgetCny) || budgetCny < plan.estimatedPeakCny) {
    throw new Error(`需确认不少于 ¥${plan.estimatedPeakCny.toFixed(6)} 的估算预算。`)
  }
  if (!key.trim()) throw new Error(`请配置 ${providers[provider].keyName}。`)
  if (provider === 'apikey-fan') await verifyRelayModel(key, request)
  await mkdir(output, { recursive: true, mode: 0o700 })
  const directory = await mkdtemp(join(output, `${dataset}-`))
  const put = (name: string, value: unknown) => writeFile(join(directory, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  const add = (name: string, value: unknown) => appendFile(join(directory, name), JSON.stringify(value) + '\n', { mode: 0o600 })
  await put('private-config.json', {
    dataset, provider, model, repeats, maxOutput, budgetCny,
    relayPeakRatesCnyPerMillion: provider === 'apikey-fan' ? relay.rates : undefined,
    versions,
  })
  const tasks = [...plan.tasks]
  for (let i = tasks.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[tasks[i], tasks[j]] = [tasks[j], tasks[i]]
  }
  let sent = 0, valid = 0, unpriced = 0, costCny = 0, allocated = 0
  for (const task of tasks) {
    if (allocated + reserve > budgetCny + 1e-9) break
    const blindId = randomUUID()
    const { translation, ...attempt } = await translate(task, plan, key, request)
    sent++
    if (translation !== null) valid++
    if (attempt.costCny === undefined) unpriced++
    costCny += attempt.costCny ?? 0
    allocated += attempt.costCny ?? reserve
    const pair = { id: task.sample.id, repeat: task.repeat, blindId }
    await add('private-results.jsonl', { ...pair, version: task.version, ...attempt })
    await add('review.jsonl', { ...pair, source: task.sample.text, translation, verdict: '' })
    if (attempt.terminal) break
  }
  const summary = { planned: plan.requests, sent, valid, unpriced, costCny, skipped: plan.requests - sent }
  await put('private-summary.json', summary)
  return { directory, ...summary }
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2)
    const dataset = argv.includes('--context') ? 'context' : 'tune'
    const provider = argv.includes('--relay') ? 'apikey-fan' : 'deepseek'
    const args = argv.filter(arg => arg !== '--context' && arg !== '--relay')
    if (args.length === 0 || (args.length === 1 && args[0] === '--dry-run')) {
      const { requests, estimatedPeakCny } = await makeShortPlan(dataset, provider)
      console.log(JSON.stringify({ mode: 'dry-run', provider, model, split: dataset, requests, estimatedPeakCny, sent: 0 }, null, 2))
    } else if (args.length === 2 && args[0] === '--execute') {
      const summary = await runShortComparison(await makeShortPlan(dataset, provider), {
        budgetCny: Number(args[1]), key: process.env[providers[provider].keyName] ?? '', output: resolve('local/prompt-eval/short'),
      })
      console.log(JSON.stringify(summary, null, 2))
      if (summary.valid !== summary.planned || summary.unpriced) process.exitCode = 1
    } else {
      throw new Error('用法：node evals/short-translation.ts --dry-run [--context] [--relay]，或使用 --execute <预算元> [--context] [--relay]。')
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : '短样例对照失败。')
    process.exitCode = 1
  }
}
