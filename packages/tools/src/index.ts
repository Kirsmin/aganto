// @aganto/tools —— Aganto 19 个内置工具
export type {
  ToolDef,
  ToolContext,
  ToolResultValue,
  FsJournalService,
  FileOpMeta,
  SubagentService,
  JobService,
  JobInfo,
  ToolIntent,
} from './types.js'

export { inlineOrBlob, INLINE_LIMIT, PREVIEW_LIMIT } from './util.js'
export { grepBackend, setRgPath, rgBinary } from './grep.js'
export { bashResourceKeys } from './bash.js'
export { sandboxBackend, sandboxAvailable, sandboxedBashArgv, resetSandboxCache } from './sandbox.js'
export { discoverSkills, findSkill, parseSkillMd, formatSkillsIndex, type Skill } from './skills.js'

import type { ToolDef } from './types.js'
import { readTool } from './read.js'
import { editTool } from './edit.js'
import { multiEditTool } from './multi-edit.js'
import { writeTool } from './write.js'
import { globTool } from './glob.js'
import { grepTool } from './grep.js'
import { bashTool } from './bash.js'
import { gitTool } from './git.js'
import { deleteTool } from './delete.js'
import { moveTool } from './move.js'
import { todoWriteTool } from './todo.js'
import { expandTool } from './expand.js'
import { subagentTool } from './subagent.js'
import { sendMessageTool } from './send-message.js'
import { listAgentsTool } from './list-agents.js'
import { jobOutputTool } from './job-output.js'
import { jobKillTool } from './job-kill.js'
import { webFetchTool } from './web-fetch.js'
import { skillTool } from './skill.js'

export {
  readTool,
  editTool,
  multiEditTool,
  writeTool,
  globTool,
  grepTool,
  bashTool,
  gitTool,
  deleteTool,
  moveTool,
  todoWriteTool,
  expandTool,
  subagentTool,
  sendMessageTool,
  listAgentsTool,
  jobOutputTool,
  jobKillTool,
  webFetchTool,
  skillTool,
}

/** 19 个内置工具（顺序即注册顺序） */
export function createBuiltinTools(): ToolDef[] {
  return [
    readTool,
    editTool,
    multiEditTool,
    writeTool,
    globTool,
    grepTool,
    bashTool,
    gitTool,
    deleteTool,
    moveTool,
    todoWriteTool,
    expandTool,
    subagentTool,
    sendMessageTool,
    listAgentsTool,
    jobOutputTool,
    jobKillTool,
    webFetchTool,
    skillTool,
  ]
}