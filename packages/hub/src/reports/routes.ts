import { ENDPOINTS, fail, ok, reportsDailyData, reportsDailyRequest } from '@raindown/core'
import { Hono } from 'hono'
import { endpointGuard, respond } from '../ledger/routes.ts'
import type { DailyReports } from './daily.ts'

/**
 * 看日报（add-observations-and-triage D16；daily-report"在哪看"）：`GET /v1/reports/daily`，只给使用者本人
 * （其他身份在 `endpointGuard` 就被拒）。不带参数给最近一天；`date` 给那一天已入账的；`today=true` 现算
 * 今天到此刻，不入账。日报本身只有计数、编号、时间段和对象摘要；任务标题和没等到回答的那一问另外从账本现取，
 * 可能是外部原文（带 `external` 标记），已清洗、遮蔽，只有本人读得到。
 */
export function createReportRoutes(reports: DailyReports, digestTime: () => string): Hono {
  const app = new Hono()
  app.get(ENDPOINTS['reports-daily'].path, endpointGuard('reports-daily'), async (c) => {
    const q = reportsDailyRequest.safeParse(c.req.query())
    if (!q.success) {
      return respond(
        c,
        fail(
          'usage',
          'invalid_arguments',
          '日期要写成 YYYY-MM-DD；看今天到现在用 today=true，两者只能给一个',
        ),
        reportsDailyData,
      )
    }
    if (q.data.today) {
      const report = await reports.today()
      return respond(
        c,
        ok({
          report,
          stored: false,
          digest_time: digestTime(),
          task_titles: reports.taskTitles(report),
          task_questions: reports.taskQuestions(report),
          knowledge_changes: await reports.knowledgeChanges(report),
          playbook_titles: await reports.playbookTitles(report),
        }),
        reportsDailyData,
      )
    }
    const report = q.data.date === undefined ? reports.latest() : reports.stored(q.data.date)
    return respond(
      c,
      ok({
        report,
        stored: report !== null,
        digest_time: digestTime(),
        task_titles: reports.taskTitles(report),
        task_questions: reports.taskQuestions(report),
        knowledge_changes: await reports.knowledgeChanges(report),
        playbook_titles: await reports.playbookTitles(report),
      }),
      reportsDailyData,
    )
  })
  return app
}
