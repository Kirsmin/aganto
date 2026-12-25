// Git worktree 隔离：子代理/分叉默认在 dataDir/worktrees/<sessionId> 独立工作区与 aganto/<sessionId> 分支工作。
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface WorktreeInfo { path: string; branch: string; repoRoot: string }

function git(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const r = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' })
    return {
      code: r.exitCode ?? 1,
      stdout: (r.stdout as any)?.toString?.() ?? '',
      stderr: (r.stderr as any)?.toString?.() ?? '',
    }
  } catch (e: any) {
    return { code: 1, stdout: '', stderr: String(e?.message ?? e) }
  }
}

/** 找到目录所属 git 仓库根（非仓库返回 null） */
export function gitRepoRoot(dir: string): string | null {
  try {
    if (!fs.existsSync(dir)) return null
  } catch { return null }
  const r = git(dir, ['rev-parse', '--show-toplevel'])
  const root = r.stdout.trim()
  return r.code === 0 && root ? root : null
}

export function hasHeadCommit(repoRoot: string): boolean {
  return git(repoRoot, ['rev-parse', '--verify', 'HEAD']).code === 0
}

/** 创建 worktree（目录 dataDir/worktrees/<sessionId>，分支 aganto/<sessionId>） */
export function createWorktree(dataDir: string, sessionId: string, fromDir: string): { ok: true; worktree: WorktreeInfo } | { ok: false; error: string } {
  const repoRoot = gitRepoRoot(fromDir)
  if (!repoRoot) return { ok: false, error: '非 git 仓库' }
  if (!hasHeadCommit(repoRoot)) return { ok: false, error: 'git 仓库尚无提交（HEAD 不存在），无法创建 worktree' }
  const wtPath = path.join(dataDir, 'worktrees', sessionId)
  const branch = `aganto/${sessionId}`
  try { fs.mkdirSync(path.dirname(wtPath), { recursive: true }) } catch { /* ignore */ }
  if (fs.existsSync(wtPath)) return { ok: false, error: `worktree 目录已存在: ${wtPath}` }
  const r = git(repoRoot, ['worktree', 'add', '-b', branch, wtPath, 'HEAD'])
  if (r.code !== 0) return { ok: false, error: `git worktree add 失败: ${(r.stderr || r.stdout).trim().slice(0, 300)}` }
  return { ok: true, worktree: { path: wtPath, branch, repoRoot } }
}

/**
 * 删除 worktree 目录并清理 git worktree 管理信息；**保留分支** aganto/<sessionId> 供用户检查/合并。
 * 用于会话永久删除；归档（retire）不删除目录（可恢复会话继续在原 worktree 工作）。
 */
export function removeWorktree(wt: WorktreeInfo): void {
  try { git(wt.repoRoot, ['worktree', 'remove', '--force', wt.path]) } catch { /* ignore */ }
  if (fs.existsSync(wt.path)) {
    try { fs.rmSync(wt.path, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  try { git(wt.repoRoot, ['worktree', 'prune']) } catch { /* ignore */ }
}
