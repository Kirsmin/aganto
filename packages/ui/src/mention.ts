export interface MentionToken { start: number; end: number; query: string }

/** 提取光标前的 @ / ＠ 提及词元：排除邮箱、路径内 @ 与 ASCII 单词内 @；允许中文紧邻触发 */
export function mentionTokenAt(text: string, cursorPos?: number): MentionToken | null {
  const len = text.length
  const pos = Math.max(0, Math.min(len, cursorPos ?? len))
  let s = pos - 1
  while (s >= 0 && !/\s/.test(text[s])) s--
  s++
  const word = text.slice(s, pos)
  const idx = Math.max(word.lastIndexOf('@'), word.lastIndexOf('＠'))
  if (idx < 0) return null
  const start = s + idx
  if (start > 0) {
    const prev = text[start - 1]
    if (/[A-Za-z0-9./\\_-]/.test(prev)) return null
  }
  return { start, end: pos, query: text.slice(start + 1, pos) }
}

export function insertMentionAt(text: string, range: { start: number; end: number }, label: string, relPath: string): { text: string; cursor: number } {
  const labelClean = label.replace(/\s+/g, '') || relPath.split('/').filter(Boolean).pop() || relPath
  const insert = `@${labelClean} `
  const next = text.slice(0, range.start) + insert + text.slice(range.end)
  return { text: next, cursor: range.start + insert.length }
}
