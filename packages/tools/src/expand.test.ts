import { describe, test, expect } from 'bun:test'
import { expandTool } from './expand.js'
import { makeCtx } from './testutil.js'

describe('expand 游标回归', () => {
  test('char_offset/char_limit 精确续读，不产生新 blob', async () => {
    const { ctx } = makeCtx('/tmp')
    const ref = await ctx.services.blobPut('abcdefghij')
    const r1: any = await expandTool.execute({ ref, char_offset: 0, char_limit: 4 }, ctx)
    expect(r1.content).toContain('abcd')
    expect(r1.content).toContain('next char_offset=4')
    const r2: any = await expandTool.execute({ ref, char_offset: 4, char_limit: 4 }, ctx)
    expect(r2.content).toContain('efgh')
  })
  test('超长单行：自动切换字符窗口并给出续读入口（无自循环）', async () => {
    const { ctx } = makeCtx('/tmp')
    const ref = await ctx.services.blobPut('z'.repeat(60000))
    const r: any = await expandTool.execute({ ref, offset: 1, limit: 1 }, ctx)
    expect(r.content.length).toBeLessThanOrEqual(27000)
    expect(r.content).toMatch(/char_offset[=:]/)
    const m = r.content.match(/char_offset:(\d+)/)
    expect(m).toBeTruthy()
    const r2: any = await expandTool.execute({ ref, char_offset: Number(m![1]), char_limit: 20000 }, ctx)
    expect(r2.content.startsWith('z')).toBe(true)
    expect(r2.content).not.toContain('showing lines 1-1')
  })
  test('line 模式单页不超过模型上限并给下一 offset', async () => {
    const { ctx } = makeCtx('/tmp')
    const ref = await ctx.services.blobPut(Array.from({ length: 3000 }, (_, i) => `line-${i}-${'a'.repeat(20)}`).join('\n'))
    const r: any = await expandTool.execute({ ref, offset: 1, limit: 2000 }, ctx)
    expect(r.content.length).toBeLessThanOrEqual(27000)
    expect(r.content).toContain('use offset=')
  })
})
