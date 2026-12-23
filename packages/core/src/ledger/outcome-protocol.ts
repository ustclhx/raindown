import { z } from 'zod'
import { CUT_REASONS } from '../outcomes/cut.ts'
import { VERDICTS } from '../outcomes/judge.ts'
import { dateString, workspaceRef } from '../schema/common.ts'
import { taskId } from './common.ts'
import { decisionEntryId, outcomeRecordId } from './outcome-events.ts'

/**
 * 查看成效的两个接口的请求与响应模式（add-decision-outcomes D8、D9，第 6 节）。
 *
 * 只给本人（`userOnly`）。响应里的人话都由 `core/src/outcomes/words.ts` 生成；
 * 不带提交号、账本序号、判据摘要、数据源快照和采样原文。
 */

export const OUTCOME_STATES = ['pending', 'judged'] as const
export type OutcomeState = (typeof OUTCOME_STATES)[number]

export const outcomesListRequest = z
  .strictObject({
    workspace: workspaceRef.optional().meta({ description: '只看这个项目；不写看全部项目' }),
    state: z
      .enum(OUTCOME_STATES)
      .optional()
      .meta({ description: 'pending 观察中的；judged 已判的；不写两种都列' }),
  })
  .meta({ title: 'GET /v1/outcomes 查询参数' })

/** 一份度量的概况：列表里每份一条，详情里也带这些。 */
export const outcomeSummaryView = z.strictObject({
  id: outcomeRecordId,
  workspace: workspaceRef,
  decision: decisionEntryId,
  title: z.string().meta({ description: '生效时的决策标题' }),
  state: z.enum(OUTCOME_STATES),
  measure: z.string().meta({ description: '成效目标写成一句话' }),
  judge_on: dateString,
  first_day: dateString,
  last_day: dateString,
  verdict: z.enum(VERDICTS).optional().meta({ description: '已判的才有' }),
  cut: z.enum(CUT_REASONS).optional().meta({ description: '中途截断的原因；到期判定没有' }),
  judged_on: dateString.optional().meta({ description: '判定是哪一天做的；已判的才有' }),
  late: z.boolean().meta({ description: '补判：到期判定且判定日期晚于判定日' }),
  summary: z.string().meta({ description: '观察中的写进度，已判的写结论那一句' }),
})
export type OutcomeSummaryView = z.infer<typeof outcomeSummaryView>

export const outcomesListData = z
  .strictObject({ outcomes: z.array(outcomeSummaryView) })
  .meta({ title: 'GET /v1/outcomes' })

/** 观察期里的一天。没记下的天 `recorded` 为 false，数字都是 0。 */
export const outcomeDayView = z.strictObject({
  date: dateString,
  recorded: z.boolean(),
  complete: z.boolean(),
  counted: z.number().int().min(0),
  bad: z.number().int().min(0),
  unknown: z.number().int().min(0),
  note: z.string().nullable().meta({ description: '这一天不完整时缺什么；完整为 null' }),
})

export const outcomesShowRequest = z
  .strictObject({})
  .meta({ title: 'GET /v1/outcomes/:id 查询参数' })
export const outcomesShowData = z
  .strictObject({
    ...outcomeSummaryView.shape,
    fixed_on: dateString.meta({ description: '生效的日期' }),
    observe: z.string().meta({ description: '观察期一句话' }),
    counted: z.number().int().min(0),
    bad: z.number().int().min(0),
    unknown: z.number().int().min(0),
    ratio: z.string().nullable().meta({ description: '实测比例（百分数），零分母为 null' }),
    days: z.array(outcomeDayView),
    tasks: z.array(taskId).meta({ description: '决策 sources 里的任务' }),
    tasks_truncated: z.literal(true).optional().meta({ description: '任务没列全（只列前 20 张）' }),
  })
  .meta({ title: 'GET /v1/outcomes/:id' })
export type OutcomesShowData = z.infer<typeof outcomesShowData>

/** `kb_get` 读决策时附带的一份成效（add-decision-outcomes D8）：只有这几项，没有任何内部信息。 */
export const kbOutcomeView = z.strictObject({
  id: outcomeRecordId,
  state: z.enum(OUTCOME_STATES),
  verdict: z.enum(VERDICTS).optional().meta({ description: '已判的才有' }),
  judge_on: dateString,
  late: z.boolean().optional().meta({ description: '补判；已判的才有' }),
  cut: z.enum(CUT_REASONS).optional(),
  sentence: z.string().meta({ description: '固定模板生成的一句话' }),
})
export type KbOutcomeView = z.infer<typeof kbOutcomeView>
/** 读一条决策最多带几份已判的（另加在测的那一份）。 */
export const KB_OUTCOMES_JUDGED_MAX = 3
