import { z } from 'zod'
import { sha256, type Draft, type Sample, type WeightedRubric } from './experiment-config.ts'

export type Trial = { blindId: string; caseId: string; paper: string; repeat: number; arm: string }
export type BlindRow = { blindId: string; source: string; glossary: string | null; draftInput: string | null } & Draft
export type Rubric = WeightedRubric
const scoreSchema = z.strictObject({
  packetSha256: z.string().regex(/^[a-f0-9]{64}$/), reviewer: z.string().trim().min(1),
  rows: z.array(z.strictObject({
    blindId: z.uuid(),
    scores: z.record(z.string(), z.strictObject({ value: z.number().min(0).max(1), evidence: z.string().trim().min(1) })).nullable(),
  })),
})
export type Scores = z.infer<typeof scoreSchema>

export function reviewPacket(config: { schemaVersion: 1; objective: string; rubric: WeightedRubric }, rows: BlindRow[]) {
  const packet = { schemaVersion: config.schemaVersion, objective: config.objective, criteria: config.rubric.criteria, rows }
  return { ...packet, packetSha256: sha256(JSON.stringify(packet)) }
}
export type ReviewPacket = ReturnType<typeof reviewPacket>

export function checkScores(packet: ReviewPacket, samples: Sample[], trials: Trial[]): Scores {
  const caseById = new Map(samples.map(sample => [sample.id, sample]))
  const trialByBlindId = new Map(trials.map(trial => [trial.blindId, trial]))
  return { packetSha256: packet.packetSha256, reviewer: 'registered-literal-checks', rows: packet.rows.map(row => {
    const sample = caseById.get(trialByBlindId.get(row.blindId)!.caseId)!
    const scores = row.status === 'ok' ? Object.fromEntries(packet.criteria.map(({ id }) => {
      const results = sample.checks![id].map(check => ({ ...check,
        passed: row.translation!.includes(check.text) === (check.op === 'contains'),
      }))
      return [id, { value: results.every(result => result.passed) ? 1 : 0, evidence: JSON.stringify(results) }]
    })) : null
    return { blindId: row.blindId, scores }
  }) }
}

export function validateScores(input: unknown, packet: ReviewPacket) {
  const scores = scoreSchema.parse(input)
  if (scores.packetSha256 !== packet.packetSha256) throw new Error('Scores belong to a different review packet.')
  const rows = new Map(scores.rows.map(row => [row.blindId, row]))
  if (scores.rows.length !== packet.rows.length || rows.size !== packet.rows.length) {
    throw new Error('Scores must cover every anonymous row exactly once.')
  }
  for (const row of packet.rows) {
    const submitted = rows.get(row.blindId)
    if (!submitted) throw new Error(`Missing review for ${row.blindId}.`)
    if (!submitted.scores) continue // A reviewer can mark an apparently complete draft invalid.
    if (row.status !== 'ok' || Object.keys(submitted.scores).length !== packet.criteria.length ||
        packet.criteria.some(criterion => !Object.hasOwn(submitted.scores!, criterion.id))) {
      throw new Error(`Invalid criterion coverage or status for ${row.blindId}.`)
    }
  }
  return scores
}

const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
const delta = (before: number | null, after: number | null) => before === null || after === null ? null : after - before
const tolerance = 1e-9
export type Unblinded = ReturnType<typeof summarizeReviews>

export function summarizeReviews(trials: Trial[], scores: Scores, rubric: Rubric, minGain: number, maxPaperRegression: number) {
  const weight = rubric.criteria.reduce((sum, criterion) => sum + criterion.weight, 0)
  const byBlindId = new Map(scores.rows.map(score => [score.blindId, score.scores]))
  const rows = trials.map(trial => {
    const rated = byBlindId.get(trial.blindId)!
    const score = rated ? rubric.criteria.reduce((sum, criterion) => sum + criterion.weight * rated[criterion.id].value, 0) / weight : null
    return { ...trial, score }
  })
  const armIds = ['baseline', ...new Set(rows.filter(row => row.arm !== 'baseline').map(row => row.arm))]
  const byPaper = new Map<string, typeof rows>()
  for (const row of rows) {
    const group = byPaper.get(row.paper) ?? []
    group.push(row)
    byPaper.set(row.paper, group)
  }
  const papers = [...byPaper.keys()].sort().map(paper => {
    const byArm = armIds.map(arm => {
      const group = byPaper.get(paper)!.filter(row => row.arm === arm)
      const valid = group.flatMap(row => row.score ?? [])
      return { arm, expected: group.length, valid: valid.length, mean: mean(valid) }
    })
    return { paper, arms: byArm, gain: byArm.length > 1 ? delta(byArm[0].mean, byArm[1].mean) : null }
  })
  const arms = armIds.map((arm, index) => ({ arm, paperMean: mean(papers.flatMap(paper => paper.arms[index].mean ?? [])) }))
  const complete = rows.every(row => row.score !== null)
  const gain = arms.length > 1 ? delta(arms[0].paperMean, arms[1].paperMean) : null
  const gate = gain === null ? null : {
    passed: complete && (minGain === 0 || gain > 0) && gain + tolerance >= minGain &&
      papers.every(paper => paper.gain !== null && paper.gain + tolerance >= -maxPaperRegression),
    minGain, maxPaperRegression, gain,
  }
  return { rows, papers, arms, complete, gate }
}
