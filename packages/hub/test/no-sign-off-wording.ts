import { taskShowOp } from '@raindown/core'
import { unescapeHtml } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 不等使用者的任务（只等中枢查的、自动开的审查、试单）的说法守卫（add-auto-accept D1、D3）：
 * 网页、`task show` 和给角色的任务说明整段都不能让人以为要签收。
 */
const FORBIDDEN: readonly [RegExp, string][] = [
  [
    /待验收|等你?验收|等人(审阅|验收)/,
    '任务状态用 taskStatusText，结果单状态用 submissionStateText（传任务的状态和阶段）；别处写“当前结果单”“原结果单”',
  ],
  [
    /要你签收|等你签收|还没有?签收/,
    '先用 isSelfClosing 判断，交了就自动结束的写 SELF_CLOSING_TEXT；其余用 signOffText、expectsOwner',
  ],
  [
    /人工确认|需要人看|要人看|要本人/,
    '交了就自动结束的任务不列人工确认：按 isSelfClosing（网页 selfClosing）过滤约定里和检查结果里的这几条',
  ],
]

/** 命中的说法与改法；空数组表示没问题。 */
export const signOffWordingProblems = (text: string): string[] =>
  FORBIDDEN.flatMap(([re, fix]) => {
    const m = re.exec(text)
    return m === null ? [] : [`“${text.slice(Math.max(0, m.index - 15), m.index + 20)}”：${fix}`]
  })

export const pageText = (html: string) => visibleText(unescapeHtml(html))

/** `task show` 给人看的整段；末尾“事件：”之后是原始记录，不是说法，不算。 */
// biome-ignore lint/suspicious/noExplicitAny: 接口响应的 data 原样交给命令行的格式化函数
export const cliShow = (data: any): string =>
  (taskShowOp.human?.(data) ?? '').split('\n事件：')[0] ?? ''
