import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.send_message>

export const sendMessageTool: ToolDef = {
  name: 'send_message',
  description:
    'Send a message to another agent in your subagent tree (by name or id; adjacency resolved relative to the current session). The message is persisted (message.accepted) before delivery is confirmed. A working agent receives it at its next step; an idle agent starts a new turn with it.',
  params: ToolParams.send_message,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  undoFor() {
    return { kind: 'none', reason: '消息先落盘再投递，不可撤回' } as const
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `向 ${argv.agent_id} 发送消息` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    try {
      const { messageId } = await ctx.services.subagents.send(argv.agent_id, argv.message)
      return { content: `Message delivered to ${argv.agent_id} (messageId ${messageId}).` }
    } catch (e: any) {
      return errResult(`send_message failed: ${e?.message ?? e}`)
    }
  },
}
