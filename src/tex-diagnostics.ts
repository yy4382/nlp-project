import { z } from 'zod'

export const texWarningSummarySchema = z.object({
  overfull: z.number().int().nonnegative(),
  underfull: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
  logPath: z.string().optional(),
})
export type TexWarningSummary = z.infer<typeof texWarningSummarySchema>

export function texDiagnostics(output: string) {
  const lines = output.split(/\r?\n/)
  const errors = lines.flatMap((line, index) => {
    if (!/^\s*! |^.*\.(?:tex|sty|cls|bbl|aux):\d+:|(?:Package|LaTeX|fontspec)\s+.*Error:|^Latexmk:.*(?:error|failure)/i.test(line)) return []
    if (/\bWarning:/i.test(line)) return []
    const context = lines.slice(index + 1, index + 5).filter(extra => /^\([^()]+\)\s+\S|^l\.\d+\s/.test(extra))
    return [line, ...context]
  })
  const overfull: string[] = [], underfull: string[] = [], other: string[] = []
  for (const line of lines) {
    if (/^Overfull\b/.test(line)) overfull.push(line)
    else if (/^Underfull\b/.test(line)) underfull.push(line)
    else if (/(?:^|:\d+:\s*)(?:LaTeX(?: Font)?|Package \S+|Class \S+) Warning:|^Missing character:|^Rerun to get/i.test(line)) other.push(line)
  }
  // Keep the most visible overflows in the excerpt even if the log contains many warnings.
  const overflow = (line: string) => Number(line.match(/\(([\d.]+)pt too (?:wide|high)\)/)?.[1] ?? 0)
  overfull.sort((a, b) => overflow(b) - overflow(a))
  const outputLine = lines.findLast(line => /^Output written on /.test(line))
  const pages = outputLine?.match(/\((\d+) pages?(?:,|\))/)?.[1]
  return {
    errors: [...new Set(errors)],
    warnings: [...new Set([...overfull, ...other, ...underfull])],
    counts: { overfull: overfull.length, underfull: underfull.length, other: other.length },
    outputLine,
    pages: pages ? Number(pages) : undefined,
  }
}

export function texErrorHint(reason: string) {
  if (/natbib Error: Bibliography not compatible/i.test(reason)) {
    return '检查模板的数字/作者年份引用模式是否与参考文献格式一致；更正配置后用 latexmk 稳定引用，不要只更换编译命令重试。'
  }
  if (/Missing \\begin\{document\}|Undefined control sequence/.test(reason)) {
    return '先检查编译器指出的首个源码位置和最近修改；若在 .tex 导言区直接使用含 @ 的内部宏，检查是否正确限定在 \\makeatletter 与 \\makeatother 之间。'
  }
  return undefined
}

export function formatTexWarnings({ overfull, underfull, other, logPath }: TexWarningSummary) {
  return `超宽 ${overfull} 条，拉伸不足 ${underfull} 条，其他警告 ${other} 条${logPath ? `；日志：${logPath}` : ''}`
}
