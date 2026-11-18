import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import domino from '@mixmark-io/domino'
import MarkdownIt from 'markdown-it'
import Turndown from 'turndown'
import { gfm } from 'turndown-plugin-gfm'

const markdown = new MarkdownIt()
const turndown = new Turndown({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
turndown.use(gfm)
turndown.addRule('equations', {
  filter: 'math',
  replacement(_content, node) {
    const tex = node.getAttribute('alttext') ||
      node.querySelector('annotation[encoding="application/x-tex"]')?.textContent
    if (!tex) return node.textContent
    return node.getAttribute('display') === 'block' ? '\n\n$$\n' + tex + '\n$$\n\n' : '$' + tex + '$'
  },
})

const arxivId = /^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v[1-9]\d*)?$/i

function parseUrl(input, base) {
  return URL.canParse(input, base) ? new URL(input, base) : null
}

export function arxivHtml(input) {
  if (arxivId.test(input)) return 'https://arxiv.org/html/' + input
  const url = parseUrl(input)
  if (!url || !['arxiv.org', 'www.arxiv.org', 'export.arxiv.org'].includes(url.hostname)) return null
  const id = url.pathname.match(/^\/(?:abs|pdf|html)\/(.+?)\/?$/)?.[1].replace(/\.pdf$/i, '')
  return id && arxivId.test(id) ? 'https://arxiv.org/html/' + id : null
}

async function loadSource(input) {
  const arxiv = arxivHtml(input)
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input) || arxiv) {
    const url = new URL(arxiv || input)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('请输入公开的 HTTP(S) 链接或本地文件路径。')
    }
    const response = await fetch(url, {
      headers: { Accept: 'text/html, application/xhtml+xml' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok || !/^(text\/html|application\/xhtml\+xml)\b/i.test(response.headers.get('content-type') ?? '')) {
      throw new Error(`未获取 HTML 全文（HTTP ${response.status}）。可以传入本地 HTML 或 Markdown。`)
    }
    return { html: await response.text(), source: response.url, arxiv: Boolean(arxiv) }
  }

  const extension = extname(input).toLowerCase()
  if (!['.html', '.htm', '.md', '.markdown'].includes(extension)) {
    throw new Error('本地输入需要是 HTML 或 Markdown 文件。')
  }
  const content = await readFile(input, 'utf8')
  return { html: extension.startsWith('.ht') ? content : markdown.render(content), source: input }
}

const skipText = 'pre, code, math, svg, .ltx_cite, .ltx_bibliography, [role="doc-bibliography"], [role="doc-biblioref"], .ltx_tag, .ltx_authors'
const immutable = /(?:\$\$[\s\S]+?\$\$|\$[^$\n]+?\$|\[(?:\d+[\s,;–-]*)+\])/g
const languageText = /\p{L}/u
const removable = 'script, style, noscript, template, iframe, object, embed, applet, meta, link, base, form, nav, footer, button, input, svg, [hidden]'
const safeAttributes = new Set(['href', 'src', 'alt', 'title', 'rowspan', 'colspan', 'align', 'alttext', 'display', 'encoding'])

function clean(root, source) {
  const base = parseUrl(source)
  for (const node of root.querySelectorAll(removable)) node.remove()
  for (const node of root.querySelectorAll('[href], [src]')) {
    for (const attr of ['href', 'src']) {
      const value = node.getAttribute(attr)
      if (!value || value.startsWith('#')) continue
      const url = parseUrl(value, base ?? 'https://local.invalid/')
      if (!url || !['https:', 'http:', 'mailto:'].includes(url.protocol)) node.removeAttribute(attr)
      else if (base) node.setAttribute(attr, url.href)
    }
  }
  for (const table of root.querySelectorAll('table.ltx_equation, table.ltx_equationgroup')) {
    if (!root.contains(table) || !table.querySelector('math[display="block"]')) continue
    const equation = root.ownerDocument.createElement('div')
    for (const element of table.querySelectorAll('math[display="block"], .ltx_tag')) {
      const line = root.ownerDocument.createElement('p')
      line.appendChild(element.cloneNode(true))
      equation.appendChild(line)
    }
    table.parentNode.replaceChild(equation, table)
  }
}

function index(root) {
  const segments = []
  let heading = ''
  function walk(node) {
    if (node.nodeType === 1) {
      if (node.matches(skipText)) return
      if (/^H[1-6]$/.test(node.tagName)) heading = node.textContent.trim().slice(0, 250)
    }
    if (node.nodeType === 3) {
      const parts = node.data.split(new RegExp(`(${immutable.source})`))
      const indexed = parts.flatMap((part, position) => {
        if (position % 2) return [part]
        return part.match(/[\s\S]{1,900}(?:\s+(?=\S)|$)|[\s\S]{1,900}/g)?.map(piece => {
          const original = piece.trim()
          if (!languageText.test(original)) return piece
          const segment = { id: segments.length + 1, heading, original, text: original }
          segments.push(segment)
          return { segment, leading: piece.match(/^\s*/)[0], trailing: piece.match(/\s*$/)[0] }
        }) ?? []
      })
      return () => {
        node.data = indexed.map(piece => typeof piece === 'string'
          ? piece
          : piece.leading + piece.segment.text + piece.trailing).join('')
      }
    }
    const restore = Array.from(node.childNodes, walk).filter(Boolean)
    return () => restore.forEach(apply => apply())
  }
  return { segments, restore: walk(root) }
}

export async function prepareDocument(input, selector) {
  const { html, source, arxiv } = await loadSource(input)
  const document = domino.createDocument(html)
  const root = selector ? document.querySelector(selector)
    : document.querySelector(arxiv ? 'article.ltx_document, article' : 'article') ||
      (!arxiv && (document.querySelector('main, [role="main"]') || document.body))
  if (!root) throw new Error('找不到论文正文。请检查 URL、--selector 或使用本地 HTML。')
  clean(root, source)
  const { segments, restore } = index(root)
  if (!segments.length) throw new Error('正文没有可翻译的文字。')
  return {
    source,
    segments,
    render() {
      restore()
      // Tables without a header can be emitted as HTML by the GFM converter.
      // Strip attributes from that fallback while keeping math metadata for the equation rule.
      for (const node of root.querySelectorAll('table, table *')) {
        for (const attr of Array.from(node.attributes)) {
          if (!safeAttributes.has(attr.name)) node.removeAttribute(attr.name)
        }
      }
      return turndown.turndown(root) + '\n'
    },
  }
}
