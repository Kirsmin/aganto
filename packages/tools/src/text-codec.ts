import type { WriteEncoding } from './types.js'

export type LineEndingStyle = 'lf' | 'crlf' | 'mixed'

export interface DecodedText {
  /** 解码后的完整原始文本（不含 BOM 字符），用于新鲜度 hash 与 mixed 精确匹配 */
  rawText: string
  /** 供模型匹配的视图：纯 CRLF 归一为 LF，其余保持 rawText */
  viewText: string
  hasBom: boolean
  encoding: 'utf8' | 'utf16le' | 'utf16be'
  writeEncoding: WriteEncoding
  lineEnding: LineEndingStyle
}

export function detectLineEndingStyle(text: string): LineEndingStyle {
  let hasCrLf = false
  let hasLf = false
  let hasLoneCr = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 13) {
      if (text.charCodeAt(i + 1) === 10) { hasCrLf = true; i++ }
      else hasLoneCr = true
    } else if (code === 10) {
      hasLf = true
    }
  }
  if (hasLoneCr || (hasCrLf && hasLf)) return 'mixed'
  if (hasCrLf) return 'crlf'
  return 'lf'
}

function swapEvenOdd(input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length)
  for (let i = 0; i + 1 < input.length; i += 2) {
    out[i] = input[i + 1]
    out[i + 1] = input[i]
  }
  return out
}

function makeDecoded(rawText: string, hasBom: boolean, encoding: 'utf8' | 'utf16le' | 'utf16be', writeEncoding: WriteEncoding): DecodedText {
  const lineEnding = detectLineEndingStyle(rawText)
  const viewText = lineEnding === 'crlf' ? rawText.replaceAll('\r\n', '\n') : rawText
  return { rawText, viewText, hasBom, encoding, writeEncoding, lineEnding }
}

export function decodeTextBytes(buf: Uint8Array): { ok: true; fmt: DecodedText } | { ok: false; error: string } {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const body = buf.subarray(2, buf.length - (buf.length % 2))
    const text = Buffer.from(body).toString('utf16le').replace(/^\uFEFF/, '')
    return { ok: true, fmt: makeDecoded(text, true, 'utf16le', 'utf16le') }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const end = buf.length - (buf.length % 2)
    const swapped = swapEvenOdd(buf.subarray(2, end))
    const text = Buffer.from(swapped).toString('utf16le').replace(/^\uFEFF/, '')
    return { ok: true, fmt: makeDecoded(text, true, 'utf16be', 'utf16be') }
  }
  const sample = buf.subarray(0, Math.min(8192, buf.length))
  if (sample.includes(0)) {
    // 无 BOM 的 UTF-16 启发式：样本足够长，NUL 高度集中在一侧字节而另一侧几乎无 NUL，且解码后无可疑控制符
    const sampleN = sample.length - (sample.length % 2)
    let evenNul = 0, oddNul = 0
    for (let i = 0; i < sampleN; i += 2) {
      if (sample[i] === 0) evenNul++
      if (sample[i + 1] === 0) oddNul++
    }
    const pairs = Math.max(1, sampleN / 2)
    const oddRatio = oddNul / pairs, evenRatio = evenNul / pairs
    const leCandidate = sampleN >= 64 && oddRatio >= 0.5 && evenRatio <= 0.05
    const beCandidate = sampleN >= 64 && evenRatio >= 0.5 && oddRatio <= 0.05
    if (leCandidate || beCandidate) {
      const le = leCandidate
      const fullN = buf.length - (buf.length % 2)
      const body = le ? buf.subarray(0, fullN) : swapEvenOdd(buf.subarray(0, fullN))
      const text = Buffer.from(body).toString('utf16le')
      let badCtrl = 0
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        if (c < 32 && c !== 10 && c !== 13 && c !== 9) badCtrl++
      }
      if (!text.includes('\u0000') && !text.includes('\uFFFD') && badCtrl === 0) {
        return { ok: true, fmt: makeDecoded(text, false, le ? 'utf16le' : 'utf16be', le ? 'utf16le' : 'utf16be') }
      }
    }
    return { ok: false, error: 'binary file (contains NUL bytes); Read/Edit only support text files' }
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
    const hasBom = decoded.startsWith('\uFEFF')
    const rawText = hasBom ? decoded.slice(1) : decoded
    return { ok: true, fmt: makeDecoded(rawText, hasBom, 'utf8', 'utf8') }
  } catch {
    return { ok: false, error: 'not valid UTF-8 text (possibly another encoding such as GBK, or a binary file); convert to UTF-8 or inspect via Bash' }
  }
}

/** 把模型视图内容还原为写回文件用的完整字符串（纯 CRLF 恢复 \r\n，BOM 补回 U+FEFF） */
export function materializeContent(viewText: string, fmt: Pick<DecodedText, 'lineEnding' | 'hasBom'>): { content: string; rawText: string } {
  const rawText = fmt.lineEnding === 'crlf'
    ? viewText.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')
    : viewText
  return { content: (fmt.hasBom ? '\uFEFF' : '') + rawText, rawText }
}

/** Read 展示单行内容：纯 CRLF 去 \r；mixed 把 \r 显示为字面 \r 两字符以便模型识别位置 */
export function renderLineForRead(lineWithoutLf: string, lineEnding: LineEndingStyle): string {
  const s = lineEnding === 'crlf' && lineWithoutLf.endsWith('\r') ? lineWithoutLf.slice(0, -1) : lineWithoutLf
  return lineEnding === 'mixed' ? s.replaceAll('\r', '\\r') : s
}
