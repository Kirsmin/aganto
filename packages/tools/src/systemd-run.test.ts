import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { makeTmpDir } from './testutil.js'
import { bashTool } from './bash.js'
import { makeCtx } from './testutil.js'
import { buildBashSpawnPlan, buildSystemdBashArgv, probeSystemdRun, resetSystemdRunCache } from './systemd-run.js'

afterEach(() => {
  delete process.env.AGANTO_SYSTEMD_RUN
  resetSystemdRunCache()
})

function text(r: any): string { return typeof r.content === 'string' ? r.content : r.content.preview }

describe('systemd-run Bash 文件系统隔离', () => {
  test('参数构造使用 transient service 而非 scope，包含只读挂载与 capabilities 约束', async () => {
    const root = await makeTmpDir('aganto-sd-argv-')
    const ro = buildSystemdBashArgv({ command: 'echo hi', cwd: root, mode: 'readonly', roots: [root], unit: 'aganto-ro-x.service', scope: 'user', systemdBin: '/usr/bin/systemd-run' })
    expect(ro).toContain('--pipe')
    expect(ro).not.toContain('--scope')
    expect(ro.join(' ')).toContain('ProtectSystem=strict')
    expect(ro.join(' ')).toContain('PrivateTmp=yes')
    expect(ro.join(' ')).toContain(`BindReadOnlyPaths=${root}:${root}`)
    expect(ro.join(' ')).not.toContain('unshare-net')

    const ws = buildSystemdBashArgv({ command: 'echo hi', cwd: root, mode: 'workspace', roots: [root], unit: 'aganto-ws-x.service', scope: 'user', systemdBin: '/usr/bin/systemd-run' })
    expect(ws.join(' ')).toContain(`BindPaths=${root}:${root}`)
  })

  test('真实 systemd-run：只读模式可运行静态白名单外的不改盘脚本，但完全写不了磁盘；/tmp 写入仅进内存盘', async () => {
    if (!(await probeSystemdRun())) return
    const ws = await makeTmpDir('aganto-sd-ro-ws-')
    const { ctx } = makeCtx(ws)
    ctx.bashSandbox = { mode: 'readonly', roots: [ws] }

    const py = await bashTool.execute({ command: `python3 -c 'print("PY_RO_OK", 40+2)'` }, ctx)
    expect(py.isError).toBeFalsy()
    expect(text(py)).toContain('PY_RO_OK 42')

    const target = path.join(ws, 'blocked.txt')
    const wr = await bashTool.execute({ command: `python3 -c "open('${target}', 'w').write('bad')"` }, ctx)
    expect(wr.isError).toBe(true)
    expect(fs.existsSync(target)).toBe(false)

    const ramName = `.aganto-ram-${crypto.randomUUID().slice(0, 8)}`
    const ram = await bashTool.execute({ command: `touch /tmp/${ramName} && test -f /tmp/${ramName} && echo RAM_OK` }, ctx)
    expect(ram.isError).toBeFalsy()
    expect(text(ram)).toContain('RAM_OK')
    expect(fs.existsSync(path.join('/tmp', ramName))).toBe(false)
  }, 30000)

  test('真实 systemd-run：工作区模式工作区可写、区外不可写，命令可直接执行', async () => {
    if (!(await probeSystemdRun())) return
    const base = await makeTmpDir('aganto-sd-ws-base-')
    const ws = path.join(base, 'ws')
    const outside = path.join(base, 'outside')
    fs.mkdirSync(ws); fs.mkdirSync(outside)
    const { ctx } = makeCtx(ws)
    ctx.bashSandbox = { mode: 'workspace', roots: [ws] }

    const ok = await bashTool.execute({ command: `echo workspace-data > in.txt && python3 -c "open('in2.txt','w').write('py-ok')"` }, ctx)
    expect(ok.isError).toBeFalsy()
    expect(fs.readFileSync(path.join(ws, 'in.txt'), 'utf8').trim()).toBe('workspace-data')
    expect(fs.readFileSync(path.join(ws, 'in2.txt'), 'utf8')).toBe('py-ok')

    const bad = await bashTool.execute({ command: `touch "${outside}/escape.txt"` }, ctx)
    expect(bad.isError).toBe(true)
    expect(fs.existsSync(path.join(outside, 'escape.txt'))).toBe(false)
  }, 30000)

  test('systemd-run 不可用时 fail-closed：只读模式非静态只读命令不裸跑', async () => {
    process.env.AGANTO_SYSTEMD_RUN = 'off'
    resetSystemdRunCache()
    const ws = await makeTmpDir('aganto-sd-off-')
    const plan = await buildBashSpawnPlan({
      command: 'touch should-not-run.txt', cwd: ws,
      sandbox: { mode: 'readonly', roots: [ws] },
    })
    expect(plan.ok).toBe(false)
    expect(fs.existsSync(path.join(ws, 'should-not-run.txt'))).toBe(false)
    const ro = await buildBashSpawnPlan({ command: 'ls', cwd: ws, sandbox: { mode: 'readonly', roots: [ws] } })
    expect(ro.ok).toBe(true)
  })
})
