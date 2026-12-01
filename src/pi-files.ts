import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, lstat, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, relative, sep } from 'node:path'
import {
  createEditToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  defineTool, detectSupportedImageMimeTypeFromFile,
} from '@earendil-works/pi-coding-agent'
import { glossaryPath } from './contracts.ts'
import { hasErrorCode } from './errors.ts'
import { insideExisting, insideWrite, within } from './workspace.ts'

export type PiFileScope = { read: readonly string[]; write: readonly string[] }

const writeLocations = `只允许在 output/tex/、output/fragments/ 下写稿件，或写 output/layout-notes.md 与 ${glossaryPath}；不要写 inputs/ 或 output/ 下的其他文件。`
const pdfGuidance = 'read 无法读取 PDF 页面。请使用编译结果检查页数和警告，使用工作台 PDF 预览检查页面。'

function guide<T extends { description: string; promptGuidelines?: string[] }>(tool: T, guidance: string, enabled: boolean): T {
  return enabled ? { ...tool, description: `${tool.description}\n${guidance}`, promptGuidelines: [...(tool.promptGuidelines ?? []), guidance] } : tool
}

export function piFileTools(cwd: string, scope?: PiFileScope, textOnly = false) {
  const localPath = (path: string) => relative(cwd, path).split(sep).join('/')

  function readable(path: string) {
    const file = localPath(path)
    if (scope && !scope.read.includes(file)) throw new Error('该路径不在当前文件读取范围内。')
    return insideExisting(cwd, file)
  }

  function writable(path: string) {
    const file = localPath(path)
    if (scope && !scope.write.includes(file)) throw new Error('该路径不在当前文件写入范围内。')
    if (!file.startsWith('output/tex/') &&
      !file.startsWith('output/fragments/') && file !== 'output/layout-notes.md' && file !== glossaryPath) {
      throw new Error('该路径不在当前文件写入范围内。' + (textOnly ? writeLocations : ''))
    }
    return file
  }

  async function makeDirectory(path: string) {
    // Pi calls mkdir before writeFile, so check the nearest existing ancestor first.
    const file = localPath(path)
    within(cwd, file)
    if (scope && !scope.write.some(destination => destination.startsWith(`${file}/`))) {
      throw new Error('该路径不在当前文件写入范围内。')
    }
    try {
      await lstat(path)
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error
      const parent = dirname(path)
      const allowed = file === 'output/tex' || file === 'output/fragments' ||
          file.startsWith('output/tex/') || file.startsWith('output/fragments/')
      if (!allowed) {
        if (textOnly) throw new Error('该目录不在当前文件写入范围内。' + writeLocations)
        throw error
      }
      await makeDirectory(parent)
      await mkdir(await insideWrite(cwd, file), { recursive: true })
      return
    }
    await insideExisting(cwd, file)
  }

  async function store(path: string, content: string) {
    const file = writable(path)
    const destination = await insideWrite(cwd, file)
    const temporary = destination + '.' + randomUUID() + '.tmp'
    await writeFile(temporary, content, { flag: 'wx' })
    await rename(temporary, destination)
  }

  function readPath(path: string) {
    if (textOnly && /\.pdf$/i.test(path)) {
      throw new Error(pdfGuidance)
    }
    return readable(path)
  }

  const read = defineTool(guide(createReadToolDefinition(cwd, { operations: {
    async access(path) { await access(await readPath(path)) },
    async readFile(path) { return readFile(await readPath(path)) },
    async *createReadStream(path, { signal }) {
      yield* createReadStream(await readPath(path), { signal })
    },
    async detectImageMimeType(path) {
      return detectSupportedImageMimeTypeFromFile(await readPath(path))
    },
  } }), pdfGuidance, textOnly))
  const write = defineTool(guide(createWriteToolDefinition(cwd, { operations: { mkdir: makeDirectory, writeFile: store } }), writeLocations, textOnly))
  const edit = defineTool(guide(createEditToolDefinition(cwd, { operations: {
    async access(path) { await access(await insideWrite(cwd, writable(path))) },
    async readFile(path) { return readFile(await insideWrite(cwd, writable(path))) },
    writeFile: store,
  } }), writeLocations, textOnly))

  const ls = defineTool(createLsToolDefinition(cwd, { operations: {
    async exists(path) {
      return readable(path).then(() => true, error => {
        if (hasErrorCode(error, 'ENOENT')) return false
        throw error
      })
    },
    async stat(path) { return stat(await readable(path)) },
    async readdir(path) { return readdir(await readable(path)) },
  } }))
  return [read, write, edit, ls]
}
