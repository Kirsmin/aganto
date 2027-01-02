// @aganto/tools —— Aganto 内置工具集（present_plan 由计划模式注入，request_permission 由 Host 动态注入交互会话）
export type {
  ToolDef,
  ToolContext,
  InteractionService,
  WriteEncoding,
  ToolResultValue,
  FsJournalService,
  FileOpMeta,
  SubagentService,
  AgentListRow,
  AgentInspectResult,
  JobService,
  JobInfo,
  ToolIntent,
  BashSandboxSpec,
  SystemdScope,
} from './types.js'

export { inlineOrBlob, INLINE_LIMIT, PREVIEW_LIMIT } from './util.js'
export { decodeTextBytes, materializeContent } from './text-codec.js'
export { grepBackend, setRgPath, rgBinary } from './grep.js'
export { bashResourceKeys } from './bash.js'
export { analyzeBashReadOnly, type BashReadOnlyResult } from './bash-readonly.js'
export { containsSudoCommand, extractSudoCommands, verifySudoPassword, buildSudoWrapperArgv, resolveSudoBinary } from './sudo.js'
export {
  buildBashSpawnPlan, buildSystemdBashArgv, probeSystemdRun, resetSystemdRunCache, stopSystemdUnit, newSystemdUnitName,
  type BashSpawnPlan, type BuildBashSpawnOpts, type SystemdBashArgvOpts, type SystemdRuntime,
} from './systemd-run.js'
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
import { agentOutputTool } from './agent-output.js'
import { agentControlTool } from './agent-control.js'
import { jobOutputTool } from './job-output.js'
import { jobKillTool } from './job-kill.js'
import { webFetchTool } from './web-fetch.js'
import { skillTool } from './skill.js'
import { presentPlanTool } from './present-plan.js'
import { askUserQuestionTool } from './ask-user-question.js'
import { requestPermissionTool } from './request-permission.js'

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
  agentOutputTool,
  agentControlTool,
  jobOutputTool,
  jobKillTool,
  webFetchTool,
  skillTool,
  presentPlanTool,
  askUserQuestionTool,
  requestPermissionTool,
}

/** 内置工具全集（顺序即注册顺序；present_plan 仅计划模式动态暴露给模型） */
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
    agentOutputTool,
    agentControlTool,
    jobOutputTool,
    jobKillTool,
    webFetchTool,
    skillTool,
    presentPlanTool,
    askUserQuestionTool,
    requestPermissionTool,
  ]
}