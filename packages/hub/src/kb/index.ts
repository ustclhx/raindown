import {
  canSeeTask,
  ENDPOINTS,
  fail,
  type GetOutput,
  getEntry,
  getPinnedEntry,
  KB_OUTCOMES_JUDGED_MAX,
  kbGetOutput,
  kbGetRequest,
  kbReaderOfRole,
  kbSearchOutput,
  kbSearchRequest,
  mustRead,
  ok,
  type PinnedRef,
  type Principal,
  pinnedPageMissing,
  pinnedRefOf,
  type Result,
  readablePageIds,
  roleActor,
  searchIndex,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { errorResponse } from '../app.ts'
import { isClaimDue } from '../delivery/expiry.ts'
import { claimSeq, fixedPages, knowledgeIn, pageRead } from '../ledger/page-reads.ts'
import { respond } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { fieldIssues } from '../ledger/tasks.ts'
import { kbOutcomeOf } from '../outcomes/present.ts'
import { confirmRoleRead, currentCaller } from '../principals/caller.ts'
import { readLimitedJson } from '../server/body.ts'
import { type MissedLedger, missedOf } from './missed.ts'

/**
 * 角色的知识读取路由（add-role-claims D6）。
 *
 * - `POST /v1/kb/search`、`/v1/kb/get` 与 CLI 的 `raindown kb search|get` 使用同一个 core 实现，输出结构相同；
 * - 只接受角色凭据。user 令牌、绑定令牌一律 403 `scope_denied`：它们的会话在本地读取，不需要这个路由；
 * - 可见范围按角色文件里现在的项目计算（加 global），请求中不能声明 workspace；
 *   别的 workspace 的条目不返回，`kb/get` 对它返回与不存在相同的 not_found。
 */

export interface KbRoutesDeps {
  /** 中枢的 raindown-home；读取其 brain/ 与 state/index.db。 */
  home: string
  now?: () => number
  /**
   * `kb_get` 带 `task` 时核任务可见、取建单事件里固定的几页，读到了记一笔（add-playbook-pages P4、P5）。
   * 不给时带 `task` 的读取一律 `not_found`，搜不到的也不记。
   */
  ledger?: Pick<
    LedgerStore,
    | 'roleTaskLookup'
    | 'latestTaskEvent'
    | 'taskEvents'
    | 'activeClaim'
    | 'append'
    | 'outcomesOfDecision'
    | 'talliesOf'
  > &
    MissedLedger
}

/** 读到的结果，和定下来要返回它时才做的事（记搜空）。 */
interface Read<O> {
  result: Result<O>
  onReturn?: ((confirmed: Principal) => void) | null
  /** 按任务读的：最后一次等待结束后再核一次此刻读不读得到，记下读过；给出失败就只返回它。 */
  settle?: (confirmed: Principal) => Result<never> | null
}

/** 请求体字节上限（先看 Content-Length，再边读边计数）：最长的合法请求也远小于它。 */
const BODY_MAX = 32 * 1024

/**
 * 读取上下文由中枢按认证结果生成（add-role-claims D6；add-reviewed-knowledge D7），请求里不能传：
 * 角色凭据是 `role`（角色文件里现在的项目、读不到日志），拿可信条目的公开视图，外部调研只给范围内能读外部内容的角色。
 * 其余身份没有读取上下文（403 `scope_denied`）。
 */
function readerOf(c: Context): Principal | null {
  const auth = c.get('auth')
  return auth?.kind === 'role' ? auth.principal : null
}

async function parseBody<S extends z.ZodType>(c: Context, schema: S): Promise<Result<z.infer<S>>> {
  const body = await readLimitedJson(c, BODY_MAX, '请求体不是合法的 JSON 或超过 32 KiB')
  if (!body.ok) return body
  const data = body.data
  const parsed = schema.safeParse(data)
  if (parsed.success) return { ok: true, data: parsed.data }
  const fields = fieldIssues(parsed.error.issues, data)
  return fail(
    'usage',
    'invalid_arguments',
    `请求体不合法：${fields.map((f) => f.message).join('；')}`,
    fields,
  )
}

export function createKbRoutes(deps: KbRoutesDeps): Hono {
  const app = new Hono()
  const now = deps.now ?? Date.now

  /**
   * 校验令牌种类与请求体后执行；两个路由共用。读完、返回之前一律按原凭据再核一次资格（撤权立即生效）：
   * 角色的权限在读的过程中变了，就按此刻的角色重读一次，结果与"它从没看得见那些"时
   * 相同，重读后再变就返回 `role_unavailable`。搜空只在第一次复核就通过时记：被拒的、重读的都不记。
   */
  const route = <S extends z.ZodType, O>(
    schema: S,
    output: z.ZodType,
    /** 读完请求体调用一次，返回读一遍的做法；重读时不再重新开始。`arrived` 是请求到达时账本写到了第几条。 */
    open: (
      input: z.infer<S>,
      principal: Principal,
      arrived: number,
    ) => (principal: Principal) => Promise<Read<O>>,
  ) => {
    return async (c: Context) => {
      // 先认身份、定读取上下文，再读请求体。
      const principal = readerOf(c)
      if (!principal) return errorResponse(c, 'scope_denied', 'kb 读取路由只接受角色凭据')
      const input = await parseBody(c, schema)
      if (!input.ok) return respond(c, input, output)
      const run = open(input.data, principal, c.get('arrivedSeq'))
      const { result, onReturn, settle } = await run(principal)
      const confirmed = await confirmRoleRead(c, principal)
      if (confirmed.ok) {
        const lost = settle?.(confirmed.data)
        if (lost) return respond(c, lost, output)
        onReturn?.(confirmed.data)
        return respond(c, result, output)
      }
      if (confirmed.error.code !== 'role_unavailable') return respond(c, confirmed, output)
      const fresh = await currentCaller(c)
      if (!fresh.ok) return respond(c, fresh, output)
      if (fresh.data.kind !== 'role')
        return respond(c, fail('failure', 'unauthorized', '未授权'), output)
      const reread = await run(fresh.data.principal)
      const again = await confirmRoleRead(c, fresh.data.principal)
      return respond(c, again.ok ? (reread.settle?.(again.data) ?? reread.result) : again, output)
    }
  }

  app.post(
    ENDPOINTS['kb-search'].path,
    route(kbSearchRequest, kbSearchOutput, (input) => async (principal) => {
      const at = now()
      const reader = kbReaderOfRole(principal)
      const found = await searchIndex(deps.home, input, reader, { now: new Date(at) })
      if (!found.ok || !deps.ledger) return { result: found }
      const { home, ledger } = deps
      return {
        result: found,
        onReturn: await missedOf({ home, ledger, at }, principal, reader, input, found.data),
      }
    }),
  )
  /** 带 `task` 读（add-playbook-pages P4）：任务看不看得到、固定了哪几页、这位读得到其中哪几页，都按此刻算。 */
  const readablePins = (task: string, principal: Principal): PinnedRef[] | null => {
    if (!deps.ledger) return null
    const found = deps.ledger.roleTaskLookup(task)
    const who = { id: principal.id, workspaces: [...principal.workspaces] }
    if (!found || !canSeeTask(who, found.task)) return null
    const refs = fixedPages(deps.ledger, task)
    const readable = readablePageIds(deps.home, refs, principal.workspaces)
    return refs.filter((ref) => readable.has(ref.id))
  }

  /** 这位此刻的有效领取；到期了、清扫还没写下的不算。 */
  const heldClaim = (task: string, principal: Principal): string | null => {
    const claim = deps.ledger?.activeClaim(task) ?? null
    return claim?.claimant === roleActor(principal.id) && !isClaimDue(claim, now())
      ? claim.claim_id
      : null
  }

  /** 记下读过（P5）：请求开始时的领取到现在没换才记，记过的不再记；写不下就不给内容，让它重试。 */
  function record(task: string, id: string, claimId: string | null, me: Principal) {
    const ledger = deps.ledger
    if (!ledger || claimId === null || heldClaim(task, me) !== claimId) return null
    const events = ledger.taskEvents(task)
    const page = mustRead(knowledgeIn(events)).find((p) => p.id === id)
    const workspace = events[0]?.workspace
    if (page === undefined || workspace === undefined || pageRead(events, claimId, id)) return null
    const { version, content } = page
    const written = ledger.append(
      {
        type: 'task.page_read',
        task_id: task,
        workspace,
        payload: { claim_id: claimId, id, version, content },
      },
      { actor: 'hub' },
    )
    return written.ok
      ? null
      : fail('retryable', 'hub_busy', '读到了，但没能记下你读过这一页，请原样再读一次')
  }

  /**
   * 读到可信的决策（add-decision-outcomes D8）：条目已按读者的可见范围核过，再按条目自己的项目与标识一起取
   * 在测的一份和最近 3 份已判的，附上只读的 `outcomes`。没有成效时不带这一项，与"这条决策没有度量"逐字节相同。
   * 只加在可信条目上：外部调研、技能文件、日志都没有 `type: decision`，原样返回。
   */
  const withOutcomes = (data: GetOutput): GetOutput => {
    const ledger = deps.ledger
    if (!ledger || data.tier !== 'internal' || !('type' in data) || data.type !== 'decision') {
      return data
    }
    const workspace = data.fields.workspace
    if (typeof workspace !== 'string') return data
    const records = ledger.outcomesOfDecision(workspace, data.id, KB_OUTCOMES_JUDGED_MAX)
    if (records.length === 0) return data
    return {
      ...data,
      outcomes: records.map((r) => kbOutcomeOf(r, ledger.talliesOf(r.record))),
    }
  }

  app.post(
    ENDPOINTS['kb-get'].path,
    route(kbGetRequest, kbGetOutput, ({ id, task }, first, arrived) => {
      if (task === undefined)
        return async (principal) => {
          const entry = await getEntry(deps.home, id, kbReaderOfRole(principal), {
            now: new Date(now()),
          })
          return { result: entry.ok ? ok(withOutcomes(entry.data)) : entry }
        }
      // 认身份、读请求体都要等待，这中间才领到的不算。
      const held = heldClaim(task, first)
      const since = held === null ? undefined : claimSeq(deps.ledger?.taskEvents(task) ?? [], held)
      const claimId = since !== undefined && since <= arrived ? held : null
      const unseen = fail('failure', 'not_found', `未找到条目：${id}`)
      return async (principal) => {
        const pins = readablePins(task, principal)
        if (pins === null) return { result: unseen }
        const result = await getPinnedEntry(deps.home, pins, id, kbReaderOfRole(principal))
        return {
          result,
          settle: (confirmed) => {
            const left = readablePins(task, confirmed)
            if (left === null) return unseen
            if (pinnedRefOf(left, id) === undefined) return pinnedPageMissing(id)
            return result.ok ? record(task, id, claimId, confirmed) : null
          },
        }
      }
    }),
  )
  return app
}
