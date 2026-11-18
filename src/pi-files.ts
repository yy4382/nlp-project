import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, lstat, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, relative } from 'node:path'
import {
  createEditToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  defineTool, detectSupportedImageMimeTypeFromFile,
} from '@earendil-works/pi-coding-agent'
import { hasErrorCode } from './errors.ts'
import { insideExisting, insideWrite, within } from './workspace.ts'

interface Assignment {
  input: string
  output: string
  start: number
  end: number
}

export function piFileTools(cwd: string, onWrite: (path: string) => void, assignment?: Assignment) {
  async function readable(path: string) {
    const file = relative(cwd, path)
    if (assignment && file !== assignment.input && file !== assignment.output) {
      throw new Error('该路径不在当前文件读取范围内。')
    }
    return insideExisting(cwd, file)
  }

  function writable(path: string) {
    const file = relative(cwd, path)
    if (assignment ? file !== assignment.output : !file.startsWith('output/tex/') &&
      !file.startsWith('output/fragments/') && file !== 'output/layout-notes.md') {
      throw new Error('该路径不在当前文件写入范围内。')
    }
    return file
  }

  async function makeDirectory(path: string) {
    // Pi calls mkdir before writeFile, so check the nearest existing ancestor first.
    const file = relative(cwd, path)
    within(cwd, file)
    try {
      await lstat(path)
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error
      const parent = dirname(path)
      const allowed = assignment ? assignment.output.startsWith(file + '/')
        : file === 'output/tex' || file === 'output/fragments' ||
          file.startsWith('output/tex/') || file.startsWith('output/fragments/')
      if (!allowed) throw error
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
    onWrite(file)
  }

  const read = defineTool(createReadToolDefinition(cwd, { operations: {
    async access(path) { await access(await readable(path)) },
    async readFile(path) {
      const data = await readFile(await readable(path))
      return assignment && relative(cwd, path) === assignment.input
        ? Buffer.from(data.toString('utf8').slice(assignment.start, assignment.end))
        : data
    },
    ...(assignment ? {} : {
      async *createReadStream(path, { signal }) {
        yield* createReadStream(await readable(path), { signal })
      },
      async detectImageMimeType(path) {
        return detectSupportedImageMimeTypeFromFile(await readable(path))
      },
    }),
  } }))
  const write = defineTool(createWriteToolDefinition(cwd, { operations: { mkdir: makeDirectory, writeFile: store } }))
  const edit = defineTool(createEditToolDefinition(cwd, { operations: {
    async access(path) { await access(await insideWrite(cwd, writable(path))) },
    async readFile(path) { return readFile(await insideWrite(cwd, writable(path))) },
    writeFile: store,
  } }))
  if (assignment) return [read, write, edit]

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
