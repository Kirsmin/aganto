import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'

type Args = z.infer<typeof ToolParams.Bash>

const DEFAULT_TIMEOUT_MS = 120_000 // 默认 120s
const MAX_TIMEOUT_MS = 600_000 // 上限 600s

export const bashTool: ToolDef = {
  name: 'Bash',
  description:
    'Execute a bash command (`bash -c`) in the session cwd and return combined stdout+stderr. Timeout defaults to 120s (max 600s, argv.timeout in ms); on timeout or abort the whole process group is SIGKILL-ed (detached spawn + kill(-pid), falling back to kill(pid)). Non-zero exit code returns isError but still includes the output. cwd/env never persist across calls. run_in_background delegates to the job service.',
  params: ToolParams.Bash,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(): string[] {
    // shell 副作用不可静态分析 → 保守 unknown（undo 时按保守全域处理）
    return ['unknown']
  },
  undoFor() {
    return { kind: 'none', reason: 'shell 副作用不可精确逆' } as const
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const cmd = argv.command.length > 80 ? argv.command.slice(0, 80) + '…' : argv.command
    return { kind: 'bash', resourceKeys: ['unknown'], summary: `在 ${ctx.cwd} 执行 shell 命令：${cmd}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    // timeout 单位为 ms（对齐 Claude Code），默认 120s、硬上限 600s
    const timeoutMs = Math.min(argv.timeout ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)

    if (argv.run_in_background) {
      const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000))
      try {
        const job = await ctx.services.jobs.start(argv.command, ctx.cwd, timeoutSec)
        return { content: `Started background job ${job.jobId} (timeout ${timeoutSec}s).\n${job.preview}` }
      } catch (e: any) {
        return errResult(`Failed to start background job: ${e?.message ?? e}`)
      }
    }

    let proc: Bun.Subprocess
    try {
      proc = Bun.spawn(['bash', '-c', argv.command], {
        cwd: ctx.cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        detached: true, // 自建进程组，便于整组击杀
      })
    } catch (e: any) {
      return errResult(`Failed to spawn bash: ${e?.message ?? e}`)
    }

    let timedOut = false
    // 杀整个进程组；若 -pid 组不存在（ESRCH）兜底杀单进程
    const killGroup = () => {
      try {
        process.kill(-proc.pid, 'SIGKILL')
      } catch {
        try {
          process.kill(proc.pid, 'SIGKILL')
        } catch {
          try {
            proc.kill(9)
          } catch {
            /* already dead */
          }
        }
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup()
    }, timeoutMs)
    const onAbort = () => killGroup()
    if (ctx.signal.aborted) onAbort()
    else ctx.signal.addEventListener('abort', onAbort, { once: true })

    try {
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      ])
      const exitCode = await proc.exited
      // stdout + stderr 合并
      let out = stdout
      if (stderr) out += (out.length && !out.endsWith('\n') ? '\n' : '') + stderr

      if (timedOut) {
        return errResult(`Command timed out after ${timeoutMs}ms; process group killed (SIGKILL).\n${out}`.trimEnd())
      }
      if (ctx.signal.aborted) {
        return errResult(`Command aborted.\n${out}`.trimEnd())
      }
      if (exitCode !== 0) {
        // 非零退出码 → isError，但仍返回输出
        return errResult(`${out}${out.length ? '\n' : ''}[exit code: ${exitCode}]`)
      }
      return { content: await inlineOrBlob(out, ctx.services.blobPut) }
    } finally {
      clearTimeout(timer)
      ctx.signal.removeEventListener('abort', onAbort)
    }
  },
}
