import { createHash, randomBytes } from 'node:crypto'
import type { Store } from '@aganto/store'
import type { DeviceInfo } from '@aganto/schema'

export const COOKIE_NAME = 'aganto_device'

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/** 设备标签：从 User-Agent 解析浏览器名（Edge UA 含 Chrome、Chrome UA 含 Safari，故按特化优先判定） */
export function browserName(userAgent: string | undefined): string {
  const ua = userAgent ?? ''
  if (/\bEdg(?:e|A|iOS)?\//i.test(ua)) return 'Edge'
  if (/\bOPR\/|\bOpera\b/i.test(ua)) return 'Opera'
  if (/\b(?:Chrome|CriOS)\//i.test(ua)) return 'Chrome'
  if (/\b(?:Firefox|FxiOS)\//i.test(ua)) return 'Firefox'
  if (/\bSafari\//i.test(ua)) return 'Safari'
  return '未知浏览器'
}

export class Auth {
  constructor(private store: Store) {}

  /** 一次性 bootstrap token（一次性：首个设备绑定后作废） */
  newBootstrapToken(): string {
    const token = randomBytes(24).toString('base64url')
    this.store.kvSet('bootstrapToken', token)
    return token
  }

  peekToken(): string | null { return this.store.kvGet<string | null>('bootstrapToken', null) }

  consumeToken(token: string, fingerprint?: string, userAgent?: string): { cookie: string; device: DeviceInfo } | null {
    const expected = this.peekToken()
    if (!expected || token !== expected) return null
    const secret = randomBytes(32).toString('base64url')
    // 标签直接用浏览器名（可重名，UI 配合 createdAt 区分）
    const label = browserName(userAgent)
    const device = this.store.deviceCreate(sha256(secret), label, fingerprint)
    this.store.kvSet('bootstrapToken', null) // 作废
    return { cookie: `${device.id}.${secret}`, device }
  }

  deviceFromCookie(cookie: string | undefined): DeviceInfo | null {
    if (!cookie) return null
    const idx = cookie.indexOf('.')
    if (idx < 0) return null
    const secret = cookie.slice(idx + 1)
    return this.store.deviceBySecret(sha256(secret))
  }

  /** 指纹只作设备标签与异常信号，不作凭证 */
  fingerprint(headers: Headers): string {
    return sha256(`${headers.get('user-agent') ?? ''}|${headers.get('accept-language') ?? ''}`).slice(0, 12)
  }

  parseCookie(header: string | undefined, name: string): string | undefined {
    if (!header) return undefined
    for (const part of header.split(';')) {
      const [k, ...v] = part.trim().split('=')
      if (k === name) return v.join('=')
    }
    return undefined
  }
}
