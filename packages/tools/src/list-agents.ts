import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.list_agents>

export const listAgentsTool: ToolDef = {
  name: 'list_agents',
  description:
    'List agents in your subagent tree (scope: children or descendants) with id, name, status (running/waiting-approval/idle/retired), model, label and latest activity. Use agent_output to inspect one agent in detail or wait for it, send_message to steer it, and agent_control to interrupt or retire it.',
  params: ToolParams.list_agents,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `列出子代理（scope=${argv.scope ?? 'children'}）` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const scope = argv.scope ?? 'children'
    let agents: ReturnType<ToolContext['services']['subagents']['list']>
    try {
      agents = ctx.services.subagents.list(scope)
    } catch (e: any) {
      return errResult(`list_agents failed: ${e?.message ?? e}`)
    }
    if (!agents.length) return { content: `No agents found (scope=${scope}).` }
    const rows = agents.map((a) => [a.id, a.name, a.status, a.model || '-', a.mode, a.label])
    const header = ['ID', 'NAME', 'STATUS', 'MODEL', 'MODE', 'LABEL']
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)))
    const fmt = (cells: string[]) => cells.map((c, i) => (c ?? '').padEnd(widths[i])).join('  ').trimEnd()
    const lines = [fmt(header), fmt(widths.map((w) => '-'.repeat(w))), ...rows.map(fmt)]
    const activity = agents.filter((a) => a.lastActivity).map((a) => `- ${a.name}: ${a.lastActivity}`)
    if (activity.length) lines.push('', 'Recent activity:', ...activity)
    lines.push('', 'Tip: agent_output (wait=true to wait) for details/result, send_message to steer, agent_control to interrupt or retire.')
    return { content: lines.join('\n') }
  },
}
