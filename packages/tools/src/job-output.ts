import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.job_output>

export const jobOutputTool: ToolDef = {
  name: 'job_output',
  description:
    'Read output of a background job started via Bash run_in_background. Returns new output since `offset` (character offset, default 0 = everything retained), plus total size and whether the job is done. Poll again with the returned next offset to stream incrementally.',
  params: ToolParams.job_output,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `读取后台任务输出 ${argv.job_id}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    try {
      const offset = argv.offset ?? 0
      const r = ctx.services.jobs.output(argv.job_id, offset)
      const MAX_BODY = 24_000
      let body = r.output || '(no new output)'
      let next = r.nextOffset
      let clipped = false
      if (body.length > MAX_BODY) {
        body = body.slice(0, MAX_BODY)
        next = offset + MAX_BODY
        clipped = true
      }
      const gap = (r.droppedChars ?? 0) > 0 ? `\n[gap] 中间 ${r.droppedChars} 个字符已因 200KB 环形缓冲上限被丢弃` : ''
      const header = `job ${argv.job_id} (${r.command}) — ${r.done ? `done (exit ${r.exitCode})` : 'running'}, ${r.total} chars total\n[next offset=${next}${r.done && !clipped ? '' : '; poll again for more'}]${gap}`
      return { content: await inlineOrBlob(`${header}\n${body}`, ctx.services.blobPut) }
    } catch (e: any) {
      return errResult(`job_output failed: ${e?.message ?? e}`)
    }
  },
}