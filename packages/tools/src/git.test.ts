import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { gitTool } from './git.js'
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
    expect(text(sw3)).toContain('uncommitted changes')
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
