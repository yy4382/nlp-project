import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { load } from 'cheerio'
import { z } from 'zod'
import { errorMessage, hasErrorCode } from './errors.ts'
import { finalPdfPath, type Job } from './contracts.ts'
import { unzipSync } from 'fflate'
import * as tar from 'tar'
import type { TexCompiler } from './tex-compiler.ts'
import { insideExisting, insideWrite, listFiles, within } from './workspace.ts'

const exec = promisify(execFile)
const arxivPattern = /^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v[1-9]\d*)?$/i
const arxivHosts = new Set(['arxiv.org', 'www.arxiv.org', 'export.arxiv.org'])
const sizeLimit = 45 * 1024 * 1024
const extractedLimit = 120 * 1024 * 1024

export function paperInput(value: string) {
  const input = value.trim()
  if (arxivPattern.test(input)) return { input, arxiv: input, url: 'https://arxiv.org/pdf/' + input }
  const url = httpUrl(input)
  const id = arxivHosts.has(url.hostname) &&
    url.pathname.match(/^\/(?:abs|pdf|html|src|e-print)\/(.+?)\/?$/)?.[1].replace(/\.pdf$/i, '')
  if (id && arxivPattern.test(id)) return { input, arxiv: id, url: 'https://arxiv.org/pdf/' + id }
  return { input, url: url.href }
}

export function httpUrl(input: string) {
  const url = URL.parse(input)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error('请输入 HTTP(S) 链接。')
  }
  return url
}

async function download(input: string, limit = sizeLimit, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(40_000)
  const response = await fetch(input, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`下载失败（HTTP ${response.status}）。`)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > limit) throw new Error('下载超出了大小上限。')
      chunks.push(chunk)
    }
  }
  return { url: response.url, bytes: Buffer.concat(chunks), type: response.headers.get('content-type') ?? '' }
}

function archivePath(name: string) {
  const trimmed = name.replace(/^(?:\.\/)+/, '').replace(/\/$/, '')
  if (!trimmed || trimmed === '.') return null
  const parts = trimmed.split('/')
  if (parts.some(part => !part || part === '..' || part === '.') ||
      /[\\:\x00-\x1f]/.test(trimmed)) throw new Error('归档包含不可用的路径。')
  if (parts.some(part => part.startsWith('.'))) return null
  return trimmed
}

export async function unpack(bytes: Buffer, directory: string, formatHint: 'source' | 'template' = 'source') {
  let total = 0
  let count = 0
  const accepted = new Set<string>()
  function allow(name: string, size: number) {
    const path = archivePath(name)
    if (!path) return false
    if (accepted.has(path)) throw new Error('归档包含重复文件。')
    accepted.add(path)
    total += size
    if (++count > 1500 || total > extractedLimit) throw new Error('归档解压大小或文件数超限。')
    return path
  }

  if (bytes.subarray(0, 2).equals(Buffer.from('PK'))) {
    const files = unzipSync(bytes, {
      filter(file) { return !file.name.endsWith('/') && Boolean(allow(file.name, file.originalSize)) },
    })
    for (const [name, content] of Object.entries(files)) {
      const path = archivePath(name)
      if (!path) continue
      const destination = within(directory, path)
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, content, { flag: 'wx' })
    }
    return
  }

  const data = bytes[0] === 0x1f && bytes[1] === 0x8b
    ? gunzipSync(bytes, { maxOutputLength: extractedLimit }) : bytes
  if (data.subarray(257, 262).toString() === 'ustar') {
    const archive = join(dirname(directory), randomUUID() + '.tar')
    try {
      await writeFile(archive, data, { flag: 'wx' })
      let invalid: unknown
      await tar.t({ file: archive, strict: true, onReadEntry(entry) {
        try {
          if (!archivePath(entry.path) || entry.type === 'Directory') return
          if (entry.type !== 'File') throw new Error('归档包含非普通文件。')
          allow(entry.path, entry.size)
        } catch (error) {
          invalid ??= error
        }
      } })
      if (invalid) throw invalid
      await tar.x({
        file: archive, cwd: directory, strict: true, noChmod: true,
        filter: name => Boolean(archivePath(name)),
      })
    } finally {
      await rm(archive, { force: true })
    }
    return
  }
  if (/\\(?:documentclass|documentstyle|input|usepackage)\b/.test(data.toString('utf8', 0, 8192))) {
    await writeFile(join(directory, formatHint === 'template' ? 'template.tex' : 'main.tex'), data, { flag: 'wx' })
    return
  }
  throw new Error('下载结果没有可识别的 TeX 源码。')
}

async function replaceEmptyDirectory(staging: string, target: string) {
  // Windows cannot rename a directory over an existing empty directory.
  if (process.platform !== 'win32') return rename(staging, target)

  await rmdir(target)
  try {
    await rename(staging, target)
  } catch (error) {
    await mkdir(target, { recursive: true })
    throw error
  }
}

async function stagedArchive(cwd: string, directory: string, bytes: Buffer, role: 'source' | 'template') {
  const staging = join(cwd, 'inputs', randomUUID())
  await mkdir(staging)
  try {
    await unpack(bytes, staging, role)
    const files = await listFiles(staging, '.')
    if (!files.some(file => /\.(tex|sty|cls)$/i.test(file))) throw new Error('归档未发现 TeX 源件。')
    await replaceEmptyDirectory(staging, directory)
    return files
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function acquireSource(cwd: string, id: string, signal?: AbortSignal) {
  const directory = join(cwd, 'inputs/source')
  let origin = 'https://arxiv.org/src/' + id
  if (!(await readdir(directory)).length) {
    const result = await download(origin, sizeLimit, signal)
    origin = result.url
    await stagedArchive(cwd, directory, result.bytes, 'source')
  }
  return { url: origin, files: await listFiles(cwd, 'inputs/source') }
}

export async function saveOriginalPdf(cwd: string, input: string, signal?: AbortSignal) {
  const original = 'inputs/pdf/original.pdf'
  const saved = await insideExisting(cwd, original).catch(error => {
    if (!hasErrorCode(error, 'ENOENT')) throw error
    return null
  })
  if (saved) return { file: saved, url: input }
  const file = await insideWrite(cwd, original)
  const result = await download(input, sizeLimit, signal)
  if (!result.bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
    throw new Error('当前地址没有直接返回 PDF。请使用 PDF 下载链接。')
  }
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, result.bytes)
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
  return { file, url: result.url }
}

export async function acquirePdf(cwd: string, input: string, signal?: AbortSignal) {
  const { file, url } = await saveOriginalPdf(cwd, input, signal)
  const folder = dirname(file)
  const options = { cwd: folder, timeout: 45_000, maxBuffer: 1024 * 1024, signal }
  let metadata
  try {
    const info = await exec('pdfinfo', ['-box', file], options)
    metadata = info.stdout
    await exec('pdftotext', ['-layout', '-enc', 'UTF-8', file, 'text.txt'], options)
    await exec('pdftotext', ['-bbox-layout', '-enc', 'UTF-8', file, 'layout.xhtml'], options)
    await exec('pdftohtml', ['-q', '-xml', '-i', '-enc', 'UTF-8', file, 'structure.xml'], options)
    await writeFile(join(folder, 'metadata.txt'), metadata)
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) throw new Error('PDF 已保存。提取文本和坐标需要安装 Poppler（pdfinfo、pdftotext 和 pdftohtml）。')
    throw new Error('PDF 已保存，但 Poppler 无法提取版面。')
  }
  const text = await readFile(join(folder, 'text.txt'), 'utf8')
  if (!text.trim()) throw new Error('PDF 似乎是扫描版。当前框架没有 OCR。')
  return { url, metadata: metadata.slice(0, 5000), files: await listFiles(cwd, 'inputs/pdf') }
}

export async function inspectPage(url: string, signal?: AbortSignal) {
  const page = await download(url, 2 * 1024 * 1024, signal)
  if (!/^(text\/html|application\/xhtml\+xml)/i.test(page.type)) throw new Error('网址未返回 HTML。')
  const $ = load(page.bytes.toString('utf8'))
  $('script,style,nav,footer').remove()
  const links = $('a[href]').toArray().flatMap(node => {
    const target = $(node).attr('href')
    if (!target || !URL.canParse(target, page.url)) return []
    const label = $(node).text().trim().slice(0, 120)
    const url = new URL(target, page.url).href
    return /template|format|latex|\.zip|\.tar|\.tex|\.sty|\.cls/i.test(label + ' ' + url) ? [{ label, url }] : []
  }).slice(0, 30)
  return { url: page.url, title: $('title').text(), text: $('body').text().replace(/\s+/g, ' ').slice(0, 7500), links }
}

const workSchema = z.object({
  title: z.array(z.string()).optional(),
  event: z.object({ name: z.string().optional() }).optional(),
  'container-title': z.array(z.string()).optional(),
  published: z.object({ 'date-parts': z.array(z.array(z.number())) }).optional(),
  publisher: z.string().optional(),
  DOI: z.string().optional(),
  URL: z.string().optional(),
})
const crossrefSchema = z.object({ message: z.object({ items: z.array(workSchema) }) })

export async function findVenue(title: string, signal?: AbortSignal) {
  const endpoint = new URL('https://api.crossref.org/works')
  endpoint.searchParams.set('query.bibliographic', title)
  endpoint.searchParams.set('rows', '5')
  const result = await download(endpoint.href, 1024 * 1024, signal)
  const { message } = crossrefSchema.parse(JSON.parse(result.bytes.toString('utf8')))
  return message.items.map(work => ({
    title: work.title?.[0], venue: work.event?.name || work['container-title']?.[0],
    year: work.published?.['date-parts']?.[0]?.[0], publisher: work.publisher,
    doi: work.DOI, url: work.URL,
  }))
}

export async function acquireTemplate(cwd: string, input: string, signal?: AbortSignal) {
  const result = await download(input, sizeLimit, signal)
  const directory = join(cwd, 'inputs/template')
  const files = await stagedArchive(cwd, directory, result.bytes, 'template')
  return { url: result.url, files: files.map(file => 'inputs/template/' + file) }
}

export async function prepareTex(cwd: string, kind: 'source' | 'template') {
  const source = await insideExisting(cwd, 'inputs/' + kind)
  const target = await insideExisting(cwd, 'output/tex')
  if (!(await readdir(source)).length) throw new Error('尚未获取可用源码。')
  if ((await readdir(target)).length) throw new Error('TeX 工作副本已经存在。')
  const staging = join(cwd, 'output', randomUUID())
  try {
    await cp(source, staging, { recursive: true, errorOnExist: true, force: false })
    await replaceEmptyDirectory(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return listFiles(cwd, 'output/tex')
}

const latexmkFlags = new Set([
  '-xelatex', '-pdfxe', '-pdf', '-pdflatex', '-g', '-f', '-norc', '-cd',
  '-quiet', '-silent', '-verbose', '-diagnostics', '-file-line-error', '-halt-on-error',
  '-recorder', '-bibtex', '-bibtex-', '-bibtex-cond', '-version', '-help',
])

export async function runLatexmk(cwd: string, args: string[], compiler: TexCompiler, signal?: AbortSignal, sourceDate?: number) {
  const tree = await insideExisting(cwd, 'output/tex')
  const last = args.at(-1)
  const main = last && !last.startsWith('-') && /\.tex$/i.test(last) ? last : undefined
  let jobName = main && basename(main).slice(0, -4)
  const buildDirectory = main && (args.includes('-cd') || args.includes('--cd')) ? dirname(main) : '.'
  const outputRoot = await insideExisting(tree, buildDirectory)
  let directory = '.'
  for (const arg of main ? args.slice(0, -1) : args) {
    const flag = arg.replace(/^--/, '-')
    const [option, value] = flag.split('=', 2)
    if (option === '-outdir' || option === '-output-directory') {
      if (!value) throw new Error('请用 -outdir=目录 指定任务内的输出目录。')
      await insideExisting(outputRoot, value)
      directory = value
    } else if (option === '-jobname' && value && !/[\\/]/.test(value)) {
      jobName = value
    } else if (!latexmkFlags.has(flag) &&
        !/^-(?:interaction=(?:batch|nonstop|scroll|errorstop)mode|synctex=-?[01])$/.test(flag) &&
        !(compiler.kind === 'docker' && ['-lualatex', '-pdflua'].includes(flag))) {
      throw new Error(`latexmk 参数 ${arg} 不可用。请指定编译参数，并把 .tex 入口放在最后。`)
    }
  }
  if (main) await insideExisting(tree, main)
  const { stdout, stderr } = await runTex(cwd, tree, compiler, 'latexmk', [
    '-norc', '-latexoption=-no-shell-escape', ...args,
  ], signal, sourceDate)
  return {
    pdf: jobName ? join('output/tex', buildDirectory, directory, jobName + '.pdf').replaceAll(sep, '/') : undefined,
    log: (stdout + stderr).slice(-2500),
  }
}

export async function runXeLaTeX(cwd: string, args: string[], compiler: TexCompiler, signal?: AbortSignal, sourceDate?: number) {
  const tree = await insideExisting(cwd, 'output/tex')
  const managedOptions = ['shell-escape', 'shell-restricted', 'enable-write18', 'cnf-line', 'output-driver']
  for (const [index, arg] of args.entries()) {
    if (!arg.startsWith('-')) continue
    const [option, value] = arg.replace(/^--?/, '').split('=', 2)
    if (!option) continue
    const jobName = 'jobname'.startsWith(option) && (value ?? args[index + 1])
    if (managedOptions.some(managed => managed.startsWith(option)) || (jobName && /[\\/]/.test(jobName))) {
      throw new Error(`XeLaTeX 参数 ${arg} 由工作台管理。`)
    }
    if ('output-directory'.startsWith(option)) {
      const directory = value ?? args[index + 1]
      if (directory) await insideExisting(tree, directory)
    }
  }
  const { stdout, stderr } = await runTex(cwd, tree, compiler, 'xelatex', ['-no-shell-escape', ...args], signal, sourceDate)
  const output = stdout.match(/^Output written on "?([^"\n]+\.pdf)"? \(/m)?.[1]
  return {
    pdf: output ? join('output/tex', output).replaceAll(sep, '/') : undefined,
    log: (stdout + stderr).slice(-2500),
  }
}

async function runTex(
  cwd: string, tree: string, compiler: TexCompiler,
  command: 'latexmk' | 'xelatex', args: string[], signal?: AbortSignal, sourceDate?: number,
) {
  // A pinned date makes TeX logs and \today reproducible for metered evaluation replays.
  const date = sourceDate === undefined ? {} : { SOURCE_DATE_EPOCH: String(sourceDate), FORCE_SOURCE_DATE: '1' }
  const options = { timeout: 120_000, maxBuffer: 2 * 1024 * 1024, signal }
  try {
    if (compiler.kind === 'docker') {
      const container = 'paper-tex-' + randomUUID()
      const dockerArgs = [
        'run', '--rm', '--pull=never', '--name', container,
        '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--memory', '1g', '--pids-limit', '128', '--read-only', '--tmpfs', '/tmp:size=256m',
        '--mount', `type=bind,src=${tree},target=/work`,
        '-e', 'HOME=/tmp', ...Object.entries(date).flatMap(([name, value]) => ['-e', `${name}=${value}`]), '-w', '/work', '--entrypoint', command,
        compiler.image, ...args,
      ]
      return await exec('docker', dockerArgs, options).catch(async error => {
        await exec('docker', ['rm', '-f', container], { timeout: 10_000 }).catch(() => {})
        throw error
      })
    }

    const executable = compiler[command]
    if (!executable) throw new Error('未找到 ' + command + '。')
    const scratch = await mkdtemp(join(await insideExisting(cwd, 'output'), '.tex-'))
    try {
      return await exec(executable, args, {
        ...options,
        cwd: tree,
        env: {
          SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
          TEMP: scratch, TMP: scratch,
          PATH: compiler.path, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL,
          TMPDIR: scratch, XDG_CACHE_HOME: scratch,
          TEXMFHOME: scratch, TEXMFVAR: scratch, TEXMFCONFIG: scratch, TEXMFCACHE: scratch,
          openin_any: 'p', openout_any: 'p', ...date,
        },
      })
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  } catch (error) {
    throw new Error('TeX 编译失败。' + errorMessage(error).slice(-1600))
  }
}

export async function publishTexPdf(cwd: string, path: string) {
  const prefix = 'output/tex/'
  if (!path.startsWith(prefix) || !path.toLowerCase().endsWith('.pdf')) throw new Error('请选择 output/tex/ 下的 PDF。')
  const tree = await insideExisting(cwd, 'output/tex')
  const pdf = await insideExisting(tree, path.slice(prefix.length))
  if (!(await readFile(pdf)).subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('编译没有生成有效 PDF。')
  const destination = await insideWrite(cwd, finalPdfPath)
  const staging = destination + '.' + randomUUID() + '.tmp'
  try {
    await cp(pdf, staging)
    await rename(staging, destination)
  } finally {
    await rm(staging, { force: true })
  }
  return { status: 'compiled', path: finalPdfPath } satisfies NonNullable<Job['finalPdf']>
}
