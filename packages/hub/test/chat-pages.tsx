import {
  fail,
  type HandoffBasis,
  type HandoffTaskRequest,
  type ImportantThing,
  NO_REGISTERED_SECRETS,
  ok,
  type ProtocolErrorCode,
  type Result,
  roleActor,
  type TaskView,
} from '@raindown/core'
import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ReactNode } from 'react'
import type { ChatCard, ChatService, ChatView } from '../src/chat/types.ts'
import { holderOf } from '../src/ledger/holder.ts'
import { SESSION_COOKIE, UI_SECURITY_HEADERS } from '../src/ui/app.tsx'
import { ICON_SVG, uiAssets } from '../src/ui/assets.ts'
import { type ChatPagesDeps, mountChatPages } from '../src/ui/chat-routes.tsx'
import { foldTask, showChat } from '../src/ui/chat-shown.ts'
import { newFormKey } from '../src/ui/forms.ts'
import { LoginPage } from '../src/ui/login-view.tsx'
import { ProjectNames } from '../src/ui/project-names.ts'
import { page } from '../src/ui/render.ts'
import { withShell } from '../src/ui/shell.tsx'
import { ProjectPage } from '../src/ui/source-views.tsx'
import { TaskPage, type TaskPageModel } from '../src/ui/task-views.tsx'
import { browserForms, type FillOptions, type FormFields } from './browser-form.ts'
import { CHAT_FAKE, createChatFake, saveEntry } from './chat-fake.ts'

/**
 * 对话几页的测试环境（add-conversation 第 6 块）：页面是真的，服务是 `createChatFake()`，
 * 每种状态都摆得出来；真的服务另在 `ui-pages.ts` 里走。这里自己装一个网页应用，另带这些任务的任务页和这些项目的项目页。页面测试和走查共用。
 */

const PORT = 47_322
const { workspaces: W, chats: C, roles: R } = CHAT_FAKE

/** 假实现里走不出来的几种样子，直接改卡片。 */
type Patch = (card: ChatCard) => ChatCard
export type ChatWorld = Awaited<ReturnType<typeof chatWorld>>

export async function chatWorld(o: { port?: number } = {}) {
  const port = o.port ?? PORT
  const fake = await createChatFake().ready
  const patches = new Map<string, Patch>()
  /** 带外面来的内容的任务。 */
  const outside = new Set<string>()
  /** 任务页上没送达的一份：真的由任务路由算，这里只摆样子。 */
  const unsent = new Map<string, string>()
  /** 只看不改的任务。 */
  const readonly = new Set<string>()
  /** 任务服务下一次按这个码拒绝。 */
  const reject = { next: null as ProtocolErrorCode | null }
  /** 中枢设置里的。 */
  const setup = { backup_keep: 14 }
  /** 交给任务服务的每一次，假实现里没有对应动作的只记下来。 */
  const calls: { what: string; id: string; body?: unknown }[] = []
  const told = (what: string, id: string, body?: unknown) => {
    calls.push({ what, id, ...(body === undefined ? {} : { body }) })
    return ok({}) as Result<never>
  }

  /** 列表里先当一个对话也没有。 */
  const view = { nothing: false }
  /** 写上时，bot 写的每一处都换成这段外面来的字，任务也都算带外部内容的。 */
  const taint = { text: null as string | null }
  const chat: ChatService = {
    ...fake.chat,
    list: (filter) =>
      view.nothing
        ? []
        : fake.chat
            .list(filter)
            .map((c) =>
              taint.text === null ? c : { ...c, excerpt: taint.text, last_external: true },
            ),
    view(id, after) {
      const r = fake.chat.view(id, after)
      if (!r.ok) return r
      const patched = {
        ...r.data,
        cards: r.data.cards.map((c) => patches.get(c.task.id)?.(c) ?? c),
      }
      return ok(taint.text === null ? patched : tainted(patched, taint.text))
    },
  }
  const cardsOf = (chat_id: string): ChatCard[] => {
    const r = chat.view(chat_id)
    return r.ok ? r.data.cards : []
  }
  const cardOf = (id: string) =>
    chat
      .list()
      .flatMap((c) => cardsOf(c.chat_id))
      .find((c) => c.task.id === id)
  const projects = new ProjectNames([
    { ref: W.entry, name: '演示项目' },
    { ref: W.plain, name: '演示网站' },
    { ref: W.broken, name: '演示文档' },
    { ref: W.paused, name: '演示商店' },
    { ref: W.leftover, name: '演示博客' },
  ])
  const people = await fake.chat.compose({ workspace: W.entry })
  const roles = people.ok ? people.data.recipients : []
  const names = new Map(roles.map((r) => [r.id, r.name]))
  const deliverables = [
    { name: 'general', title: '一般结果' },
    { name: 'release', title: '发布结果' },
  ]

  const handoff = (id: string): HandoffBasis | null =>
    cardOf(id) ? fake.owner.handoffBasis(id) : null
  /** 已经不在项目里的。 */
  const left = new Set<string>()
  const deps: ChatPagesDeps = {
    chat,
    entry: fake.entry,
    approvals: fake.approvals,
    notes: fake.notes,
    delivery: {
      async handoff(id, body) {
        calls.push({ what: 'handoff', id, body })
        return (await fake.owner.handoff(id, body as HandoffTaskRequest)) as Result<never>
      },
      acceptTask: (id, body) => told('accept', id, body),
      async returnTask(id, body) {
        if (reject.next !== null)
          return fail('failure', reject.next, '这份结果已经不是等你看的那一份了')
        calls.push({ what: 'return', id, body })
        return (await fake.owner.giveBack(id)) as Result<never>
      },
    },
    tasks: {
      replyTask: (id, body) => told('reply', id, body),
      cancelTask: (id) => told('cancel', id),
    },
    handoff,
    marks: (id) => ({
      external: taint.text !== null || outside.has(id),
      readonly: readonly.has(id),
    }),
    backupDays: () => setup.backup_keep,
    norm_links: async () => ({}),
    projects: async () => projects,
    names: async () => names,
    candidates: async (workspace) => {
      const r = await fake.chat.compose({ workspace })
      return (r.ok ? r.data.recipients : [])
        .filter((r) => !left.has(r.id))
        .map((r) => ({
          id: r.id,
          name: r.name,
          can_create: r.id === CHAT_FAKE.roles.entry,
          reads_external: r.reads_external,
        }))
    },
    deliverables: () => deliverables,
    registeredSecrets: NO_REGISTERED_SECRETS,
    now: fake.now,
  }

  const session = 'chat-pages'
  const origin = `http://127.0.0.1:${port}`
  const app = new Hono().basePath('/ui')
  app.use('*', async (c, next) => {
    await next()
    for (const [k, v] of Object.entries(UI_SECURITY_HEADERS)) c.res.headers.set(k, v)
    c.res.headers.set('Cache-Control', 'no-store')
  })
  const show = async (c: { html: Hono['request'] | unknown }, node: ReactNode, status = 200) =>
    (c as { html(h: string, s: ContentfulStatusCode): Response }).html(
      page(
        withShell(node, {
          waiting: 3,
          projects: projects.refs.map((ref) => ({ ref, label: projects.of(ref) })),
        }),
      ),
      status as ContentfulStatusCode,
    )
  for (const [name, type] of [
    ['app.css', 'text/css'],
    ['app.js', 'text/javascript'],
  ] as const)
    app.get(`/static/${name}`, (c) =>
      c.body(uiAssets().files[name], 200, { 'Content-Type': `${type}; charset=utf-8` }),
    )
  app.get('/static/icon.svg', (c) => c.body(ICON_SVG, 200, { 'Content-Type': 'image/svg+xml' }))
  const mounted = mountChatPages(app, deps, {
    authed: (c) => c.req.header('cookie')?.includes(`${SESSION_COOKIE}=${session}`) === true,
    sameOrigin: (c) => c.req.header('origin') === origin,
    login: (c) => c.html(page(<LoginPage reason="missing" />), 401),
    page: show,
  })

  const taskModel = (id: string): TaskPageModel => {
    const view = chat.list().flatMap((c) => {
      const r = chat.view(c.chat_id)
      return r.ok && r.data.cards.some((x) => x.task.id === id) ? [r.data] : []
    })[0]
    const { external } = deps.marks(id)
    const secrets = NO_REGISTERED_SECRETS
    // 真的任务页把它写的都清洗过；这里从同一个出口取。标题那一处传原样的，由 `foldTask` 处理。
    const card = view
      ? showChat(view, { external: () => external, secrets }).cards.find((x) => x.task.id === id)
      : undefined
    const task = cardOf(id)?.task ?? (fake.relayed?.id === id ? fake.relayed : undefined)
    if (!task) throw new Error(`没有任务 ${id}`)
    return {
      ...taskPageOf(task, card, { names, projects, handoff, now: fake.now() }),
      claims: fake.owner.claims(id),
      external,
      folded: foldTask(task, { external, secrets }),
      undelivered: [unsent.get(id) ?? []].flat(),
    }
  }
  app.get('/tasks/:id', (c) => show(c, <TaskPage model={taskModel(c.req.param('id'))} />))
  app.get('/projects/:id', async (c) => {
    const ref = `ws/${c.req.param('id')}`
    return show(
      c,
      <ProjectPage
        model={{
          ref,
          name: projects.of(ref),
          entry: await mounted.entryModel(ref),
          tasks: { runs: [], chats: [], waiting: [], doing: [] },
          flows: null,
          sources: [],
          broken: [],
          suggestions: [],
          outcomes: null,
          reports: null,
          reportTime: '08:30',
          notice: null,
          now: fake.now(),
        }}
      />,
    )
  })

  const call = async (path: string, init: RequestInit = {}, cookie = true) => {
    const res = await app.request(path.replace(/#.*$/, ''), {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        ...(cookie ? { Cookie: `${SESSION_COOKIE}=${session}` } : {}),
      },
    })
    const html = await res.text()
    forms.see(path, html)
    return { status: res.status, html, location: res.headers.get('location'), res }
  }
  const get = (path: string, cookie = true) => call(path, {}, cookie)
  const forms = browserForms(get)
  /** 从打开过的页面上点出来的提交，和浏览器发的一样；不用脚本。 */
  const post = async (
    path: string,
    fields: FormFields = {},
    p: FillOptions & { origin?: string | null } = {},
  ) => {
    const { origin: from = origin, ...fill } = p
    const form = await forms.fill(path, fields, fill)
    return call(path, {
      method: 'POST',
      headers: { ...form.headers, ...(from === null ? {} : { Origin: from }) },
      ...(form.body === undefined ? {} : { body: form.body }),
    })
  }
  /** 让一个 bot 取走等着它的那一轮，回一句。 */
  const reply = async (who: string, text: string) => {
    const pack = await fake.bot.next(who)
    if (pack === null || !pack.ok) throw new Error(`${who} 没有要回的`)
    const turn = chat
      .list()
      .flatMap((c) => {
        const r = chat.view(c.chat_id)
        return r.ok ? r.data.turns.map((t) => ({ ...t, messages: r.data.messages })) : []
      })
      .find((t) => t.turn_id === pack.data.id)
    const msgs = (turn?.messages ?? [])
      .filter((m) => m.turn_id === pack.data.id && m.from === 'owner')
      .map((m) => m.n)
    const r = await fake.chat.report(fake.bot.caller(who), {
      turn_id: pack.data.id,
      at: fake.now(),
      body: {
        claim_id: pack.data.claim_id,
        ...(who === CHAT_FAKE.roles.entry
          ? { status: 'route', summary: text, actions: [{ op: 'reply', msgs, text }] }
          : { status: 'reply', summary: text }),
      },
    })
    if (!r.ok) throw new Error(r.error.message)
  }
  /** 这个对话最后一轮的 bot 接着回：说没做成。 */
  const failTurn = async (chat_id: string, reason: string) => {
    const r = fake.chat.view(chat_id)
    const turn = r.ok ? r.data.turns.at(-1) : undefined
    if (!turn) throw new Error(`${chat_id} 没有要回的`)
    const me = fake.bot.caller(turn.to)
    const pack = await fake.chat.claim(me, { turn_id: turn.turn_id, at: fake.now() })
    if (!pack.ok) throw new Error(pack.error.message)
    const done = await fake.chat.report(me, {
      turn_id: turn.turn_id,
      at: fake.now(),
      body: { claim_id: pack.data.claim_id, status: 'failed', summary: '没做成', reason },
    })
    if (!done.ok) throw new Error(done.error.message)
  }
  /** 使用者在任务页上接管。 */
  const takeover = (id: string) =>
    fake.owner.handoff(id, {
      mode: 'takeover',
      seen_claim_id: fake.owner.handoffBasis(id).latest_claim_id,
      stop_confirmed: true,
    })
  return {
    reply,
    fail: failTurn,
    takeover,
    fake,
    app,
    cookie: `${SESSION_COOKIE}=${session}`,
    get,
    post,
    calls,
    patches,
    outside,
    unsent,
    readonly,
    left,
    deliverables,
    setup,
    reject,
    taskModel,
    taint,
    cardsOf,
    chat,
    view,
  }
}

/** bot 写的每一处都换掉；使用者自己的话、编号不动。 */
function tainted(view: ChatView, text: string): ChatView {
  const thing = <T extends ImportantThing>(t: T): T => ({ ...t, target: text, detail: text })
  return {
    ...view,
    messages: view.messages.map((m) => (m.from === 'owner' ? m : { ...m, text, external: true })),
    turns: view.turns.map((t) => (t.how === 'failed' ? { ...t, reason: text } : t)),
    cards: view.cards.map((c) => ({
      ...c,
      task: {
        ...c.task,
        contract: { ...c.task.contract, goal: text, title: text },
        blocked: c.task.blocked && {
          ...c.task.blocked,
          message: text,
          missing: text,
          tried: text,
          ...(c.task.blocked.question
            ? {
                question: {
                  text,
                  options: c.task.blocked.question.options.map(() => ({
                    label: text,
                    description: text,
                  })),
                  recommended: text,
                },
              }
            : {}),
        },
      },
      approvals: c.approvals.map(thing),
      concerns: c.concerns.map((x) => (x.why === 'empty' ? x : { ...x, thing: thing(x.thing) })),
      submission: c.submission && { ...c.submission, summary: text },
    })),
  } as ChatView
}

/** 只有这张任务自己的几样；页面上别的块都空着。 */
function taskPageOf(
  task: TaskView,
  card: ChatCard | undefined,
  o: {
    names: Map<string, string>
    projects: ProjectNames
    handoff: (id: string) => HandoffBasis | null
    now: number
  },
): TaskPageModel {
  const h = o.handoff(task.id)
  const by = holderOf(task, () => task.last_claimant)
  const blocked = card ? card.task.blocked : task.blocked
  return {
    task,
    project: o.projects.of(task.workspace),
    stage: card?.stage ?? 'unclaimed',
    settling: null,
    stage_note: card?.stage_note ?? null,
    overdue: null,
    role_created: null,
    returned: null,
    claims: [],
    submissions: card?.submission ? [card.submission] : [],
    record: {
      handled_by: by,
      handled_active: task.claim !== null,
      submitted: null,
      signed: null,
      auto_accepted: false,
    } as TaskPageModel['record'],
    voided_by_handoff: [],
    voided_now: null,
    handoff: h
      ? {
          modes: task.status === 'queued' ? ['reassign'] : ['takeover', 'reassign', 'release'],
          ...h,
          roles: [...o.names].map(([id, name]) => ({ id, name })),
          roles_unread: false,
          previous: null,
          rejected: [],
          note: '',
          to: '',
        }
      : null,
    rejected: [],
    names: o.names,
    external: false,
    holder_ineligible: null,
    blocked: blocked
      ? {
          seq: card?.block_seq ?? 1,
          reason: blocked.reason,
          message: blocked.message,
          question: blocked.question ?? null,
          missing: blocked.missing ?? null,
          tried: blocked.tried ?? null,
        }
      : null,
    ...(card
      ? {
          talk: {
            approvals: card.approvals,
            concerns: card.concerns,
            notes: card.notes,
            note_refusal: card.note_refusal,
            entry: '总管',
            key: newFormKey(),
          },
        }
      : {}),
    run: null,
    resumed: null,
    reply_draft: '',
    undelivered: [],
    refilled: false,
    submit: null,
    pending: task.status === 'verifying' ? (card?.submission?.submission_id ?? null) : null,
    auto_accepted: null,
    withdrawable: null,
    sign_off: null,
    why: null,
    withdrawn: new Map(),
    decision: null,
    evidence: null,
    evidence_acks: new Map(),
    reviews: null,
    review_task: null,
    readonly: false,
    automation: null,
    from_suggestion: null,
    context: [],
    parent: null,
    source_names: new Map(),
    observations: [],
    knowledge: null,
    entry_titles: new Map(),
    links: null,
    now: o.now,
  }
}

// ---------- 每一页 ----------

export interface ChatPageStop {
  name: string
  section: '看板' | '项目'
  open: (w: ChatWorld) => Promise<{ status: number; html: string; url: string | null }>
}
const at =
  (path: string | ((w: ChatWorld) => string)): ChatPageStop['open'] =>
  async (w) => {
    const url = typeof path === 'string' ? path : path(w)
    const { status, html } = await w.get(url)
    return { status, html, url }
  }
const sent =
  (path: string, fields: FormFields, o: FillOptions = {}): ChatPageStop['open'] =>
  async (w) => {
    const { status, html } = await w.post(path, fields, o)
    return { status, html, url: null }
  }
/** 选几句的那一页：从对话里点过去，带着那时的版本。 */
export const pickAt = (w: ChatWorld, id: string, kind: 'task' | 'forward', n?: number) => {
  const r = w.chat.view(id)
  const seen = r.ok ? r.data.seen : 0
  return `/ui/chats/${id}/${kind}?seen=${seen}${n === undefined ? '' : `&n=${n}`}`
}
/** 先走几步，再看这段对话。 */
const after =
  (id: string, run: (w: ChatWorld, task: string) => Promise<unknown>): ChatPageStop['open'] =>
  async (w) => {
    await run(w, first(w, id))
    // 改的是第一张卡片，停在开头才看得到它。
    const url = `/ui/chats/${id}`
    const { status, html } = await w.get(url)
    return { status, html, url }
  }
const chatAt = (id: string) => `/ui/chats/${id}#end`
const first = (w: ChatWorld, id: string) => w.cardsOf(id)[0]?.task.id as string
const taskOf = (id: string) => (w: ChatWorld) => `/ui/tasks/${first(w, id)}`

/** 在问你的、到时间没交的、停掉的：借现成的卡片改出来，只影响这几页。 */
export const QUESTION: Patch = (card) => ({
  ...card,
  stage: 'waiting-human-answer',
  block_seq: 7,
  task: {
    ...card.task,
    status: 'blocked',
    blocked: {
      reason: 'question',
      message: '两张表的退款数对不上',
      question: {
        text: '以哪张表为准？',
        options: [
          { label: '订单表', description: '数更全，晚一天' },
          { label: '支付表', description: '当天就有' },
        ],
        recommended: '订单表',
      },
    },
  },
})
export const STOPPED: Patch = (card) => ({
  ...card,
  stage: null,
  stage_note: null,
  block_seq: null,
  task: { ...card.task, status: 'cancelled', blocked: null, claim: null },
})
/** 总入口派给它自己、正在平台上转交的那张。 */
export const OWN: Patch = (card) => ({
  ...card,
  task: {
    ...card.task,
    assignee: R.entry,
    contract: { ...card.task.contract, assignee: R.entry },
    claim: card.task.claim && { ...card.task.claim, claimant: roleActor(R.entry) },
  },
})
const patched =
  (chat_id: string, nth: number, patch: Patch): ChatPageStop['open'] =>
  async (w) => {
    const id = w.cardsOf(chat_id)[nth]?.task.id as string
    w.patches.set(id, patch)
    const { status, html } = await w.get(chatAt(chat_id))
    w.patches.delete(id)
    return { status, html, url: null }
  }

export const CHAT_PAGES: ChatPageStop[] = [
  { name: 'chats', section: '看板', open: at('/ui/chats') },
  {
    name: 'chats-empty',
    section: '看板',
    open: async (w) => {
      w.view.nothing = true
      const { status, html } = await w.get('/ui/chats')
      w.view.nothing = false
      return { status, html, url: null }
    },
  },
  { name: 'chats-no-entry', section: '看板', open: at(`/ui/chats?workspace=${W.plain}`) },
  { name: 'chats-entry-paused', section: '看板', open: at(`/ui/chats?workspace=${W.paused}`) },
  {
    name: 'chats-rejected',
    section: '看板',
    open: sent('/ui/chats', { workspace: W.plain, _to: `${W.plain}:`, _text: '帮我看看' }),
  },
  ...Object.entries(C).map(
    ([name, id]): ChatPageStop => ({
      name: `chat-${name.replaceAll('_', '-')}`,
      section: '看板',
      open: at(chatAt(id)),
    }),
  ),
  { name: 'chat-question', section: '看板', open: patched(C.dispatched, 0, QUESTION) },
  { name: 'chat-card-own', section: '看板', open: patched(C.dispatched, 0, OWN) },
  { name: 'chat-card-stopped', section: '看板', open: patched(C.dispatched, 0, STOPPED) },
  { name: 'chat-missing', section: '看板', open: at('/ui/chats/h-ffffffffffffffff') },
  {
    name: 'chat-send-rejected',
    section: '看板',
    open: sent(`/ui/chats/${C.replied}/messages`, { _to: 'aa', _text: ' ' }),
  },
  { name: 'chat-pick-task', section: '看板', open: at((w) => pickAt(w, C.routed, 'task', 1)) },
  {
    name: 'chat-pick-forward',
    section: '看板',
    open: at((w) => pickAt(w, C.external, 'forward', 2)),
  },
  {
    name: 'chat-pick-rejected',
    section: '看板',
    open: async (w) => {
      await w.get(pickAt(w, C.external, 'forward'))
      return sent(`/ui/chats/${C.external}/forward`, {
        _msgs: '2',
        _to: 'aa',
        _text: '核一下',
      })(w)
    },
  },
  {
    name: 'chat-pick-changed',
    section: '看板',
    open: async (w) => {
      const { status, html } = await w.get(`/ui/chats/${C.rest}/task?n=1&seen=1`)
      return { status, html, url: null }
    },
  },
  {
    name: 'chats-cleaning',
    section: '看板',
    open: at('/ui/chats?removed=cleaning'),
  },
  {
    name: 'chat-undelivered',
    section: '看板',
    open: async (w) => {
      await w.get(chatAt(C.disconnected))
      const id = first(w, C.disconnected)
      const asked = w.cardsOf(C.disconnected)[0]?.approvals[0]?.approval_id as string
      return sent(
        `/ui/chats/${C.disconnected}/cards/${id}/approval`,
        { _approval: asked, _decision: 'agreed', _note: '晚上八点以后再发，先别动首页' },
        { handmade: true },
      )(w)
    },
  },
  {
    name: 'chats-gone',
    section: '看板',
    open: async (w) => {
      const { status, html } = await w.get('/ui/chats?workspace=ws%2Fdemo-closed')
      return { status, html, url: null }
    },
  },
  {
    // 上一份补话没收下，又在输入框里写了一段更长的。
    name: 'chat-two-drafts',
    section: '看板',
    open: async (w) => {
      await w.get(chatAt(C.dispatched))
      const id = first(w, C.dispatched)
      return sent(
        `/ui/chats/${C.dispatched}/messages`,
        {
          _to: 'cc',
          _text: ' ',
          _drafts: JSON.stringify([
            { form: `note ${id} `, fields: { _text: '标题再短一点，先别动首页' } },
            { form: 'lost', fields: { text: '晚上八点以后再发' } },
          ]),
        },
        { handmade: true },
      )(w)
    },
  },
  {
    name: 'chat-external-failed',
    section: '看板',
    open: async (w) => {
      await w.fail(C.claimed, '那个网站打不开，页面上写着“请先登录”')
      return at(chatAt(C.claimed))(w)
    },
  },
  { name: 'chat-task-approval', section: '看板', open: at(taskOf(C.approval)) },
  { name: 'chat-task-disconnected', section: '看板', open: at(taskOf(C.disconnected)) },
  { name: 'chat-task-concerns', section: '看板', open: at(taskOf(C.concerns)) },
  { name: 'chat-task-doing', section: '看板', open: at(taskOf(C.dispatched)) },
  {
    name: 'chat-task-own',
    section: '看板',
    open: async (w) => {
      const id = first(w, C.dispatched)
      w.patches.set(id, OWN)
      const { status, html } = await w.get(`/ui/tasks/${id}`)
      w.patches.delete(id)
      return { status, html, url: null }
    },
  },
  {
    name: 'chat-task-external',
    section: '看板',
    open: async (w) => {
      const id = first(w, C.dispatched)
      w.outside.add(id)
      const { status, html } = await w.get(`/ui/tasks/${id}`)
      w.outside.delete(id)
      return { status, html, url: null }
    },
  },
  {
    name: 'chat-task-undelivered',
    section: '看板',
    open: async (w) => {
      const id = first(w, C.approval)
      w.unsent.set(id, '晚上八点以后再发，先别动首页')
      const { status, html } = await w.get(`/ui/tasks/${id}`)
      w.unsent.delete(id)
      return { status, html, url: null }
    },
  },
  {
    name: 'chat-task-relayed',
    section: '看板',
    open: at((w) => `/ui/tasks/${w.fake.relayed?.id}`),
  },
  { name: 'entry-set', section: '项目', open: at('/ui/projects/demo-app#entry') },
  { name: 'entry-none', section: '项目', open: at('/ui/projects/demo-site#entry') },
  { name: 'entry-broken', section: '项目', open: at('/ui/projects/demo-docs#entry') },
  { name: 'entry-leftover', section: '项目', open: at('/ui/projects/demo-blog#entry') },
  {
    name: 'entry-gone',
    section: '项目',
    open: async (w) => {
      await saveEntry(w.fake.entry, W.plain, {
        role: 'demo-bot',
        can_send_to: ['aa', 'cc'],
        deliverable: 'general',
        paused: false,
      })
      w.left.add('cc')
      const page = await at('/ui/projects/demo-site#entry')(w)
      return page
    },
  },
  {
    name: 'chat-card-handed',
    section: '看板',
    open: after(C.dispatched, (w, id) => w.fake.owner.handOff(id, 'cc')),
  },
  {
    name: 'chat-card-mine',
    section: '看板',
    open: after(C.dispatched, (w, id) => w.takeover(id)),
  },
  {
    name: 'chat-card-expired',
    section: '看板',
    open: after(C.dispatched, async (w, id) => {
      await w.fake.owner.handOff(id, 'cc')
      await w.fake.bot.expire(id)
    }),
  },
  {
    name: 'entry-unrecorded',
    section: '项目',
    open: (w) => {
      w.fake.history_broken = true
      return sent('/ui/projects/demo-app/entry', { role: 'demo-bot', scope: 'all' })(w)
    },
  },
  {
    name: 'entry-rejected',
    section: '项目',
    open: sent('/ui/projects/demo-blog/entry', { role: '' }),
  },
]
