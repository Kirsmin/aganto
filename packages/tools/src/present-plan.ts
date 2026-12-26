import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolResultValue } from './types.js'

type Args = z.infer<typeof ToolParams.present_plan>

export const presentPlanTool: ToolDef = {
  name: 'present_plan',
  description:
    'Present a concise execution plan to the user for button-based approval while plan mode is active. Call only after you have investigated the codebase and relevant context in read-only fashion. The tool blocks until the user clicks a decision button and returns their choice: on approval, plan mode turns off automatically and you may execute changes in the same run; on rejection (with optional feedback), plan mode stays on — revise and call present_plan again. Do not use plain text instead of this tool to request plan approval. Only available to the main agent in interactive sessions while plan mode is on.',
  params: ToolParams.present_plan,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `呈递执行计划（${argv.plan.length} 字）` }
  },
  async execute(argv: Args, ctx): Promise<ToolResultValue> {
    const r = await ctx.services.interaction.presentPlan(argv.plan, ctx.signal)
    if (r.decision === 'approve') {
      return { content: '用户已同意该计划，计划模式已退出。现在可以按已批准的计划执行变更。' }
    }
    const fb = r.feedback?.trim()
    return {
      content: fb
        ? `用户暂未同意该计划，并给出了修改意见：\n${fb}\n请保持只读（计划模式仍然开启），根据意见修订计划后再次调用 present_plan；在用户同意前不要修改文件或执行有副作用的命令。`
        : '用户暂未同意该计划（未附具体意见）。请保持只读并继续调研，精简或调整方案后再次调用 present_plan；在用户同意前不要修改文件或执行有副作用的命令。',
    }
  },
}
