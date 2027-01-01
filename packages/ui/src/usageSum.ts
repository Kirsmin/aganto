export interface UsageLike {
  inputTokens?: number
  outputTokens?: number
  cacheHitTokens?: number
  cacheMissTokens?: number
}

export interface UsageTotal {
  inputTokens: number
  outputTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
}

/** 汇总本会话与各子代理 Token 用量（四项分别求和；传入前需对子代理 id 去重） */
export function sumUsage(list: Array<UsageLike | null | undefined>): UsageTotal {
  const out: UsageTotal = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
  for (const u of list) {
    if (!u) continue
    out.inputTokens += Number(u.inputTokens) || 0
    out.outputTokens += Number(u.outputTokens) || 0
    out.cacheHitTokens += Number(u.cacheHitTokens) || 0
    out.cacheMissTokens += Number(u.cacheMissTokens) || 0
  }
  return out
}
