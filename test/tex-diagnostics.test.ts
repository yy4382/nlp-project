import assert from 'node:assert/strict'
import test from 'node:test'
import { texDiagnostics, texErrorHint } from '../src/tex-diagnostics.ts'

test('TeX diagnostics prioritize larger overflows and count warning classes', () => {
  const report = texDiagnostics(String.raw`Underfull \hbox (badness 1500) in paragraph at lines 8--9
Overfull \hbox (1.5pt too wide) in paragraph at lines 10--11
./section.tex:12: LaTeX Warning: Reference example undefined.
Overfull \hbox (25.5pt too wide) in paragraph at lines 15--17
Missing character: There is no 字 in font example!
Output written on main.xdv (4 pages, 123 bytes).`)
  assert.deepEqual(report.counts, { overfull: 2, underfull: 1, other: 2 })
  assert.deepEqual(report.errors, [])
  assert.match(report.warnings[0], /25\.5pt/)
  assert.equal(report.pages, 4)
})

test('TeX error advice distinguishes citation mode and preamble macro issues', () => {
  const report = texDiagnostics('./main.aux:154: Package natbib Error: Bibliography not compatible with author-year citations.')
  assert.match(report.errors[0], /^\.\/main\.aux:154:/)
  assert.match(texErrorHint(report.errors[0]) ?? '', /引用模式/)
  assert.match(texErrorHint(String.raw`./main.tex:23: LaTeX Error: Missing \begin{document}.`) ?? '', /makeatletter/)
  assert.equal(texErrorHint('Emergency stop.'), undefined)
})
