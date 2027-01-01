import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { gitTool, buildGitArgs, GIT_REMOTE_RE, GIT_PUSH_REF_RE } from './git.js'
import { gitSync, initGitRepo, makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('git', () => {
  test('status/add/commit/log/diff 全流程', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    const { ctx } = makeCtx(dir)

    // status：干净仓库（ unborn main）
    const st0 = await gitTool.execute({ op: 'status' }, ctx)
    expect(st0.isError).toBeFalsy()

    await fs.writeFile(path.join(dir, 'f.txt'), 'hello\n')
    const st1 = await gitTool.execute({ op: 'status' }, ctx)
    expect(text(st1)).toContain('f.txt')

    // add paths
    const add = await gitTool.execute({ op: 'add', paths: ['f.txt'] }, ctx)
    expect(add.isError).toBeFalsy()
    const st2 = await gitTool.execute({ op: 'status' }, ctx)
    expect(text(st2)).toContain('A  f.txt')

    // diff --cached 有内容，工作区 diff 为空
    const diffStaged = await gitTool.execute({ op: 'diff', staged: true }, ctx)
    expect(text(diffStaged)).toContain('hello')

    // commit -m
    const commit = await gitTool.execute({ op: 'commit', message: 'first commit' }, ctx)
    expect(commit.isError).toBeFalsy()

    const log = await gitTool.execute({ op: 'log' }, ctx)
    expect(text(log)).toContain('first commit')

    const show = await gitTool.execute({ op: 'show' }, ctx)
    expect(text(show)).toContain('hello')
  })

  test('add 全量（all:true）与 branch 创建/列出', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    const { ctx } = makeCtx(dir)
    const add = await gitTool.execute({ op: 'add', all: true }, ctx)
    expect(add.isError).toBeFalsy()
    await gitTool.execute({ op: 'commit', message: 'c1' }, ctx)
    const br = await gitTool.execute({ op: 'branch', name: 'feature' }, ctx)
    expect(br.isError).toBeFalsy()
    const list = await gitTool.execute({ op: 'branch' }, ctx)
    expect(text(list)).toContain('feature')
  })

  test('switch：干净树成功；脏树拒绝', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    gitSync(['add', '.'], dir)
    gitSync(['commit', '-m', 'c1'], dir)
    const { ctx } = makeCtx(dir)

    const sw = await gitTool.execute({ op: 'switch', name: 'dev' }, ctx)
    // dev 分支不存在 → git 报错（exit≠0），isError
    expect(sw.isError).toBe(true)

    gitSync(['branch', 'dev'], dir)
    const sw2 = await gitTool.execute({ op: 'switch', name: 'dev' }, ctx)
    expect(sw2.isError).toBeFalsy()

    // 弄脏工作区后 switch 拒绝
    await fs.writeFile(path.join(dir, 'dirty.txt'), 'dirty\n')
    const sw3 = await gitTool.execute({ op: 'switch', name: 'main' }, ctx)
    expect(sw3.isError).toBe(true)
    expect(text(sw3)).toContain('未提交')
  })

  test('stash push/pop', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    gitSync(['add', '.'], dir)
    gitSync(['commit', '-m', 'c1'], dir)
    const { ctx } = makeCtx(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'modified\n')
    const push = await gitTool.execute({ op: 'stash' }, ctx)
    expect(push.isError).toBeFalsy()
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('a\n')
    const pop = await gitTool.execute({ op: 'stash', ref: 'pop' }, ctx)
    expect(pop.isError).toBeFalsy()
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('modified\n')
  })

  test('restore：丢弃工作区改动（destructive）', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    gitSync(['add', '.'], dir)
    gitSync(['commit', '-m', 'c1'], dir)
    const { ctx } = makeCtx(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'changed\n')
    const r = await gitTool.execute({ op: 'restore', paths: ['a.txt'] }, ctx)
    expect(r.isError).toBeFalsy()
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('a\n')
  })

  test('validateGitOp：非法组合 → isError + repair 文本', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    const { ctx } = makeCtx(dir)
    const r1 = await gitTool.execute({ op: 'commit' }, ctx) // 缺 message
    expect(r1.isError).toBe(true)
    expect(text(r1)).toContain('commit 需要 message')
    const r2 = await gitTool.execute({ op: 'restore' }, ctx) // 缺 paths
    expect(r2.isError).toBe(true)
    expect(text(r2)).toContain('restore 需要 paths')
    const r3 = await gitTool.execute({ op: 'add' }, ctx) // 缺 paths/all
    expect(r3.isError).toBe(true)
  })

  test('readonlyFor/destructiveFor 分类与 resourceKeys', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(gitTool.readonlyFor?.({ op: 'status' }, ctx)).toBe(true)
    expect(gitTool.readonlyFor?.({ op: 'commit' }, ctx)).toBe(false)
    expect(gitTool.destructiveFor?.({ op: 'restore' }, ctx)).toBe(true)
    expect(gitTool.destructiveFor?.({ op: 'commit' }, ctx)).toBe(false)
    expect(gitTool.intentFor({ op: 'push' }, ctx).kind).toBe('network')
    expect(gitTool.resourceKeys({ op: 'diff', paths: ['x/y.txt'] }, ctx)).toEqual([path.join(dir, 'x/y.txt')])
    expect(gitTool.resourceKeys({ op: 'commit' }, ctx)).toEqual([path.join(dir, '.git'), dir])
    expect(gitTool.resourceKeys({ op: 'log' }, ctx)).toEqual([path.join(dir, '.git')])
  })

  test('switch -c：创建并切换新分支', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    gitSync(['add', '.'], dir)
    gitSync(['commit', '-m', 'c1'], dir)
    const { ctx } = makeCtx(dir)
    const r = await gitTool.execute({ op: 'switch', name: 'dev', create: true }, ctx)
    expect(r.isError).toBeFalsy()
    expect(gitSync(['rev-parse', '--abbrev-ref', 'HEAD'], dir).stdout.trim()).toBe('dev')
  })
})

describe('buildGitArgs：路径与参数编译', () => {
  const argsOf = (argv: any, paths?: string[]) => {
    const r = buildGitArgs(argv, paths)
    if (!r.ok) throw new Error(`expected ok, got: ${r.error}`)
    return r.args
  }

  test('commit honours paths（git commit -m msg -- paths）', () => {
    expect(argsOf({ op: 'commit', message: 'm' })).toEqual(['commit', '-m', 'm'])
    expect(argsOf({ op: 'commit', message: 'm', paths: ['a.txt', 'b.txt'] }))
      .toEqual(['commit', '-m', 'm', '--', 'a.txt', 'b.txt'])
    expect(argsOf({ op: 'commit', message: 'm', amend: true, paths: ['a.txt'] }))
      .toEqual(['commit', '--amend', '-m', 'm', '--', 'a.txt'])
    expect(argsOf({ op: 'commit', amend: true })).toEqual(['commit', '--amend', '--no-edit'])
  })

  test('add / restore / blame / status / diff / log / show 用 -- 分隔路径', () => {
    expect(argsOf({ op: 'add', paths: ['x'] })).toEqual(['add', '--', 'x'])
    expect(argsOf({ op: 'add', all: true })).toEqual(['add', '-A'])
    expect(argsOf({ op: 'restore', paths: ['x', 'y'] })).toEqual(['restore', '--', 'x', 'y'])
    expect(argsOf({ op: 'restore', staged: true, paths: ['x'] })).toEqual(['restore', '--staged', '--', 'x'])
    expect(argsOf({ op: 'blame', paths: ['a.ts', 'b.ts'] })).toEqual(['blame', '--', 'a.ts'])
    expect(argsOf({ op: 'status', paths: ['p'] })).toEqual(['status', '--porcelain=v1', '-b', '--', 'p'])
    expect(argsOf({ op: 'diff', staged: true, paths: ['p'] })).toEqual(['diff', '--cached', '--', 'p'])
    expect(argsOf({ op: 'log', ref: 'HEAD~2', limit: 3, paths: ['p'] })).toEqual(['log', '--oneline', '-n', '3', 'HEAD~2', '--', 'p'])
    expect(argsOf({ op: 'show', paths: ['p'] })).toEqual(['show', 'HEAD', '--', 'p'])
    expect(argsOf({ op: 'stash' })).toEqual(['stash', 'push'])
    expect(argsOf({ op: 'stash', ref: 'pop' })).toEqual(['stash', 'pop'])
    expect(argsOf({ op: 'stash', paths: ['p'] })).toEqual(['stash', 'push', '--', 'p'])
    expect(argsOf({ op: 'branch', name: 'feat' })).toEqual(['branch', 'feat'])
    expect(argsOf({ op: 'branch', all: true })).toEqual(['branch', '-a'])
    expect(argsOf({ op: 'switch', name: 'dev' })).toEqual(['switch', 'dev'])
    expect(argsOf({ op: 'switch', name: 'dev', create: true })).toEqual(['switch', '-c', 'dev'])
  })

  test('push 安全形态：-- + remote + ref，且 charset 正则可用', () => {
    expect(argsOf({ op: 'push' })).toEqual(['push', '--', 'origin'])
    expect(argsOf({ op: 'push', remote: 'upstream', ref: 'dev' })).toEqual(['push', '--', 'upstream', 'dev'])
    expect(argsOf({ op: 'push', ref: 'refs/tags/v1.0' })).toEqual(['push', '--', 'origin', 'refs/tags/v1.0'])
    expect(GIT_REMOTE_RE.test('origin')).toBe(true)
    expect(GIT_REMOTE_RE.test('git@github.com:a/b.git')).toBe(false)
    expect(GIT_PUSH_REF_RE.test('main')).toBe(true)
    expect(GIT_PUSH_REF_RE.test('+main')).toBe(false)
    expect(GIT_PUSH_REF_RE.test('main:other')).toBe(false)
  })

  test('参数注入一律拒绝（ref / name / remote / paths）', () => {
    const refused = (argv: any, match?: string) => {
      const r = buildGitArgs(argv)
      expect(r.ok).toBe(false)
      if (match) expect((r as any).error).toContain(match)
      return r
    }
    // push：--force / --force-with-lease / --mirror / --all / -f
    refused({ op: 'push', remote: '--all' }, '不能以 "-" 开头')
    refused({ op: 'push', remote: '--mirror' })
    refused({ op: 'push', ref: '--force' })
    refused({ op: 'push', ref: '--force-with-lease' })
    refused({ op: 'push', ref: '-f' })
    refused({ op: 'push', ref: '+main:refs/heads/main' })
    refused({ op: 'push', ref: ':refs/heads/main' })
    refused({ op: 'push', ref: 'main:refs/heads/other' })
    refused({ op: 'push', ref: 'ma in' })
    // remote 只允许已配置短名（禁 URL / 路径）
    refused({ op: 'push', remote: 'https://evil.example.com/x.git' }, '格式非法')
    refused({ op: 'push', remote: '../evil' }, '格式非法')
    refused({ op: 'push', remote: '' })
    // 其它 op 的字符串参数
    refused({ op: 'log', ref: '--output=/tmp/pwn' })
    refused({ op: 'show', ref: '-p' })
    refused({ op: 'branch', name: '-D' })
    refused({ op: 'switch', name: '--detach' })
    refused({ op: 'switch', ref: '-c' })
    refused({ op: 'add', paths: ['--force'] })
    refused({ op: 'restore', paths: ['-rf'] })
    refused({ op: 'status', paths: [''] })
    refused({ op: 'blame' }, '至少需要一个文件路径')
    refused({ op: 'restore' }, 'paths')
    refused({ op: 'nope' as any }, '不支持的 git 操作')
  })

  test('limit 归一化，负数不会变成额外选项', () => {
    expect(argsOf({ op: 'log', limit: -5 })).toEqual(['log', '--oneline', '-n', '1'])
    expect(argsOf({ op: 'log' })).toEqual(['log', '--oneline', '-n', '20'])
  })
})

describe('git 安全行为（execute）', () => {
  test('commit paths：只提交列出的路径', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    await fs.writeFile(path.join(dir, 'b.txt'), 'b\n')
    gitSync(['add', '.'], dir)
    gitSync(['commit', '-m', 'c1'], dir)
    const { ctx } = makeCtx(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a2\n')
    await fs.writeFile(path.join(dir, 'b.txt'), 'b2\n')

    const r = await gitTool.execute({ op: 'commit', message: 'only a', paths: ['a.txt'] }, ctx)
    expect(r.isError).toBeFalsy()
    const files = gitSync(['show', '--name-only', '--format=', 'HEAD'], dir).stdout.trim().split('\n')
    expect(files).toEqual(['a.txt'])
    // b.txt 的改动仍在工作区
    expect(gitSync(['status', '--porcelain'], dir).stdout).toContain('b.txt')
  })

  test('注入参数在 spawn 之前被拒绝', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    const { ctx } = makeCtx(dir)
    const p = await gitTool.execute({ op: 'push', remote: '--all' }, ctx)
    expect(p.isError).toBe(true)
    expect(text(p)).toContain('不能以 "-" 开头')
    const s = await gitTool.execute({ op: 'switch', name: '--orphan' }, ctx)
    expect(s.isError).toBe(true)
    expect(text(s)).not.toContain('fatal:')
    const u = await gitTool.execute({ op: 'push', remote: 'https://evil.example.com/x.git' }, ctx)
    expect(u.isError).toBe(true)
    expect(text(u)).toContain('格式非法')
  })

  test('commit --amend 视为 destructive（restore 保持）', async () => {
    const dir = await makeTmpDir()
    const { ctx } = makeCtx(dir)
    expect(gitTool.destructiveFor?.({ op: 'commit', amend: true }, ctx)).toBe(true)
    expect(gitTool.destructiveFor?.({ op: 'commit', message: 'x' }, ctx)).toBe(false)
    expect(gitTool.destructiveFor?.({ op: 'restore', paths: ['a'] }, ctx)).toBe(true)
    expect(gitTool.destructiveFor?.({ op: 'push' }, ctx)).toBe(false)
    expect(gitTool.readonlyFor?.({ op: 'status' }, ctx)).toBe(true)
  })

  test('stash 只 pop 已知动作；脏 untracked 树 switch 仍被拒；create 放行', async () => {
    const dir = await makeTmpDir()
    await initGitRepo(dir)
    await fs.writeFile(path.join(dir, 'a.txt'), 'a\n')
    gitSync(['add', '.'], dir)
    gitSync(['commit', '-m', 'c1'], dir)
    gitSync(['branch', 'other'], dir)
    const { ctx } = makeCtx(dir)
    // 仅 untracked 也算脏（porcelain v1 默认列出 ??）
    await fs.writeFile(path.join(dir, 'untracked.txt'), 'u\n')
    const sw = await gitTool.execute({ op: 'switch', name: 'other' }, ctx)
    expect(sw.isError).toBe(true)
    expect(text(sw)).toContain('未跟踪文件')
    // create:true 保留（git switch -c 不会丢改动）
    const create = await gitTool.execute({ op: 'switch', name: 'newb', create: true }, ctx)
    expect(create.isError).toBeFalsy()
    expect(await fs.readFile(path.join(dir, 'untracked.txt'), 'utf8')).toBe('u\n')
    // stash 未知 ref 不会变成 git 参数
    const st = await gitTool.execute({ op: 'stash', ref: '--help' }, ctx)
    expect(st.isError).toBeFalsy()
    expect(buildGitArgs({ op: 'stash', ref: '--help' })).toEqual({ ok: true, args: ['stash', 'push'] })
  })

  test('ls-remote 只读查询本地远端分支/tag、ref 过滤与注入拦截', async () => {
    const dir = await makeTmpDir()
    const remoteDir = path.join(dir, 'remote.git')
    const workDir = path.join(dir, 'work')
    gitSync(['init', '--bare', remoteDir], dir)
    gitSync(['init', workDir], dir)
    await fs.writeFile(path.join(workDir, 'a.txt'), 'a\n')
    gitSync(['add', '.'], workDir)
    gitSync(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'c1'], workDir)
    gitSync(['tag', 'v1.2.3'], workDir)
    gitSync(['remote', 'add', 'origin', remoteDir], workDir)
    gitSync(['push', 'origin', 'HEAD', '--tags'], workDir)

    const { ctx } = makeCtx(workDir)
    expect(gitTool.readonlyFor?.({ op: 'ls-remote' } as any, {} as any)).toBe(true)
    const all = await gitTool.execute({ op: 'ls-remote' }, ctx)
    expect(all.isError).toBeFalsy()
    expect(text(all)).toContain('refs/tags/v1.2.3')

    const onlyTag = await gitTool.execute({ op: 'ls-remote', ref: 'refs/tags/*' }, ctx)
    expect(onlyTag.isError).toBeFalsy()
    expect(text(onlyTag)).toContain('refs/tags/v1.2.3')
    expect(text(onlyTag)).not.toContain('refs/heads/')

    expect(buildGitArgs({ op: 'ls-remote' })).toEqual({ ok: true, args: ['ls-remote', '--', 'origin'] })
    expect(buildGitArgs({ op: 'ls-remote', remote: 'https://evil.example/x.git' }).ok).toBe(false)
    expect(buildGitArgs({ op: 'ls-remote', remote: '-u' }).ok).toBe(false)
    expect(buildGitArgs({ op: 'ls-remote', ref: '--upload-pack=touch /tmp/pwn' }).ok).toBe(false)
    expect(buildGitArgs({ op: 'ls-remote', ref: 'refs/tags/* extra' }).ok).toBe(false)
  })
})
