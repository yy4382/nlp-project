import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class IterationStop extends Error {
  readonly reason: string
  constructor(reason: string, message: string) {
    super(message)
    this.reason = reason
  }
}

type Charge<T> = { value: T; cost?: number; error?: string }
const validAmount = (value: number) => Number.isSafeInteger(value) && value >= 0

// SQLite serializes runs and releases the lock on process exit, including SIGKILL.
// A separate database holds committed request reservations while the lock is held.
export async function withIterationState<T>(directory: string, run: (state: IterationState) => Promise<T>) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(directory, 'lock.sqlite'))
  try {
    try { lock.exec('BEGIN IMMEDIATE') } catch (error) {
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) {
        throw new IterationStop('active-run', '另一个进程正在使用迭代预算和状态。')
      }
      throw error
    }
    const state = new IterationState(directory)
    try { return await run(state) } finally { state.close() }
  } finally { lock.close() }
}

export class IterationState {
  readonly directory: string
  private readonly db: DatabaseSync

  constructor(directory: string) {
    this.directory = directory
    this.db = new DatabaseSync(join(directory, 'state.sqlite'))
    this.db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS checkpoints (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, reserve INTEGER NOT NULL, fingerprint TEXT, cost INTEGER, response TEXT, error TEXT,
        started TEXT NOT NULL, finished TEXT
      );`)
  }

  close() { this.db.close() }

  get<T>(id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM checkpoints WHERE id = ?').get(id)
    return row ? JSON.parse(String(row.value)) as T : undefined
  }

  put(id: string, value: unknown) {
    this.db.prepare('INSERT INTO checkpoints VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(id, JSON.stringify(value))
  }

  accounting() {
    const row = this.db.prepare(`SELECT COUNT(*) AS sent, COALESCE(SUM(cost), 0) AS estimated,
      COALESCE(SUM(CASE WHEN cost IS NULL THEN reserve ELSE 0 END), 0) AS reserved,
      COUNT(*) FILTER (WHERE cost IS NULL) AS unpriced FROM requests`).get()!
    const budget = this.get<{ cap: number; opening: number }>('budget')!
    return {
      ...budget, sent: Number(row.sent), estimated: Number(row.estimated), reserved: Number(row.reserved), unpriced: Number(row.unpriced),
      remaining: budget.cap - budget.opening - Number(row.estimated) - Number(row.reserved),
    }
  }

  checkCost(reserve: number) {
    if (!validAmount(reserve) || reserve === 0) throw new Error('请求费用预留无效。')
    if (this.accounting().remaining < reserve) throw new IterationStop('budget-exhausted', '剩余额度不足以预留下一次请求。')
  }

  assertNoUnknown() {
    const request = this.db.prepare('SELECT id FROM requests WHERE cost IS NULL LIMIT 1').get()
    if (request) throw new IterationStop('unknown-charge', `请求 ${request.id} 的结果或费用不明确，已保留预留金额。`)
  }

  async send<T>(id: string, reserve: number, submit: () => Promise<Charge<T>>, options?: {
    authorize?: () => Promise<void>; fingerprint?: string;
  }): Promise<T> {
    const previous = this.db.prepare('SELECT cost, response, error, fingerprint FROM requests WHERE id = ?').get(id)
    if (previous) {
      if (previous.fingerprint !== (options?.fingerprint ?? null)) throw new IterationStop('configuration-changed', `请求 ${id} 的内容已改变。`)
      if (previous.cost === null) throw new IterationStop('unknown-charge', `请求 ${id} 的结果或费用不明确。`)
      if (previous.error) throw new IterationStop('request-failed', String(previous.error))
      return JSON.parse(String(previous.response)) as T
    }
    this.assertNoUnknown()
    this.checkCost(reserve)
    await options?.authorize?.()
    this.db.prepare('INSERT INTO requests (id, reserve, fingerprint, started) VALUES (?, ?, ?, ?)')
      .run(id, reserve, options?.fingerprint ?? null, new Date().toISOString())
    let charge: Charge<T>
    try { charge = await submit() } catch {
      throw new IterationStop('unknown-charge', `请求 ${id} 未取得可靠响应。`)
    }
    const cost = charge.cost !== undefined && validAmount(charge.cost) ? charge.cost : null
    const error = cost !== null && cost > reserve ? '用量超过本次请求的预留估算。' : charge.error
    this.db.prepare('UPDATE requests SET cost = ?, response = ?, error = ?, finished = ? WHERE id = ?')
      .run(cost, JSON.stringify(charge.value), error ?? null, new Date().toISOString(), id)
    if (cost === null) throw new IterationStop('unknown-charge', `请求 ${id} 的费用不明确${error ? `（${error}）` : ''}。`)
    if (error) throw new IterationStop('request-failed', error)
    return charge.value
  }

  /** Estimated or reserved cost of requests whose ID starts with the prefix, in micro-CNY. */
  spent(prefix: string) {
    return Number(this.db.prepare('SELECT COALESCE(SUM(COALESCE(cost, reserve)), 0) AS total FROM requests WHERE substr(id, 1, ?) = ?')
      .get(prefix.length, prefix)?.total ?? 0)
  }

  jobRequests(id: string) {
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM requests WHERE substr(id, 1, ?) = ?')
      .get(id.length + 1, `${id}/`)?.count ?? 0)
  }

  async job<T>(id: string, run: () => Promise<T>): Promise<T> {
    const checkpoint = this.get<{ finished: true; value: T } | { finished: false }>(id)
    if (checkpoint?.finished) return checkpoint.value
    this.assertNoUnknown()
    this.put(id, { finished: false })
    const value = await run()
    this.put(id, { finished: true, value })
    return value
  }
}
