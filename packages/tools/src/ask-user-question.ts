import { ToolParams, TOOL_VERSION, questionUniquenessError } from '@aganto/schema'
import type { z } from 'zod'
import type { ToolDef, ToolResultValue } from './types.js'
import { errResult } from './util.js'

type Args = z.infer<typeof ToolParams.ask_user_question>

export const askUserQuestionTool: ToolDef = {
  name: 'ask_user_question',
  description:
    'Ask the user structured multiple-choice questions (1-4) with options and wait for their button-based answer during a run. Use when user input genuinely changes your next action; do not overuse for trivial decisions you can infer. Each question has unique question text, 2-4 options (2-4 distinct labels; do NOT include an Other option yourself — the UI adds one automatically with a custom input), optional header (≤12 chars), and multi_select flag. The result is JSON with an `answers` object keyed by question text (single-select: label string; multi-select: comma-separated labels; custom: user text). If dismissed, answers is empty with a note — decide based on context and do not re-ask.',
  params: ToolParams.ask_user_question,
  version: TOOL_VERSION,
  readonly: true,
  resourceKeys(): string[] {
    return []
  },
  intentFor(argv: Args) {
    return { kind: 'none', resourceKeys: [], summary: `向用户提问（${argv.questions.length} 个问题）` }
  },
  async execute(argv: Args, ctx): Promise<ToolResultValue> {
    const err = questionUniquenessError(argv.questions)
    if (err) return errResult(`Invalid questions: ${err}. Fix duplicates and call ask_user_question again.`)
    const r = await ctx.services.interaction.askQuestion(argv.questions, ctx.signal)
    if (r.outcome === 'dismissed') {
      return { content: JSON.stringify({ answers: {}, note: 'user dismissed the question prompt without answering' }) }
    }
    return { content: JSON.stringify({ answers: r.answers ?? {} }) }
  },
}
