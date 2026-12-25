import { describe, expect, test } from 'bun:test'
import { bashTool } from './bash.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('Bash', () => {
  test('成功命令返回 stdout+stderr 合并', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await bashTool.execute({ command: 'echo out-msg; echo err-msg >&2' }, ctx)
    expect(r.isError).toBeFalsy()
    const t = text(r)
    expect(t).toContain('out-msg')
    expect(t).toContain('err-msg')
  })

  test('cwd 为 ctx.cwd', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await bashTool.execute({ command: 'pwd' }, ctx)
    // /tmp 在 macOS 上是 /private/tmp 的符号链接，用 realpath 对齐
    const real = await Bun.$`realpath ${dir}`.text()
    expect(text(r).trim() === dir.trim() || text(r).trim() === real.trim()).toBe(true)
  })

  test('非零退出码 → isError 但仍返回输出', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await bashTool.execute({ command: 'echo before-fail; exit 3' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('before-fail')
    expect(text(r)).toContain('[exit code: 3]')
  })

  test('超时杀进程组：timeout(ms) 生效且快速返回', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const t0 = Date.now()
    const r = await bashTool.execute({ command: 'sleep 30 & sleep 30', timeout: 400 }, ctx)
    const elapsed = Date.now() - t0
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('timed out')
    expect(elapsed).toBeLessThan(5000)
  })

  test('ctx.signal abort → 杀进程并返回 aborted 错误', async () => {
    const dir = await makeTmpDir()
    const ac = new AbortController()
    const { ctx } = makeCtx(dir, { signal: ac.signal })
    const p = bashTool.execute({ command: 'sleep 30' }, ctx)
    setTimeout(() => ac.abort(), 200)
    const t0 = Date.now()
    const r = await p
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('aborted')
    expect(Date.now() - t0).toBeLessThan(5000)
  })

  test('run_in_background → services.jobs.start', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    const r = await bashTool.execute({ command: 'make build', run_in_background: true, timeout: 30000 }, ctx)
    expect(r.isError).toBeFalsy()
    expect(stub.jobs.length).toBe(1)
    expect(stub.jobs[0]).toEqual({ command: 'make build', cwd: dir, timeoutSec: 30 })
    expect(text(r)).toContain('job_1')
  })

  test('resourceKeys：项目内命令 → cwd + cmd 键；越界路径被提取', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(bashTool.resourceKeys({ command: 'ls' }, ctx)).toEqual([dir, 'cmd:ls'])
    const keys = bashTool.resourceKeys({ command: 'cat /etc/passwd' }, ctx)
    expect(keys).toContain('/etc/passwd')
    const rel = bashTool.resourceKeys({ command: 'cat ../outside.txt' }, ctx)
    expect(rel.some((k) => k.startsWith('/') && !k.startsWith(dir) && !k.startsWith('cmd:'))).toBe(true)
  })
})
