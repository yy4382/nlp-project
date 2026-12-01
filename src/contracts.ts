import { z } from 'zod'
import { texWarningSummarySchema } from './tex-diagnostics.ts'

export const workspaceSchema = z.object({
  workspace: z.string().nullable(),
  current: z.string(),
  pdfCompilerConfigured: z.boolean(),
})
export type WorkspaceState = z.infer<typeof workspaceSchema>
export const selectWorkspaceSchema = z.object({ path: z.string().nullable() })
export const createJobSchema = z.object({ source: z.string(), template: z.string().optional() })
export const continueJobSchema = z.strictObject({ prompt: z.string().trim().min(1).max(6000).optional() }).default({})
export type CreateJobInput = z.infer<typeof createJobSchema>

export const subagentRoles = ['translator', 'terminology', 'worker'] as const
export type SubagentRole = typeof subagentRoles[number]

export const stages = ['source', 'terminology', 'translation', 'review', 'delivery'] as const
export type Stage = typeof stages[number]
export const stageLabels: Record<Stage, string> = {
  source: '获取原稿', terminology: '术语查证', translation: '正文翻译', review: '审校排版', delivery: '编译交付',
}

export const activitySchema = z.object({
  at: z.iso.datetime(),
  agent: z.enum(['主 Agent', '术语子 Agent', '翻译子 Agent', '通用子 Agent', '系统']),
  kind: z.enum(['start', 'progress', 'tool', 'tool_done', 'delegate', 'done', 'completed', 'review', 'error']),
  message: z.string(),
  detail: z.string().optional(),
  target: z.string().optional(),
})
export type ActivityEntry = z.infer<typeof activitySchema>

export const glossaryPath = 'output/glossary.md'
export const finalPdfPath = 'output/paper-translated.pdf'
export const draftPdfPath = 'output/.paper-draft.pdf'

export const jobSchema = z.object({
  id: z.uuid(),
  input: z.string(),
  title: z.string().optional(),
  cwd: z.string(),
  status: z.enum(['running', 'completed', 'review', 'failed', 'interrupted']),
  createdAt: z.iso.datetime(),
  artifacts: z.array(z.string()),
  template: z.string().optional(),
  progress: z.object({ stage: z.enum(stages), message: z.string(), visited: z.array(z.enum(stages)) }).optional(),
  models: z.object({ coordinator: z.string(), translator: z.string() }).optional(),
  summary: z.string().optional(),
  finalPdf: z.object({ status: z.literal('compiled'), path: z.literal(finalPdfPath) }).optional(),
  draftPdf: z.object({ sourcePath: z.string(), stamp: z.string(), diagnostics: texWarningSummarySchema.optional() }).optional(),
  error: z.string().optional(),
  delegated: z.number().optional(),
  glossarySearchRequests: z.number().int().nonnegative().optional(),
  finishedAt: z.iso.datetime().optional(),
})
export type Job = z.infer<typeof jobSchema>

const jobUsageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  costCny: z.number(),
  searchCostCny: z.number().optional(),
  deepseekCostCny: z.number().optional(),
  usdToCny: z.number().optional(),
})
export type JobUsage = z.infer<typeof jobUsageSchema>

export const jobDetailSchema = jobSchema.extend({
  activity: z.array(activitySchema),
  glossary: z.string().optional(),
  glossaryTruncated: z.boolean().optional(),
  canContinue: z.boolean(),
  usage: jobUsageSchema.optional(),
})
export type JobDetail = z.infer<typeof jobDetailSchema>
