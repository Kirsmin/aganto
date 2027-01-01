import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolResultValue } from './types.js'

type Args = z.infer<typeof ToolParams.request_permission>

export const requestPermissionTool: ToolDef = {
  name: 'request_permission',
  description:
    'Request a permission mode change (readonly / workspace / full / managed) from the user. Always available. The user chooses in a modal to approve temporarily (for the current run only) or permanently (persisted for the project), adjust the target mode, or reject. Use this instead of asking for passwords or bypassing mode boundaries. The call waits with no approval timeout until the user decides or the turn is aborted.',
  params: ToolParams.request_permission,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] { return [] },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `申请权限模式：${argv.mode}${argv.reason ? `（${argv.reason.slice(0, 60)}）` : ''}` }
  },
  async execute(argv: Args, ctx): Promise<ToolResultValue> {
    const r = await ctx.services.interaction.requestPermission(argv.mode, argv.reason ?? '', ctx.signal)
    if (r.decision !== 'approve') {
      return { content: JSON.stringify({ approved: false, decision: 'rejected' }) }
    }
    return {
      content: JSON.stringify({
        approved: true,
        mode: r.mode ?? argv.mode,
        scope: r.scope ?? 'temporary',
      }),
    }
  },
}
