import { createHash } from 'node:crypto'
import {
  DEFAULT_AGENT_SERVICE,
  fail,
  hideSecrets,
  NETWORK_ENTRY_PATH,
  ok,
  type RegisteredSecrets,
  type Result,
  type StartRoleTrialData,
  trialPrompt,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import {
  CONNECT_PROBLEMS,
  type ConnectRequestView,
  type ConnectService,
  isConnectProblem,
} from '../connect/types.ts'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { PrincipalService } from '../principals/service.ts'
import type { TrialService } from '../principals/trial.ts'
import type { HubLogger } from '../server/maintenance.ts'
import { BOT_PARTS_MAX, type BotValues, botProblems, emptyBot, readBot } from './bot-fields.tsx'
import {
  HeaderFailedPage,
  HeaderPage,
  HeaderRepeatedPage,
  HeaderValuesPage,
} from './connect-header-views.tsx'
import {
  clientName,
  connectHref,
  HEADER_NOTE,
  pendingItems,
  requestHref,
} from './connect-parts.tsx'
import {
  AddressPage,
  type AddressStage,
  AgainPage,
  AlreadyApprovedPage,
  ApprovedPage,
  CodePage,
  ConnectPage,
  DeniedPage,
  NoAddressPage,
  NoProblemPage,
  ProblemPage,
  RequestGonePage,
  RequestPage,
} from './connect-views.tsx'
import { friendlyMessage } from './error-text.ts'
import {
  type FormValues,
  formValue,
  issueOnce,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
} from './forms.ts'
import { absoluteTime } from './page.tsx'
import { loadProjectNames } from './project-names.ts'
import { page } from './render.ts'
import { type FieldProblems, trialEnded } from './role-views.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError } from './task-shared.tsx'

/**
 * 接入 bot 的网页入口（add-bot-connect 第 6 块）：只调 `ConnectService`，页面不自己判断申请还在不在、归不归谁。
 *
 * - 批准页、核对码页可能从别的网站点进来：第一跳不带登录 cookie（`SameSite=Strict`），先回一页空的在站内再打开
 *   一次（地址加 `again=1`），还没有才是真的没登录（D8）；
 * - 每个提交先查同源，再查会话，最后读表单；
 * - 核对码没输对之前，任何页面都不给核对码和申请编号（D6）。
 */

export interface ConnectPagesDeps {
  connect: ConnectService
  principals: Pick<PrincipalService, 'list' | 'show' | 'freshId' | 'add' | 'issueCredential'>
  trials: Pick<TrialService, 'show' | 'continuation' | 'start'>
  ledger: Pick<LedgerStore, 'roleLatestTrialRun' | 'credentialLatestTrialRun'>
  /** 重跑试一试的表单随机值：提交到角色页的试单入口，两处共用一份。 */
  trialOnce: (role: string, credential: string) => string
  home: string
  registeredSecrets: RegisteredSecrets
  now: () => number
  /** 中枢实际监听的端口：要填的地址按它给出。 */
  port: () => number | undefined
  settle?: () => Promise<void>
  logger?: Pick<HubLogger, 'warn'> | undefined
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 刚连上这么久之内页面自己更新；再久就是放着没关的旧标签页。 */
const FRESH_MS = 30 * 60_000

/**
 * 发给 bot 的那段话（spec"接入页"）：工具名字、地址、三步，以及不要加到哪、加不了怎么说。
 *
 * 各工具的命令直接写出来，是因为真实平台上 bot 自己找，慢的要几分钟，还会猜错：Claude Code 的登录命令不在终端里会直接
 * 退出，前面的 script 就是给它一个终端；Antigravity 只能由人在 /mcp 里登录；Orca 不让 bot 的工具和共用设置里的同名。
 * 新加的工具多半要重开会话才看得到；共用设置里有同名的，不重开就调用，用的还是原来那个，连的是别的身份。
 * 所以领取那一步只说"你这次新加的那个工具"，不写名字：Orca 里叫 raindown-bot，写 raindown 正好会调到共用的那个。
 */
export const connectMessage = (url: string) => {
  const name = DEFAULT_AGENT_SERVICE
  return `请把 Raindown 接到你自己身上，以后我用它给你派任务。

1. 给你自己加一个工具（MCP，HTTP 方式）：
   名字：${name}
   地址：${url}
   只加到你自己的设置里，不要加到这台电脑上所有程序共用的设置里。已经有同名的：你自己设置里的换成这个地址，共用设置里的不要动。
2. 连接时要登录，我来批准。浏览器会打开批准页；没有打开，就把批准链接发给我。你拿到的如果是核对码，就把核对码和输入它的网址发给我。
3. 我批准以后，先告诉我怎么重开会话。重开以后我会让你继续，那时再调用你这次新加的那个工具里的 task_claim（不传参数）领取“试一试”，照返回的说明做完。别的地方来的同名工具不要用，它连的不是这次接的身份。

加工具和登录用这些命令，按你是哪一种选：
- Orca 里的 bot：orca bot tools add ${url} --name ${name}-bot，再 orca bot tools connect ${name}-bot
- Claude Code：claude mcp add --transport http ${name} ${url}，再 script -q /dev/null claude mcp login ${name}
- Codex：codex mcp add ${name} --url ${url}，它会自己开始登录
- Antigravity：agy mcp add --type http ${name} ${url}，再请我重开会话，输入 /mcp，选 ${name}，点 Authenticate，批准后五分钟内把网页上给的代码粘贴回来
- 别的工具：用它自己加工具的办法

加不了，或者卡在哪一步，直接告诉我是哪一步、看到了什么，不要换别的办法。`
}

/** 会话的明文只用来登录；交给登录后端的是它的摘要。 */
export const connectSession = (cookie: string) => createHash('sha256').update(cookie).digest('hex')

export function mountConnectPages(
  app: Hono,
  deps: ConnectPagesDeps,
  gate: UiGate & { session(c: Context): string | undefined },
): void {
  const { connect } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const sessionId = (c: Context) => connectSession(gate.session(c) ?? '')
  /** 打开一页：见文件开头第一条。 */
  const open = (path: string, handler: (c: Context) => Response | Promise<Response>) =>
    app.get(path, (c) => {
      if (gate.authed(c)) return handler(c)
      const url = new URL(c.req.url)
      if (url.searchParams.has('again')) return gate.login(c)
      url.searchParams.set('again', '1')
      return c.html(page(<AgainPage href={url.pathname + url.search} />))
    })

  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    gate.page(
      c,
      <MessagePage current="roles" title={title} error={error} data="unchanged" />,
      status,
    )
  const pageError = (error: Failure): PageError => ({
    code: error.code,
    message: hide(friendlyMessage(error) ?? error.message.split('\n')[0] ?? ''),
    problems: [],
  })

  /** 建角色没建成：有一项没填对的说在哪一步，别的照原因写。 */
  const fieldError = (error: Failure, invalid: string): PageError => {
    const shown = pageError(error)
    return error.code === 'invalid_role' ? { ...shown, message: invalid } : shown
  }

  const write = (
    path: string,
    handler: (c: Context, form: FormValues) => Promise<Response>,
    maxParts?: number,
  ) =>
    app.post(path, async (c) => {
      if (!gate.sameOrigin(c))
        return messagePage(c, 403, '这次操作没有生效', {
          code: 'origin_denied',
          message: friendlyMessage({ code: 'origin_denied', message: '' }) ?? '',
          problems: [],
        })
      if (!gate.authed(c)) return gate.login(c)
      const form = await readLimitedForm(c, SMALL_FORM_MAX_BYTES, maxParts)
      if (!form.ok) return messagePage(c, 400, '没有处理', pageError(form.error))
      return handler(c, form.data)
    })

  const roleNames = async (): Promise<Map<string, string>> => {
    const listed = await deps.principals.list()
    return new Map(
      listed.ok ? listed.data.roles.map((r) => [r.id, hide(r.role?.name ?? r.id)] as const) : [],
    )
  }
  /** 角色确实已经删掉；读不出来的不算。 */
  const roleGone = async (id: string) => {
    const shown = await deps.principals.show(id)
    return !shown.ok && shown.error.code === 'role_not_found'
  }
  const liveLogin = (role: string, code: string) =>
    connect.logins(role).some((l) => l.code === code && l.ended === null)
  /** 除了这个专用地址上的，它还有没有别的能用的连接。 */
  const otherLive = (
    role: string,
    credentials: readonly { id: string; revoked_at: string | null }[],
    code: string | null,
  ) => {
    const logins = connect.logins(role)
    return credentials.some(
      (k) =>
        k.revoked_at === null &&
        !logins.some((l) => l.credential_id === k.id && (l.code === code || l.ended)),
    )
  }

  // ---------- 生成一段话 ----------

  const connectPage = async (c: Context, status = 200, error: PageError | null = null) =>
    gate.page(
      c,
      <ConnectPage
        pending={pendingItems(connect.pending(), await roleNames(), hide)}
        error={error}
        now={deps.now()}
      />,
      status,
    )

  open('/connect', (c) => connectPage(c))

  write('/connect', async (c, form) => {
    const role = formValue(form, 'role')
    const replaces = formValue(form, 'replaces')
    const made = await connect.createAddress({
      ...(role ? { role } : {}),
      ...(replaces ? { replaces } : {}),
    })
    if (made.ok) return c.redirect(connectHref(made.data.code), 303)
    // 换的那一段已经批准或作废了：回到它那一页，上面写着现在怎样。
    if (made.error.code === 'connect_address_invalid' && replaces && connect.address(replaces))
      return c.redirect(connectHref(replaces), 303)
    return connectPage(c, statusOf(made.error.code, made.error.kind), pageError(made.error))
  })

  // ---------- 核对码（放在 `/connect/:code` 前面，`code` 不会被当成一段话的码） ----------

  open('/connect/code', (c) => gate.page(c, <CodePage error={null} />))

  write('/connect/code', async (c, form) => {
    const r = await connect.enterCode(formValue(form, 'user_code') ?? '', sessionId(c))
    if (r.ok) return c.redirect(requestHref(r.data.id), 303)
    const retry = (r.error.details as { retry_at?: unknown } | undefined)?.retry_at
    const error =
      typeof retry === 'string'
        ? `输错太多次了，请在 ${absoluteTime(retry).slice(-5)} 以后再输。`
        : r.error.code === 'connect_request_gone'
          ? '没有找到这个核对码。请核对有没有输错；核对码 10 分钟后就不能用了，过了就让 bot 重新给一个。'
          : pageError(r.error).message
    return gate.page(c, <CodePage error={error} />, statusOf(r.error.code, r.error.kind))
  })

  // ---------- 只能填请求头的（同样放在 `/connect/:code` 前面） ----------

  /** 一张表单做到了哪一步；钥匙的明文不在里面，只在第一次的响应里。 */
  type HeaderDone =
    /** 角色没建成，什么都没留下：改好还能用同一张表单再交。 */
    | { kind: 'rejected'; error: Failure }
    /** 出错时说不准角色建了没有：不能再交，请人去看。 */
    | { kind: 'unsure' }
    /** 角色在，钥匙没拿到。`unsure`：说不准登记了没有。 */
    | { kind: 'no_key'; role: string; error: Failure; unsure: boolean }
    | { kind: 'ready'; role: string; credential: string; trial: StartRoleTrialData | null }
  /** 一次性随机值：同一张表单不管交几次，只建一个角色、只签一份，后来的等第一次的结果。 */
  const headerOnces = new Map<
    string,
    { role: string | null; started: Promise<HeaderDone> | null }
  >()

  /** 它有一轮试一试还没做完（读不出来的也算）：再接一个会结束它。 */
  const practicing = async (role: string) => {
    const run = deps.ledger.roleLatestTrialRun(role)
    if (run === null) return false
    const shown = await deps.trials.show(role, run)
    return !shown.ok || !trialEnded(shown.data)
  }

  /** 存储层抛出来的异常：记下原因，换成失败结果，不让它留在一次性记录里。 */
  const caught = async <T,>(
    what: string,
    role: string | null,
    run: () => Promise<Result<T>>,
  ): Promise<{ result: Result<T>; threw: boolean }> => {
    try {
      return { result: await run(), threw: false }
    } catch (e) {
      deps.logger?.warn(`填请求头接入：${what}时出错`, { role, reason: hide(String(e)) })
      return { result: fail('failure', 'internal_error', `${what}时出错`), threw: true }
    }
  }

  const missingRole = (c: Context) =>
    messagePage(c, 404, '找不到这个 bot', {
      code: 'role_not_found',
      message: '它可能已经删掉了。请到“bot 和角色”看看现在有哪些。',
      problems: [],
    })

  const headerPage = async (
    c: Context,
    role: string | null,
    o: {
      status?: number
      once?: string
      values?: BotValues
      error?: PageError
      problems?: FieldProblems
    } = {},
  ) => {
    const shown = role === null ? null : await deps.principals.show(role)
    if (shown !== null && !shown.ok) return missingRole(c)
    const projects = await loadProjectNames(deps.home, hide)
    return gate.page(
      c,
      <HeaderPage
        model={{
          once: o.once ?? issueOnce(headerOnces, { role, started: null }),
          existing:
            role === null || shown === null
              ? null
              : {
                  id: role,
                  name: hide(shown.data.role.role?.name ?? role),
                  others: otherLive(role, shown.data.credentials, null),
                  practicing: await practicing(role),
                },
          values: o.values ?? emptyBot(projects),
          projects,
          error: o.error ?? null,
          problems: o.problems ?? new Map(),
        }}
      />,
      o.status ?? 200,
    )
  }

  /**
   * 建角色（已有的不建）、签一份凭据、开一轮只归这份凭据的试一试（D17）。明文只交给 `reveal`。
   * 从不抛异常：签发之后不管哪一步出错，都算签好了，明文照样能给人看一次。
   */
  const connectByHeader = async (
    existing: string | null,
    bot: BotValues,
    reveal: (secret: string) => void,
  ): Promise<HeaderDone> => {
    let role = existing
    if (role === null) {
      const fresh = await caught('起标识', null, async () => ok(await deps.principals.freshId()))
      if (!fresh.result.ok) return { kind: 'rejected', error: fresh.result.error }
      const id = fresh.result.data
      const { principal_kind, ...rest } = bot
      const made = await caught('建角色', id, () =>
        deps.principals.add({ ...rest, id, kind: principal_kind }),
      )
      if (!made.result.ok) {
        const { error } = made.result
        if (!made.threw) return { kind: 'rejected', error }
        // 出错之前可能已经写下了：看一眼，确实没有才能让人原样再交。
        const now = await caught('核对角色', id, () => deps.principals.show(id))
        if (now.result.ok) {
          return {
            kind: 'no_key',
            role: id,
            error: {
              kind: 'failure',
              code: 'credential_not_issued',
              message: '角色已经建好，凭据还没签发',
            },
            unsure: false,
          }
        }
        return now.result.error.code === 'role_not_found'
          ? { kind: 'rejected', error }
          : { kind: 'unsure' }
      }
      role = id
    }
    const at = role
    const { result: issued, threw } = await caught('签发凭据', at, () =>
      deps.principals.issueCredential(at, { note: HEADER_NOTE }),
    )
    if (!issued.ok) return { kind: 'no_key', role, error: issued.error, unsure: threw }
    reveal(issued.data.secret)
    const credential = issued.data.credential.id
    const { result: trial } = await caught('开试一试', at, () => deps.trials.start(at, credential))
    await caught('等提醒处理完', at, async () => ok(await deps.settle?.()))
    return { kind: 'ready', role, credential, trial: trial.ok ? trial.data : null }
  }

  open('/connect/header', (c) => headerPage(c, c.req.query('role') || null))

  write(
    '/connect/header',
    async (c, form) => {
      c.header('Cache-Control', 'no-store')
      const values = readBot(form, ['_once', 'role'])
      if (values === null)
        return messagePage(c, 400, '没有处理', {
          code: 'invalid_arguments',
          message: '提交的内容格式不对，这次没有接入。请回到上一页刷新后再试。',
          problems: [],
        })
      const role = formValue(form, 'role') || null
      const value = formValue(form, '_once') ?? ''
      const once = headerOnces.get(value)
      if (!once || once.role !== role)
        return headerPage(c, role, {
          status: 409,
          values,
          error: {
            code: 'form_expired',
            message:
              '这一页放得太久，已经过期了，这次什么都没有做。请先到“bot 和角色”看看它是不是已经在里面，没有再点一次。',
            problems: [],
          },
        })
      const port = deps.port()
      if (port === undefined)
        return headerPage(c, role, {
          status: 503,
          once: value,
          values,
          error: {
            code: 'hub_busy',
            message: 'Raindown 还没启动好，这次什么都没有做。请稍后再点一次。',
            problems: [],
          },
        })
      let secret: string | null = null
      // 到这里没有等过：同时来的第二次一定看得到第一次。
      once.started ??= connectByHeader(role, values, (s) => {
        secret = s
      })
      const done = await once.started
      if (done.kind === 'rejected') {
        once.started = null
        return headerPage(c, role, {
          status: statusOf(done.error.code, done.error.kind),
          once: value,
          values,
          error: fieldError(done.error, '有一项没填对，还没有接入。请改好后再点一次。'),
          problems: botProblems(done.error, hide),
        })
      }
      if (done.kind === 'unsure')
        return messagePage(c, 500, '不确定有没有建好', {
          code: 'internal_error',
          message:
            '保存的时候出错了。请到“bot 和角色”看看它在不在：在就打开它，点“填请求头接入”接着做；不在再重新来一次。',
          problems: [],
        })
      const { result: shown } = await caught('读角色', done.role, () =>
        deps.principals.show(done.role),
      )
      // 钥匙只有这一次能给人看：角色读不出来也照样给。
      if (!shown.ok && secret === null) return missingRole(c)
      const bot = {
        id: done.role,
        name: hide((shown.ok ? shown.data.role.role?.name : values.name) || done.role),
      }
      if (done.kind === 'no_key') {
        const left = (done.error.details as { files_not_removed?: unknown } | undefined)
          ?.files_not_removed
        return gate.page(
          c,
          <HeaderFailedPage
            role={bot}
            created={role === null}
            error={{
              ...pageError(done.error),
              // 通用的说法让人去点角色页上的按钮；这一页有自己的。
              ...(done.unsure
                ? {
                    message: `出错了，不确定钥匙有没有生成。请打开“${bot.name}”看凭据列表，多出来没用上的就撤销。`,
                  }
                : done.error.code === 'credential_not_issued'
                  ? { message: '钥匙没有生成，也没有留下记录。' }
                  : {}),
              problems: Array.isArray(left)
                ? left.map((f) => `这个文件没能删掉，请手动删除：${hide(String(f))}`)
                : [],
            }}
          />,
          statusOf(done.error.code, done.error.kind),
        )
      }
      if (secret === null) {
        // 第一次没开成的，后来可能已经补开了：看这份凭据现在有没有。
        const run = deps.ledger.credentialLatestTrialRun(done.credential)
        return gate.page(
          c,
          <HeaderRepeatedPage
            role={bot}
            trial={run === null ? { once: deps.trialOnce(done.role, done.credential) } : { run }}
          />,
        )
      }
      return gate.page(
        c,
        <HeaderValuesPage
          role={bot}
          url={`http://127.0.0.1:${port}${NETWORK_ENTRY_PATH}`}
          secret={secret}
          trial={
            done.trial === null
              ? { once: deps.trialOnce(done.role, done.credential) }
              : { run: done.trial.run_id, prompt: trialPrompt(done.trial.main_task_id) }
          }
        />,
      )
    },
    BOT_PARTS_MAX,
  )

  // ---------- 那段话、等待、试一试 ----------

  const stageOf = async (code: string): Promise<AddressStage | null> => {
    const address = connect.address(code)
    if (address === null) return null
    if (address.state === 'closed') return { kind: 'closed' }
    if (address.state === 'open')
      return {
        kind: 'waiting',
        message: connectMessage(address.url),
        expires_at: address.expires_at ?? new Date(deps.now()).toISOString(),
      }
    // 等不等得到由登录后端说：没有还能换的授权码，就不是"刚批准"，而是断开了、过期了或重启过。
    if (address.awaiting_login) return { kind: 'approved' }
    const role = address.role ?? ''
    const login = connect.logins(role).find((l) => l.code === code)
    if (!login) return { kind: 'disconnected' }
    if (login.ended !== null) return { kind: 'ended', reason: login.ended }
    const shown = login.trial_run_id ? await deps.trials.show(role, login.trial_run_id) : null
    const trial = shown?.ok ? shown.data : null
    const going =
      trial !== null && !trialEnded(trial)
        ? await deps.trials.continuation(role, trial.run_id)
        : null
    return {
      kind: 'trying',
      trial,
      prompt:
        trial !== null && going?.ok && going.data.continuable
          ? trialPrompt(trial.main_task_id)
          : null,
      once: deps.trialOnce(role, login.credential_id),
      fresh: deps.now() - Date.parse(trial?.created_at ?? login.connected_at) < FRESH_MS,
    }
  }

  /** 一段话的页面上只放和它有关的申请；等核对码的看不出是哪一段，还没接好时才放。 */
  const pendingOf = (c: Context, code: string, stage: AddressStage) =>
    connect
      .pending()
      .filter((p) =>
        p.mode === 'browser'
          ? connect.request(p.id, sessionId(c))?.code === code
          : stage.kind !== 'closed' && !(stage.kind === 'trying' && stage.trial?.passed),
      )

  open('/connect/:code', async (c) => {
    const code = c.req.param('code') ?? ''
    const stage = await stageOf(code)
    if (stage === null) return gate.page(c, <NoAddressPage />, 404)
    const names = await roleNames()
    const bound = connect.address(code)?.role ?? null
    // 角色已经删掉：这一页上再生成的，就是给新接入的。
    const role = bound !== null && (await roleGone(bound)) ? null : bound
    return gate.page(
      c,
      <AddressPage
        model={{
          code,
          role: role === null ? null : { id: role, name: names.get(role) ?? role },
          stage,
          pending: pendingItems(pendingOf(c, code, stage), names, hide),
          now: deps.now(),
        }}
      />,
    )
  })

  // ---------- 批准与拒绝 ----------

  /** 申请不在了。是这次登录自己刚批准的（连点两下、退回去再点），就写明已经批准过。 */
  const gone = async (c: Context, denying = false) => {
    const code = connect.approved(c.req.param('id') ?? '', sessionId(c))
    const status = statusOf('connect_request_gone', 'failure')
    if (code === null) return gate.page(c, <RequestGonePage />, status)
    const role = connect.address(code)?.role ?? null
    const name = role === null ? null : ((await roleNames()).get(role) ?? role)
    return gate.page(
      c,
      <AlreadyApprovedPage
        code={code}
        denying={denying}
        role={role === null || name === null ? null : { id: role, name }}
      />,
      denying ? status : 200,
    )
  }

  /** 接到已有的角色：批准之后它现在的连接会怎样，只看还能用的。 */
  const existingOf = async (role: string, code: string) => {
    const shown = await deps.principals.show(role)
    const replaces = liveLogin(role, code)
    const others = shown.ok && otherLive(role, shown.data.credentials, code)
    return {
      name: hide((shown.ok ? shown.data.role.role?.name : null) ?? role),
      effect: replaces ? ('relogin' as const) : others ? ('switch' as const) : ('again' as const),
    }
  }

  const requestPage = async (
    c: Context,
    request: ConnectRequestView,
    status = 200,
    failed: { values: BotValues; error: PageError; problems: FieldProblems } | null = null,
  ) => {
    const projects = await loadProjectNames(deps.home, hide)
    const existing = request.role === null ? null : await existingOf(request.role, request.code)
    return gate.page(
      c,
      <RequestPage
        model={{
          request: {
            ...request,
            client: { ...request.client, name: clientName(request.client.name, hide) },
          },
          existing,
          values: failed?.values ?? emptyBot(projects),
          projects,
          error: failed?.error ?? null,
          problems: failed?.problems ?? new Map(),
          now: deps.now(),
        }}
      />,
      status,
    )
  }

  open('/connect/requests/:id', (c) => {
    const request = connect.request(c.req.param('id') ?? '', sessionId(c))
    return request === null ? gone(c) : requestPage(c, request)
  })

  write(
    '/connect/requests/:id/approve',
    async (c, form) => {
      const id = c.req.param('id') ?? ''
      const session = sessionId(c)
      const request = connect.request(id, session)
      if (request === null) return gone(c)
      const read = readBot(form, ['kind'])
      const kind = formValue(form, 'kind')
      if (read === null || (kind !== 'new' && kind !== 'existing'))
        return messagePage(c, 400, '没有处理', {
          code: 'invalid_arguments',
          message: '提交的内容格式不对，这次没有批准。请回到批准页刷新后再试。',
          problems: [],
        })
      const r = await connect.approve(
        id,
        kind === 'existing' ? { kind } : { kind, ...read },
        session,
      )
      if (r.ok) {
        const { next } = r.data
        if (next.kind === 'wait') return c.redirect(connectHref(request.code), 303)
        c.header('Cache-Control', 'no-store')
        const to = request.return_to
        return gate.page(
          c,
          <ApprovedPage
            host={to?.local ? '这台电脑上的程序' : (to?.host ?? null)}
            url={next.url}
          />,
        )
      }
      if (r.error.code === 'connect_request_gone') return gone(c)
      const status = statusOf(r.error.code, r.error.kind)
      if (r.error.code === 'role_not_found' || r.error.code === 'invalid_arguments')
        return messagePage(c, status, '没有批准', pageError(r.error))
      return requestPage(c, request, status, {
        values: read,
        error: fieldError(r.error, '有一项没填对，还没有批准。请改好后再点“批准”。'),
        problems: botProblems(r.error, hide),
      })
    },
    BOT_PARTS_MAX,
  )

  write('/connect/requests/:id/deny', async (c) => {
    const r = await connect.deny(c.req.param('id') ?? '', sessionId(c))
    if (r.ok) return gate.page(c, <DeniedPage notify={r.data.notify} />)
    return r.error.code === 'connect_request_gone'
      ? gone(c, true)
      : messagePage(c, statusOf(r.error.code, r.error.kind), '没有处理', pageError(r.error))
  })

  // ---------- 登录开不了头 ----------

  // 不查会话、不套外壳：没登录的也能看，页面上看不出登没登录。
  app.get('/connect/problem/:reason', (c) => {
    const reason = c.req.param('reason')
    return isConnectProblem(reason)
      ? c.html(page(<ProblemPage reason={reason} next={CONNECT_PROBLEMS[reason].next} />))
      : c.html(page(<NoProblemPage />), 404)
  })
}
