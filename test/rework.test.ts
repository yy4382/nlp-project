import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { ReworkGuard } from '../src/rework.ts'

const cwd = resolve('paper-job')
const path = 'output/tex/main.tex'

test('repeated reads, unchanged builds and changing progress text cannot keep a loop alive', () => {
  const guard = new ReworkGuard(cwd)
  for (let index = 0; index < 8; index++) {
    if (index % 2 === 0) {
      guard.observe('read', { path: index ? resolve(cwd, path) : path }, 'same TeX', false)
    } else {
      guard.observe('latexmk', { args: ['-xelatex', 'main.tex'] }, JSON.stringify({
        pdf: 'output/tex/main.pdf', pages: 14, reused: index > 1,
        log: `Output written on main.xdv (14 pages, ${1000 + index} bytes).`,
      }), false)
    }
    guard.observe('report_progress', { stage: 'review', message: `第 ${index} 次进度` }, '已记录', false)
    const reason = guard.beforeRequest()
    if (index < 7) assert.equal(reason, undefined)
    else assert.match(reason ?? '', /连续 6 轮重复操作.*read output\/tex\/main\.tex.*latexmk/)
  }
})

test('new edits and new tool results permit long but progressing work', () => {
  const guard = new ReworkGuard(cwd)
  for (let index = 0; index < 140; index++) {
    guard.observe('read', { path, offset: 20 }, 'unchanged part', false)
    guard.observe('edit', { path, edits: [{ oldText: `draft ${index}`, newText: `draft ${index + 1}` }] }, 'edited', false)
    assert.equal(guard.beforeRequest(), undefined)
  }
  for (let index = 0; index < 10; index++) {
    guard.observe('read', { path, offset: 1 }, `section changed to ${index}`, false)
    assert.equal(guard.beforeRequest(), undefined)
  }
})

test('repeated failed repairs and edits that toggle between two versions are detected', () => {
  for (const failed of [false, true]) {
    const guard = new ReworkGuard(cwd)
    for (let index = 0; index < 8; index++) {
      guard.observe('edit', { path, edits: [{ oldText: String(index % 2), newText: String(1 - index % 2) }] },
        failed ? 'target not found' : `surrounding context ${index}`, failed)
      const reason = guard.beforeRequest()
      if (index < 7) assert.equal(reason, undefined)
      else assert.match(reason ?? '', /连续 6 轮重复操作.*edit output\/tex\/main\.tex/)
    }
  }
})
