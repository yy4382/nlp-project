type Message = { role: string; content?: unknown; [key: string]: unknown }
const readCall = /^(?:\.\/)?output\/tex\/.+\.log$/u
const errorStart = /^(?:!\s|LaTeX Error:|Package .* Error:|(?:\.\/)?[^:\n]+\.(?:tex|sty|cls|bbl):\d+:)/u
const warningStart = /^(?:LaTeX|Package|Class).*Warning:|^Overfull \\hbox|^Underfull \\hbox/u
const missingGlyph = /^Missing character:.*? in font (.+)$/u
const notice = /^\[(?:Showing lines|\d+ more lines in file|Line \d+ is)[^\n]*\]$/u

export function summarizeTexLog(text: string): string {
  if (Buffer.byteLength(text) <= 4_000) return text
  const lines = text.split(/\r?\n/u)
  const errors = new Set<string>()
  const warnings = new Set<string>()
  const fonts = new Map<string, number>()
  const continuation = lines.findLast(line => notice.test(line))
  for (const [index, line] of lines.entries()) {
    const match = line.match(missingGlyph)
    if (match) {
      const font = match[1].slice(0, 160)
      fonts.set(font, (fonts.get(font) ?? 0) + 1)
      continue
    }
    if (errorStart.test(line)) {
      errors.add(lines.slice(index, index + 6).map(value => value.trim()).filter(Boolean).join('\n').slice(0, 380))
    } else if (warningStart.test(line)) {
      warnings.add(line.slice(0, 200))
    }
  }
  // Keep an unrecognized range intact. The caller can request narrower line ranges.
  if (!errors.size && !warnings.size && !fonts.size) return text
  const output = [
    `[TeX log excerpt: ${errors.size} distinct errors, ${warnings.size} distinct warnings, ${[...fonts.values()].reduce((a, b) => a + b, 0)} missing glyph messages. Full log remains on disk; read a small range for exact lines.]`,
    ...[...errors].slice(0, 6), ...[...warnings].slice(0, 5),
    ...[...fonts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([font, count]) => `Missing glyph messages: ${count} in ${font}`),
    ...(continuation ? [continuation] : []),
  ].join('\n')
  return Buffer.byteLength(output) < Buffer.byteLength(text) ? output : text
}

export function compactTexLogReads<T extends Message>(messages: T[]): T[] {
  const reads = new Set<string>()
  return messages.map(message => {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const fn = call?.function
        if (typeof call?.id !== 'string' || fn?.name !== 'read' || typeof fn.arguments !== 'string') continue
        try {
          const args = JSON.parse(fn.arguments)
          if (typeof args?.path === 'string' && readCall.test(args.path.replaceAll('\\', '/'))) reads.add(call.id)
        } catch { /* Keep an unrecognized call and result unchanged. */ }
      }
    }
    if (message.role !== 'tool' || typeof message.tool_call_id !== 'string' || !reads.has(message.tool_call_id)) return message
    if (typeof message.content === 'string') return { ...message, content: summarizeTexLog(message.content) }
    if (!Array.isArray(message.content)) return message
    return { ...message, content: message.content.map(part => part?.type === 'text' && typeof part.text === 'string' ? { ...part, text: summarizeTexLog(part.text) } : part) }
  })
}
