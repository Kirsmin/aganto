import { ToolParams, TOOL_VERSION } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolContext, ToolResultValue } from './types.js'
import { errResult, inlineOrBlob } from './util.js'
import { discoverSkills, findSkill } from './skills.js'

type Args = z.infer<typeof ToolParams.skill>

export const skillTool: ToolDef = {
  name: 'skill',
  description:
    'Load the full instructions (SKILL.md) of an available skill by name. Skills are discovered from workspace .aganto/skills/<name>/SKILL.md and user ~/.aganto/skills/<name>/SKILL.md; the system prompt lists the skill index. Read-only.',
  params: ToolParams.skill,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `加载技能 ${argv.name}` }
  },
  async execute(argv: Args, ctx: ToolContext): Promise<ToolResultValue> {
    const skill = findSkill(argv.name, { cwd: ctx.cwd, projectRoot: ctx.workspaceRoot })
    if (!skill) {
      const all = discoverSkills({ cwd: ctx.cwd, projectRoot: ctx.workspaceRoot }).map((s) => s.name)
      return errResult(`Unknown skill "${argv.name}". Available skills: ${all.length ? all.join(', ') : '(none)'}`)
    }
    return { content: await inlineOrBlob(`# Skill: ${skill.name}\n\n${skill.content}`, ctx.services.blobPut) }
  },
}
