import { z } from 'zod'
import { sha256, type Sample } from './experiment-config.ts'
import type { BlindRow, Trial } from './experiment-review.ts'

export const errorTypes = ['scope-negation', 'evidence-attribution', 'number-symbol', 'role-state',
  'terminology-reference', 'omission-addition', 'structure-citation'] as const
const severity = ['minor', 'major', 'critical'] as const
const weights = { minor: 1, major: 3, critical: 8 }
const text = z.string().trim().min(1)
const blindId = z.uuid()
const issue = z.strictObject({ type: z.enum(errorTypes), severity: z.enum(severity),
  source: text, translation: text.nullable(), reason: text })
const common = { reviewer: z.enum(['a', 'b', 'c']), packetSha256: z.string().regex(/^[a-f0-9]{64}$/) }
const submitted = z.discriminatedUnion('stage', [
  z.strictObject({ ...common, stage: z.literal('readability'), rows: z.array(z.strictObject({
    blindId, grade: z.strictObject({ score: z.int().min(1).max(5), evidence: text }).nullable(),
  })) }),
  z.strictObject({ ...common, stage: z.literal('semantics'), rows: z.array(z.strictObject({
    blindId, grade: z.strictObject({ issues: z.array(issue), fidelityVerified: z.literal(true) }).nullable(),
    reason: text.optional(),
  }).refine(row => row.grade !== null || !!row.reason, 'Invalid or unresolved drafts require a reason')) }),
])
export type V2Submission = z.infer<typeof submitted>
type Stage = V2Submission['stage']
type Slot = V2Submission['reviewer']
type Submissions = Partial<Record<`${Stage}-${Slot}`, { lockedAt: string; scores: V2Submission }>>
export type ReviewOrders = Record<`${Stage}-${Slot}`, string[]>
type Issue = z.infer<typeof issue>
type Grade = { readability: number; issues: Issue[] }
type FrozenReviews = Map<string, Grade | null>
type GateName = 'complete' | 'positiveBaseline' | 'noNewCritical' | 'noCritical' | 'improvingPapers' | 'relativeGain' |
  'absoluteGain' | 'boundedRegressions' | 'domainSpread' | 'errorSpread' | 'repeatGain' | 'readability' | 'perPaperReadability' | 'routine'
type V2Gate = { passed: boolean; verdict: 'pass' | 'retain-baseline' | 'insufficient-evidence'; checks: Partial<Record<GateName, boolean>> }
const tolerance = 1e-9
const atLeast = (n: number, minimum: number) => n + tolerance >= minimum
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
const issueKey = (record: Issue) => JSON.stringify([record.type, record.severity, record.source, record.translation])
const sameIssues = (left: Issue[], right: Issue[]) => JSON.stringify(left.map(issueKey).sort()) === JSON.stringify(right.map(issueKey).sort())

export function v2ReviewWorkflow(rows: BlindRow[], orders: ReviewOrders, submissions: Submissions) {
  const get = <T extends Stage>(stage: T, slot: Slot) =>
    submissions[`${stage}-${slot}`]?.scores as Extract<V2Submission, { stage: T }> | undefined
  const makePackets = (stage: Stage, candidates: BlindRow[], slots: Slot[]) => {
    const byId = new Map(candidates.map(row => [row.blindId, row]))
    return slots.filter(slot => !get(stage, slot)).map(reviewer => {
      const data = { schemaVersion: 1, protocol: 'v2', stage, reviewer, rows: orders[`${stage}-${reviewer}`].flatMap(id => {
        const row = byId.get(id)
        if (!row) return []
        const common = { blindId: row.blindId, status: row.status, translation: row.translation }
        return [stage === 'readability' ? common : { ...common, source: row.source }]
      }) }
      return { ...data, packetSha256: sha256(JSON.stringify(data)) }
    })
  }
  const index = <T extends { blindId: string; grade: unknown }>(rows: T[]) => new Map(rows.map(row => [row.blindId, row.grade as T['grade']]))
  const readA = get('readability', 'a'), readB = get('readability', 'b')
  if (!readA || !readB) return { packets: makePackets('readability', rows, ['a', 'b']) }
  const reads = [index(readA.rows), index(readB.rows)]
  const readDisputes = rows.filter(row => {
    const [a, b] = reads.map(review => review.get(row.blindId))
    return row.status === 'ok' && a != null && b != null && Math.abs(a.score - b.score) >= 2
  })
  const readC = get('readability', 'c')
  if (readDisputes.length && !readC) return { packets: makePackets('readability', readDisputes, ['c']) }
  const readThird = index(readC?.rows ?? [])
  const semA = get('semantics', 'a'), semB = get('semantics', 'b')
  if (!semA || !semB) return { packets: makePackets('semantics', rows, ['a', 'b']) }
  const sems = [index(semA.rows), index(semB.rows)]
  const disputes = rows.filter(row => {
    const [a, b] = sems.map(review => review.get(row.blindId))
    return row.status === 'ok' && (!a || !b || !sameIssues(a.issues, b.issues) || a.issues.some(item => item.severity === 'critical'))
  })
  const semC = get('semantics', 'c')
  if (disputes.length && !semC) return { packets: makePackets('semantics', disputes, ['c']) }
  const semThird = index(semC?.rows ?? [])
  const grades: FrozenReviews = new Map(rows.map(row => {
    const [a, b] = reads.map(review => review.get(row.blindId))
    const c = readThird.get(row.blindId)
    const read = !a || !b ? null : !readThird.has(row.blindId) ? mean([a.score, b.score])
      : c ? [a.score, b.score, c.score].sort((x, y) => x - y)[1] : null
    const sem = semThird.has(row.blindId) ? semThird.get(row.blindId) : sems[0].get(row.blindId)
    return [row.blindId, read === null || !sem || row.status !== 'ok' ? null : { readability: read, issues: sem.issues }]
  }))
  return { packets: [], grades }
}

type V2Packet = ReturnType<typeof v2ReviewWorkflow>['packets'][number]
export function validateV2Submission(input: unknown, pending: V2Packet[]) {
  const review = submitted.parse(input)
  const packet = pending.find(item => item.stage === review.stage && item.reviewer === review.reviewer)
  if (!packet || packet.packetSha256 !== review.packetSha256) throw new Error('Review must match an open v2 packet and its SHA-256.')
  const rows = new Map(packet.rows.map(row => [row.blindId, row]))
  if (review.rows.length !== rows.size || new Set(review.rows.map(row => row.blindId)).size !== rows.size) {
    throw new Error('Review must cover every anonymous row in the packet exactly once.')
  }
  for (const item of review.rows) {
    const row = rows.get(item.blindId)
    if (!row || (item.grade && row.status !== 'ok')) throw new Error(`Invalid score or anonymous ID: ${item.blindId}`)
  }
  if (review.stage === 'readability') {
    for (const item of review.rows) {
      if (item.grade && !rows.get(item.blindId)?.translation?.includes(item.grade.evidence)) {
        throw new Error(`Readability evidence must quote the anonymous translation: ${item.blindId}`)
      }
    }
  } else {
    for (const item of review.rows) {
      const row = rows.get(item.blindId)!
      const issues = item.grade?.issues ?? []
      if (new Set(issues.map(issue => JSON.stringify([issue.source, issue.translation]))).size !== issues.length) {
        throw new Error(`Do not score the same evidence twice: ${item.blindId}`)
      }
      if (issues.some(issue => !('source' in row) || !row.source.includes(issue.source) ||
          (issue.translation !== null && !row.translation?.includes(issue.translation)))) {
        throw new Error(`Semantic evidence must quote the packet: ${item.blindId}`)
      }
    }
  }
  return review
}

export function summarizeV2(trials: Trial[], grades: FrozenReviews, samples: Sample[], split: 'development' | 'holdout') {
  const sampleById = new Map(samples.map(sample => [sample.id, sample]))
  const rows = trials.map(trial => {
    const sample = sampleById.get(trial.caseId)!
    return { ...trial, domain: sample.domain!, englishWords: sample.englishWords!, routine: sample.routine!, grade: grades.get(trial.blindId) ?? null }
  })
  const candidates = [...new Set(rows.map(row => row.arm))].filter(arm => arm !== 'baseline')
  const candidate = candidates[0]
  const complete = rows.every(row => row.grade !== null)
  function metrics(group: typeof rows) {
    const valid = group.filter(row => row.grade !== null)
    const errors = valid.flatMap(row => row.grade!.issues)
    const englishWords = valid.reduce((sum, row) => sum + row.englishWords, 0)
    // A partial group must not look like a zero-error or representative group.
    const measurable = valid.length === group.length && englishWords > 0
    const weightedErrors = errors.reduce((sum, issue) => sum + weights[issue.severity], 0)
    const byType = Object.fromEntries(errorTypes.map(type => {
      const values = errors.filter(issue => issue.type === type)
      const weightedErrors = values.reduce((sum, item) => sum + weights[item.severity], 0)
      return [type, { count: values.length, weightedErrors, D: measurable ? 100 * weightedErrors / englishWords : null }]
    }))
    return { expected: group.length, valid: valid.length, englishWords, weightedErrors, byType,
      counts: Object.fromEntries(severity.map(key => [key, errors.filter(issue => issue.severity === key).length])),
      D: measurable ? 100 * weightedErrors / englishWords : null, R: measurable ? mean(valid.map(row => row.grade!.readability)) : null }
  }
  const diff = (left: number | null, right: number | null) => left === null || right === null ? null : right - left
  function paperMetrics(group: typeof rows) {
    return [...new Set(group.map(row => row.paper))].sort().map(paper => {
      const byPaper = group.filter(row => row.paper === paper)
      const baseline = metrics(byPaper.filter(row => row.arm === 'baseline'))
      const compared = candidate ? metrics(byPaper.filter(row => row.arm === candidate)) : null
      return { paper, domain: byPaper[0].domain, baseline, candidate: compared,
        D: diff(baseline.D, compared?.D ?? null), R: diff(baseline.R, compared?.R ?? null) }
    })
  }
  const papers = paperMetrics(rows)
  const routine = paperMetrics(rows.filter(row => row.routine))
  const repeats = [1, 2].map(repeat => ({ repeat, papers: paperMetrics(rows.filter(row => row.repeat === repeat)) }))
  const counts = { expected: rows.length, valid: rows.filter(row => row.grade !== null).length }
  const report = { rubric: 'v2' as const, rows, papers, routine, repeats, counts, complete }
  if (!candidate || !complete) {
    const gate: V2Gate | null = candidate ? { passed: false, verdict: 'insufficient-evidence', checks: { complete: false } } : null
    return { ...report, gate, overall: null, domains: [], typeGains: null, repetitionGains: null, criticalRows: [], newCriticalRows: [] }
  }
  const baseline = { D: mean(papers.map(paper => paper.baseline.D!)), R: mean(papers.map(paper => paper.baseline.R!)) }
  const compared = { D: mean(papers.map(paper => paper.candidate!.D!)), R: mean(papers.map(paper => paper.candidate!.R!)) }
  const gain = baseline.D - compared.D
  const readabilityGain = compared.R - baseline.R
  const improvements = papers.filter(paper => paper.D! < -tolerance)
  const regressions = papers.filter(paper => paper.D! > tolerance)
  const domains = [...new Set(improvements.map(paper => paper.domain))]
  const typeGains = Object.fromEntries(errorTypes.map(type => [type,
    mean(papers.map(paper => paper.baseline.byType[type].D! - paper.candidate!.byType[type].D!))]))
  const repetitionGains = repeats.map(item => -mean(item.papers.map(paper => paper.D!)))
  const baselineByPair = new Map(rows.filter(row => row.arm === 'baseline').map(row => [`${row.caseId}/${row.repeat}`, row.grade!]))
  const criticalRows = rows.filter(row => row.arm === candidate && row.grade!.issues.some(issue => issue.severity === 'critical'))
  const newCritical = criticalRows.filter(row => row.grade!.issues.some(issue => issue.severity === 'critical' &&
    !baselineByPair.get(`${row.caseId}/${row.repeat}`)?.issues.some(other => other.severity === 'critical' &&
      other.type === issue.type && other.source === issue.source)))
  const common = { complete: true, positiveBaseline: baseline.D > 0 }
  const checks = split === 'development' ? { ...common,
    noNewCritical: newCritical.length === 0, improvingPapers: improvements.length >= 2,
    relativeGain: atLeast(gain, 0.1 * baseline.D), readability: atLeast(readabilityGain, 0),
  } : { ...common,
    noCritical: criticalRows.length === 0, relativeGain: atLeast(gain, 0.2 * baseline.D), absoluteGain: atLeast(gain, 1),
    improvingPapers: improvements.length >= 4, boundedRegressions: regressions.length <= 1 && regressions.every(paper => atLeast(1, paper.D!)),
    domainSpread: domains.length >= 3, errorSpread: Object.values(typeGains).filter(value => value > tolerance).length >= 2,
    repeatGain: repetitionGains.every(gain => gain > tolerance),
    readability: atLeast(readabilityGain, 0.25) || (atLeast(readabilityGain, 0) && atLeast(baseline.R, 4.5) && atLeast(compared.R, 4.5)),
    perPaperReadability: papers.filter(paper => atLeast(paper.R!, 0)).length >= 4 && papers.every(paper => atLeast(paper.R!, -0.5)),
    routine: routine.length > 0 && atLeast(0, mean(routine.map(paper => paper.D!))) && atLeast(mean(routine.map(paper => paper.R!)), 0),
  }
  const passed = Object.values(checks).every(Boolean)
  const gate: V2Gate = { passed, verdict: passed ? 'pass' : 'retain-baseline', checks }
  return { ...report, gate,
    overall: { baseline, candidate: compared, gain, readabilityGain }, domains, typeGains, repetitionGains,
    criticalRows: criticalRows.map(row => row.blindId), newCriticalRows: newCritical.map(row => row.blindId) }
}
