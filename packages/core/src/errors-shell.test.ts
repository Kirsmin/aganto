import { describe, test, expect } from 'bun:test'
import { classifyError, primaryActionForError, containsSudoCommand, extractSudoCommands } from '@aganto/schema'
import { lastPrimaryUserIndex, isPrimaryUserMessage } from './render.js'

describe('classifyError 与按钮行为规则', () => {
  test('Kimi 5h limit（exceeded_current_quota_error）归为窗口配额、可恢复、继续', () => {
    const raw = 'provider 429: {"error":{"message":"You\'ve reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.","type":"exceeded_current_quota_error"}}'
    const info = classifyError(raw)
    expect(info.kind).toBe('quota-window')
    expect(info.recoverable).toBe(true)
    expect(info.status).toBe(429)
    expect(info.detail).toContain('5-hour')
    expect(primaryActionForError(info, false)).toBe('continue')
    expect(primaryActionForError(info, true)).toBe('continue')
  })

  test('普通限流、网络断开、超时、5xx 均走 continue 而非 retry', () => {
    const cases = [
      classifyError({ status: 429, message: 'Too many requests, slow down' }),
      classifyError({ status: 429, message: 'Rate limit reached for RPM', code: 'rate_limit_exceeded' }),
      classifyError(new Error('fetch failed')),
      classifyError(new Error('connect ECONNRESET 1.2.3.4:443')),
      classifyError(new Error('SSE 空闲超过 120s，连接视为挂死')),
      classifyError(new Error('request timeout after 60000ms')),
      classifyError({ status: 503, message: 'Service Unavailable' }),
      classifyError({ status: 502, message: 'Bad Gateway' }),
      classifyError('overloaded_error: model overloaded'),
    ]
    for (const info of cases) {
      expect(primaryActionForError(info, false)).toBe('continue')
      expect(primaryActionForError(info, true)).toBe('continue')
    }
    expect(cases[0].kind).toBe('rate-limit')
    expect(cases[2].kind).toBe('network')
    expect(cases[4].kind).toBe('timeout')
    expect(cases[6].kind).toBe('server')
  })

  test('401 鉴权、账单额度、上下文超长、400 即时错误的行为分支', () => {
    const auth = classifyError({ status: 401, message: 'Invalid API key' })
    expect(auth.kind).toBe('auth')
    expect(primaryActionForError(auth, false)).toBe('settings')

    const billing = classifyError({ status: 429, message: 'insufficient_quota: please check billing details' })
    expect(billing.kind).toBe('quota-billing')
    expect(primaryActionForError(billing, false)).toBe('settings')

    const ctx = classifyError('provider 400: {"error":{"message":"context_length_exceeded: max tokens is 128000","type":"invalid_request_error"}}')
    expect(ctx.kind).toBe('context-overflow')
    expect(primaryActionForError(ctx, true)).toBe('compact')

    const bad = classifyError('provider 400: {"error":{"message":"Invalid parameter: tools[0]","code":"invalid_request_error"}}')
    expect(bad.kind).toBe('invalid-request')
    expect(primaryActionForError(bad, false)).toBe('retry')
    expect(primaryActionForError(bad, true)).toBe('continue')
  })
})

describe('extractSudoCommands', () => {
  test('多行脚本只提取 sudo 子命令，保留原始引号参数并去重', () => {
    const cmd = [
      'set -e',
      'cp target/release/flux /tmp/flux',
      'chmod 0755 /tmp/flux',
      'echo "sudo rm -rf /"',
      'sudo install -m 0755 /tmp/flux "/usr/local/bin/flux app"',
      'sudo systemctl restart flux.service',
      'sudo systemctl restart flux.service',
    ].join('\n')
    const roots = extractSudoCommands(cmd)
    expect(roots).toEqual([
      'sudo install -m 0755 /tmp/flux "/usr/local/bin/flux app"',
      'sudo systemctl restart flux.service',
    ])
    expect(containsSudoCommand(cmd)).toBe(true)
  })

  test('管道、与或链、env 包装与 bash -c 内的 sudo 均识别；heredoc 正文不误判', () => {
    expect(extractSudoCommands('printf x | sudo tee /etc/test.conf && sudo chmod 600 /etc/test.conf')).toEqual([
      'sudo tee /etc/test.conf',
      'sudo chmod 600 /etc/test.conf',
    ])
    expect(extractSudoCommands('sudo bash -c \'echo ok && systemctl restart a\'')).toEqual([
      "sudo bash -c 'echo ok && systemctl restart a'",
    ])
    const heredoc = 'sudo tee /tmp/a <<\'EOF\'\nsudo rm -rf /tmp/never\nEOF\necho done'
    expect(extractSudoCommands(heredoc)).toEqual(["sudo tee /tmp/a <<'EOF'"])
  })
})

describe('主用户消息边界 lastPrimaryUserIndex', () => {
  test('跳过 system-reminder、压缩摘要、预算说明、图片载体，定位真实用户任务指令', () => {
    const msgs: any[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '真实任务目标', _seq: 1 },
      { role: 'user', content: '<system-reminder>\n当前任务清单状态\n</system-reminder>', _seq: 2 },
      { role: 'user', content: '[上下文摘要 · 覆盖事件 #3-#4]\n前文摘要', _seq: 3 },
      { role: 'user', content: '[context-budget] 已自动省略', _seq: 4 },
      { role: 'user', content: [{ type: 'text', text: '[工具返回的图片]' }, { type: 'image_url', image_url: { url: 'x' } }], _seq: 5 },
      { role: 'assistant', content: 'ok', _seq: 6 },
    ]
    expect(lastPrimaryUserIndex(msgs)).toBe(1)
    expect(isPrimaryUserMessage(msgs[2])).toBe(false)
    expect(isPrimaryUserMessage(msgs[1])).toBe(true)
    msgs.push({ role: 'user', content: '新的指令', _seq: 7 })
    expect(lastPrimaryUserIndex(msgs)).toBe(7)
  })
})
