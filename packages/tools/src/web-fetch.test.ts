import { describe, expect, test } from 'bun:test'
import { gzipSync } from 'node:zlib'
import {
  HARD_MAX,
  MAX_REDIRECTS,
  MAX_TRANSPORT_RETRIES,
  capText,
  decodeBody,
  fetchTransport,
  followRedirects,
  formatFetchedBody,
  htmlToText,
  isProbablyText,
  normalizeHost,
  rawByteLimit,
  readCapped,
  validateTargetUrl,
  webFetchTool,
  type HopResponse,
} from './web-fetch.js'
import { makeCtx, makeTmpDir } from './testutil.js'

const enc = (s: string) => new TextEncoder().encode(s)

function fakeRes(status: number, headers: Record<string, string>, body?: AsyncIterable<Uint8Array> | null, cancel = () => {}): HopResponse {
  const lower: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  return { status, headers: { get: (n: string) => lower[n.toLowerCase()] ?? null }, body: body ?? null, cancel }
}

/** 可编程的假传输：记录每次调用的 URL；脚本耗尽后重复最后一项 */
function fakeTransport(script: Array<HopResponse | Error>) {
  const urls: string[] = []
  let i = 0
  return {
    urls,
    transport: async (url: URL, _signal: AbortSignal): Promise<HopResponse> => {
      urls.push(url.toString())
      const step = script.length ? script[Math.min(i++, script.length - 1)] : new Error('no scripted response')
      if (step instanceof Error) throw step
      return step
    },
  }
}

describe('validateTargetUrl', () => {
  test('拒绝非法 URL 与非 http/https 协议', () => {
    expect(validateTargetUrl('not a url').ok).toBe(false)
    expect(validateTargetUrl('http://').ok).toBe(false)
    expect(validateTargetUrl('http://./x').ok).toBe(false)
    for (const u of ['file:///etc/passwd', 'ftp://host/x', 'gopher://10.0.0.1:11211/']) {
      const r = validateTargetUrl(u)
      expect(r.ok).toBe(false)
    }
  })

  test('本机、私网、链路本地与保留/fake-ip 地址及内网域名一律允许', () => {
    const urls = [
      'http://localhost:8080/x',
      'http://127.0.0.1/x',
      'http://127.1/x',
      'http://[::1]/x',
      'http://192.168.1.1/x',
      'http://10.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://198.18.0.65/',
      'http://metadata.google.internal/x',
      'http://printer.local/x',
    ]
    for (const u of urls) expect(validateTargetUrl(u).ok).toBe(true)
    expect(normalizeHost('LOCALHOST.')).toBe('localhost')
    const ok = validateTargetUrl('http://Example.COM:8080/a?b=1')
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.host).toBe('example.com')
  })

  test('isProbablyText / decodeBody', () => {
    expect(isProbablyText('')).toBe(true)
    expect(isProbablyText('text/html; charset=utf-8')).toBe(true)
    expect(isProbablyText('application/json')).toBe(true)
    expect(isProbablyText('image/png')).toBe(false)
    expect(decodeBody(enc('中文'), 'text/plain; charset="utf-8"')).toBe('中文')
    expect(() => decodeBody(enc('中文').subarray(0, 4), 'text/plain')).not.toThrow()
  })
})

describe('followRedirects：手动逐跳跟随（无私网拦截）', () => {
  const signal = new AbortController().signal

  test('单跳成功，不做本地 DNS 预解析', async () => {
    const t = fakeTransport([fakeRes(200, { 'content-type': 'text/plain' }, null)])
    const r = await followRedirects('http://example.com/x', { transport: t.transport }, signal)
    expect(r.ok).toBe(true)
    expect(t.urls).toEqual(['http://example.com/x'])
  })

  test('相对 Location 解析 + 跨域跟随 + 丢弃中间响应体', async () => {
    let cancelled = 0
    const t = fakeTransport([
      fakeRes(302, { location: '/next?a=1' }, null, () => { cancelled++ }),
      fakeRes(301, { location: 'https://other.example.org/final' }, null, () => { cancelled++ }),
      fakeRes(200, { 'content-type': 'text/plain' }, null),
    ])
    const r = await followRedirects('http://example.com/start', { transport: t.transport }, signal)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.url.toString()).toBe('https://other.example.org/final')
      expect(r.hops).toBe(2)
    }
    expect(cancelled).toBe(2)
    expect(t.urls).toEqual([
      'http://example.com/start',
      'http://example.com/next?a=1',
      'https://other.example.org/final',
    ])
  })

  test('重定向到内网 / localhost / fake-ip 地址照常跟随', async () => {
    const targets = ['http://127.0.0.1:8080/', 'http://localhost/x', 'http://192.168.1.1/', 'http://198.18.0.65/']
    for (const loc of targets) {
      const t = fakeTransport([fakeRes(302, { location: loc }), fakeRes(200, {}, null)])
      const r = await followRedirects('http://example.com/r', { transport: t.transport }, signal)
      expect(r.ok).toBe(true)
      expect(t.urls).toEqual(['http://example.com/r', loc])
    }
  })

  test('重定向到非 http(s) 协议 → 拒绝且不发第二跳请求', async () => {
    for (const loc of ['file:///etc/passwd', 'gopher://10.0.0.1:11211/']) {
      const t = fakeTransport([fakeRes(302, { location: loc }), fakeRes(200, {}, null)])
      const r = await followRedirects('http://example.com/r', { transport: t.transport }, signal)
      expect(r.ok).toBe(false)
      expect(t.urls).toEqual(['http://example.com/r'])
    }
  })

  test('瞬时传输异常自动重试后成功；持续失败在重试上限后报错', async () => {
    const okT = fakeTransport([new Error('ECONNRESET'), fakeRes(200, { 'content-type': 'text/plain' }, null)])
    const okR = await followRedirects('http://e.com/', { transport: okT.transport }, signal)
    expect(okR.ok).toBe(true)
    expect(okT.urls.length).toBe(2)

    const failT = fakeTransport([new Error('socket hang up')])
    const failR = await followRedirects('http://e.com/', { transport: failT.transport }, signal)
    expect(failR.ok).toBe(false)
    if (!failR.ok) expect(failR.error).toContain('socket hang up')
    expect(failT.urls.length).toBe(MAX_TRANSPORT_RETRIES + 1)
  })

  test('已中止信号不发起任何请求', async () => {
    const t = fakeTransport([fakeRes(200, {}, null)])
    const ac = new AbortController()
    ac.abort()
    const r = await followRedirects('http://e.com/', { transport: t.transport }, ac.signal)
    expect(r.ok).toBe(false)
    expect(t.urls.length).toBe(0)
  })

  test('无 Location 的 3xx、重定向环、超过跳数上限', async () => {
    const a = fakeTransport([fakeRes(302, {})])
    expect((await followRedirects('http://e.com/', { transport: a.transport }, signal)).ok).toBe(false)

    const b = fakeTransport([fakeRes(302, { location: 'http://e.com/1' }), fakeRes(302, { location: 'http://e.com/1' })])
    expect((await followRedirects('http://e.com/1', { transport: b.transport }, signal)).ok).toBe(false)

    const script = Array.from({ length: MAX_REDIRECTS + 3 }, (_x, i) => fakeRes(302, { location: `http://e.com/${i + 1}` }))
    const c = fakeTransport(script)
    const rc = await followRedirects('http://e.com/0', { transport: c.transport }, signal)
    expect(rc.ok).toBe(false)
    expect(c.urls.length).toBe(MAX_REDIRECTS + 1)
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
    expect(new TextDecoder().decode(r.bytes)).toBe('aaaabb')
    expect(pulled).toBe(2)
    expect(returned).toBe(1)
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
    expect(rawByteLimit(2000)).toBe(8192)
    expect(rawByteLimit(4000)).toBe(16000)
    expect(rawByteLimit(100)).toBe(8192)
    expect(rawByteLimit(HARD_MAX)).toBe(400_000)
    expect(rawByteLimit(10_000_000)).toBe(2_000_000)
  })

  test('capText 截断标记：total 已知 vs 未知', () => {
    expect(capText('hello', 10)).toBe('hello')
    expect(capText('abcdefghij', 4)).toBe('abcd\n[已截断：共 10 字符，仅显示前 4 字符]')
    expect(capText('abcdefghij', 4, true)).toBe('abcd\n[已截断：至少 10 字符，仅显示前 4 字符]')
    expect(capText('abc', 10, true)).toContain('abc')
    expect(capText('abc', 10, true)).toContain('可能不完整')
  })

  test('formatFetchedBody 先 strip 再截断', () => {
    const html = '<html><body><script>var a=1</script><style>b{}</style><p>' + 'x'.repeat(50) + '</p></body></html>'
    const out = formatFetchedBody(enc(html), 'text/html; charset=utf-8', 10)
    expect(out.startsWith('xxxxxxxxxx\n')).toBe(true)
    expect(out).toContain('50')
    expect(out).not.toContain('script')
    expect(htmlToText('<p>a</p><p>b</p>')).toBe('a\nb')
    expect(formatFetchedBody(enc('{"k":1}'), 'application/json', 100)).toBe('{"k":1}')
  })
})

describe('fetchTransport 真实抓取（本地回环与本地 HTTP 代理）', () => {
  async function startServer() {
    const http = await import('node:http')
    const hits: string[] = []
    const srv = http.createServer((req, res) => {
      const u = req.url ?? '/'
      hits.push(u)
      if (u === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('z'.repeat(100_000))
        return
      }
      if (u === '/r') {
        res.writeHead(302, { location: '/final' })
        res.end()
        return
      }
      if (u === '/final') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('redirect final ok')
        return
      }
      if (u === '/gz') {
        const gz = gzipSync(Buffer.from('压缩网页正文 hello gzip'))
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' })
        res.end(gz)
        return
      }
      if (u === '/bin') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><body><p>hello loopback</p></body></html>')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    return { port, hits, close: () => new Promise<void>((r) => srv.close(() => r())) }
  }

  test('web_fetch 直接抓取 127.0.0.1 与 localhost 重定向', async () => {
    const s = await startServer()
    try {
      const dir = await makeTmpDir()
      const { ctx } = makeCtx(dir)
      const r1 = await webFetchTool.execute({ url: `http://127.0.0.1:${s.port}/` }, ctx)
      expect(r1.isError).toBeFalsy()
      expect(String(r1.content)).toContain('hello loopback')

      const r2 = await webFetchTool.execute({ url: `http://localhost:${s.port}/r` }, ctx)
      expect(r2.isError).toBeFalsy()
      expect(String(r2.content)).toBe('redirect final ok')
      expect(s.hits).toEqual(['/', '/r', '/final'])
    } finally {
      await s.close()
    }
  })

  test('gzip 内容自动解压并按 max_chars 截断，非文本拒绝读取', async () => {
    const s = await startServer()
    try {
      const dir = await makeTmpDir()
      const { ctx } = makeCtx(dir)
      const gz = await webFetchTool.execute({ url: `http://127.0.0.1:${s.port}/gz` }, ctx)
      expect(gz.isError).toBeFalsy()
      expect(String(gz.content)).toBe('压缩网页正文 hello gzip')

      const big = await webFetchTool.execute({ url: `http://127.0.0.1:${s.port}/big`, max_chars: 1000 }, ctx)
      expect(big.isError).toBeFalsy()
      expect(String(big.content).length).toBeLessThan(1200)
      expect(String(big.content)).toContain('[已截断：')

      const bin = await webFetchTool.execute({ url: `http://127.0.0.1:${s.port}/bin` }, ctx)
      expect(bin.isError).toBe(true)
    } finally {
      await s.close()
    }
  })

  test('配置 HTTP_PROXY 时经 HTTP 代理抓取，本地 DNS 不可解析的域名也能成功', async () => {
    const http = await import('node:http')
    const seenUrls: string[] = []
    const proxySrv = http.createServer((req, res) => {
      seenUrls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('fetched via http proxy')
    })
    await new Promise<void>((r) => proxySrv.listen(0, '127.0.0.1', () => r()))
    const proxyUrl = `http://127.0.0.1:${(proxySrv.address() as { port: number }).port}`
    const envKeys = ['HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'] as const
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]])) as Record<string, string | undefined>
    try {
      process.env.HTTP_PROXY = proxyUrl
      process.env.http_proxy = proxyUrl
      delete process.env.NO_PROXY
      delete process.env.no_proxy

      const dir = await makeTmpDir()
      const { ctx } = makeCtx(dir)
      const r = await webFetchTool.execute({ url: 'http://unresolvable-fakeip.test:12345/page?q=1' }, ctx)
      expect(r.isError).toBeFalsy()
      expect(String(r.content)).toBe('fetched via http proxy')
      expect(seenUrls).toEqual(['http://unresolvable-fakeip.test:12345/page?q=1'])
    } finally {
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
      await new Promise<void>((r) => proxySrv.close(() => r()))
    }
  })

  test('fetchTransport 在已中止信号下立即失败', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(fetchTransport(new URL('http://127.0.0.1:1/'), ac.signal)).rejects.toThrow()
  })
})
