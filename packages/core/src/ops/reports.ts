import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import type { reportsDailyData } from '../ledger/observation-protocol.ts'
import { renderDailyReport } from '../reports/daily.ts'
import { fail } from '../result.ts'
import { dateString } from '../schema/common.ts'
import { defineOperation, requireUser } from './operation.ts'

/**
 * 看日报（add-observations-and-triage D16；daily-report"在哪看"）：只给使用者本人。
 * 不带参数看最近一天；`--date` 看某一天；`--today` 现算今天到此刻（不记账本）。
 */
export const reportShowOp = defineOperation({
  name: 'report_show',
  cli: 'report show',
  summary:
    '看日报：昨天监测了什么、出过什么事、什么在等你（只限使用者本人）。不带参数看最近一天，--date 看某一天，--today 看今天到现在',
  input: z.strictObject({
    date: dateString.optional().meta({ description: '哪一天（YYYY-MM-DD）' }),
    today: z.boolean().optional().meta({ description: '现算今天到现在（不记下来）' }),
  }),
  userOnly: true,
  access: 'read',
  run: async (input: { date?: string; today?: boolean }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    if (input.today && input.date !== undefined) {
      return fail('usage', 'invalid_arguments', '--date 和 --today 只能写一个')
    }
    return new HubClient(ctx).request(
      'reports-daily',
      input.today ? { today: 'true' } : input.date === undefined ? {} : { date: input.date },
    )
  },
  human: ({
    report,
    stored,
    digest_time,
    task_titles,
    task_questions,
    knowledge_changes,
    playbook_titles,
  }: z.infer<typeof reportsDailyData>) => {
    if (report === null) {
      return `这一天还没有日报。日报每天 ${digest_time} 算前一天的；想看今天到现在，用 raindown report show --today。`
    }
    const head = stored
      ? `日报 ${report.date}`
      : `今天（${report.date}）到现在（现算的，明天 ${digest_time} 出正式日报）`
    return `${head}\n\n${renderDailyReport(report, {
      today: !stored,
      titles: new Map(Object.entries(task_titles)),
      questions: new Map(Object.entries(task_questions)),
      changes: new Map(Object.entries(knowledge_changes)),
      pages: new Map(Object.entries(playbook_titles)),
    })}`
  },
})
