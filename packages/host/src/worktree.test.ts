import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createWorktree, removeWorktree, gitRepoRoot, hasHeadCommit } from './worktree.js'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) { try { c() } catch {} } })

function git(cwd: string, args: string[]) {
  return Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
}

describe('worktree 隔离工具', () => {
  test('git 仓库创建 worktree 目录 + 分支；删除目录保留分支', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-wt-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const repo = path.join(dir, 'repo'); fs.mkdirSync(repo)
    git(repo, ['init', '-b', 'main'])
    git(repo, ['config', 'user.email', 't@t'])
    git(repo, ['config', 'user.name', 't'])
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'init'])
    expect(gitRepoRoot(repo)).toBe(fs.realpathSync(repo))
    expect(hasHeadCommit(repo)).toBe(true)

    const dataDir = path.join(dir, 'data')
    const r = createWorktree(dataDir, 's_child', repo)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.worktree.path).toBe(path.join(dataDir, 'worktrees', 's_child'))
    expect(r.worktree.branch).toBe('aganto/s_child')
    expect(fs.existsSync(path.join(r.worktree.path, 'a.txt'))).toBe(true)
    // 在 worktree 写文件不影响主仓库工作区
    fs.writeFileSync(path.join(r.worktree.path, 'a.txt'), 'changed\n')
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('hello\n')
    // 分支存在
    const branches = git(repo, ['branch', '--list']).stdout.toString()
    expect(branches).toContain('aganto/s_child')

    removeWorktree(r.worktree)
    expect(fs.existsSync(r.worktree.path)).toBe(false)
    // 分支保留
    expect(git(repo, ['branch', '--list']).stdout.toString()).toContain('aganto/s_child')
  })

  test('非 git 目录创建失败并给出原因', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aganto-wt-nogit-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const r = createWorktree(path.join(dir, 'data'), 's_x', dir)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('非 git')
  })
})
