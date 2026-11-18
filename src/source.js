import { lookup } from 'node:dns'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import domino from '@mixmark-io/domino'
import { Agent, fetch } from 'undici'
import ipaddr from 'ipaddr.js'
import { unzipSync } from 'fflate'
import * as tar from 'tar'
import { insideExisting, listFiles, within } from './workspace.js'

const exec = promisify(execFile)
const arxivPattern = /^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v[1-9]\d*)?$/i
const arxivHosts = new Set(['arxiv.org', 'www.arxiv.org', 'export.arxiv.org'])
const sizeLimit = 45 * 1024 * 1024
const extractedLimit = 120 * 1024 * 1024

function publicIp(address) {
  return ipaddr.process(address).range() === 'unicast'
}

function proxyDnsIp(address) {
  const ip = ipaddr.process(address)
  return process.env.PAPER_AGENT_SYNTHETIC_DNS === '1' && ip.kind() === 'ipv4' &&
    ip.match(ipaddr.parse('198.18.0.0'), 15)
}

const dispatcher = new Agent({
  connect: {
    lookup(host, options, callback) {
      lookup(host, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error)
        const reachable = addresses.filter(item => publicIp(item.address) || proxyDnsIp(item.address))
        if (!reachable.length) return callback(new Error('地址没有公开 IP。'))
        if (options.all) return callback(null, reachable)
        callback(null, reachable[0].address, reachable[0].family)
      })
    },
  },
})

export function paperInput(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1600) throw new Error('请输入论文网址或 arXiv ID。')
  const input = value.trim()
  if (arxivPattern.test(input)) return { input, arxiv: input, url: 'https://arxiv.org/pdf/' + input }
  const url = publicUrl(input)
  const id = arxivHosts.has(url.hostname) &&
    url.pathname.match(/^\/(?:abs|pdf|html|src|e-print)\/(.+?)\/?$/)?.[1].replace(/\.pdf$/i, '')
  if (id && arxivPattern.test(id)) return { input, arxiv: id, url: 'https://arxiv.org/pdf/' + id }
  return { input, url: url.href }
}

function publicUrl(input) {
  const url = URL.canParse(input) && new URL(input)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('请输入不带凭据或自定义端口的公开 HTTP(S) 地址。')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (ipaddr.isValid(host) && !publicIp(host)) throw new Error('不允许访问本机或内网地址。')
  return url
}

async function download(input, limit = sizeLimit, signal) {
  let url = publicUrl(input)
  const timeout = AbortSignal.timeout(40_000)
  for (let hop = 0; hop < 6; hop++) {
    const response = await fetch(url, {
      dispatcher, redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'user-agent': 'PaperTranslateAgent/0.2 (academic paper translation)' },
    }).catch(error => { throw new Error('无法访问 ' + url.hostname + '：' + (error.cause?.message || error.message)) })
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      await response.body?.cancel()
      url = publicUrl(new URL(response.headers.get('location'), url).href)
      continue
    }
    if (!response.ok || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel()
      throw new Error(`下载失败或文件超限（HTTP ${response.status}）。`)
    }
    const chunks = []
    let size = 0
    for await (const chunk of response.body ?? []) {
      size += chunk.length
      if (size > limit) throw new Error('下载超出了大小上限。')
      chunks.push(chunk)
    }
    return { url: url.href, bytes: Buffer.concat(chunks), type: response.headers.get('content-type') ?? '' }
  }
  throw new Error('下载重定向次数过多。')
}

function archivePath(name) {
  const trimmed = name.replace(/^(?:\.\/)+/, '').replace(/\/$/, '')
  if (!trimmed || trimmed === '.') return null
  const parts = trimmed.split('/')
  if (parts.some(part => !part || part === '..' || part === '.') ||
      /[\\:\x00-\x1f]/.test(trimmed)) throw new Error('归档包含不可用的路径。')
  if (parts.some(part => part.startsWith('.'))) return null
  return trimmed
}

export async function unpack(bytes, directory, formatHint = 'source') {
  let total = 0
  let count = 0
  const accepted = new Set()
  function allow(name, size) {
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
      const destination = within(directory, archivePath(name))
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
      let invalid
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

async function stagedArchive(cwd, directory, bytes, role) {
  const staging = join(cwd, 'inputs', randomUUID())
  await mkdir(staging)
  try {
    await unpack(bytes, staging, role)
    const files = await listFiles(staging, '.')
    if (!files.some(file => /\.(tex|sty|cls)$/i.test(file))) throw new Error('归档未发现 TeX 源件。')
    await rename(staging, directory)
    return files
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function acquireSource(cwd, id, signal) {
  const directory = join(cwd, 'inputs/source')
  let origin = 'https://arxiv.org/src/' + id
  if (!(await readdir(directory)).length) {
    const result = await download(origin, sizeLimit, signal)
    origin = result.url
    await stagedArchive(cwd, directory, result.bytes, 'source')
  }
  return { url: origin, files: await listFiles(cwd, 'inputs/source') }
}

export async function acquirePdf(cwd, input, signal) {
  const folder = join(cwd, 'inputs/pdf')
  const file = join(folder, 'original.pdf')
  const result = await download(input, sizeLimit, signal)
  if (!result.bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
    throw new Error('当前地址没有直接返回 PDF。请使用 PDF 下载链接。')
  }
  await writeFile(file, result.bytes)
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
    if (error.code === 'ENOENT') throw new Error('PDF 已保存。提取文本和坐标需要安装 Poppler（pdfinfo、pdftotext 和 pdftohtml）。')
    throw new Error('PDF 已保存，但 Poppler 无法提取版面。')
  }
  const text = await readFile(join(folder, 'text.txt'), 'utf8')
  if (!text.trim()) throw new Error('PDF 似乎是扫描版。当前框架没有 OCR。')
  return { url: result.url, metadata: metadata.slice(0, 5000), files: await listFiles(cwd, 'inputs/pdf') }
}

export async function inspectPage(url, signal) {
  const page = await download(url, 2 * 1024 * 1024, signal)
  if (!/^(text\/html|application\/xhtml\+xml)/i.test(page.type)) throw new Error('网址未返回 HTML。')
  const document = domino.createDocument(page.bytes.toString('utf8'))
  for (const node of document.querySelectorAll('script,style,nav,footer')) node.remove()
  const links = Array.from(document.querySelectorAll('a[href]')).map(node => {
    const target = node.getAttribute('href')
    return URL.canParse(target, page.url)
      ? { label: node.textContent.trim().slice(0, 120), url: new URL(target, page.url).href }
      : null
  }).filter(item => item && /template|format|latex|\.zip|\.tar|\.tex|\.sty|\.cls/i.test(item.label + ' ' + item.url)).slice(0, 30)
  return { url: page.url, title: document.title, text: document.body.textContent.replace(/\s+/g, ' ').slice(0, 7500), links }
}

export async function findVenue(title, signal) {
  const endpoint = new URL('https://api.crossref.org/works')
  endpoint.searchParams.set('query.bibliographic', title)
  endpoint.searchParams.set('rows', '5')
  const result = await download(endpoint.href, 1024 * 1024, signal)
  const { message } = JSON.parse(result.bytes.toString('utf8'))
  return (message?.items ?? []).map(work => ({
    title: work.title?.[0], venue: work.event?.name || work['container-title']?.[0],
    year: work.published?.['date-parts']?.[0]?.[0], publisher: work.publisher,
    doi: work.DOI, url: work.URL,
  }))
}

export async function acquireTemplate(cwd, input, signal) {
  const result = await download(input, sizeLimit, signal)
  const directory = join(cwd, 'inputs/template')
  const files = await stagedArchive(cwd, directory, result.bytes, 'template')
  return { url: result.url, files: files.map(file => 'inputs/template/' + file) }
}

export async function prepareTex(cwd, kind) {
  const source = await insideExisting(cwd, 'inputs/' + kind)
  const target = await insideExisting(cwd, 'output/tex')
  if (!(await readdir(source)).length) throw new Error('尚未获取可用源码。')
  if ((await readdir(target)).length) throw new Error('TeX 工作副本已经存在。')
  const staging = join(cwd, 'output', randomUUID())
  try {
    await cp(source, staging, { recursive: true, errorOnExist: true, force: false })
    await rename(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return listFiles(cwd, 'output/tex')
}

export async function compileTex(cwd, main, signal) {
  const image = process.env.PAPER_AGENT_TEX_IMAGE
  if (!image) throw new Error('尚未配置 PAPER_AGENT_TEX_IMAGE。请交付 TeX 源件供审核。')
  const tree = await insideExisting(cwd, 'output/tex')
  const entry = await insideExisting(tree, main)
  const name = basename(entry)
  if (!/^[\p{L}\d_. -]+\.tex$/iu.test(name) || name.startsWith('-')) throw new Error('入口文件必须是普通 .tex 文件。')
  const container = 'paper-tex-' + randomUUID()
  const args = [
    'run', '--rm', '--pull=never', '--name', container,
    '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '1g', '--pids-limit', '128', '--read-only', '--tmpfs', '/tmp:size=256m',
    '--mount', `type=bind,src=${tree},target=/work`,
    '-e', 'HOME=/tmp', '-w', '/work/' + relative(tree, dirname(entry)), '--entrypoint', 'latexmk',
    image, '-norc', '-g', '-xelatex', '-latexoption=-no-shell-escape', '-interaction=nonstopmode',
    '-halt-on-error', '-jobname=paper-translated', './' + name,
  ]
  const { stdout, stderr } = await exec('docker', args, { timeout: 120_000, maxBuffer: 2 * 1024 * 1024, signal }).catch(async error => {
    await exec('docker', ['rm', '-f', container], { timeout: 10_000 }).catch(() => {})
    throw new Error('TeX 编译失败。' + (error.stderr || error.stdout || error.message).slice(-1600))
  })
  const pdf = await insideExisting(tree, relative(tree, join(dirname(entry), 'paper-translated.pdf')))
  if (!(await readFile(pdf)).subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('编译没有生成有效 PDF。')
  await cp(pdf, join(cwd, 'output', 'paper-translated.pdf'))
  return { pdf: 'output/paper-translated.pdf', log: (stdout + stderr).slice(-1300) }
}
