import * as dns from 'node:dns/promises'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.web_fetch>

const DEFAULT_MAX = 20_000
const HARD_MAX = 100_000

function isPrivateAddress(addr: string): boolean {
  const a = addr.toLowerCase()
  if (a === '::1' || a.startsWith('fe80') || a.startsWith('fc') || a.startsWith('fd')) return true
  const m = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (!m) return false
  const [n1, n2] = [Number(m[1]), Number(m[2])]
  return n1 === 0 || n1 === 127 || n1 === 10 ||
    (n1 === 172 && n2 >= 16 && n2 <= 31) ||
    (n1 === 192 && n2 === 168) ||
    (n1 === 169 && n2 === 254) ||
    (n1 === 100 && n2 >= 64 && n2 <= 127)
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export const webFetchTool: ToolDef = {
  name: 'web_fetch',
  description:
    'Fetch a public http(s) URL and return its text content (HTML is stripped to readable text). Read-only; private/localhost addresses are refused (SSRF guard). Output is capped at max_chars (default 20000, hard cap 100000) with a truncation marker.',
  params: ToolParams.web_fetch,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `抓取网页 ${argv.url}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    let u: URL
    try {
      u = new URL(argv.url)
    } catch {
      return errResult(`web_fetch failed: invalid URL: ${argv.url}`)
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return errResult(`web_fetch refused: only http/https allowed (got ${u.protocol})`)
    }
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || isPrivateAddress(host)) {
      return errResult(`web_fetch refused: private/localhost address: ${host}`)
    }
    // DNS 解析后逐一校验，防域名指向内网
    try {
      const addrs = await dns.lookup(host, { all: true })
      if (addrs.some((a) => isPrivateAddress(a.address))) {
        return errResult(`web_fetch refused: ${host} resolves to a private address`)
      }
    } catch (e: any) {
      return errResult(`web_fetch failed: cannot resolve ${host}: ${e?.message ?? e}`)
    }
    const maxChars = Math.min(argv.max_chars ?? DEFAULT_MAX, HARD_MAX)
    let res: Response
    try {
      res = await fetch(u.toString(), {
        signal: ctx.signal,
        redirect: 'follow',
        headers: { 'user-agent': 'aganto/1.0 (+local agent web_fetch)', accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' },
      })
    } catch (e: any) {
      if (ctx.signal.aborted) return errResult('web_fetch aborted')
      return errResult(`web_fetch failed: ${e?.message ?? e}`)
    }
    if (!res.ok) return errResult(`web_fetch failed: HTTP ${res.status} for ${u}`)
    const ct = res.headers.get('content-type') ?? ''
    if (!/text|json|xml|javascript/.test(ct) && ct) {
      return errResult(`web_fetch refused: non-text content-type ${ct}`)
    }
    let body = await res.text()
    if (/html|xml/.test(ct)) body = htmlToText(body)
    let out = body
    if (out.length > maxChars) out = out.slice(0, maxChars) + `\n[truncated: ${body.length} chars total, showing first ${maxChars}]`
    return { content: await inlineOrBlob(out, ctx.services.blobPut) }
  },
}