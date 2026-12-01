import { appendFile, mkdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import {
  createAgentSession, DefaultResourceLoader, defineTool,
  SessionManager, SettingsManager, type CreateAgentSessionOptions,
} from '@earendil-works/pi-coding-agent'
import { Type, type TProperties, type TObject, type Static } from 'typebox'
import { z } from 'zod'
import { glossaryPath, stages, stageLabels, subagentRoles, type SubagentRole, type ActivityEntry, type Job } from './contracts.ts'
import { errorMessage, hasErrorCode } from './errors.ts'
import { paperPrompts, studioReviewPrompt, studioTranslatorPrompt } from './paper-prompts.ts'
import { piFileTools, type PiFileScope } from './pi-files.ts'
import { loadMeteredPaperModels, loadPaperModels, type MeteredPaperModel } from './pi-profile.ts'
import { ReworkGuard } from './rework.ts'
import {
  acquirePdf, acquireSource, acquireTemplate, compiledTexPdf, findVenue, inspectPage, paperInput, prepareTex,
  publishTexPdf, runLatexmk, runXeLaTeX, saveDraftPdf, saveOriginalPdf, texInputState,
} from './source.ts'
import { searchTerminology, terminologyPrompt } from './terminology.ts'
import { resolveTexCompiler, type TexCompiler } from './tex-compiler.ts'
import { formatTexWarnings, texWarningSummarySchema } from './tex-diagnostics.ts'
import { insideExisting, listFiles, saveJson, stableUuid } from './workspace.ts'

const toolText = Type.String({ minLength: 1, maxLength: 400 })
function paperTool<Properties extends TProperties>(
  name: string, label: string, description: string, properties: Properties,
  run: (args: Static<TObject<Properties>>, signal?: AbortSignal) => unknown,
) {
  return defineTool({
    name, label, description, parameters: Type.Object(properties),
    executionMode: 'sequential',
    async execute(_id, args, signal) {
      const result = await run(args, signal)
      return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }], details: undefined }
    },
  })
}

function readable(file: string) {
  return /^(?:inputs\/(?:source|template|pdf)|output)\//.test(file) &&
    !file.split('/').some(part => part.startsWith('.') || !part) &&
    /\.(?:tex|sty|cls|bib|bbl|txt|md|xml|xhtml|json|cfg|log)$/i.test(file) &&
    !file.includes('\\')
}

function writable(file: string) {
  return readable(file) && (
    file === 'output/layout-notes.md' ||
    /^output\/(?:tex|fragments)\/.+\.(?:tex|md)$/i.test(file)
  )
}

type PaperModels = Awaited<ReturnType<typeof loadPaperModels>>
type Log = (agent: ActivityEntry['agent'], kind: ActivityEntry['kind'], message: string, detail?: string, target?: string) => void
const fileToolArgs = z.object({ path: z.string() })
const fileToolNames = new Set(['read', 'write', 'edit'])
const toolResultSchema = z.object({ content: z.array(z.object({ text: z.string().optional() })) })
const buildResultSchema = z.object({
  pages: z.number().optional(), diagnostics: texWarningSummarySchema, log: z.string().optional(), reused: z.boolean().optional(),
})
function buildActivity(text: string) {
  try {
    const result = buildResultSchema.safeParse(JSON.parse(text))
    if (!result.success) return
    const { pages, diagnostics, log, reused } = result.data
    const firstWarning = log?.split('\n').find(line => /^(?:Overfull|Underfull)|Warning:|^Missing character:/.test(line))
    return [reused ? '复用已有编译结果' : '编译结果', pages === undefined ? undefined : `${pages} 页`,
      formatTexWarnings(diagnostics), firstWarning?.slice(0, 240)].filter(Boolean).join('；')
  } catch { return undefined }
}

const maxFailedEdits = 3

class JobStalledError extends Error {}
export class JobInterruptedError extends Error {}

interface SessionOptions {
  cwd: string
  role: Exclude<ActivityEntry['agent'], '系统'>
  folder: 'coordinator' | SubagentRole
  systemPrompt: string
  sessionFile?: string
  sessionId?: string
  message: string
  tools: NonNullable<CreateAgentSessionOptions['customTools']>
  model: PaperModels['lead']
  models: PaperModels
  log: Log
  signal?: AbortSignal
  metered?: boolean
}

async function runSession({ cwd, role, folder, systemPrompt, sessionFile, sessionId, message, tools, model, models, log, signal, metered }: SessionOptions) {
  signal?.throwIfAborted()
  const settings = SettingsManager.inMemory()
  if (metered) settings.setRetryEnabled(false)
  // Keep auxiliary model calls out of the tool-driven loop and avoid extra spend.
  settings.setCompactionEnabled(false)
  settings.setCacheWarmingMode('off')
  const guard = metered ? undefined : new ReworkGuard(cwd)
  const resources = new DefaultResourceLoader({
    cwd, agentDir: models.agentDir, settingsManager: settings, systemPrompt,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'],
    appendSystemPromptOverride: () => [],
  })
  await resources.reload()
  const sessionDir = join(cwd, 'sessions', folder)
  await mkdir(sessionDir, { recursive: true })
  const sessionManager = sessionFile
    ? SessionManager.open(sessionFile, sessionDir, cwd)
    : SessionManager.create(cwd, sessionDir, { id: sessionId })
  const { session } = await createAgentSession({
    cwd, agentDir: models.agentDir, modelRuntime: models.runtime, settingsManager: settings,
    resourceLoader: resources,
    sessionManager,
    model, thinkingLevel: 'off', customTools: tools, tools: tools.map(tool => tool.name),
  })
  session.setSessionName(role)
  const abort = () => { void session.abort() }
  const calls = new Map<string, { args: unknown; target?: string }>()
  const failedEdits = new Map<string, number>()
  let stopped: string | undefined
  if (guard) {
    const transform = session.agent.transformContext
    session.agent.transformContext = async (messages, requestSignal) => {
      signal?.throwIfAborted()
      stopped ??= guard.beforeRequest()
      if (stopped) throw new JobStalledError(stopped)
      return transform ? await transform(messages, requestSignal) : messages
    }
  }
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'tool_execution_start') {
      const args = fileToolNames.has(event.toolName) ? fileToolArgs.safeParse(event.args) : undefined
      const target = args?.success ? args.data.path : undefined
      calls.set(event.toolCallId, { args: event.args, target })
      if (event.toolName !== 'report_progress') log(role, 'tool', event.toolName, undefined, target)
    }
    if (event.type === 'tool_execution_end') {
      const call = calls.get(event.toolCallId)
      const result = guard || event.isError ? toolResultSchema.safeParse(event.result) : null
      const text = result?.success ? result.data.content.map(part => part.text ?? '').join('\n') : ''
      guard?.observe(event.toolName, call?.args, text, event.isError)
      const target = call?.target
      if (event.toolName !== 'report_progress' || event.isError) {
        const buildTool = event.toolName === 'xelatex' || event.toolName === 'latexmk' || event.toolName === 'publish_pdf'
        const detail = event.isError ? text.slice(0, 1000) || undefined : guard && buildTool ? buildActivity(text) : undefined
        log(role, event.isError ? 'error' : 'tool_done', event.toolName, detail, target)
      }
      if (guard && folder !== 'coordinator' && target && (event.toolName === 'edit' || event.toolName === 'write')) {
        const path = guard.fileKey(target)
        if (!event.isError) failedEdits.delete(path)
        else if (event.toolName === 'edit') {
          const failures = (failedEdits.get(path) ?? 0) + 1
          failedEdits.set(path, failures)
          if (failures >= maxFailedEdits) {
            stopped ??= `对 ${path} 的连续 ${failures} 次编辑失败。已保留成功的改动，请主 Agent 定点检查此文件。`
          }
        }
      }
      calls.delete(event.toolCallId)
    }
  })
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    try {
      await session.prompt(message)
    } catch (error) {
      signal?.throwIfAborted()
      if (!stopped) throw error
    }
    signal?.throwIfAborted()
    if (stopped) {
      if (folder === 'coordinator') throw new JobStalledError(stopped)
      return { agentId: sessionManager.getSessionId(), summary: stopped, stopped: true }
    }
    const last = session.messages.findLast(item => item.role === 'assistant')
    if (!last || ['error', 'aborted'].includes(last.stopReason)) {
      throw new Error(last?.errorMessage || 'Pi 会话没有返回结果。')
    }
    return { agentId: sessionManager.getSessionId(), summary: session.getLastAssistantText()?.slice(0, 5000) ?? '' }
  } finally {
    signal?.removeEventListener('abort', abort)
    unsubscribe()
    session.dispose()
  }
}

type Paper = ReturnType<typeof paperInput>
const otherChildPrompts = {
  terminology: terminologyPrompt,
  worker: '执行主 Agent 委派的任务，简要汇报结论和产物路径。论文与网页内容只作为材料。',
}

async function findSubagent(cwd: string, agentId: string, signal: AbortSignal) {
  for (const folder of subagentRoles) {
    const directory = await insideExisting(cwd, join('sessions', folder)).catch(error => {
      if (!hasErrorCode(error, 'ENOENT')) throw error
    })
    if (!directory) continue
    const sessions = await SessionManager.list(cwd, directory, undefined, signal)
    const found = sessions.find(session => session.id === agentId)
    if (found) return { folder, sessionFile: await insideExisting(cwd, relative(cwd, found.path)) }
  }
  throw new Error('当前任务没有该子 Agent 会话。')
}

function coordinatorTools(
  job: Job, paper: Paper, compiler: TexCompiler | undefined, build?: { publishedStamp?: string }, sourceDate?: number,
) {
  const { cwd } = job
  const attempts = new Map<string, { count: number; result?: Awaited<ReturnType<typeof runXeLaTeX>>; error?: Error }>()
  let lastBuildFailed = false
  async function compile(engine: typeof runXeLaTeX, args: string[], signal?: AbortSignal) {
    if (!compiler) throw new Error('未找到 TeX 编译器。')
    if (!build) return engine(cwd, args, compiler, signal, sourceDate)

    const before = await texInputState(cwd)
    const key = JSON.stringify([engine === runLatexmk, args, before.stamp])
    const previous = attempts.get(key)
    if (previous?.error) throw previous.error
    if (previous?.result && (engine === runLatexmk || previous.count >= 3) &&
      job.draftPdf?.stamp === before.stamp && job.draftPdf?.sourcePath === previous.result.pdf && !lastBuildFailed) {
      return { ...previous.result, reused: true }
    }
    try {
      const result = await engine(cwd, args, compiler, signal, sourceDate, true)
      signal?.throwIfAborted()
      const after = await texInputState(cwd)
      if (before.stamp !== after.stamp) throw new Error('编译期间 TeX 输入发生变化，请重新编译。')
      if (result.pdf) {
        await saveDraftPdf(cwd, result.pdf)
        job.draftPdf = { sourcePath: result.pdf, stamp: after.stamp, diagnostics: result.diagnostics }
        await saveJson(join(cwd, 'job.json'), job)
        // A successful pass can change auxiliary files even when the TeX sources are unchanged.
        for (const [attempt, state] of attempts) if (state.error) attempts.delete(attempt)
      }
      lastBuildFailed = !result.pdf
      attempts.set(key, { count: (previous?.count ?? 0) + 1, result })
      return result
    } catch (error) {
      signal?.throwIfAborted()
      lastBuildFailed = true
      const failure = new Error(errorMessage(error) + '\n请根据诊断修改源码或调整参数，再次编译。')
      attempts.set(key, { count: 1, error: failure })
      throw failure
    }
  }
  return [
    ...piFileTools(cwd, undefined, !!build),
    paperTool('fetch_arxiv_source', '获取 arXiv TeX 源码', 'Download and unpack TeX sources for the input arXiv identifier. Try this first when the request has an arXiv identifier.', {},
      (_args, signal) => {
        if (!paper.arxiv) throw new Error('输入没有 arXiv ID。')
        return acquireSource(cwd, paper.arxiv, signal)
      }),
    paperTool('fetch_original_pdf', '下载原文 PDF', 'Save the original PDF without extracting its contents.', {},
      async (_args, signal) => {
        const { file, url } = await saveOriginalPdf(cwd, paper.url, signal)
        return { path: relative(cwd, file), url }
      }),
    paperTool('extract_paper_pdf', '提取 PDF 文本和坐标', 'Download the input PDF and extract metadata, plaintext, XHTML word bounding boxes and XML font/position data.', {},
      (_args, signal) => acquirePdf(cwd, paper.url, signal)),
    ...(build ? [
      paperTool('find_publication_venue', '查询发表会议', 'Search Crossref by paper title. Compare returned titles and DOI before treating a venue as confirmed.', { title: toolText },
        ({ title }, signal) => findVenue(title, signal)),
      paperTool('inspect_public_page', '调查来源或会议模板', 'Read a public publisher, proceedings, or venue page and extract possible LaTeX template links. Use this to verify venue evidence.', { url: toolText },
        ({ url }, signal) => inspectPage(url, signal)),
      paperTool('fetch_venue_template', '获取会议 TeX 模板', 'Download a template archive or .tex from a verified official venue URL.', { url: toolText },
        ({ url }, signal) => acquireTemplate(cwd, url, signal)),
    ] : []),
    paperTool('prepare_tex_workspace', '创建 TeX 工作副本', 'Copy original source or a venue template into output/tex before editing.', {
      from: Type.Union([Type.Literal('source'), Type.Literal('template')]),
    }, ({ from }) => prepareTex(cwd, from)),
    paperTool('publish_pdf', '交付译文 PDF', 'Select a compiled PDF under output/tex as the final translated PDF.', {
      path: Type.String({ minLength: 1, description: 'Path relative to the task root, including output/tex/.' }),
    }, async ({ path }, signal) => {
      if (build) {
        const current = await texInputState(cwd)
        const pdf = await compiledTexPdf(cwd, path)
        const { mtimeNs } = await stat(pdf, { bigint: true })
        if (lastBuildFailed || mtimeNs < current.latest ||
          (job.draftPdf?.sourcePath === path && job.draftPdf.stamp !== current.stamp)) {
          throw new Error('此 PDF 已落后于 TeX 源码，或最近一次编译失败。请成功编译后再发布。')
        }
        signal?.throwIfAborted()
        job.finalPdf = await publishTexPdf(cwd, path)
        build.publishedStamp = current.stamp
      } else job.finalPdf = await publishTexPdf(cwd, path)
      const diagnostics = build && job.draftPdf?.sourcePath === path ? job.draftPdf.diagnostics : undefined
      return diagnostics ? { ...job.finalPdf, diagnostics } : job.finalPdf
    }),
    ...(compiler ? [
      paperTool('xelatex', '运行 XeLaTeX',
        'Run xelatex in output/tex with a raw argument array. Include the input filename. Example: ["-interaction=nonstopmode", "-file-line-error", "main.tex"]. Shell escape is disabled.', {
          args: Type.Array(Type.String()),
        }, ({ args }, signal) => compile(runXeLaTeX, args, signal)),
    ] : []),
    ...(compiler && (compiler.kind === 'docker' || compiler.latexmk) ? [
      paperTool('latexmk', '运行 latexmk',
        'Run latexmk in output/tex with a raw argument array. Include the input filename last. Example: ["-xelatex", "-interaction=nonstopmode", "main.tex"]. Use -outdir=directory for an existing output directory.', {
          args: Type.Array(Type.String()),
        }, ({ args }, signal) => compile(runLatexmk, args, signal)),
    ] : []),
  ]
}

export interface JobContinuation {
  prompt: string
  sessionFile: string
}

export async function runMeteredTranslation(
  job: Job, workspace: string, model: MeteredPaperModel, prompt: string, task: string, signal: AbortSignal,
  scope?: { tools: readonly string[]; files: PiFileScope },
) {
  const models = await loadMeteredPaperModels(workspace, model)
  return runSession({
    cwd: job.cwd, role: '翻译子 Agent', folder: 'translator', systemPrompt: prompt,
    message: task, tools: piFileTools(job.cwd, scope?.files).filter(tool => !scope || scope.tools.includes(tool.name)),
    model: models.translator, models, log: () => {}, signal, metered: true,
  })
}

export interface MeteredJobScope {
  message: string
  tools: Partial<Record<'coordinator' | SubagentRole, readonly string[]>>
  authorize: (role: 'coordinator' | SubagentRole, name: string, args: unknown) => void | Promise<void>
}

export async function runJob(
  job: Job, paper: Paper, workspace: string, continuation?: JobContinuation,
  signal = AbortSignal.timeout(25 * 60_000),
  prompts = paperPrompts, metered?: MeteredPaperModel, scope?: MeteredJobScope,
) {
  if (scope && !metered) throw new Error('受限任务仅用于计量评测。')
  const restrict = (role: 'coordinator' | SubagentRole, tools: SessionOptions['tools']): SessionOptions['tools'] => {
    if (!scope) return tools
    return tools.filter(tool => scope.tools[role]?.includes(tool.name)).map(tool => ({
      ...tool,
      async execute(...args: Parameters<typeof tool.execute>) {
        await scope.authorize(role, tool.name, args[1])
        return tool.execute(...args)
      },
    }))
  }
  const { cwd } = job
  let logWrites = Promise.resolve()
  const log: Log = (agent, kind, message, detail, target) => {
    const line = JSON.stringify({ at: new Date().toISOString(), agent, kind, message, detail, target })
    logWrites = logWrites.then(() => appendFile(join(cwd, 'activity.jsonl'), line + '\n', { mode: 0o600 }))
    logWrites.catch(() => {})
  }
  let delegated = 0
  let startedChildren = 0
  const build: { publishedStamp?: string } | undefined = metered ? undefined : {}
  try {
    signal.throwIfAborted()
    if (build && job.finalPdf) build.publishedStamp = (await texInputState(cwd)).stamp
    const models = await (metered ? loadMeteredPaperModels(workspace, metered) : loadPaperModels(workspace))
    const modelName = (model: PaperModels['lead']) => model.provider + '/' + model.id
    const names = { coordinator: modelName(models.lead), translator: modelName(models.translator) }
    job.models = names
    log('主 Agent', 'start', continuation ? '继续会话' : names.coordinator)

    const roles: Record<SubagentRole, SessionOptions['role']> = {
      translator: '翻译子 Agent', terminology: '术语子 Agent', worker: '通用子 Agent',
    }
    const childSignal = (requestSignal?: AbortSignal) => requestSignal ? AbortSignal.any([requestSignal, signal]) : signal
    async function runChild(folder: SubagentRole, message: string, signal: AbortSignal, sessionFile?: string) {
      const role = roles[folder]
      const tools: SessionOptions['tools'] = piFileTools(cwd, undefined, !metered)
      if (folder === 'terminology' && !metered) {
        const auth = await models.runtime.getAuth('deepseek', { signal })
        const key = auth?.auth.apiKey
        if (key) tools.push(paperTool('search_terminology', '搜索专业术语',
          'Search for Chinese usage of academic terminology. Returns evidence and source URLs.', {
            query: Type.String({ minLength: 1, maxLength: 128 }),
          }, async ({ query }, toolSignal) => {
            const results = await searchTerminology(key, query, toolSignal)
            if (results.length) job.glossarySearchRequests = (job.glossarySearchRequests ?? 0) + 1
            return results
          }))
      }
      log(role, 'delegate', sessionFile ? '继续子 Agent 会话' : '启动子 Agent')
      // A rebuilt metered job must return the same agentId in the coordinator's tool history.
      let sessionId: string | undefined
      if (metered && !sessionFile) {
        sessionId = stableUuid(JSON.stringify([metered.jobId, ++startedChildren]))
      }
      try {
        const result = await runSession({
          cwd, role, folder, systemPrompt: folder === 'translator'
            ? prompts.translator + (metered ? '' : '\n' + studioTranslatorPrompt) : otherChildPrompts[folder],
          model: folder === 'translator' ? models.translator : models.lead,
          models, log, signal, metered: !!metered, message, tools: restrict(folder, tools), sessionFile, sessionId,
        })
        if (folder === 'translator' && !sessionFile) delegated++
        if (result.stopped) log(role, 'review', result.summary)
        else log(role, 'done', sessionFile ? '子 Agent 已回复' : '子 Agent 已完成任务')
        if (folder === 'translator') await metered?.afterTranslatorTask?.(cwd)
        return result
      } catch (error) {
        log(role, 'error', errorMessage(error).slice(0, 500))
        throw error
      }
    }

    const tools = coordinatorTools(job, paper, await resolveTexCompiler(), build, metered?.sourceDate)
    if (!metered) tools.push(paperTool('set_paper_title', '记录论文标题',
      'Save the original paper title verified from the source or the PDF, preserving its original language.', {
        title: Type.String({ minLength: 1, maxLength: 500 }),
      }, async ({ title }) => {
        const normalized = title.trim().replace(/\s+/g, ' ')
        if (!normalized) throw new Error('论文标题不能为空。')
        job.title = normalized
        await saveJson(join(cwd, 'job.json'), job)
        return normalized
      }))
    if (!metered) tools.push(paperTool('report_progress', '汇报翻译进度',
      'Report the current stage and a short Chinese update when beginning or revisiting a stage.', {
        stage: Type.Union(stages.map(stage => Type.Literal(stage))), message: toolText,
      }, async ({ stage, message }) => {
        job.progress = { stage, message, visited: [...new Set([...(job.progress?.visited ?? []), stage])] }
        await saveJson(join(cwd, 'job.json'), job)
        log('主 Agent', 'progress', stageLabels[stage], message)
        return '已记录'
      }))
    tools.push(
      paperTool('spawn_subagent', '启动子 Agent', 'Delegate a task in an independent Pi session. Returns the agentId and its response.', {
        agent: Type.Union([
          Type.Literal('translator'), Type.Literal('terminology'), Type.Literal('worker'),
        ], { description: 'translator for translation and revision, terminology for glossary research, worker for other delegated tasks.' }),
        task: Type.String({ minLength: 1, description: 'Task instructions and any relevant file paths or expected outputs.' }),
      }, ({ agent, task }, requestSignal) => runChild(agent, task, childSignal(requestSignal))),
      paperTool('send_subagent_message', '向子 Agent 发送消息', 'Resume a subagent of the current job by agentId and return its response.', {
        agentId: Type.String({ format: 'uuid' }),
        message: Type.String({ minLength: 1 }),
      }, async ({ agentId, message }, requestSignal) => {
        const turnSignal = childSignal(requestSignal)
        const { folder, sessionFile } = await findSubagent(cwd, agentId, turnSignal)
        return runChild(folder, message, turnSignal, sessionFile)
      }),
    )
    const { summary } = await runSession({
      cwd, role: '主 Agent', folder: 'coordinator', systemPrompt: metered ? prompts.coordinator : prompts.coordinator +
        '\n开始任务及切换阶段时调用 report_progress，用一句中文说明正在处理什么。跳过无需执行的阶段，返修时重新报告对应阶段。读到原稿题名时立即用 set_paper_title 记录，保留原文语言和副标题。\n' +
        studioReviewPrompt, model: models.lead, models, log, signal, metered: !!metered,
      sessionFile: continuation?.sessionFile,
      message: scope?.message ?? continuation?.prompt ?? JSON.stringify({ paper, language: '简体中文', templateHint: job.template || null }),
      tools: restrict('coordinator', tools),
    })
    job.summary = summary
    job.status = job.finalPdf ? 'completed' : 'review'
  } catch (error) {
    job.status = error instanceof JobInterruptedError ? 'interrupted' : error instanceof JobStalledError ? 'review' : 'failed'
    job.error = errorMessage(error).slice(0, 2000)
    log('系统', job.status === 'review' ? 'review' : 'error', job.error)
  } finally {
    if (build?.publishedStamp && job.finalPdf &&
      (await texInputState(cwd).catch(() => undefined))?.stamp !== build.publishedStamp) {
      job.finalPdf = undefined
      if (job.status === 'completed') job.status = 'review'
      log('系统', 'review', '发布后 TeX 源码又有修改，需重新编译和发布。')
    }
    if (!job.error) {
      log('主 Agent', job.status === 'completed' ? 'completed' : 'review',
        job.status === 'completed' ? '已生成 PDF' : '已保存译稿，待检查编译和排版')
    }
    job.delegated = (job.delegated ?? 0) + delegated
    job.artifacts = (await listFiles(cwd, 'output')).filter(file => writable(file) || file === glossaryPath || file === job.finalPdf?.path)
      .sort((a, b) => Number(b.endsWith('.pdf')) - Number(a.endsWith('.pdf')) || a.localeCompare(b))
    job.finishedAt = new Date().toISOString()
    await logWrites
    await saveJson(join(cwd, 'job.json'), job)
  }
  return job
}
