import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import type {
  OutcomeSummaryView,
  OutcomesShowData,
  outcomesListData,
} from '../ledger/outcome-protocol.ts'
import { CUT_REASON_WORDS, dateWords, NO_OUTCOMES_TEXT, VERDICT_LABEL } from '../outcomes/words.ts'
import { defineOperation, requireUser } from './operation.ts'

/**
 * 看成效（add-decision-outcomes D8、D9，第 6 节）：只给使用者本人。人话来自接口返回（由 `outcomes/words.ts` 生成），
 * 这里只排版，不另写模板。
 */

type ListData = z.infer<typeof outcomesListData>

/** 列表里的状态小标：在测，或已判的结论（截断的写明原因）。 */
function stateLabel(o: OutcomeSummaryView): string {
  if (o.verdict === undefined) return '在测'
  const label = VERDICT_LABEL[o.verdict]
  if (o.cut !== undefined) return `${label}（${CUT_REASON_WORDS[o.cut].what}）`
  return o.late ? `${label}（补判）` : label
}

/** 列表为空时说明为什么空、下一步做什么（命令行拿不到筛选条件，两种情形一起说）。 */
const EMPTY_LIST_TEXT = `没有成效记录。${NO_OUTCOMES_TEXT}已判的要等到判定日那天早上才会有；如果加了 --workspace 或 --state，去掉再看全部。`

export const outcomeListOp = defineOperation({
  name: 'outcome_list',
  cli: 'outcome list',
  summary:
    '列出决策的成效：每份度量现在怎样、判过没有、结论是什么（只限使用者本人）。可按项目、状态筛',
  input: z.strictObject({
    workspace: z.string().max(200).optional().meta({ description: '只看这个项目（ws/<id>）' }),
    state: z
      .string()
      .max(16)
      .optional()
      .meta({ description: 'pending（在测的）或 judged（已判的）；不写两种都列' }),
  }),
  userOnly: true,
  run: async (input: { workspace?: string; state?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return new HubClient(ctx).request('outcomes-list', input)
  },
  human: (data: ListData) => {
    if (data.outcomes.length === 0) return EMPTY_LIST_TEXT
    return data.outcomes
      .map((o) => `${o.id}（${o.workspace}，${stateLabel(o)}）\n  ${o.measure}\n  ${o.summary}`)
      .join('\n\n')
  },
})

/** 逐天一行。 */
function dayLine(d: OutcomesShowData['days'][number]): string {
  const head = `  ${dateWords(d.date)}：`
  if (!d.recorded) return `${head}${d.note ?? '还没记下'}`
  const counts = `算数 ${d.counted} 次，坏 ${d.bad} 次，没测成 ${d.unknown} 次`
  return d.complete ? `${head}${counts}` : `${head}${counts}；数据不全：${d.note}`
}

export const outcomeShowOp = defineOperation({
  name: 'outcome_show',
  cli: 'outcome show',
  summary: '查看一份度量的成效：结论、观察期每一天的计数和缺什么（只限使用者本人）',
  input: z.strictObject({ id: z.string().max(200).meta({ description: '成效编号（oc-…）' }) }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return new HubClient(ctx).request('outcomes-show', undefined, { id: input.id })
  },
  human: (o: OutcomesShowData) =>
    [
      `${o.summary}`,
      o.measure,
      `${o.id}（${o.workspace}）定下于 ${dateWords(o.fixed_on)}，判定日 ${dateWords(o.judge_on)}${
        o.judged_on === undefined ? '' : `，${dateWords(o.judged_on)}判出`
      }${o.late ? '（补判）' : ''}。`,
      `合计：算数 ${o.counted} 次，坏 ${o.bad} 次，没测成 ${o.unknown} 次${
        o.ratio === null ? '' : `，坏的比例 ${o.ratio}`
      }。`,
      '观察期每一天：',
      ...o.days.map(dayLine),
      ...(o.tasks.length > 0
        ? [`相关任务：${o.tasks.join('、')}${o.tasks_truncated ? '（只列了前 20 张）' : ''}`]
        : []),
    ].join('\n'),
})
