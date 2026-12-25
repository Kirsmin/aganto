import * as path from 'node:path'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'
import { sandboxAvailable, sandboxedBashArgv } from './sandbox.js'

type Args = z.infer<typeof ToolParams.Bash>

const DEFAULT_TIMEOUT_MS = 120_000 // 默认 120s
const MAX_TIMEOUT_MS = 600_000 // 上限 600s

/**
 * best-effort 提取命令触及的路径（绝对化），供权限门判定作用域。
 * 项目作用域内免审；越界路径由 gate 的 path-outside-workspace 规则拦截。
 * 另附 `cmd:<command>` 键用于审批记忆（按命令精确匹配）。
 */
export function bashResourceKeys(command: string, cwd: string): string[] {
  const keys = new Set<string>([cwd])
  const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
  for (let raw of tokens) {
    let tok = raw.replace(/^['"]|['"]$/g, '')
    if (!tok || tok.startsWith('-')) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      tok = tok.slice(tok.indexOf('=') + 1)
      if (!tok) continue
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) continue // URL 不是路径
    if (tok === '~' || tok.startsWith('~/')) tok = (process.env.HOME ?? '~') + tok.slice(1)
    if (tok.startsWith('/') || tok.startsWith('./') || tok.startsWith('../') || tok === '..' || tok.includes('/')) {
      keys.add(path.resolve(cwd, tok))
    }
  }
  keys.add(`cmd:${command}`)
  return [...keys]
}

export const bashTool: ToolDef = {
  name: 'Bash',
  description:
    'Execute a bash command (`bash -c`) in the session cwd and return combined stdout+stderr. In auto mode commands run inside an OS sandbox (no network, workspace writable only) when available; the permission gate decides whether a command requires approval (paths outside workspace, network, or no sandbox). Timeout defaults to 120s (max 600s, argv.timeout in ms); on timeout or abort the whole process group is SIGKILL-ed. Non-zero exit code returns isError but still includes the output. cwd/env never persist across calls. run_in_background returns a job id; read its output later with job_output and stop it with job_kill.',
  params: ToolParams.Bash,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return bashResourceKeys(argv.command, ctx.cwd)
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const cmd = argv.command.length > 80 ? argv.command.slice(0, 80) + '…' : argv.command
    return { kind: 'bash', resourceKeys: bashResourceKeys(argv.command, ctx.cwd), summary: `在 ${ctx.cwd} 执行 shell 命令：${cmd}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    // timeout 单位为 ms（对齐 Claude Code），默认 120s、硬上限 600s
    const timeoutMs = Math.min(argv.timeout ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)

    if (argv.run_in_background) {
      // 后台任务默认不设超时（仅显式 argv.timeout 时生效，单位 ms，上限 24h）
      const timeoutSec = argv.timeout ? Math.max(1, Math.round(Math.min(argv.timeout, 86_400_000) / 1000)) : 0
      try {
        const useSandbox = ctx.sandbox === true && sandboxAvailable()
        const job = await ctx.services.jobs.start(argv.command, ctx.cwd, timeoutSec, useSandbox)
        return { content: `Started background job ${job.jobId} (${timeoutSec > 0 ? `timeout ${timeoutSec}s` : 'no timeout'}). Use job_output with this job_id to read output, job_kill to stop it.\n${job.preview}` }
      } catch (e: any) {
        return errResult(`Failed to start background job: ${e?.message ?? e}`)
      }
    }

    let proc: Bun.Subprocess
    try {
      const useSandbox = ctx.sandbox === true && sandboxAvailable()
      const spawnArgv = useSandbox
        ? sandboxedBashArgv(argv.command, ctx.cwd, ctx.workspaceRoot)
        : ['bash', '-c', argv.command]
      proc = Bun.spawn(spawnArgv, {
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