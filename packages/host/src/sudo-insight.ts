import type { ProviderProfile, ApprovalInsight } from '@aganto/schema'
import { buildRequestBody, providerEndpoint, providerHeaders } from './llm.js'

export const SUDO_INSIGHT_TIMEOUT_MS = 20_000

export function buildSudoInsightPrompt(opts: { command: string; cwd: string; permission: string; userGoal?: string }): string {
  return [
    '你是 Linux 运维安全审查助手。请用中文分析下面这条涉及 sudo 提权的 Bash 命令。',
    '严格只输出一个 JSON 对象（不要 markdown 代码围栏、不要多余解释）：',
    '{"intent":"一句话说明命令要做什么","riskLevel":"medium","risk":"若有风险，一句话说明可能造成的具体后果；低风险留空字符串"}',
    '其中 riskLevel 只能是 "low"（低风险）、"medium"（中等风险）、"high"（高风险）三者之一。',
    '判定参考：删除文件、覆盖/改写系统二进制或系统配置、修改权限/属主、启停服务、变更防火墙或网络暴露、执行远程下载脚本等通常为 medium 或 high；只读查询、常规状态查看为 low。',
    `工作目录：${opts.cwd}`,
    `当前权限模式：${opts.permission}`,
    ...(opts.userGoal ? [`用户任务背景：${opts.userGoal.slice(0, 600)}`] : []),
    '待分析命令：',
    String(opts.command || '').slice(0, 24000),
  ].join('\n')
}

export function parseSudoInsight(raw: string): { intent: string; riskLevel: ApprovalInsight['riskLevel']; risk?: string } {
  const text = String(raw || '').trim()
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) throw new Error('审核模型未返回 JSON')
  let j: any = null
  try { j = JSON.parse(m[0]) } catch { throw new Error('审核模型 JSON 解析失败') }
  const intent = typeof j?.intent === 'string' ? j.intent.trim() : ''
  if (!intent) throw new Error('审核模型返回缺少 intent')
  const rawRisk = typeof j?.risk === 'string' ? j.risk.trim().slice(0, 300) : ''
  const cleanRisk = rawRisk === '无' || rawRisk === '无风险' || rawRisk === '无。' ? '' : rawRisk
  const rl = String(j?.riskLevel ?? '').toLowerCase()
  let riskLevel: ApprovalInsight['riskLevel']
  if (/high|critical|高/.test(rl)) riskLevel = 'high'
  else if (/medium|warn|中/.test(rl)) riskLevel = 'medium'
  else riskLevel = cleanRisk ? 'medium' : 'low'
  if (riskLevel === 'low') return { intent: intent.slice(0, 300), riskLevel: 'low' }
  return { intent: intent.slice(0, 300), riskLevel, ...(cleanRisk ? { risk: cleanRisk } : {}) }
}

export function pickInsightProviders(
  reviewer: ProviderProfile | null | undefined,
  session: ProviderProfile | null | undefined,
): Array<{ provider: ProviderProfile; via: 'reviewer' | 'session' }> {
  const key = (p: ProviderProfile) => `${p.id}::${p.model}`
  const out: Array<{ provider: ProviderProfile; via: 'reviewer' | 'session' }> = []
  if (reviewer) out.push({ provider: reviewer, via: 'reviewer' })
  if (session && (!reviewer || key(session) !== key(reviewer))) out.push({ provider: session, via: 'session' })
  return out
}

function responseText(provider: ProviderProfile, j: any): string {
  if (provider.apiStyle === 'responses') {
    const out = Array.isArray(j?.output) ? j.output : []
    return out
      .filter((it: any) => it?.type === 'message')
      .flatMap((it: any) => Array.isArray(it.content) ? it.content.map((p: any) => p?.text ?? '') : (typeof it?.content === 'string' ? [it.content] : []))
      .join('')
      || (typeof j?.output_text === 'string' ? j.output_text : '')
  }
  const c = j?.choices?.[0]?.message?.content ?? j?.choices?.[0]?.text ?? ''
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p: any) => p?.text ?? '').join('')
  return ''
}

export async function requestSudoInsightText(provider: ProviderProfile, prompt: string, signal?: AbortSignal): Promise<string> {
  const profile: ProviderProfile = { ...provider, thinking: 'off' }
  const body = buildRequestBodyOff(profile, prompt)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), SUDO_INSIGHT_TIMEOUT_MS)
  const onOuter = () => ctrl.abort()
  if (signal) {
    if (signal.aborted) ctrl.abort()
    else signal.addEventListener('abort', onOuter, { once: true })
  }
  try {
    const path = provider.apiStyle === 'responses' ? '/responses' : '/chat/completions'
    const res = await fetch(providerEndpoint(profile, path), {
      method: 'POST',
      headers: providerHeaders(profile, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 180)}`)
    }
    const j: any = await res.json()
    const text = responseText(profile, j).trim()
    if (!text) throw new Error('审核模型返回空内容')
    return text
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onOuter)
  }
}

function buildRequestBodyOff(profile: ProviderProfile, prompt: string): any {
  return buildRequestBody(profile, [{ role: 'user', content: prompt }], undefined, { maxTokens: 1024 }, false)
}
