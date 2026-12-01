import { Dialog } from '@base-ui/react/dialog'
import { Tabs } from '@base-ui/react/tabs'
import AlertRegular from '@mingcute/react/core-regular/alert'
import CheckRegular from '@mingcute/react/core-regular/check'
import DotRegular from '@mingcute/react/core-regular/dot'
import DownloadRegular from '@mingcute/react/core-regular/download'
import FileRegular from '@mingcute/react/core-regular/file'
import LoadingRegular from '@mingcute/react/core-regular/loading'
import SendPlaneRegular from '@mingcute/react/core-regular/send-plane'
import { lazy, Suspense, useMemo, useState } from 'react'
import { glossaryPath, type Job, type JobDetail, type ActivityEntry, type JobUsage } from '../../src/contracts.ts'
import Book from '@mingcute/react/core-regular/book-open-text'
import { glossaryEntries, glossaryPitfalls } from '../lib/glossary.ts'
import { Workflow } from './workflow.tsx'
import { Badge } from './ui/badge.tsx'
import { Button } from './ui/button.tsx'

const statusLabels: Record<Job['status'], string> = {
  running: '运行中',
  completed: '已生成 PDF',
  review: '待排版验收',
  failed: '失败',
  interrupted: '已中断',
}
const toolLabels: Record<string, string | undefined> = {
  set_paper_title: '记录论文标题',
  fetch_arxiv_source: '获取 arXiv TeX 源码',
  fetch_original_pdf: '下载原文 PDF',
  extract_paper_pdf: '提取 PDF 文本和坐标',
  find_publication_venue: '查询发表会议',
  inspect_public_page: '查证来源或会议页面',
  fetch_venue_template: '获取会议 TeX 模板',
  prepare_tex_workspace: '创建 TeX 工作副本',
  search_terminology: '搜索专业术语',
  translate_with_subagent: '翻译论文',
  spawn_subagent: '启动子 Agent',
  send_subagent_message: '向子 Agent 发送消息',
  publish_pdf: '交付译文 PDF',
  latexmk: '运行 latexmk',
  xelatex: '运行 XeLaTeX',
  compile_translated_tex: '编译中文 PDF',
  ls: '列出任务文件',
  read: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  list_workspace_files: '列出任务文件',
  read_workspace_file: '读取文件',
  write_workspace_file: '写入文件',
}

function Status({ status }: { status: Job['status'] }) {
  return <Badge variant="outline" className={'state ' + status}>{statusLabels[status]}</Badge>
}

const tokens = new Intl.NumberFormat('zh-CN')
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const yuan = new Intl.NumberFormat('zh-CN', {
  style: 'currency', currency: 'CNY', minimumFractionDigits: 2, maximumFractionDigits: 4,
})

function Usage({ usage }: { usage: JobUsage }) {
  const { input, output, cacheRead, cacheWrite, costCny, searchCostCny } = usage
  return <dl className="job-usage" aria-label="模型用量">
    <div><dt>费用估算</dt><dd>{costCny > 0 && costCny < 0.0001 ? '< ¥0.0001' : yuan.format(costCny)}</dd>{Boolean(searchCostCny) && <small>含术语搜索 {yuan.format(searchCostCny ?? 0)}</small>}</div>
    <div><dt>缓存命中率</dt><dd>{input ? percent.format(cacheRead / input) : '—'}</dd><small>读 {tokens.format(cacheRead)} · 写 {tokens.format(cacheWrite)}</small></div>
    <div><dt>输入 Token</dt><dd>{tokens.format(input)}</dd></div>
    <div><dt>输出 Token</dt><dd>{tokens.format(output)}</dd></div>
  </dl>
}

const PdfCompare = lazy(() => import('./pdf-compare.tsx'))
const MarkdownSummary = lazy(() => import('./markdown-summary.tsx'))

function PdfActions({ job }: { job: JobDetail }) {
  const endpoint = '/api/jobs/' + job.id + '/pdf/'
  const translated = job.finalPdf ? endpoint + 'translated' : undefined
  const draft = !translated && job.draftPdf ? endpoint + 'draft' : undefined
  return <div className="pdf-actions">
    {translated && <a className="pdf-download" href={translated + '?download=1'} download><DownloadRegular size={16} aria-hidden="true" />下载最终 PDF</a>}
    <Dialog.Root>
      <Dialog.Trigger render={<Button variant="outline" />}><FileRegular aria-hidden="true" />{translated ? '对比原文与译文' : draft ? '预览最近编译稿' : '预览原文 PDF'}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="pdf-backdrop" />
        <Dialog.Popup className="pdf-dialog">
          <Suspense fallback={<><Dialog.Title>论文 PDF</Dialog.Title><p>正在加载阅读器…</p></>}>
            <PdfCompare original={draft ? undefined : endpoint + 'original'} translated={translated} draft={draft} />
          </Suspense>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
    {!translated && job.status !== 'running' && <small>尚未生成最终 PDF。</small>}
  </div>
}

// Saved activity has no call IDs. Match tool results to starts with the same role, name and target.
function visibleActivity(entries: ActivityEntry[]) {
  const ended = new Map<string, number>()
  return entries.slice().reverse().filter(entry => {
    const key = JSON.stringify([entry.agent, entry.message, entry.target])
    const count = ended.get(key) ?? 0
    if (entry.kind === 'tool_done' || entry.kind === 'error') ended.set(key, count + 1)
    if (entry.kind !== 'tool' || !count) return true
    ended.set(key, count - 1)
    return false
  })
}

const roleNames: Record<ActivityEntry['agent'], string> = {
  '主 Agent': '协调', '术语子 Agent': '术语', '翻译子 Agent': '翻译', '通用子 Agent': '协作', '系统': '系统',
}

function activityMessage(entry: ActivityEntry) {
  if (entry.kind === 'start') return entry.message === '继续会话' ? '继续处理任务' : '开始处理任务'
  if (entry.kind === 'delegate' && entry.agent === '翻译子 Agent') return entry.message.replace(/ · [^ ]+$/, '')
  return toolLabels[entry.message] ?? entry.message
}

function Activity({ job }: { job: JobDetail }) {
  return job.activity.length ? <ol className="detail-log">
    {visibleActivity(job.activity).map((entry, index) => {
      const active = job.status === 'running' && entry.kind === 'tool'
      const marker = active ? '执行中' : entry.kind === 'tool_done' ? '完成' : entry.kind === 'error' ? '错误' : ''
      const MarkerIcon = active ? LoadingRegular : entry.kind === 'tool_done' ? CheckRegular : entry.kind === 'error' ? AlertRegular : DotRegular
      return <li className={active ? 'active' : entry.kind} key={entry.at + ':' + index}>
        <MarkerIcon className="event-icon" size={16} aria-label={marker || undefined} />
        <div><span>{activityMessage(entry)}</span>
          <small className="event-meta">{roleNames[entry.agent]}{active && ' · 执行中'}</small>
          {entry.target && <code className="tool-target">{entry.target}</code>}
          {entry.detail && entry.kind !== 'delegate' && <small className={entry.kind === 'error' ? 'tool-error' : 'event-meta'}>{entry.detail}</small>}
        </div>
        <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString('en-GB')}</time>
      </li>
    })}
  </ol> : <p className="empty">等待任务启动…</p>
}

interface JobActions {
  download: (id: string, path: string) => void
  continueJob: (id: string, prompt?: string, onSuccess?: () => void) => void
  continuing: boolean
  stopJob: (id: string) => void
  stopping: boolean
}

export function JobDetailView({ job, download, continueJob, continuing, stopJob, stopping }: { job: JobDetail } & JobActions) {
  const [prompt, setPrompt] = useState('')
  const terms = useMemo(() => glossaryEntries(job.glossary ?? ''), [job.glossary])
  const pitfalls = useMemo(() => glossaryPitfalls(job.glossary ?? ''), [job.glossary])
  const [showPitfalls, setShowPitfalls] = useState(false)
  const files = job.artifacts.filter(path => path !== job.finalPdf?.path)
  return <article id="job-detail" aria-label="任务详情">
    <div className="run-meta">任务记录 <code>#{job.id.slice(0, 8)}</code> · {createdDate.format(new Date(job.createdAt))}</div>
    <div className="detail-title"><h1>{job.title ?? job.input}</h1><Status status={job.status} />
      {job.status === 'running' && <Button type="button" variant="outline" disabled={stopping}
        onClick={() => stopJob(job.id)}>{stopping ? '正在停止…' : '停止任务'}</Button>}
      {job.status === 'interrupted' && job.canContinue && <Button type="button" disabled={continuing}
        onClick={() => continueJob(job.id)}>{continuing ? '正在继续…' : '继续任务'}</Button>}
    </div>
    {job.error && <p className="notice">{job.error}</p>}
    <Workflow job={job} />
    {(job.finalPdf || job.draftPdf) && <PdfActions job={job} />}
    {job.usage && <Usage usage={job.usage} />}
    <div className="run-columns"><Tabs.Root className="panel run-data" defaultValue="activity">
      <Tabs.List className="tabs" aria-label="任务详情视图">
        <Tabs.Tab value="activity">进展日志</Tabs.Tab>
        <Tabs.Tab value="summary">任务总结</Tabs.Tab>
        <Tabs.Tab value="files">交付文件</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="activity"><Activity job={job} /></Tabs.Panel>
      <Tabs.Panel value="summary">
        {job.summary ? <Suspense fallback={<p className="empty">正在加载总结…</p>}><MarkdownSummary source={job.summary} /></Suspense> : <p className="empty">暂无总结。</p>}
      </Tabs.Panel>
      <Tabs.Panel value="files">
        <p className="path">{job.cwd}</p>
        {!job.finalPdf && !job.draftPdf && <PdfActions job={job} />}
        {files.length > 0 && <ul className="artifacts">{files.map(path => <li key={path}>
          <button title={path} onClick={() => download(job.id, path)}>
            <span>{path === glossaryPath ? '术语表' : path.replace(/^output\//, '')}</span><DownloadRegular size={16} aria-hidden="true" />
          </button>
        </li>)}</ul>}
      </Tabs.Panel>
    </Tabs.Root>
    <section className="panel glossary">
      <div className="glossary-head"><h2><Book size={17} />论文词表</h2>
        {terms.length > 0 && <span>{terms.length} 条</span>}
        {files.includes(glossaryPath) && <button aria-label="下载完整词表" title="下载完整词表" onClick={() => download(job.id, glossaryPath)}><DownloadRegular size={17} /></button>}
      </div>
      {terms.length ? <div className="term-scroll" tabIndex={0} role="region" aria-label="浏览论文词条">
        <table><thead><tr><th scope="col">原词</th><th scope="col">中文译法</th></tr></thead>
          <tbody>{terms.map(({ term, translation, provisional }, index) => <tr key={index}><td lang="en">{term}</td><td>{translation}{provisional && <small className="provisional">待核验</small>}</td></tr>)}</tbody>
        </table>
      </div> : <p className="empty">{job.glossary ? '未识别到双语词条' : '暂无词条'}</p>}
      {pitfalls && <details className="glossary-pitfalls" onToggle={event => setShowPitfalls(event.currentTarget.open)}>
        <summary>翻译易错点</summary>
        {showPitfalls && <Suspense fallback={<p className="empty">正在加载…</p>}><MarkdownSummary source={pitfalls} /></Suspense>}
      </details>}
      {job.glossaryTruncated && <p className="empty">仅显示预览范围内的词条。</p>}
    </section></div>
    {job.canContinue && <form className="continue-job" onSubmit={event => {
      event.preventDefault()
      if (prompt.trim()) continueJob(job.id, prompt.trim(), () => setPrompt(''))
    }}>
      <label htmlFor="continue-prompt">追加指令</label>
      <div className="prompt-line">
        <textarea id="continue-prompt" name="prompt" rows={2} maxLength={6000} required value={prompt}
          onChange={event => setPrompt(event.target.value)} placeholder="希望下一步做什么？" disabled={continuing || job.status === 'running'} />
        <Button type="submit" disabled={!prompt.trim() || continuing || job.status === 'running'}>发送 <SendPlaneRegular aria-hidden="true" /></Button>
      </div>
    </form>}
  </article>
}

const createdDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function JobList({ jobs, selected, select, loading }: {
  jobs: Job[]; selected: string | null; select: (id: string) => void; loading: boolean
}) {
  return <>
    <div className="section-head"><h2>运行历史</h2><span id="job-count">{jobs.length}</span></div>
    <nav id="jobs" aria-label="翻译任务列表">
      {jobs.map(job => <button key={job.id} type="button" className="job-row" aria-current={selected === job.id ? 'page' : undefined}
        title={job.title ?? job.input} onClick={() => select(job.id)}>
        <span className="job-title">{job.title ?? job.input}</span>
        <span className="row-meta"><time dateTime={job.createdAt}>{createdDate.format(new Date(job.createdAt))}</time><Status status={job.status} /></span>
      </button>)}
      {!jobs.length && <p className="empty">{loading ? '正在加载任务…' : '暂无运行记录'}</p>}
    </nav>
  </>
}
