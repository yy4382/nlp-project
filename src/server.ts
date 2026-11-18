import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { z } from 'zod'
import { runJob } from './agent.ts'
import { activitySchema, createJobSchema, jobSchema, selectWorkspaceSchema, type Job } from './contracts.ts'
import { errorMessage, hasErrorCode } from './errors.ts'
import { paperInput } from './source.ts'
import { insideExisting, makeJob, readJson, saveJson, selectWorkspace, settingsFile } from './workspace.ts'

const settingsSchema = z.object({ workspace: z.string().nullable().optional() })
const jobParams = z.object({ id: z.uuid() })
const artifactQuery = z.object({ path: z.string() })

async function activity(cwd: string) {
  const contents = await readFile(join(cwd, 'activity.jsonl'), 'utf8').catch(error => {
    if (!hasErrorCode(error, 'ENOENT')) throw error
    return ''
  })
  return contents.split('\n').slice(0, -1).slice(-250).map(line => activitySchema.parse(JSON.parse(line)))
}

interface StudioOptions {
  port?: number
  workspace?: string
  settings?: string
  run?: (job: Job, paper: ReturnType<typeof paperInput>) => Promise<unknown>
  dev?: boolean
  serveFrontend?: boolean
}

export async function launchStudio({
  port = 0, workspace, settings = settingsFile, run = runJob, dev = false, serveFrontend = true,
}: StudioOptions = {}) {
  const launchDirectory = process.cwd()
  const token = randomBytes(32).toString('hex')
  const tokenBytes = Buffer.from(token)
  const active = new Set<string>()
  let selected = settingsSchema.parse(await readJson(settings, {})).workspace ?? null

  async function choose(path: string | null) {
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

  const app = Fastify({ bodyLimit: 8192 })
  app.addHook('onRequest', async (_request, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': dev
        ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:*; frame-ancestors 'none'"
        : "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    })
  })
  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode : 400
    reply.code(status).send({ error: errorMessage(error) })
  })

  function present(job: Job): Job {
    return job.status === 'running' && !active.has(job.id) ? { ...job, status: 'interrupted' } : job
  }
  function activeWorkspace() {
    if (!selected) throw Object.assign(new Error('请先选择工作目录。'), { statusCode: 409 })
    return selected
  }
  async function findJob(id: string) {
    const directory = await insideExisting(activeWorkspace(), join('paper-jobs', id)).catch(error => {
      if (!hasErrorCode(error, 'ENOENT')) throw error
      return null
    })
    const data = directory && await readJson(join(directory, 'job.json'), null)
    return directory && data ? { directory, job: jobSchema.parse(data) } : null
  }

  let origin = ''
  await app.register(async api => {
    api.addHook('onRequest', async (request, reply) => {
      const header = request.headers['x-paper-session']
      const supplied = Buffer.from(typeof header === 'string' ? header : '')
      if (request.headers.host !== new URL(origin).host ||
          (request.headers.origin && request.headers.origin !== origin) ||
          supplied.length !== tokenBytes.length || !timingSafeEqual(supplied, tokenBytes)) {
        return reply.code(403).send({ error: '请使用终端生成的工作台链接。' })
      }
    })
    api.get('/workspace', async () => ({ workspace: selected, current: launchDirectory }))
    api.post('/workspace', async request => {
      const { path } = selectWorkspaceSchema.parse(request.body)
      await choose(path)
      return { workspace: selected, current: launchDirectory }
    })
    api.get('/jobs', async () => {
      const directory = await insideExisting(activeWorkspace(), 'paper-jobs')
      const entries = await readdir(directory, { withFileTypes: true })
      const jobs = await Promise.all(entries.filter(entry => entry.isDirectory() && z.uuid().safeParse(entry.name).success)
        .map(entry => readJson(join(directory, entry.name, 'job.json'), null)))
      return jobs.filter(Boolean).map(data => present(jobSchema.parse(data)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    })
    api.post('/jobs', async (request, reply) => {
      const { source, template } = createJobSchema.parse(request.body)
      const root = activeWorkspace()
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
        job.error = errorMessage(error)
        await saveJson(join(job.cwd, 'job.json'), job)
      }).finally(() => active.delete(job.id)).catch(error => console.error(errorMessage(error)))
      return reply.code(202).send(job)
    })
    api.get('/jobs/:id', async (request, reply) => {
      const found = await findJob(jobParams.parse(request.params).id)
      if (!found) return reply.code(404).send({ error: '未找到任务。' })
      return { ...present(found.job), activity: await activity(found.directory) }
    })
    api.get('/jobs/:id/artifact', async (request, reply) => {
      const found = await findJob(jobParams.parse(request.params).id)
      const { path: name } = artifactQuery.parse(request.query)
      if (!found?.job.artifacts.includes(name)) return reply.code(404).send({ error: '未找到产物。' })
      const path = await insideExisting(found.directory, name)
      const info = await stat(path)
      if (!info.isFile()) throw new Error('产物不可用。')
      return reply.headers({
        'Content-Type': name.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)).replace(/'/g, '%27'),
        'Content-Length': info.size,
      }).send(createReadStream(path))
    })
  }, { prefix: '/api' })

  if (serveFrontend && dev) {
    const [{ createServer }, { default: middie }] = await Promise.all([import('vite'), import('@fastify/middie')])
    await app.register(middie)
    const vite = await createServer({ server: { middlewareMode: true, ws: { server: app.server } } })
    app.use((request, response, next) => {
      if (request.url?.startsWith('/api/')) return next()
      vite.middlewares(request, response, next)
    })
    app.addHook('onClose', async () => { await vite.close() })
  } else if (serveFrontend) {
    await app.register(fastifyStatic, { root: fileURLToPath(new URL('../dist/web/', import.meta.url)) })
  }

  origin = await app.listen({ port, host: '127.0.0.1' })
  return { server: app.server, close: () => app.close(), token, url: origin + '/#' + token }
}
