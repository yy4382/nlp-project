import { randomUUID } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runJob } from '../src/agent.ts'
import type { MeteredPaperModel } from '../src/pi-profile.ts'
import type { paperPrompts } from '../src/paper-prompts.ts'
import { paperInput } from '../src/source.ts'
import { makeJob, selectWorkspace, stableUuid } from '../src/workspace.ts'

export async function runPaperTrial(directory: string, paper: { split: string; input: string }, repeat: number, prompts: typeof paperPrompts, metered: MeteredPaperModel, signal?: AbortSignal) {
  // Metered rebuilds reuse the job ID and creation time, which the model can read in job.json.
  // Each rebuild still gets its own folder; the proxy hides the absolute path.
  const workspace = await selectWorkspace(join(directory, paper.split, String(repeat), 'attempt-' + randomUUID().slice(0, 8)))
  const job = await makeJob(workspace, paper.input, {
    id: stableUuid(JSON.stringify(['job', metered.jobId])), createdAt: new Date((metered.sourceDate ?? 0) * 1000).toISOString(),
  })
  const entry = { source: paper.input, split: paper.split, repeat, id: job.id, cwd: job.cwd }
  await appendFile(join(directory, 'runs.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 })
  await runJob(job, paperInput(job.input), workspace, undefined, signal, prompts, metered)
  return { entry, job }
}

if (import.meta.main) {
  console.error('此历史实验入口已停用。新实验请运行 node evals/iterate-translation.ts experiment --help。')
  process.exitCode = 1
}
