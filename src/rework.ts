import { createHash } from 'node:crypto'
import { relative, resolve, sep } from 'node:path'

const repeatedRoundLimit = 6
const recentRounds = 32
const fileOperations = new Set(['read', 'ls', 'write', 'edit', 'publish_pdf'])

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, stable(item)]))
  }
  return value
}

function buildOutcome(text: string, failed: boolean) {
  if (failed) return text
  try {
    const { pdf, pages, log } = JSON.parse(text)
    // A cached build and a real build with the same diagnostics are the same evidence.
    return [pdf, pages, typeof log === 'string' ? log.replace(/, \d+ bytes\)\.$/gm, ').') : log]
  } catch {
    return text
  }
}

/** Detect repeated tool work in one Pi invocation, not the overall size of a paper. */
export class ReworkGuard {
  private round = 0
  private repeated = 0
  private seen = new Map<string, number>()
  private actions = new Map<string, string>()
  private repeatedActions = new Set<string>()
  private hadTools = false
  private readonly cwd: string

  constructor(cwd: string) { this.cwd = cwd }

  fileKey(path: string) {
    return relative(this.cwd, resolve(this.cwd, path.replace(/^@/, ''))).split(sep).join('/')
  }

  observe(tool: string, args: unknown, text: string, failed: boolean) {
    this.hadTools = true
    // An update can describe progress, but does not prove any work changed.
    if (tool === 'report_progress') return
    let label = tool
    if (fileOperations.has(tool) && args && typeof args === 'object' && 'path' in args && typeof args.path === 'string') {
      const path = this.fileKey(args.path)
      args = { ...args, path }
      label += ` ${path.slice(0, 140)}`
    }
    const outcome = tool === 'xelatex' || tool === 'latexmk' ? buildOutcome(text, failed)
      // Native edit results include surrounding context; the requested patch and whether it worked are sufficient here.
      : (tool === 'edit' || tool === 'write') && !failed ? undefined : text
    const key = createHash('sha256').update(JSON.stringify([tool, stable(args), failed, outcome])).digest('hex')
    this.actions.set(key, label)
  }

  // Called after a batch of tool results, before another request can be sent.
  beforeRequest() {
    if (!this.hadTools) return
    this.hadTools = false
    this.round++
    for (const [key, round] of this.seen) if (this.round - round > recentRounds) this.seen.delete(key)
    let novel = false
    for (const [key, label] of this.actions) {
      if (!this.seen.has(key)) novel = true
      this.seen.set(key, this.round)
      this.repeatedActions.add(label)
    }
    this.actions.clear()
    if (novel) {
      this.repeated = 0
      this.repeatedActions.clear()
      return
    }
    if (++this.repeated < repeatedRoundLimit) return
    const examples = [...this.repeatedActions].slice(0, 3).join('、') || '仅重复进度汇报'
    return `检测到连续 ${this.repeated} 轮重复操作，未获得新工具结果（${examples}）。已保留现有稿件和编译稿（如有）。`
  }
}
