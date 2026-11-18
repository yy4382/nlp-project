import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseSessionEntries, type FileEntry } from '@earendil-works/pi-coding-agent'
import type { JobUsage } from './contracts.ts'
import { hasErrorCode } from './errors.ts'

function entryUsage(entry: FileEntry) {
  if (entry.type === 'usage' || entry.type === 'compaction' || entry.type === 'branch_summary') return entry.usage
  if (entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'toolResult')) {
    return entry.message.usage
  }
}

export async function readJobUsage(cwd: string): Promise<JobUsage | undefined> {
  const configuredRate = Number(process.env.PAPER_AGENT_USD_CNY_RATE)
  const usdToCny = Number.isFinite(configuredRate) && configuredRate > 0 ? configuredRate : 7.2
  const sessions = await Promise.all(['coordinator', 'translator'].map(async role => {
    const directory = join(cwd, 'sessions', role)
    const files = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (hasErrorCode(error, 'ENOENT')) return []
      throw error
    })
    return Promise.all(files.filter(file => file.isFile() && file.name.endsWith('.jsonl'))
      .map(async file => parseSessionEntries(await readFile(join(directory, file.name), 'utf8'))))
  }))

  const result: JobUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costCny: 0, usdToCny }
  let costUsd = 0
  for (const entry of sessions.flat(2)) {
    const usage = entryUsage(entry)
    if (!usage) continue
    result.input += usage.input + usage.cacheRead + usage.cacheWrite
    result.output += usage.output
    result.cacheRead += usage.cacheRead
    result.cacheWrite += usage.cacheWrite
    costUsd += usage.cost.total
  }
  if (!result.input && !result.output && !costUsd) return
  result.costCny = costUsd * usdToCny
  return result
}
