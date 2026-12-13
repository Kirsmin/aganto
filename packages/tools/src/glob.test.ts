import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { globTool } from './glob.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('Glob', () => {
  test('匹配相对路径列表，忽略 node_modules/.git', async () => {
    const dir = await makeTmpDir()
    await fs.mkdir(path.join(dir, 'src'), { recursive: true })
    await fs.mkdir(path.join(dir, 'node_modules/pkg'), { recursive: true })
    await fs.mkdir(path.join(dir, '.git'), { recursive: true })
    await fs.writeFile(path.join(dir, 'src/a.ts'), 'a')
    await fs.writeFile(path.join(dir, 'src/b.ts'), 'b')
    await fs.writeFile(path.join(dir, 'node_modules/pkg/c.ts'), 'c')
    await fs.writeFile(path.join(dir, '.git/d.ts'), 'd')
    const { ctx } = makeCtx(dir)
    const r = await globTool.execute({ pattern: '**/*.ts' }, ctx)
    expect(r.isError).toBeFalsy()
    const out = text(r).split('\n')
    expect(out.sort()).toEqual(['src/a.ts', 'src/b.ts'])
  })

  test('limit 生效并提示剩余数量', async () => {
    const dir = await makeTmpDir()
    for (let i = 0; i < 10; i++) {
      await fs.writeFile(path.join(dir, `f${String(i).padStart(2, '0')}.txt`), 'x')
    }
    const { ctx } = makeCtx(dir)
    const r = await globTool.execute({ pattern: '*.txt', limit: 3 }, ctx)
    const out = text(r)
    const paths = out.split('\n').filter((l) => l.endsWith('.txt'))
    expect(paths.length).toBe(3)
    expect(out).toContain('7 more matches not shown')
  })

  test('无匹配 → 良性提示（非错误）', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await globTool.execute({ pattern: '**/*.nope' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('No files matched')
  })

  test('按 mtime 排序（新→旧）', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'old.txt'), 'o')
    await new Promise((res) => setTimeout(res, 30))
    await fs.writeFile(path.join(dir, 'new.txt'), 'n')
    const { ctx } = makeCtx(dir)
    const r = await globTool.execute({ pattern: '*.txt' }, ctx)
    const out = text(r).split('\n')
    expect(out[0]).toBe('new.txt')
    expect(out[1]).toBe('old.txt')
  })
})
