import { describe, test, expect } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { makeTmpDir } from './testutil.js'
import { containsSudoCommand, verifySudoPassword, buildSudoWrapperArgv } from './sudo.js'

describe('containsSudoCommand', () => {
  test('识别真实 sudo 调用与包装/嵌套/转义形式', () => {
    for (const cmd of [
      'sudo ls',
      'sudo -u root id',
      'FOO=1 sudo id',
      'env FOO=1 sudo -n id',
      'env -u FOO sudo id',
      'command sudo -v',
      'nice -n 5 sudo id',
      'echo hi && sudo id',
      'cat x | sudo tee /tmp/x',
      'echo $(sudo id)',
      'echo `sudo id`',
      'bash -c "sudo id"',
      'sh -c \'echo x; sudo id\'',
      's\\udo ls',
      '(sudo id)',
      'echo ok > /tmp/x && sudo ls',
      '2>/dev/null sudo ls',
    ]) {
      expect({ cmd, has: containsSudoCommand(cmd) }).toEqual({ cmd, has: true })
    }
  })

  test('不把普通文本参数中的 sudo 字样误判为 sudo 调用', () => {
    for (const cmd of [
      'echo sudo',
      'grep sudo /etc/sudoers',
      'echo "sudo ls"',
      "echo 'sudo ls'",
      'printf sudo',
      'ls /usr/bin/sudo',
      'echo foo-sudo-bar',
      '# sudo ls\nls',
      'echo x 2>&1 | cat',
    ]) {
      expect({ cmd, has: containsSudoCommand(cmd) }).toEqual({ cmd, has: false })
    }
  })
})

function makeFakeSudo(dir: string): { bin: string; log: string; expectFile: string } {
  const bin = path.join(dir, 'fake-sudo')
  const log = path.join(dir, 'calls.log')
  const expectFile = path.join(dir, 'expected.txt')
  const script = `#!/bin/bash
set +x
mode=run
use_ask=0
args=()
skip_next=0
for a in "$@"; do
  if [ "$skip_next" = "1" ]; then skip_next=0; continue; fi
  if [ "$a" = "-p" ]; then skip_next=1; continue; fi
  case "$a" in
    -S|-k) continue ;;
    -A) use_ask=1; continue ;;
    -v) mode=validate; continue ;;
    -u|-g|-C) skip_next=1; continue ;;
    -*) continue ;;
    *) args+=("$a") ;;
  esac
done
if [ "$use_ask" = "1" ]; then
  pw=$(SUDO_ASKPASS="$SUDO_ASKPASS" "$SUDO_ASKPASS" "prompt")
else
  IFS= read -r pw || exit 9
fi
expected=$(cat "${expectFile}")
if [ "$pw" != "$expected" ]; then
  echo "sudo: password incorrect" >&2
  exit 1
fi
unset pw
# 记录 argv（用于断言密码不在 argv）与调用次数，不把密码写入日志
printf 'call:%s\\n' "$*" >> "${log}"
if [ "$mode" = "validate" ]; then
  exit 0
fi
if [ "\${#args[@]}" -eq 0 ]; then exit 0; fi
exec "\${args[@]}"
`
  fs.writeFileSync(bin, script, { mode: 0o755 })
  fs.chmodSync(bin, 0o755)
  return { bin, log, expectFile }
}

describe('sudo 密码验证与包装执行（真实 bash 管道 + 受控 sudo 二进制）', () => {
  test('密码只经 stdin 进入可信 sudo；密码不出现在 argv、环境变量或输出中；多次 sudo 均可执行', async () => {
    const dir = await makeTmpDir('aganto-sudo-wrap-')
    const pw = 'S3cret-Pw-不写入日志-987'
    const f = makeFakeSudo(dir)
    fs.writeFileSync(f.expectFile, pw)

    expect(await verifySudoPassword(pw, { sudoBin: f.bin })).toBe(true)
    expect(await verifySudoPassword('wrong-password', { sudoBin: f.bin })).toBe(false)
    fs.writeFileSync(f.log, '')

    const marker = path.join(dir, 'ran.txt')
    const cmd = `sudo echo first && sudo -u root touch "${marker}" && env`
    const argv = buildSudoWrapperArgv(cmd, f.bin)
    // 密码在 wrapper 之前、函数定义中均不出现
    expect(argv.join(' ')).not.toContain(pw)
    expect(argv.join(' ')).not.toContain('here')

    const proc = Bun.spawn(argv, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PATH: '/usr/bin:/bin' } })
    proc.stdin.write(pw + '\n')
    await proc.stdin.end()
    const out = await new Response(proc.stdout as any).text()
    const err = await new Response(proc.stderr as any).text()
    const code = await proc.exited
    expect(code).toBe(0)
    expect(fs.existsSync(marker)).toBe(true)
    expect(out + err).not.toContain(pw)
    expect(out).not.toContain(`pw=`)
    const logText = fs.readFileSync(f.log, 'utf8')
    expect(logText).not.toContain(pw)
    expect(logText.split('\n').filter(Boolean).length).toBe(3) // 预校验 + 两个 sudo 调用
  })

  test('管道中的 sudo 与复合命令 sudo 都能拿到密码', async () => {
    const dir = await makeTmpDir('aganto-sudo-pipe-')
    const pw = 'pipe-secret-12345'
    const f = makeFakeSudo(dir)
    fs.writeFileSync(f.expectFile, pw)
    const target = path.join(dir, 'piped.txt')
    const cmd = `printf 'hello-sudo' | sudo tee "${target}"`
    const proc = Bun.spawn(buildSudoWrapperArgv(cmd, f.bin), { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: '/usr/bin:/bin' } })
    proc.stdin.write(pw + '\n')
    await proc.stdin.end()
    await new Response(proc.stdout as any).text()
    await new Response(proc.stderr as any).text()
    expect(await proc.exited).toBe(0)
    expect(fs.readFileSync(target, 'utf8')).toBe('hello-sudo')
  })

  test('错误密码导致前置验证失败，原命令完全不执行', async () => {
    const dir = await makeTmpDir('aganto-sudo-bad-')
    const f = makeFakeSudo(dir)
    fs.writeFileSync(f.expectFile, 'right-pw')
    const marker = path.join(dir, 'should-not-exist')
    const proc = Bun.spawn(buildSudoWrapperArgv(`touch "${marker}"`, f.bin), { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: '/usr/bin:/bin' } })
    proc.stdin.write('wrong-pw\n')
    await proc.stdin.end()
    await new Response(proc.stdout as any).text()
    await new Response(proc.stderr as any).text()
    expect(await proc.exited).not.toBe(0)
    expect(fs.existsSync(marker)).toBe(false)
  })
})
