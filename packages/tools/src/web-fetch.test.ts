import { describe, expect, test } from 'bun:test'
import {
  BLOCKED_HOST_SUFFIXES,
  HARD_MAX,
  MAX_REDIRECTS,
  capText,
  checkResolvedAddresses,
  decodeBody,
  followRedirects,
  formatFetchedBody,
  htmlToText,
  isBlockedHostName,
  isPrivateAddress,
  isPrivateIPv4,
  isProbablyText,
  normalizeHost,
  parseIPv4ToInt,
  parseIPv6ToBytes,
  pinnedTransport,
  rawByteLimit,
  readCapped,
  validateTargetUrl,
  webFetchTool,
  type Addr,
  type HopResponse,
} from './web-fetch.js'
import { makeCtx, makeTmpDir } from './testutil.js'

const enc = (s: string) => new TextEncoder().encode(s)

function fakeRes(status: number, headers: Record<string, string>, body?: AsyncIterable<Uint8Array> | null, cancel = () => {}): HopResponse {
  const lower: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  return { status, headers: { get: (n: string) => lower[n.toLowerCase()] ?? null }, body: body ?? null, cancel }
}

/** 可编程的假传输：按顺序返回响应，记录每次调用的 url 与 pins */
function fakeTransport(script: Array<HopResponse | Error>) {
  const calls: Array<{ url: string; pins: Addr[] }> = []
  let i = 0
  return {
    calls,
    transport: async (url: URL, _signal: AbortSignal, pins: Addr[]) => {
      const step = script[i++]
      if (!step) throw new Error(`no scripted response for hop ${i} (${url})`)
      if (step instanceof Error) throw step
      calls.push({ url: url.toString(), pins })
      return step
    },
  }
}

const publicLookup = async (): Promise<Addr[]> => [{ address: '93.184.216.34', family: 4 }]

describe('isPrivateAddress', () => {
  test('IPv4 私网/保留段被拒', () => {
    for (const a of [
      '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '127.0.0.1', '127.9.9.9',
      '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.0.1', '100.64.0.1',
      '100.127.255.255', '192.0.0.1', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.19.0.1',
      '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    ]) {
      expect(isPrivateAddress(a)).toBe(true)
      expect(isPrivateIPv4(parseIPv4ToInt(a)!)).toBe(true)
    }
  })

  test('公网 IPv4 放行', () => {
    for (const a of ['8.8.8.8', '8.8.4.4', '93.184.216.34', '1.1.1.1', '172.32.0.1', '100.128.0.1', '192.0.100.1', '198.17.0.1']) {
      expect(isPrivateAddress(a)).toBe(false)
    }
  })

  test('IPv6 loopback / unspecified / IPv4-mapped / ULA / link-local', () => {
    expect(isPrivateAddress('::1')).toBe(true)
    expect(isPrivateAddress('::')).toBe(true)
    expect(isPrivateAddress('[::1]')).toBe(true)
    expect(isPrivateAddress('0:0:0:0:0:0:0:1')).toBe(true)
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateAddress('::FFFF:7f00:1')).toBe(true)
    expect(isPrivateAddress('[::ffff:169.254.169.254]')).toBe(true)
    expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false) // 映射形式但公网 → 由 IPv4 判定
    expect(isPrivateAddress('::10.0.0.1')).toBe(true) // IPv4-compatible
    expect(isPrivateAddress('fe80::1')).toBe(true)
    expect(isPrivateAddress('febf::1')).toBe(true)
    expect(isPrivateAddress('fc00::1')).toBe(true)
    expect(isPrivateAddress('fd12:3456::1')).toBe(true)
    expect(isPrivateAddress('ff02::1')).toBe(true)
    expect(isPrivateAddress('100::1')).toBe(true)
    expect(isPrivateAddress('2002:7f00:1::')).toBe(true) // 6to4 内嵌 127.0.0.1
    expect(isPrivateAddress('2002:0808:0808::')).toBe(false)
    expect(isPrivateAddress('2606:4700:4700::1111')).toBe(false)
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false)
  })

  test('压缩写法与畸形输入 fail closed', () => {
    expect(parseIPv4ToInt('127.1')).toBe(0x7f000001)
    expect(parseIPv4ToInt('1.2.300')).toBe(0x0102012c)
    expect(parseIPv4ToInt('1.256.1')).toBe(null)
    expect(parseIPv4ToInt('0x7f000001')).toBe(0x7f000001)
    expect(parseIPv4ToInt('2130706433')).toBe(2130706433)
    expect(parseIPv4ToInt('8.8.8.8')).toBe(134744072)
    expect(parseIPv4ToInt('example.com')).toBe(null)
    expect(parseIPv6ToBytes('::ffff:7f00:1')).toEqual(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0x7f, 0x00, 0x00, 0x01]))
    expect(parseIPv6ToBytes('1:2:3:4:5:6:7:8')).not.toBe(null)
    expect(parseIPv6ToBytes('1::2::3')).toBe(null)
    expect(parseIPv6ToBytes('1:2:3:4:5:6:7:8:9')).toBe(null)
    expect(isPrivateAddress('999.999.999.999')).toBe(true)
    expect(isPrivateAddress('1.2.3.4.5')).toBe(true)
    expect(isPrivateAddress('not:an:ip')).toBe(true)
    expect(isPrivateAddress('')).toBe(true)
    expect(isPrivateAddress('fe80::1%eth0')).toBe(true)
    expect(isPrivateAddress('localhost')).toBe(false) // 域名交由 DNS/后缀检查
  })

  test('保留域名后缀', () => {
    expect(isBlockedHostName('localhost')).toBe(true)
    expect(isBlockedHostName('LOCALHOST')).toBe(true)
    expect(isBlockedHostName('metadata.google.internal')).toBe(true)
    expect(isBlockedHostName('printer.local')).toBe(true)
    expect(normalizeHost('LOCALHOST.')).toBe('localhost')
    expect(isBlockedHostName('example.com')).toBe(false)
    expect(BLOCKED_HOST_SUFFIXES.length).toBeGreaterThan(2)
  })
})

describe('validateTargetUrl / checkResolvedAddresses', () => {
  test('协议与主机字面量', () => {
    expect(validateTargetUrl('not a url').ok).toBe(false)
    expect((validateTargetUrl('file:///etc/passwd') as any).error).toContain('only http/https')
    expect((validateTargetUrl('ftp://host/x') as any).error).toContain('only http/https')
    expect((validateTargetUrl('http://localhost:8080/x') as any).error).toContain('hostname')
    expect((validateTargetUrl('http://127.0.0.1/x') as any).error).toContain('private/localhost address')
    expect((validateTargetUrl('http://127.1/x') as any).error).toContain('private/localhost address')
    expect((validateTargetUrl('http://2130706433/') as any).error).toContain('private/localhost address')
    expect((validateTargetUrl('http://[::1]/x') as any).error).toContain('private/localhost address')
    expect((validateTargetUrl('http://[::ffff:7f00:1]/x') as any).error).toContain('private/localhost address')
    expect((validateTargetUrl('http://169.254.169.254/latest/meta-data/') as any).error).toContain('private/localhost address')
    expect((validateTargetUrl('http://LOCALHOST./x') as any).error).toContain('hostname')
    expect((validateTargetUrl('http://metadata.google.internal/x') as any).error).toContain('hostname')
    expect(validateTargetUrl('http://').ok).toBe(false)
    expect((validateTargetUrl('http://./x') as any).error).toContain('empty host')
    const ok = validateTargetUrl('http://Example.COM:8080/a?b=1')
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.host).toBe('example.com')
  })

  test('DNS 结果任一私网即拒', () => {
    expect(checkResolvedAddresses('a.com', [{ address: '8.8.8.8' }, { address: '2606:4700:4700::1111' }])).toBe(null)
    expect(checkResolvedAddresses('a.com', [{ address: '8.8.8.8' }, { address: '169.254.169.254' }])).toContain('private')
    expect(checkResolvedAddresses('a.com', [{ address: '::ffff:127.0.0.1' }])).toContain('private')
    expect(checkResolvedAddresses('a.com', [])).toContain('no address')
  })

  test('isProbablyText / decodeBody', () => {
    expect(isProbablyText('')).toBe(true)
    expect(isProbablyText('text/html; charset=utf-8')).toBe(true)
    expect(isProbablyText('application/json')).toBe(true)
    expect(isProbablyText('image/png')).toBe(false)
    expect(decodeBody(enc('中文'), 'text/plain; charset="utf-8"')).toBe('中文')
    // 截断到半个多字节字符也不应抛错
    expect(() => decodeBody(enc('中文').subarray(0, 4), 'text/plain')).not.toThrow()
  })
})

describe('followRedirects：逐跳 SSRF 校验', () => {
  const signal = new AbortController().signal

  test('单跳成功，且 transport 收到已校验的 pins', async () => {
    const t = fakeTransport([fakeRes(200, { 'content-type': 'text/plain' }, null)])
    const r = await followRedirects('http://example.com/x', { transport: t.transport, lookup: publicLookup }, signal)
    expect(r.ok).toBe(true)
    expect(t.calls.length).toBe(1)
    expect(t.calls[0].pins).toEqual([{ address: '93.184.216.34', family: 4 }])
  })

  test('相对 Location 解析 + 逐跳复检 + 丢弃中间响应体', async () => {
    let cancelled = 0
    const t = fakeTransport([
      fakeRes(302, { location: '/next?a=1' }, null, () => { cancelled++ }),
      fakeRes(301, { location: 'https://other.example.org/final' }, null, () => { cancelled++ }),
      fakeRes(200, { 'content-type': 'text/plain' }, null),
    ])
    const r = await followRedirects('http://example.com/start', { transport: t.transport, lookup: publicLookup }, signal)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.url.toString()).toBe('https://other.example.org/final')
      expect(r.hops).toBe(2)
    }
    expect(cancelled).toBe(2)
    expect(t.calls.map((c) => c.url)).toEqual([
      'http://example.com/start',
      'http://example.com/next?a=1',
      'https://other.example.org/final',
    ])
  })

  test('重定向到私网 / 内网域名 / 非法协议 → 拒绝且不再发请求', async () => {
    const cases: Array<[string, string]> = [
      ['http://169.254.169.254/latest/meta-data/', 'private/localhost address: 169.254.169.254'],
      ['http://127.0.0.1:6379/', 'private/localhost address: 127.0.0.1'],
      ['http://[::1]/', 'private/localhost address: ::1'],
      ['http://[::ffff:7f00:1]/', 'private/localhost address: ::ffff:7f00:1'],
      ['http://foo.internal/', 'private/localhost hostname: foo.internal'],
      ['https://100.64.0.1/', 'private/localhost address: 100.64.0.1'],
      ['file:///etc/passwd', 'only http/https'],
      ['gopher://10.0.0.1:11211/', 'only http/https'],
    ]
    for (const [loc, expectMsg] of cases) {
      const t = fakeTransport([fakeRes(302, { location: loc }), fakeRes(200, {}, null)])
      const r = await followRedirects('http://example.com/r', { transport: t.transport, lookup: publicLookup }, signal)
      expect(r.ok).toBe(false)
      expect((r as any).error).toContain(expectMsg)
      expect((r as any).error).toContain('redirect 1 from http://example.com/r')
      expect(t.calls.length).toBe(1) // 第二跳没有发出请求
    }
  })

  test('DNS  rebinding：解析出私网即拒，transport 不被调用', async () => {
    const t = fakeTransport([fakeRes(200, {}, null)])
    const r = await followRedirects('http://evil.example/x', { transport: t.transport, lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }] }, signal)
    expect(r.ok).toBe(false)
    expect((r as any).error).toContain('private')
    expect(t.calls.length).toBe(0)
  })

  test('解析失败 / 空结果 / 传输异常都转成错误', async () => {
    const t1 = fakeTransport([])
    const r1 = await followRedirects('http://nope.example/', { transport: t1.transport, lookup: async () => { throw new Error('ENOTFOUND') } }, signal)
    expect((r1 as any).error).toContain('cannot resolve nope.example')
    const t2 = fakeTransport([new Error('socket hang up')])
    const r2 = await followRedirects('http://nope.example/', { transport: t2.transport, lookup: publicLookup }, signal)
    expect((r2 as any).error).toContain('socket hang up')
    const t3 = fakeTransport([fakeRes(200, {}, null)])
    const r3 = await followRedirects('http://nope.example/', { transport: t3.transport, lookup: async () => [] }, signal)
    expect((r3 as any).error).toContain('no address')
  })

  test('无 Location 的 3xx、重定向环、超过跳数上限', async () => {
    const a = fakeTransport([fakeRes(302, {})])
    expect((await followRedirects('http://e.com/', { transport: a.transport, lookup: publicLookup }, signal) as any).error).toContain('without Location')

    const b = fakeTransport([fakeRes(302, { location: 'http://e.com/1' }), fakeRes(302, { location: 'http://e.com/1' })])
    expect((await followRedirects('http://e.com/1', { transport: b.transport, lookup: publicLookup }, signal) as any).error).toContain('redirect loop')

    const script = Array.from({ length: MAX_REDIRECTS + 3 }, (_x, i) => fakeRes(302, { location: `http://e.com/${i + 1}` }))
    const c = fakeTransport(script)
    const rc = await followRedirects('http://e.com/0', { transport: c.transport, lookup: publicLookup }, signal)
    expect(rc.ok).toBe(false)
    expect((rc as any).error).toContain(`too many redirects (limit ${MAX_REDIRECTS})`)
    expect(c.calls.length).toBe(MAX_REDIRECTS + 1) // 原始请求 + 最多 5 次跟随
  })
})

describe('流式读取与截断', () => {
  test('readCapped 到上限即停并取消流', async () => {
    let returned = 0
    let pulled = 0
    const chunks = [enc('aaaa'), enc('bbbb'), enc('cccc'), enc('dddd')]
    const body = {
      async *[Symbol.asyncIterator]() {
        try {
          for (const c of chunks) {
            pulled++
            yield c
          }
        } finally {
          returned++
        }
      },
    }
    const r = await readCapped(body, 6)
    expect(r.truncated).toBe(true)
    expect(r.bytes.length).toBe(6)
    expect(new TextDecoder().decode(r.bytes)).toBe('aaaabb') // 只取到上限，多余字节丢弃
    expect(pulled).toBe(2) // 第二个 chunk 触发上限后立即 break
    expect(returned).toBe(1) // 提前退出 → iterator.return() 取消底层流
  })

  test('readCapped 支持 ReadableStream 并 cancel reader', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc('x'.repeat(10)))
        controller.enqueue(enc('y'.repeat(10)))
        controller.enqueue(enc('z'.repeat(10)))
        controller.close()
      },
      cancel() {
        cancelled = true
      },
    })
    const r = await readCapped(stream, 12)
    expect(r.truncated).toBe(true)
    expect(r.bytes.length).toBe(12)
    expect(cancelled).toBe(true)
  })

  test('readCapped 全量读取不算截断；空 body 返回空', async () => {
    const small = { async *[Symbol.asyncIterator]() { yield enc('ab'); yield enc('cd'); yield new Uint8Array(0) } }
    const r = await readCapped(small, 100)
    expect(r.truncated).toBe(false)
    expect(new TextDecoder().decode(r.bytes)).toBe('abcd')
    const e = await readCapped(null, 10)
    expect(e.bytes.length).toBe(0)
    expect(e.truncated).toBe(false)
  })

  test('rawByteLimit：maxChars*4，兜底 8KB，硬顶 2MB', () => {
    expect(rawByteLimit(2000)).toBe(8192) // 兜底不低于 8KB
    expect(rawByteLimit(4000)).toBe(16000)
    expect(rawByteLimit(100)).toBe(8192)
    expect(rawByteLimit(HARD_MAX)).toBe(400_000)
    expect(rawByteLimit(10_000_000)).toBe(2_000_000)
  })

  test('capText 截断标记：total 已知 vs 未知', () => {
    expect(capText('hello', 10)).toBe('hello')
    expect(capText('abcdefghij', 4)).toBe('abcd\n[truncated: 10 chars total, showing first 4]')
    expect(capText('abcdefghij', 4, true)).toBe('abcd\n[truncated: at least 10+ chars total, showing first 4]')
    expect(capText('abc', 10, true)).toContain('raw byte cap reached')
  })

  test('formatFetchedBody 先 strip 再截断', () => {
    const html = '<html><body><script>var a=1</script><style>b{}</style><p>' + 'x'.repeat(50) + '</p></body></html>'
    const out = formatFetchedBody(enc(html), 'text/html; charset=utf-8', 10)
    expect(out.startsWith('xxxxxxxxxx\n')).toBe(true)
    expect(out).toContain('[truncated: 50 chars total, showing first 10]')
    expect(out).not.toContain('script')
    expect(htmlToText('<p>a</p><p>b</p>')).toBe('a\nb')
    expect(formatFetchedBody(enc('{"k":1}'), 'application/json', 100)).toBe('{"k":1}')
  })
})

describe('web_fetch 工具护栏（离线）', () => {
  test('非法 URL / 私网字面量在校验阶段被拒，不触发网络', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    for (const url of ['not a url', 'file:///etc/passwd', 'http://localhost:8080/x', 'http://127.0.0.1/x', 'http://192.168.1.1/x', 'http://10.0.0.1/x', 'http://[::1]/x', 'http://169.254.169.254/']) {
      const r = await webFetchTool.execute({ url }, ctx)
      expect(r.isError).toBe(true)
      expect(typeof r.content).toBe('string')
    }
  })

  test('abort 信号透传：已 abort 时不会成功返回', async () => {
    const dir = await makeTmpDir()
    const ac = new AbortController()
    ac.abort()
    const { ctx } = makeCtx(dir, { signal: ac.signal })
    const r = await webFetchTool.execute({ url: 'http://example.invalid/' }, ctx)
    expect(r.isError).toBe(true)
  })
})

describe('真实传输（node:http + IP pin，仅 loopback，不外联）', () => {
  async function startServer(): Promise<{ port: number; hits: string[]; close: () => void }> {
    const http = await import('node:http')
    const hits: string[] = []
    const srv = http.createServer((req, res) => {
      hits.push(req.url ?? '')
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('z'.repeat(100_000))
        return
      }
      if (req.url === '/r') {
        res.writeHead(302, { location: '/final' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html', 'x-test': 'ok' })
      res.end('<html><body><p>hello pinned</p></body></html>')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    return { port, hits, close: () => srv.close() }
  }

  test('自定义 lookup 生效：主机名不可解析也连到 pin 的 IP；body 是流', async () => {
    const s = await startServer()
    try {
      const ac = new AbortController()
      // 主机名故意用无法解析的名字 → 只有 pin 生效才能连上 127.0.0.1
      const res = await pinnedTransport(new URL(`http://pinned.invalid.example:${s.port}/big`), ac.signal, [{ address: '127.0.0.1', family: 4 }])
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/plain')
      expect(res.headers.get('x-test')).toBe(null)
      const read = await readCapped(res.body, 1000)
      expect(read.truncated).toBe(true)
      expect(read.bytes.length).toBe(1000) // 未把 100KB 全量读进内存
      res.cancel?.()
      expect(s.hits).toContain('/big')
    } finally {
      s.close()
    }
  })

  test('3xx 不自动跟随（交给 followRedirects 逐跳校验）', async () => {
    const s = await startServer()
    try {
      const res = await pinnedTransport(new URL(`http://127.0.0.1:${s.port}/r`), new AbortController().signal, [{ address: '127.0.0.1', family: 4 }])
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/final')
      res.cancel?.()
      expect(s.hits).toEqual(['/r']) // 未跟进第二跳
    } finally {
      s.close()
    }
  })

  test('abort 立即失败', async () => {
    const s = await startServer()
    try {
      const ac = new AbortController()
      ac.abort()
      const p = pinnedTransport(new URL(`http://127.0.0.1:${s.port}/big`), ac.signal, [{ address: '127.0.0.1', family: 4 }])
      await expect(p).rejects.toThrow()
    } finally {
      s.close()
    }
  })
})
