import * as fs from 'node:fs'
import * as path from 'node:path'
import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult } from './util.js'
import { sandboxAvailable, sandboxedBashArgv } from './sandbox.js'

type Args = z.infer<typeof ToolParams.Bash>

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const INLINE_OUT_MAX = 28_000
const OUT_HEAD_CHARS = 18_000
const OUT_TAIL_CHARS = 9_000
const RAW_HEAD_CAP = 524_288
const RAW_TAIL_CAP = 1_048_576

/**
 * best-effort 提取命令触及的路径（绝对化），供权限门判定作用域。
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
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) continue
    if (tok === '~' || tok.startsWith('~/')) tok = (process.env.HOME ?? '~') + tok.slice(1)
    if (tok.startsWith('/') || tok.startsWith('./') || tok.startsWith('../') || tok === '..' || tok.includes('/')) {
      keys.add(path.resolve(cwd, tok))
    }
  }
  keys.add(`cmd:${command}`)
  return [...keys]
}

export function resolveBashCwd(ctx: ToolContext, argvCwd?: string): string {
  return argvCwd ? path.resolve(ctx.cwd, argvCwd) : path.resolve(ctx.cwd)
}

function formatBoundedOutput(out: string): string {
  if (out.length <= INLINE_OUT_MAX) return out
  const omitted = out.length - OUT_HEAD_CHARS - OUT_TAIL_CHARS
  return `${out.slice(0, OUT_HEAD_CHARS)}\n…[output truncated for context: ${out.length} chars total; kept first ${OUT_HEAD_CHARS} and last ${OUT_TAIL_CHARS}, omitted ${omitted}. Narrow the command output or write to a workspace file to inspect specific parts.]…\n${out.slice(-OUT_TAIL_CHARS)}`
}

async function collectInterleavedBounded(
  stdout: ReadableStream<Uint8Array>, stderr: ReadableStream<Uint8Array>,
): Promise<string> {
  const headParts: string[] = []
  let headChars = 0
  let tailStr = ''
  let tailActive = false
  let omittedChars = 0

  const push = (s: string) => {
    if (!s) return
    if (tailActive) {
      tailStr += s
      if (tailStr.length > RAW_TAIL_CAP * 1.5) {
        omittedChars += tailStr.length - RAW_TAIL_CAP
        tailStr = tailStr.slice(-RAW_TAIL_CAP)
      }
      return
    }
    headParts.push(s)
    headChars += s.length
    if (headChars > RAW_HEAD_CAP) {
      const joined = headParts.join('')
      headParts.length = 0
      headParts.push(joined.slice(0, RAW_HEAD_CAP))
      tailActive = true
      tailStr = joined.slice(RAW_HEAD_CAP)
    }
  }

  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader()
    const dec = new TextDecoder('utf-8')
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) push(dec.decode(value, { stream: true }))
      }
      push(dec.decode())
    } catch { /* 进程被杀时流中止属正常 */ }
  }
  await Promise.all([drain(stdout), drain(stderr)])
  const head = headParts.join('')
  if (!tailActive) return head
  const mid = omittedChars > 0 ? `\n…[middle output omitted (~${omittedChars} chars dropped from buffer)]…\n` : '\n'
  return head + mid + tailStr
}

export const bashTool: ToolDef = {
  name: 'Bash',
  description:
    'Execute a bash command (`bash -c`) in the session cwd (or optional `cwd` resolved against session cwd) and return combined stdout+stderr. Use dedicated Read/Glob/Grep tools instead of cat/find/grep when they are available. Fresh shell per call: cd/env do not persist. Timeout (argv.timeout in ms) defaults to 120s (max 600s); on timeout or abort the whole process group is SIGKILL-ed. Large output is returned with head+tail inline (middle omitted) so errors at the end stay visible. Non-zero exit includes output and [exit code: N]. run_in_background returns a job id; read with job_output and stop with job_kill when those tools are enabled.',
  params: ToolParams.Bash,
  version: TOOL_VERSION,
  readonly: false,
  resourceKeys(argv: Args, ctx: ToolContext): string[] {
    return bashResourceKeys(argv.command, resolveBashCwd(ctx, argv.cwd))
  },
  intentFor(argv: Args, ctx: ToolContext) {
    const cmd = argv.command.length > 80 ? argv.command.slice(0, 80) + '…' : argv.command
    const cwd = resolveBashCwd(ctx, argv.cwd)
    return { kind: 'bash', resourceKeys: bashResourceKeys(argv.command, cwd), summary: `在 ${cwd} 执行 shell 命令：${cmd}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const cwd = resolveBashCwd(ctx, argv.cwd)
    try {
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        return errResult(`Bash failed: working directory does not exist or is not a directory: ${cwd}`)
      }
    } catch (e: any) {
      return errResult(`Bash failed: cannot access working directory ${cwd}: ${e?.message ?? e}`)
    }

    if (argv.run_in_background && ctx.sandboxReadonly) {
      return errResult('Read-only/plan mode does not allow run_in_background commands.')
    }

    if (argv.run_in_background) {
      const timeoutSec = argv.timeout ? Math.max(1, Math.round(Math.min(argv.timeout, 86_400_000) / 1000)) : 0
      try {
        const useSandbox = ctx.sandbox === true && sandboxAvailable()
        const job = await ctx.services.jobs.start(argv.command, cwd, timeoutSec, useSandbox)
        return { content: `Started background job ${job.jobId} (${timeoutSec > 0 ? `timeout ${timeoutSec}s` : 'no timeout'}). Use job_output with this job_id to read output, job_kill to stop it (if enabled).\n${job.preview}` }
      } catch (e: any) {
        return errResult(`Failed to start background job: ${e?.message ?? e}`)
      }
    }

    const timeoutMs = Math.max(1, Math.min(argv.timeout ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS))
    let proc: Bun.Subprocess
    try {
      const roSandbox = ctx.sandboxReadonly === true
      if (roSandbox && !sandboxAvailable()) {
        return errResult('Read-only sandbox is required for this Bash call but is not available on this host.')
      }
      const useSandbox = roSandbox || (ctx.sandbox === true && sandboxAvailable())
      const spawnArgv = useSandbox
        ? sandboxedBashArgv(argv.command, cwd, ctx.workspaceRoot, { readonly: roSandbox })
        : ['bash', '-c', argv.command]
      proc = Bun.spawn(spawnArgv, {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        detached: true,
      })
    } catch (e: any) {
      return errResult(`Failed to spawn bash: ${e?.message ?? e}`)
    }

    let timedOut = false
    const killGroup = () => {
      try { process.kill(-proc.pid, 'SIGKILL') }
      catch {
        try { process.kill(proc.pid, 'SIGKILL') }
        catch { try { proc.kill(9) } catch { /* already dead */ } }
      }
    }
    const timer = setTimeout(() => { timedOut = true; killGroup() }, timeoutMs)
    const onAbort = () => killGroup()
    if (ctx.signal.aborted) onAbort()
    else ctx.signal.addEventListener('abort', onAbort, { once: true })

    try {
      const [out, exitCode] = await Promise.all([
        collectInterleavedBounded(proc.stdout as ReadableStream<Uint8Array>, proc.stderr as ReadableStream<Uint8Array>),
        proc.exited,
      ])
      const shown = formatBoundedOutput(out)
      if (timedOut) {
        return errResult(`Command timed out after ${timeoutMs}ms; process group killed (SIGKILL).\n${shown}`.trimEnd())
      }
      if (ctx.signal.aborted) {
        return errResult(`Command aborted.\n${shown}`.trimEnd())
      }
      if (exitCode !== 0) {
        return errResult(`${shown}${shown.length ? '\n' : ''}[exit code: ${exitCode}]`)
      }
      return { content: shown }
    } finally {
      clearTimeout(timer)
      ctx.signal.removeEventListener('abort', onAbort)
    }
  },
}
