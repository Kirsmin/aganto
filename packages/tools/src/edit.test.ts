import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { editTool } from './edit.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('Edit', () => {
  test('未 Read → 结构化错误"必须先 Read"', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'f.txt'), 'hello\n')
    const { ctx } = makeCtx(dir)
    const r = await editTool.execute({ file_path: 'f.txt', old_string: 'hello', new_string: 'bye' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('must use the Read tool')
  })

  test('old_string 0 次匹配 → 错误', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'hello world\n')
    const { ctx } = makeCtx(dir)
    ctx.services.markRead(p)
    const r = await editTool.execute({ file_path: 'f.txt', old_string: 'nope', new_string: 'x' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('0 matches')
  })

  test('多次匹配且非 replace_all → 错误 + 每个匹配的行号', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'dup\nunique\ndup\nother\ndup\n')
    const { ctx } = makeCtx(dir)
    ctx.services.markRead(p)
    const r = await editTool.execute({ file_path: 'f.txt', old_string: 'dup', new_string: 'x' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('matches 3 times')
    expect(text(r)).toContain('lines: 1, 3, 5')
  })

  test('唯一匹配 → 成功并经 services.fs.writeFile 写回', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'alpha\nbeta\ngamma\n')
    const { ctx } = makeCtx(dir)
    ctx.services.markRead(p)
    const r = await editTool.execute({ file_path: 'f.txt', old_string: 'beta', new_string: 'BETA' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('1 replacement')
    expect(await fs.readFile(p, 'utf8')).toBe('alpha\nBETA\ngamma\n')
  })

  test('replace_all → 全部替换', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'a-a-a\n')
    const { ctx } = makeCtx(dir)
    ctx.services.markRead(p)
    const r = await editTool.execute({ file_path: 'f.txt', old_string: 'a', new_string: 'b', replace_all: true }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('3 replacements')
    expect(await fs.readFile(p, 'utf8')).toBe('b-b-b\n')
  })

  test('old_string === new_string → 错误', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'same\n')
    const { ctx } = makeCtx(dir)
    ctx.services.markRead(p)
    const r = await editTool.execute({ file_path: 'f.txt', old_string: 'same', new_string: 'same' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('identical')
  })

  test('undoFor → restore/exact；resourceKeys 绝对路径', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(await editTool.undoFor({}, ctx)).toEqual({ kind: 'restore', fidelity: 'exact' })
    expect(editTool.resourceKeys({ file_path: 'rel/x.txt' }, ctx)).toEqual([path.join(dir, 'rel/x.txt')])
  })
})
