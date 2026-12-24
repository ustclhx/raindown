import { redactKnownSecrets } from '../ledger/redact.ts'

/**
 * 外部原文的清洗与切片（add-observations-and-triage D12）：第 1A 节完整实现，查数据、任务说明、
 * 事件流等出口都用这一份。
 *
 * - **清洗**：去掉 Unicode 类别 Cf（格式字符：双向控制、零宽、标签字符等）、Co（私用区）、Cc（控制字符）
 *   与落单的代理项（Cs，不成对的半个字符），但保留换行 `\n` 和制表 `\t`；再做 NFC 规范化。
 * - **切片**：按完整字符（码点）切成稳定的片，每片按 **JSON 转义后的 UTF-8 字节数** 计（引号、反斜杠、
 *   换行在响应里是两个字节），不超过上限；同一原文两次切片相同。
 */

/** 任务说明里每片的上限（D12）。 */
export const BRIEF_SLICE_MAX_BYTES = 1024
/** 数据查询里每片的上限（D12）。 */
export const QUERY_SLICE_MAX_BYTES = 4096

// 换行和制表以外的 Cc，加 Cf、Co、Cs。`u` 标志下落单的代理项按码点归为 Cs。
const STRIP_RE = /(?![\n\t])[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu

/** 清洗一段原文：去不可见与控制字符（保留换行、制表），再 NFC。 */
export function sanitizeExternal(text: string): string {
  return text.replace(STRIP_RE, '').normalize('NFC').replace(STRIP_RE, '')
}

/** 一个字符写进 JSON 字符串后占多少 UTF-8 字节。 */
export function jsonCharBytes(ch: string): number {
  return Buffer.byteLength(JSON.stringify(ch), 'utf8') - 2
}

/** 一段文字写进 JSON 字符串后占多少 UTF-8 字节（不含两边的引号）。 */
export const jsonTextBytes = (text: string): number =>
  Buffer.byteLength(JSON.stringify(text), 'utf8') - 2

/**
 * 把（已清洗的）文字按完整字符切成每片不超过 `maxBytes`（JSON 转义后）的片。空文字返回空数组。
 * 贪心从头切，结果只取决于文字和上限，所以稳定。
 */
export function sliceText(text: string, maxBytes: number): string[] {
  if (!Number.isInteger(maxBytes) || maxBytes < 6) throw new Error('切片上限至少 6 字节')
  const out: string[] = []
  let cur = ''
  let used = 0
  for (const ch of text) {
    const cost = jsonCharBytes(ch)
    if (used + cost > maxBytes) {
      out.push(cur)
      cur = ''
      used = 0
    }
    cur += ch
    used += cost
  }
  if (cur !== '') out.push(cur)
  return out
}

/**
 * 清洗后切片：出口拿到原文时都走这一步。清洗去掉零宽字符后，原来被拆开的密钥会重新连上，
 * 所以切片之前再按已登记的名单遮一遍（精确匹配，不会改动别的数据）。
 */
export const sanitizeAndSlice = (text: string, maxBytes: number): string[] =>
  sliceText(redactKnownSecrets(sanitizeExternal(text)), maxBytes)
