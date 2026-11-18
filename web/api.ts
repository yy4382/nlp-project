import { z } from 'zod'
import { jobDetailSchema, jobSchema, workspaceSchema, type CreateJobInput } from '../src/contracts.ts'

const hash = location.hash.slice(1)
if (hash) {
  sessionStorage.setItem('paper-studio-session', hash)
  history.replaceState(null, '', location.pathname)
}
const token = sessionStorage.getItem('paper-studio-session') ?? ''
const errorSchema = z.object({ error: z.string() })

async function request(path: string, { body, signal }: { body?: object; signal?: AbortSignal } = {}) {
  const response = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-paper-session': token, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
    signal,
  })
  if (!response.ok) {
    const parsed = errorSchema.safeParse(await response.json().catch(() => null))
    throw new Error(parsed.success ? parsed.data.error : response.statusText)
  }
  return response
}

export const api = {
  async workspace(signal?: AbortSignal) {
    return workspaceSchema.parse(await (await request('/workspace', { signal })).json())
  },
  async selectWorkspace(path: string | null) {
    return workspaceSchema.parse(await (await request('/workspace', { body: { path } })).json())
  },
  async jobs(signal?: AbortSignal) {
    return z.array(jobSchema).parse(await (await request('/jobs', { signal })).json())
  },
  async job(id: string, signal?: AbortSignal) {
    return jobDetailSchema.parse(await (await request('/jobs/' + id, { signal })).json())
  },
  async createJob(input: CreateJobInput) {
    return jobSchema.parse(await (await request('/jobs', { body: input })).json())
  },
  async download(id: string, path: string) {
    const response = await request('/jobs/' + id + '/artifact?' + new URLSearchParams({ path }))
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = path.split('/').at(-1) ?? 'paper'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  },
}
