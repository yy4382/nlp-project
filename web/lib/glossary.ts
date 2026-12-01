export interface GlossaryEntry {
  term: string
  translation: string
  provisional?: boolean
}

function cells(line: string) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(value =>
    value.trim().replaceAll('\\|', '|').replace(/^(\*\*|__|`)(.+)\1$/, '$2'))
}

export function glossaryEntries(source: string): GlossaryEntry[] {
  const rows: GlossaryEntry[] = []
  const byPair = new Map<string, GlossaryEntry>()
  const lines = source.split(/\r?\n/)
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes('|') || !cells(lines[i + 1]).every(cell => /^:?-+:?$/.test(cell))) continue
    const headers = cells(lines[i])
    const term = headers.findIndex(cell => /英文|原词|原文|术语|english|source|term/i.test(cell))
    const translation = headers.findIndex(cell => /中文|译名|译法|译文|翻译|chinese|translation|target/i.test(cell))
    if (term < 0 || translation < 0 || term === translation) continue
    i += 2
    while (i < lines.length && lines[i].includes('|')) {
      const values = cells(lines[i++])
      if (!values[term] || !values[translation]) continue
      const key = JSON.stringify([values[term], values[translation]])
      const entry = byPair.get(key) ?? { term: values[term], translation: values[translation] }
      if (/暂定|待核验/.test(headers[translation]) || values.some(cell => cell === '待核验')) entry.provisional = true
      byPair.set(key, entry)
    }
    i--
  }
  if (byPair.size) return [...byPair.values()]
  for (const line of lines) {
    const match = line.match(/^\s*(?:[-*]\s+)?([A-Za-z][^：:|\n]{0,100}?)\s*(?:：|:\s+|\s+→\s+)\s*(.+)$/)
    if (match && /\p{Script=Han}/u.test(match[2])) rows.push({ term: match[1].trim(), translation: match[2].trim() })
  }
  return rows
}

// Older glossaries number their headings; keep the Markdown inside each matching section intact.
export function glossaryPitfalls(source: string) {
  const notes: string[] = []
  let depth = 0
  for (const line of source.split(/\r?\n/)) {
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+)$/)
    if (heading && (!depth || heading[1].length <= depth)) {
      depth = /易错|易混|常见误译|translation pitfalls/i.test(heading[2]) ? heading[1].length : 0
    } else if (depth) notes.push(line)
  }
  return notes.join('\n').trim().replace(/\n+---\s*$/, '').trim()
}
