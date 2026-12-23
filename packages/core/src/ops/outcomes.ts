import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import type { OutcomesShowData, outcomesListData } from '../ledger/outcome-protocol.ts'
import { EMPTY_LIST_TEXT, outcomeDetailWords, outcomeListWords } from '../outcomes/words.ts'
import { defineOperation, requireUser } from './operation.ts'

/**
 * 看成效（add-decision-outcomes D8、D9，第 6 节）：只给使用者本人。人话来自接口返回（由 `outcomes/words.ts` 生成），
 * 这里只排版，不另写模板。
 */

type ListData = z.infer<typeof outcomesListData>

export const outcomeListOp = defineOperation({
  name: 'outcome_list',
  cli: 'outcome list',
  summary:
    '列出决策的成效：每份成效目标现在怎样、判过没有、结论是什么（只限使用者本人）。可按项目、状态筛',
  input: z.strictObject({
    workspace: z.string().max(200).optional().meta({ description: '只看这个项目（ws/<id>）' }),
    state: z
      .string()
      .max(16)
      .optional()
      .meta({ description: 'pending（观察中的）或 judged（已判的）；不写两种都列' }),
  }),
  userOnly: true,
  access: 'read',
  run: async (input: { workspace?: string; state?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return new HubClient(ctx).request('outcomes-list', input)
  },
  human: (data: ListData) => {
    if (data.outcomes.length === 0) return EMPTY_LIST_TEXT
    return data.outcomes.map(outcomeListWords).join('\n\n')
  },
})

export const outcomeShowOp = defineOperation({
  name: 'outcome_show',
  cli: 'outcome show',
  summary: '查看一份成效：结论、观察期每天的统计和缺什么（只限使用者本人）',
  input: z.strictObject({ id: z.string().max(200).meta({ description: '成效编号（oc-…）' }) }),
  positional: ['id'],
  userOnly: true,
  access: 'read',
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return new HubClient(ctx).request('outcomes-show', undefined, { id: input.id })
  },
  human: (o: OutcomesShowData) => outcomeDetailWords(o),
})
