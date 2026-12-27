import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.agent_control>

export const agentControlTool: ToolDef = {
  name: 'agent_control',
  description:
    'Operate on a subagent in your tree (agent_id: id, full name or unambiguous short name). action=interrupt stops its current run (level=soft stops after the current step, level=hard aborts immediately; default hard). Optionally pass message to immediately give the subagent a new instruction after interruption. action=retire archives and terminates the subagent and its descendants.',
  params: ToolParams.agent_control,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return {
      kind: 'none',
      resourceKeys: [],
      summary: argv.action === 'retire' ? `退役子代理 ${argv.agent_id}` : `中断子代理 ${argv.agent_id}`,
    }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const svc = ctx.services.subagents
    try {
      if (argv.action === 'interrupt') {
        if (!svc.interrupt) return errResult('当前宿主不支持 interrupt 操作')
        const level = argv.level ?? 'hard'
        const r = await svc.interrupt(argv.agent_id, level, argv.message)
        const msgPart = argv.message?.trim() ? ` 已下发新指令：${argv.message.trim().slice(0, 120)}` : ''
        return {
          content: `已中断子代理 ${r.name}（${r.id}），强度=${level}，中断前正在运行=${r.wasRunning ? '是' : '否'}。${msgPart}`.trim(),
        }
      }
      if (!svc.retire) return errResult('当前宿主不支持 retire 操作')
      const r = svc.retire(argv.agent_id, argv.reason)
      return {
        content: r.alreadyRetired
          ? `子代理 ${r.name}（${r.id}）此前已退役。`
          : `已退役子代理 ${r.name}（${r.id}）及其后代（工作区与 worktree 文件已保留）。`,
      }
    } catch (e: any) {
      return errResult(`子代理${argv.action === 'retire' ? '退役' : '中断'}操作失败：${e?.message ?? e}`)
    }
  },
}
