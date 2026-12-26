import { describe, expect, test } from 'bun:test'
import * as path from 'node:path'
import { analyzeBashReadOnly } from './bash-readonly.js'

describe('analyzeBashReadOnly', () => {
  test('常见只读命令与管道放行', () => {
    const good = [
      'pwd', 'ls -la', 'ls -la /usr/bin | head -n 5', 'cat foo.txt', 'cat foo.txt 2>&1', 'ls > /dev/null 2>&1',
      'grep -rn "foo/bar" src', 'rg --glob "*.ts" pattern src', 'rg --files -g "*.ts" src',
      "find . -name '*.ts' -type f", "find . -name '-delete'", "sed -n '1,10p' a.txt",
      'git status --short', 'git diff --stat', 'git log --oneline -n 5', 'git branch -a', 'git branch -l foo',
      'git tag -l', 'git stash list', 'git remote -v', 'git -C sub status', 'ls -la && pwd', 'uname -a', 'date',
    ]
    for (const cmd of good) {
      const r = analyzeBashReadOnly(cmd, '/tmp/ws')
      expect({ cmd, readOnly: r.readOnly }).toEqual({ cmd, readOnly: true })
    }
  })

  test('对抗与绕过样例一律拒绝', () => {
    const bad = [
      '', 'cat a && rm b', 'rm -rf /', 'ls > out.txt', 'ls >> out.txt', 'ls >| out.txt', 'ls 2> err.txt',
      'echo $(touch x)', 'echo `id`', 'echo "$HOME"', 'ls $HOME', 'cat < secret.txt', 'ls &', 'sleep 1 & ls',
      'find . -exec rm {} +', 'find . -name x -delete', 'find . -fprint out', 'sed -i s/a/b/ f', "sed -n '1w out' f",
      'git branch -D x', 'git branch foo', 'git tag v1.0', 'git stash pop', 'git stash drop', 'git commit -m x',
      'git push', 'git -c core.pager=less log', 'git -c diff.external=evil diff', 'git remote set-url origin http://x',
      'git diff --ext-diff', 'git log --output=out', 'sort -o out in', 'sort -no out in', 'uniq in out', 'tee out',
      'LD_PRELOAD=/tmp/x.so ls', 'BASH_ENV=/tmp/x ls', 'RIPGREP_CONFIG_PATH=/tmp/x rg foo', 'FOO=1 ls',
      './ls -la', '../bin/ls', '/tmp/ls', 'python3 -c "print(1)"', 'node -e "1"', 'bash -c "ls"', 'eval ls',
      '( ls )', '{ ls; }', 'ls &&', '&& ls', "ls 'unclosed", 'ls /tmp\nrm x',
      'rg --pre "sh -c evil" foo', 'grep -rn foo /tmp/ws > /tmp/out', 'sort --compress-program=evil',
      'ls --color=always > /outside/file', 'git diff --textconv',
    ]
    for (const cmd of bad) {
      const r = analyzeBashReadOnly(cmd, '/tmp/ws')
      expect({ cmd, readOnly: r.readOnly }).toEqual({ cmd, readOnly: false })
    }
  })

  test('路径参数解析：跳过 grep pattern 与 flag 值，识别越界路径与 glob 静态前缀', () => {
    const g = analyzeBashReadOnly("grep -rn 'a/b' /outside/dir", '/tmp/ws')
    expect(g.readOnly).toBe(true)
    expect(g.paths).toContain('/outside/dir')
    expect(g.paths).not.toContain('/tmp/ws/a/b')
    const gl = analyzeBashReadOnly('ls /outside/sub/*.txt', '/tmp/ws')
    expect(gl.paths.some((p) => p.startsWith('/outside'))).toBe(true)
    const c = analyzeBashReadOnly('cat /outside/a 2>/dev/null', '/tmp/ws')
    expect(c.readOnly).toBe(true)
    expect(c.paths).toContain('/outside/a')
  })
})
