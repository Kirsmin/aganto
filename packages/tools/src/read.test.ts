import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { readTool } from './read.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('Read', () => {
  test('带行号输出（     1→content 风格）并 markRead', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n')
    const { ctx, stub } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'a.txt' }, ctx)
    expect(r.isError).toBeFalsy()
    const lines = text(r).split('\n')
    expect(lines[0]).toBe('     1→one')
    expect(lines[1]).toBe('     2→two')
    expect(lines[2]).toBe('     3→three')
    expect(lines.length).toBe(3) // 末尾空行不计入
    expect(stub.readSet.has(path.join(dir, 'a.txt'))).toBe(true)
  })

  test('绝对路径也接受', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'abs.txt')
    await fs.writeFile(p, 'x\n')
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: p }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toBe('     1→x')
  })

  test('分页：limit/offset + PARTIAL 标记与分页指引', async () => {
    const dir = await makeTmpDir()
    const body = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n') + '\n'
    await fs.writeFile(path.join(dir, 'b.txt'), body)
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'b.txt', offset: 2, limit: 3 }, ctx)
    const t = text(r)
    expect(t).toContain('     2→line2')
    expect(t).toContain('     4→line4')
    expect(t).not.toContain('line5')
    expect(t).toContain('[PARTIAL]')
    expect(t).toContain('lines 2-4 of 10')
    expect(t).toContain('offset=5')
  })

  test('超过 256KB → PARTIAL 字节截断提示', async () => {
    const dir = await makeTmpDir()
    const big = Array.from({ length: 40000 }, (_, i) => `row-${i}-padding-padding`).join('\n') // >256KB
    await fs.writeFile(path.join(dir, 'big.txt'), big)
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'big.txt' }, ctx)
    const t = text(r)
    expect(t).toContain('[PARTIAL]')
    expect(t).toContain('256KB')
    // 默认 2000 行上限也生效
    expect(t.split('\n').filter((l) => /^\s+\d+→/.test(l)).length).toBeLessThanOrEqual(2001)
  })

  test('文件不存在 → isError', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'nope.txt' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('File not found')
  })
})
