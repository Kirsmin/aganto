import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { Host } from './host.js'
import { buildApp } from './server.js'
import { Auth } from './auth.js'
import { Store } from '@aganto/store'
import { createHash } from 'node:crypto'
import { acquireInstanceLock, releaseInstanceLock, readInstance, writeInstanceInfo, readProcStartTicks } from './instance.js'

function argOf(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const first = process.argv[2] ?? 'serve'
if (first === '--help' || first === '-h' || first === 'help') {
  console.log('用法: aganto [serve|link|run] [--data-dir DIR] [--bind ADDR] [--port N]')
  console.log('      aganto run -p "任务描述" [--json] [--project DIR] [--permission manual|auto|full] [--max-steps N]')
  process.exit(0)
}
const command = first.startsWith('-') ? 'serve' : first
const dataDir = argOf('--data-dir') ?? process.env.AGANTO_DATA_DIR ?? path.join(os.homedir(), '.aganto')
fs.mkdirSync(dataDir, { recursive: true })

if (command === 'run') {
  // 无头 CLI：进程内 Host（不启 HTTP），非交互审批默认拒绝
  const { runCli } = await import('./cli.js')
  process.exit(await runCli(process.argv.slice(2), dataDir))
}

if (command === 'link') {
  // aganto link：重新打印当前链接（生成新一次性 token）
  const instance = readInstance(dataDir)
  if (!instance) { console.error('aganto 未在运行'); process.exit(1) }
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
      const want = new Uint8Array(await Bun.file(embedded).arrayBuffer())
      const wantHash = createHash('sha256').update(want).digest('hex')
      let needWrite = true
      try {
        if (fs.existsSync(dest)) {
          const cur = fs.readFileSync(dest)
          needWrite = cur.length !== want.length || createHash('sha256').update(cur).digest('hex') !== wantHash
        }
      } catch { needWrite = true }
      if (needWrite) {
        // 版本/hash 校验后原子覆盖：升级或损坏时自愈
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        const tmp = dest + '.tmp' + process.pid
        fs.writeFileSync(tmp, want)
        fs.chmodSync(tmp, 0o755)
        fs.renameSync(tmp, dest)
      }
      setRgPath(dest)
    }
  }
} catch { /* dev 模式包内 rg 可用 */ }

// 实例锁：原子 wx 锁文件 + pid/启动时间校验（防双进程写同一 DB / PID 复用误判）
const lockMeta = { bind: argOf('--bind') ?? '127.0.0.1', port: Number(argOf('--port') ?? 7887) }
{
  const lock = acquireInstanceLock(dataDir, lockMeta)
  if (!lock.ok) {
    console.error(`aganto 已在运行（pid ${lock.info.pid}，端口 ${lock.info.port}）。重新获取链接：aganto link`)
    process.exit(1)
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

const { app, websocket } = buildApp(host, { uiDist, embedMap, bind, port })
let server: ReturnType<typeof Bun.serve>
try {
  server = Bun.serve({ hostname: bind, port, fetch: app.fetch, websocket, idleTimeout: 120 })
} catch (err: any) {
  // 端口冲突不再静默 +1（可能连到别的实例/DB）：明确报错退出
  const inUse = err?.code === 'EADDRINUSE' || String(err?.message ?? err).includes('EADDRINUSE') || /port/i.test(String(err?.message ?? err))
  console.error(inUse
    ? `端口 ${port} 已被占用，请用 --port 指定其他端口（不会自动改端口以避免连到其他实例的数据）`
    : `启动失败：${err?.message ?? err}`)
  releaseInstanceLock(dataDir)
  try { host.close() } catch {}
  process.exit(1)
}
port = server.port ?? port
writeInstanceInfo(dataDir, { bind, port, pid: process.pid, startedAt: Date.now(), startTicks: readProcStartTicks(process.pid) })
console.log(`Agento 已启动`)
console.log(`http://${bind}:${port}/?token=${token}`)

host.recoverOnStartup()
await host.supervisor.warmAutoStart()
await host.mcp.warmAutoStart()

let shuttingDown = false
const shutdown = async () => {
  if (shuttingDown) return
  shuttingDown = true
  releaseInstanceLock(dataDir)
  try { await host.shutdown(5000) } catch { try { host.close() } catch {} }
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
