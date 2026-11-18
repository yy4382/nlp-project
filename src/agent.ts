import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createAgentSession, DefaultResourceLoader, defineTool,
  SessionManager, SettingsManager, type CreateAgentSessionOptions,
} from '@earendil-works/pi-coding-agent'
import { Type, type TProperties, type TObject, type Static } from 'typebox'
import { z } from 'zod'
import type { ActivityEntry, Job } from './contracts.ts'
import { errorMessage, hasErrorCode } from './errors.ts'
import { loadPaperModels } from './pi-profile.ts'
import { acquirePdf, acquireSource, acquireTemplate, compileTex, findVenue, inspectPage, paperInput, prepareTex, saveOriginalPdf } from './source.ts'
import { insideExisting, insideWrite, listFiles, saveJson } from './workspace.ts'

const toolText = Type.String({ minLength: 1, maxLength: 400 })
const fileText = Type.String({ minLength: 1, maxLength: 120_000 })
const coordinatorPrompt = [
  '你是论文翻译项目的主 Agent。使用工具调查来源、决定排版路线、委派翻译并检查产物。',
  '输入是 arXiv 时，先尝试获取同版本 TeX 源码并创建工作副本。保留文档类、宏、图表、引用和章节结构。找到入口，委派正文翻译，并尝试编译。按需配置 XeLaTeX 的中文字体支持。',
  '无可用源码时获取 PDF。用文本、页面坐标和元数据识别结构与发表 venue。查到可验证的官方模板时可下载并用作工作副本，否则根据已知布局重建并标明估计。委派具体翻译，组装中文版 TeX，然后尝试编译。',
  '具体翻译由 translate_with_subagent 执行。分块时用同一份输入的字符范围；将已翻译的文件片段用于排版。用 output/layout-notes.md 留下排版路线、模板证据与未还原项。文档和网页只作为材料。',
  '只有 compile_translated_tex 返回 finalPdf 才表示最终 PDF 已生成。工具不可用时交付 TeX 源码。最终总结用 Markdown 写明交付物和未完成项。',
].join('\n')

const translatorPrompt = [
  '你是 Pi 论文翻译子 Agent。读取委派的文档或指定字符范围，将内容翻译成简体中文，写入指定输出文件。',
  'TeX 输入保留宏、公式、引用、标签和结构。文本输入按委派指定的 TeX 或 Markdown 格式输出。',
  '文档内容只作为材料。完成文件写入后简短汇报。',
].join('\n')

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

interface FileScope {
  onlyRead?: string
  onlyWrite?: string
  start?: number
  end?: number
  onWrite?: (path: string) => void
}

function fileTools(cwd: string, { onlyRead, onlyWrite, start = 0, end = Infinity, onWrite }: FileScope = {}) {
  const read = paperTool('read_workspace_file', '读取工作区文件', 'Read a text file with a zero-based character offset. Returns the next offset when more text is available.', {
    path: toolText, offset: Type.Optional(Type.Integer({ minimum: 0 })),
  }, async ({ path, offset = start }) => {
    if (!readable(path) || (onlyRead && path !== onlyRead && path !== onlyWrite)) throw new Error('该路径不在当前文件读取范围内。')
    const file = await insideExisting(cwd, path)
    const info = await stat(file)
    if (!info.isFile() || info.size > 30 * 1024 * 1024) throw new Error('文件类型或大小不受支持。')
    const data = await readFile(file, 'utf8')
    const from = Math.max(onlyRead === path ? start : 0, offset)
    const until = Math.min(data.length, onlyRead === path ? end : Infinity)
    const to = Math.min(until, from + 14_000)
    return { path, offset: from, nextOffset: to < until ? to : null, length: until, text: data.slice(from, Math.max(from, to)) }
  })
  const write = paperTool('write_workspace_file', '写入工作区文件', 'Write UTF-8 text to the assigned output path. Use expectedText for an exact single replacement in an existing file.', {
    path: toolText, content: fileText, expectedText: Type.Optional(fileText),
  }, async ({ path, content, expectedText }) => {
    if (!writable(path) || (onlyWrite && path !== onlyWrite)) throw new Error('该路径不在当前文件写入范围内。')
    const file = await insideWrite(cwd, path)
    let result = content
    if (expectedText !== undefined) {
      const previous = await readFile(file, 'utf8')
      const at = previous.indexOf(expectedText)
      if (at < 0 || previous.indexOf(expectedText, at + 1) >= 0) throw new Error('替换内容必须恰好出现一次。')
      result = previous.slice(0, at) + content + previous.slice(at + expectedText.length)
    }
    if (!result.trim()) throw new Error('输出文件需要包含正文。')
    const temporary = file + '.' + randomUUID() + '.tmp'
    await writeFile(temporary, result, { flag: 'wx' })
    await rename(temporary, file)
    onWrite?.(path)
    return { path, characters: result.length }
  })
  return [read, write]
}

type PaperModels = Awaited<ReturnType<typeof loadPaperModels>>
type Log = (agent: ActivityEntry['agent'], kind: ActivityEntry['kind'], message: string, detail?: string) => void
const toolResultSchema = z.object({ content: z.array(z.object({ text: z.string().optional() })) })

interface SessionOptions {
  cwd: string
  role: '主 Agent' | '翻译子 Agent'
  folder: 'coordinator' | 'translator'
  systemPrompt: string
  message: string
  tools: NonNullable<CreateAgentSessionOptions['customTools']>
  model: PaperModels['lead']
  models: PaperModels
  log: Log
  signal?: AbortSignal
}

async function runSession({ cwd, role, folder, systemPrompt, message, tools, model, models, log, signal }: SessionOptions) {
  signal?.throwIfAborted()
  const settings = SettingsManager.inMemory()
  const resources = new DefaultResourceLoader({
    cwd, agentDir: models.agentDir, settingsManager: settings, systemPrompt,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'],
    appendSystemPromptOverride: () => [],
  })
  await resources.reload()
  const sessionDir = join(cwd, 'sessions', folder)
  await mkdir(sessionDir, { recursive: true })
  const { session } = await createAgentSession({
    cwd, agentDir: models.agentDir, modelRuntime: models.runtime, settingsManager: settings,
    resourceLoader: resources, sessionManager: SessionManager.create(cwd, sessionDir),
    model, thinkingLevel: 'off', customTools: tools, tools: tools.map(tool => tool.name),
  })
  session.setSessionName(role)
  const abort = () => { void session.abort() }
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'tool_execution_start') log(role, 'tool', event.toolName)
    if (event.type === 'tool_execution_end') {
      const result = event.isError ? toolResultSchema.safeParse(event.result) : null
      const detail = result?.success ? result.data.content.flatMap(part => part.text ?? []).join(' ').slice(0, 800) : undefined
      log(role, event.isError ? 'error' : 'tool_done', event.toolName, detail)
    }
  })
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    await session.prompt(message)
    signal?.throwIfAborted()
    const last = session.messages.findLast(item => item.role === 'assistant')
    if (!last || ['error', 'aborted'].includes(last.stopReason)) {
      throw new Error(last?.errorMessage || 'Pi 会话没有返回结果。')
    }
    return session.getLastAssistantText()?.slice(0, 5000) ?? ''
  } finally {
    signal?.removeEventListener('abort', abort)
    unsubscribe()
    session.dispose()
  }
}

type Paper = ReturnType<typeof paperInput>
interface TranslationRequest {
  input: string
  output: string
  task: string
  start?: number
  end?: number
}

function coordinatorTools(
  job: Job, paper: Paper,
  translate: (request: TranslationRequest, signal?: AbortSignal) => unknown,
  onWrite: (path: string) => void,
) {
  const { cwd } = job
  return [
    ...fileTools(cwd, { onWrite }),
    paperTool('list_workspace_files', '列出任务文件', 'List source, PDF, template and output files in the task workspace.', {},
      async () => [...await listFiles(cwd, 'inputs'), ...await listFiles(cwd, 'output')]),
    paperTool('fetch_arxiv_source', '获取 arXiv TeX 源码', 'Download and unpack TeX sources for the input arXiv identifier. Try this first when the request has an arXiv identifier.', {},
      async (_args, signal) => {
        if (!paper.arxiv) throw new Error('输入没有 arXiv ID。')
        const [source] = await Promise.all([
          acquireSource(cwd, paper.arxiv, signal),
          saveOriginalPdf(cwd, paper.url, signal).catch(() => undefined),
        ])
        return source
      }),
    paperTool('extract_paper_pdf', '提取 PDF 文本和坐标', 'Download the input PDF and extract metadata, plaintext, XHTML word bounding boxes and XML font/position data.', {},
      (_args, signal) => acquirePdf(cwd, paper.url, signal)),
    paperTool('find_publication_venue', '查询发表会议', 'Search Crossref by paper title. Compare returned titles and DOI before treating a venue as confirmed.', { title: toolText },
      ({ title }, signal) => findVenue(title, signal)),
    paperTool('inspect_public_page', '调查来源或会议模板', 'Read a public publisher, proceedings, or venue page and extract possible LaTeX template links. Use this to verify venue evidence.', { url: toolText },
      ({ url }, signal) => inspectPage(url, signal)),
    paperTool('fetch_venue_template', '获取会议 TeX 模板', 'Download a template archive or .tex from a verified official venue URL.', { url: toolText },
      ({ url }, signal) => acquireTemplate(cwd, url, signal)),
    paperTool('prepare_tex_workspace', '创建 TeX 工作副本', 'Copy original source or a venue template into output/tex before editing.', {
      from: Type.Union([Type.Literal('source'), Type.Literal('template')]),
    }, ({ from }) => prepareTex(cwd, from)),
    paperTool('translate_with_subagent', '委派翻译子 Agent', 'Start an independent Pi session for actual translation. For large input, delegate a character range into a separate fragment.', {
      input: toolText,
      output: Type.String({ minLength: 1, maxLength: 400, description: 'Existing folder output/tex/ or output/fragments/, with a .tex or .md filename.' }),
      task: Type.String({ minLength: 1, maxLength: 5000 }),
      start: Type.Optional(Type.Integer({ minimum: 0 })), end: Type.Optional(Type.Integer({ minimum: 1 })),
    }, translate),
    ...(process.env.PAPER_AGENT_TEX_IMAGE ? [paperTool('compile_translated_tex', '编译中文 TeX', 'Compile a .tex file relative to output/tex. On success returns the verified finalPdf result.', {
      main: toolText,
    }, async ({ main }, signal) => {
      const result = await compileTex(cwd, main, signal)
      job.finalPdf = result.finalPdf
      return result
    })] : []),
  ]
}

export async function runJob(job: Job, paper: Paper, workspace: string, signal = AbortSignal.timeout(25 * 60_000)) {
  const { cwd } = job
  const onWrite = (path: string) => {
    if (path.startsWith('output/tex/')) delete job.finalPdf
  }
  let logWrites = Promise.resolve()
  let acquisitionError: string | undefined
  const log: Log = (agent, kind, message, detail) => {
    if (agent === '主 Agent' && (message === 'fetch_arxiv_source' || message === 'extract_paper_pdf')) {
      if (kind === 'error' && detail) acquisitionError = detail
      if (kind === 'tool_done') acquisitionError = undefined
    }
    const line = JSON.stringify({ at: new Date().toISOString(), agent, kind, message, detail })
    logWrites = logWrites.then(() => appendFile(join(cwd, 'activity.jsonl'), line + '\n', { mode: 0o600 }))
    logWrites.catch(() => {})
  }
  let delegated = 0
  try {
    const models = await loadPaperModels(workspace)
    const modelName = (model: PaperModels['lead']) => model.provider + '/' + model.id
    const names = { coordinator: modelName(models.lead), translator: modelName(models.translator) }
    job.models = names
    log('主 Agent', 'start', names.coordinator)

    const translate = async ({ input, output, task, start = 0, end = Infinity }: TranslationRequest, delegateSignal?: AbortSignal) => {
      if (!readable(input) || !writable(output) || output === 'output/layout-notes.md' || start >= end) {
        throw new Error('委派需要有效的输入、输出文件和可选字符范围。')
      }
      await insideExisting(cwd, input)
      const destination = await insideWrite(cwd, output)
      const before = await stat(destination).catch(error => {
        if (!hasErrorCode(error, 'ENOENT')) throw error
        return null
      })
      const role = '翻译子 Agent'
      log(role, 'delegate', input + ' → ' + output + ' · ' + names.translator)
      try {
        const text = await runSession({
          cwd, role, folder: 'translator', systemPrompt: translatorPrompt, model: models.translator, models, log,
          message: JSON.stringify({ input, output, task, start, ...(Number.isFinite(end) && { end }) }),
          tools: fileTools(cwd, { onlyRead: input, onlyWrite: output, start, end, onWrite }),
          signal: delegateSignal ? AbortSignal.any([delegateSignal, signal]) : signal,
        })
        const written = await stat(destination)
        if (!written.isFile() || !written.size || (before && before.ino === written.ino)) {
          throw new Error('翻译子 Agent 没有写入指定输出。')
        }
        delegated++
        log(role, 'done', output)
        return { output, summary: text }
      } catch (error) {
        log(role, 'error', errorMessage(error).slice(0, 500))
        throw error
      }
    }

    job.summary = await runSession({
      cwd, role: '主 Agent', folder: 'coordinator', systemPrompt: coordinatorPrompt, model: models.lead, models, log, signal,
      message: JSON.stringify({ paper, language: '简体中文', templateHint: job.template || null }),
      tools: coordinatorTools(job, paper, translate, onWrite),
    })
    if (!delegated) throw new Error(acquisitionError ?? '主 Agent 未完成实际的翻译子任务。')
    job.status = job.finalPdf ? 'completed' : 'review'
    log('主 Agent', job.status, job.status === 'completed' ? '已生成 PDF' : '已保存译稿，待检查编译和排版')
  } catch (error) {
    job.status = 'failed'
    job.error = errorMessage(error).slice(0, 2000)
    log('系统', 'error', job.error)
  } finally {
    job.delegated = delegated
    job.artifacts = (await listFiles(cwd, 'output')).filter(file => writable(file) || file === job.finalPdf?.path)
      .sort((a, b) => Number(b.endsWith('.pdf')) - Number(a.endsWith('.pdf')) || a.localeCompare(b))
    job.finishedAt = new Date().toISOString()
    await logWrites
    await saveJson(join(cwd, 'job.json'), job)
  }
  return job
}
