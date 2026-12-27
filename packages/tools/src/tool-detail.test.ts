import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { ToolParams } from '@aganto/schema'
import { readTool } from './read.js'
import { editTool } from './edit.js'
import { bashTool } from './bash.js'
import { presentPlanTool } from './present-plan.js'
import { askUserQuestionTool } from './ask-user-question.js'
import { makeCtx, makeTmpDir } from './testutil.js'

function text(v: any): string {
  return typeof v.content === 'string' ? v.content : v.content.preview
}

describe('文本编码与换行往返', () => {
  test('纯 CRLF：Read 展示 LF 视图，Edit 用 LF 匹配并写回 CRLF', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'win.txt')
    await fs.writeFile(p, Buffer.from('alpha\r\nbeta\r\ngamma\r\n', 'utf8'))
    const { ctx } = makeCtx(dir)
    const r = await readTool.execute({ file_path: 'win.txt' }, ctx)
    expect(text(r)).toContain('     1→alpha\n     2→beta\n     3→gamma')
    expect(text(r)).not.toContain('\r')
    const e = await editTool.execute({ file_path: 'win.txt', old_string: 'beta\ngamma', new_string: 'BETA\nGAMMA' }, ctx)
    expect(e.isError).toBeFalsy()
    const after = await fs.readFile(p)
    expect(after.toString('utf8')).toBe('alpha\r\nBETA\r\nGAMMA\r\n')
  })

  test('UTF-8 BOM 与 UTF-16LE/BE BOM 解码与写回保留', async () => {
    const dir = await makeTmpDir()
    const b1 = path.join(dir, 'bom8.txt')
    await fs.writeFile(b1, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('one\r\ntwo\r\n')]))
    const b2 = path.join(dir, 'le.txt')
    await fs.writeFile(b2, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文A\r\n中文B\r\n', 'utf16le')]))
    const b4 = path.join(dir, 'nobom-ascii.txt')
    const asciiText = 'alpha=1\r\nbeta=2\r\ngamma=3\r\ndelta=4\r\n'.repeat(4)
    await fs.writeFile(b4, Buffer.from(asciiText, 'utf16le'))
    const b3 = path.join(dir, 'be.txt')
    const le = Buffer.from('X1\r\nX2\r\n', 'utf16le')
    for (let i = 0; i + 1 < le.length; i += 2) { const t = le[i]; le[i] = le[i + 1]; le[i + 1] = t }
    await fs.writeFile(b3, Buffer.concat([Buffer.from([0xfe, 0xff]), le]))

    const c1 = makeCtx(dir).ctx
    const r1 = await readTool.execute({ file_path: 'bom8.txt' }, c1)
    expect(text(r1).startsWith('     1→one')).toBe(true)
    const e1 = await editTool.execute({ file_path: 'bom8.txt', old_string: 'two', new_string: 'TWO' }, c1)
    expect(e1.isError).toBeFalsy()
    expect((await fs.readFile(b1)).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))

    const c2 = makeCtx(dir).ctx
    const r2 = await readTool.execute({ file_path: 'le.txt' }, c2)
    expect(text(r2)).toContain('中文A')
    await editTool.execute({ file_path: 'le.txt', old_string: '中文A', new_string: '改A' }, c2)
    const leAfter = await fs.readFile(b2)
    expect(leAfter.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]))
    expect(leAfter.subarray(2).toString('utf16le')).toBe('改A\r\n中文B\r\n')

    const c4 = makeCtx(dir).ctx
    const r4 = await readTool.execute({ file_path: 'nobom-ascii.txt' }, c4)
    expect(text(r4)).toContain('alpha=1')
    const e4 = await editTool.execute({ file_path: 'nobom-ascii.txt', old_string: 'alpha=1', new_string: 'alpha=99', replace_all: true }, c4)
    expect(e4.isError).toBeFalsy()
    expect((await fs.readFile(b4)).toString('utf16le')).toBe(asciiText.replaceAll('alpha=1', 'alpha=99'))

    const c3 = makeCtx(dir).ctx
    const r3 = await readTool.execute({ file_path: 'be.txt' }, c3)
    expect(text(r3)).toContain('X1')
    const e3 = await editTool.execute({ file_path: 'be.txt', old_string: 'X2', new_string: 'Y2' }, c3)
    expect(e3.isError).toBeFalsy()
    expect((await fs.readFile(b3)).subarray(0, 2)).toEqual(Buffer.from([0xfe, 0xff]))
  })

  test('二进制（NUL）与非 UTF-8 拒绝，目录明确报错', async () => {
    const dir = await makeTmpDir()
    await fs.writeFile(path.join(dir, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62, 0x63]))
    await fs.writeFile(path.join(dir, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4])) // GBK "中文"
    await fs.mkdir(path.join(dir, 'sub'))
    const { ctx } = makeCtx(dir)
    expect((await readTool.execute({ file_path: 'bin.dat' }, ctx)).isError).toBe(true)
    expect((await readTool.execute({ file_path: 'gbk.txt' }, ctx)).isError).toBe(true)
    expect((await readTool.execute({ file_path: 'sub' }, ctx)).isError).toBe(true)
  })

  test('负 offset 尾部读取与 char_offset 超长行续读（无 expand 可用）', async () => {
    const dir = await makeTmpDir()
    const lines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`).join('\n') + '\n'
    await fs.writeFile(path.join(dir, 't.txt'), lines)
    await fs.writeFile(path.join(dir, 'long.txt'), 'x'.repeat(50000) + 'END_MARK')
    const { ctx } = makeCtx(dir, { enabledTools: ['Read', 'Bash'] })
    const tail = text(await readTool.execute({ file_path: 't.txt', offset: -3 }, ctx))
    expect(tail).toContain('18')
    expect(tail).toContain('20')
    expect(tail).not.toContain('     1→')

    const p1 = text(await readTool.execute({ file_path: 'long.txt' }, ctx))
    const m = p1.match(/char_offset=(\d+)/)
    expect(m).not.toBeNull()
    const off = Number(m![1])
    const p2 = text(await readTool.execute({ file_path: 'long.txt', offset: 1, char_offset: off }, ctx))
    const joined = p1.split('\n')[0].replace(/^\s*1→/, '') + p2.split('\n')[0].replace(/^\s*1→/, '')
    expect(joined).toBe('x'.repeat(50000) + 'END_MARK')
    expect(p1).not.toContain('expand(')
  })

  test('Edit schema 拒绝空 old_string；无 Write 工具时提示不使用 Write', () => {
    expect(ToolParams.Edit.safeParse({ file_path: 'a', old_string: '', new_string: 'b' }).success).toBe(false)
    expect(ToolParams.MultiEdit.safeParse({ file_path: 'a', edits: [{ old_string: '', new_string: 'b' }] }).success).toBe(false)
  })

  test('混合换行文件把 CR 显示为字面 \\r 且 Edit 匹配真实 \\r', async () => {
    const dir = await makeTmpDir()
    const p = path.join(dir, 'mix.txt')
    await fs.writeFile(p, 'a\r\nb\nc\n')
    const { ctx } = makeCtx(dir)
    const r = text(await readTool.execute({ file_path: 'mix.txt' }, ctx))
    expect(r).toContain('a\\r')
    const e = await editTool.execute({ file_path: 'mix.txt', old_string: 'a\r\nb', new_string: 'A\r\nB' }, ctx)
    expect(e.isError).toBeFalsy()
    expect(await fs.readFile(p, 'utf8')).toBe('A\r\nB\nc\n')
  })
})

describe('present_plan / ask_user_question 工具', () => {
  test('present_plan approve 与 reject(feedback) 映射结果', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    stub.planDecision = { decision: 'reject', feedback: '需要补充测试步骤' }
    const r1 = await presentPlanTool.execute({ plan: '1. 改 a' }, ctx)
    expect(text(r1)).toContain('需要补充测试步骤')
    expect(stub.planRequests).toEqual(['1. 改 a'])
    stub.planDecision = { decision: 'approve' }
    const r2 = await presentPlanTool.execute({ plan: '1. 改 a 修订' }, ctx)
    expect(r2.isError).toBeFalsy()

    stub.planDecision = { decision: 'approve', feedback: 'APPROVE_WITH_NOTE_99 注意先跑测试' }
    const r3 = await presentPlanTool.execute({ plan: '1. 改 a' }, ctx)
    expect(r3.isError).toBeFalsy()
    expect(text(r3)).toContain('APPROVE_WITH_NOTE_99')
    expect(stub.planRequests.length).toBe(3)
  })

  test('ask_user_question 唯一性校验、回答 JSON 与 dismiss note', async () => {
    const dir = await makeTmpDir()
    const { ctx, stub } = makeCtx(dir)
    const dup = {
      questions: [
        { question: '选哪个？', header: 'A', multi_select: false, options: [{ label: 'x', description: '' }, { label: 'y', description: '' }] },
        { question: '选哪个？', header: 'B', multi_select: false, options: [{ label: 'z', description: '' }, { label: 'w', description: '' }] },
      ],
    }
    const r0 = await askUserQuestionTool.execute(dup as any, ctx)
    expect(r0.isError).toBe(true)
    expect(stub.questionRequests.length).toBe(0)

    const q = {
      questions: [{ question: '用哪个库？', header: 'Lib', multi_select: false, options: [{ label: 'Zod', description: '' }, { label: 'Valibot', description: '' }] }],
    }
    stub.questionDecision = { outcome: 'answered', answers: { '用哪个库？': 'Zod' } }
    const r1 = JSON.parse(text(await askUserQuestionTool.execute(q, ctx)))
    expect(r1.answers['用哪个库？']).toBe('Zod')
    stub.questionDecision = { outcome: 'dismissed' }
    const r2 = JSON.parse(text(await askUserQuestionTool.execute(q, ctx)))
    expect(r2.answers).toEqual({})
    expect(typeof r2.note).toBe('string')
  })
})

describe('Bash 参数 cwd 与宿主直接执行', () => {
  test('cwd 子目录执行与不存在 cwd 拒绝', async () => {
    const dir = await makeTmpDir()
    await fs.mkdir(path.join(dir, 'sub'))
    const { ctx } = makeCtx(dir)
    const r = await bashTool.execute({ command: 'pwd', cwd: 'sub' }, ctx)
    const out = text(r).trim()
    expect(path.basename(out)).toBe('sub')
    const bad = await bashTool.execute({ command: 'pwd', cwd: 'missing-dir' }, ctx)
    expect(bad.isError).toBe(true)
  })

  test('Bash 直接在宿主执行：真实 HOME 与真实文件系统落盘，AGANTO_SANDBOX 开关不再影响', async () => {
    const dir = await makeTmpDir()
    const prev = process.env.AGANTO_SANDBOX
    process.env.AGANTO_SANDBOX = 'on'
    try {
      const { ctx } = makeCtx(dir)
      const r = await bashTool.execute({ command: 'printf "%s" "$HOME" > home-out.txt && echo new > brand-new-file.txt' }, ctx)
      expect(r.isError).toBeFalsy()
      expect(await fs.readFile(path.join(dir, 'home-out.txt'), 'utf8')).toBe(process.env.HOME ?? '')
      expect(await fs.exists(path.join(dir, 'brand-new-file.txt'))).toBe(true)
      const tmpFile = path.join(dir, 'scratch-real.txt')
      const tmpW = await bashTool.execute({ command: `echo temp > ${JSON.stringify(tmpFile)} && cat ${JSON.stringify(tmpFile)}` }, ctx)
      expect(tmpW.isError).toBeFalsy()
      expect(await fs.readFile(tmpFile, 'utf8')).toBe('temp\n')
    } finally {
      if (prev === undefined) delete process.env.AGANTO_SANDBOX
      else process.env.AGANTO_SANDBOX = prev
    }
  })
})
