import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.subagent>

export const subagentTool: ToolDef = {
  name: 'subagent',
  description:
    'Delegate a self-contained task to a subagent session (mode: spawn by default, or fork). Without run_in_background, waits until the child settles and returns its final text; with run_in_background, returns immediately with the child id/name and the settled notice is delivered automatically later.',
  params: ToolParams.subagent,
  version: TOOL_VERSION,
  // 副作用（子会话内的工具调用）由子会话自己的权限门管理，本工具只读地委托
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  undoFor() {
    return { kind: 'none', reason: '子会话生命周期与副作用由 host/子会话权限门管理，本调用不可逆' } as const
  },
  intentFor(argv: Args) {
    return {
      kind: 'none',
      resourceKeys: [],
      summary: `创建子代理 ${argv.name ?? '(默认名)'} 执行任务：${argv.description}`,
    }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    let child: { childId: string; name: string }
    try {
      child = await ctx.services.subagents.create({
        description: argv.description,
        prompt: argv.prompt,
        name: argv.name,
        mode: argv.mode ?? 'spawn',
        background: argv.run_in_background ?? false,
      })
    } catch (e: any) {
      return errResult(`subagent creation failed: ${e?.message ?? e}`)
    }
    if (argv.run_in_background) {
      return {
        content:
          `Started subagent ${child.name} (childId ${child.childId}) in background.\n` +
          `You will automatically receive its settled notice when it finishes; continue with other work meanwhile.`,
      }
    }
    try {
      const s = await ctx.services.subagents.awaitSettled(child.childId, ctx.signal)
      const text = `agent ${child.name} settled (${s.stopReason}):\n${s.finalText}`
      return { content: await inlineOrBlob(text, ctx.services.blobPut) }
    } catch (e: any) {
      return errResult(`subagent ${child.name} (${child.childId}) did not settle: ${e?.message ?? e}`)
    }
  },
}
