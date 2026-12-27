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
    if (!svc.inspect) return errResult('当前宿主不支持 agent_output')
    const statusText: Record<string, string> = { running: '运行中', 'waiting-approval': '等待审批', idle: '空闲', retired: '已退役' }
    try {
      const limit = argv.limit ?? 12
      const snap = argv.wait && svc.wait
        ? await svc.wait(argv.agent_id, argv.timeout_ms ?? 30_000, ctx.signal)
        : svc.inspect(argv.agent_id, limit)
      const lines = [
        `子代理 ${snap.name}（${snap.id}）`,
        `状态：${statusText[snap.status] ?? snap.status}${snap.waitTimedOut ? '（等待超时，子代理仍在运行，未被打断）' : ''}`,
        `任务：${snap.label || '-'}`,
        `模型：${snap.model || '-'}${snap.providerId ? `（服务 ${snap.providerId}）` : ''}`,
        `模式/隔离：${snap.mode} / ${snap.isolation || 'shared'}`,
        `工作目录：${snap.worktreePath || snap.cwd || '-'}`,
        `最近活动：${snap.lastActivity || '-'}`,
        `用量：输入 ${snap.usage.inputTokens}，输出 ${snap.usage.outputTokens}，缓存命中 ${snap.usage.cacheHitTokens}`,
      ]
      if (snap.worktreeBranch) lines.push(`worktree 分支：${snap.worktreeBranch}`)
      lines.push('近期记录：')
      if (snap.recent.length) for (const l of snap.recent) lines.push(`- ${l}`)
      else lines.push('- （暂无活动）')
      if (snap.finalText || snap.stopReason) {
        lines.push('', `最新结果（${snap.stopReason || '已结束'}）：`, snap.finalText || '（空）')
      } else {
        lines.push('', '尚未结算：当前运行还没有最终结果。')
      }
      return { content: await inlineOrBlob(lines.join('\n'), ctx.services.blobPut) }
    } catch (e: any) {
      if (e?.name === 'AbortError') throw e
      return errResult(`查询子代理失败：${e?.message ?? e}`)
    }
  },
}
