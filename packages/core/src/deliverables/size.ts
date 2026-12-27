import type { Did } from '../ledger/approval-notes.ts'
import { SUBMISSION_MAX_BYTES } from '../ledger/delivery.ts'
import type { NormalizedSheet, SheetProblem } from './types.ts'
import { canonicalJson } from './version.ts'

/**
 * 结果单整体大小（add-delivery-tasks D5）：以规范 JSON `{ summary, fields }` 的 UTF-8 字节数统一判定，
 * 128 KiB 为整体限额。字段各自合法时整体仍可能超限，不保证所有组合都放得下。
 */

/**
 * 交结果时写在结果单外面、但算同一份内容的（add-conversation D12、D13）：做了哪几件重要的事、看到了哪一条补话。
 * 进内容摘要，不算在结果单的大小里。
 */
export interface SheetExtra {
  did?: readonly Did[] | undefined
  seen_note?: string | undefined
}

/** 结果单的规范 JSON：大小与摘要都按它算。没写的几项与没有它们之前逐字节相同。 */
export const sheetJson = (sheet: NormalizedSheet, extra: SheetExtra = {}): string =>
  canonicalJson({
    summary: sheet.summary,
    fields: sheet.fields,
    knowledge: sheet.knowledge,
    model: sheet.model,
    did: extra.did,
    seen_note: extra.seen_note,
  })

/** 结果单规范 JSON 的 UTF-8 字节数（与摘要用的是同一份规范 JSON）。 */
export const sheetBytes = (sheet: NormalizedSheet): number =>
  Buffer.byteLength(sheetJson(sheet), 'utf8')

/** 超过整体限额时返回指向整份结果单的问题，否则返回 `null`。 */
export function sheetSizeProblem(sheet: NormalizedSheet): SheetProblem | null {
  const bytes = sheetBytes(sheet)
  if (bytes <= SUBMISSION_MAX_BYTES) return null
  const kib = (n: number) => Math.ceil(n / 1024)
  return {
    target: 'sheet',
    field: null,
    label: '结果单',
    code: 'invalid',
    message: `结果单总共约 ${kib(bytes)} KiB，超过了 ${kib(SUBMISSION_MAX_BYTES)} KiB 的上限，请精简内容或减少证据条数`,
  }
}
