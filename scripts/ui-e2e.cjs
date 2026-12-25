// UI E2E 统一入口：每个场景独立临时数据目录 + mock Host 服务器，结束后清理
// 用法：bun run test:e2e（可设 E2E_ONLY=smoke|deep 只跑一个）
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const root = path.resolve(__dirname, '..')
const only = process.env.E2E_ONLY || ''
const scenarios = [
  { tag: 'smoke', port: 7990, script: 'ui-e2e-smoke.cjs' },
  { tag: 'deep', port: 7991, script: 'ui-e2e-deep.cjs' },
].filter((s) => !only || s.tag === only)

function startServer(tag, port) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `aganto-e2e-${tag}-`))
  const child = spawn('bun', [
    path.join(root, 'scripts/ui-e2e-server.ts'), '--port', String(port),
    '--data-dir', path.join(base, 'data'), '--workspace', path.join(base, 'ws'),
  ], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error('E2E 服务器启动超时\n' + out)), 30000)
    child.stdout.on('data', (d) => {
      out += String(d)
      const m = out.match(/URL=(\S+)/)
      if (m) { clearTimeout(timer); resolve({ child, url: m[1], base }) }
    })
    child.stderr.on('data', (d) => process.stderr.write(d))
    child.on('exit', (code) => { if (!/URL=/.test(out)) { clearTimeout(timer); reject(new Error(`E2E 服务器退出 ${code}\n${out}`)) } })
  })
}

function runScript(script, url) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(root, 'scripts', script), url], { cwd: root, stdio: 'inherit', env: process.env })
    c.on('exit', (code) => resolve(code ?? 1))
  })
}

;(async () => {
  let failed = 0
  for (const s of scenarios) {
    const server = await startServer(s.tag, s.port)
    let code = 1
    try { code = await runScript(s.script, server.url) }
    finally {
      try { server.child.kill('SIGTERM') } catch {}
      try { fs.rmSync(server.base, { recursive: true, force: true }) } catch {}
    }
    console.log(`${code === 0 ? 'PASS' : 'FAIL'} e2e:${s.tag}`)
    if (code !== 0) failed++
  }
  process.exit(failed ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
