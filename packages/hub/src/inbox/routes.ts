import {
  ENDPOINTS,
  exitInboxItem,
  fail,
  type InboxItemData,
  inboxActData,
  inboxActRequest,
  inboxListData,
  inboxListQuery,
  ok,
  USER_ACTOR,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import { jsonBody, respond } from '../ledger/routes.ts'
import { exitReaderFrom } from '../principals/caller.ts'
import { actOnInbox, type InboxActionDeps } from './actions.ts'
import { ownerOnlyInboxItem, stripOwnerOnly } from './reactor.ts'
import { readInboxItem, unboundInboxItem } from './read.ts'

export function createInboxRoutes(deps: InboxActionDeps): Hono {
  const app = new Hono()
  /** 条目的出口（add-observations-and-triage D12）：带来源标记的条目，无资格读者看到固定提示。 */
  const exit = (c: Context, item: InboxItemData): InboxItemData =>
    exitInboxItem(exitReaderFrom(c), item, deps.ledger.inboxItemProvenance(item.id))
  /**
   * 只给本人看的（决策成效 add-decision-outcomes D8）：其他调用方（降级身份、任务绑定）
   * 列表里没有成效条目，正文去掉日报的成效一段。
   */
  const forUser = (c: Context) => c.get('actor') === USER_ACTOR && exitReaderFrom(c).kind === 'user'
  const shown = (c: Context, view: InboxItemData): InboxItemData =>
    forUser(c) ? view : { ...view, body: stripOwnerOnly(view.body, view.id.startsWith('rpt.')) }
  app.get(ENDPOINTS['inbox-list'].path, (c) => {
    const parsed = inboxListQuery.safeParse(c.req.query())
    const owner = forUser(c)
    return respond(
      c,
      parsed.success
        ? ok({
            items: deps.ledger
              .listInboxItems({
                state: parsed.data.state,
                ...(parsed.data.level ? { level: parsed.data.level } : {}),
                ...(parsed.data.workspace ? { workspace: parsed.data.workspace } : {}),
                limit: -1,
              })
              .flatMap((item) =>
                owner
                  ? [item]
                  : ownerOnlyInboxItem(item)
                    ? []
                    : (unboundInboxItem(deps.ledger, item) ?? []),
              )
              .map((item) => shown(c, exit(c, readInboxItem(deps.ledger, item)))),
          })
        : fail('usage', 'invalid_arguments', '收件箱查询参数不合法'),
      inboxListData,
    )
  })
  app.post(ENDPOINTS['inbox-act'].path, async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, inboxActData)
    const parsed = inboxActRequest.safeParse(body.data)
    if (!parsed.success) {
      return respond(c, fail('usage', 'invalid_arguments', '条目操作参数不合法'), inboxActData)
    }
    const acted = await actOnInbox(
      deps,
      c.req.param('id'),
      parsed.data,
      c.get('actor') ?? 'unknown',
    )
    return respond(
      c,
      acted.ok ? ok({ item: shown(c, exit(c, acted.data.item)) }) : acted,
      inboxActData,
    )
  })
  return app
}
