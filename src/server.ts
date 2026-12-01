import { open, readFile, readdir, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import { z } from 'zod'
import { JobInterruptedError, runJob, type JobContinuation } from './agent.ts'
import { resumeJobPrompt } from './paper-prompts.ts'
import { resolveTexCompiler } from './tex-compiler.ts'
import { activitySchema, continueJobSchema, createJobSchema, draftPdfPath, finalPdfPath, glossaryPath, jobSchema, selectWorkspaceSchema, type Job } from './contracts.ts'
import { errorMessage, hasErrorCode } from './errors.ts'
import { httpUrl, paperInput, saveOriginalPdf } from './source.ts'
import { readJobUsage } from './usage.ts'
import { findCoordinatorSession, insideExisting, makeJob, readJson, saveJson, selectWorkspace } from './workspace.ts'

const jobParams = z.object({ id: z.uuid() })
const artifactQuery = z.object({ path: z.string() })
const pdfParams = jobParams.extend({ edition: z.enum(['original', 'translated', 'draft']) })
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

async function glossaryPreview(cwd: string) {
  try {
    const path = await insideExisting(cwd, glossaryPath)
    if (!(await stat(path)).isFile()) return {}
    const file = await open(path)
    try {
      const limit = 128 * 1024
      const buffer = Buffer.alloc(limit + 1)
      const { bytesRead } = await file.read(buffer)
      return {
        glossary: new TextDecoder().decode(buffer.subarray(0, Math.min(bytesRead, limit)), { stream: bytesRead > limit }),
        glossaryTruncated: bytesRead > limit,
      }
    } finally {
      await file.close()
    }
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return {}
    throw error
  }
}

async function legacyPaperTitle(cwd: string) {
  const candidates = [
    ['inputs/pdf/metadata.txt', /^Title:[ \t]*(.+)$/m],
    ['inputs/source/main.tex', /^\s*\\title\s*\{([^{}]+)\}/m],
    ['inputs/source/ms.tex', /^\s*\\title\s*\{([^{}]+)\}/m],
    ['inputs/source/paper.tex', /^\s*\\title\s*\{([^{}]+)\}/m],
    [glossaryPath, /^#\s*《([^》\n]+)》/m],
  ] as const
  for (const [name, pattern] of candidates) {
    try {
      const path = await insideExisting(cwd, name)
      if (!(await stat(path)).isFile()) continue
      const file = await open(path)
      try {
        const buffer = Buffer.alloc(16 * 1024)
        const { bytesRead } = await file.read(buffer)
        const title = pattern.exec(buffer.toString('utf8', 0, bytesRead))?.[1].trim().replace(/\s+/g, ' ')
        if (title && title.length <= 500) return title
      } finally {
        await file.close()
      }
    } catch {
      // Older tasks may have only a subset of the original source files.
    }
  }
}

export type FrontendSetup = (app: FastifyInstance) => Promise<void>

interface StudioOptions {
  port?: number
  workspace?: string
  run?: (job: Job, paper: ReturnType<typeof paperInput>, workspace: string, continuation?: JobContinuation, signal?: AbortSignal) => Promise<unknown>
  frontend?: false | FrontendSetup
}

export async function launchStudio({
  port = 0, workspace, run = runJob, frontend,
}: StudioOptions = {}) {
  const launchDirectory = process.cwd()
  const active = new Map<string, AbortController>()
  const legacyTitles = new Map<string, string | undefined>()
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

  async function present(job: Job, directory: string): Promise<Job> {
    if (job.status === 'running' && !active.has(directory)) {
      job = jobSchema.parse(await readJson(join(directory, 'job.json')))
      if (job.status === 'running' && !active.has(directory)) job = { ...job, status: 'interrupted' }
    }
    if (!job.title && job.status !== 'running') {
      if (!legacyTitles.has(directory)) legacyTitles.set(directory, await legacyPaperTitle(directory))
      job = { ...job, title: legacyTitles.get(directory) }
    }
    return { ...job, finalPdf: finalPdfForJob(job) }
  }
  function activeWorkspace() {
    if (!selected) throw Object.assign(new Error('请先选择工作目录。'), { statusCode: 409 })
    return selected
  }
  async function findJob(id: string, workspace = activeWorkspace()) {
    const directory = await insideExisting(workspace, join('paper-jobs', id)).catch(error => {
      if (!hasErrorCode(error, 'ENOENT')) throw error
      return null
    })
    const data = directory && await readJson(join(directory, 'job.json'), null)
    return directory && data ? { directory, job: jobSchema.parse(data) } : null
  }

  async function startJob(job: Job, paper: ReturnType<typeof paperInput>, root: string, continuation?: JobContinuation, resumeOnly = false) {
    if (active.has(job.cwd)) throw Object.assign(new Error('任务正在运行。'), { statusCode: 409 })
    const controller = new AbortController()
    active.set(job.cwd, controller)
    try {
      if (resumeOnly) {
        const saved = jobSchema.parse(await readJson(join(job.cwd, 'job.json')))
        // A job interrupted by a server exit can still have the on-disk status 'running'.
        if (saved.status !== 'interrupted' && saved.status !== 'running') {
          throw Object.assign(new Error('只有已中断的任务可以直接继续。'), { statusCode: 409 })
        }
      }
      if (continuation) await saveJson(join(job.cwd, 'job.json'), job)
    } catch (error) {
      active.delete(job.cwd)
      throw error
    }
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25 * 60_000)])
    void Promise.resolve().then(() => run(job, paper, root, continuation, signal)).catch(async error => {
      job.status = controller.signal.aborted ? 'interrupted' : 'failed'
      job.error = errorMessage(controller.signal.aborted ? controller.signal.reason : error)
      job.finishedAt = new Date().toISOString()
      await saveJson(join(job.cwd, 'job.json'), job)
    }).finally(() => active.delete(job.cwd)).catch(error => console.error(errorMessage(error)))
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
        .map(async entry => {
          const jobDirectory = join(directory, entry.name)
          const data = await readJson(join(jobDirectory, 'job.json'), null)
          return data ? present(jobSchema.parse(data), jobDirectory) : null
        }))
      return jobs.filter(job => job !== null)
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
      await startJob(job, paper, root)
      return reply.code(202).send(job)
    })
    api.post('/jobs/:id/continue', { bodyLimit: 40_000 }, async (request, reply) => {
      const { id } = jobParams.parse(request.params)
      const { prompt } = continueJobSchema.parse(request.body)
      const root = activeWorkspace()
      const found = await findJob(id, root)
      if (!found) return reply.code(404).send({ error: '未找到任务。' })
      if (active.has(found.directory)) return reply.code(409).send({ error: '任务正在运行。' })
      const sessionFile = await findCoordinatorSession(found.directory)
      if (!sessionFile) return reply.code(409).send({ error: '该任务没有可继续的主 Agent 会话。' })
      const resumeOnly = prompt === undefined
      const progress = resumeOnly ? found.job.progress : undefined
      const job: Job = {
        ...found.job, cwd: found.directory, status: 'running',
        error: undefined, progress, finishedAt: undefined, finalPdf: finalPdfForJob(found.job),
      }
      await startJob(job, paperInput(job.input), root, { prompt: prompt ?? resumeJobPrompt(progress?.stage), sessionFile }, resumeOnly)
      return reply.code(202).send(job)
    })
    api.post('/jobs/:id/stop', async (request, reply) => {
      const found = await findJob(jobParams.parse(request.params).id)
      if (!found) return reply.code(404).send({ error: '未找到任务。' })
      const controller = active.get(found.directory)
      if (!controller || found.job.status !== 'running') return reply.code(409).send({ error: '任务已结束。' })
      controller.abort(new JobInterruptedError('已停止翻译。当前稿件和日志已保留。'))
      return reply.code(202).send({ stopping: true })
    })
    api.get('/jobs/:id', async (request, reply) => {
      const found = await findJob(jobParams.parse(request.params).id)
      if (!found) return reply.code(404).send({ error: '未找到任务。' })
      const job = await present(found.job, found.directory)
      const [events, usage, sessionFile, glossary] = await Promise.all([
        activity(found.directory), readJobUsage(found.directory, job.glossarySearchRequests),
        findCoordinatorSession(found.directory), glossaryPreview(found.directory),
      ])
      return { ...job, ...glossary, activity: events, usage, canContinue: Boolean(sessionFile) }
    })
    api.get('/jobs/:id/pdf/:edition', async (request, reply) => {
      const { id, edition } = pdfParams.parse(request.params)
      const { download } = pdfQuery.parse(request.query)
      const found = await findJob(id)
      if (!found) return reply.code(404).send({ error: '未找到任务。' })
      const final = finalPdfForJob(found.job)
      const compiled = edition === 'translated' ? final?.path : found.job.draftPdf && draftPdfPath
      if (edition !== 'original' && !compiled) return reply.code(404).send({ error: '任务尚未生成所选 PDF。' })
      const file = compiled && edition !== 'original'
        ? await insideExisting(found.directory, compiled)
        : (await saveOriginalPdf(found.directory, paperInput(found.job.input).url)).file
      const info = await stat(file)
      const name = `paper-${edition}.pdf`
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
    const root = fileURLToPath(new URL('../dist/web/', import.meta.url))
    const assets = join(root, 'assets')
    await app.register(fastifyStatic, {
      root,
      cacheControl: false,
      setHeaders(reply, file) {
        const fingerprinted = dirname(file) === assets && /-[A-Za-z0-9_-]{8}\.(?:js|mjs|css)$/.test(basename(file))
        const versionedCMap = /^pdfjs-\d+\.\d+\.\d+[\\/]cmaps[\\/][^\\/]+\.bcmap$/.test(relative(assets, file))
        reply.header('Cache-Control', fingerprinted || versionedCMap ? 'public, max-age=31536000, immutable' : 'no-cache')
      },
    })
  }

  const origin = await app.listen({ port, host: '127.0.0.1' })
  const address = new URL(origin)
  localOrigins.push(address.origin)
  address.hostname = 'localhost'
  localOrigins.push(address.origin)
  return { server: app.server, close: () => app.close(), url: origin }
}
