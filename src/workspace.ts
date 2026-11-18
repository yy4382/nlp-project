import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile, rename } from 'node:fs/promises'

import { hasErrorCode } from './errors.ts'
import type { Job } from './contracts.ts'

export const settingsFile = process.env.PAPER_AGENT_SETTINGS ||
  join(homedir(), '.config', 'paper-translate', 'settings.json')

export async function readJson(file: string, fallback?: unknown): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT') && fallback !== undefined) return fallback
    throw error
  }
}

export async function saveJson(file: string, data: unknown) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  await rename(temporary, file)
}

export async function selectWorkspace(input: string, cwd = process.cwd(), { create = true } = {}) {
  if (typeof input !== 'string') throw new Error('请输入工作目录。')
  const candidate = input.trim()
  const expanded = candidate === '~' ? homedir()
    : candidate.startsWith('~/') ? join(homedir(), candidate.slice(2)) : candidate
  const target = resolve(cwd, expanded || '.')
  const workspace = await realpath(target).catch(async error => {
    if (!hasErrorCode(error, 'ENOENT') || !create) throw error
    await mkdir(target, { recursive: true, mode: 0o700 })
    return realpath(target)
  })
  if (!(await stat(workspace)).isDirectory()) throw new Error('请选择目录路径。')
  const jobs = join(workspace, 'paper-jobs')
  await mkdir(jobs, { recursive: true, mode: 0o700 })
  if (await realpath(jobs) !== jobs) throw new Error('paper-jobs 需要是工作目录内的普通目录。')
  return workspace
}

export function within(root: string, file: string) {
  if (typeof file !== 'string' || isAbsolute(file)) throw new Error('需要工作区内的相对路径。')
  const result = resolve(root, file)
  const part = relative(root, result)
  if (part === '..' || part.startsWith('../') || part.startsWith('..\\') || isAbsolute(part)) {
    throw new Error('路径超出了任务工作区。')
  }
  return result
}

export async function insideExisting(root: string, file: string) {
  const candidate = within(root, file)
  if (await realpath(candidate) !== candidate) throw new Error('工作区路径不能经过符号链接。')
  return candidate
}

export async function insideWrite(root: string, file: string) {
  const candidate = within(root, file)
  const parent = dirname(candidate)
  if (await realpath(parent) !== parent) throw new Error('写入目录不能经过符号链接。')
  try {
    await insideExisting(root, file)
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error
    if (await lstat(candidate).catch(err => {
      if (!hasErrorCode(err, 'ENOENT')) throw err
      return null
    })) throw new Error('无法写入符号链接。')
  }
  return candidate
}

export async function listFiles(root: string, folder: string) {
  const files: string[] = []
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (files.length >= 300) return
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files.push(relative(root, path))
    }
  }
  await visit(await insideExisting(root, folder))
  return files.sort()
}

export async function makeJob(workspace: string, input: string) {
  const id = randomUUID()
  const jobs = await insideExisting(workspace, 'paper-jobs')
  const cwd = join(jobs, id)
  await mkdir(cwd, { mode: 0o700 })
  for (const folder of ['inputs/source', 'inputs/pdf', 'inputs/template', 'output/tex', 'output/fragments', 'sessions']) {
    await mkdir(join(cwd, folder), { recursive: true })
  }
  const job: Job = { id, input, cwd, status: 'running', createdAt: new Date().toISOString(), artifacts: [] }
  await saveJson(join(cwd, 'job.json'), job)
  return job
}
