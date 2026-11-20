import { useRef, useState, type SubmitEventHandler } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { JobDetail } from '../src/contracts.ts'
import { api } from './api.ts'
import { JobPanel } from './components/jobs.tsx'
import { Badge } from './components/ui/badge.tsx'
import { Button } from './components/ui/button.tsx'
import { Card } from './components/ui/card.tsx'
import { Input } from './components/ui/input.tsx'

const workspaceKey = ['workspace']
const jobRefreshMs = 2000

export function App() {
  const client = useQueryClient()
  const workspaceQuery = useQuery({ queryKey: workspaceKey, queryFn: ({ signal }) => api.workspace(signal) })
  const workspace = workspaceQuery.data?.workspace
  const [selected, select] = useState<string | null>(null)
  const workspaceInput = useRef<HTMLInputElement>(null)
  const jobs = useQuery({
    queryKey: ['jobs', workspace],
    queryFn: ({ signal }) => api.jobs(signal),
    enabled: Boolean(workspace),
    refetchInterval: jobRefreshMs,
  })
  const detail = useQuery({
    queryKey: ['job', workspace, selected],
    queryFn: ({ signal }) => selected ? api.job(selected, signal) : undefined,
    enabled: Boolean(workspace && selected),
    refetchInterval: query => query.state.data?.status === 'running' ? jobRefreshMs : false,
  })
  const save = useMutation({
    mutationFn: (path: string | null) => api.selectWorkspace(path),
    onSuccess(next, path) {
      select(null)
      client.setQueryData(workspaceKey, next)
      void client.invalidateQueries({ queryKey: ['jobs'] })
      if (workspaceInput.current) {
        workspaceInput.current.value = ''
        if (path === null) workspaceInput.current.focus()
      }
    },
  })
  const create = useMutation({
    mutationFn: api.createJob,
    onSuccess(job) {
      select(job.id)
      void client.invalidateQueries({ queryKey: ['jobs', workspace] })
    },
  })
  const continuation = useMutation({
    mutationFn: api.continueJob,
    onSuccess(job) {
      const queryKey = ['job', workspace, job.id]
      client.setQueryData<JobDetail>(queryKey, current => current && {
        ...current, ...job, error: undefined, finishedAt: undefined,
      })
      void client.invalidateQueries({ queryKey })
      void client.invalidateQueries({ queryKey: ['jobs', workspace] })
    },
  })
  const download = useMutation({ mutationFn: ({ id, path }: { id: string; path: string }) => api.download(id, path) })
  const error = save.error ?? create.error ?? continuation.error ?? download.error ?? workspaceQuery.error ??
    (workspace && jobs.error) ?? (workspace && selected && detail.error)
  const changingWorkspace = save.isPending || create.isPending || continuation.isPending || workspaceQuery.isPending

  function saveWorkspace(path: string | null) {
    create.reset()
    continuation.reset()
    download.reset()
    save.mutate(path)
  }

  const handleWorkspace: SubmitEventHandler<HTMLFormElement> = event => {
    event.preventDefault()
    saveWorkspace(workspaceInput.current?.value ?? '')
  }
  const handleCreate: SubmitEventHandler<HTMLFormElement> = event => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    save.reset()
    create.mutate({
      source: String(data.get('source') ?? ''),
      template: String(data.get('template') ?? '').trim(),
    }, { onSuccess: () => form.reset() })
  }

  return <>
    <header className="bar">
      <div className="bar-inner">
        <a className="brand" href="/" aria-label="Paper Studio 首页"><span className="brand-mark" aria-hidden="true" />Paper Studio</a>
        <div className="bar-end"><span className="live-dot" />本地工作台<span className="separator" /><span>Pi Coding Agent</span></div>
      </div>
    </header>
    <main>
      <div className="intro">
        <div className="breadcrumb">工作台 <span>/</span> 论文翻译</div>
        <h1>论文翻译</h1>
        <p>从论文链接到中文译稿，保留学术排版。</p>
      </div>
      {error && <div id="global-error" className="notice" role="alert">{error.message}</div>}
      <div className="dashboard">
        <div className="main-stack">
          <Card className="panel composer">
            <div className="panel-head"><h2>新建翻译任务</h2></div>
            <form id="task-form" onSubmit={handleCreate}>
              <label htmlFor="source">论文链接或 arXiv ID</label>
              <Input id="source" name="source" placeholder="https://arxiv.org/abs/2401.04088v1" spellCheck={false} required />
              <details className="optional">
                <summary>添加会议模板链接</summary>
                <label htmlFor="template">官方模板或会议页面</label>
                <Input id="template" name="template" type="url" placeholder="https://…" />
              </details>
              <div className="panel-foot">
                <span>
                  目标语言 <strong>简体中文</strong>
                  {workspaceQuery.data?.pdfCompilerConfigured === false && <small className="compiler-note">未检测到 TeX 编译环境，本次可交付 TeX 源码。</small>}
                </span>
                <Button id="create-job" className="primary" type="submit" disabled={!workspace || changingWorkspace}>
                  开始翻译 <span aria-hidden="true">↗</span>
                </Button>
              </div>
            </form>
          </Card>
          <JobPanel workspace={workspace} jobs={workspace ? jobs.data ?? [] : []} selected={selected}
            detail={workspace && selected ? detail.data : undefined} select={select}
            continueJob={(id, prompt, onSuccess) => continuation.mutate({ id, prompt }, { onSuccess })}
            continuing={continuation.isPending}
            download={(id, path) => download.mutate({ id, path })} />
        </div>
        <aside className="side-stack">
          <Card className="panel side-panel">
            <div className="panel-head">
              <div className="square folder" aria-hidden="true" /><h2>工作目录</h2>
              <Badge id="workspace-state" variant="outline" className={'workspace-state' + (workspace ? ' ready' : '')}>
                {workspace ? '已设置' : '未设置'}
              </Badge>
            </div>
            <div className="side-body">
              <p>保存时会创建不存在的目录。每个任务会在其中创建独立的子文件夹。</p>
              <p className="path" id="active-workspace" hidden={!workspace}>{workspace}</p>
              <form id="workspace-form" onSubmit={handleWorkspace}>
                <label htmlFor="workspace-path">目录路径</label>
                <Input ref={workspaceInput} id="workspace-path" name="workspace" placeholder={workspaceQuery.data?.current ?? '/path/to/workspace'} spellCheck={false} />
                <div className="workspace-actions">
                  <Button id="current-workspace" variant="outline" className="secondary" type="button" title={workspaceQuery.data?.current} disabled={changingWorkspace} onClick={() => saveWorkspace('')}>使用当前目录</Button>
                  <Button variant="outline" className="secondary" type="submit" disabled={changingWorkspace}>保存</Button>
                  <Button id="clear-workspace" variant="outline" className="secondary" type="button" hidden={!workspace} disabled={changingWorkspace} onClick={() => saveWorkspace(null)}>取消选择</Button>
                </div>
              </form>
            </div>
          </Card>
          <Card className="panel side-panel agents">
            <div className="panel-head"><div className="square circuit" aria-hidden="true" /><h2>Agent 分工</h2></div>
            <div className="agent-grid">
              <div className="agent-row"><span className="agent-icon">A</span><div><h3>主 Agent</h3><p>发现来源，选择排版路线并编译</p></div></div>
              <div className="agent-row"><span className="agent-icon child">B</span><div><h3>翻译子 Agent</h3><p>独立 Pi 会话，翻译指定文件或片段</p></div></div>
            </div>
          </Card>
        </aside>
      </div>
    </main>
    <footer><span>Paper Studio</span><span>论文翻译 · 课程项目</span></footer>
  </>
}
