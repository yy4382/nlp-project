import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import { runMeteredTranslation } from '../src/agent.ts'
import type { MeteredPaperModel } from '../src/pi-profile.ts'
import { insideExisting, makeJob, selectWorkspace } from '../src/workspace.ts'
import { relay, relayCost, shortMessage, translate, verifyRelayModel, type ShortSample } from './short-translation.ts'
import { IterationState, IterationStop } from './iteration-state.ts'
import { compactTexLogReads } from './tex-diagnostics.ts'

const piRequest = z.looseObject({ model: z.literal(relay.model), stream: z.literal(true),
  messages: z.array(z.looseObject({ role: z.string(), content: z.unknown().optional() })).nonempty(),
})
const cwdMarker = /\n\n<cwd>\n(\/[^\r\n]+)\n<\/cwd>$/u
const count = z.number().int().nonnegative()
const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex')
const event = z.object({
  usage: z.object({ prompt_tokens: count, completion_tokens: count,
    completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
  }).nullish(),
  choices: z.array(z.object({ finish_reason: z.string().nullish(), delta: z.object({
    reasoning_content: z.string().nullish(), reasoning: z.string().nullish(), reasoning_text: z.string().nullish(),
  }).nullish() })).optional(),
  error: z.unknown().optional(),
})

function streamCharge(text: string) {
  let cost: number | undefined
  let reason: string | undefined
  let done = false
  let finished = false
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '[DONE]') { done = true; continue }
    const part = event.parse(JSON.parse(data))
    if (part.error) reason = '中转站返回流式错误。'
    for (const choice of part.choices ?? []) {
      const { delta, finish_reason } = choice
      if (delta?.reasoning_content || delta?.reasoning || delta?.reasoning_text) reason = '中转站返回了推理内容。'
      if (finish_reason) {
        finished = true
        if (!['stop', 'tool_calls'].includes(finish_reason)) reason = `Pi 输出未正常完成（${finish_reason}）。`
      }
    }
    if (part.usage) {
      cost = relayCost(part.usage.prompt_tokens, part.usage.completion_tokens)
      if (part.usage.completion_tokens_details?.reasoning_tokens) reason = '中转站报告了推理 token。'
    }
  }
  return { value: text, cost, error: reason ?? (!done || !finished ? '流式响应不完整。' : undefined) }
}

export class IterationTransport {
  private verified = false
  private readonly state: IterationState
  private readonly key: string
  private readonly request: typeof fetch
  private readonly summarizeCompilerLogs: boolean

  constructor(state: IterationState, key: string, request: typeof fetch = fetch, options?: { summarizeCompilerLogs?: boolean }) {
    this.state = state
    this.key = key
    this.request = request
    this.summarizeCompilerLogs = options?.summarizeCompilerLogs ?? false
  }

  private async authorize() {
    if (this.verified) return
    if (!this.key.trim()) throw new IterationStop('missing-relay-key', '请设置 APIKEY_FAN_API_KEY。')
    try { await verifyRelayModel(this.key, this.request) } catch (error) {
      throw new IterationStop('relay-model-check', error instanceof Error ? error.message : '中转模型验证失败。')
    }
    this.verified = true
  }

  async authorizeBeforeSource() {
    this.state.assertNoUnknown()
    this.state.checkCost(1)
    await this.authorize()
  }

  async short(id: string, sample: ShortSample, prompt: string) {
    const message = shortMessage(sample)
    const maxOutput = sample.id === 'C01' ? 1024 : 768
    const reserve = relayCost(Buffer.byteLength(prompt + message) + 512, maxOutput)
    // The key check precedes the durable reservation. Cached responses need no credentials.
    const plan = { provider: 'apikey-fan' as const, maxOutput, reserve: reserve / 1_000_000 }
    return this.state.send(id, reserve, async () => {
      const result = await translate({ prompt, message }, plan, this.key, this.request)
      return {
        value: result, cost: result.costCny === undefined ? undefined : Math.round(result.costCny * 1_000_000),
        error: result.terminal ? result.status : undefined,
      }
    }, { authorize: () => this.authorize(), fingerprint: fingerprint(JSON.stringify([prompt, message, maxOutput])) })
  }

  async withPi<T>(id: string, run: (model: MeteredPaperModel, signal: AbortSignal, halt: () => void) => Promise<T>) {
    this.state.assertNoUnknown()
    const alreadySent = this.state.jobRequests(id)
    // Fix the TeX clock when a job first starts. Rebuilt jobs then see identical compile logs.
    const dateKey = `${id}/source-date`
    let sourceDate = this.state.get<number>(dateKey)
    if (sourceDate === undefined) {
      sourceDate = Math.floor(Date.now() / 60_000) * 60
      this.state.put(dateKey, sourceDate)
    }
    const token = randomUUID()
    const stop = new AbortController()
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(25 * 60_000)])
    let turn = 0
    let active = false
    let failure: unknown
    const proxy = createServer(async (incoming, outgoing) => {
      if (incoming.method !== 'POST' || incoming.url !== '/v1/chat/completions' || incoming.headers.authorization !== `Bearer ${token}`) {
        outgoing.writeHead(404).end()
        return
      }
      if (active || failure || signal.aborted) { outgoing.writeHead(409).end(); return }
      active = true
      try {
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of incoming) {
          const buffer = Buffer.from(chunk)
          bytes += buffer.length
          if (bytes > 1_500_000) throw new IterationStop('context-limit', 'Pi 请求超出评测上下文限制。')
          chunks.push(buffer)
        }
        const input = piRequest.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        // Keep the approved model and thinking setting regardless of Pi defaults.
        const { max_completion_tokens, max_tokens, ...rest } = input
        // Long enough for a whole translated TeX file; the reservation still bounds each call.
        const offered = Number(max_completion_tokens ?? max_tokens ?? 16_384)
        const cap = Number.isSafeInteger(offered) && offered > 0 ? Math.min(offered, 16_384) : 16_384
        const messages = this.summarizeCompilerLogs ? compactTexLogReads(input.messages) : input.messages
        let body = JSON.stringify({ ...rest, messages, model: relay.model, stream: true, n: 1,
          stream_options: { include_usage: true }, thinking: { type: 'disabled' }, max_tokens: cap })
        // Pi advertises its absolute working directory. Evaluations use task-relative paths
        // so the model also sees identical messages when a local scratch job is rebuilt.
        for (const message of input.messages) {
          if (message.role !== 'system' || typeof message.content !== 'string') continue
          const cwd = message.content.match(cwdMarker)?.[1]
          if (cwd) body = body.replaceAll(JSON.stringify(cwd).slice(1, -1), () => '.')
        }
        const reserve = relayCost(Buffer.byteLength(body) + 1024, cap)
        const text = await this.state.send(`${id}/pi-${++turn}`, reserve, async () => {
          const response = await this.request(relay.baseUrl + '/chat/completions', {
            method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
            headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json' }, body,
          })
          if (!response.ok) {
            await response.body?.cancel().catch(() => {})
            return { value: '', error: `HTTP ${response.status}` }
          }
          return streamCharge(await response.text())
        }, { fingerprint: fingerprint(body), authorize: () => this.authorize() })
        outgoing.writeHead(200, { 'content-type': 'text/event-stream' }).end(text)
      } catch (error) {
        failure = error
        outgoing.writeHead(502).end()
        stop.abort()
      } finally { active = false }
    })
    proxy.listen(0, '127.0.0.1')
    try {
      await once(proxy, 'listening')
      const address = proxy.address()
      if (!address || typeof address === 'string') throw new Error('计量代理启动失败。')
      let value: T
      try { value = await run({ jobId: id, sourceDate, baseUrl: `http://127.0.0.1:${address.port}/v1`, token, model: relay.model }, signal, () => stop.abort()) }
      catch (error) { throw failure ?? error }
      if (failure) throw failure
      if (turn < alreadySent) throw new IterationStop('configuration-changed', 'Pi 续跑没有重建全部已确认的请求，已停止。')
      return value
    } finally {
      proxy.closeAllConnections()
      await new Promise<void>(resolve => proxy.close(() => resolve()))
    }
  }

  async replay(id: string, sample: ShortSample, prompt: string) {
    return this.state.job(id, () => this.withPi(id, async (model, signal) => {
      const workspace = await selectWorkspace(join(this.state.directory, 'replay', id))
      const job = await makeJob(workspace, '2002.05202v1')
      await mkdir(join(job.cwd, 'inputs/source'), { recursive: true, mode: 0o700 })
      await mkdir(join(job.cwd, 'output/tex'), { recursive: true, mode: 0o700 })
      await writeFile(join(job.cwd, 'inputs/source/main.tex'), sample.text + '\n', { mode: 0o600 })
      await runMeteredTranslation(job, workspace, model, prompt,
        '读取 inputs/source/main.tex。把其中的完整 TeX 正文翻译为简体中文，保留 TeX 结构、公式及引用，写入 output/tex/section.tex。完成后简要报告文件路径。', signal)
      const translation = await insideExisting(job.cwd, 'output/tex/section.tex')
        .then(file => readFile(file, 'utf8')).catch(() => null)
      return { translation: translation?.trim() || null, status: translation?.trim() ? 'ok' : 'missing-artifact' }
    }))
  }
}
