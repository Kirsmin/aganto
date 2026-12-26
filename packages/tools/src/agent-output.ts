import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.agent_output>

export const agentOutputTool: ToolDef = {
  name: 'agent_output',
  description:
    'Inspect a subagent in your tree: status, model, latest activity, recent messages/tool calls, usage and latest result. Pass agent_id from list_agents (id, full name or unambiguous short name). Set wait=true to wait for its current run to settle (up to timeout_ms, default 30000); on timeout it returns current progress without interrupting the subagent.',
  params: ToolParams.agent_output,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return {
      kind: 'none',
      resourceKeys: [],
      summary: `${argv.wait ? '等待并查看' : '查看'}子代理 ${argv.agent_id} 进度`,
    }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const svc = ctx.services.subagents
    if (!svc.inspect) return errResult('agent_output is not supported by this host')
    try {
      const limit = argv.limit ?? 12
      const snap = argv.wait && svc.wait
        ? await svc.wait(argv.agent_id, argv.timeout_ms ?? 30_000, ctx.signal)
        : svc.inspect(argv.agent_id, limit)
      const lines = [
        `Agent ${snap.name} (${snap.id})`,
        `Status: ${snap.status}${snap.waitTimedOut ? ' (wait timed out; subagent still running)' : ''}`,
        `Label: ${snap.label || '-'}`,
        `Model: ${snap.model || '-'}${snap.providerId ? ` (provider ${snap.providerId})` : ''}`,
        `Mode/Isolation: ${snap.mode} / ${snap.isolation || 'shared'}`,
        `Workspace: ${snap.worktreePath || snap.cwd || '-'}`,
        `Activity: ${snap.lastActivity || '-'}`,
        `Usage: input=${snap.usage.inputTokens} output=${snap.usage.outputTokens} cacheHit=${snap.usage.cacheHitTokens}`,
      ]
      if (snap.worktreeBranch) lines.push(`Worktree branch: ${snap.worktreeBranch}`)
      lines.push('Recent activity:')
      if (snap.recent.length) for (const l of snap.recent) lines.push(`- ${l}`)
      else lines.push('- (no activity yet)')
      if (snap.finalText || snap.stopReason) {
        lines.push('', `Latest result (${snap.stopReason || 'finished'}):`, snap.finalText || '(empty)')
      } else {
        lines.push('', 'Not settled yet (no final result for the current run).')
      }
      return { content: await inlineOrBlob(lines.join('\n'), ctx.services.blobPut) }
    } catch (e: any) {
      if (e?.name === 'AbortError') throw e
      return errResult(`agent_output failed: ${e?.message ?? e}`)
    }
  },
}
