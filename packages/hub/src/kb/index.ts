import {
  canSeeTask,
  classifyEntryId,
  ENDPOINTS,
  fail,
  type GetOutput,
  getEntry,
  getPinnedSkillEntry,
  KB_OUTCOMES_JUDGED_MAX,
  type KbReader,
  kbGetOutput,
  kbGetRequest,
  kbQueryOutput,
  kbQueryRequest,
  kbReaderOfRole,
  kbSearchOutput,
  kbSearchRequest,
  ok,
  queryIndex,
  type Result,
  searchIndex,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { errorResponse } from '../app.ts'
import { respond } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { fieldIssues } from '../ledger/tasks.ts'
import { kbOutcomeOf } from '../outcomes/present.ts'
import { confirmRoleRead, currentCaller, sameReadScope } from '../principals/caller.ts'
import { readLimitedJson } from '../server/body.ts'
import { type MissedLedger, type MissedReader, recordMissed } from './missed.ts'

/**
 * 任务绑定的知识读取路由（add-worker-credential-isolation D3；knowledge-access "任务绑定会话经中枢读取"）。
 *
 * - `POST /v1/kb/search`、`/v1/kb/get`、`/v1/kb/query` 与 CLI 的 `raindown kb search|get|query`
 *   使用同一个 core 实现，输出结构相同；
 * - 接受任务绑定令牌（`fls_`）与角色凭据（检索、读取；add-role-claims D6）。user 令牌、绑定令牌（含 `node:*`）
 *   一律 403 `scope_denied`：它们的会话在本地读取，不需要这个路由；
 * - 可见范围按令牌绑定的任务所属 workspace 计算（本 workspace 加 global），请求中不能声明 workspace；
 *   别的 workspace 的条目不返回，`kb/get` 对它返回与不存在相同的 not_found；
 * - 令牌每次请求按账本重核（任务结束、租约失效后 401），由鉴权中间件负责。
 */

export interface KbRoutesDeps {
  /** 中枢的 raindown-home；读取其 brain/ 与 state/index.db。 */
  home: string
  now?: () => number
  /**
   * `kb_get` 带 `task` 时核任务可见、取建单事件里固定的技能（add-reviewed-knowledge D9）。
   * 不给时带 `task` 的读取一律 `not_found`，搜不到的也不记。
   */
  ledger?: Pick<
    LedgerStore,
    'roleTaskLookup' | 'latestTaskEvent' | 'outcomesOfDecision' | 'talliesOf'
  > &
    MissedLedger
}

/** 搜的人此刻是谁：角色按原凭据现读（规则也是现在的），读的范围和搜的时候不一样了为 null。 */
async function stillSearching(c: Context, who: MissedReader): Promise<MissedReader | null> {
  if ('task' in who) return who
  const fresh = await currentCaller(c)
  if (!fresh.ok || fresh.data.kind !== 'role') return null
  const { principal } = fresh.data
  return sameReadScope(principal, who.role) ? { role: principal } : null
}

/** 请求体字节上限（先看 Content-Length，再边读边计数）：最长的合法请求也远小于它。 */
const BODY_MAX = 32 * 1024

/**
 * 读取上下文由中枢按认证结果生成（add-role-claims D6；add-reviewed-knowledge D7），请求里不能传：
 * 派工令牌是 `task`（任务项目加 global、能按段读日志）；角色凭据是 `role`（角色文件里现在的项目、读不到日志）。
 * 两者都拿可信条目的公开视图，外部调研只给范围内能读外部内容的角色。其余身份没有读取上下文（403 `scope_denied`）。
 */
function readerOf(c: Context): KbReader | null {
  const auth = c.get('auth')
  if (auth?.kind === 'task') return { kind: 'task', workspace: auth.task.workspace }
  if (auth?.kind === 'role') return kbReaderOfRole(auth.principal)
  return null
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
   * 校验令牌种类与请求体后执行；三个路由共用。`touchesResearch` 为真（检索带 `research: true`、读外部调研）时，
   * 角色读完、返回之前按原凭据再核一次资格（D7，`confirmRoleRead`）：读的过程中权限变了，就按此刻的角色重读一次，
   * 结果与"它从没看得见那条外部调研"时相同；重读后再变就返回 `role_unavailable`。
   */
  const route = <S extends z.ZodType, O>(
    schema: S,
    output: z.ZodType,
    run: (input: z.infer<S>, reader: KbReader, c: Context) => Promise<Result<O>>,
    touchesResearch: (input: z.infer<S>) => boolean = () => false,
  ) => {
    return async (c: Context) => {
      // 先认身份、定读取上下文，再读请求体。
      const reader = readerOf(c)
      if (!reader)
        return errorResponse(c, 'scope_denied', 'kb 读取路由只接受任务绑定令牌和角色凭据')
      const input = await parseBody(c, schema)
      if (!input.ok) return respond(c, input, output)
      const result = await run(input.data, reader, c)
      const auth = c.get('auth')
      if (auth?.kind !== 'role' || !touchesResearch(input.data)) return respond(c, result, output)
      const confirmed = await confirmRoleRead(c, auth.principal)
      if (confirmed.ok) return respond(c, result, output)
      if (confirmed.error.code !== 'role_unavailable') return respond(c, confirmed, output)
      const fresh = await currentCaller(c)
      if (!fresh.ok) return respond(c, fresh, output)
      if (fresh.data.kind !== 'role')
        return respond(c, fail('failure', 'unauthorized', '未授权'), output)
      const reread = await run(input.data, kbReaderOfRole(fresh.data.principal), c)
      const again = await confirmRoleRead(c, fresh.data.principal)
      return respond(c, again.ok ? reread : again, output)
    }
  }

  app.post(
    ENDPOINTS['kb-search'].path,
    route(
      kbSearchRequest,
      kbSearchOutput,
      async (input, reader, c) => {
        const at = now()
        const found = await searchIndex(deps.home, input, reader, { now: new Date(at) })
        const auth = c.get('auth')
        const who =
          auth?.kind === 'task'
            ? { task: auth.task.task_id }
            : auth?.kind === 'role'
              ? { role: auth.principal }
              : null
        if (found.ok && who && deps.ledger)
          await recordMissed(
            { home: deps.home, ledger: deps.ledger, at, recheck: () => stillSearching(c, who) },
            who,
            reader,
            input,
            found.data,
          )
        return found
      },
      (input) => input.research === true,
    ),
  )
  /**
   * 带 `task` 读（D9）：先核这张任务对读者此刻可见，再核标识落在它固定的技能根之下，按固定的树编号读；
   * 其余一律与不存在相同的 `not_found`，不回退到当前版本。派工会话（托管任务）没有固定的技能。
   */
  const pinnedSkills = (task: string, reader: KbReader): { id: string; tree: string }[] | null => {
    if (reader.kind !== 'role' || !deps.ledger) return null
    const found = deps.ledger.roleTaskLookup(task)
    const who = { id: reader.principal.id, workspaces: [...reader.principal.workspaces] }
    if (!found || !canSeeTask(who, found.task)) return null
    const created = deps.ledger.latestTaskEvent(task, 'task.created')
    if (created?.type !== 'task.created' || created.payload.knowledge === undefined) return []
    return created.payload.knowledge.skills.map((s) => ({ id: s.id, tree: s.tree }))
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
    route(
      kbGetRequest,
      kbGetOutput,
      async (input, reader) => {
        if (input.task === undefined) {
          const entry = await getEntry(deps.home, input.id, reader, { now: new Date(now()) })
          return entry.ok ? ok(withOutcomes(entry.data)) : entry
        }
        const pins = pinnedSkills(input.task, reader)
        if (pins === null) return fail('failure', 'not_found', `未找到条目：${input.id}`)
        return getPinnedSkillEntry(deps.home, pins, input.id, reader)
      },
      // 读外部调研、按任务读固定技能：返回前按原凭据复核（期间项目范围变了就按此刻的角色重读）。
      (input) => input.task !== undefined || classifyEntryId(input.id)?.kind === 'research',
    ),
  )
  app.post(
    ENDPOINTS['kb-query'].path,
    route(kbQueryRequest, kbQueryOutput, (input, reader) =>
      queryIndex(deps.home, input.filters, reader),
    ),
  )
  return app
}
