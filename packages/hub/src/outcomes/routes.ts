import {
  ENDPOINTS,
  fail,
  OUTCOME_RECORD_RE,
  ok,
  outcomesListData,
  outcomesListRequest,
  outcomesShowData,
} from '@raindown/core'
import { Hono } from 'hono'
import { endpointGuard, respond } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { detailOf, type SourceNames, summaryOf } from './present.ts'

type OutcomeReads = Pick<
  LedgerStore,
  'outcomeById' | 'outcomesByWorkspace' | 'allOutcomes' | 'talliesOf'
>

/**
 * 查看成效（add-decision-outcomes D8、D9，第 6 节）：`GET /v1/outcomes`、`GET /v1/outcomes/:id`，
 * 只给使用者本人（其他身份在 `endpointGuard` 就被拒）。不存在的编号（含写法不对的）404 `not_found`。
 * 返回只有人话与计数，没有提交号、账本序号、判据摘要和数据源快照。
 */
export function createOutcomeRoutes(
  ledger: OutcomeReads,
  o: { names: () => Promise<SourceNames> },
): Hono {
  const app = new Hono()
  app.get(ENDPOINTS['outcomes-list'].path, endpointGuard('outcomes-list'), async (c) => {
    const q = outcomesListRequest.safeParse(c.req.query())
    if (!q.success) {
      return respond(
        c,
        fail(
          'usage',
          'invalid_arguments',
          'workspace 要写成 ws/<项目>，state 只能是 pending 或 judged',
        ),
        outcomesListData,
      )
    }
    const filter = q.data.state === undefined ? {} : { state: q.data.state }
    const records =
      q.data.workspace === undefined
        ? ledger.allOutcomes(filter)
        : ledger.outcomesByWorkspace(q.data.workspace, filter)
    const names = await o.names()
    return respond(
      c,
      ok({ outcomes: records.map((r) => summaryOf(r, ledger.talliesOf(r.record), names)) }),
      outcomesListData,
    )
  })
  app.get(ENDPOINTS['outcomes-show'].path, endpointGuard('outcomes-show'), async (c) => {
    const id = c.req.param('id')
    const rec = OUTCOME_RECORD_RE.test(id) ? ledger.outcomeById(id) : null
    if (!rec)
      return respond(
        c,
        fail('failure', 'not_found', `没有这份成效：${id}。请用 raindown outcome list 核对编号。`),
        outcomesShowData,
      )
    return respond(
      c,
      ok(detailOf(rec, ledger.talliesOf(rec.record), await o.names())),
      outcomesShowData,
    )
  })
  return app
}
