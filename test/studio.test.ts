import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, get as httpGet, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { zipSync } from 'fflate'
import { z } from 'zod'
import { finalPdfPath, glossaryPath, jobDetailSchema, jobSchema } from '../src/contracts.ts'
import { loadPaperModels } from '../src/pi-profile.ts'
import { piProfilePath, selectWorkspace } from '../src/workspace.ts'
import { runJob } from '../src/agent.ts'
import { inspectPage, paperInput, prepareTex, publishTexPdf, runLatexmk, runXeLaTeX, unpack } from '../src/source.ts'
import { resolveTexCompiler } from '../src/tex-compiler.ts'
import { launchStudio } from '../src/server.ts'
import { readJobUsage } from '../src/usage.ts'

test('preserves arXiv versions and accepts HTTP(S) URLs', () => {
  assert.deepEqual(paperInput('https://arxiv.org/pdf/2401.04088v2.pdf'), {
    input: 'https://arxiv.org/pdf/2401.04088v2.pdf', arxiv: '2401.04088v2', url: 'https://arxiv.org/pdf/2401.04088v2',
  })
  assert.equal(paperInput('hep-th/9901001').arxiv, 'hep-th/9901001')
  assert.equal(paperInput('http://127.0.0.1:8080/paper.pdf').url, 'http://127.0.0.1:8080/paper.pdf')
  assert.throws(() => paperInput('file:///paper.pdf'), /HTTP/)
})

test('unpacks nested TeX sources and rejects archive traversal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-archive-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = await realpath(root)
  const source = join(cwd, 'inputs/source')
  await mkdir(source, { recursive: true })
  await mkdir(join(cwd, 'output/tex'), { recursive: true })
  await unpack(Buffer.from(zipSync({ 'paper/main.tex': Buffer.from('\\documentclass{article}') })), source)
  assert.deepEqual(await prepareTex(cwd, 'source'), ['output/tex/paper/main.tex'])
  await writeFile(join(cwd, 'output/tex/paper/main.tex'), 'translated')
  assert.match(await readFile(join(source, 'paper/main.tex'), 'utf8'), /documentclass/)
  await assert.rejects(prepareTex(cwd, 'source'), /已经存在/)
  await assert.rejects(unpack(Buffer.from(zipSync({ '../outside.tex': Buffer.from('escaped') })), root), /路径/)
})

test('prices DeepSeek sessions in CNY by model, cache usage, and Beijing billing time', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'studio-deepseek-usage-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, cost: { total: 999 } }
  const request = (model: string, date: string) => JSON.stringify({
    type: 'message',
    message: { role: 'assistant', provider: 'deepseek', model, timestamp: Date.parse(date), usage },
  })
  const coordinator = join(cwd, 'sessions/coordinator')
  const translator = join(cwd, 'sessions/translator')
  await Promise.all([mkdir(coordinator, { recursive: true }), mkdir(translator, { recursive: true })])
  await writeFile(join(coordinator, 'pi.jsonl'), [
    request('deepseek-flash', '2026-11-18T09:00:00+08:00'),
    request('deepseek-flash', '2026-11-18T12:00:00+08:00'),
  ].join('\n'))
  await writeFile(join(translator, 'pi.jsonl'), [
    request('deepseek-v4-pro', '2026-11-18T14:00:00+08:00'),
    request('deepseek-v4-pro', '2027-10-01T14:00:00+08:00'),
    request('deepseek-v4-flash', '2026-11-21T14:00:00+08:00'),
  ].join('\n'))

  const result = await readJobUsage(cwd)
  assert.ok(result)
  assert.equal(result.usdToCny, undefined)
  assert.equal(result.input, 10_000_000)
  assert.equal(result.cacheRead, 5_000_000)
  assert.ok(Math.abs(result.costCny - (10.04 + 5.02 + 36.30 + 18.15 + 5.02)) < 1e-9)
  assert.equal(result.deepseekCostCny, result.costCny)
})

interface ModelAction {
  tool?: string
  args?: object
  text?: string
}

const modelRequest = z.object({
  model: z.string(),
  tools: z.array(z.object({ function: z.object({ name: z.string(), description: z.string().optional() }) })).optional(),
  messages: z.array(z.object({ role: z.string() }).passthrough()),
})

function sendTurn(response: ServerResponse, model: string, action?: ModelAction, inputTokens = 100) {
  const toolCall = action?.tool && { index: 0, id: 'call_' + action.tool, type: 'function',
    function: { name: action.tool, arguments: JSON.stringify(action.args) } }
  const event = (delta: object, finish_reason: string | null = null) => ({
    id: 'one', object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta, finish_reason }],
  })
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const frame of [
    event({ role: 'assistant' }),
    event(toolCall ? { tool_calls: [toolCall] } : { content: action?.text ?? '完成' }),
    event({}, toolCall ? 'tool_calls' : 'stop'),
    {
      ...event({}),
      choices: [],
      usage: { prompt_tokens: inputTokens, completion_tokens: 20, total_tokens: inputTokens + 20, prompt_tokens_details: { cached_tokens: 40 } },
    },
  ]) response.write('data: ' + JSON.stringify(frame) + '\n\n')
  response.end('data: [DONE]\n\n')
}

test('passes TeX arguments to both native compilers and only publishes the selected PDF', { skip: process.platform === 'win32' }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paper-tex-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const tree = join(root, 'output/tex/nested')
  await Promise.all([mkdir(bin), mkdir(tree, { recursive: true })])
  await writeFile(join(tree, 'main paper.tex'), 'Test TeX')
  await writeFile(join(bin, 'xelatex'), [
    '#!/bin/sh',
    'printf "%s\\n" "$@" > xelatex-argv.txt',
    'for arg do if [ "$arg" = "fault.tex" ]; then',
    `  printf '%s\\n' './fault.tex:7: Package fontspec Error:' '(fontspec) The font "Test Missing" cannot be found.'; exit 1`,
    'fi; done',
    'printf "%s\\n" "%PDF-1.7 xelatex fixture" > "agent draft.pdf"',
    `printf "%s\\n" 'Output written on "agent draft.pdf" (1 page).'`,
  ].join('\n'), { mode: 0o700 })
  await writeFile(join(bin, 'latexmk'), [
    '#!/bin/sh',
    'printf "%s\\n" "$@" > latexmk-argv.txt',
    '[ -f "nested/main paper.tex" ] || exit 1',
    'command -v xelatex >/dev/null || exit 1',
    '[ -d "$TEXMFVAR" ] && [ "$TEXMFVAR" = "$TMPDIR" ] || exit 1',
    'printf "%s\\n" "%PDF-1.7" > nested/paper-translated.pdf',
    `printf '%s\\n' 'LaTeX Warning: Reference example undefined.' 'Overfull \\hbox (100.0pt too wide)'`,
    `printf '%s\\n' 'Overfull \\hbox (2.0pt too wide) in paragraph at lines 3--4' 'Underfull \\vbox (badness 10000)' 'Output written on paper-translated.xdv (2 pages).' > nested/paper-translated.log`,
    `for arg do if [ "$arg" = "-f" ]; then printf '%s\\n' './main paper.tex:9: LaTeX Error: Missing \\begin{document}.' >> nested/paper-translated.log; fi; done`,
  ].join('\n'), { mode: 0o700 })

  const env = { PATH: process.env.PATH, PAPER_AGENT_TEX_IMAGE: process.env.PAPER_AGENT_TEX_IMAGE }
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.PATH = [bin, env.PATH].join(delimiter)
  delete process.env.PAPER_AGENT_TEX_IMAGE

  const compiler = await resolveTexCompiler()
  assert.equal(compiler?.kind, 'local')
  assert.equal(compiler.latexmk, join(bin, 'latexmk'))
  const latexmkArgs = ['-xelatex', '-outdir=nested', '-jobname=paper-translated', 'nested/main paper.tex']
  const result = await runLatexmk(root, latexmkArgs, compiler)
  assert.equal(result.pdf, 'output/tex/nested/paper-translated.pdf')
  await assert.rejects(readFile(join(root, finalPdfPath)), { code: 'ENOENT' })
  const latexmkArgv = await readFile(join(root, 'output/tex/latexmk-argv.txt'), 'utf8')
  assert.deepEqual(latexmkArgv.trimEnd().split('\n'), ['-norc', '-latexoption=-no-shell-escape', ...latexmkArgs])
  const nested = await runLatexmk(root, ['-xelatex', '-cd', '-jobname=paper-translated', 'nested/main paper.tex'], compiler)
  assert.equal(nested.pdf, result.pdf)
  await assert.rejects(publishTexPdf(root, 'output/tex/../other.pdf'), /超出了任务工作区/)
  assert.equal((await publishTexPdf(root, nested.pdf)).path, finalPdfPath)
  await assert.rejects(runLatexmk(root, ['-e', ...latexmkArgs], compiler), /不可用/)
  await assert.rejects(runLatexmk(root, ['-xelatex=other', ...latexmkArgs], compiler), /不可用/)
  assert.equal(await readFile(join(root, finalPdfPath), 'utf8'), '%PDF-1.7\n')
  assert.deepEqual((await readdir(join(root, 'output'))).sort(), ['paper-translated.pdf', 'tex'])

  const args = ['-file-line-error', '-jobname=agent draft', 'nested/main paper.tex']
  const direct = await runXeLaTeX(root, args, compiler)
  assert.equal(direct.pdf, 'output/tex/agent draft.pdf')
  assert.equal(await readFile(join(root, finalPdfPath), 'utf8'), '%PDF-1.7\n')
  await publishTexPdf(root, direct.pdf)
  const argv = await readFile(join(root, 'output/tex/xelatex-argv.txt'), 'utf8')
  assert.deepEqual(argv.trimEnd().split('\n'), ['-no-shell-escape', ...args])
  assert.equal(await readFile(join(root, finalPdfPath), 'utf8'), '%PDF-1.7 xelatex fixture\n')
  await assert.rejects(runXeLaTeX(root, ['--shell-escape', ...args], compiler), /由工作台管理/)
  await assert.rejects(runXeLaTeX(root, ['-output-driver=other', ...args], compiler), /由工作台管理/)
  await assert.rejects(runXeLaTeX(root, ['-jobname', '../outside', 'nested/main paper.tex'], compiler), /由工作台管理/)
  await assert.rejects(runXeLaTeX(root, ['fault.tex'], compiler, undefined, undefined, true), /fault\.tex:7:[\s\S]+Test Missing/)
  assert.equal((await runXeLaTeX(root, args, compiler, undefined, undefined, true)).pages, 1)
  const checked = await runLatexmk(root, latexmkArgs, compiler, undefined, undefined, true)
  assert.equal(checked.pages, 2)
  assert.deepEqual(checked.diagnostics, { overfull: 1, underfull: 1, other: 0, logPath: 'output/tex/nested/paper-translated.log' })
  assert.match(checked.log, /2\.0pt too wide/)
  assert.doesNotMatch(checked.log, /100\.0pt|undefined/)
  const checkedArgv = await readFile(join(root, 'output/tex/latexmk-argv.txt'), 'utf8')
  assert.match(checkedArgv, /-file-line-error\n-halt-on-error\n-interaction=nonstopmode/)
  await assert.rejects(runLatexmk(root, ['-f', ...latexmkArgs], compiler, undefined, undefined, true), /main paper\.tex:9:[\s\S]+makeatletter/)

  process.env.PAPER_AGENT_TEX_IMAGE = 'paper-studio-tex'
  assert.deepEqual(await resolveTexCompiler(), { kind: 'docker', image: 'paper-studio-tex' })
})

test('the coordinator selects child tasks and can resume the original Pi translation session', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paper-studio-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const mockCalls: Array<{ model: string; turns: number; names: string[]; messages: unknown[] }> = []
  const file = 'inputs/pdf/text.txt'
  const translated = 'output/fragments/part.md'
  const translatedSecond = 'output/fragments/part-two.md'
  const draftPdf = 'output/tex/draft.pdf'
  const sourceUrl = 'https://example.org/nlp-terms'
  const glossaryText = '| English | 中文 | 来源 |\n| --- | --- | --- |\n| attention | 注意力 | ' + sourceUrl + ' |'
  const queries = ['attention NLP 中文术语', 'context window 中文术语']
  const searched: Array<{ authorization: string | null; query: string }> = []
  const originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (input !== 'https://api.deepseek.com/v1/tools/search') return originalFetch(input, init)
    const { query } = z.object({ query: z.string(), count: z.literal(5) }).parse(JSON.parse(String(init?.body)))
    searched.push({ authorization: new Headers(init?.headers).get('authorization'), query })
    return Response.json({ results: query === queries[0] ? [{
      title: 'NLP glossary', url: sourceUrl, snippet: 'Attention 是注意力机制。',
      summary: '机器翻译中的 attention 常译为注意力。', authority: 3,
    }] : [] })
  })
  const originalPdf = '%PDF-1.7\noriginal fixture'
  const translatedPdf = '%PDF-1.7\ntranslated fixture'
  const fake = createServer(async (request, response) => {
    if (request.url === '/original.pdf') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' }).end(originalPdf)
      return
    }
    if (request.url === '/publisher') {
      response.writeHead(302, { Location: '/site/index.html' }).end()
      return
    }
    if (request.url === '/site/index.html') {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Conference</title><a href="template.zip">LaTeX template</a>')
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const state = modelRequest.parse(JSON.parse(Buffer.concat(chunks).toString()))
    const names = state.tools?.map(tool => tool.function.name) ?? []
    const turns = state.messages.filter(item => item.role === 'tool').length
    mockCalls.push({ model: state.model, turns, names, messages: state.messages })
    const userMessages = state.messages.filter(message => message.role === 'user')
    function textOf(content: unknown) {
      if (typeof content === 'string') return content
      const parts = z.array(z.object({ text: z.string() })).safeParse(content)
      return parts.success ? parts.data.map(part => part.text).join('') : ''
    }
    const initial = textOf(userMessages[0]?.content)
    const latest = textOf(userMessages.at(-1)?.content)
    const childResult = z.object({ agentId: z.uuid(), summary: z.string() })
    const toolMessages = state.messages.filter(message => message.role === 'tool')
    const children = toolMessages.flatMap(message => {
      try {
        const result = childResult.safeParse(JSON.parse(textOf(message.content)))
        return result.success ? [result.data] : []
      } catch {
        return []
      }
    })
    const firstTranslatorId = children[0]?.agentId
    if (names.includes('spawn_subagent') && latest === '请继续检查现有译稿。') {
      if (!children.some(child => child.summary === '已完成第二次修订。')) {
        await delay(200)
        sendTurn(response, state.model, {
          tool: 'send_subagent_message', args: { agentId: firstTranslatorId, message: '再核对第二句。' },
        })
      } else if (!toolMessages.some(message => textOf(message.content).includes(finalPdfPath))) {
        sendTurn(response, state.model, { tool: 'publish_pdf', args: { path: draftPdf } })
      } else {
        sendTurn(response, state.model, { text: '已继续检查现有译稿。' })
      }
      return
    }
    const translationOutput = initial.includes(translatedSecond) ? translatedSecond : translated
    if (state.model === 'mock-translator' && latest === '先修正术语。') {
      sendTurn(response, state.model, turns === 3
        ? { tool: 'edit', args: { path: translated, edits: [{ oldText: '测试学术译稿。', newText: '已统一术语。' }] } }
        : { text: '已完成第一次修订。' })
      return
    }
    if (state.model === 'mock-translator' && latest === '再核对第二句。') {
      sendTurn(response, state.model, [
        { tool: 'read', args: { path: translated } },
        { tool: 'edit', args: { path: translated, edits: [{ oldText: '已统一术语。', newText: '修订后的学术译稿。' }] } },
        { text: '已完成第二次修订。' },
      ][turns - 4])
      return
    }
    const action = names.includes('spawn_subagent') ? [
      { tool: 'set_paper_title', args: { title: 'An Academic Translation Test' } },
      { tool: 'report_progress', args: { stage: 'source', message: '检查论文来源' } },
      { tool: 'fetch_arxiv_source', args: {} },
      { tool: 'spawn_subagent', args: { agent: 'translator', task: `翻译 ${file}，写入 ${translated}。` } },
      { tool: 'read', args: { path: translated } },
      { tool: 'send_subagent_message', args: { agentId: firstTranslatorId, message: '先修正术语。' } },
      { tool: 'spawn_subagent', args: { agent: 'terminology', task: `研究 ${file}，把词表存到 ${glossaryPath}。` } },
      { tool: 'spawn_subagent', args: { agent: 'translator', task: `参考 ${glossaryPath} 翻译 ${file}，写入 ${translatedSecond}。` } },
      { tool: 'spawn_subagent', args: { agent: 'worker', task: '检查排版路线。' } },
      { tool: 'ls', args: { path: 'output' } },
      { tool: 'write', args: { path: 'output/layout-notes.md', content: '测试版式记录' } },
      { tool: 'write', args: { path: '../escaped.md', content: 'outside' } },
      { tool: 'write', args: { path: 'output/tex/link/nested/escaped.md', content: 'outside' } },
      { tool: 'report_progress', args: { stage: 'review', message: '检查排版记录' } },
      { text: '译稿已保存。' },
    ][turns] : state.model === 'mock-translator' ? [
      ...(initial.includes(glossaryPath) ? [{ tool: 'read', args: { path: glossaryPath } }] : []),
      { tool: 'read', args: { path: file, offset: 1, limit: 1 } },
      { tool: 'write', args: { path: translationOutput, content: 'An “academic” test.' } },
      { tool: 'edit', args: { path: translationOutput, edits: [{ oldText: 'An "academic" test.', newText: '测试学术译稿。' }] } },
      { text: '完成翻译。' },
    ][turns] : initial === '检查排版路线。'
      ? { text: '已检查排版路线。' }
      : [
        { tool: 'read', args: { path: file } },
        { tool: 'write', args: { path: file, content: 'cannot overwrite the original' } },
        ...(names.includes('search_terminology') ? queries.map(query => ({ tool: 'search_terminology', args: { query } })) : []),
        { tool: 'write', args: { path: glossaryPath, content: names.includes('search_terminology') ? glossaryText : 'attention：注意力（待核验）' } },
        { text: '词表已保存。' },
      ][turns]
    sendTurn(response, state.model, action)
  })
  fake.listen(0, '127.0.0.1')
  await once(fake, 'listening')
  t.after(() => { fake.closeAllConnections(); fake.close() })
  const fakeDir = join(root, piProfilePath)
  await mkdir(fakeDir, { recursive: true })
  const address = fake.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = 'http://127.0.0.1:' + address.port
  const page = await inspectPage(baseUrl + '/publisher')
  assert.equal(page.url, baseUrl + '/site/index.html')
  assert.equal(page.links[0].url, baseUrl + '/site/template.zip')
  await writeFile(join(fakeDir, 'models.json'), JSON.stringify({
    providers: { example: {
      baseUrl: baseUrl + '/v1',
      api: 'openai-completions', apiKey: 'mock',
      models: ['mock-lead', 'mock-translator'].map(id => ({
        id, cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
      })),
    } },
  }))
  t.mock.method(process, 'cwd', () => root)
  const env = {
    DEEPSEEK_API_KEY: 'test-terminology-key',
    PAPER_AGENT_TEX_IMAGE: 'paper-studio-tex-fixture',
    PAPER_AGENT_COORDINATOR_MODEL: 'example/mock-lead',
    PAPER_AGENT_TRANSLATOR_MODEL: 'example/mock-translator',
    PAPER_AGENT_USD_CNY_RATE: '7.2',
  }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const studio = await launchStudio({
    frontend: false,
    async run(job, paper, workspace, continuation) {
      if (!continuation) {
        await writeFile(join(job.cwd, file), 'An academic translation test.')
        await symlink(root, join(job.cwd, 'output/tex/link'), process.platform === 'win32' ? 'junction' : 'dir')
      }
      await runJob(job, paper, workspace, continuation)
    },
  })
  t.after(() => { studio.server.closeAllConnections(); return studio.close() })
  const origin = new URL(studio.url).origin
  const request = (path: string, input?: object) => fetch(origin + path, {
    method: input ? 'POST' : 'GET',
    headers: input ? { 'content-type': 'application/json' } : undefined,
    ...(input && { body: JSON.stringify(input) }),
  })

  assert.equal(new URL(studio.url).hash, '')
  assert.equal((await fetch(origin + '/api/workspace')).status, 200)
  const localhost = 'http://localhost:' + new URL(origin).port
  const local = await fetch(localhost + '/api/workspace', {
    method: 'POST',
    headers: { Origin: localhost, 'content-type': 'application/json' },
    body: JSON.stringify({ path: null }),
  })
  assert.equal(local.status, 200)
  const denied = await fetch(origin + '/api/workspace', { headers: { Origin: 'https://example.org' } })
  assert.equal(denied.status, 403)
  const { error } = await denied.json()
  assert.ok(error.includes(origin) && error.includes(localhost))
  const otherHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    httpGet(origin + '/api/workspace', { headers: { Host: 'example.org:' + new URL(origin).port } }, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject)
  })
  assert.equal(otherHostStatus, 403)
  assert.equal((await (await request('/api/workspace')).json()).workspace, null)
  assert.equal((await (await request('/api/workspace', { path: '' })).json()).workspace, root)
  assert.deepEqual(await readdir(root), ['paper-jobs'])
  async function waitForJob(endpoint: string) {
    for (let count = 0; count < 120; count++) {
      const detail = jobDetailSchema.parse(await (await request(endpoint)).json())
      if (detail.status !== 'running') return detail
      await delay(100)
    }
    throw new Error('The translation job did not finish.')
  }
  async function translatePaper() {
    const response = await request('/api/jobs', { source: baseUrl + '/original.pdf' })
    assert.equal(response.status, 202)
    const job = jobSchema.parse(await response.json())
    const endpoint = '/api/jobs/' + job.id
    return { job, endpoint, detail: await waitForJob(endpoint) }
  }
  const { job, endpoint, detail } = await translatePaper()
  assert.equal(detail.status, 'review', JSON.stringify(detail))
  assert.equal(detail.title, 'An Academic Translation Test')
  assert.equal((await (await request('/api/jobs')).json())[0].title, detail.title)
  assert.deepEqual(detail.progress, { stage: 'review', message: '检查排版记录', visited: ['source', 'review'] })
  assert.equal(detail.glossary, glossaryText)
  assert.ok(detail.activity.some(entry => entry.kind === 'progress' && entry.detail === '检查排版记录'))
  assert.ok(detail.usage)
  assert.equal(detail.usage.input, mockCalls.length * 100)
  assert.equal(detail.usage.output, mockCalls.length * 20)
  assert.equal(detail.usage.cacheRead, mockCalls.length * 40)
  assert.equal(detail.glossarySearchRequests, 1)
  assert.equal(detail.usage.searchCostCny, 0.005)
  assert.ok(Math.abs(detail.usage.costCny - (mockCalls.length * 0.0003 * 7.2 + 0.005)) < 1e-9)
  assert.deepEqual(searched, queries.map(query => ({ authorization: 'Bearer test-terminology-key', query })))
  assert.equal(detail.delegated, 2)
  const glossaryDone = detail.activity.findIndex(entry => entry.agent === '术语子 Agent' && entry.kind === 'done')
  const firstTranslation = detail.activity.findIndex(entry => entry.agent === '翻译子 Agent' && entry.kind === 'delegate')
  assert.ok(firstTranslation >= 0 && glossaryDone > firstTranslation)
  const translatorStarts = mockCalls.filter(call => call.model === 'mock-translator' && call.turns === 0)
  assert.equal(translatorStarts.length, 2)
  assert.ok(translatorStarts.every(call => !JSON.stringify(call.messages).includes(sourceUrl)))
  assert.ok(mockCalls.some(call => call.model === 'mock-translator' && JSON.stringify(call.messages).includes(sourceUrl)))
  assert.ok(detail.activity.some(entry => entry.agent === '通用子 Agent' && entry.kind === 'done'))
  assert.ok(mockCalls.some(call => call.names.includes('search_terminology') &&
    JSON.stringify(call.messages).includes('机器翻译中的 attention 常译为注意力。')))
  assert.equal(detail.cwd, join(root, 'paper-jobs', job.id))
  assert.ok(detail.activity.some(entry => entry.agent === '翻译子 Agent' && entry.kind === 'done'))
  assert.ok(detail.activity.some(entry => entry.kind === 'error' &&
    entry.message === 'fetch_arxiv_source' && entry.detail?.includes('没有 arXiv ID')))
  const leadTools = mockCalls.find(call => call.model === 'mock-lead')?.names ?? []
  assert.ok(['spawn_subagent', 'send_subagent_message', 'fetch_original_pdf', 'publish_pdf', 'xelatex', 'latexmk'].every(name => leadTools.includes(name)))
  assert.ok(!leadTools.includes('bash'))
  assert.deepEqual(mockCalls.find(call => call.model === 'mock-translator')?.names.sort(),
    ['edit', 'ls', 'read', 'write'])
  assert.match(JSON.stringify(mockCalls), /An academic translation test/)
  assert.equal(detail.activity.filter(entry => entry.kind === 'error' && entry.message === 'write').length, 3)
  assert.deepEqual(await readdir(root), ['paper-jobs'])
  assert.deepEqual(await readdir(join(root, 'paper-jobs')).then(entries => entries.sort()), ['.pi', job.id])
  assert.equal((await readdir(join(job.cwd, 'sessions/coordinator'))).length, 1)
  assert.equal((await readdir(join(job.cwd, 'sessions/terminology'))).length, 1)
  assert.equal((await readdir(join(job.cwd, 'sessions/translator'))).length, 2)
  const glossaryDownload = await request(endpoint + '/artifact?path=' + encodeURIComponent(glossaryPath))
  assert.equal(await glossaryDownload.text(), glossaryText)
  const download = await request(endpoint + '/artifact?path=' + encodeURIComponent(translated))
  assert.equal(await download.text(), '已统一术语。')
  assert.ok(detail.artifacts.includes('output/layout-notes.md'))
  assert.equal(detail.finalPdf, undefined)
  assert.equal((await request(endpoint + '/pdf/translated')).status, 404)
  const original = await request(endpoint + '/pdf/original')
  assert.match(original.headers.get('content-disposition') ?? '', /^inline/)
  assert.equal(await original.text(), originalPdf)
  assert.equal(await readFile(join(job.cwd, 'inputs/pdf/original.pdf'), 'utf8'), originalPdf)

  const finalPdf = { status: 'compiled', path: finalPdfPath } as const
  await writeFile(join(job.cwd, draftPdf), translatedPdf)
  assert.equal((await request(endpoint + '/pdf/translated')).status, 404)

  assert.equal(detail.canContinue, true)
  for (const [message, target] of [['read', file], ['write', translated], ['edit', translated]]) {
    assert.ok(detail.activity.some(entry => entry.kind === 'tool_done' && entry.message === message && entry.target === target))
  }
  assert.equal((await request(endpoint + '/continue', { prompt: '  ' })).status, 400)
  const followUp = { prompt: '请继续检查现有译稿。' }
  const resumed = await request(endpoint + '/continue', followUp)
  assert.equal(resumed.status, 202)
  assert.equal(jobSchema.parse(await resumed.json()).status, 'running')
  assert.equal((await request(endpoint + '/continue', followUp)).status, 409)
  const after = await waitForJob(endpoint)
  assert.equal(after.status, 'completed', after.error ?? after.status)
  assert.equal(after.summary, '已继续检查现有译稿。')
  assert.equal(after.delegated, detail.delegated)
  assert.equal(await readFile(join(job.cwd, translated), 'utf8'), '修订后的学术译稿。')
  assert.equal((await readdir(join(job.cwd, 'sessions/translator'))).length, 2)
  const revision = mockCalls.find(call => call.model === 'mock-translator' && JSON.stringify(call.messages).includes('再核对第二句。'))
  assert.match(JSON.stringify(revision?.messages), /完成翻译。/)
  assert.match(JSON.stringify(revision?.messages), /已完成第一次修订。/)
  assert.deepEqual(after.finalPdf, finalPdf)
  const finalDownload = await request(endpoint + '/pdf/translated?download=1')
  assert.match(finalDownload.headers.get('content-disposition') ?? '', /^attachment/)
  assert.equal(await finalDownload.text(), translatedPdf)
  assert.equal((await readdir(join(job.cwd, 'sessions/coordinator'))).length, 1)
  const resumedMessages = mockCalls.at(-1)?.messages
  assert.match(JSON.stringify(resumedMessages), /译稿已保存。/)
  assert.match(JSON.stringify(resumedMessages), /请继续检查现有译稿。/)
  assert.deepEqual(modelRequest.shape.messages.parse(resumedMessages).find(message => message.role === 'system'),
    modelRequest.shape.messages.parse(mockCalls[0].messages).find(message => message.role === 'system'))


  assert.equal((await (await request('/api/workspace', { path: null })).json()).workspace, null)
  assert.equal((await request('/api/jobs')).status, 409)
  assert.equal((await (await request('/api/workspace', { path: '' })).json()).workspace, root)
  assert.equal((await (await request('/api/jobs')).json())[0].id, job.id)

  const newWorkspace = join(root, 'new-parent', 'papers')
  assert.equal((await (await request('/api/workspace', { path: newWorkspace })).json()).workspace, newWorkspace)
  assert.deepEqual(await readdir(join(newWorkspace, 'paper-jobs')), [])
  assert.equal((await request('/api/workspace', { path: join(fakeDir, 'models.json') })).status, 400)
  assert.equal((await (await request('/api/workspace')).json()).workspace, newWorkspace)

  delete process.env.DEEPSEEK_API_KEY
  await request('/api/workspace', { path: '' })
  const offline = await translatePaper()
  assert.equal(offline.detail.status, 'review')
  assert.equal(offline.detail.delegated, 2)
  assert.equal(offline.detail.usage?.searchCostCny, undefined)
  assert.equal(searched.length, queries.length)
  assert.match(await readFile(join(offline.job.cwd, glossaryPath), 'utf8'), /待核验/)
})


test('the application Pi profile and DeepSeek key take precedence over personal Pi settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'paper-pi-profile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const personalProfile = join(root, 'personal-pi')
  await mkdir(personalProfile)
  await writeFile(join(personalProfile, 'settings.json'), JSON.stringify({
    defaultProvider: 'openai-codex', defaultModel: 'gpt-6.1-sol',
  }))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = personalProfile
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  })
  const workspace = await selectWorkspace(join(root, 'work'))
  const profile = join(workspace, piProfilePath)
  const models = await loadPaperModels(workspace, {
    DEEPSEEK_API_KEY: 'fixture-only',
  })
  assert.equal(models.agentDir, profile)
  assert.equal(models.lead.provider, 'deepseek')
  assert.equal(models.lead.id, 'deepseek-flash')
  assert.equal(models.translator, models.lead)
  assert.equal(models.runtime.getProviderAuthStatus('deepseek').source, 'runtime')
  assert.deepEqual(await readdir(personalProfile), ['settings.json'])
})

// Exercise the actual Windows executables; the POSIX argv fixture above is skipped on Windows.
test('studio bounds rework, refuses a stale PDF, and can stop and resume a single task', { skip: process.platform === 'win32', timeout: 12_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-rework-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = await selectWorkspace(root)
  const bin = join(root, 'bin')
  await mkdir(bin)
  const tex = 'output/tex/main.tex'
  const pdf = 'output/tex/main.pdf'
  await writeFile(join(bin, 'xelatex'), [
    '#!/bin/sh',
    "printf '%s\\n' '%PDF-1.7 revision fixture' > main.pdf",
    "printf '%s\\n' 'Output written on main.pdf (1 page).'",
    `printf '%s\\n' 'Underfull \\hbox (badness 1300)' 'Overfull \\hbox (12.0pt too wide)' 'Output written on main.pdf (1 page).' > main.log`,
  ].join('\n'), { mode: 0o700 })
  const signals = new EventEmitter()
  const blocked = once(signals, 'blocked')
  const disconnected = once(signals, 'disconnected')
  let childTurns = 0
  let loopTurns = 0
  let largeTurns = 0
  const resumeMessages: Array<{ prompt: string; previousResults: number }> = []
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const state = modelRequest.parse(JSON.parse(Buffer.concat(chunks).toString()))
    const source = JSON.stringify(state.messages.find(message => message.role === 'user')?.content)
    const results = state.messages.filter(message => message.role === 'tool')
    if (source.includes('cancel.pdf')) {
      const prompt = JSON.stringify(state.messages.findLast(message => message.role === 'user')?.content)
      if (prompt.includes('继续这个已中断的任务')) {
        resumeMessages.push({ prompt, previousResults: results.length })
        sendTurn(response, state.model, [
          { tool: 'xelatex', args: { args: ['main.tex'] } },
          { tool: 'publish_pdf', args: { path: pdf } },
          { text: '已从保存的译稿继续并交付 PDF。' },
        ][results.length - 2])
      } else if (!results.length) {
        sendTurn(response, state.model, { tool: 'write', args: { path: tex, content: 'saved translation' } })
      } else if (results.length === 1) {
        sendTurn(response, state.model, { tool: 'report_progress', args: { stage: 'review', message: '译稿已保存' } })
      } else {
        response.once('close', () => signals.emit('disconnected'))
        response.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders()
        signals.emit('blocked')
      }
      return
    }
    if (source.includes('loop.pdf')) {
      loopTurns++
      sendTurn(response, state.model, results.length % 2 === 0
        ? { tool: 'xelatex', args: { args: ['main.tex'] } }
        : { tool: 'read', args: { path: tex } })
      return
    }
    if (source.includes('large.pdf')) {
      const description = (name: string) => state.tools?.find(tool => tool.function.name === name)?.function.description
      assert.match(description('write') ?? '', /output\/fragments\//)
      assert.match(description('read') ?? '', /无法读取 PDF 页面/)
      largeTurns++
      sendTurn(response, state.model, [
        { tool: 'write', args: { path: tex, content: 'substantial new translation' } },
        { tool: 'xelatex', args: { args: ['main.tex'] } },
        { tool: 'publish_pdf', args: { path: pdf } },
        { text: '已编译并交付。' },
      ][results.length], 3_100_000)
      return
    }
    if (source.includes('repeat exact edit')) {
      childTurns++
      sendTurn(response, state.model, { tool: 'edit', args: { path: tex, edits: [{ oldText: 'absent', newText: 'retry' }] } })
      return
    }
    sendTurn(response, state.model, [
      { tool: 'spawn_subagent', args: { agent: 'translator', task: 'repeat exact edit' } },
      { tool: 'xelatex', args: { args: ['main.tex'] } },
      { tool: 'read', args: { path: pdf } },
      { tool: 'edit', args: { path: tex, edits: [{ oldText: 'initial draft', newText: 'revised draft' }] } },
      { tool: 'publish_pdf', args: { path: pdf } },
      { text: '已检查编译稿。' },
    ][results.length])
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(() => { model.closeAllConnections(); model.close() })
  const address = model.address()
  assert.ok(address && typeof address !== 'string')
  const env = { PATH: [bin, process.env.PATH].join(delimiter), PAPER_AGENT_TEX_IMAGE: '',
    PAPER_AGENT_COORDINATOR_MODEL: 'mock/paper', PAPER_AGENT_TRANSLATOR_MODEL: 'mock/paper' }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  await mkdir(join(workspace, piProfilePath), { recursive: true })
  await writeFile(join(workspace, piProfilePath, 'models.json'), JSON.stringify({ providers: { mock: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'mock', models: [{ id: 'paper' }],
  } } }))
  const studio = await launchStudio({ workspace, frontend: false, async run(job, paper, directory, continuation, signal) {
    if (!continuation) await writeFile(join(job.cwd, tex), 'initial draft')
    return runJob(job, paper, directory, continuation, signal)
  } })
  t.after(() => { studio.server.closeAllConnections(); return studio.close() })
  const post = (path: string, body: object) => fetch(studio.url + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  async function start(file: string) {
    const res = await post('/api/jobs', { source: 'https://example.org/' + file })
    assert.equal(res.status, 202)
    return '/api/jobs/' + jobSchema.parse(await res.json()).id
  }
  async function wait(endpoint: string) {
    for (let index = 0; index < 100; index++) {
      const job = jobDetailSchema.parse(await (await fetch(studio.url + endpoint)).json())
      if (job.status !== 'running') return job
      await delay(40)
    }
    assert.fail('Expected the job to stop.')
  }
  const cancelling = await start('cancel.pdf')
  await blocked
  const revising = await start('review.pdf')
  assert.equal((await post(cancelling + '/stop', {})).status, 202)
  const cancelled = await wait(cancelling)
  assert.equal(cancelled.status, 'interrupted', cancelled.error)
  await disconnected
  assert.equal(await readFile(join(cancelled.cwd, tex), 'utf8'), 'saved translation')
  assert.equal(cancelled.canContinue, true)
  assert.equal(cancelled.progress?.stage, 'review')
  const coordinatorSessions = await readdir(join(cancelled.cwd, 'sessions/coordinator'))
  // Older versions stopped by shutting down the workbench, leaving a running job on disk.
  const record = join(cancelled.cwd, 'job.json')
  await writeFile(record, JSON.stringify({ ...jobSchema.parse(JSON.parse(await readFile(record, 'utf8'))), status: 'running' }))
  assert.equal((await post(cancelling + '/continue', { promtp: 'typo' })).status, 400)
  const continued = await post(cancelling + '/continue', {})
  assert.equal(continued.status, 202)
  assert.equal(jobSchema.parse(await continued.json()).progress?.stage, 'review')
  const completed = await wait(cancelling)
  assert.equal(completed.status, 'completed', completed.error)
  assert.equal(completed.id, cancelled.id)
  assert.deepEqual(await readdir(join(completed.cwd, 'sessions/coordinator')), coordinatorSessions)
  assert.equal(await readFile(join(completed.cwd, tex), 'utf8'), 'saved translation')
  assert.deepEqual(resumeMessages.map(request => request.previousResults), [2, 3, 4])
  assert.match(resumeMessages[0].prompt, /只修阻塞交付的问题/)
  assert.equal((await fetch(studio.url + cancelling + '/continue', { method: 'POST' })).status, 409)
  assert.match(await (await fetch(studio.url + cancelling + '/pdf/translated')).text(), /^%PDF-1\.7/)
  const revised = await wait(revising)
  assert.equal(revised.status, 'review', revised.error)
  assert.equal(revised.finalPdf, undefined)
  assert.equal(revised.draftPdf?.sourcePath, pdf)
  assert.equal(childTurns, 3)
  assert.ok(revised.activity.some(event => event.kind === 'review' && event.message.includes('连续 3 次编辑失败')))
  assert.ok(revised.activity.some(event => event.message === 'publish_pdf' && event.detail?.includes('落后于 TeX')))
  assert.ok(revised.activity.some(event => event.message === 'read' && event.detail?.includes('无法读取 PDF 页面')))
  assert.match(await (await fetch(studio.url + revising + '/pdf/draft')).text(), /^%PDF-1\.7/)
  assert.equal((await fetch(studio.url + revising + '/pdf/translated')).status, 404)
  const loop = await wait(await start('loop.pdf'))
  assert.equal(loop.status, 'review', loop.error)
  assert.match(loop.error ?? '', /连续 6 轮重复操作.*xelatex.*read output\/tex\/main\.tex/)
  assert.equal(loopTurns, 8)
  assert.equal(loop.draftPdf?.sourcePath, pdf)
  assert.equal(loop.finalPdf, undefined)

  const large = await wait(await start('large.pdf'))
  assert.equal(large.status, 'completed', large.error)
  assert.equal(largeTurns, 4)
  assert.equal(large.finalPdf?.path, finalPdfPath)
  assert.deepEqual(large.draftPdf?.diagnostics, { overfull: 1, underfull: 1, other: 0, logPath: 'output/tex/main.log' })
  assert.ok(large.activity.some(event => event.kind === 'tool_done' && event.message === 'xelatex' && event.detail?.includes('12.0pt too wide')))
  assert.ok(large.activity.some(event => event.kind === 'tool_done' && event.message === 'publish_pdf' && event.detail?.includes('超宽 1 条')))
  assert.equal(await readFile(join(large.cwd, tex), 'utf8'), 'substantial new translation')
})

test('Windows compiles and publishes a Chinese PDF using local TeX', { skip: process.platform !== 'win32' }, async t => {
  const compiler = await resolveTexCompiler()
  if (compiler?.kind !== 'local') return t.skip('Local TeX is not installed')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'paper-tex-win-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'output/tex/nested'), { recursive: true })
  await writeFile(join(root, 'output/tex/nested/main.tex'), String.raw`\documentclass{ctexart}
\begin{document}中文编译测试。$y=\sum_i w_i x_i$\end{document}`)
  const direct = await runXeLaTeX(root, ['-interaction=nonstopmode', '-halt-on-error', 'nested/main.tex'], compiler)
  assert.equal(direct.pdf, 'output/tex/main.pdf')
  assert.equal((await publishTexPdf(root, direct.pdf)).path, finalPdfPath)
  assert.ok((await readFile(join(root, finalPdfPath))).subarray(0, 5).equals(Buffer.from('%PDF-')))
  if (compiler.latexmk) {
    const built = await runLatexmk(root, ['-xelatex', '-interaction=nonstopmode', '-halt-on-error', '-cd', 'nested/main.tex'], compiler)
    assert.equal(built.pdf, 'output/tex/nested/main.pdf')
    await publishTexPdf(root, built.pdf)
  }
})
