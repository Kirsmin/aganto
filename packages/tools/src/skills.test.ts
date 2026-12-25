import { describe, test, expect, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseSkillMd, discoverSkills, findSkill, formatSkillsIndex } from './skills.js'
import { skillTool } from './skill.js'
import { makeCtx, makeTmpDir } from './testutil.js'

describe('Skills 发现与解析', () => {
  test('parseSkillMd：frontmatter name/description；回退到一级标题与首段', () => {
    const a = parseSkillMd('---\nname: review\ndescription: 代码审查流程\n---\n\n# Review\n正文', 'dir')
    expect(a).toEqual({ name: 'review', description: '代码审查流程' })
    const b = parseSkillMd('# Deploy Guide\n\n部署步骤说明\n更多', 'dir')
    expect(b.name).toBe('Deploy Guide')
    expect(b.description).toBe('部署步骤说明')
    expect(parseSkillMd('只有正文', 'fallback').name).toBe('fallback')
  })

  test('discoverSkills：工作区逐级 + 用户目录；同名工作区优先', async () => {
    const dir = await makeTmpDir()
    const ws = path.join(dir, 'ws'); const sub = path.join(ws, 'sub'); const home = path.join(dir, 'home')
    fs.mkdirSync(path.join(ws, '.aganto', 'skills', 'review'), { recursive: true })
    fs.mkdirSync(path.join(sub, '.aganto', 'skills', 'local'), { recursive: true })
    fs.mkdirSync(path.join(home, '.aganto', 'skills', 'user-skill'), { recursive: true })
    fs.writeFileSync(path.join(ws, '.aganto', 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: 工作区审查\n---\n审查清单正文')
    fs.writeFileSync(path.join(sub, '.aganto', 'skills', 'local', 'SKILL.md'), '# 本地技能\n\n只在本目录')
    fs.writeFileSync(path.join(home, '.aganto', 'skills', 'user-skill', 'SKILL.md'), '---\nname: user-skill\ndescription: 用户技能\n---\n用户正文')
    const skills = discoverSkills({ cwd: sub, projectRoot: ws, homeDir: home })
    expect(skills.map((s) => s.name).sort()).toEqual(['review', 'user-skill', '本地技能'])
    expect(formatSkillsIndex(skills)).toContain('review: 工作区审查')
    expect(findSkill('REVIEW', { cwd: sub, projectRoot: ws, homeDir: home })?.content).toContain('审查清单正文')
    expect(formatSkillsIndex([])).toBeNull()
  })

  test('skill 工具：按名加载完整内容；未知名称返回可用列表', async () => {
    const dir = await makeTmpDir()
    fs.mkdirSync(path.join(dir, '.aganto', 'skills', 'fmt'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.aganto', 'skills', 'fmt', 'SKILL.md'), '# fmt\n\n格式化规范正文')
    const { ctx } = makeCtx(dir)
    const r = await skillTool.execute({ name: 'fmt' }, ctx)
    expect(r.isError).toBeFalsy()
    const text = typeof r.content === 'string' ? r.content : ('preview' in r.content ? r.content.preview : '')
    expect(text).toContain('格式化规范正文')
    const bad = await skillTool.execute({ name: 'nope' }, ctx)
    expect(bad.isError).toBe(true)
    expect(String(bad.content)).toContain('fmt')
    expect(skillTool.readonly).toBe(true)
    expect(skillTool.resourceKeys({}, ctx)).toEqual([])
  })
})
