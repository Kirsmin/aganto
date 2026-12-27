import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.subagent>

export const subagentTool: ToolDef = {
  name: 'subagent',
  description:
    'Delegate a self-contained task to a subagent session (mode: spawn by default, or fork). Without run_in_background, waits until the child settles and returns its final text; with run_in_background, returns immediately with the child id/name and the settled notice is delivered automatically later. In git repositories the child defaults to isolation=worktree (own branch aganto/<childId> + worktree dir); pass isolation=shared to work in the same workspace (parallel edits may conflict). Optional profileId/providerId/model/cwd override the child session (model alone matches a provider containing that model). Supervise background children with list_agents, agent_output (progress or wait=true), send_message (steer) and agent_control (interrupt/retire).',
  params: ToolParams.subagent,
  version: TOOL_VERSION,
  // 副作用（子会话内的工具调用）由子会话自己的权限门管理，本工具只读地委托
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return {
      kind: 'none',
      resourceKeys: [],
      summary: `创建子代理 ${argv.name ?? '(默认名)'} 执行任务：${argv.description}`,
    }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    let child: { childId: string; name: string; isolation?: 'shared' | 'worktree'; cwd?: string; worktree?: { path: string; branch: string; repoRoot: string } }
    try {
      child = await ctx.services.subagents.create({
        description: argv.description,
        prompt: argv.prompt,
        name: argv.name,
        mode: argv.mode ?? 'spawn',
        background: argv.run_in_background ?? false,
        ...(argv.profileId ? { profileId: argv.profileId } : {}),
        ...(argv.providerId ? { providerId: argv.providerId } : {}),
        ...(argv.model ? { model: argv.model } : {}),
        ...(argv.cwd ? { cwd: argv.cwd } : {}),
        ...(argv.isolation ? { isolation: argv.isolation } : {}),
      })
    } catch (e: any) {
      return errResult(`创建子代理失败：${e?.message ?? e}`)
    }
    const isoNote = child.isolation === 'worktree' && child.worktree
      ? `\n隔离方式：git worktree ${child.worktree.path}（分支 ${child.worktree.branch}），主工作区不受影响。`
      : child.isolation === 'shared'
        ? '\n工作区：共享模式（shared），与主会话共用文件系统，并行修改可能互相影响。'
        : ''
    if (argv.run_in_background) {
      return {
        content:
          `已启动后台子代理 ${child.name}（id=${child.childId}）。\n` +
          `完成后会自动收到结算通知，期间可继续做其它事；可用 agent_output（wait=true 可等待）查看进度、send_message 发送指令、agent_control 中断或退役。` + isoNote,
      }
    }
    try {
      const s = await ctx.services.subagents.awaitSettled(child.childId, ctx.signal)
      const text = `子代理 ${child.name} 已结束（${s.stopReason}）：\n${s.finalText}` + isoNote
      return { content: await inlineOrBlob(text, ctx.services.blobPut) }
    } catch (e: any) {
      return errResult(`子代理 ${child.name}（${child.childId}）未能正常结束：${e?.message ?? e}`)
    }
  },
}
