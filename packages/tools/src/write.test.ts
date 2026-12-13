import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { writeTool } from './write.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('Write', () => {
  test('自动创建父目录并写入，成功后 markRead', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    const r = await writeTool.execute({ file_path: 'deep/nested/dir/f.txt', content: 'hello aganto' }, ctx)
    expect(r.isError).toBeFalsy()
    const p = path.join(dir, 'deep/nested/dir/f.txt')
    expect(await fs.readFile(p, 'utf8')).toBe('hello aganto')
    expect(stub.readSet.has(p)).toBe(true)
    expect(text(r)).toContain('Wrote 12 bytes')
  })

  test('覆盖已有文件', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'f.txt')
    await fs.writeFile(p, 'old')
    const { ctx } = makeCtx(dir)
    const r = await writeTool.execute({ file_path: 'f.txt', content: 'new' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(await fs.readFile(p, 'utf8')).toBe('new')
  })

  test('intentFor kind=write-file，undoFor restore/exact', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    const intent = writeTool.intentFor({ file_path: 'a.txt', content: '12345' }, ctx)
    expect(intent.kind).toBe('write-file')
    expect(intent.resourceKeys).toEqual([path.join(dir, 'a.txt')])
    expect(await writeTool.undoFor({}, ctx)).toEqual({ kind: 'restore', fidelity: 'exact' })
  })
})
