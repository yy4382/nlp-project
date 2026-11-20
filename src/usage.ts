import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseSessionEntries, type FileEntry } from '@earendil-works/pi-coding-agent'
import { subagentRoles, type JobUsage } from './contracts.ts'
import { hasErrorCode } from './errors.ts'
import { deepseekCostCny } from './deepseek-pricing.ts'

function entryUsage(entry: FileEntry) {
  if (entry.type === 'usage' || entry.type === 'compaction' || entry.type === 'branch_summary') return entry.usage
  if (entry.type === 'message' && (entry.message.role === 'assistant' || entry.message.role === 'toolResult')) {
    return entry.message.usage
  }
}

export async function readJobUsage(cwd: string, glossarySearchRequests = 0): Promise<JobUsage | undefined> {
  const configuredRate = Number(process.env.PAPER_AGENT_USD_CNY_RATE)
  const usdToCny = Number.isFinite(configuredRate) && configuredRate > 0 ? configuredRate : 7.2
  const sessions = await Promise.all(['coordinator', ...subagentRoles].map(async role => {
    const directory = join(cwd, 'sessions', role)
    const files = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (hasErrorCode(error, 'ENOENT')) return []
      throw error
    })
    return Promise.all(files.filter(file => file.isFile() && file.name.endsWith('.jsonl'))
      .map(async file => parseSessionEntries(await readFile(join(directory, file.name), 'utf8'))))
  }))

  const result: JobUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costCny: 0 }
  for (const entries of sessions.flat()) {
    let selection: { provider: string; modelId: string } | undefined
    for (const entry of entries) {
      if (entry.type === 'model_change') selection = entry
      const usage = entryUsage(entry)
      if (!usage) continue
      const input = usage.input + usage.cacheRead + usage.cacheWrite
      if (!input && !usage.output && !usage.cost.total) continue
      result.input += input
      result.output += usage.output
      result.cacheRead += usage.cacheRead
      result.cacheWrite += usage.cacheWrite

      const assistant = entry.type === 'message' && entry.message.role === 'assistant' ? entry.message : undefined
      const owner = entry.type === 'usage' ? entry : assistant
      const summary = entry.type === 'compaction' || entry.type === 'branch_summary'
      const provider = owner?.provider ?? (summary ? selection?.provider : undefined)
      const model = owner?.model ?? (summary ? selection?.modelId : undefined)
      const charge = provider === 'deepseek' && model
        ? deepseekCostCny(model, assistant?.timestamp ?? Date.parse(entry.timestamp), usage)
        : undefined
      if (charge !== undefined) {
        result.deepseekCostCny = (result.deepseekCostCny ?? 0) + charge
        result.costCny += charge
      } else {
        result.usdToCny = usdToCny
        result.costCny += usage.cost.total * usdToCny
      }
    }
  }
  if (glossarySearchRequests) {
    result.searchCostCny = glossarySearchRequests * (5 / 1000)
    result.costCny += result.searchCostCny
  }
  if (result.input || result.output || result.costCny) return result
}
