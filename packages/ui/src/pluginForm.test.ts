import { describe, test, expect } from 'bun:test'
import { splitArgs, formatArgs, parseEnvText, formatEnvText, normPlugin, serializePlugins, pluginToolNames } from './pluginForm'

describe('设置页插件表单', () => {
  test('参数文本切分：空白分隔、引号保留、转义', () => {
    expect(splitArgs('--port 3000 "a b" \'c d\'')).toEqual(['--port', '3000', 'a b', 'c d'])
    expect(splitArgs('"say \\"hi\\"" x')).toEqual(['say "hi"', 'x'])
    expect(splitArgs('   ')).toEqual([])
    expect(formatArgs(['a', 'b c', 'd"e'])).toBe('a "b c" "d\\"e"')
    expect(splitArgs(formatArgs(['--x', 'value with space', 'plain']))).toEqual(['--x', 'value with space', 'plain'])
  })

  test('环境变量行：忽略空行/注释，非法行报错', () => {
    const ok = parseEnvText('API_KEY=abc\n# comment\n\nEMPTY=\nURL=https://x?y=1')
    expect(ok.errors).toEqual([])
    expect(ok.env).toEqual({ API_KEY: 'abc', EMPTY: '', URL: 'https://x?y=1' })
    const bad = parseEnvText('NOEQUALS\n1BAD=x\n')
    expect(bad.errors.length).toBe(2)
    expect(formatEnvText({ A: '1', B: '2' })).toBe('A=1\nB=2')
  })

  test('normPlugin ↔ serializePlugins 往返并校验', () => {
    const row = normPlugin({ id: 'demo', command: 'bun', args: ['run', 'x y'], env: { A: '1' }, cwd: '/tmp/p', autoStart: true })
    expect(row.argsText).toBe('run "x y"')
    expect(row.envText).toBe('A=1')
    const { plugins, errors } = serializePlugins([row])
    expect(errors).toEqual([])
    expect(plugins).toEqual([{ id: 'demo', command: 'bun', args: ['run', 'x y'], env: { A: '1' }, cwd: '/tmp/p', autoStart: true }])
    // 空 id / 重复 id / 缺 command / 坏 env 全部报错
    const bad = serializePlugins([
      { id: '', command: 'x', argsText: '', envText: '', cwd: '', autoStart: false },
      { id: 'a', command: '', argsText: '', envText: 'bad', cwd: '', autoStart: false },
      { id: 'a', command: 'x', argsText: '', envText: '', cwd: '', autoStart: false },
    ])
    expect(bad.errors.length).toBeGreaterThanOrEqual(4)
  })
})


describe('插件工具白名单名称', () => {
  test('生成 <pluginId>_<tool> 名称并清洗/去重', () => {
    expect(pluginToolNames([
      { id: 'demo', tools: ['echo', 'code.review'] },
      { id: 'other', tools: ['run'] },
      { id: 'demo', tools: ['echo'] },
      { id: '', tools: ['x'] },
    ])).toEqual(['demo_echo', 'demo_code_review', 'other_run'])
    expect(pluginToolNames(undefined)).toEqual([])
  })
})
