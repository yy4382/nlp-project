import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { runJob } from './agent.js'
import { paperInput } from './source.js'
import { insideExisting, makeJob, readJson, saveJson, selectWorkspace, settingsFile } from './workspace.js'

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/studio.css', ['studio.css', 'text/css; charset=utf-8']],
  ['/studio.js', ['studio.js', 'text/javascript; charset=utf-8']],
])
const identifier = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

async function body(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new Error('需要 JSON 请求。')
  let data = ''
  for await (const chunk of request) {
    data += chunk
    if (data.length > 8192) throw new Error('请求太大。')
  }
  return JSON.parse(data)
}

async function activity(cwd) {
  const contents = await readFile(join(cwd, 'activity.jsonl'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })
  return contents.split('\n').slice(0, -1).slice(-250).map(line => JSON.parse(line))
}

export async function launchStudio({ port = 0, workspace, settings = settingsFile, run = runJob } = {}) {
  const launchDirectory = process.cwd()
  const token = randomBytes(32).toString('hex')
  const active = new Set()
  let selected = (await readJson(settings, {})).workspace ?? null

  async function choose(path) {
    const next = path === null ? null : await selectWorkspace(path, launchDirectory)
    await mkdir(dirname(settings), { recursive: true, mode: 0o700 })
    await saveJson(settings, { workspace: next })
    selected = next
  }

  if (workspace !== undefined) await choose(workspace)
  else if (selected) {
    try {
      await selectWorkspace(selected, launchDirectory, { create: false })
    } catch {
      selected = null
    }
  }

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    try {
      const url = new URL(request.url, 'http://127.0.0.1')
      const { pathname } = url
      const asset = request.method === 'GET' && assets.get(pathname)
      if (asset) {
        const [file, type] = asset
        const data = await readFile(new URL('../web/' + file, import.meta.url))
        response.writeHead(200, { 'Content-Type': type })
        response.end(data)
        return
      }

      const origin = 'http://127.0.0.1:' + server.address().port
      const supplied = Buffer.from(request.headers['x-paper-session'] ?? '')
      if (request.headers.host !== new URL(origin).host ||
          (request.headers.origin && request.headers.origin !== origin) ||
          supplied.length !== token.length || !timingSafeEqual(supplied, Buffer.from(token))) {
        json(response, 403, { error: '请使用终端生成的工作台链接。' })
        return
      }

      if (pathname === '/api/workspace') {
        if (request.method === 'POST') {
          const { path } = await body(request)
          await choose(path)
        } else if (request.method !== 'GET') {
          json(response, 405, { error: '方法不受支持。' })
          return
        }
        json(response, 200, { workspace: selected, current: launchDirectory })
        return
      }

      const root = selected
      if (!root) {
        json(response, 409, { error: '请先选择工作目录。' })
        return
      }
      if (pathname === '/api/jobs' && request.method === 'GET') {
        const directory = await insideExisting(root, 'paper-jobs')
        const entries = await readdir(directory, { withFileTypes: true })
        const jobs = await Promise.all(entries.filter(entry => entry.isDirectory() && identifier.test(entry.name))
          .map(entry => readJson(join(directory, entry.name, 'job.json'), null)))
        json(response, 200, jobs.filter(Boolean).map(job => present(job)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
        return
      }
      if (pathname === '/api/jobs' && request.method === 'POST') {
        const { source, template } = await body(request)
        const paper = paperInput(source)
        const templateHint = template ? paperInput(template) : null
        if (templateHint?.arxiv) throw new Error('会议模板需要公开网址。')
        const job = await makeJob(root, paper.input)
        if (templateHint) {
          job.template = templateHint.url
          await saveJson(join(job.cwd, 'job.json'), job)
        }
        active.add(job.id)
        void Promise.resolve().then(() => run(job, paper)).catch(async error => {
          job.status = 'failed'
          job.error = error.message
          await saveJson(join(job.cwd, 'job.json'), job)
        }).finally(() => active.delete(job.id)).catch(error => console.error(error.message))
        json(response, 202, job)
        return
      }

      const match = pathname.match(/^\/api\/jobs\/([^/]+)(\/artifact)?$/)
      if (match && request.method === 'GET' && identifier.test(match[1])) {
        const cwd = await insideExisting(root, join('paper-jobs', match[1])).catch(error => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
        const job = cwd && await readJson(join(cwd, 'job.json'), null)
        if (job && !match[2]) {
          json(response, 200, { ...present(job), activity: await activity(cwd) })
          return
        }
        const name = url.searchParams.get('path')
        if (job && name && job.artifacts.includes(name)) {
          const path = await insideExisting(cwd, name)
          const info = await stat(path)
          if (!info.isFile()) throw new Error('产物不可用。')
          response.writeHead(200, {
            'Content-Type': name.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream',
            'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)).replace(/'/g, '%27'),
            'Content-Length': info.size,
          })
          const stream = createReadStream(path)
          stream.on('error', () => response.destroy())
          stream.pipe(response)
          return
        }
      }
      json(response, 404, { error: '未找到任务或产物。' })
    } catch (error) {
      if (response.headersSent) response.destroy()
      else json(response, 400, { error: error.message })
    }
  })

  function present(job) {
    if (job.status === 'running' && !active.has(job.id)) return { ...job, status: 'interrupted' }
    return job
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return { server, token, url: `http://127.0.0.1:${server.address().port}/#${token}` }
}
