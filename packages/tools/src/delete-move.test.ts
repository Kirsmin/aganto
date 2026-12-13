import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { deleteTool } from './delete.js'
import { moveTool } from './move.js'
import { expandTool } from './expand.js'
import { todoWriteTool } from './todo.js'
import { makeCtx, makeTmpDir, putBlob } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

describe('Delete', () => {
  test('删除文件（前像落 blob，可 restore）', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'content-to-delete\n')
    const { ctx, stub } = makeCtx(dir)
    const r = await deleteTool.execute({ file_path: 'f.txt' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('Deleted')
    expect(await exists(p)).toBe(false)
    expect(stub.blobs.size).toBeGreaterThan(0) // 前像已存
    expect(await deleteTool.undoFor({}, ctx)).toEqual({ kind: 'restore', fidelity: 'exact' })
  })
})

describe('Move', () => {
  test('移动成功', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'src.txt'), 'move-me\n')
    const { ctx } = makeCtx(dir)
    const r = await moveTool.execute({ source: 'src.txt', destination: 'sub/dst.txt' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(await exists(path.join(dir, 'src.txt'))).toBe(false)
    expect(await fs.readFile(path.join(dir, 'sub/dst.txt'), 'utf8')).toBe('move-me\n')
    expect(moveTool.resourceKeys({ source: 'src.txt', destination: 'sub/dst.txt' }, ctx)).toEqual([
      path.join(dir, 'src.txt'),
      path.join(dir, 'sub/dst.txt'),
    ])
  })

  test('目标已存在 → 报错不覆盖', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'src.txt'), 'a')
    await fs.writeFile(path.join(dir, 'dst.txt'), 'b')
    const { ctx } = makeCtx(dir)
    const r = await moveTool.execute({ source: 'src.txt', destination: 'dst.txt' }, ctx)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('already exists')
    expect(await fs.readFile(path.join(dir, 'dst.txt'), 'utf8')).toBe('b')
  })

  test('源不存在 → 报错', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await moveTool.execute({ source: 'nope.txt', destination: 'dst.txt' }, ctx)
    expect(r.isError).toBe(true)
  })
})

describe('expand', () => {
  test('blobGet + 按行 offset/limit 切片', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    const content = Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join('\n')
    const ref = putBlob(stub.blobs, content)
    const r = await expandTool.execute({ ref, offset: 3, limit: 2 }, ctx)
    expect(r.isError).toBeFalsy()
    const t = text(r)
    expect(t).toContain('L3')
    expect(t).toContain('L4')
    expect(t).not.toContain('L5')
    expect(t).toContain('[PARTIAL]')
    expect(t).toContain('lines 3-4 of 10')
  })

  test('默认 offset=1 limit=2000；全量返回无 PARTIAL', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    const ref = putBlob(stub.blobs, 'a\nb\nc')
    const r = await expandTool.execute({ ref }, ctx)
    expect(text(r)).toBe('a\nb\nc')
  })

  test('blob 不存在 → isError', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await expandTool.execute({ ref: 'blob_missing' }, ctx)
    expect(r.isError).toBe(true)
  })

  test('readonly=true', () => {
    expect(expandTool.readonly).toBe(true)
  })
})

describe('TodoWrite', () => {
  test('返回文本确认', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const r = await todoWriteTool.execute(
      {
        todos: [
          { content: 'a', status: 'completed', activeForm: 'Doing a' },
          { content: 'b', status: 'in_progress', activeForm: 'Doing b' },
          { content: 'c', status: 'pending', activeForm: 'Doing c' },
        ],
      },
      ctx,
    )
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('Todos updated (3 items')
  })

  test('undo none（状态展示，无副作用）', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(await todoWriteTool.undoFor({ todos: [] }, ctx)).toEqual({
      kind: 'none',
      reason: '状态展示，无副作用',
    })
    expect(todoWriteTool.resourceKeys({ todos: [] }, ctx)).toEqual([])
  })
})
