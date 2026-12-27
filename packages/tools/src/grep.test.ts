import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { grepTool, grepBackend } from './grep.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

// rg 与系统 grep 降级路径都支持这些用例（实现内自动降级），无需跳过
const backend = grepBackend()

describe(`Grep (backend=${backend})`, () => {
  test('content 模式默认带行号', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'x.txt'), 'foo\nhello world\nbar\n')
    const { ctx } = makeCtx(dir)
    const r = await grepTool.execute({ pattern: 'hello' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('x.txt:2:hello world')
  })

  test('无匹配（退出码 1）→ 良性 "no matches"，非错误', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'x.txt'), 'foo\n')
    const { ctx } = makeCtx(dir)
    const r = await grepTool.execute({ pattern: 'zzz-definitely-no-match-zzz' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toBe('无匹配')
  })

  test('files_with_matches / count / -i / glob 过滤', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'a.ts'), 'Hello\nHello\n')
    await fs.writeFile(path.join(dir, 'b.md'), 'hello\n')
    const { ctx } = makeCtx(dir)

    const files = await grepTool.execute({ pattern: 'hello', '-i': true, output_mode: 'files_with_matches' }, ctx)
    const fl = text(files).split('\n').sort()
    expect(fl).toEqual(['a.ts', 'b.md'])

    const count = await grepTool.execute({ pattern: 'Hello', output_mode: 'count' }, ctx)
    expect(text(count)).toContain('a.ts:2')

    const globbed = await grepTool.execute({ pattern: 'hello', '-i': true, glob: '*.md' }, ctx)
    expect(text(globbed)).toContain('b.md')
    expect(text(globbed)).not.toContain('a.ts')
  })

  test('head_limit 默认 100 行', async () => {
    const dir = await makeTmpDir()
    const body = Array.from({ length: 150 }, (_, i) => `match-${i}`).join('\n')
    await fs.writeFile(path.join(dir, 'many.txt'), body)
    const { ctx } = makeCtx(dir)
    const r = await grepTool.execute({ pattern: 'match-' }, ctx)
    const out = text(r)
    expect(out.split('\n').filter((l) => l.includes('match-')).length).toBe(100)
    expect(out).toContain('head_limit=100')
    expect(out).toContain('50 行')
  })

  test('非法正则（退出码 2）→ isError', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'x.txt'), 'foo\n')
    const { ctx } = makeCtx(dir)
    const r = await grepTool.execute({ pattern: '(' }, ctx)
    // rg 对 '(' 报退出码 2；系统 grep -E 同样报错
    expect(r.isError).toBe(true)
  })
})
