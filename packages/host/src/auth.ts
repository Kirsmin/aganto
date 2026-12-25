import { createHash, randomBytes } from 'node:crypto'
import type { Store } from '@aganto/store'
import type { DeviceInfo } from '@aganto/schema'

export const COOKIE_NAME = 'aganto_device'

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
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

  consumeToken(token: string, fingerprint?: string): { cookie: string; device: DeviceInfo } | null {
    const expected = this.peekToken()
    if (!expected || token !== expected) return null
    const secret = randomBytes(32).toString('base64url')
    // 标签按现有最大编号+1，避免撤销中间设备后重名
    const nums = this.store.deviceList().map((d) => Number((d.label.match(/^设备 (\d+)$/) ?? [])[1] ?? 0))
    const label = `设备 ${Math.max(0, ...nums) + 1}`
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
