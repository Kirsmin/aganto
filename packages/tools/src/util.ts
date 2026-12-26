// 内部共享工具函数（inlineOrBlob、路径解析、子进程封装）
import * as path from 'node:path'
import type { ToolContext, ToolResultValue } from './types.js'

/** 成功结果内联上限（>30000 字符走 blob + 2000 预览；失败由 host 截 10000 head/tail） */
export const INLINE_LIMIT = 30000
export const PREVIEW_LIMIT = 2000

/**
 * 成功输出 >30000 字符 → { blobRef, size, preview(前 2000), truncated:true }，否则原字符串。
 */
export async function inlineOrBlob(
  content: string,
  put: (s: string) => Promise<string>,
): Promise<ToolResultValue['content']> {
  if (content.length <= INLINE_LIMIT) return content
  const blobRef = await put(content)
  return {
    blobRef,
    size: content.length,
    preview: content.slice(0, PREVIEW_LIMIT),
    truncated: true,
  }
}

/** 内容 hash（用于 Read→Edit 新鲜度校验） */
export function contentHash(s: string): string {
  return new Bun.CryptoHasher('sha256').update(s).digest('hex')
}

/** 相对路径基于 ctx.cwd 解析为绝对路径 */
export function absPath(ctx: ToolContext, p: string): string {
  return path.resolve(ctx.cwd, p)
}

/** 结构化错误结果 */
export function errResult(message: string): ToolResultValue {
  return { content: message, isError: true }
}

export interface ProcResult {
  exitCode: number
  stdout: string
  stderr: string
  /** 是否因超时被杀 */
  timedOut: boolean
}

/**
 * 通用子进程执行：捕获 stdout/stderr，尊重 ctx.signal 与超时（abort 即 kill）。
 * 用于 git / grep 等无需进程组语义的短命令。
 */
const PROC_STREAM_CAP = 4 * 1024 * 1024

async function readCappedText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const dec = new TextDecoder('utf-8')
  let text = ''
  let truncated = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      text += dec.decode(value, { stream: true })
      if (text.length > PROC_STREAM_CAP) {
        text = text.slice(-PROC_STREAM_CAP)
        truncated = true
      }
    }
    text += dec.decode()
  } catch { /* 超时或中断中止流 */ }
  return truncated ? `[output stream capped at ${PROC_STREAM_CAP} chars, showing tail]\n` + text : text
}

export async function runProc(
  cmd: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProcResult> {
  const ac = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, timeoutMs)
  const onAbort = () => ac.abort()
  if (signal) {
    if (signal.aborted) ac.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', signal: ac.signal })
    const [stdout, stderr] = await Promise.all([
      readCappedText(proc.stdout as ReadableStream<Uint8Array>),
      readCappedText(proc.stderr as ReadableStream<Uint8Array>),
    ])
    const exitCode = await proc.exited
    return { exitCode, stdout, stderr, timedOut }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 计算 old_string 匹配位置对应的 1-based 行号 */
export function lineOfIndex(content: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < content.length; i++) {
    if (content[i] === '\n') line++
  }
  return line
}

/** 找出 needle 在 haystack 中所有字面匹配的下标 */
export function findAllOccurrences(haystack: string, needle: string): number[] {
  const out: number[] = []
  if (!needle.length) return out
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    out.push(idx)
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return out
}
