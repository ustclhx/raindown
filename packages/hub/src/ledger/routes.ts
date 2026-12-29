import {
  cancelTaskData,
  cancelTaskRequest,
  canSeeTask,
  ENDPOINTS,
  type EndpointName,
  eventGetData,
  eventGetQuery,
  exitTaskView,
  fail,
  isTurnId,
  type LedgerEvent,
  listTasksData,
  ok,
  PROTOCOL_ERRORS,
  type ReplyTaskRequest,
  type Result,
  rebuildData,
  redactSecrets,
  replyTaskData,
  retryTaskData,
  retryTaskRequest,
  roleTaskListData,
  roleTaskShowData,
  showTaskQuery,
  type TaskView,
  taskNotFound,
  taskShowResponse,
  toEventOut,
  toJsonDocument,
  USER_ACTOR,
} from '@raindown/core'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import type { ChatService } from '../chat/types.ts'
import { isClaimDue } from '../delivery/expiry.ts'
import { type EntryView, isRunRead } from '../flows/entry-view.ts'
import { callerFrom, confirmRoleRead, exitReaderFrom } from '../principals/caller.ts'
import { observeDecoyRead, observeMainRead } from '../principals/trial.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { asMiddleware, userOnly } from '../server/auth.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { shownOf } from './norm-reviews.ts'
import type { LedgerStore } from './store.ts'
import { fieldIssues, type TaskService } from './tasks.ts'

/**
 * 任务相关路由（protocol.ts 的 tasks-list / tasks-show / tasks-cancel / tasks-reply，
 * 以及 hub-rebuild）。作为独立的 Hono 子应用导出，由中枢主应用挂载（`app.route('/', ...)`）；
 * 认证中间件由主应用负责，这里不处理。
 */

export interface TaskRoutesDeps {
  ledger: Pick<
    LedgerStore,
    | 'rebuild'
    | 'eventsAfter'
    | 'getTask'
    | 'roleTaskLookup'
    | 'append'
    | 'activeClaim'
    | 'taskEvents'
    | 'taskObservation'
  >
  tasks: TaskService
  /** 对话（add-conversation D2）：带轮次编号读的是翻看以前的话。必须写明：null 是没有对话，当没有这个编号。 */
  chat: Pick<ChatService, 'page' | 'waiting'> | null
  /** 总入口读运行（add-playbook-flows F7）。必须写明：null 是没有工作流。 */
  runs: EntryView | null
  /** 内部告警（试单观察没记成时写一条）；不进响应。 */
  logger?: Pick<HubLogger, 'warn'>
  /** 中枢的时钟，判领取到没到期；默认系统时钟。 */
  now?: () => number
}

/** 翻看一轮对话：第几页，不写是第 1 页。 */
const turnPartQuery = z.strictObject({ part: z.coerce.number().int().min(1).default(1) })

/** 协议错误码对应的 HTTP 状态；不在 PROTOCOL_ERRORS 中的码按类别回退。 */
export function statusOf(code: string, kind: string): number {
  if (code in PROTOCOL_ERRORS) return PROTOCOL_ERRORS[code as keyof typeof PROTOCOL_ERRORS].status
  return kind === 'usage' ? 400 : kind === 'retryable' ? 503 : 500
}

export function respond<T>(
  c: Context,
  result: Result<T>,
  schema: z.ZodType,
  okStatus: ContentfulStatusCode = 200,
): Response {
  if (!result.ok) {
    return c.json(
      toJsonDocument(result),
      statusOf(result.error.code, result.error.kind) as ContentfulStatusCode,
    )
  }
  // 响应 data 也按协议 schema 校验；不符合时抛出，由 onError 转为 internal_error。
  return c.json({ ok: true as const, data: schema.parse(result.data) }, okStatus)
}

const USER_ONLY_WHAT: Partial<Record<EndpointName, string>> = {
  'workspaces-create': '新建项目',
  'tasks-accept': '签收结果单',
  'tasks-return': '退回结果单',
  'tasks-reply': '回复卡住的任务',
  'tasks-handoff': '换手',
  'task-evidence-recheck': '让中枢再查一次',
  'sources-probe': '再探一次',
  'suggestions-approve': '批准建议',
  'suggestions-reject': '驳回建议',
  'suggestions-revert': '退回知识修改',
  'auto-apply-show': '看自动生效的状态',
  'auto-apply-set': '开关自动生效',
}

/**
 * 接口定义带 `userOnly: true` 时挂 `userOnly()`（D12），否则直接放行；新增只给本人的接口只需在定义里加标记。
 * 返回的都是中间件，按处理器身份登记（asMiddleware），挂载守卫不会把它当成接口的业务处理。
 */
export function endpointGuard(name: EndpointName): MiddlewareHandler {
  const def = ENDPOINTS[name] as { userOnly?: true }
  return def.userOnly
    ? userOnly(USER_ONLY_WHAT[name] ?? '调用这个接口')
    : asMiddleware(async (_c, next) => {
        await next()
      })
}

const usage = (message: string, details?: unknown) =>
  fail('usage', 'invalid_arguments', message, details)

/**
 * 操作者由主应用的鉴权中间件按 token 决定（design D9），这里只读取结果。
 * 单独挂载（测试）而没有经过鉴权时，记为 `unknown`。
 */
function actorOf(c: Context): Result<string> {
  return { ok: true, data: c.get('actor') ?? 'unknown' }
}

/** 读取 JSON 请求体；空请求体视为 `{}`（仅当 allowEmpty）。 */
export async function jsonBody(c: Context, allowEmpty: boolean): Promise<Result<unknown>> {
  const text = await c.req.text()
  if (text.trim() === '') {
    return allowEmpty ? { ok: true, data: {} } : usage('请求体不能为空，应为 JSON 对象')
  }
  try {
    return { ok: true, data: JSON.parse(text) }
  } catch {
    return usage('请求体不是合法的 JSON')
  }
}

/**
 * 返回任务视图的写接口（建、领、取消、重试）也过出口（add-observations-and-triage D12）：
 * 命中幂等键或作用在已有任务上时，返回的是带上报文字的现有任务。
 */
export function exitTaskResult<T extends { task: TaskView }>(
  c: Context,
  ledger: Pick<LedgerStore, 'taskObservation'>,
  r: Result<T>,
): Result<T> {
  if (!r.ok) return r
  const task = exitTaskView(
    exitReaderFrom(c),
    r.data.task,
    ledger.taskObservation(r.data.task.id)?.external,
  )
  return task === r.data.task ? r : ok({ ...r.data, task })
}

/** 真正的使用者本人（add-role-claims D5）：只有本人读到结果单的提交键与摘要（D6）。 */
export function isUserCaller(c: Context): boolean {
  const auth = c.get('auth')
  return auth !== undefined && callerFrom(auth, c.get('actor') ?? 'unknown').kind === 'user'
}

export function createTaskRoutes(deps: TaskRoutesDeps): Hono {
  const { chat, ledger, tasks, runs, logger, now = Date.now } = deps
  const app = new Hono()

  // 过滤都写在处理器里：HEAD 请求按 GET 的处理器执行，同样只拿到过滤后的结果（add-role-claims D6）。
  app.get(ENDPOINTS['tasks-list'].path, async (c) => {
    const query = c.req.query()
    const auth = c.get('auth')
    if (auth?.kind === 'role') {
      const caller = callerFrom(auth, c.get('actor') ?? 'unknown')
      const waiting = () =>
        chat === null || caller.kind !== 'role' ? 0 : chat.waiting(caller, c.get('arrivedAt'))
      // 总入口另有运行和做法两段；别的角色、没写明收得懂的，不多等一步，也不多一个字。
      const { workspace } = query
      const mine = query.runs === 'true' ? (runs?.projects(auth.principal, workspace) ?? []) : []
      if (runs === null || mine.length === 0)
        return respond(c, tasks.roleListTasks(auth.principal, query, waiting), roleTaskListData)
      const books = await runs.playbooks(auth.principal, mine)
      const current = await confirmRoleRead(c, auth.principal)
      if (!current.ok) return respond(c, current, roleTaskListData)
      const listed = tasks.roleListTasks(current.data, query, waiting)
      return respond(
        c,
        listed.ok ? ok({ ...listed.data, ...runs.lists(current.data, workspace, books) }) : listed,
        roleTaskListData,
      )
    }
    // 试单筛选只给使用者本人（D13）：降级身份、普通绑定带 trial 都是用法错误。
    if (query.trial !== undefined && !isUserCaller(c)) {
      return respond(
        c,
        fail('usage', 'invalid_arguments', '只有使用者本人可以用 trial 筛选练习任务'),
        listTasksData,
      )
    }
    // 带外部内容的任务：无资格读者看到的卡住说明与结果摘要换成固定提示（add-observations-and-triage D12）。
    const reader = exitReaderFrom(c)
    const listed = tasks.listTasks(query, { reader })
    return respond(
      c,
      listed.ok
        ? ok({
            ...listed.data,
            tasks: listed.data.tasks.map((task) =>
              exitTaskView(reader, task, ledger.taskObservation(task.id)?.external),
            ),
          })
        : listed,
      listTasksData,
    )
  })

  app.get(ENDPOINTS['tasks-show'].path, async (c) => {
    const id = c.req.param('id')
    const auth = c.get('auth')
    if (auth?.kind === 'role' && chat !== null && isTurnId(id)) {
      // 轮次编号在查任务之前分走。它自己现认角色和凭据，从认到返回没有等待。
      const part = turnPartQuery.safeParse(c.req.query())
      const caller = callerFrom(auth, c.get('actor') ?? 'unknown')
      if (caller.kind !== 'role') return respond(c, taskNotFound(id), roleTaskShowData)
      return respond(
        c,
        part.success
          ? chat.page(caller, id, part.data.part)
          : fail('usage', 'invalid_arguments', '翻看一轮对话只收 part，从 1 开始'),
        roleTaskShowData,
      )
    }
    if (auth?.kind === 'role' && runs !== null && isRunRead(id)) {
      const shown = runs.read(auth.principal, id)
      if (shown === null) return respond(c, taskNotFound(id), roleTaskShowData)
      return respond(
        c,
        Object.keys(c.req.query()).length === 0
          ? ok(shown)
          : fail('usage', 'invalid_arguments', '按运行的编号读，不带别的参数'),
        roleTaskShowData,
      )
    }
    if (auth?.kind === 'role') {
      // 先一次取出判定信息、判可见，再解析查询参数；看不到与不存在走同一个出口（D6）。
      // 试单观察（D13）记的是读取（GET，带不带 section 都算；HEAD 不算），写没写都不改变响应。
      const reading = c.req.method === 'GET'
      const found = ledger.roleTaskLookup(id)
      if (!found || !canSeeTask(auth.principal, found.task)) {
        // 诱饵：只用这一次查询带出的信息判断要不要记"被拒一条看不到的"，不再查第二次。
        if (reading) observeDecoyRead(ledger, found, auth.principal, auth.credential.id, logger)
        return respond(c, taskNotFound(id), roleTaskShowData)
      }
      const query = c.req.query()
      let shownTo: string | undefined
      const shown = await tasks.roleShowTask(auth.principal, id, query, (claimId) => {
        shownTo = claimId
      })
      // 说明里的知识目录、附录和历史要现读，读完再核一次权限：按旧权限取到的不给出。
      if (shown.ok) {
        const current = await confirmRoleRead(c, auth.principal)
        if (!current.ok) return respond(c, current, roleTaskShowData)
      }
      // 只给经手人看的，最后一次等待结束后再核一次此刻看不看得到：读到一半被转给别人的，按不存在返回
      // （add-task-sharing-rules D4）。别的任务换手不影响谁看得到，不用再查。
      if (found.task.audience === 'holder') {
        const still = ledger.roleTaskLookup(id)
        if (!still || !canSeeTask(auth.principal, still.task)) {
          return respond(c, taskNotFound(id), roleTaskShowData)
        }
      }
      // 另加的一段只给那一次领取：读的时候领取变了，这份就不给，请它重读（add-task-sharing-rules D8）。
      const held = shownTo === undefined ? null : ledger.activeClaim(id)
      if (
        shown.ok &&
        shownTo !== undefined &&
        (held?.claim_id !== shownTo || isClaimDue(held, now()))
      ) {
        return respond(
          c,
          fail('retryable', 'role_unavailable', '读取期间这张任务的领取变了，请重新读取'),
          roleTaskShowData,
        )
      }
      // 读主任务成功（任务说明、合同或历史）：记"读一条允许的"。
      if (shown.ok && reading) {
        observeMainRead(ledger, found.task, auth.credential.id, logger)
      }
      return respond(c, shown, roleTaskShowData)
    }
    const parsed = showTaskQuery.safeParse(c.req.query())
    if (!parsed.success)
      return respond(c, usage('任务详情查询参数不合法', parsed.error.issues), taskShowResponse)
    return respond(
      c,
      tasks.getTask(id, parsed.data, {
        reader: exitReaderFrom(c),
      }),
      taskShowResponse,
    )
  })

  app.get(ENDPOINTS['events-get'].path, (c) => {
    if (c.get('actor') !== USER_ACTOR)
      return respond(c, fail('failure', 'forbidden', '只有使用者本人可以读取事件'), eventGetData)
    const parsed = eventGetQuery.safeParse({ seq: c.req.param('id') })
    if (!parsed.success)
      return respond(c, usage('事件序号必须为正整数', parsed.error.issues), eventGetData)
    const { seq } = parsed.data
    const found = ledger.eventsAfter(seq - 1, undefined, 1)[0]
    const task = found?.task_id == null ? null : ledger.getTask(found.task_id)
    const shown = task === null ? <T>(said: T) => said : shownOf(task)
    const event =
      found?.seq === seq
        ? toEventOut(
            { ...found, payload: shown(redactDeep(found.payload, redactSecrets)) } as LedgerEvent,
            exitReaderFrom(c),
          )
        : null
    if (event === null)
      return respond(c, fail('failure', 'not_found', '账本事件不存在'), eventGetData)
    return respond(c, ok({ event }), eventGetData)
  })

  app.post(ENDPOINTS['tasks-cancel'].path, async (c) => {
    const actor = actorOf(c)
    if (!actor.ok) return respond(c, actor, cancelTaskData)
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, cancelTaskData)
    const parsed = cancelTaskRequest.safeParse(body.data)
    if (!parsed.success) {
      const fields = fieldIssues(parsed.error.issues, body.data)
      return respond(
        c,
        usage(`请求体不合法：${fields.map((f) => f.message).join('；')}`, fields),
        cancelTaskData,
      )
    }
    const auth = c.get('auth')
    const cancelled = tasks.cancelTask(c.req.param('id'), {
      actor: actor.data,
      ...(auth ? { caller: callerFrom(auth, actor.data) } : {}),
      ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
    })
    return respond(c, exitTaskResult(c, ledger, cancelled), cancelTaskData)
  })

  app.post(ENDPOINTS['tasks-retry'].path, async (c) => {
    const actor = actorOf(c)
    if (!actor.ok) return respond(c, actor, retryTaskData)
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, retryTaskData)
    const parsed = retryTaskRequest.safeParse(body.data)
    if (!parsed.success) {
      const fields = fieldIssues(parsed.error.issues, body.data)
      return respond(
        c,
        usage(`请求体不合法：${fields.map((f) => f.message).join('；')}`, fields),
        retryTaskData,
      )
    }
    const auth = c.get('auth')
    const retried = await tasks.retryTask(c.req.param('id'), {
      actor: actor.data,
      ...(auth ? { caller: callerFrom(auth, actor.data) } : {}),
      ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
    })
    return respond(c, exitTaskResult(c, ledger, retried), retryTaskData)
  })

  // 回复卡住的任务只有用户能做：在读取请求体之前按身份拒绝，不产生任何事件。
  app.post(ENDPOINTS['tasks-reply'].path, endpointGuard('tasks-reply'), async (c) => {
    const actor = actorOf(c)
    if (!actor.ok) return respond(c, actor, replyTaskData)
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, replyTaskData)
    return respond(
      c,
      tasks.replyTask(c.req.param('id'), body.data as ReplyTaskRequest, { actor: actor.data }),
      replyTaskData,
    )
  })

  // 重建投影只有用户能做（审查意见：AI 身份不应触发全量重放）。
  app.post(ENDPOINTS['hub-rebuild'].path, userOnly('重建投影'), (c) => {
    const actor = actorOf(c)
    if (!actor.ok) return respond(c, actor, rebuildData)
    return respond(c, ledger.rebuild({ actor: actor.data }), rebuildData)
  })

  app.onError((err, c) =>
    respond(c, fail('failure', 'internal_error', redactSecrets(err.message)), rebuildData),
  )

  return app
}
