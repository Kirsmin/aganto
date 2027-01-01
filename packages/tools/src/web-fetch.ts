import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.web_fetch>

export const DEFAULT_MAX = 20_000
export const HARD_MAX = 100_000
/** 最多手动跟随的重定向跳数（每一跳重新校验 http/https 协议） */
export const MAX_REDIRECTS = 5
/** 原始字节读取上限的下限与上限（先按字节封顶再 strip/截断，避免整页进内存） */
export const RAW_BYTE_FLOOR = 8192
export const RAW_BYTE_CEIL = 2_000_000
const PER_HOP_TIMEOUT_MS = 30_000
/** 单跳传输层异常（如代理冷连接 ECONNRESET/TLS EOF）的重试次数 */
export const MAX_TRANSPORT_RETRIES = 2
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ACCEPT = 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5'
const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en;q=0.8'

export function normalizeHost(hostname: string): string {
  return String(hostname ?? '').trim().toLowerCase().replace(/^\[+/, '').replace(/\]+$/, '').replace(/\.+$/, '').split('%')[0]
}

export type TargetCheck = { ok: true; url: URL; host: string } | { ok: false; error: string }

/** 仅校验 URL 合法性与 http/https 协议，不限制本机/内网/保留地址（第一跳与每一跳重定向都调用） */
export function validateTargetUrl(raw: string): TargetCheck {
  let u: URL
  try {
    u = new URL(String(raw ?? '').trim())
  } catch {
    return { ok: false, error: `无效的 URL：${raw}` }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `仅支持 http/https 协议（当前为 ${u.protocol}）` }
  }
  const host = normalizeHost(u.hostname)
  if (!host) return { ok: false, error: 'URL 缺少主机名' }
  return { ok: true, url: u, host }
}

/* ------------------------------- 逐跳跟随重定向 ------------------------------- */

export interface HeadersLike {
  get(name: string): string | null
}

export interface HopResponse {
  status: number
  headers: HeadersLike
  body: AsyncIterable<Uint8Array> | null
  cancel?: () => void
}

export type TransportFn = (url: URL, signal: AbortSignal) => Promise<HopResponse>

export interface FetchDeps {
  transport: TransportFn
  maxRedirects?: number
}

export type ChainResult =
  | { ok: true; res: HopResponse; url: URL; hops: number }
  | { ok: false; error: string; hops: number }

const isRedirect = (status: number): boolean => status === 301 || status === 302 || status === 303 || status === 307 || status === 308

function msg(e: any): string {
  return String(e?.message ?? e ?? 'unknown error')
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) { resolve(false); return }
    const onAbort = () => { clearTimeout(timer); resolve(false) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true) }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 手动重定向循环（最多 maxRedirects 跳）：仅校验 http/https 协议与重定向环，
 * Location 相对解析；不预解析 DNS、不按解析 IP 拦截（兼容 fake-ip TUN 与代理解析）。
 * 传输异常在未中止时对单跳做有限重试，容忍代理冷连接的偶发 ECONNRESET。
 */
export async function followRedirects(startUrl: string, deps: FetchDeps, signal: AbortSignal): Promise<ChainResult> {
  const maxRedirects = deps.maxRedirects ?? MAX_REDIRECTS
  const visited = new Set<string>()
  let current = validateTargetUrl(startUrl)

  for (let hop = 0; ; hop++) {
    if (!current.ok) return { ok: false, error: current.error, hops: hop }
    const url = current.url
    const key = url.toString()
    if (visited.has(key)) return { ok: false, error: `重定向循环：${key}`, hops: hop }
    visited.add(key)

    let res: HopResponse | undefined
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) return { ok: false, error: '抓取已中断', hops: hop }
      try {
        res = await deps.transport(url, signal)
        break
      } catch (e) {
        if (signal.aborted) return { ok: false, error: '抓取已中断', hops: hop }
        if (attempt >= MAX_TRANSPORT_RETRIES || !(await sleep(250 * (attempt + 1), signal))) {
          return { ok: false, error: `请求失败：${msg(e)}`, hops: hop }
        }
      }
    }

    if (isRedirect(res.status)) {
      const loc = res.headers.get('location')
      res.cancel?.()
      if (!loc) return { ok: false, error: `HTTP ${res.status} 重定向缺少 Location 响应头`, hops: hop }
      if (hop >= maxRedirects) {
        return { ok: false, error: `重定向次数过多（上限 ${maxRedirects} 次）`, hops: hop }
      }
      let next: URL
      try {
        next = new URL(loc, url)
      } catch {
        return { ok: false, error: `重定向地址无效（Location=${loc}）`, hops: hop }
      }
      current = validateTargetUrl(next.toString())
      if (!current.ok) {
        return { ok: false, error: `${current.error}（来自 ${url} 的第 ${hop + 1} 次重定向）`, hops: hop }
      }
      continue
    }

    return { ok: true, res, url, hops: hop }
  }
}

/* --------------------------------- 流式上限 --------------------------------- */

function toAsyncIterable(body: any): AsyncIterable<Uint8Array> {
  if (body && typeof body[Symbol.asyncIterator] === 'function') return body
  if (body && typeof body.getReader === 'function') {
    return {
      async *[Symbol.asyncIterator]() {
        const reader = body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) return
            if (value != null) yield value
          }
        } finally {
          try {
            await reader.cancel()
          } catch {}
        }
      },
    }
  }
  throw new Error('不支持的响应体类型')
}

/**
 * 按字节上限流式读取：达到 maxBytes 立即停止并取消底层流（不整页进内存）。
 * truncated=true 表示远端还有更多内容未读。
 */
export async function readCapped(body: AsyncIterable<Uint8Array> | any, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const limit = Math.max(0, Math.floor(maxBytes))
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  if (body == null) return { bytes: new Uint8Array(0), truncated: false }
  const it = toAsyncIterable(body)
  loop: for await (const c of it) {
    const value = c as Uint8Array
    if (!value?.length) continue
    const remain = limit - total
    if (value.length > remain) {
      if (remain > 0) chunks.push(value.subarray(0, remain))
      total = Math.min(limit, total + remain)
      truncated = true
      break loop
    }
    chunks.push(value)
    total += value.length
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return { bytes: out, truncated }
}

/** 先按原始字节封顶读取（maxChars*4，兜底 8KB，硬顶 2MB），避免 HTML strip 后不足 maxChars */
export function rawByteLimit(maxChars: number): number {
  return Math.min(Math.max(Math.floor(maxChars) * 4, RAW_BYTE_FLOOR), RAW_BYTE_CEIL)
}

export function isProbablyText(contentType: string): boolean {
  return !contentType || /text|json|xml|javascript/i.test(contentType)
}

export function decodeBody(bytes: Uint8Array, contentType: string): string {
  const m = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)
  const label = (m?.[1] ?? 'utf-8').toLowerCase()
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes)
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  }
}

/** 截断标记：total 已知写实际长度；原始字节被封顶时写 "at least N+" */
export function capText(text: string, maxChars: number, rawTruncated = false): string {
  const cap = Math.max(0, Math.floor(maxChars))
  if (text.length <= cap) {
    return rawTruncated ? `${text}\n[已截断：达到原始字节读取上限，输出可能不完整]` : text
  }
  const total = rawTruncated ? `至少 ${text.length}` : `共 ${text.length}`
  return `${text.slice(0, cap)}\n[已截断：${total} 字符，仅显示前 ${cap} 字符]`
}

/** 解码 → （html/xml）strip 标签 → 截断到 maxChars */
export function formatFetchedBody(bytes: Uint8Array, contentType: string, maxChars: number, rawTruncated = false): string {
  const decoded = decodeBody(bytes, contentType)
  const stripped = /html|xml/i.test(contentType) ? htmlToText(decoded) : decoded
  return capText(stripped, maxChars, rawTruncated)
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

/* --------------------------------- 传输 --------------------------------- */

/**
 * 原生 fetch 传输（Bun fetch 自动遵循 HTTP_PROXY/HTTPS_PROXY/NO_PROXY 与全局 TUN）：
 * - 不做本地预解析 DNS，代理解析远端域名时即使本地 DNS 失败/污染也能抓取；
 * - redirect: 'manual' 交由 followRedirects 逐跳跟随；
 * - 自动解压 gzip/br/deflate，body 流式返回；cancel 中止连接并清理计时器/监听器。
 */
export const fetchTransport: TransportFn = async (url, signal) => {
  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; ctrl.abort() }, PER_HOP_TIMEOUT_MS)
  const onAbort = () => { ctrl.abort() }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })

  const cleanup = () => {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }

  let res: Response
  try {
    res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept: ACCEPT, 'accept-language': ACCEPT_LANGUAGE },
      signal: ctrl.signal,
    })
  } catch (e) {
    cleanup()
    if (signal.aborted) throw e
    if (timedOut) throw new Error(`请求超时（${PER_HOP_TIMEOUT_MS}ms）：${url.host}`)
    throw e
  }

  return {
    status: res.status,
    headers: res.headers,
    body: (res.body as unknown as AsyncIterable<Uint8Array> | null) ?? null,
    cancel: () => {
      cleanup()
      try { ctrl.abort() } catch {}
    },
  }
}

/* --------------------------------- 工具定义 --------------------------------- */

export const webFetchTool: ToolDef = {
  name: 'web_fetch',
  description:
    'Fetch an http(s) URL and return its text content (HTML/XML is stripped to readable text). Read-only. Supports any http(s) host including loopback, private and reserved IPs (no IP/hostname blocking), and works behind global proxies including fake-ip DNS (198.18.x.x). Honors HTTP_PROXY/HTTPS_PROXY/NO_PROXY environment proxies with remote DNS resolution. Redirects are followed manually (max 5 hops). The body is streamed with automatic gzip/br/deflate decompression and a hard byte cap (max_chars*4, max 2MB), and output is truncated at max_chars (default 20000, hard cap 100000) with a marker.',
  params: ToolParams.web_fetch,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(argv: Args): string[] {
    // 网络资源键：完整 URL（含 query），供权限门/审批卡展示
    return [String(argv.url ?? '')]
  },
  intentFor(argv: Args) {
    return { kind: 'network', resourceKeys: [String(argv.url ?? '')], summary: `抓取网页 ${argv.url}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const maxChars = Math.min(argv.max_chars ?? DEFAULT_MAX, HARD_MAX)
    const chain = await followRedirects(argv.url, { transport: fetchTransport }, ctx.signal)
    if (!chain.ok) return errResult(chain.error)
    const { res, url } = chain
    try {
      if (res.status < 200 || res.status >= 300) {
        return errResult(`抓取失败：HTTP ${res.status}（${url}）`)
      }
      const ct = res.headers.get('content-type') ?? ''
      if (!isProbablyText(ct)) return errResult(`已拒绝读取：非文本内容（content-type: ${ct}）`)
      const read = await readCapped(res.body, rawByteLimit(maxChars))
      const out = formatFetchedBody(read.bytes, ct, maxChars, read.truncated)
      return { content: await inlineOrBlob(out, ctx.services.blobPut) }
    } catch (e: any) {
      if (ctx.signal.aborted) return errResult('抓取已中断')
      return errResult(`抓取失败：${msg(e)}`)
    } finally {
      res.cancel?.()
    }
  },
}
