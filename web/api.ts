import { z } from 'zod'
import { jobDetailSchema, jobSchema, workspaceSchema, type CreateJobInput } from '../src/contracts.ts'

const workspaceKey = 'paper-studio-workspace'
const errorSchema = z.object({ error: z.string() })

async function request(path: string, { body, signal }: { body?: object; signal?: AbortSignal } = {}) {
  const response = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    ...(body && { body: JSON.stringify(body) }),
    signal,
  })
  if (!response.ok) {
    const parsed = errorSchema.safeParse(await response.json().catch(() => null))
    throw new Error(parsed.success ? parsed.data.error : response.statusText)
  }
  return response
}

async function selectWorkspace(path: string | null) {
  const state = workspaceSchema.parse(await (await request('/workspace', { body: { path } })).json())
  if (state.workspace === null) localStorage.removeItem(workspaceKey)
  else localStorage.setItem(workspaceKey, state.workspace)
  return state
}

export const api = {
  async workspace() {
    const state = workspaceSchema.parse(await (await request('/workspace')).json())
    const saved = localStorage.getItem(workspaceKey)
    return !state.workspace && saved ? selectWorkspace(saved) : state
  },
  selectWorkspace,
  async jobs(signal?: AbortSignal) {
    return z.array(jobSchema).parse(await (await request('/jobs', { signal })).json())
  },
  async job(id: string, signal?: AbortSignal) {
    return jobDetailSchema.parse(await (await request('/jobs/' + id, { signal })).json())
  },
  async createJob(input: CreateJobInput) {
    return jobSchema.parse(await (await request('/jobs', { body: input })).json())
  },
  async continueJob({ id, prompt }: { id: string; prompt?: string }) {
    return jobSchema.parse(await (await request('/jobs/' + id + '/continue', { body: { prompt } })).json())
  },
  async stopJob(id: string) {
    await request('/jobs/' + id + '/stop', { body: {} })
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
