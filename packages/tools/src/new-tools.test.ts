import { describe, test, expect } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { multiEditTool } from './multi-edit.js'
import { jobOutputTool } from './job-output.js'
import { jobKillTool } from './job-kill.js'
import { webFetchTool } from './web-fetch.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('MultiEdit', () => {
  test('多处替换一次原子写入；需先 Read', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'alpha beta gamma')
    const { ctx } = makeCtx(dir)
    const args = { file_path: 'f.txt', edits: [
      { old_string: 'alpha', new_string: 'ALPHA' },
      { old_string: 'gamma', new_string: 'GAMMA' },
    ] }
    const refused = await multiEditTool.execute(args, ctx)
    expect(refused.isError).toBe(true)
    ctx.services.markRead(p)
    const r = await multiEditTool.execute(args, ctx)
    expect(r.isError).toBeFalsy()
    expect(await fs.readFile(p, 'utf8')).toBe('ALPHA beta GAMMA')
    expect(text(r)).toContain('2 edits')
  })

  test('任一 edit 失配 → 全部不应用', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'one two')
    const { ctx } = makeCtx(dir)
    ctx.services.markRead(p)
    const r = await multiEditTool.execute({ file_path: 'f.txt', edits: [
      { old_string: 'one', new_string: 'ONE' },
      { old_string: 'missing', new_string: 'X' },
    ] }, ctx)
    expect(r.isError).toBe(true)
    expect(await fs.readFile(p, 'utf8')).toBe('one two')
  })

  test('顺序应用：后一个 edit 可见前一个结果', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'a')
    const { ctx } = makeCtx(dir)
    ctx.services.markRead(p)
    const r = await multiEditTool.execute({ file_path: 'f.txt', edits: [
      { old_string: 'a', new_string: 'b' },
      { old_string: 'b', new_string: 'c' },
    ] }, ctx)
    expect(r.isError).toBeFalsy()
    expect(await fs.readFile(p, 'utf8')).toBe('c')
  })
})

describe('job_output / job_kill', () => {
  test('读取 stub 输出与终止确认', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    await ctx.services.jobs.start('make build', dir, 30)
    const r = await jobOutputTool.execute({ job_id: 'job_1' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('make build')
    expect(text(r)).toContain('done')
    const k = await jobKillTool.execute({ job_id: 'job_1' }, ctx)
    expect(k.isError).toBeFalsy()
    expect(stub.jobs.length).toBe(1)
    const missing = await jobOutputTool.execute({ job_id: 'job_99' }, ctx)
    expect(missing.isError).toBe(true)
  })
})

describe('web_fetch 安全护栏', () => {
  test('拒绝非 http/私网/localhost', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect((await webFetchTool.execute({ url: 'file:///etc/passwd' }, ctx)).isError).toBe(true)
    expect((await webFetchTool.execute({ url: 'http://localhost:8080/x' }, ctx)).isError).toBe(true)
    expect((await webFetchTool.execute({ url: 'http://127.0.0.1/x' }, ctx)).isError).toBe(true)
    expect((await webFetchTool.execute({ url: 'http://192.168.1.1/x' }, ctx)).isError).toBe(true)
    expect((await webFetchTool.execute({ url: 'http://10.0.0.1/x' }, ctx)).isError).toBe(true)
    expect((await webFetchTool.execute({ url: 'not a url' }, ctx)).isError).toBe(true)
  })
})