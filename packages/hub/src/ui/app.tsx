import {
  type BotArchiveService,
  ENDPOINTS,
  exitInboxItem,
  fail,
  flowPersonTag,
  hideSecrets,
  INBOX_ACTIONS,
  INBOX_LEVELS,
  inboxActData,
  knowledgeSnapshots,
  listPrincipals,
  localDate,
  NO_REGISTERED_SECRETS,
  ok,
  raindownPaths,
  readPrincipal,
  redactSecrets,
  toJsonDocument,
  uiLoginCodeData,
} from '@raindown/core'
import type { Context, MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ReactNode } from 'react'
import { z } from 'zod'
import type { ConnectService } from '../connect/types.ts'
import { deliveryDetail } from '../delivery/service.ts'
import { flowBasisOf } from '../flows/basis.ts'
import { MISSED_REF } from '../flows/missed.ts'
import type { FlowSchedule } from '../flows/schedule.ts'
import type { FlowService } from '../flows/types.ts'
import { actOnInbox, type InboxActionDeps } from '../inbox/actions.ts'
import { availableInboxActions } from '../inbox/read.ts'
import { respond, statusOf } from '../ledger/routes.ts'
import { asMiddleware, userOnly } from '../server/auth.ts'
import type { HubLogger } from '../server/maintenance.ts'
import type { SuggestionService } from '../suggestions/service.ts'
import { ICON_SVG, type UiAssetName, uiAssets } from './assets.ts'
import { createBoard } from './board-routes.tsx'
import { createBotPages } from './bot-routes.tsx'
import { type ChatPagesDeps, mountChatPages } from './chat-routes.tsx'
import { mountConnectPages } from './connect-routes.tsx'
import { friendlyMessage } from './error-text.ts'
import { errorPages } from './error-views.tsx'
import { mountFlowPages } from './flow-routes.tsx'
import { runHref } from './flow-words.ts'
import { formValue, readLimitedForm, SMALL_FORM_MAX_BYTES } from './forms.ts'
import { Board, type BoardModel, InboxPage, type UiItem } from './inbox-views.tsx'
import { taskPlaybooks } from './knowledge-pages.ts'
import { type KnowledgePagesDeps, mountKnowledgePages } from './knowledge-routes.tsx'
import { LoginPage } from './login-view.tsx'
import { normLinks } from './norm-links.ts'
import { createOutcomePages, type OutcomePagesDeps } from './outcome-routes.tsx'
import type { EveryStateOf } from './playbook-use.ts'
import type { ProgressReader } from './progress-board.ts'
import { loadProjectNames } from './project-names.ts'
import { fragment, page } from './render.ts'
import { rememberPage, takePage } from './return-page.ts'
import { mountRolePages, type RolePagesDeps } from './role-routes.tsx'
import { type RunFacts, runFacts } from './run-facts.ts'
import { SESSION_TTL_MS, type UiSessions } from './sessions.ts'
import { readShell, withShell } from './shell.tsx'
import { mountSourcePages, type SourcePagesDeps } from './source-routes.tsx'
import { EXTERNAL_SUGGESTION, suggestionName } from './suggestion-names.ts'
import { mountSuggestionPages } from './suggestion-routes.tsx'
import { readRoles, roleNames } from './task-reads.ts'
import { mountTaskPages, type TaskPagesDeps } from './task-routes.tsx'
import { MessagePage } from './task-shared.tsx'

/**
 * 网页（`/ui`）。"全部提醒"页（add-m1-inbox 6.1，design D5；inbox-web spec）的地址是 `/ui/inbox`，
 * 从看板"等你"一组的页头进；`/ui` 跳到看板（redesign-web-ui D4）。
 *
 * 与 `/v1` 分开的鉴权路径：
 * - 只接受 Host 为 `127.0.0.1:<端口>` 或 `localhost:<端口>` 的请求（防 DNS rebinding），
 *   中枢本身只监听回环地址；
 * - 会话 cookie 只对 `/ui` 路径有效（Path=/ui），`/v1` 的鉴权只认 Bearer token，不读 cookie；
 * - 写操作只走 `/ui` 下的专用接口，校验会话与 Origin（必须是本机地址和同一端口，缺少 Origin 一律拒绝），
 *   再以 `user` 身份、`via: web` 调用收件箱的内部操作。
 */

export const SESSION_COOKIE = 'raindown_ui_session'

/** `/ui` 下所有响应都带的安全头。 */
export const UI_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
    "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}

export interface UiAppDeps {
  sessions: UiSessions
  inbox: InboxActionDeps
  /** 中枢实际监听的端口；尚未监听（未知）时拒绝所有 `/ui` 请求。 */
  port: () => number | undefined
  /** 操作完成后等收件箱反应器处理完，使随后的刷新看到最新状态。 */
  settle?: () => Promise<void>
  now?: () => number
  logger?: Pick<HubLogger, 'warn'>
  /**
   * 看板、新建任务页与任务页（add-delivery-tasks 7B）：交付服务与写账同一份登记值名单。
   * 未提供时这些页面不挂载。账本、任务服务与数据目录沿用 `inbox` 里的同一份。
   */
  delivery?: Pick<
    TaskPagesDeps,
    'delivery' | 'registeredSecrets' | 'rejections' | 'evidence' | 'signOffStatus'
  >
  /**
   * 对话、总入口、点头和补话（add-conversation）：对话的几页、项目页"总入口"一节、任务页的点头和补话。
   * 必须写明，null 是没有对话；不是 null 时要同时提供 `delivery`。
   */
  chats: Pick<ChatPagesDeps, 'chat' | 'entry' | 'approvals' | 'notes' | 'backupDays'> | null
  /**
   * 角色页、向导、签发与试单（add-role-claims 第 10A 节）：与接口共用同一份角色服务与试单服务。
   * 需要同时提供 `delivery`；未提供时角色页不挂载，任务页的换手区不显示上一位的最近调用时间。
   */
  roles?: Pick<
    RolePagesDeps,
    'principals' | 'trials' | 'ledger' | 'wakeTest' | 'wakeSecrets' | 'secret' | 'secretsOptions'
  >
  /**
   * 项目列表、项目页、数据源页（add-observations-and-triage 第 9A 节）：与接口共用同一个数据源服务、采样文件、
   * 探测服务与收数据口的写入。需要同时提供 `delivery`；未提供时这些页面不挂载。
   */
  sources?: Pick<
    SourcePagesDeps,
    | 'sources'
    | 'createProject'
    | 'store'
    | 'stopping'
    | 'prepareWrite'
    | 'probe'
    | 'keyFile'
    | 'reports'
  >
  /**
   * 建议页（add-observations-and-triage 第 9B 节）：与 `/v1/suggestions` 同一个建议服务。
   * 需要同时提供 `delivery`；未提供时建议页不挂载。
   */
  suggestions?: SuggestionService
  /**
   * 知识页（add-reviewed-knowledge 第 8B 节）：Raindown 在停时不写。
   * 需要同时提供 `delivery`；未提供时知识页不挂载。
   */
  knowledge?: Pick<KnowledgePagesDeps, 'stopping' | 'reportTime'>
  /**
   * 决策成效（add-decision-outcomes 第 7 节）：成效页、项目页顶部、任务页两节、日报页一节。按当前决策现算的部分
   * 与每天算日报的钟点由中枢给；需要同时提供 `delivery`；未提供时成效页不挂载，其他页不显示成效。
   */
  outcomes?: Pick<OutcomePagesDeps, 'preview' | 'reportTime' | 'names'>
  /**
   * bot 的存档（add-bot-archive D10）：角色页下方一节与 `/ui/bots/<标识>`，与接口同一个服务。需要同时提供
   * `delivery` 与 `roles`；未提供时不显示、不挂载。
   */
  bots?: BotArchiveService
  /** 登录接入（add-bot-connect）：接入页、批准页、核对码页用它；不提供时这些页面不挂载。 */
  connect?: ConnectService
  /** bot 平台上的进度（add-platform-progress D6）：看板与任务页，与接口同一个服务。需要同时提供 `delivery`。 */
  progress?: ProgressReader
  /**
   * 工作流的几页（add-flows D12）：运行页，和项目页、任务页、看板上通往它们的链接。需要同时提供
   * `delivery`；未提供时页面不挂载，也没有任何入口。
   */
  flows?: {
    flows: FlowService
    facts?: RunFacts
    /** 自己开始的一页此刻怎样（add-playbook-flows F5）。 */
    everyState?: FlowSchedule['everyState']
    /** 保存了岗位、开关或做法页以后等它一次，页面上就是新的。 */
    everySync?: () => Promise<void>
  }
}

const uiActRequest = z.strictObject({
  action: z.enum([...INBOX_ACTIONS, 'dismiss']),
  text: z.string().trim().min(1).max(16_384).optional(),
})

function uiError(c: Context, status: ContentfulStatusCode, code: string, message: string) {
  return c.json(toJsonDocument(fail('failure', code, message)), status)
}

/** 收件箱里"谁提的"：名字以全角括号收尾时不空格，和建议入收件箱时写的一样。 */
const byText = (id: string, names: ReadonlyMap<string, string>) => `${names.get(id) ?? id} 提的`

/** 处理一条提醒没成时，写给本人看的原因。 */
function actError(error: { code: string; message: string; details?: unknown }): string {
  if (error.code === 'item_closed' || error.code === 'not_found')
    return '这条提醒已经处理过了，不用再做。'
  if (error.code === 'action_not_available') return '这条提醒现在不能这样处理，请看最新的内容。'
  return friendlyMessage(error) ?? error.message
}

const allowedHosts = (port: number) => [`127.0.0.1:${port}`, `localhost:${port}`]

/** Host 校验与安全头。 */
function guard(port: () => number | undefined): MiddlewareHandler {
  return async (c, next) => {
    const p = port()
    const host = (c.req.header('host') ?? '').toLowerCase()
    if (p === undefined || !allowedHosts(p).includes(host)) {
      c.res = c.text(
        `没有打开。为了安全，Raindown 的网页只能在运行它的这台电脑上打开，地址是 http://127.0.0.1${p === undefined ? '' : `:${p}`}/ui`,
        421,
      )
    } else {
      await next()
    }
    for (const [k, v] of Object.entries(UI_SECURITY_HEADERS)) c.res.headers.set(k, v)
    if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store')
  }
}

/** 写操作的 Origin 校验（CSRF 防护，与 SameSite=Strict 配合）。 */
function sameOrigin(c: Context, port: number): boolean {
  const origin = c.req.header('origin')
  if (!origin) return false
  if (!allowedHosts(port).some((h) => origin === `http://${h}`)) return false
  const site = c.req.header('sec-fetch-site')
  return site === undefined || site === 'same-origin'
}

/** 标题开头的 `[workspace] ` 与卡片上的 workspace 标签重复，页面上去掉（前面可能有"【试一试】"这类标记，留着）。 */
function withoutWorkspacePrefix(title: string, workspace: string | null): string {
  if (!workspace) return title
  const mark = /^【[^】]+】/.exec(title)?.[0] ?? ''
  const prefix = `${mark}[${workspace}] `
  return title.startsWith(prefix) && title.length > prefix.length
    ? mark + title.slice(prefix.length)
    : title
}

/**
 * 日报条目正文里系统写的项目标识：数据源一行"- <数据源>（ws/x）："，列出的提醒的行首"- [ws/x] "。
 * 只认这两处，其余可能是使用者或 AI 写的文字，不动。
 */
const REPORT_REF_RE =
  /^(- (?:[a-z0-9][a-z0-9-]*（|(?:【[^】\n]+】)?\[))(ws\/[a-z0-9][a-z0-9-]*)(?=）：|\] )/gm

async function boardModel(
  deps: InboxActionDeps,
  now: number,
  hide: (text: string) => string,
): Promise<BoardModel> {
  const projects = await loadProjectNames(deps.home, hide)
  const levels = Object.fromEntries(INBOX_LEVELS.map((l) => [l, [] as UiItem[]])) as Record<
    (typeof INBOX_LEVELS)[number],
    UiItem[]
  >
  // 建议条目写提议的角色名字（只读一次角色文件）。
  let names: Map<string, string> | undefined
  const roleNames = async () => {
    names ??= new Map(
      (await listPrincipals(deps.home)).entries.flatMap((e) =>
        e.ok ? [[e.principal.id, e.principal.name] as const] : [],
      ),
    )
    return names
  }
  for (const item of deps.ledger.listInboxItems({ state: 'open', limit: -1 })) {
    // 带外部内容的任务条目与建议条目（add-observations-and-triage 6.6）：看板只给固定说明，不显示目标、
    // 执行对象与自由文字；建议的全文在建议详情里看（建议页由 9B 排版）。
    const folded =
      (item.task_id && item.source === 'task') || item.source === 'suggestion'
        ? deps.ledger.inboxItemProvenance(item.id)
        : undefined
    const suggested =
      item.source === 'suggestion' && item.source_ref
        ? deps.ledger.getSuggestion(item.source_ref)
        : null
    // 知识修改写标题和适用哪些项目，和知识页一致；条目里存的是标识。
    const suggestion = suggested
      ? await suggestionName({ home: deps.home, ledger: deps.ledger, hide }, suggested, projects)
      : null
    const project =
      suggestion?.project ?? (item.workspace === null ? null : projects.of(item.workspace))
    // 工作流的停因、轮到他看，和没交的几种提醒，只能到那次运行里处理；提问照旧在任务页或这里回答。
    const onRun =
      item.source === 'flow'
        ? // 没开成的没有运行，正文里写了到哪处理。
          item.source_ref.startsWith(MISSED_REF)
          ? undefined
          : item.source_ref
        : item.task_id && (item.source === 'pick' || item.reason === 'claim_expired')
          ? flowBasisOf(deps.ledger.getTask(item.task_id))?.run_id
          : undefined
    const run = onRun ? { run: runHref(onRun) } : {}
    if (folded) {
      // 建议条目只写提议的角色（账本里的标识，不是外部文字）。
      const by =
        item.source === 'suggestion' && item.source_ref
          ? deps.ledger.getSuggestion(item.source_ref)?.by
          : undefined
      levels[item.level].push({
        project,
        item: { ...item, options: [], actions: [] },
        title: item.source === 'suggestion' ? EXTERNAL_SUGGESTION : '含外部内容',
        body: by ? byText(by, await roleNames()) : '',
        external: true,
        ...run,
      })
      continue
    }
    // 账本写入前已脱敏；渲染前再过一遍，作为纵深防御。
    const shownTitle = withoutWorkspacePrefix(item.title, item.workspace)
    let body =
      item.source === 'digest'
        ? item.body.replace(
            REPORT_REF_RE,
            (_, head: string, ref: string) => head + projects.of(ref),
          )
        : item.body
    if (item.source === 'suggestion' && item.source_ref) {
      const by = deps.ledger.getSuggestion(item.source_ref)?.by
      // 标题或标签里已写明是建议还是知识修改，这一行只留谁提的。
      if (by && [`${by} 提的建议\n`, `${by} 提的知识修改\n`].some((x) => body.startsWith(x))) {
        const author = byText(by, await roleNames())
        body =
          author + body.slice(body.indexOf('\n')).replace(/\n出自任务 ([^\n]+)$/u, '\n来自任务 $1')
      }
    }
    const entry: UiItem = {
      ...run,
      project,
      item,
      // 建议条目的标签已写"建议"，标题不再重复。
      title: redactSecrets(
        suggested?.payload.kind === 'kb_diff' && suggestion?.goal
          ? suggestion.goal
          : item.source === 'suggestion' && shownTitle.startsWith('建议：')
            ? shownTitle.slice('建议：'.length)
            : shownTitle,
      ),
      body: redactSecrets(body),
    }
    if (item.source === 'task' && item.reason === 'question' && item.task_id) {
      const seq = Number(item.id.slice('blk.'.length))
      const blocked = deps.ledger.taskEvents(item.task_id).find((event) => event.seq === seq)
      if (blocked?.type === 'task.blocked' && blocked.payload.question) {
        entry.recommended = redactSecrets(blocked.payload.question.recommended)
      }
    }
    if (item.source === 'chat' && item.source_ref) {
      const turn = deps.ledger.chats.turn(item.source_ref)
      if (turn) entry.chat_id = turn.chat_id
    }
    if (item.source === 'proposal') {
      entry.item = availableInboxActions(item)
      entry.body += '\n旧知识提案已停用，可以收起这条提醒。'
    }
    // 没人来领（add-bot-access D15）、没来取（add-bot-connect D16）：任务页、角色页的链接按账本里的事实生成（不取正文里的文字），
    // 角色已被删除时角色页打不开，只给任务页。
    if (item.source === 'pick' && item.task_id) {
      const seq = Number(item.id.slice('pick.'.length))
      const marked = deps.ledger.taskEvents(item.task_id).find((event) => event.seq === seq)
      if (marked?.type === 'task.pickup_overdue') {
        const role = marked.payload.role
        const read = await readPrincipal(deps.home, role)
        const name = read.state === 'ok' ? read.principal.name : null
        entry.pick = {
          task_id: item.task_id,
          role,
          awaiting: marked.payload.claim_id !== undefined,
          role_exists: read.state !== 'absent',
          role_name: onRun ? flowPersonTag(name, role) : (name ?? role),
        }
      }
    }
    levels[item.level].push(entry)
  }
  return { levels, now }
}

export function createUiApp(deps: UiAppDeps): Hono {
  const now = deps.now ?? Date.now
  const app = new Hono().basePath('/ui')
  // 用 use 注册的中间件按处理器身份登记，挂载守卫据此去掉它；网页路由逐条登记在守卫的网页路由表里。
  app.use('*', asMiddleware(guard(deps.port)))

  const session = (c: Context) => getCookie(c, SESSION_COOKIE)
  const authed = (c: Context) => deps.sessions.valid(session(c))
  const hide = (text: string) =>
    hideSecrets(text, deps.delivery?.registeredSecrets ?? NO_REGISTERED_SECRETS)
  const board = deps.delivery
    ? createBoard({
        ...deps.delivery,
        ...(deps.progress ? { progress: deps.progress } : {}),
        ...(deps.flows ? { flows: deps.flows.flows } : {}),
        ledger: deps.inbox.ledger,
        home: deps.inbox.home,
        now,
      })
    : undefined
  /** 除登录页外，每一整页都从这里出：外壳要的数据统一在这里取。 */
  const show = async (c: Context, node: ReactNode, status = 200, waiting?: number) => {
    const shell = await readShell({
      waiting: waiting === undefined ? board?.waiting : async () => waiting,
      projects: () => loadProjectNames(deps.inbox.home, hide),
    })
    return c.html(page(withShell(node, shell)), status as ContentfulStatusCode)
  }
  const inbox = () => boardModel(deps.inbox, now(), hide)

  // 地址里的摘要与内容相符才能长期缓存；没带或是旧的，每次都来问。
  const asset = (c: Context, name: UiAssetName, type: string) => {
    const { files, versions } = uiAssets()
    const current = c.req.query('v') === versions[name]
    c.header('Cache-Control', current ? 'public, max-age=31536000, immutable' : 'no-cache')
    return c.body(files[name], 200, { 'Content-Type': `${type}; charset=utf-8` })
  }
  app.get('/static/app.css', (c) => asset(c, 'app.css', 'text/css'))
  app.get('/static/app.js', (c) => asset(c, 'app.js', 'text/javascript'))
  app.get('/static/icon.svg', (c) => {
    c.header('Cache-Control', 'no-cache')
    return c.body(ICON_SVG, 200, { 'Content-Type': 'image/svg+xml' })
  })

  app.get('/login', async (c) => {
    const redeemed = await deps.sessions.redeem(c.req.query('code') ?? '')
    if (!redeemed) return c.html(page(<LoginPage reason="invalid" />), 401)
    // 换发会话：旧会话（如果有）立即作废。
    await deps.sessions.revoke(session(c))
    setCookie(c, SESSION_COOKIE, redeemed.session, {
      path: '/ui',
      httpOnly: true,
      sameSite: 'Strict',
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
    })
    // 303 跳回原来那一页（没有就到 /ui），登录码不留在地址栏与历史记录中。
    return c.redirect(takePage(app, c), 303)
  })

  /**
   * 没有有效会话：清掉失效的 cookie，记下登录后要回的页面，只提示登录，不含任何条目或任务内容。
   * 提交表单时写明这次操作没有生效。
   */
  const login = (c: Context) => {
    if (session(c) !== undefined) deleteCookie(c, SESSION_COOKIE, { path: '/ui' })
    rememberPage(app, c)
    const reason = c.req.method === 'GET' ? 'missing' : 'not_done'
    return c.html(page(<LoginPage reason={reason} />), 401)
  }

  app.use('*', asMiddleware(errorPages({ authed, login, show, hide })))

  // 登录后落脚的地方和旧书签：看板。
  app.get('/', (c) => c.redirect('/ui/board', 303))

  app.get('/inbox', async (c) => {
    if (!authed(c)) return login(c)
    return show(c, <InboxPage model={await inbox()} />)
  })

  /** 局部刷新用的片段。 */
  app.get('/items', async (c) => {
    if (!authed(c))
      return uiError(
        c,
        401,
        'unauthorized',
        '登录已失效，请在装有 Raindown 的电脑上打开终端，运行 raindown ui 重新登录',
      )
    return c.html(fragment(<Board model={await inbox()} />))
  })

  /** 表单不是从本站页面交上来的。没登录的不给看外壳里的内容。 */
  const denied = (c: Context, title: string) =>
    authed(c)
      ? show(
          c,
          <MessagePage
            current="board"
            title={title}
            data="unchanged"
            error={{
              code: 'origin_denied',
              message: title,
              problems: [friendlyMessage({ code: 'origin_denied', message: '' }) ?? ''],
            }}
          />,
          403,
        )
      : uiError(c, 403, 'origin_denied', '请求来源不被允许')

  const actByForm = async (c: Context) => {
    const port = deps.port()
    if (port === undefined || !sameOrigin(c, port)) return denied(c, '这次操作没有生效')
    if (!authed(c)) return login(c)
    const id = c.req.param('id') ?? ''
    const failed = async (status: number, message: string, text?: string) =>
      show(
        c,
        <InboxPage
          model={{
            ...(await inbox()),
            failed: { id, message, ...(text === undefined ? {} : { text }) },
          }}
        />,
        status,
      )
    const form = await readLimitedForm(c, SMALL_FORM_MAX_BYTES)
    if (!form.ok) return failed(400, form.error.message)
    const raw = formValue(form.data, 'text')
    const action = formValue(form.data, 'action')
    // 驳回理由可以不填；回复不能是空的。
    const blank = raw === undefined || (action !== 'reply' && raw.trim() === '')
    const parsed = uiActRequest.safeParse({ action, ...(blank ? {} : { text: raw }) })
    if (!parsed.success)
      return failed(
        400,
        raw?.trim() === '' ? '回复是空的，写好再发送。' : '请刷新页面后再做一次。',
        raw,
      )
    const result = await actOnInbox(deps.inbox, id, { ...parsed.data, via: 'web' }, 'user')
    if (!result.ok)
      return failed(statusOf(result.error.code, result.error.kind), actError(result.error), raw)
    await deps.settle?.()
    return c.redirect('/ui/inbox', 303)
  }

  /**
   * 处理一条提醒。脚本交 JSON、拿 JSON，页面不离开；没有脚本时是普通表单，做完回到全部提醒，
   * 没做成就在页面上写明原因，没发出去的回复填回去。
   */
  app.post('/items/:id/act', async (c) => {
    if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) return actByForm(c)
    const port = deps.port()
    if (port === undefined || !sameOrigin(c, port)) {
      return uiError(c, 403, 'origin_denied', '请求来源不被允许')
    }
    if (!authed(c)) {
      rememberPage(app, c)
      return uiError(
        c,
        401,
        'unauthorized',
        '登录已失效，这次操作没有生效。请在装有 Raindown 的电脑上打开终端，运行 raindown ui 重新登录，再做一次',
      )
    }
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return uiError(
        c,
        400,
        'invalid_arguments',
        '提交的内容格式不对，这次操作没有生效。请刷新页面后再试。',
      )
    }
    const parsed = uiActRequest.safeParse(body)
    if (!parsed.success)
      return uiError(
        c,
        400,
        'invalid_arguments',
        '提交的内容格式不对，这次操作没有生效。请刷新页面后再试。',
      )
    // 身份固定为 user，渠道固定为 web：页面不能声明其他身份或渠道。
    const result = await actOnInbox(
      deps.inbox,
      c.req.param('id'),
      { ...parsed.data, via: 'web' },
      'user',
    )
    if (result.ok) await deps.settle?.()
    const fresh = result.ok ? (deps.inbox.ledger.getInboxItem(result.data.item.id) ?? null) : null
    if (!result.ok)
      return respond(
        c,
        { ...result, error: { ...result.error, message: actError(result.error) } },
        inboxActData,
      )
    const item = fresh ?? result.data.item
    return respond(
      c,
      ok({
        item: exitInboxItem(
          { kind: 'other' },
          item,
          deps.inbox.ledger.inboxItemProvenance(item.id),
        ),
      }),
      inboxActData,
    )
  })

  if (deps.delivery) {
    const gate = {
      authed,
      sameOrigin: (c: Context) => {
        const port = deps.port()
        return port !== undefined && sameOrigin(c, port)
      },
      login,
      page: show,
      session,
    }
    const outcomes = deps.outcomes
      ? createOutcomePages({
          ...deps.outcomes,
          ledger: deps.inbox.ledger,
          home: deps.inbox.home,
          registeredSecrets: deps.delivery.registeredSecrets,
          now,
        })
      : undefined
    outcomes?.mount(app, gate)
    const taskDetail = mountTaskPages(
      app,
      {
        ...deps.delivery,
        ...(deps.chats ? { approvals: deps.chats.approvals, notes: deps.chats.notes } : {}),
        ...(board ? { board } : {}),
        ...(outcomes ? { outcomes } : {}),
        ...(deps.progress ? { progress: deps.progress } : {}),
        ...(deps.flows ? { flows: deps.flows.flows } : {}),
        ledger: deps.inbox.ledger,
        tasks: deps.inbox.tasks,
        home: deps.inbox.home,
        ...(deps.roles ? { principals: deps.roles.principals } : {}),
        ...(deps.settle ? { settle: deps.settle } : {}),
        now,
      },
      gate,
    )
    board?.mount(app, gate, taskDetail)
    const { registeredSecrets } = deps.delivery
    const { home, ledger } = deps.inbox
    const knowledge = knowledgeSnapshots(raindownPaths(home).brain)
    const chatPages = deps.chats
      ? mountChatPages(
          app,
          {
            ...deps.chats,
            delivery: deps.delivery.delivery,
            tasks: deps.inbox.tasks,
            handoff: (id) => {
              const task = ledger.getTask(id)
              return task && deliveryDetail(ledger, task, { forUser: true }).handoff
            },
            marks: (id) => {
              const marks = ledger.taskObservation(id)
              return { external: marks?.external != null, readonly: marks?.readonly === true }
            },
            norm_links: (error) =>
              normLinks({ home, today: localDate(new Date(now())), hide }, error),
            projects: () => loadProjectNames(home, hide),
            names: async () => roleNames(await readRoles(home), hide),
            candidates: async (workspace) =>
              (await readRoles(home))
                .filter((r) => r.workspaces.includes(workspace))
                .map((r) => ({
                  id: r.id,
                  name: r.name,
                  can_create: r.can.includes('task_create'),
                  reads_external: r.reads_external,
                })),
            playbooks: async (workspace) => taskPlaybooks(await knowledge.take(), workspace),
            registeredSecrets,
            now,
          },
          gate,
        )
      : null
    if (deps.sources) {
      mountSourcePages(
        app,
        {
          ...deps.sources,
          ...(outcomes ? { outcomes } : {}),
          ...(board ? { board } : {}),
          entry: chatPages?.entryModel ?? null,
          ...(deps.flows ? { flows: deps.flows.flows } : {}),
          ...(deps.flows?.everyState ? { everyState: deps.flows.everyState } : {}),
          ...(deps.knowledge?.reportTime ? { reportTime: deps.knowledge.reportTime } : {}),
          home: deps.inbox.home,
          ledger: deps.inbox.ledger,
          ...(deps.roles ? { principals: deps.roles.principals } : {}),
          registeredSecrets: deps.delivery.registeredSecrets,
          now,
        },
        gate,
      )
    }
    if (deps.flows) {
      mountFlowPages(
        app,
        {
          facts: runFacts({
            home: deps.inbox.home,
            ledger: deps.inbox.ledger,
            registeredSecrets: deps.delivery.registeredSecrets,
          }),
          ...deps.flows,
          home: deps.inbox.home,
          registeredSecrets: deps.delivery.registeredSecrets,
          ...(deps.settle ? { settle: deps.settle } : {}),
          now,
        },
        gate,
      )
    }
    if (deps.suggestions) {
      mountSuggestionPages(
        app,
        {
          suggestions: deps.suggestions,
          ...(deps.knowledge?.reportTime ? { reportTime: deps.knowledge.reportTime } : {}),
          ledger: deps.inbox.ledger,
          home: deps.inbox.home,
          registeredSecrets: deps.delivery.registeredSecrets,
          ...(deps.settle ? { settle: deps.settle } : {}),
          now,
        },
        gate,
      )
    }
    // 知识页在导航里，总是挂上；没给停止时按"没在停"处理。
    mountKnowledgePages(
      app,
      {
        ...deps.knowledge,
        ...(outcomes ? { outcomes } : {}),
        ...(deps.suggestions ? { suggestions: deps.suggestions } : {}),
        ...(deps.flows
          ? {
              flows: deps.flows.flows,
              ...(deps.flows.everyState ? { everyState: deps.flows.everyState } : {}),
            }
          : {}),
        home: deps.inbox.home,
        ledger: deps.inbox.ledger,
        registeredSecrets: deps.delivery.registeredSecrets,
        now,
      },
      gate,
    )
    if (deps.roles) {
      const bots = deps.bots
        ? createBotPages({
            bots: deps.bots,
            home: deps.inbox.home,
            registeredSecrets: deps.delivery.registeredSecrets,
            now,
            gate,
          })
        : undefined
      bots?.mount(app)
      const { trialOnce } = mountRolePages(
        app,
        {
          ...deps.roles,
          ...(deps.connect ? { connect: deps.connect } : {}),
          ...(bots ? { botsSection: bots.section } : {}),
          ...(deps.flows ? { flows: true } : {}),
          home: deps.inbox.home,
          registeredSecrets: deps.delivery.registeredSecrets,
          ...(deps.settle ? { settle: deps.settle } : {}),
          now,
          port: deps.port,
        },
        gate,
      )
      if (deps.connect)
        mountConnectPages(
          app,
          {
            connect: deps.connect,
            principals: deps.roles.principals,
            trials: deps.roles.trials,
            ledger: deps.roles.ledger,
            logger: deps.logger,
            trialOnce,
            port: deps.port,
            ...(deps.settle ? { settle: deps.settle } : {}),
            home: deps.inbox.home,
            registeredSecrets: deps.delivery.registeredSecrets,
            now,
          },
          gate,
        )
    }
  }

  app.post('/logout', async (c) => {
    const port = deps.port()
    if (port === undefined || !sameOrigin(c, port)) return denied(c, '没有退出登录')
    await deps.sessions.revoke(session(c))
    deleteCookie(c, SESSION_COOKIE, { path: '/ui' })
    return c.redirect('/ui', 303)
  })

  return app
}

/** `POST /v1/ui/login-code`：经 `/v1` 的 Bearer 鉴权，仅 user（`raindown ui` 调用）。 */
export function createUiLoginCodeRoutes(sessions: UiSessions): Hono {
  const app = new Hono()
  app.post(ENDPOINTS['ui-login-code'].path, userOnly('申请 Web 页面登录码'), (c) => {
    const issued = sessions.issueCode()
    return respond(
      c,
      ok({
        code: issued.code,
        login_path: `/ui/login?code=${encodeURIComponent(issued.code)}`,
        expires_at: issued.expires_at,
      }),
      uiLoginCodeData,
      201,
    )
  })
  return app
}
