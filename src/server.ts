import { readFile, readdir, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import { z } from 'zod'
import { runJob } from './agent.ts'
import { resolveTexCompiler } from './tex-compiler.ts'
import { activitySchema, createJobSchema, finalPdfPath, jobSchema, selectWorkspaceSchema, type Job } from './contracts.ts'
import { errorMessage, hasErrorCode } from './errors.ts'
import { httpUrl, paperInput, saveOriginalPdf } from './source.ts'
import { readJobUsage } from './usage.ts'
import { insideExisting, makeJob, readJson, saveJson, selectWorkspace } from './workspace.ts'

const jobParams = z.object({ id: z.uuid() })
const artifactQuery = z.object({ path: z.string() })
const pdfParams = jobParams.extend({ edition: z.enum(['original', 'translated']) })
const pdfQuery = z.object({ download: z.literal('1').optional() })

function finalPdfForJob(job: Job): Job['finalPdf'] {
  return job.finalPdf ?? (job.artifacts.includes(finalPdfPath)
    ? { status: 'compiled', path: finalPdfPath } : undefined)
}

async function activity(cwd: string) {
  const contents = await readFile(join(cwd, 'activity.jsonl'), 'utf8').catch(error => {
    if (!hasErrorCode(error, 'ENOENT')) throw error
    return ''
  })
  return contents.split('\n').slice(0, -1).slice(-250).map(line => activitySchema.parse(JSON.parse(line)))
}

export type FrontendSetup = (app: FastifyInstance) => Promise<void>

interface StudioOptions {
  port?: number
  workspace?: string
  run?: (job: Job, paper: ReturnType<typeof paperInput>, workspace: string) => Promise<unknown>
  frontend?: false | FrontendSetup
}

export async function launchStudio({
  port = 0, workspace, run = runJob, frontend,
}: StudioOptions = {}) {
  const launchDirectory = process.cwd()
  const active = new Set<string>()
  let selected = workspace === undefined ? null : await selectWorkspace(workspace, launchDirectory)

  const app = Fastify({ bodyLimit: 8192 })
  const devFrontend = typeof frontend === 'function' ? frontend : undefined
  app.addHook('onRequest', async (_request, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': devFrontend
        ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'"
        : "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    })
  })
  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode : 400
    reply.code(status).send({ error: errorMessage(error) })
  })

  function present(job: Job): Job {
    const status = job.status === 'running' && !active.has(job.id) ? 'interrupted' : job.status
    return { ...job, status, finalPdf: finalPdfForJob(job) }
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

  const localOrigins: string[] = []
  const workspaceState = async () => ({
    workspace: selected,
    current: launchDirectory,
    pdfCompilerConfigured: Boolean(await resolveTexCompiler()),
  })
  await app.register(async api => {
    api.addHook('onRequest', async (request, reply) => {
      const requestUrlOrigin = 'http://' + request.headers.host
      const clientOrigin = request.headers.origin
      if (!localOrigins.includes(requestUrlOrigin) || (clientOrigin && clientOrigin !== requestUrlOrigin)) {
        return reply.code(403).send({ error: '请通过本机工作台地址访问。可用地址为 ' + localOrigins.join(' 或 ') + '。' })
      }
    })
    api.get('/workspace', workspaceState)
    api.post('/workspace', async request => {
      const { path } = selectWorkspaceSchema.parse(request.body)
      selected = path === null ? null : await selectWorkspace(path, launchDirectory)
      return workspaceState()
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
      const templateUrl = template ? httpUrl(template).href : undefined
      const job = await makeJob(root, paper.input)
      if (templateUrl) {
        job.template = templateUrl
        await saveJson(join(job.cwd, 'job.json'), job)
      }
      active.add(job.id)
      void Promise.resolve().then(() => run(job, paper, root)).catch(async error => {
        job.status = 'failed'
        job.error = errorMessage(error)
        await saveJson(join(job.cwd, 'job.json'), job)
      }).finally(() => active.delete(job.id)).catch(error => console.error(errorMessage(error)))
      return reply.code(202).send(job)
    })
    api.get('/jobs/:id', async (request, reply) => {
      const found = await findJob(jobParams.parse(request.params).id)
      if (!found) return reply.code(404).send({ error: '未找到任务。' })
      const [events, usage] = await Promise.all([activity(found.directory), readJobUsage(found.directory, found.job.glossarySearchRequests)])
      return { ...present(found.job), activity: events, usage }
    })
    api.get('/jobs/:id/pdf/:edition', async (request, reply) => {
      const { id, edition } = pdfParams.parse(request.params)
      const { download } = pdfQuery.parse(request.query)
      const found = await findJob(id)
      if (!found) return reply.code(404).send({ error: '未找到任务。' })
      const final = finalPdfForJob(found.job)
      if (edition === 'translated' && !final) return reply.code(404).send({ error: '任务尚未生成最终 PDF。' })
      const file = edition === 'translated' && final
        ? await insideExisting(found.directory, final.path)
        : (await saveOriginalPdf(found.directory, paperInput(found.job.input).url)).file
      const info = await stat(file)
      const name = edition === 'translated' ? 'paper-translated.pdf' : 'paper-original.pdf'
      return reply.headers({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${name}"`,
        'Content-Length': info.size,
      }).send(createReadStream(file))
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

  if (devFrontend) {
    await devFrontend(app)
  } else if (frontend !== false) {
    await app.register(fastifyStatic, { root: fileURLToPath(new URL('../dist/web/', import.meta.url)) })
  }

  const origin = await app.listen({ port, host: '127.0.0.1' })
  const address = new URL(origin)
  localOrigins.push(address.origin)
  address.hostname = 'localhost'
  localOrigins.push(address.origin)
  return { server: app.server, close: () => app.close(), url: origin }
}
