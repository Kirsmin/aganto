import { describe, test, expect } from 'bun:test'
import { makeCtx, makeTmpDir } from './testutil.js'
import { requestPermissionTool } from './request-permission.js'

describe('request_permission 工具', () => {
  test('把目标模式与理由交给交互服务并返回用户选择的模式与范围', async () => {
    const dir = await makeTmpDir('aganto-rp-tool-')
    const { ctx } = makeCtx(dir)
    const seen: any[] = []
    ctx.services.interaction.requestPermission = async (mode, reason, sig) => {
      seen.push({ mode, reason, sig })
      return { decision: 'approve', mode: 'workspace', scope: 'permanent' }
    }
    const r = await requestPermissionTool.execute({ mode: 'full', reason: '需要安装依赖' }, ctx)
    expect(seen[0]).toMatchObject({ mode: 'full', reason: '需要安装依赖' })
    expect(JSON.parse(String(r.content))).toEqual({ approved: true, mode: 'workspace', scope: 'permanent' })

    ctx.services.interaction.requestPermission = async () => ({ decision: 'reject' })
    const r2 = await requestPermissionTool.execute({ mode: 'workspace' }, ctx)
    expect(JSON.parse(String(r2.content))).toEqual({ approved: false, decision: 'rejected' })
  })
})
