import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.list_agents>

export const listAgentsTool: ToolDef = {
  name: 'list_agents',
  description:
    'List agents in your subagent tree (scope: children or descendants) as a text table with name, status and label. Status running/idle/retired indicates whether a turn is executing, not task completion.',
  params: ToolParams.list_agents,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  undoFor() {
    return { kind: 'none', reason: '只读' } as const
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
    // 格式化表格：NAME / STATUS / MODE / LABEL
    const rows = agents.map((a) => [a.name, a.status, a.mode, a.label])
    const header = ['NAME', 'STATUS', 'MODE', 'LABEL']
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)))
    const fmt = (cells: string[]) => cells.map((c, i) => (c ?? '').padEnd(widths[i])).join('  ').trimEnd()
    const lines = [fmt(header), fmt(widths.map((w) => '-'.repeat(w))), ...rows.map(fmt)]
    return { content: lines.join('\n') }
  },
}
