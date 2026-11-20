import { Dialog } from '@base-ui/react/dialog'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { glossaryPath, type Job, type JobDetail, type JobUsage } from '../../src/contracts.ts'
import { Badge } from './ui/badge.tsx'
import { Button } from './ui/button.tsx'
import { Card } from './ui/card.tsx'

const statusLabels: Record<Job['status'], string> = {
  running: '运行中',
  completed: '已生成 PDF',
  review: '待排版验收',
  failed: '失败',
  interrupted: '已中断',
}
const toolLabels: Record<string, string | undefined> = {
  fetch_arxiv_source: '获取 arXiv TeX 源码',
  extract_paper_pdf: '提取 PDF 文本和坐标',
  find_publication_venue: '查询发表会议',
  inspect_public_page: '查证来源或会议页面',
  fetch_venue_template: '获取会议 TeX 模板',
  prepare_tex_workspace: '创建 TeX 工作副本',
  search_terminology: '搜索专业术语',
  translate_with_subagent: '委派翻译子 Agent',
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
  const { input, output, cacheRead, cacheWrite, costCny, deepseekCostCny, searchCostCny, usdToCny } = usage
  const priceBasis = [
    deepseekCostCny !== undefined && 'DeepSeek 人民币定价',
    searchCostCny !== undefined && '含术语搜索 ' + yuan.format(searchCostCny),
    usdToCny && `1 USD ≈ ${usdToCny} CNY`,
  ].filter(Boolean).join(' · ')
  return <dl className="job-usage" aria-label="模型用量">
    <div><dt>费用估算</dt><dd>{costCny > 0 && costCny < 0.0001 ? '< ¥0.0001' : yuan.format(costCny)}</dd><small>{priceBasis}</small></div>
    <div><dt>缓存命中率</dt><dd>{input ? percent.format(cacheRead / input) : '—'}</dd><small>读 {tokens.format(cacheRead)} · 写 {tokens.format(cacheWrite)}</small></div>
    <div><dt>输入 Token</dt><dd>{tokens.format(input)}</dd></div>
    <div><dt>输出 Token</dt><dd>{tokens.format(output)}</dd></div>
  </dl>
}

const PdfCompare = lazy(() => import('./pdf-compare.tsx'))
const MarkdownSummary = lazy(() => import('./markdown-summary.tsx'))

function Summary({ source }: { source: string }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>主 Agent 总结</summary>
    {open && <Suspense fallback={<p>正在加载总结…</p>}><MarkdownSummary source={source} /></Suspense>}
  </details>
}

function PdfActions({ job }: { job: JobDetail }) {
  const endpoint = '/api/jobs/' + job.id + '/pdf/'
  const translated = job.finalPdf ? endpoint + 'translated' : undefined
  return <div className="pdf-actions">
    {translated && <a className="pdf-download" href={translated + '?download=1'} download>下载最终 PDF ↓</a>}
    <Dialog.Root>
      <Dialog.Trigger render={<Button variant="outline" />}>{translated ? '对比原文与译文' : '预览原文 PDF'}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="pdf-backdrop" />
        <Dialog.Popup className="pdf-dialog">
          <Suspense fallback={<><Dialog.Title>论文 PDF</Dialog.Title><p>正在加载阅读器…</p></>}>
            <PdfCompare original={endpoint + 'original'} translated={translated} />
          </Suspense>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
    {!translated && job.status !== 'running' && <small>尚未生成最终 PDF。</small>}
  </div>
}

function Activity({ job, download, continueJob, continuing }: { job: JobDetail } &
  Pick<JobPanelProps, 'download' | 'continueJob' | 'continuing'>) {
  const listRef = useRef<HTMLOListElement>(null)
  const count = job.activity.length
  useEffect(() => {
    const list = listRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [count])

  return <>
    <div className="detail-title"><h3>Agent 活动</h3><Status status={job.status} /></div>
    <p className="detail-path">{job.cwd}</p>
    {job.error && <p className="notice">{job.error}</p>}
    {job.usage && <Usage usage={job.usage} />}
    <PdfActions job={job} />
    {job.artifacts.some(path => path !== job.finalPdf?.path) && <div className="artifacts">
      {job.artifacts.filter(path => path !== job.finalPdf?.path).map(path => <Button key={path} className="secondary" variant="outline" onClick={() => download(job.id, path)}>
        ↓ {path === glossaryPath ? '术语表' : path.replace(/^output\//, '')}
      </Button>)}
    </div>}
    {count > 0 ? <ol className="detail-log" ref={listRef}>
      {job.activity.map((entry, index) => <li className={entry.kind === 'error' ? 'error' : undefined} key={entry.at + ':' + index}>
        <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString('en-GB')}</time>
        <b>{entry.agent}</b>
        <span>
          {entry.kind === 'tool_done' && '完成 · '}
          {toolLabels[entry.message] ?? entry.message}
          {entry.target && <code className="tool-target">{entry.target}</code>}
          {entry.detail && <small className="tool-error">{entry.detail}</small>}
        </span>
      </li>)}
    </ol> : <p>等待 Agent 启动。</p>}
    {job.summary && <Summary source={job.summary} />}
    {job.canContinue && <details className="continue-job">
      <summary>继续会话</summary>
      <form onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        const prompt = String(new FormData(form).get('prompt') ?? '').trim()
        if (prompt) continueJob(job.id, prompt, () => form.reset())
      }}>
        <label htmlFor="continue-prompt">给主 Agent 的提示</label>
        <textarea id="continue-prompt" name="prompt" rows={3} maxLength={6000} required
          placeholder="例如，编译现有译稿并检查 PDF。" disabled={continuing || job.status === 'running'} />
        <Button type="submit" disabled={continuing || job.status === 'running'}>发送提示并继续</Button>
      </form>
    </details>}
  </>
}

interface JobPanelProps {
  workspace: string | null | undefined
  jobs: Job[]
  selected: string | null
  detail: JobDetail | undefined
  select: (id: string | null) => void
  download: (id: string, path: string) => void
  continueJob: (id: string, prompt: string, onSuccess: () => void) => void
  continuing: boolean
}

export function JobPanel({ workspace, jobs, selected, detail, select, download, continueJob, continuing }: JobPanelProps) {
  return <Card className="panel queue" role="region" aria-labelledby="tasks-title">
    <div className="panel-head">
      <h2 id="tasks-title">翻译任务</h2>
      <Badge id="job-count" variant="secondary" className="count">{jobs.length}</Badge>
    </div>
    <div id="jobs" className="job-list">
      {jobs.length ? jobs.map(job => <button
        key={job.id}
        type="button"
        className={'job-row' + (selected === job.id ? ' selected' : '')}
        aria-pressed={selected === job.id}
        title={job.input}
        onClick={() => select(selected === job.id ? null : job.id)}
      >
        <span className="job-title">{job.input}</span>
        <Status status={job.status} />
      </button>) : <p className="empty">
        {workspace ? '此工作目录还没有翻译任务。' : '选择工作目录后，这里会显示任务进度和产物。'}
      </p>}
    </div>
    <div id="job-detail" hidden={!detail}>{detail && <Activity key={detail.id} job={detail} download={download} continueJob={continueJob} continuing={continuing} />}</div>
  </Card>
}
