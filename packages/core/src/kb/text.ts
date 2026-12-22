/**
 * 知识模块共用的字节与截短工具（add-reviewed-knowledge 第 1A 节）。
 *
 * 与 `principals/brief.ts` 里的同名工具口径相同，单独放一份是为了不让知识模块反过来依赖任务说明
 * （第 5 节 `brief.ts` 会引用知识模块，互相引用会成环）。
 */

/** 字符串的 UTF-8 字节数（落单的代理项按 3 字节计，与 `TextEncoder` 一致）。 */
export const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8')

/** 值的最终紧凑 JSON 的 UTF-8 字节数。 */
export const jsonBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value))

/** 码点个数："1–200 字"之类的上限按它算。 */
export const codePoints = (text: string): number => {
  let n = 0
  for (const _ of text) n++
  return n
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** 按使用者看到的字形切分：带组合符号的字母、带肤色或连接符的表情各算一个。 */
export const graphemes = (text: string): string[] =>
  Array.from(segmenter.segment(text), (s) => s.segment)

/**
 * 取满足 `fits` 的最长完整字形前缀（`fits` 对前缀长度单调）。原文满足就原样返回。
 * 永远不切开字形，所以不会切坏多字节字符或组合字符。
 */
export function fitGraphemes(
  text: string,
  fits: (candidate: string) => boolean,
): { text: string; truncated: boolean } {
  if (fits(text)) return { text, truncated: false }
  const units = graphemes(text)
  let low = 0
  let high = units.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(units.slice(0, mid).join(''))) low = mid
    else high = mid - 1
  }
  return { text: units.slice(0, low).join(''), truncated: true }
}

/** 按 UTF-8 字节（不转义）截到不超过 `maxBytes` 的完整字形前缀。 */
export const truncateUtf8 = (text: string, maxBytes: number) =>
  fitGraphemes(text, (s) => utf8Bytes(s) <= maxBytes)
