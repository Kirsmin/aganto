import { fmtCompact } from './utils'

export type RingTone = 'normal' | 'warn' | 'danger'

/** 蓝环→临近压缩变黄→到达压缩线变红；未提供预算阈值时退回固定 75/90 水位 */
export function ringTone(pct: number, thresholdPct?: number | null): RingTone {
  const p = Number(pct) || 0
  if (thresholdPct && Number.isFinite(thresholdPct) && thresholdPct > 0) {
    if (p >= thresholdPct) return 'danger'
    if (p >= thresholdPct * 0.85) return 'warn'
    return 'normal'
  }
  if (p >= 90) return 'danger'
  if (p >= 75) return 'warn'
  return 'normal'
}

/** hover 两行紧凑格式（无换行、无冗余空格）：行 1 占比+上下文量，行 2 输入/输出与缓存命中 */
export function contextTipLines(opts: {
  tokens: number
  windowTokens: number
  inputTokens: number
  outputTokens: number
  cacheHitTokens: number
}): [string, string] {
  const t = Number.isFinite(opts.tokens) ? Math.max(0, opts.tokens) : 0
  const w = Number.isFinite(opts.windowTokens) ? Math.max(0, opts.windowTokens) : 0
  const line1 = w > 0
    ? `${(t / w * 100).toFixed(1)}%≈${fmtCompact(t)}/${fmtCompact(w)}`
    : `≈${fmtCompact(t)}`
  const cachePct = opts.inputTokens > 0 ? `${(opts.cacheHitTokens / opts.inputTokens * 100).toFixed(1)}%` : '0%'
  const line2 = `↑ ${fmtCompact(opts.inputTokens)} ↓ ${fmtCompact(opts.outputTokens)} ${cachePct}`
  return [line1, line2]
}
