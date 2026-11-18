import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { arxivHtml, prepareDocument } from '../src/document.js'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../bin/paper-translate.js', import.meta.url))

test('normalizes arXiv versions and legacy IDs', () => {
  assert.equal(arxivHtml('https://arxiv.org/pdf/2401.04088v2.pdf?download=1'), 'https://arxiv.org/html/2401.04088v2')
  assert.equal(arxivHtml('hep-th/9901001'), 'https://arxiv.org/html/hep-th/9901001')
  assert.equal(arxivHtml('https://example.org/abs/2401.04088'), null)
})

test('reads local Markdown and keeps equations and fenced code out of the translation index', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paper-translate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'paper.md')
  await writeFile(path, '# Paper\n\nWe fix $x=3$ at inference.\n\n~~~python\nprint(3)\n~~~\n')
  const document = await prepareDocument(path)
  assert.deepEqual(document.segments.map(item => item.original), ['Paper', 'We fix', 'at inference.'])
  const exported = document.render()
  assert.match(exported, /\$x=3\$/)
  assert.match(exported, /print\(3\)/)
})

test('CLI fetches a paper, preserves structure, and records review and failed revision', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paper-translate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const calls = []
  const server = createServer(async (request, response) => {
    if (request.url === '/paper') {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end(`<article><h1>Paper title</h1><nav>Ignore me</nav>
        <p>We use 3 models.</p><p>Training takes 2 hours.</p>
        <figure><img src="/figure.png"><figcaption>Figure caption</figcaption></figure>
        <p><math alttext="x=2"><mi>x</mi></math></p>
        <table class="ltx_equation"><tr><td><math display="block" alttext="y=3"><mi>y</mi></math></td><td><span class="ltx_tag">(1)</span></td></tr></table>
        <pre><code>let x = 2</code></pre></article>`)
      return
    }

    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const task = JSON.parse(body.messages[1].content)
    calls.push({ model: body.model, task })
    const result = [
      { terms: [{ source: 'training', target: '训练' }] },
      { translations: [
        { id: 1, text: '论文标题' }, { id: 2, text: '我们使用3个算法。' },
        { id: 3, text: '训练需要9小时。' }, { id: 4, text: '图注' },
      ] },
      { issues: [{ id: 2, reason: 'models 应译作模型' }] },
      { translations: [{ id: 2, text: '我们使用3个模型。' }, { id: 3, text: '训练需要8小时。' }] },
    ][calls.length - 1]
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }],
      usage: { prompt_tokens: 24, completion_tokens: 11 },
    }))
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const run = () => exec(process.execPath, [bin, base + '/paper', '--out', 'out.md'], {
    cwd: dir,
    env: {
      ...process.env,
      PAPER_TRANSLATE_BASE_URL: base,
      PAPER_TRANSLATE_MODEL_A: 'mock-a',
      PAPER_TRANSLATE_MODEL_B: 'mock-b',
      PAPER_TRANSLATE_API_KEY: 'mock-key',
    },
  })

  await assert.rejects(run, error => error.code === 2 && /1 个待处理/.test(error.stderr))
  const output = await readFile(join(dir, 'out.md'), 'utf8')
  assert.match(output, /^# 论文标题/m)
  assert.match(output, /我们使用3个模型/)
  assert.match(output, /Training takes 2 hours/)
  assert.ok(output.includes(base + '/figure.png'))
  assert.match(output, /\$x=2\$/)
  assert.match(output, /\$\$\ny=3\n\$\$/)
  assert.match(output, /let x = 2/)
  assert.doesNotMatch(output, /Ignore me/)
  const report = JSON.parse(await readFile(join(dir, 'out.review.json'), 'utf8'))
  assert.deepEqual(report.counts, { accepted: 2, revised: 1, pending: 1 })
  assert.deepEqual(report.records.map(item => item.status), ['accepted', 'revised', 'pending', 'accepted'])
  assert.deepEqual(calls.map(call => call.model), ['mock-a', 'mock-b', 'mock-a', 'mock-b'])
  assert.deepEqual(calls[3].task.items.map(item => item.id), [2, 3])
  await assert.rejects(run, error => error.code === 1 && /输出文件已存在/.test(error.stderr))
  assert.equal(await readFile(join(dir, 'out.md'), 'utf8'), output)
})
