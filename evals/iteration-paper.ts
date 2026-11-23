import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { paperPrompts } from '../src/paper-prompts.ts'
import { resolveTexCompiler } from '../src/tex-compiler.ts'
import { runPaperTrial } from './paper-translation.ts'
import { IterationStop } from './iteration-state.ts'
import type { IterationTransport } from './iteration-transport.ts'

const run = promisify(execFile)
const grader = fileURLToPath(new URL('./grade.py', import.meta.url))
export const translatorFile = new URL('../src/paper-prompts.ts', import.meta.url)
export const fullPapers = [
  { split: 'tex', input: '1706.03762v1', title: 'Attention Is All You Need' },
  { split: 'pdf', input: 'https://aclanthology.org/N13-1090.pdf', title: 'Linguistic Regularities in Continuous Space Word Representations' },
] as const
const grade = z.object({ checks: z.record(z.string(), z.boolean()), evidence: z.record(z.string(), z.string().nullable()), passed: z.boolean() })

export async function gluWorkflowTrial(directory: string, id: string, prompts: typeof paperPrompts, transport: IterationTransport) {
  await transport.authorizeBeforeSource()
  const compiler = await resolveTexCompiler()
  if (!compiler) throw new IterationStop('local-compiler-missing', '复现 GLU 整篇工作流需要可用的 XeLaTeX。')
  try { await run('python3', ['--version'], { timeout: 10_000 }) }
  catch { throw new IterationStop('full-paper-tools-missing', '提取交付 TeX 的引言需要 Python 3。') }
  const output = join(directory, 'glu-workflow', id)
  await mkdir(output, { recursive: true, mode: 0o700 })
  return transport.withPi(id, async (model, signal) => {
    const { job } = await runPaperTrial(output, { split: 'glu', input: '2002.05202v1' }, 1, prompts, model, signal)
    if (job.status !== 'completed' || !job.finalPdf || !job.delegated) {
      return { status: 'incomplete-workflow', translation: null }
    }
    const result = await run('python3', ['-I', grader, '--glu-introduction', job.cwd], { timeout: 30_000, maxBuffer: 256_000 })
    const translation = z.string().min(1).nullable().parse(JSON.parse(result.stdout))
    return { status: translation ? 'ok' : 'missing-introduction', translation }
  })
}

/** The translated GLU introduction in a working draft, or null when absent or ambiguous. */
export async function draftIntroduction(cwd: string) {
  const sections = new Set<string>()
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith('.')) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile() && entry.name.endsWith('.tex')) {
        const source = (await readFile(path, 'utf8')).replace(/(?<!\\)%[^\n]*/g, '')
        for (const part of source.split(/(?=\\section\*?\{)/)) {
          if (part.startsWith('\\section') && part.includes('\\citep{Vas17}') && part.includes('\\citep{glorot2011deep}') && /[\u4e00-\u9fff]/u.test(part)) {
            sections.add(part.trim())
          }
        }
      }
    }
  }
  await visit(join(cwd, 'output'))
  return sections.size === 1 ? [...sections][0] : null
}

/** Runs the production GLU workflow until a translator task leaves a Chinese introduction in the draft. */
export async function gluDraftTrial(directory: string, id: string, prompts: typeof paperPrompts, transport: IterationTransport) {
  await transport.authorizeBeforeSource()
  const output = join(directory, 'glu-draft', id)
  await mkdir(output, { recursive: true, mode: 0o700 })
  return transport.withPi(id, async (model, signal, halt) => {
    const draft = { text: null as string | null }
    const { job } = await runPaperTrial(output, { split: 'glu', input: '2002.05202v1' }, 1, prompts, {
      ...model,
      async afterTranslatorTask(cwd) {
        draft.text = await draftIntroduction(cwd)
        if (draft.text) halt()
      },
    }, signal)
    if (!job.delegated) return { status: 'incomplete-workflow', translation: null }
    return { status: draft.text ? 'ok' : 'missing-introduction', translation: draft.text }
  })
}

export async function fullTrial(directory: string, id: string, paper: typeof fullPapers[number], prompts: typeof paperPrompts, transport: IterationTransport) {
  const compiler = await resolveTexCompiler()
  if (!compiler) throw new IterationStop('local-compiler-missing', '整篇验收需要可用的 XeLaTeX。')
  try {
    await Promise.all(['pdftotext', 'pdfinfo', 'python3'].map(binary => run(binary, [binary === 'python3' ? '--version' : '-v'], { timeout: 10_000 })))
  } catch { throw new IterationStop('full-paper-tools-missing', '整篇验收需要 PATH 上的 Python 3、pdftotext 和 pdfinfo。') }
  const output = join(directory, 'papers')
  await mkdir(output, { recursive: true, mode: 0o700 })
  return transport.withPi(id, async (model, signal) => {
    const { job } = await runPaperTrial(output, paper, 1, prompts, model, signal)
    const result = await run('python3', ['-I', grader, '--promotion-route', paper.split, job.cwd], { timeout: 30_000, maxBuffer: 256_000 })
    return { route: paper.split, ...grade.parse(JSON.parse(result.stdout)), artifact: job.finalPdf ? join(job.cwd, job.finalPdf.path) : undefined }
  })
}

export async function promoteTranslator(baseline: { translator: string; sourceHash: string }, prompt: string, target = translatorFile) {
  const tail = "  ].join('\\n'),\n}\n"
  const extra = prompt.slice(baseline.translator.length + 1)
  if (!prompt.startsWith(baseline.translator + '\n') || !extra || extra.includes('\n')) throw new Error('只支持放行一项提示词规则。')
  const inserted = `    ${JSON.stringify(extra)},\n${tail}`
  const file = fileURLToPath(target)
  const current = await readFile(file, 'utf8')
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  if (current.endsWith(inserted) && sha(current.slice(0, -inserted.length) + tail) === baseline.sourceHash) return
  if (!current.endsWith(tail) || sha(current) !== baseline.sourceHash) {
    throw new IterationStop('source-changed', '默认提示词源文件在验收期间被修改，已保存验收结果。')
  }
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, current.slice(0, -tail.length) + inserted, { mode: 0o644, flag: 'wx' })
    await rename(temporary, file)
  } finally { await rm(temporary, { force: true }) }
}
