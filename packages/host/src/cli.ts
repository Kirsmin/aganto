// Headless CLI：进程内 Host（不启 HTTP）运行一次任务，适合脚本/CI。
import * as fs from 'node:fs'
import * as path from 'node:path'
import { newId, type Project, type SessionHeader, type PermissionMode } from '@aganto/schema'
import { Host } from './host.js'

export const CLI_USAGE = `用法:
  aganto [serve|link] [--data-dir DIR] [--bind ADDR] [--port N]
  aganto run -p "任务描述" [--json] [--project DIR] [--permission readonly|workspace|full|managed]
             [--max-steps N] [--provider ID] [--profile ID] [--data-dir DIR]

run 选项:
  -p, --prompt TEXT      任务文本（缺省或 - 时读取 stdin）
  --json                 输出 JSON 结果（成功/失败/退出码）
  --project DIR          项目目录（默认当前目录）
  --permission MODE      本次运行的权限模式（readonly/workspace/full/managed；默认项目设置）
  --max-steps N          LLM 步数上限（超出自动硬停）
  --provider ID          覆盖模型服务
  --profile ID           工作模式（默认第一个）
  --data-dir DIR         数据目录（默认 ~/.aganto / AGANTO_DATA_DIR）

说明：非交互模式下所有审批默认拒绝；退出码 0=正常结束，1=运行错误，2=参数/配置错误，3=被中断/超过步数上限。`

export interface RunCliOptions {
  dataDir: string
  prompt?: string
  json: boolean
  project?: string
  permission?: PermissionMode
  maxSteps?: number
  providerId?: string
  profileId?: string
}

function argValue(argv: string[], i: number): string | undefined { return argv[i + 1] }

export function parseRunArgs(argv: string[], defaultDataDir: string): { opts?: RunCliOptions; error?: string; help?: boolean } {
  const opts: RunCliOptions = { dataDir: defaultDataDir, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') return { help: true }
    if (a === '-p' || a === '--prompt') {
      const v = argValue(argv, i)
      if (v === undefined) return { error: `${a} 需要参数` }
      opts.prompt = v; i++; continue
    }
    if (a === '--json') { opts.json = true; continue }
    if (a === '--project') {
      const v = argValue(argv, i)
      if (!v) return { error: '--project 需要目录参数' }
      opts.project = v; i++; continue
    }
    if (a === '--permission') {
      const v = argValue(argv, i)
      if (v !== 'readonly' && v !== 'workspace' && v !== 'full' && v !== 'managed') return { error: '--permission 只能是 readonly/workspace/full/managed' }
      opts.permission = v; i++; continue
    }
    if (a === '--max-steps') {
      const v = Number(argValue(argv, i))
      if (!Number.isInteger(v) || v < 1) return { error: '--max-steps 必须是正整数' }
      opts.maxSteps = v; i++; continue
    }
    if (a === '--provider') {
      const v = argValue(argv, i)
      if (!v) return { error: '--provider 需要参数' }
      opts.providerId = v; i++; continue
    }
    if (a === '--profile') {
      const v = argValue(argv, i)
      if (!v) return { error: '--profile 需要参数' }
      opts.profileId = v; i++; continue
    }
    if (a === '--data-dir') {
      const v = argValue(argv, i)
      if (!v) return { error: '--data-dir 需要参数' }
      opts.dataDir = v; i++; continue
    }
    if (a.startsWith('-')) return { error: `未知选项 ${a}` }
    // 位置参数：作为 prompt
    if (opts.prompt === undefined) { opts.prompt = a; continue }
    return { error: `多余的参数 ${a}` }
  }
  return { opts }
}

async function readStdin(): Promise<string> {
  try {
    if (process.stdin.isTTY) return ''
    return await new Response(Bun.stdin.stream()).text()
  } catch { return '' }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function runHeadless(opts: RunCliOptions): Promise<number> {
  const out = (s: string) => process.stdout.write(s + '\n')
  const err = (s: string) => process.stderr.write(s + '\n')
  const dataDir = path.resolve(opts.dataDir)
  fs.mkdirSync(dataDir, { recursive: true })
  let host: Host | null = null
  try {
    let prompt = opts.prompt
    if (prompt === '-' || prompt === undefined) {
      const stdin = await readStdin()
      if (prompt === '-' || prompt === undefined) prompt = stdin
    }
    prompt = String(prompt ?? '').trim()
    if (!prompt) { err('错误：缺少任务文本（使用 -p TEXT 或从 stdin 输入）'); return 2 }

    host = new Host({ dataDir, interactive: false })
    const projectPath = path.resolve(opts.project ?? process.cwd())
    if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
      err(`错误：项目目录不存在：${projectPath}`); return 2
    }
    let project = host.store.listProjects().find((p) => p.path === projectPath)
    if (!project) {
      project = {
        id: newId('p'), path: projectPath, name: path.basename(projectPath),
        permission: opts.permission ?? host.config.settings.permission.mode, createdAt: Date.now(),
      } as Project
      host.store.putProject(project)
    } else if (opts.permission) {
      project = { ...project, permission: opts.permission }
      host.store.putProject(project)
    }
    const profiles = host.config.profiles
    const profile = opts.profileId ? host.config.profile(opts.profileId) : profiles[0]
    if (!profile) { err(`错误：未知工作模式 ${opts.profileId ?? '(默认)'}`); return 2 }
    const provider = host.config.resolveModelProvider(opts.providerId)
    if (!provider) { err(`错误：未配置模型服务（providerId=${(opts.providerId ?? '') || '(默认首项)'}），请先在设置页配置`); return 2 }

    const session: SessionHeader = {
      id: newId('s'), projectId: project.id, cwd: project.path, parentSession: null, origin: 'user',
      delegationDepth: 0, isSeeded: false, profileId: profile.id, name: '', branchId: 'main', createdAt: Date.now(),
    }
    host.store.putSession(session)
    await host.mcp.warmAutoStart()
    const sessionId = session.id
    host.startRun(sessionId, prompt, { providerIdOverride: opts.providerId })

    let maxStepsHit = false
    let firstApprovalNotice = false
    while (true) {
      await sleep(25)
      const proj = host.projection(sessionId)
      const run = proj.runs[proj.runs.length - 1]
      // 非交互：待审一律拒绝（并告知模型/用户）
      for (const pa of proj.pendingApprovals) {
        host.decideApproval(pa.approvalId, 'reject', undefined, false, 'user')
        if (!opts.json && !firstApprovalNotice) {
          err(`[approval] 非交互模式：已拒绝需人工确认的操作（${pa.reasons.join('；').slice(0, 200)}）`)
          firstApprovalNotice = true
        }
      }
      if (opts.maxSteps && run && run.steps.length >= opts.maxSteps && run.finishedSeq === undefined) {
        maxStepsHit = true
        host.interrupt(sessionId, 'hard', { tree: true })
      }
      if (run?.finishedSeq !== undefined) {
        const stopReason = run.stopReason ?? 'stop'
        const result = {
          ok: stopReason === 'stop' && !maxStepsHit,
          sessionId, projectId: project.id, stopReason,
          finalText: run.finalText ?? '',
          error: maxStepsHit ? `超过 --max-steps ${opts.maxSteps}，已终止` : (run.error ?? ''),
          steps: run.steps.length,
        }
        if (opts.json) out(JSON.stringify(result))
        else {
          if (result.finalText) out(result.finalText)
          if (result.error) err(`错误：${result.error}`)
        }
        if (maxStepsHit) return 3
        if (stopReason === 'stop') return 0
        if (stopReason === 'error') return 1
        return 3
      }
    }
  } catch (e: any) {
    if (opts.json) out(JSON.stringify({ ok: false, error: String(e?.message ?? e) }))
    else err(`错误：${e?.message ?? e}`)
    return 1
  } finally {
    try { host?.close() } catch { /* ignore */ }
  }
}

/** 命令行入口（main.ts 的 `run` 子命令） */
export async function runCli(argv: string[], defaultDataDir: string): Promise<number> {
  const sub = argv[0] === 'run' ? argv.slice(1) : argv
  const parsed = parseRunArgs(sub, defaultDataDir)
  if (parsed.help) { process.stdout.write(CLI_USAGE + '\n'); return 0 }
  if (parsed.error || !parsed.opts) { process.stderr.write(`参数错误：${parsed.error}\n\n${CLI_USAGE}\n`); return 2 }
  return runHeadless(parsed.opts)
}
