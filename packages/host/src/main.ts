import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { Store } from '@aganto/store'

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const first = process.argv[2] ?? 'serve'
if (first === '--help' || first === '-h' || first === 'help') {
  console.log('用法: aganto [serve|link] [--data-dir DIR] [--bind ADDR] [--port N]')
  process.exit(0)
}
const command = first.startsWith('-') ? 'serve' : first
const dataDir = argOf('--data-dir') ?? process.env.AGANTO_DATA_DIR ?? path.join(os.homedir(), '.aganto')
fs.mkdirSync(dataDir, { recursive: true })

if (command === 'link') {
  // aganto link：重新打印当前链接（生成新一次性 token）
  const instancePath = path.join(dataDir, 'instance.json')
  if (!fs.existsSync(instancePath)) { console.error('aganto 未在运行'); process.exit(1) }
  const instance = JSON.parse(fs.readFileSync(instancePath, 'utf8'))
  const store = new Store(dataDir)
  const auth = new Auth(store)
  const token = auth.newBootstrapToken()
  console.log(`http://${instance.bind}:${instance.port}/?token=${token}`)
  store.close()
  process.exit(0)
}

// ---------- serve ----------
// 单二进制：内嵌 rg 解出到 dataDir/bin（包内二进制在编译产物中不可达）
try {
  const { grepBackend, setRgPath } = await import('@aganto/tools')
  if (grepBackend() !== 'ripgrep') {
    const rgMod = await import('./rg-embed.generated.js')
    const embedded = rgMod.default
    if (embedded) {
      const dest = path.join(dataDir, 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg')
      if (!fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, new Uint8Array(await Bun.file(embedded).arrayBuffer()))
        fs.chmodSync(dest, 0o755)
      }
      setRgPath(dest)
    }
  }
} catch { /* dev 模式包内 rg 可用 */ }

// 实例锁：同 dataDir 已有存活实例 → 拒绝启动第二个（防双写/双队列推进）
{
  const instancePath = path.join(dataDir, 'instance.json')
  if (fs.existsSync(instancePath)) {
    try {
      const inst = JSON.parse(fs.readFileSync(instancePath, 'utf8'))
      if (inst.pid && inst.pid !== process.pid) {
        let alive = false
        try { process.kill(inst.pid, 0); alive = true } catch { /* stale */ }
        if (alive) {
          console.error(`aganto 已在运行（pid ${inst.pid}，端口 ${inst.port}）。重新获取链接：aganto link`)
          process.exit(1)
        }
      }
    } catch { /* 损坏的 instance.json → 覆盖 */ }
  }
}

const host = new Host({ dataDir })
const settings = host.config.settings
const bind = argOf('--bind') ?? settings.bind
let port = Number(argOf('--port') ?? settings.port)
if (bind === '0.0.0.0') console.warn('⚠ 绑定 0.0.0.0：明文 HTTP 暴露局域网，风险自负')

const uiDist = path.resolve(import.meta.dir, '../../ui/dist')
let embedMap: Record<string, string> = {}
try {
  const mod = await import('./ui-embed.generated.js')
  embedMap = mod.default ?? {}
} catch { /* dev 模式无 embed */ }

const auth = new Auth(host.store)
const token = auth.newBootstrapToken()

let server: ReturnType<typeof Bun.serve> | null = null
for (let attempt = 0; attempt < 20; attempt++) {
  try {
    const { app, websocket } = buildApp(host, { uiDist, embedMap, bind, port })
    server = Bun.serve({ hostname: bind, port, fetch: app.fetch, websocket, idleTimeout: 120 })
    break
  } catch (err: any) {
    if (String(err?.message ?? err).includes('port') || err?.code === 'EADDRINUSE') { port++; continue }
    throw err
  }
}
if (!server) { console.error('找不到可用端口'); process.exit(1) }

fs.writeFileSync(path.join(dataDir, 'instance.json'), JSON.stringify({ bind, port, pid: process.pid }))
console.log(`Agento 已启动`)
console.log(`http://${bind}:${port}/?token=${token}`)

host.recoverOnStartup()
await host.supervisor.warmAutoStart()

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  try { fs.unlinkSync(path.join(dataDir, 'instance.json')) } catch {}
  try { await host.shutdown(5000) } catch { try { host.close() } catch {} }
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
