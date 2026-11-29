import { lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hasErrorCode } from '../src/errors.ts'

export class IterationStop extends Error {
  readonly reason: string
  constructor(reason: string, message: string) {
    super(message)
    this.reason = reason
  }
}

type Charge<T> = { value: T; cost?: number; error?: string; failureReason?: string; responseModel?: string }
type ResponseReceipt = { httpStatus: number; requestIdHeader: string | null; xRequestIdHeader: string | null; receivedAt: string }
const receiptKeyPrefix = 'request-receipt/'
const requestHeader = (response: Response, name: string) => {
  const value = response.headers.get(name)
  return value && /^[A-Za-z0-9._:/-]{1,256}$/u.test(value) ? value : null
}
const validAmount = (value: number) => Number.isSafeInteger(value) && value >= 0

// SQLite serializes runs and releases the lock on process exit, including SIGKILL.
// A separate database holds committed request reservations while the lock is held.
export async function withIterationState<T>(directory: string, run: (state: IterationState) => Promise<T>, options?: { privateDirectory?: boolean }) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (options?.privateDirectory) {
    const entry = await lstat(directory)
    if (!entry.isDirectory() || (process.platform !== 'win32' && ((entry.mode & 0o077) !== 0 || entry.uid !== process.getuid?.()))) {
      throw new Error(`Use a private, owner-only directory: ${directory}`)
    }
    for (const name of ['lock.sqlite', 'state.sqlite']) {
      const file = await lstat(join(directory, name)).catch(error => {
        if (hasErrorCode(error, 'ENOENT')) return undefined
        throw error
      })
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error(`Expected a private regular file: ${join(directory, name)}`)
    }
  }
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
        started TEXT NOT NULL, finished TEXT, failure_reason TEXT, response_model TEXT
      );`)
    // Existing historical ledgers keep their request rows and gain nullable metadata.
    const columns = new Set(this.db.prepare('PRAGMA table_info(requests)').all().map(row => row.name))
    if (!columns.has('failure_reason')) this.db.exec('ALTER TABLE requests ADD COLUMN failure_reason TEXT')
    if (!columns.has('response_model')) this.db.exec('ALTER TABLE requests ADD COLUMN response_model TEXT')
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

  async send<T>(id: string, reserve: number, submit: (recordResponse: (response: Response) => void) => Promise<Charge<T>>, options?: {
    authorize?: () => Promise<void>; fingerprint?: string;
  }): Promise<T> {
    const previous = this.db.prepare('SELECT cost, response, error, fingerprint, failure_reason FROM requests WHERE id = ?').get(id)
    if (previous) {
      if (previous.fingerprint !== (options?.fingerprint ?? null)) throw new IterationStop('configuration-changed', `请求 ${id} 的内容已改变。`)
      if (previous.cost === null) throw new IterationStop('unknown-charge', `请求 ${id} 的结果或费用不明确。`)
      if (previous.error) throw new IterationStop(String(previous.failure_reason ?? 'request-failed'), String(previous.error))
      return JSON.parse(String(previous.response)) as T
    }
    this.assertNoUnknown()
    this.checkCost(reserve)
    await options?.authorize?.()
    this.db.prepare('INSERT INTO requests (id, reserve, fingerprint, started) VALUES (?, ?, ?, ?)')
      .run(id, reserve, options?.fingerprint ?? null, new Date().toISOString())
    const recordResponse = (response: Response) => {
      // The stream can fail after headers arrive. Persist only the allowlisted
      // metadata, without completing or pricing the reserved request.
      this.db.prepare('INSERT INTO checkpoints VALUES (?, ?)').run(receiptKeyPrefix + id, JSON.stringify({
        httpStatus: response.status,
        requestIdHeader: requestHeader(response, 'request-id'),
        xRequestIdHeader: requestHeader(response, 'x-request-id'),
        receivedAt: new Date().toISOString(),
      } satisfies ResponseReceipt))
    }
    let charge: Charge<T>
    try { charge = await submit(recordResponse) } catch {
      throw new IterationStop('unknown-charge', `请求 ${id} 未取得可靠响应。`)
    }
    const cost = charge.cost !== undefined && validAmount(charge.cost) ? charge.cost : null
    const overReserve = cost !== null && cost > reserve
    const error = overReserve ? '用量超过本次请求的预留估算。' : charge.error
    const failureReason = overReserve ? 'request-failed' : charge.failureReason
    this.db.prepare('UPDATE requests SET cost = ?, response = ?, error = ?, finished = ?, failure_reason = ?, response_model = ? WHERE id = ?')
      .run(cost, JSON.stringify(charge.value), error ?? null, new Date().toISOString(), failureReason ?? null, charge.responseModel ?? null, id)
    if (cost === null) throw new IterationStop('unknown-charge', `请求 ${id} 的费用不明确${error ? `（${error}）` : ''}。`)
    if (error) throw new IterationStop(failureReason ?? 'request-failed', error)
    return charge.value
  }

  requestLog() {
    const rows = this.db.prepare(`SELECT requests.id, reserve AS reservedMicroCny, fingerprint, cost AS costMicroCny,
      error, failure_reason AS failureReason, response_model AS responseModel, started, finished, receipt.value AS receiptJson
      FROM requests LEFT JOIN checkpoints AS receipt ON receipt.id = ? || requests.id ORDER BY requests.rowid`).all(receiptKeyPrefix)
    return rows.map(({ id, reservedMicroCny, fingerprint, costMicroCny, error, failureReason, responseModel, started, finished, receiptJson }) => ({
      id, reservedMicroCny, fingerprint, costMicroCny, error, failureReason, responseModel, started, finished,
      responseReceipt: typeof receiptJson === 'string' ? JSON.parse(receiptJson) as ResponseReceipt : null,
    }))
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
