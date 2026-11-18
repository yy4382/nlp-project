import { InvalidResponse } from './model.js'
import { promptVersion, prompts } from './prompts.js'

function* batches(segments) {
  let start = 0
  while (start < segments.length) {
    let end = start
    let length = 0
    while (end < segments.length && end - start < 12 && length + segments[end].original.length <= 3200) {
      length += segments[end++].original.length
    }
    yield { start, end, batch: segments.slice(start, end) }
    start = end
  }
}

function validateText(original, candidate) {
  if (typeof candidate !== 'string' || !candidate.trim() || /[\r\n\p{Cc}]/u.test(candidate)) {
    return '译文为空或包含换行或控制字符'
  }
  const numbers = text => (text.match(/\d+(?:[.,]\d+)*/g) ?? []).sort().join('|')
  if (numbers(original) !== numbers(candidate)) return '数字有变化'
}

function modelEntries(result, field, items) {
  const allowed = new Set(items.map(item => item.id))
  const entries = new Map()
  if (!Array.isArray(result?.[field])) throw new InvalidResponse(`缺少 ${field} 列表`)
  for (const entry of result[field]) {
    const id = entry?.id
    if (!allowed.has(id) || entries.has(id)) throw new InvalidResponse(`${field} 含未知或重复的 ID`)
    entries.set(id, entry)
  }
  return entries
}

async function attempt(operation, fallback) {
  try {
    return await operation()
  } catch (error) {
    if (!(error instanceof InvalidResponse)) throw error
    return fallback(error.message)
  }
}

export async function translateDocument(document, model, progress = () => {}) {
  const began = Date.now()
  const context = { warnings: [] }
  const { segments } = document
  const samples = []
  let sampledLength = 0
  for (const segment of segments) {
    if (sampledLength + segment.original.length > 5400) break
    samples.push(segment.original)
    sampledLength += segment.original.length
  }

  progress('Agent A 正在整理词表')
  const terms = await attempt(async () => {
    const result = await model.complete('A', prompts.glossary, { samples })
    if (!Array.isArray(result?.terms)) throw new InvalidResponse('词表缺少 terms 列表')
    return result.terms.filter(term => typeof term?.source === 'string' && term.source.trim() &&
      typeof term?.target === 'string' && term.target.trim()).slice(0, 20)
      .map(({ source, target }) => ({ source: source.slice(0, 160), target: target.slice(0, 160) }))
  }, issue => {
    context.warnings.push(issue)
    return []
  })

  const records = []
  for (const { start, end, batch } of batches(segments)) {
    const items = batch.map(({ id, heading, original }) => ({ id, heading, original }))
    const adjacent = [segments[start - 1], segments[end]].filter(Boolean).map(item => item.original)
    progress(`翻译和审校片段 ${start + 1}–${end} / ${segments.length}`)

    const issues = new Map()
    const translated = await attempt(async () => {
      const result = await model.complete('B', prompts.translate, { terms, adjacent, items })
      return modelEntries(result, 'translations', items)
    }, reason => {
      for (const { id } of items) issues.set(id, reason)
      return new Map()
    })

    const candidates = []
    for (const item of items) {
      const translation = translated.get(item.id)?.text
      const issue = validateText(item.original, translation)
      if (issue) {
        if (!issues.has(item.id)) issues.set(item.id, issue)
      } else {
        candidates.push({ ...item, translation })
      }
    }

    // A malformed review cannot establish which translations were inspected.
    const unreviewed = new Map()
    if (candidates.length) {
      await attempt(async () => {
        const result = await model.complete('A', prompts.review, { terms, adjacent, items: candidates })
        const findings = modelEntries(result, 'issues', candidates)
        for (const [id, value] of findings) {
          if (typeof value.reason !== 'string' || !value.reason.trim()) throw new InvalidResponse('审校问题缺少描述')
        }
        for (const [id, value] of findings) issues.set(id, value.reason.trim())
      }, reason => {
        for (const { id } of candidates) unreviewed.set(id, reason)
      })
    }

    const revisions = items.filter(item => issues.has(item.id)).map(item => ({
      ...item,
      translation: translated.get(item.id)?.text,
      issue: issues.get(item.id),
    }))
    let revisionError
    const revised = revisions.length ? await attempt(async () => {
      const result = await model.complete('B', prompts.revise, { terms, adjacent, items: revisions })
      return modelEntries(result, 'translations', revisions)
    }, reason => {
      revisionError = reason
      return new Map()
    }) : new Map()

    for (const segment of batch) {
      const { id, heading, original } = segment
      const issue = issues.get(id)
      const candidate = issue ? revised.get(id)?.text : translated.get(id)?.text
      const pending = unreviewed.get(id) || (issue && revisionError) || validateText(original, candidate)
      if (!pending) segment.text = candidate.trim()
      records.push({
        id, heading, original, translation: segment.text,
        status: pending ? 'pending' : issue ? 'revised' : 'accepted',
        ...(issue && { issue }),
        ...(pending && { pending }),
      })
    }
  }

  return {
    source: document.source,
    target: 'zh-Hans',
    promptVersion,
    models: model.models,
    usage: model.usage,
    elapsedMs: Date.now() - began,
    glossary: terms,
    warnings: context.warnings,
    counts: {
      accepted: records.filter(record => record.status === 'accepted').length,
      revised: records.filter(record => record.status === 'revised').length,
      pending: records.filter(record => record.status === 'pending').length,
    },
    records,
  }
}
