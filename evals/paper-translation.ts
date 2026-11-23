import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { runJob } from '../src/agent.ts'
import type { MeteredPaperModel } from '../src/pi-profile.ts'
import type { paperPrompts } from '../src/paper-prompts.ts'
import { paperInput } from '../src/source.ts'
import { readJobUsage } from '../src/usage.ts'
import { makeJob, selectWorkspace, stableUuid } from '../src/workspace.ts'
import { historicalBaselinePrompts, trainingStatePrompts } from './translation-variants.ts'

const papers = [
  { split: 'train', input: '2002.05202v1' },
  { split: 'holdout', input: 'https://aclanthology.org/P02-1040.pdf' },
] as const

const portableFonts = '为 XeLaTeX 配置中文时，优先使用由 TeX 发行版提供的 Fandol 字体，并保留原文档类、版心和分栏。使用 ctex 时可用 fontset=fandol,heading=false；使用 xeCJK 时可直接指定 Fandol 字体文件。只有已确认存在时才选用操作系统字体。'
const faithfulnessReview = '保存前逐段对照原文做一次语义核对。保留已发生与可能发生的区别、否定和限定条件、比较基准、数值关系与归因对象。对术语先按语境理解再翻译，尤其检查修饰词与公式、表格、例句中承载的论证是否对应；原文证据不足时保留不确定性。'
const fontPrompt = historicalBaselinePrompts.coordinator.replace('按需配置 XeLaTeX 的中文字体支持。', portableFonts)
const variants = {
  baseline: historicalBaselinePrompts,
  'portable-fonts': { ...historicalBaselinePrompts, coordinator: fontPrompt },
  'faithfulness-review': {
    ...historicalBaselinePrompts,
    coordinator: fontPrompt,
    translator: historicalBaselinePrompts.translator + '\n' + faithfulnessReview,
  },
  'training-state': trainingStatePrompts,
}

export async function runPaperTrial(directory: string, paper: { split: string; input: string }, repeat: number, prompts: typeof paperPrompts, metered?: MeteredPaperModel, signal?: AbortSignal) {
  // Metered rebuilds reuse the job ID and creation time, which the model can read in job.json.
  // Each rebuild still gets its own folder; the proxy hides the absolute path.
  const workspace = await selectWorkspace(join(directory, paper.split, String(repeat), ...(metered ? ['attempt-' + randomUUID().slice(0, 8)] : [])))
  const job = await makeJob(workspace, paper.input, metered && {
    id: stableUuid(JSON.stringify(['job', metered.jobId])), createdAt: new Date((metered.sourceDate ?? 0) * 1000).toISOString(),
  })
  const entry = { source: paper.input, split: paper.split, repeat, id: job.id, cwd: job.cwd }
  await appendFile(join(directory, 'runs.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 })
  await runJob(job, paperInput(job.input), workspace, undefined, signal, prompts, metered)
  return { entry, job }
}

if (import.meta.main) {
  const [name, repeatArg = '1'] = process.argv.slice(2)
  const repeats = Number(repeatArg)
  if (!Object.hasOwn(variants, name) || !Number.isInteger(repeats) || repeats < 1 || repeats > 3) {
    throw new Error('用法：node --env-file=.env evals/paper-translation.ts <' + Object.keys(variants).join('|') + '> [1–3]')
  }
  process.env.PAPER_AGENT_COORDINATOR_MODEL = 'deepseek/deepseek-flash'
  process.env.PAPER_AGENT_TRANSLATOR_MODEL = 'deepseek/deepseek-flash'
  delete process.env.PAPER_AGENT_TEX_IMAGE
  if (!process.env.DEEPSEEK_API_KEY?.trim()) throw new Error('评测需要 DEEPSEEK_API_KEY。')
  const prompts = variants[name as keyof typeof variants]
  const output = resolve('local/prompt-eval/end-to-end')
  await mkdir(output, { recursive: true, mode: 0o700 })
  const timestamp = new Date().toISOString().replaceAll(':', '-')
  const directory = await mkdtemp(join(output, name + '-' + timestamp + '-'))
  await writeFile(join(directory, 'prompts.json'), JSON.stringify(prompts, null, 2) + '\n', { mode: 0o600 })
  console.log(directory)
  await Promise.all(papers.map(async paper => {
    for (let repeat = 1; repeat <= repeats; repeat++) {
      const { entry, job } = await runPaperTrial(directory, paper, repeat, prompts)
      const usage = await readJobUsage(job.cwd, job.glossarySearchRequests)
      console.log(JSON.stringify({ ...entry, status: job.status, pdf: job.finalPdf?.path, costCny: usage?.costCny, error: job.error }))
    }
  }))
}
