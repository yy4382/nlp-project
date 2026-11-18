// Official DeepSeek RMB rates per million tokens, checked 2026-11-18.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
const flash = { cacheHit: 0.04, cacheMiss: 2, output: 8 }
const pro = { cacheHit: 0.30, cacheMiss: 9, output: 27 }

// Statutory nationwide holidays for 2026 and 2027, excluding adjusted days off.
// https://xzfg.moj.gov.cn/law/download?LawID=1737&type=pdf
const holidays: ReadonlyArray<readonly [string, string]> = [
  ['2026-01-01', '2026-01-01'], ['2026-02-16', '2026-02-19'],
  ['2026-04-05', '2026-04-05'], ['2026-05-01', '2026-05-02'],
  ['2026-06-19', '2026-06-19'], ['2026-09-25', '2026-09-25'],
  ['2026-10-01', '2026-10-03'],
  ['2027-01-01', '2027-01-01'], ['2027-02-05', '2027-02-08'],
  ['2027-04-05', '2027-04-05'], ['2027-05-01', '2027-05-02'],
  ['2027-06-09', '2027-06-09'], ['2027-09-15', '2027-09-15'],
  ['2027-10-01', '2027-10-03'],
]

export function deepseekCostCny(
  model: string, timestamp: number,
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
): number | undefined {
  const price = model === 'deepseek-v4-pro' ? pro
    : ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model) ? flash
    : undefined
  if (!price || !Number.isFinite(timestamp)) return

  const beijing = new Date(timestamp + 8 * 60 * 60 * 1000)
  const date = beijing.toISOString().slice(0, 10)
  const hour = beijing.getUTCHours()
  const weekday = beijing.getUTCDay()
  const peak = weekday >= 1 && weekday <= 5 &&
    ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)) &&
    !holidays.some(([first, last]) => first <= date && date <= last)
  const cost = usage.cacheRead * price.cacheHit +
    (usage.input + usage.cacheWrite) * price.cacheMiss +
    usage.output * price.output
  return cost / (peak ? 1_000_000 : 2_000_000)
}
