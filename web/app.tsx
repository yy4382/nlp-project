import { useRef, useState, useSyncExternalStore, type SubmitEventHandler } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import ArrowRightRegular from '@mingcute/react/core-regular/arrow-right'
import DownRegular from '@mingcute/react/core-regular/down'
import FileRegular from '@mingcute/react/core-regular/file'
import FolderRegular from '@mingcute/react/core-regular/folder'
import type { JobDetail } from '../src/contracts.ts'
import { api } from './api.ts'
import Add from '@mingcute/react/core-regular/add'
import Fullscreen from '@mingcute/react/core-regular/fullscreen'
import { Workflow } from './components/workflow.tsx'
import { JobDetailView, JobList } from './components/jobs.tsx'
import { Popover } from '@base-ui/react/popover'
import { Button } from './components/ui/button.tsx'
import { Input } from './components/ui/input.tsx'

const workspaceKey = ['workspace']
const jobRefreshMs = 2000

function subscribeLocation(update: () => void) {
  window.addEventListener('hashchange', update)
  return () => window.removeEventListener('hashchange', update)
}
function select(id: string) { window.location.hash = id }

export function App() {
  const client = useQueryClient()
  // Workspace initialization can restore the browser's saved directory on the server.
  const workspaceQuery = useQuery({ queryKey: workspaceKey, queryFn: api.workspace })
  const workspace = workspaceQuery.data?.workspace
  const [pickerOpen, setPickerOpen] = useState(false)
  const chosen = useSyncExternalStore(subscribeLocation, () => window.location.hash.slice(1))
  const [screenError, setScreenError] = useState('')
  const workspaceInput = useRef<HTMLInputElement>(null)
  const jobs = useQuery({
    queryKey: ['jobs', workspace],
    queryFn: ({ signal }) => api.jobs(signal),
    enabled: Boolean(workspace),
    refetchInterval: jobRefreshMs,
  })
  const selected = chosen === 'new' ? null : chosen || jobs.data?.[0]?.id || null
  const detail = useQuery({
    queryKey: ['job', workspace, selected],
    queryFn: ({ signal }) => selected ? api.job(selected, signal) : undefined,
    enabled: Boolean(workspace && selected),
    refetchInterval: query => query.state.data?.status === 'running' ? jobRefreshMs : false,
  })
  const save = useMutation({
    mutationFn: (path: string | null) => api.selectWorkspace(path),
    onSuccess(next, path) {
      select('new')
      client.setQueryData(workspaceKey, next)
      void client.invalidateQueries({ queryKey: ['jobs'] })
      setPickerOpen(path === null)
      if (path === null) workspaceInput.current?.focus()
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
      stop.reset()
      const queryKey = ['job', workspace, job.id]
      client.setQueryData<JobDetail>(queryKey, current => current && {
        ...current, ...job, progress: job.progress, error: undefined, finishedAt: undefined,
      })
      void client.invalidateQueries({ queryKey })
      void client.invalidateQueries({ queryKey: ['jobs', workspace] })
    },
  })
  const stop = useMutation({
    mutationFn: api.stopJob,
    onSuccess(_result, id) {
      void client.invalidateQueries({ queryKey: ['job', workspace, id] })
      void client.invalidateQueries({ queryKey: ['jobs', workspace] })
    },
  })
  const download = useMutation({ mutationFn: ({ id, path }: { id: string; path: string }) => api.download(id, path) })
  const error = save.error ?? create.error ?? continuation.error ?? stop.error ?? download.error ?? workspaceQuery.error ??
    (workspace && jobs.error) ?? (workspace && selected && detail.error)
  const changingWorkspace = save.isPending || create.isPending || continuation.isPending || stop.isPending || workspaceQuery.isPending

  function saveWorkspace(path: string | null) {
    create.reset()
    continuation.reset()
    stop.reset()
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

  return <div className="studio">
    <aside className="sidebar">
      <Button className="new-task" onClick={() => select('new')}><Add size={17} />New task</Button>
      <JobList jobs={jobs.data ?? []} selected={selected} select={select} loading={Boolean(workspace && jobs.isPending)} />
    </aside>
    <div className="surface">
    <header className="bar">
      <div className="bar-inner">
        <a className="brand" href="/" aria-label="Paper Studio 首页"><FileRegular size={22} aria-hidden="true" />Paper Studio</a>
        <Popover.Root open={pickerOpen} onOpenChange={setPickerOpen}>
          <Popover.Trigger className="workspace-trigger" title={workspace ?? '选择工作目录'}>
            <FolderRegular size={16} aria-hidden="true" />
            <span>{workspace ? workspace.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace : '选择工作目录'}</span>
            <DownRegular size={14} aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner align="end" sideOffset={8} className="picker-position">
              <Popover.Popup className="workspace-picker">
                <Popover.Title>工作目录</Popover.Title>
                {workspace && <p id="active-workspace" className="path">{workspace}</p>}
                <form id="workspace-form" onSubmit={handleWorkspace}>
                  <label htmlFor="workspace-path">目录路径</label>
                  <Input ref={workspaceInput} id="workspace-path" name="workspace" placeholder={workspaceQuery.data?.current} spellCheck={false} />
                  <div className="workspace-actions">
                    <Button id="current-workspace" variant="ghost" type="button" disabled={changingWorkspace} onClick={() => saveWorkspace('')}>使用当前目录</Button>
                    {workspace && <Button id="clear-workspace" variant="ghost" type="button" disabled={changingWorkspace} onClick={() => saveWorkspace(null)}>取消选择</Button>}
                    <Button type="submit" disabled={changingWorkspace}>保存</Button>
                  </div>
                  {save.error && <p className="notice" role="alert">{save.error.message}</p>}
                </form>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        {document.fullscreenEnabled && <button className="fullscreen" aria-label="切换全屏" title="切换全屏" onClick={async () => {
          try {
            if (document.fullscreenElement) await document.exitFullscreen()
            else await document.documentElement.requestFullscreen()
            setScreenError('')
          } catch { setScreenError('浏览器未能切换全屏。') }
        }}><Fullscreen size={18} /></button>}
      </div>
    </header>
    <main>
      {error && !(pickerOpen && error === save.error) && <p className="notice" role="alert">{error.message}</p>}
      {screenError && <p role="alert" className="notice">{screenError}</p>}
      {!selected ? <section className="composer" aria-labelledby="create-title">
        <h1 id="create-title">新建翻译任务</h1>
        <form id="task-form" onSubmit={handleCreate}>
          <label htmlFor="source">论文链接或 arXiv ID</label>
          <div className="source-line">
            <Input id="source" name="source" placeholder="例如 1706.03762" spellCheck={false} required />
            {workspace || workspaceQuery.isPending
              ? <Button id="create-job" type="submit" disabled={changingWorkspace}>开始翻译 <ArrowRightRegular aria-hidden="true" /></Button>
              : <Button type="button" onClick={() => setPickerOpen(true)}>选择工作目录</Button>}
          </div>
          <div className="options">
            <details className="optional">
              <summary>会议模板</summary>
              <label htmlFor="template">官方模板或会议页面</label>
              <Input id="template" name="template" type="url" placeholder="https://…" />
            </details>
            <span>译为简体中文</span>
          </div>
          {workspaceQuery.data?.pdfCompilerConfigured === false && <p className="compiler-note">未检测到 TeX 编译环境，可交付 TeX 源码。</p>}
        </form>
        <Workflow />
      </section> : detail.data ? <JobDetailView key={detail.data.id} job={detail.data}
        continueJob={(id, prompt, onSuccess) => continuation.mutate({ id, prompt }, { onSuccess })}
        continuing={continuation.isPending} stopJob={id => stop.mutate(id)}
        stopping={stop.variables === detail.data.id && (stop.isPending || stop.isSuccess)}
        download={(id, path) => download.mutate({ id, path })} /> : <p className="empty">{detail.isError ? '无法打开此任务。' : '正在加载任务…'}</p>}
    </main></div>
  </div>
}
