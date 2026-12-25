// Hooks：外部命令（bash -c）+ JSON stdin；PreToolUse 可拒绝并返回原因（exit 2 或 stdout JSON）。
import type { HookDef } from '@aganto/schema'

export type HookResult = { code: number; stdout: string; stderr: string; timedOut: boolean }

/** 工具名匹配：空/* = 全匹配；逗号分隔多个模式；* 通配任意字符，? 通配单字符 */
export function hookMatches(matcher: string | undefined, tool: string): boolean {
  const m = String(matcher ?? '').trim()
  if (!m || m === '*') return true
  return m.split(',').map((s) => s.trim()).filter(Boolean).some((pattern) => {
    const re = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'
    try { return new RegExp(re).test(tool) } catch { return pattern === tool }
  })
}

/** PreToolUse 决策：exit 2 拒绝（stderr/stdout 作为原因）；或 stdout JSON {"decision":"deny","reason"} / {"allow":false,"reason"} */
export function parsePreHookDecision(res: HookResult): { allow: boolean; reason?: string } {
  if (res.timedOut) return { allow: false, reason: 'hook 超时' }
  const text = String(res.stdout ?? '').trim()
  if (text) {
    // 支持整段 JSON 或最后一个 JSON 行
    const candidates = [text, ...text.split('\n').reverse()]
    for (const c of candidates) {
      try {
        const j = JSON.parse(c)
        if (j && typeof j === 'object') {
          if (j.decision === 'deny' || j.allow === false || j.allow === 'deny') {
            return { allow: false, reason: String(j.reason ?? j.message ?? 'hook 拒绝').slice(0, 500) }
          }
          if (j.decision === 'allow' || j.allow === true) return { allow: true }
        }
      } catch { /* try next */ }
    }
  }
  if (res.code === 2) {
    return { allow: false, reason: (String(res.stderr ?? '').trim() || String(res.stdout ?? '').trim() || 'hook 拒绝（exit 2）').slice(0, 500) }
  }
  return { allow: true }
}

/** 运行单个 hook：JSON payload 从 stdin 传入；超时杀进程（返回 timedOut） */
export async function runHook(def: HookDef, payload: any, cwd: string): Promise<HookResult> {
  const timeoutMs = Math.max(100, Math.round((def.timeoutSec ?? 10) * 1000))
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(['bash', '-c', def.command], {
      cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env as any, AGANTO_HOOK: String(payload?.hook ?? '') },
    })
  } catch (e: any) {
    return { code: 1, stdout: '', stderr: String(e?.message ?? e), timedOut: false }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { proc.kill('SIGKILL') } catch { /* ignore */ }
  }, timeoutMs)
  try {
    const sink = proc.stdin as { write: (s: string) => void; end: () => void } | undefined
    try { sink?.write(JSON.stringify(payload ?? {}) + '\n'); sink?.end?.() } catch { /* 命令可能不读 stdin */ }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as any).text().catch(() => ''),
      new Response(proc.stderr as any).text().catch(() => ''),
      proc.exited.catch(() => 1),
    ])
    return { code: typeof code === 'number' ? code : 1, stdout, stderr, timedOut }
  } finally {
    clearTimeout(timer)
  }
}
