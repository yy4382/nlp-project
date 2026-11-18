const $ = id => document.getElementById(id)
const urlToken = location.hash.slice(1)
if (urlToken) {
  sessionStorage.setItem('paper-studio-session', urlToken)
  history.replaceState(null, '', location.pathname)
}
const token = sessionStorage.getItem('paper-studio-session')
const labels = { running: '运行中', completed: '已生成 PDF', review: '待排版验收', failed: '失败', interrupted: '已中断' }
const tools = {
  fetch_arxiv_source: '获取 arXiv TeX 源码',
  extract_paper_pdf: '提取 PDF 文本和坐标',
  find_publication_venue: '查询发表会议',
  inspect_public_page: '查证来源或会议页面',
  fetch_venue_template: '获取会议 TeX 模板',
  prepare_tex_workspace: '创建 TeX 工作副本',
  translate_with_subagent: '委派翻译子 Agent',
  compile_translated_tex: '编译中文 PDF',
  list_workspace_files: '列出任务文件',
  read_workspace_file: '读取文件',
  write_workspace_file: '写入文件',
}
let workspace
let workspaceRevision = 0
let selected
let submitting = false
let renderedJobs
let renderedDetail
let refreshing = false

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function showError(error) {
  $('global-error').textContent = error?.message ?? ''
  $('global-error').hidden = !error
}

async function api(path, data, raw = false) {
  const response = await fetch(path, {
    method: data ? 'POST' : 'GET',
    headers: { 'x-paper-session': token ?? '', ...(data && { 'Content-Type': 'application/json' }) },
    ...(data && { body: JSON.stringify(data) }),
  })
  if (!response.ok) throw new Error((await response.json()).error)
  return raw ? response.blob() : response.json()
}

function setWorkspace(data) {
  const changed = workspace !== data.workspace
  workspace = data.workspace
  if (changed) {
    workspaceRevision++
    selected = undefined
    renderedJobs = renderedDetail = undefined
    showJobs([])
    showDetail(null)
  }
  $('workspace-state').textContent = workspace ? '已设置' : '未设置'
  $('workspace-state').classList.toggle('ready', Boolean(workspace))
  $('active-workspace').hidden = !workspace
  $('active-workspace').textContent = workspace ?? ''
  $('workspace-path').placeholder = data.current
  $('current-workspace').title = data.current
  $('clear-workspace').hidden = !workspace
  $('create-job').disabled = !workspace || submitting
}

function showJobs(jobs) {
  const signature = JSON.stringify([selected, jobs.map(({ id, input, status }) => [id, input, status])])
  if (signature === renderedJobs) return
  renderedJobs = signature
  $('job-count').textContent = jobs.length
  if (!jobs.length) {
    const message = workspace ? '此工作目录还没有翻译任务。' : '选择工作目录后，这里会显示任务进度和产物。'
    $('jobs').replaceChildren(element('p', 'empty', message))
    return
  }
  $('jobs').replaceChildren(...jobs.map(job => {
    const button = element('button', 'job-row' + (selected === job.id ? ' selected' : ''))
    button.type = 'button'
    button.title = job.input
    button.setAttribute('aria-pressed', String(selected === job.id))
    button.append(element('span', 'job-title', job.input), element('span', 'state ' + job.status, labels[job.status] ?? job.status))
    button.addEventListener('click', async () => {
      selected = selected === job.id ? undefined : job.id
      showJobs(jobs)
      await refresh()
    })
    return button
  }))
}

async function getArtifact(job, file) {
  const data = await api('/api/jobs/' + job.id + '/artifact?path=' + encodeURIComponent(file), undefined, true)
  const location = URL.createObjectURL(data)
  const link = element('a')
  link.href = location
  link.download = file.split('/').at(-1)
  link.click()
  setTimeout(() => URL.revokeObjectURL(location), 10_000)
}

function showDetail(job) {
  const target = $('job-detail')
  target.hidden = !job
  const signature = JSON.stringify(job)
  if (!job || signature === renderedDetail) return
  renderedDetail = signature
  const head = element('div', 'detail-title')
  head.append(element('h3', '', 'Agent 活动'), element('span', 'state ' + job.status, labels[job.status] ?? job.status))
  const log = element('ol', 'detail-log')
  for (const entry of job.activity) {
    const item = element('li', entry.kind === 'error' ? 'error' : '')
    const date = element('time', '', new Date(entry.at).toLocaleTimeString('en-GB'))
    date.dateTime = entry.at
    const description = (entry.kind === 'tool_done' ? '完成 · ' : '') + (tools[entry.message] ?? entry.message)
    item.append(date, element('b', '', entry.agent), element('span', '', description))
    log.append(item)
  }
  const nodes = [head, element('p', 'detail-path', job.cwd)]
  if (job.error) nodes.push(element('p', 'notice', job.error))
  if (job.artifacts.length) {
    const files = element('div', 'artifacts')
    for (const file of job.artifacts) {
      const button = element('button', 'secondary', '↓ ' + file.replace(/^output\//, ''))
      button.addEventListener('click', () => getArtifact(job, file).catch(showError))
      files.append(button)
    }
    nodes.push(files)
  }
  nodes.push(job.activity.length ? log : element('p', '', '等待 Agent 启动。'))
  if (job.summary) {
    const summary = element('details')
    summary.append(element('summary', '', '主 Agent 总结'), element('p', '', job.summary))
    nodes.push(summary)
  }
  target.replaceChildren(...nodes)
  log.scrollTop = log.scrollHeight
}

async function refresh() {
  if (!workspace || refreshing) return
  refreshing = true
  const revision = workspaceRevision
  try {
    const list = await api('/api/jobs')
    if (revision !== workspaceRevision) return
    showJobs(list)
    const id = selected
    const detail = id ? await api('/api/jobs/' + id) : null
    if (id === selected && revision === workspaceRevision) showDetail(detail)
  } catch (error) {
    if (revision === workspaceRevision) showError(error)
  } finally {
    refreshing = false
  }
}

async function saveWorkspace(path) {
  showError(null)
  const buttons = $('workspace-form').querySelectorAll('button')
  for (const button of buttons) button.disabled = true
  try {
    setWorkspace(await api('/api/workspace', { path }))
    $('workspace-path').value = ''
    if (path === null) $('workspace-path').focus()
  } finally {
    for (const button of buttons) button.disabled = false
  }
  await refresh()
}

$('current-workspace').addEventListener('click', () => saveWorkspace('').catch(showError))
$('clear-workspace').addEventListener('click', () => saveWorkspace(null).catch(showError))
$('workspace-form').addEventListener('submit', event => {
  event.preventDefault()
  saveWorkspace($('workspace-path').value).catch(showError)
})
$('task-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (submitting) return
  showError(null)
  submitting = true
  const revision = workspaceRevision
  $('create-job').disabled = true
  try {
    const job = await api('/api/jobs', { source: $('source').value, template: $('template').value.trim() })
    $('task-form').reset()
    if (revision === workspaceRevision) {
      selected = job.id
      await refresh()
    }
  } catch (error) {
    showError(error)
  } finally {
    submitting = false
    $('create-job').disabled = !workspace
  }
})

try {
  setWorkspace(await api('/api/workspace'))
  await refresh()
  setInterval(refresh, 2000)
} catch (error) {
  showError(error)
}
