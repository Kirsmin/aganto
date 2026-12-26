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
        if (!svc.interrupt) return errResult('agent_control interrupt is not supported by this host')
        const level = argv.level ?? 'hard'
        const r = await svc.interrupt(argv.agent_id, level, argv.message)
        const msgPart = argv.message?.trim() ? ` New instruction delivered: ${argv.message.trim().slice(0, 120)}` : ''
        return {
          content: `Interrupted subagent ${r.name} (${r.id}) (level=${level}, wasRunning=${r.wasRunning}).${msgPart}`.trim(),
        }
      }
      if (!svc.retire) return errResult('agent_control retire is not supported by this host')
      const r = svc.retire(argv.agent_id, argv.reason)
      return {
        content: r.alreadyRetired
          ? `Subagent ${r.name} (${r.id}) was already retired.`
          : `Retired subagent ${r.name} (${r.id}) and its descendants (workspace/worktree files preserved).`,
      }
    } catch (e: any) {
      return errResult(`agent_control ${argv.action} failed: ${e?.message ?? e}`)
    }
  },
}
