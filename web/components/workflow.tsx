import Book from '@mingcute/react/core-regular/book-search'
import Document from '@mingcute/react/core-regular/document'
import Layout from '@mingcute/react/core-regular/layout'
import Pencil from '@mingcute/react/core-regular/pencil-2'
import Publish from '@mingcute/react/core-regular/book-up'
import Branch from '@mingcute/react/core-regular/git-branch'
import { stages, stageLabels, type Job } from '../../src/contracts.ts'

const icons = { source: Document, terminology: Book, translation: Pencil, review: Layout, delivery: Publish }

export function Workflow({ job }: { job?: Job }) {
  const progress = job?.progress
  return <section className="workflow panel" aria-label="翻译流程">
    <h2 className="panel-heading"><Branch size={18} />翻译流程</h2>
    <ol className="flow-map">
      {stages.map(stage => {
        const Icon = icons[stage]
        const current = progress?.stage === stage
        const active = current && job?.status === 'running'
        const visited = progress?.visited.includes(stage)
        const state = active ? '进行中' : current ? '最后汇报' : visited ? '已执行' : stage === 'terminology' ? '按需执行' : ''
        return <li key={stage} className={active ? 'live' : visited ? 'visited' : ''} aria-current={active ? 'step' : undefined}>
          <span className="node-icon"><Icon size={21} /></span>
          <strong>{stageLabels[stage]}</strong><small>{state}</small>
        </li>
      })}
    </ol>
    {job && <p className="phase-note" aria-live="polite">{progress?.message ?? (job.status === 'running' ? '等待主 Agent 汇报阶段…' : '此任务没有阶段汇报。')}</p>}
  </section>
}
