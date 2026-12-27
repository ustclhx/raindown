import { codePoints, fitGraphemes, graphemes, jsonBytes, utf8Bytes } from '../kb/text.ts'
import { docWords, formatEvidenceRef, type NormalizedField } from '../ledger/delivery.ts'
import {
  FLOW_BRIEF_LIST_MAX,
  FLOW_BRIEF_SUMMARY_MAX,
  FLOW_DOC_PAGE_MAX_BYTES,
  giveName,
} from './schema.ts'
import type {
  FlowBrief,
  FlowBriefInput,
  FlowBriefReport,
  FlowBriefRequired,
  FlowBriefSection,
  FlowDocPart,
  FlowDocText,
} from './types.ts'

/**
 * 说明里 `flow` 一段（add-flows D9）和按页读的全文（D8）。给 bot 看的，提到谁都写标识：要拿去对编号。
 */

// ---------- 说明 ----------

/** 截到 `fits` 说放得下为止，末尾写还有多少字；一个字也放不下是空的。 */
function cut(text: string, fits: (s: string) => boolean): string {
  if (fits(text)) return text
  const total = codePoints(text)
  const rest = (kept: string) => `${kept}（还有 ${total - codePoints(kept)} 字）`
  const kept = fitGraphemes(text, (s) => fits(rest(s))).text
  return kept === '' ? '' : rest(kept)
}
/** 最多几个字，"还有 n 字"不算在内。 */
const cutWords = (text: string, max: number): string => {
  if (codePoints(text) <= max) return text
  const kept = fitGraphemes(text, (s) => codePoints(s) <= max).text
  return `${kept}（还有 ${codePoints(text) - codePoints(kept)} 字）`
}
/** 一份写成一行：换行换成斜线。 */
const oneLine = (text: string): string => text.trim().replace(/\s*\n\s*/g, ' / ')

const isList = (gives: FlowBriefReport['gives'], name: string): boolean =>
  Object.entries(gives).some(([key, give]) => give === 'list' && giveName(key) === name)

/** `list` 是一行一条的，只有它截短；一句话最多 300 字，整句给。 */
function fieldText(f: NormalizedField, list = false): string {
  switch (f.type) {
    case 'doc':
      return docWords(f.doc)
    case 'choice':
      return f.choice
    case 'number':
      return String(f.number)
    case 'evidence':
      return f.refs.map(formatEvidenceRef).join('、')
    case 'text':
      return list ? cutWords(oneLine(f.text), FLOW_BRIEF_LIST_MAX) : oneLine(f.text)
  }
}

const contentOf = (of: FlowBriefReport): string =>
  [
    cutWords(oneLine(of.summary), FLOW_BRIEF_SUMMARY_MAX),
    ...of.fields.map((f) => `${f.name}：${fieldText(f, isList(of.gives, f.name))}`),
  ]
    .filter((s) => s !== '')
    .join('；')

/** `share` 是每份摘要和字段内容最多多少字节，`why` 是每条缺席原因最多多少（都是编码后的）。 */
function compose(input: FlowBriefInput, share: number, why: number): FlowBrief {
  const within = (max: number) => (s: string) => jsonBytes(s) - 2 <= max
  const line = (...parts: string[]) => parts.filter((s) => s !== '').join(' ')
  const { step, round, ask, from, missing, back, mine } = input
  const report = (r: FlowBriefReport) =>
    line(r.who, r.submission_id, share === 0 ? '' : cut(contentOf(r), within(share)))
  return {
    step,
    round,
    owner: ask,
    ...(from.length > 0 ? { from: from.map(report) } : {}),
    ...(missing.length > 0
      ? { missing: missing.map((m) => line(m.who, cut(oneLine(m.why), within(why)))) }
      : {}),
    ...(back === null ? {} : { back: back.by === 'user' ? `使用者：${back.note}` : report(back) }),
    ...(mine === null ? {} : { mine }),
  }
}

export const flowBriefRequired: FlowBriefRequired = (input) => compose(input, 0, Infinity)

/** 最大的、放得下的 `n`；连 0 都放不下也给 0。 */
function largest(max: number, fits: (n: number) => boolean): number {
  let [low, high] = [0, max]
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) low = mid
    else high = mid - 1
  }
  return low
}

export const flowBriefSection: FlowBriefSection = (input, room) => {
  const fits = (b: FlowBrief) => jsonBytes({ flow: b }) <= room
  const full = compose(input, Infinity, Infinity)
  if (fits(full)) return full
  if (fits(flowBriefRequired(input)))
    return compose(
      input,
      largest(room, (n) => fits(compose(input, n, Infinity))),
      Infinity,
    )
  return compose(
    input,
    0,
    largest(Math.max(room, 0), (n) => fits(compose(input, 0, n))),
  )
}

// ---------- 长文 ----------

/** 按页读时一项的全文；长文以外的也不截。 */
const wholeText = (f: NormalizedField): string =>
  f.type === 'doc' ? f.doc : f.type === 'text' ? f.text : fieldText(f)

export const flowDocText: FlowDocText = (fields) =>
  [...fields.filter((f) => f.type === 'doc'), ...fields.filter((f) => f.type !== 'doc')]
    .map((f) => `${f.name}\n${wholeText(f)}`)
    .join('\n\n')

export const flowDocPart: FlowDocPart = (text, part) => {
  const pages: string[] = ['']
  let used = 0
  const put = (unit: string, size: number) => {
    if (used + size > FLOW_DOC_PAGE_MAX_BYTES) {
      pages.push('')
      used = 0
    }
    pages[pages.length - 1] += unit
    used += size
  }
  for (const g of graphemes(text)) {
    const size = utf8Bytes(g)
    // 组合符号叠得一页都放不下的，只能按单个字符分。
    if (size <= FLOW_DOC_PAGE_MAX_BYTES) put(g, size)
    else for (const ch of g) put(ch, utf8Bytes(ch))
  }
  const page = pages[part - 1]
  return page === undefined ? null : { text: page, next: part < pages.length ? part + 1 : null }
}
