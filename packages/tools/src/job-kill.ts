import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.job_kill>

export const jobKillTool: ToolDef = {
  name: 'job_kill',
  description: 'Kill a background job (whole process group, SIGKILL). Idempotent: killing a finished job reports it was already done.',
  params: ToolParams.job_kill,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `终止后台任务 ${argv.job_id}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    try {
      const r = ctx.services.jobs.kill(argv.job_id)
      return { content: r.alreadyDone ? `Job ${argv.job_id} was already done.` : `Killed job ${argv.job_id} (process group SIGKILL).` }
    } catch (e: any) {
      return errResult(`job_kill failed: ${e?.message ?? e}`)
    }
  },
}