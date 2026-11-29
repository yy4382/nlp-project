import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const readJsonFile = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'))
const text = z.string().min(1).refine(value => Boolean(value.trim()), 'Must contain text')
export const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const positive = z.int().positive()
const fraction = z.number().min(0).max(1)
const tools = z.array(z.enum(['read', 'write', 'edit'])).refine(list => new Set(list).size === list.length)
const pi = z.strictObject({
  mode: z.literal('pi'), model: text, tools: tools.refine(list => list.includes('read') && list.includes('write')),
  baseUrl: z.url().refine(value => {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && !url.pathname.endsWith('/')
  }, 'Use an HTTPS API base URL with no embedded credentials, query, fragment or trailing slash'),
  keyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  responseModel: text.optional(),
  completionTokenField: z.enum(['max_completion_tokens', 'max_tokens']).optional(),
  disableThinking: z.boolean().optional(),
  rates: z.strictObject({ input: z.number().positive().max(1_000_000), output: z.number().positive().max(1_000_000) }),
  contextWindow: positive.max(1_000_000), maxInputBytes: positive.max(1_500_000),
  maxOutputTokens: positive.max(16_384), maxRequestsPerTrial: positive.max(50),
  requestTimeoutMs: z.int().min(1_000).max(300_000).optional(),
}).refine(model => model.contextWindow >= model.maxInputBytes + model.maxOutputTokens,
  'Context window must accommodate the input bound and output limit')
const commonConfig = {
  schemaVersion: z.literal(1), id: identifier, objective: text,
  baseline: text, task: text,
  development: text, holdout: z.strictObject({ manifest: text, sha256: digest }),
  transport: z.union([
    z.strictObject({ mode: z.literal('mock'), model: text, tools, fixtures: text,
      costMicroCny: z.int().nonnegative().max(1_000_000_000) }), pi,
  ]),
  budgetMicroCny: positive.max(1_000_000_000_000),
}
const commonStop = { maxCandidates: positive.max(50), maxRequests: positive.max(100_000), stopOnInvalidDraft: z.boolean().optional() }
const weightedRubric = z.strictObject({ mode: z.enum(['checks', 'manual']), criteria: z.array(z.strictObject({
  id: identifier, description: text, weight: positive.max(10_000),
})).min(1).max(50) }).refine(rubric => new Set(rubric.criteria.map(item => item.id)).size === rubric.criteria.length,
  'Criterion IDs must be unique')
export type WeightedRubric = z.infer<typeof weightedRubric>
const configSchema = z.union([
  z.strictObject({ ...commonConfig, rubric: weightedRubric,
    repeats: z.strictObject({ development: positive.max(20), holdout: positive.max(20) }),
    stop: z.strictObject({ ...commonStop,
      developmentMinGain: fraction, holdoutMinGain: fraction.refine(value => value > 0),
      maxPaperRegression: fraction, pairedDevelopmentOnly: z.literal(true).optional(),
    }),
  }),
  z.strictObject({ ...commonConfig, rubric: z.strictObject({ mode: z.literal('v2') }),
    repeats: z.strictObject({ development: z.literal(2), holdout: z.literal(2) }),
    stop: z.strictObject({ ...commonStop, maxCandidates: z.literal(1) }),
  }),
])
export type ExperimentConfig = z.infer<typeof configSchema>
export type PiConfig = Extract<ExperimentConfig['transport'], { mode: 'pi' }>
export const draftSchema = z.strictObject({
  status: z.enum(['ok', 'missing', 'invalid']), translation: z.string().nullable(), failureReason: identifier.optional(),
})
  .refine(row => row.status !== 'ok' || Boolean(row.translation?.trim()), 'An OK draft requires text')
export type Draft = z.infer<typeof draftSchema>
const literalCheck = z.strictObject({ op: z.enum(['contains', 'absent']), text })
const localInput = z.strictObject({ file: text, sha256: digest })
const manifestSchema = z.array(z.strictObject({
  id: identifier, paper: identifier, source: text, sha256: digest,
  glossary: localInput.optional(), draft: localInput.optional(),
  domain: identifier.optional(), routine: z.boolean().optional(), englishWords: positive.optional(),
  checks: z.record(identifier, z.array(literalCheck).min(1)).optional(),
})).min(1).max(500)
export type Sample = z.infer<typeof manifestSchema>[number] & { input: string; terms: string | null; draftInput: string | null }
export type Prompt = { id: string; text: string; sha256: string; registeredAt: string; reason: string; diff: string }
export type Registration = {
  registeredAt: string; config: ExperimentConfig; directory: string; baseline: Prompt;
  development: { sha256: string; samples: Sample[] };
}

async function readText(file: string, expected?: string) {
  const data = await readFile(file)
  const contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  if (!contents.trim()) throw new Error(`Empty input: ${file}`)
  if (expected && sha256(data) !== expected) throw new Error(`SHA-256 mismatch: ${file}`)
  return contents
}

export async function readManifest(file: string, rubric: ExperimentConfig['rubric'], expected?: string) {
  const contents = await readText(file, expected)
  const manifest = manifestSchema.parse(JSON.parse(contents))
  for (const field of ['id', 'sha256'] as const) {
    if (new Set(manifest.map(item => item[field])).size !== manifest.length) throw new Error(`Duplicate ${field} in ${file}`)
  }
  for (const item of manifest) {
    if (rubric.mode === 'checks' && (Object.keys(item.checks ?? {}).length !== rubric.criteria.length ||
        rubric.criteria.some(criterion => !Object.hasOwn(item.checks ?? {}, criterion.id)))) {
      throw new Error(`Literal checks must cover the registered criteria exactly: ${item.id}`)
    }
  }
  const samples = await Promise.all(manifest.map(async item => ({
    ...item, input: await readText(resolve(dirname(file), item.source), item.sha256),
    terms: item.glossary ? await readText(resolve(dirname(file), item.glossary.file), item.glossary.sha256) : null,
    draftInput: item.draft ? await readText(resolve(dirname(file), item.draft.file), item.draft.sha256) : null,
  })))
  return { sha256: sha256(contents), samples }
}

export async function readPrompt(id: string, file: string, reason: string, baseline?: Prompt): Promise<Prompt> {
  const contents = await readText(file)
  return { id, text: contents, sha256: sha256(contents), registeredAt: new Date().toISOString(), reason,
    diff: baseline ? promptDiff(baseline.text, contents, id) : '' }
}

// One unified hunk with all unchanged leading and trailing lines removed.
function promptDiff(before: string, after: string, id: string) {
  const lines = (content: string) => content.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const left = lines(before)
  const right = lines(after)
  let start = 0
  while (start < Math.min(left.length, right.length) && left[start] === right[start]) start++
  while (left.length > start && right.length > start && left.at(-1) === right.at(-1)) {
    left.pop()
    right.pop()
  }
  const hunk = (parts: string[], prefix: string) => parts.slice(start).map(line =>
    prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('')
  const range = (length: number) => `${length > start ? start + 1 : start},${length - start}`
  return `--- baseline\n+++ ${id}\n@@ -${range(left.length)} +${range(right.length)} @@\n${hunk(left, '-')}${hunk(right, '+')}`
}

export function v2WordCount(source: string) {
  return source.match(/[a-z]+(?:[-'’][a-z]+)*/gi)?.length ?? 0
}

function validateV2Split(samples: Sample[], split: 'development' | 'holdout') {
  const expected = split === 'development' ? 4 : 6
  const papers = new Map<string, Sample[]>()
  for (const sample of samples) {
    if (!sample.domain || sample.routine === undefined || !sample.englishWords || sample.englishWords !== v2WordCount(sample.input)) {
      throw new Error(`v2 requires domain, routine, and a verified frozen English word count: ${sample.id}`)
    }
    if (sample.glossary || sample.draft || sample.checks) throw new Error(`v2 trials must contain only the source excerpt: ${sample.id}`)
    const group = papers.get(sample.paper) ?? []
    group.push(sample)
    papers.set(sample.paper, group)
  }
  if (papers.size !== expected || [...papers.values()].some(group => group.length !== 2 || group[0].domain !== group[1].domain)) {
    throw new Error(`v2 ${split} requires ${expected} papers, each with two excerpts and one domain.`)
  }
  if (split === 'holdout' && (!samples.some(sample => sample.routine) || new Set(samples.map(sample => sample.domain)).size < 3)) {
    throw new Error('v2 holdout requires a routine subset and at least three domains.')
  }
}

export async function registerConfig(file: string): Promise<Registration> {
  const config = configSchema.parse(await readJsonFile(file))
  const directory = dirname(resolve(file))
  const [baseline, development] = await Promise.all([
    readPrompt('baseline', resolve(directory, config.baseline), 'Registered control'),
    readManifest(resolve(directory, config.development), config.rubric),
  ])
  if (config.rubric.mode === 'v2') validateV2Split(development.samples, 'development')
  return { registeredAt: new Date().toISOString(), directory, config, baseline, development }
}

export async function loadHoldout(registration: Registration) {
  const { config, directory, development } = registration
  const holdout = await readManifest(resolve(directory, config.holdout.manifest), config.rubric, config.holdout.sha256)
  if (config.rubric.mode === 'v2') validateV2Split(holdout.samples, 'holdout')
  for (const field of ['id', 'paper', 'sha256'] as const) {
    const seen = new Set(development.samples.map(item => item[field]))
    if (holdout.samples.some(item => seen.has(item[field]))) throw new Error(`Development and holdout overlap on ${field}`)
  }
  return holdout
}
