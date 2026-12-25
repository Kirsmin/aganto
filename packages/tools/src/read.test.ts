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

  test('大文件按字符预算分页：真实总行数 + 下一页 offset，整页不超过模型可见上限', async () => {
    const dir = await makeTmpDir()
    const big = Array.from({ length: 40000 }, (_, i) => `row-${i}-padding-padding`).join('\n')
    await fs.writeFile(path.join(dir, 'big.txt'), big)
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'big.txt' }, ctx)
    const t = text(r)
    expect(t).toContain('[PARTIAL]')
    expect(t).toContain('of 40000')
    expect(t).toContain('Next: Read offset=')
    expect(t.length).toBeLessThanOrEqual(27000)
    const page = t.match(/Next: Read offset=(\d+)/)!
    const r2 = await readTool.execute({ file_path: 'big.txt', offset: Number(page[1]) }, ctx)
    expect(text(r2)).toMatch(/^\s+\d+→/)
    // 越界 offset 明确报错（不再给无效翻页建议）
    const r3 = await readTool.execute({ file_path: 'big.txt', offset: 999999 }, ctx)
    expect(r3.isError).toBe(true)
    expect(text(r3)).toContain('40000')
  })

  test('文件不存在 → isError', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'nope.txt' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('File not found')
  })

  test('png/jpg/webp/gif → 图片结果（blob 引用 + mediaType），字节完整入 blob', async () => {
    const dir = await makeTmpDir()
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0x01])
    const cases: Array<[string, string]> = [
      ['a.png', 'image/png'], ['b.JPG', 'image/jpeg'], ['c.jpeg', 'image/jpeg'], ['d.webp', 'image/webp'], ['e.gif', 'image/gif'],
    ]
    for (const [name, mediaType] of cases) {
      await fs.writeFile(path.join(dir, name), bytes)
      const { ctx, stub } = makeCtx(dir)
      const r = await readTool.execute({ file_path: name }, ctx)
      expect(r.isError).toBeFalsy()
      const c = r.content as any
      expect(c.kind).toBe('image')
      expect(c.mediaType).toBe(mediaType)
      expect(c.size).toBe(bytes.length)
      expect(c.path).toBe(path.join(dir, name))
      // stub blob 以 base64 存字节
      expect(Buffer.from(stub.blobs.get(c.blobRef)!, 'base64')).toEqual(Buffer.from(bytes))
      expect(stub.readSet.has(path.join(dir, name))).toBe(true)
    }
  })

  test('超过 8MB 图片 → isError；非图片扩展名仍按文本读', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'huge.png'), Buffer.alloc(8 * 1024 * 1024 + 1))
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'huge.png' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('Image too large')
    await fs.writeFile(path.join(dir, 'note.svg'), '<svg/>')
    const r2 = await readTool.execute({ file_path: 'note.svg' }, ctx)
    expect(typeof r2.content).toBe('string')
    expect(text(r2)).toContain('<svg/>')
  })
})
