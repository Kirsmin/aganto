import * as dns from 'node:dns/promises'
import * as http from 'node:http'
import * as https from 'node:https'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.web_fetch>

export const DEFAULT_MAX = 20_000
export const HARD_MAX = 100_000
/** 最多手动跟随的重定向跳数（每一跳都重新校验协议/主机/DNS） */
export const MAX_REDIRECTS = 5
/** 原始字节读取上限的下限与上限（先按字节封顶再 strip/截断，避免整页进内存） */
export const RAW_BYTE_FLOOR = 8192
export const RAW_BYTE_CEIL = 2_000_000
const PER_HOP_TIMEOUT_MS = 30_000
const USER_AGENT = 'aganto/1.0 (+local agent web_fetch)'
const ACCEPT = 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5'

/* ------------------------------ IP / 私网判定 ------------------------------ */

/** 单段：十进制 / 八进制(0…) / 十六进制(0x…)，inet_aton 语义 */
function parseNumPart(part: string, max: number): number | null {
  if (!part.length) return null
  let n: number | null = null
  if (/^0[xX][0-9a-fA-F]+$/.test(part)) n = parseInt(part.slice(2), 16)
  else if (/^0[0-7]+$/.test(part)) n = parseInt(part.slice(1), 8)
  else if (/^\d+$/.test(part)) n = Number(part)
  if (n == null || !Number.isFinite(n) || n < 0 || n > max) return null
  return n
}

/** IPv4（含 127.1 / 0x7f000001 / 2130706433 等压缩写法）→ 32 位整数；非 IPv4 字面量返回 null */
export function parseIPv4ToInt(input: string): number | null {
  const host = input.trim()
  if (!host || /[^\w.]/.test(host) || !/\d/.test(host)) return null
  const parts = host.split('.')
  if (!parts.length || parts.length > 4) return null
  // inet_aton 语义：末段可吃掉剩余字节（127.1 == 127.0.0.1），中间段必须 ≤255
  let out = 0
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1
    const n = parseNumPart(parts[i], isLast ? Math.pow(256, 4 - i) - 1 : 255)
    if (n == null) return null
    out = isLast ? out + n : out + n * Math.pow(256, 3 - i)
  }
  return out >>> 0
}

/** IPv6 → 16 字节（支持 :: 压缩与尾部 IPv4，如 ::ffff:127.0.0.1 / ::ffff:7f00:1） */
export function parseIPv6ToBytes(input: string): Uint8Array | null {
  let s = input.trim().toLowerCase()
  if (!s.includes(':')) return null
  const lastColon = s.lastIndexOf(':')
  const tail = s.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = parseIPv4ToInt(tail)
    if (v4 == null) return null
    s = `${s.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`
  }
  const parseGroups = (chunk: string): number[] | null => {
    if (!chunk.length) return []
    const out: number[] = []
    for (const p of chunk.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null
      out.push(parseInt(p, 16))
    }
    return out
  }
  const toBytes = (groups: number[]): Uint8Array => {
    const out = new Uint8Array(16)
    groups.forEach((g, i) => {
      out[i * 2] = (g >> 8) & 0xff
      out[i * 2 + 1] = g & 0xff
    })
    return out
  }
  const dz = s.indexOf('::')
  if (dz < 0) {
    const groups = parseGroups(s)
    if (!groups || groups.length !== 8) return null
    return toBytes(groups)
  }
  if (s.indexOf('::', dz + 2) >= 0) return null // 只允许一个 '::'
  const head = parseGroups(s.slice(0, dz))
  const last = parseGroups(s.slice(dz + 2))
  if (!head || !last) return null
  const fill = 8 - head.length - last.length
  if (fill < 0) return null
  return toBytes([...head, ...new Array(fill).fill(0), ...last])
}

/** IPv4 私网/保留段（RFC1918 + loopback + link-local + CGNAT + 文档/测试段 + 组播/保留） */
export function isPrivateIPv4(n: number): boolean {
  const o1 = (n >>> 24) & 0xff
  const o2 = (n >>> 16) & 0xff
  const o3 = (n >>> 8) & 0xff
  if (o1 === 0 || o1 === 10 || o1 === 127) return true // 0/8, 10/8, 127/8
  if (o1 === 169 && o2 === 254) return true // link-local（含 169.254.169.254 云 metadata）
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true // 172.16/12
  if (o1 === 192 && o2 === 168) return true // 192.168/16
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true // CGNAT 100.64/10
  if (o1 === 192 && o2 === 0 && (o3 === 0 || o3 === 2 || o3 === 3)) return true // 192.0.0/24, TEST-NET-1
  if (o1 === 192 && o2 === 88 && o3 === 99) return true // 6to4 relay anycast
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return true // 198.18/15 benchmarking
  if (o1 === 198 && o2 === 51 && o3 === 100) return true // TEST-NET-2
  if (o1 === 203 && o2 === 0 && o3 === 113) return true // TEST-NET-3
  if (o1 >= 224 && o1 <= 239) return true // 组播
  if (o1 >= 240) return true // 保留（含 255.255.255.255）
  return false
}

function v4FromBytes(b: Uint8Array, at: number): number {
  return (((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0)
}
function isZeroRun(b: Uint8Array, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (b[i] !== 0) return false
  return true
}

/** IPv6 私网/保留：::、::1、IPv4-mapped/compatible、fc00::/7、fe80::/10、ff00::/12、100::/64、2002::/16 */
export function isPrivateIPv6(b: Uint8Array): boolean {
  if (isZeroRun(b, 0, 12)) return isPrivateIPv4(v4FromBytes(b, 12)) // ::/96（含 ::、::1）+ IPv4-compatible
  if (isZeroRun(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateIPv4(v4FromBytes(b, 12)) // ::ffff:0:0/96
  if ((b[0] & 0xfe) === 0xfc) return true // fc00::/7 ULA
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true // fe80::/10 link-local
  if (b[0] === 0xff) return true // ff00::/12 multicast
  if (b[0] === 0x01 && b[1] === 0x00 && isZeroRun(b, 2, 8)) return true // 100::/64 discard-only
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIPv4(v4FromBytes(b, 2)) // 2002::/16 6to4 内嵌 IPv4
  return false
}

const NUMERICISH = /^[\d.]+$/

/**
 * 私网/保留地址判定（纯函数，便于单测）。
 * 返回 true = 必须拒绝；非 IP 字面量返回 false（由 DNS 解析后再逐一复检）。
 * 解析失败的“看起来像 IP”的输入按不安全处理（fail closed）。
 */
export function isPrivateAddress(addr: string): boolean {
  const raw = String(addr ?? '').trim().toLowerCase().replace(/^\[+/, '').replace(/\]+$/, '')
  if (!raw) return true
  const host = raw.split('%')[0] // 去掉 IPv6 zone id
  if (!host) return true
  const v4 = parseIPv4ToInt(host)
  if (v4 != null) return isPrivateIPv4(v4)
  const v6 = parseIPv6ToBytes(host)
  if (v6) return isPrivateIPv6(v6)
  if (NUMERICISH.test(host) || host.includes(':')) return true
  return false
}

/** 保留/内网域名后缀（localhost、mDNS、云内部域） */
export const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.test']

export function normalizeHost(hostname: string): string {
  return String(hostname ?? '').trim().toLowerCase().replace(/^\[+/, '').replace(/\]+$/, '').replace(/\.+$/, '').split('%')[0]
}

export function isBlockedHostName(hostname: string): boolean {
  const h = normalizeHost(hostname)
  if (!h) return true
  if (h === 'localhost' || h === 'localhost.localdomain') return true
  return BLOCKED_HOST_SUFFIXES.some((s) => h.endsWith(s))
}

/* --------------------------- URL / 解析结果校验 --------------------------- */

export type TargetCheck = { ok: true; url: URL; host: string } | { ok: false; error: string }

/** 协议与主机字面量校验（第一跳与每一跳重定向都调用） */
export function validateTargetUrl(raw: string): TargetCheck {
  let u: URL
  try {
    u = new URL(String(raw ?? '').trim())
  } catch {
    return { ok: false, error: `web_fetch failed: invalid URL: ${raw}` }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `web_fetch refused: only http/https allowed (got ${u.protocol})` }
  }
  const host = normalizeHost(u.hostname)
  if (!host) return { ok: false, error: 'web_fetch refused: empty host' }
  if (isBlockedHostName(host)) return { ok: false, error: `web_fetch refused: private/localhost hostname: ${host}` }
  if (isPrivateAddress(host)) return { ok: false, error: `web_fetch refused: private/localhost address: ${host}` }
  return { ok: true, url: u, host }
}

/** DNS 解析结果校验：所有地址都必须非私网（任一私网即拒绝） */
export function checkResolvedAddresses(host: string, addrs: Array<{ address: string }>): string | null {
  if (!addrs?.length) return `web_fetch refused: ${host} resolved to no address`
  const bad = addrs.filter((a) => isPrivateAddress(a.address)).map((a) => a.address)
  if (bad.length) return `web_fetch refused: ${host} resolves to private address(es): ${bad.join(', ')}`
  return null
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

export type Addr = { address: string; family: number }
export type LookupFn = (host: string) => Promise<Addr[]>
/** transport 必须把连接固定到 pins（已校验的非私网地址），避免 DNS rebinding */
export type TransportFn = (url: URL, signal: AbortSignal, pins: Addr[]) => Promise<HopResponse>

export interface FetchDeps {
  transport: TransportFn
  lookup: LookupFn
  maxRedirects?: number
}

export type ChainResult =
  | { ok: true; res: HopResponse; url: URL; hops: number }
  | { ok: false; error: string; hops: number }

const isRedirect = (status: number): boolean => status === 301 || status === 302 || status === 303 || status === 307 || status === 308

function msg(e: any): string {
  return String(e?.message ?? e ?? 'unknown error')
}

/**
 * 手动重定向循环（最多 maxRedirects 跳）：每跳重新做协议/主机/DNS 私网校验，
 * Location 相对解析；把校验通过的地址作为 pins 交给 transport（连接固定到该地址）。
 * 任一跳指向私网/内网域名/非法协议 → 直接拒绝，不发请求。
 */
export async function followRedirects(startUrl: string, deps: FetchDeps, signal: AbortSignal): Promise<ChainResult> {
  const maxRedirects = deps.maxRedirects ?? MAX_REDIRECTS
  const visited = new Set<string>()
  let current = validateTargetUrl(startUrl)

  for (let hop = 0; ; hop++) {
    if (!current.ok) return { ok: false, error: current.error, hops: hop }
    const url = current.url
    const key = url.toString()
    if (visited.has(key)) return { ok: false, error: `web_fetch refused: redirect loop at ${key}`, hops: hop }
    visited.add(key)

    let addrs: Addr[]
    try {
      addrs = await deps.lookup(current.host)
    } catch (e) {
      return { ok: false, error: `web_fetch failed: cannot resolve ${current.host}: ${msg(e)}`, hops: hop }
    }
    const bad = checkResolvedAddresses(current.host, addrs)
    if (bad) return { ok: false, error: bad, hops: hop }

    let res: HopResponse
    try {
      res = await deps.transport(url, signal, addrs.map((a) => ({ address: a.address, family: a.family })))
    } catch (e) {
      if (signal.aborted) return { ok: false, error: 'web_fetch aborted', hops: hop }
      return { ok: false, error: `web_fetch failed: ${msg(e)}`, hops: hop }
    }

    if (isRedirect(res.status)) {
      const loc = res.headers.get('location')
      res.cancel?.()
      if (!loc) return { ok: false, error: `web_fetch failed: HTTP ${res.status} without Location header`, hops: hop }
      if (hop >= maxRedirects) {
        return { ok: false, error: `web_fetch refused: too many redirects (limit ${maxRedirects})`, hops: hop }
      }
      let next: URL
      try {
        next = new URL(loc, url)
      } catch {
        return { ok: false, error: `web_fetch refused: invalid Location: ${loc}`, hops: hop }
      }
      current = validateTargetUrl(next.toString())
      if (!current.ok) {
        return { ok: false, error: `${current.error} (redirect ${hop + 1} from ${url})`, hops: hop }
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
  throw new Error('unsupported response body')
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
    return rawTruncated ? `${text}\n[truncated: raw byte cap reached before ${cap} chars, output may be incomplete]` : text
  }
  const total = rawTruncated ? `at least ${text.length}+` : `${text.length}`
  return `${text.slice(0, cap)}\n[truncated: ${total} chars total, showing first ${cap}]`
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

/* ------------------------------- 传输（IP 固定） ------------------------------- */

function headersLike(raw: Record<string, string | string[] | undefined>): HeadersLike {
  return {
    get(name: string): string | null {
      const v = raw[String(name).toLowerCase()]
      if (v == null) return null
      return Array.isArray(v) ? v.join(', ') : String(v)
    },
  }
}

export const systemLookup: LookupFn = async (host: string) => {
  const rows = await dns.lookup(host, { all: true, verbatim: true })
  return rows.map((r) => ({ address: r.address, family: Number(r.family) }))
}

/**
 * node:http/https 传输：自定义 lookup 只返回已校验的 pins，不再重新解析 DNS
 * → 校验与连接之间没有 rebinding 窗口。TLS SNI/证书校验仍用域名（host 传域名，不是 IP）。
 */
export const pinnedTransport: TransportFn = (url, signal, pins) =>
  new Promise<HopResponse>((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http
    const hostname = normalizeHost(url.hostname)
    const port = url.port ? Number(url.port) : undefined
    let settled = false
    const lookup = pins.length
      ? (_h: string, _opts: any, cb: any) => {
          cb(null, pins.map((p) => ({ address: p.address, family: p.family === 6 ? 6 : 4 })))
        }
      : undefined
    const req = lib.request(
      {
        hostname,
        port,
        path: `${url.pathname || '/'}${url.search}`,
        method: 'GET',
        lookup,
        headers: { 'user-agent': USER_AGENT, accept: ACCEPT, 'accept-encoding': 'identity' },
      } as http.RequestOptions,
      (res) => {
        settled = true
        resolve({
          status: res.statusCode ?? 0,
          headers: headersLike(res.headers),
          body: res as unknown as AsyncIterable<Uint8Array>,
          cancel: () => {
            try {
              res.destroy()
            } catch {}
          },
        })
      },
    )
    const onAbort = () => req.destroy(new Error('web_fetch aborted'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    req.setTimeout(PER_HOP_TIMEOUT_MS, () => {
      req.destroy(new Error(`web_fetch timed out after ${PER_HOP_TIMEOUT_MS}ms for ${url.host}`))
    })
    req.on('error', (e) => {
      signal.removeEventListener('abort', onAbort)
      if (!settled) reject(e)
    })
    req.on('close', () => signal.removeEventListener('abort', onAbort))
    req.end()
  })

/* --------------------------------- 工具定义 --------------------------------- */

export const webFetchTool: ToolDef = {
  name: 'web_fetch',
  description:
    'Fetch an http(s) URL and return its text content (HTML/XML is stripped to readable text). Read-only. Best-effort SSRF guard: only http/https, redirects are followed manually (max 5 hops) and every hop is re-checked — hostnames such as localhost/.local/.internal and any address that resolves to loopback, private, link-local (cloud metadata 169.254.169.254), CGNAT or reserved ranges is refused; the connection is pinned to the validated IP. The body is streamed with a hard byte cap (max_chars*4, max 2MB) and the output is truncated at max_chars (default 20000, hard cap 100000) with a marker. These checks are performed at request time and are not a security guarantee: DNS/NAT rebinding, proxy layers and unusual network setups can change reachability after validation.',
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
    const chain = await followRedirects(argv.url, { transport: pinnedTransport, lookup: systemLookup }, ctx.signal)
    if (!chain.ok) return errResult(chain.error)
    const { res, url } = chain
    try {
      if (res.status < 200 || res.status >= 300) {
        return errResult(`web_fetch failed: HTTP ${res.status} for ${url}`)
      }
      const ct = res.headers.get('content-type') ?? ''
      if (!isProbablyText(ct)) return errResult(`web_fetch refused: non-text content-type ${ct}`)
      const read = await readCapped(res.body, rawByteLimit(maxChars))
      const out = formatFetchedBody(read.bytes, ct, maxChars, read.truncated)
      return { content: await inlineOrBlob(out, ctx.services.blobPut) }
    } catch (e: any) {
      if (ctx.signal.aborted) return errResult('web_fetch aborted')
      return errResult(`web_fetch failed: ${msg(e)}`)
    } finally {
      res.cancel?.()
    }
  },
}
