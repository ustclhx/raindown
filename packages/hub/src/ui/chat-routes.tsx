import {
  fail,
  findHighConfidenceSecrets,
  type HandoffBasis,
  hideSecrets,
  isTerminalStatus,
  type RaindownError,
  type RegisteredSecrets,
  type Result,
} from '@raindown/core'
import { DRAFTS_FIELD } from '@raindown/ui'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { ChatCard, ChatService, ChatView, EntryService } from '../chat/types.ts'
import type { ApprovalService, NoteService } from '../delivery/approval.ts'
import type { DeliveryService } from '../delivery/service.ts'
import { statusOf } from '../ledger/routes.ts'
import type { TaskService } from '../ledger/tasks.ts'
import { USER_CALLER } from '../principals/caller.ts'
import { redactDeep } from '../secrets/redactor.ts'
import { showChat } from './chat-shown.ts'
import {
  type CardDraft,
  ChatLive,
  ChatPage,
  type ChatPageModel,
  ChatsPage,
  cardOfForm,
  PickPage,
  SEND_FORM,
  sendTarget,
  stillOpen,
} from './chat-views.tsx'
import {
  type EntryCandidate,
  type EntryDraft,
  type EntryModel,
  EntryPage,
  type EntryScope,
} from './entry-views.tsx'
import { friendlyMessage } from './error-text.ts'
import {
  type FormValues,
  formValue,
  newFormKey,
  readLimitedForm,
  SUBMIT_FORM_MAX_BYTES,
} from './forms.ts'
import { chatHref } from './page.tsx'
import { GLOBAL_REF, type ProjectNames, projectHref } from './project-names.ts'
import { fragment } from './render.ts'
import { Undelivered } from './task-actions-view.tsx'
import { nameOf } from './task-parts.tsx'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type RoleNames } from './task-shared.tsx'

/**
 * 对话的几页和总入口的保存（add-conversation D15、第 6 块）。服务由调用方给；还没有接进网页应用，
 * 第 7 块在 `app.tsx` 里挂上，之前只有测试和走查用。
 *
 * 卡片上的点头、补话、回答、签收、退回、改派、停，提交给和任务页相同的服务，做完回到对话。
 */
export interface ChatPagesDeps {
  chat: ChatService
  entry: EntryService
  approvals: ApprovalService
  notes: NoteService
  delivery: Pick<DeliveryService, 'handoff' | 'acceptTask' | 'returnTask'>
  tasks: Pick<TaskService, 'replyTask' | 'cancelTask'>
  /** 换人时要带回去的几个编号，和任务页同一份（`deliveryDetail(…, { forUser: true }).handoff`）。 */
  handoff: (task_id: string) => HandoffBasis | null
  /** 这张任务带不带外面来的内容、是不是只看不改（`ledger.taskObservation(id)` 里的那两项）。 */
  marks: (task_id: string) => { external: boolean; readonly: boolean }
  projects: () => Promise<ProjectNames>
  /** 角色标识 → 名字；已经断开、不在项目里的也要有。 */
  names: () => Promise<RoleNames>
  /** 能进这个项目的 bot。 */
  candidates: (workspace: string) => Promise<EntryCandidate[]>
  /** 每日备份留几份，一天一份（中枢设置里的 `backup_keep`）。 */
  backupDays: () => number
  deliverables: () => { name: string; title: string }[]
  registeredSecrets: RegisteredSecrets
  now: () => number
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 对话服务的说明就是写给使用者看的（见 `chat/types.ts` 开头），照原样显示；其余用全站的说法。 */
const OWN_WORDS = new Set([
  'not_found',
  'chat_changed',
  'chat_full',
  'task_too_long',
  'secret_detected',
  'approval_closed',
  'note_refused',
])
/** 这几种别处的说法会建议这几页上没有的做法，按这里真能做的写；`who` 是选的那个 bot。 */
const HERE: Readonly<Record<string, (who: string) => string>> = {
  idempotency_conflict: () =>
    '上一次点的已经送出去了，这次改过的没有送。还要送改过的，请再提交一次',
  external_task: (who) => `里面有外部内容，${who} 不能读，请换一个 bot`,
  external_reader_limit: (who) => `${who} 能读外部内容，接不了这样的任务，请换一个 bot`,
  readonly_task: (who) => `这张任务只看不改，${who} 接不了，请换一个 bot`,
  role_not_authorized: (who) => `${who} 不能进这个项目，请换一个 bot`,
  stop_unconfirmed: () => '请先确认原来在做的已经停下，勾上再改派，这次没有改',
  handoff_stale: () => '这张任务刚才变了，这次没有改派。请看过最新的再点',
}
const CHANGED: Failure = {
  kind: 'failure',
  code: 'chat_changed',
  message: '这个对话刚才有了变化，请看过再点',
}

const sentence = (text: string) => (/[。！？]$/.test(text) ? text : `${text}。`)

const numbers = (list: string[] | undefined): number[] =>
  (list ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0)

/** 别的表单里写了没交的，由页面脚本一起带上（`packages/ui/src/drafts.ts`）。 */
const carriedSchema = z
  .array(z.object({ form: z.string(), fields: z.record(z.string(), z.string()) }))
  .max(200)
interface Carried {
  /** 输入框里的。 */
  send: { to: string; text: string } | null
  cards: CardDraft[]
  /** 上次就没送达、还没处理的。 */
  lost: string[]
}
/** 卡片上每种表单，写的字在哪一项。 */
const DRAFT_FIELD: Readonly<Record<CardDraft['kind'], string>> = {
  approval: '_note',
  note: '_text',
  reply: '_text',
  review: '_note',
  handoff: '_to',
}

export function mountChatPages(app: Hono, deps: ChatPagesDeps, gate: UiGate) {
  const { chat, entry } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideDeep = <T,>(value: T): T => redactDeep(value, hide)
  const explain = (e: Failure, who = '它'): string =>
    hide(
      sentence(
        HERE[e.code]?.(who) ??
          (OWN_WORDS.has(e.code) ? e.message : (friendlyMessage(e) ?? e.message)),
      ),
    )
  /** 选的那个 bot 叫什么，写进原因里。 */
  const named = async (role: string | undefined) =>
    role ? nameOf(`role:${role}`, await deps.names()) : '它'

  const failStatus = (e: Failure) => statusOf(e.code, e.kind)

  const message = (
    c: Context,
    status: number,
    current: 'chats' | 'projects',
    title: string,
    code: string,
    text: string,
    undelivered: string[] = [],
  ) =>
    gate.page(
      c,
      <MessagePage
        current={current}
        title={title}
        error={{ code, message: text, problems: [] }}
        data="unchanged"
      >
        {undelivered.map((text) => (
          <Undelivered key={text} text={hide(text)} />
        ))}
      </MessagePage>,
      status,
    )
  /** `text` 是没送达的字：对话没了，也留给他复制。 */
  const missing = (c: Context, texts: string[] = []) =>
    message(c, 404, 'chats', '找不到这个对话', 'not_found', '没有这个对话，可能已经删掉了。', [
      ...new Set(texts.map(safe).filter((t) => t !== '')),
    ])
  /** 没送达、要写回页面的字：像密钥的不留。 */
  function safe(text: string): string {
    return findHighConfidenceSecrets(text).length > 0 ? '' : text
  }

  /** 一起带来的草稿；读不懂的当没带，不挡这次提交。 */
  function carriedOf(form: FormValues): Carried {
    const out: Carried = { send: null, cards: [], lost: [] }
    let raw: unknown
    try {
      raw = JSON.parse(formValue(form, DRAFTS_FIELD) ?? '[]')
    } catch {
      return out
    }
    const list = carriedSchema.safeParse(raw)
    for (const { form: name, fields } of list.success ? list.data : []) {
      if (name === SEND_FORM) out.send = { to: fields._to ?? '', text: safe(fields._text ?? '') }
      else if (name === 'lost') out.lost.push(safe(fields.text ?? ''))
      const card = cardOfForm(name)
      if (card) {
        const text = safe(fields[DRAFT_FIELD[card.kind]] ?? '')
        if (text !== '') out.cards.push({ ...card, text, message: '' })
      }
    }
    return out
  }
  /** 带来的里面真的写了字的；改派只是选了谁，不算。 */
  const written = (d: Carried): string[] =>
    [
      d.send?.text ?? '',
      ...d.cards.filter((x) => x.kind !== 'handoff').map((x) => x.text),
      ...d.lost,
    ].filter((text) => text !== '')

  /** 提交：先核来源、登录、大小，和别的页面一样。 */
  const post = (
    path: string,
    current: 'chats' | 'projects',
    run: (c: Context, form: FormValues) => Promise<Response>,
  ) =>
    app.post(path, async (c) => {
      if (!gate.sameOrigin(c))
        return message(
          c,
          403,
          current,
          '没有提交',
          'forbidden',
          '这次提交不是从 Raindown 的网页发出的，没有处理。',
        )
      if (!gate.authed(c)) return gate.login(c)
      const form = await readLimitedForm(c, SUBMIT_FORM_MAX_BYTES)
      if (!form.ok)
        return message(c, 413, current, '没有提交', form.error.code, explain(form.error))
      return run(c, form.data)
    })

  // ---------- 找一个对话，或开新的 ----------

  const chatsPage = async (
    c: Context,
    asked: string | null,
    more: { draft?: { to: string; text: string }; error?: Failure; key?: string } = {},
  ) => {
    const [names, projects] = await Promise.all([deps.names(), deps.projects()])
    const chats = chat.list()
    const open = await Promise.all(
      projects.refs
        .filter((ref) => ref !== GLOBAL_REF)
        .map(async (ref) => {
          const r = await chat.compose({ workspace: ref })
          return r.ok && r.data.recipients.length > 0
            ? [{ ref, name: projects.of(ref), compose: hideDeep(r.data) }]
            : []
        }),
    )
    const list = open.flat()
    const known = (ref: string | null | undefined) => list.some((p) => p.ref === ref)
    // 点名要的那个用不了时空着，不替他换成别的项目。
    const workspace =
      asked === null
        ? ([chats[0]?.workspace].find(known) ?? list[0]?.ref ?? '')
        : known(asked)
          ? asked
          : ''
    const prefix = sendTarget(workspace, '')
    const wanted = more.draft?.to.startsWith(prefix) ? more.draft.to.slice(prefix.length) : ''
    const here = list.find((p) => p.ref === workspace)?.compose.recipients
    return gate.page(
      c,
      <ChatsPage
        model={{
          projects: list,
          workspace,
          unavailable: {
            project: asked !== null && asked !== '' && workspace === '' ? projects.of(asked) : null,
            to:
              here === undefined || wanted === '' || here.some((r) => r.id === wanted)
                ? null
                : nameOf(`role:${wanted}`, names),
          },
          rows: chats.map((x) => {
            return {
              ...x,
              excerpt: x.last_external ? null : hide(x.excerpt),
              project: projects.of(x.workspace),
            }
          }),
          names,
          key: more.key ?? newFormKey(),
          draft: more.draft ? hideDeep(more.draft) : null,
          error: more.error
            ? { code: more.error.code, message: explain(more.error), problems: [] }
            : null,
          cleaning: c.req.query('removed') === 'cleaning',
          now: deps.now(),
        }}
      />,
      more.error ? failStatus(more.error) : 200,
    )
  }

  app.get('/chats', (c) =>
    gate.authed(c) ? chatsPage(c, c.req.query('workspace') ?? null) : gate.login(c),
  )

  post('/chats', 'chats', async (c, form) => {
    const workspace = formValue(form, 'workspace') ?? ''
    const target = formValue(form, '_to') ?? ''
    const text = formValue(form, '_text') ?? ''
    const key = formValue(form, '_key') ?? newFormKey()
    const prefix = sendTarget(workspace, '')
    const to = target.startsWith(prefix) ? target.slice(prefix.length) : ''
    const r =
      workspace === ''
        ? fail('usage', 'invalid_arguments', '请先选一个项目，这次没有发出去')
        : to === ''
          ? fail('usage', 'invalid_arguments', '请在选好的项目里选一个 bot，这次没有发出去')
          : await chat.send({ workspace, to, text, key })
    if (r.ok) return go(c, r.data.chat_id, form)
    return chatsPage(c, workspace, {
      draft: { to: target, text: safe(text) },
      error: r.error,
    })
  })

  // ---------- 对话 ----------

  interface More {
    status?: number
    draft?: ChatPageModel['draft']
    card?: CardDraft
    /** 没送达、这一页上也没有地方填回去的字。 */
    undelivered?: string
    /** 这一页别的表单里写了没交的。 */
    carried?: Carried
    /** 这次送到了的，不再说它没送达。 */
    sent?: string | undefined
    error?: Failure
    /** 选的那个 bot。 */
    who?: string
  }
  const modelOf = async (view: ChatView, more: More = {}): Promise<ChatPageModel | null> => {
    // 和 `view` 同一刻读好：写的是谁、要停的是谁、带回去的编号，要对得上。
    const open = view.cards.filter((x) => !isTerminalStatus(x.task.status))
    const handoff = new Map(
      open.flatMap((x) => {
        const h = deps.handoff(x.task.id)
        return h ? [[x.task.id, h] as const] : []
      }),
    )
    const readonly = new Set(open.map((x) => x.task.id).filter((id) => deps.marks(id).readonly))
    const safeView = showChat(view, {
      external: (id) => deps.marks(id).external,
      secrets: deps.registeredSecrets,
    })
    // 那张表单还在才填回去；换了一张的不套上去，留着给他复制。改派只是选了谁，不用留。
    const { card, carried } = more
    const same = (a: CardDraft, b: CardDraft) => a.task === b.task && a.kind === b.kind
    const drafts = [
      ...(card ? [card] : []),
      ...(carried?.cards ?? []).filter((x) => !card || !same(x, card)),
    ]
    const fits = (d: CardDraft) => {
      const at = view.cards.find((x) => x.task.id === d.task)
      return at !== undefined && stillOpen(at, d)
    }
    const cards = drafts.filter(fits)
    const draft = more.draft ?? (carried?.send ? { ...carried.send, message: '' } : null)
    const live = new Set([more.sent, draft?.text, ...cards.map((x) => x.text)])
    const undelivered = [
      more.undelivered ?? '',
      ...drafts.filter((d) => !fits(d) && d.kind !== 'handoff').map((d) => d.text),
      ...(carried?.lost ?? []),
    ].filter((text) => text !== '' && !live.has(text))
    const [names, projects, bots, compose] = await Promise.all([
      deps.names(),
      deps.projects(),
      deps.candidates(view.workspace),
      chat.compose({ workspace: view.workspace, chat_id: view.chat_id }),
    ])
    if (!compose.ok) return null
    return {
      view: safeView,
      project: projects.of(view.workspace),
      compose: hideDeep(compose.data),
      names,
      bots: hideDeep(bots),
      readonly,
      handoff,
      // 没提交成、又不知道他在输入框里选了谁时，默认的要还是原来那个，不然空着。
      to:
        draft?.to ??
        (more.status === undefined || compose.data.default_to === view.last_to
          ? (compose.data.default_to ?? '')
          : ''),
      draft: draft ? hideDeep(draft) : null,
      cards: hideDeep(cards),
      undelivered: [...new Set(undelivered)].map(hide),
      backup_days: deps.backupDays(),
      error: more.error
        ? { code: more.error.code, message: explain(more.error, more.who), problems: [] }
        : null,
      key: newFormKey,
      now: deps.now(),
    }
  }
  /** 没地方填回去时，全部没送达的字。 */
  const unsent = (more: More) => [
    more.undelivered ?? '',
    more.draft?.text ?? '',
    more.card && more.card.kind !== 'handoff' ? more.card.text : '',
    ...(more.carried ? written(more.carried) : []),
  ]
  const chatPage = async (c: Context, chat_id: string, more: More = {}) => {
    const view = chat.view(chat_id)
    const model = view.ok ? await modelOf(view.data, more) : null
    if (!model) return missing(c, unsent(more))
    return gate.page(c, <ChatPage model={model} />, more.status ?? 200)
  }
  /** 没做成：按最新的样子重新出这一页，上面写原因。 */
  const refused = (c: Context, chat_id: string, e: Failure, more: More = {}) =>
    e.code === 'not_found' && !chat.view(chat_id).ok
      ? missing(c, unsent(more))
      : chatPage(c, chat_id, { ...more, error: e, status: failStatus(e) })
  /** 做成了：回到对话。别的表单里还有写了没交的，就直接出这一页，把它们带回来。 */
  async function go(c: Context, chat_id: string, form: FormValues, sent?: string) {
    const carried = carriedOf(form)
    return written(carried).length > 0
      ? chatPage(c, chat_id, { carried, sent })
      : c.redirect(`${chatHref(chat_id)}#end`, 303)
  }
  const idOf = (c: Context) => c.req.param('id') ?? ''

  app.get('/chats/:id', (c) => (gate.authed(c) ? chatPage(c, idOf(c)) : gate.login(c)))

  // 等着时只取会变的那几块；要重新登录、对话删了时不给内容，页面那头就不再自己取。
  app.get('/chats/:id/live', async (c) => {
    if (!gate.authed(c)) return c.body(null, 401)
    const view = chat.view(idOf(c))
    const model = view.ok ? await modelOf(view.data) : null
    return model ? c.html(fragment(<ChatLive model={model} />)) : c.body(null, 404)
  })

  post('/chats/:id/messages', 'chats', async (c, form) => {
    const chat_id = idOf(c)
    const view = chat.view(chat_id)
    const to = formValue(form, '_to') ?? ''
    const text = formValue(form, '_text') ?? ''
    const carried = carriedOf(form)
    if (!view.ok) return missing(c, [text, ...written(carried)])
    const r =
      to === ''
        ? fail('usage', 'invalid_arguments', '请先选发给谁')
        : await chat.send({
            workspace: view.data.workspace,
            chat_id,
            to,
            text,
            key: formValue(form, '_key') ?? newFormKey(),
          })
    if (r.ok) return go(c, chat_id, form, text)
    // 原因写在输入框下面，那里一直看得见。
    return chatPage(c, chat_id, {
      status: failStatus(r.error),
      carried,
      draft: { to, text: safe(text), message: explain(r.error, await named(to)) },
    })
  })

  const seenOf = (form: FormValues) => Number(formValue(form, '_seen') ?? 0)

  /** 对某一轮做的：轮次要在这个对话里。 */
  const onTurn = (
    action: string,
    run: (form: FormValues, turn_id: string) => Result<unknown> | Promise<Result<unknown>>,
  ) =>
    post(`/chats/:id/turns/:turn/${action}`, 'chats', async (c, form) => {
      const view = chat.view(idOf(c))
      const turn_id = c.req.param('turn') ?? ''
      const carried = carriedOf(form)
      if (!view.ok || !view.data.turns.some((t) => t.turn_id === turn_id))
        return missing(c, written(carried))
      const r = await run(form, turn_id)
      return r.ok
        ? go(c, idOf(c), form)
        : refused(c, idOf(c), r.error, { carried, who: await named(formValue(form, '_to')) })
    })
  onTurn('move', (form, turn_id) => {
    const to = formValue(form, '_to') ?? ''
    return to === ''
      ? fail('usage', 'invalid_arguments', '请先选改发给谁，这次没有改')
      : chat.move({
          turn_id,
          to,
          seen: seenOf(form),
          key: formValue(form, '_key') ?? newFormKey(),
        })
  })
  onTurn('again', (form, turn_id) =>
    chat.again({ turn_id, seen: seenOf(form), key: formValue(form, '_key') ?? newFormKey() }),
  )
  onTurn('stop', (form, turn_id) => chat.stop(turn_id, seenOf(form)))

  post('/chats/:id/remove', 'chats', async (c, form) => {
    const r = chat.remove(idOf(c))
    if (!r.ok) return refused(c, idOf(c), r.error, { carried: carriedOf(form) })
    return c.redirect(r.data.cleaned ? '/ui/chats' : '/ui/chats?removed=cleaning', 303)
  })

  // ---------- 选几句 ----------

  const pickPage = async (
    c: Context,
    kind: 'task' | 'forward',
    o: { picked: number[]; seen: number; to?: string; text?: string; error?: Failure },
  ) => {
    const view = chat.view(idOf(c))
    if (!view.ok) return missing(c, [o.text ?? ''])
    // 从旧页面点过来的：那几句可能已经派出去了，先给他看最新的对话和已有的任务。
    if (view.data.seen !== o.seen)
      return refused(
        c,
        view.data.chat_id,
        o.error?.code === 'idempotency_conflict' ? o.error : CHANGED,
        {
          undelivered: safe(o.text ?? ''),
        },
      )
    const [names, bots, compose] = await Promise.all([
      deps.names(),
      deps.candidates(view.data.workspace),
      chat.compose({ workspace: view.data.workspace, chat_id: view.data.chat_id }),
    ])
    if (!compose.ok) return missing(c, [o.text ?? ''])
    return gate.page(
      c,
      <PickPage
        model={{
          kind,
          view: showChat(view.data, {
            external: (id) => deps.marks(id).external,
            secrets: deps.registeredSecrets,
          }),
          compose: hideDeep(compose.data),
          bots: hideDeep(bots),
          names,
          picked: new Set(o.picked),
          to: o.to ?? '',
          text: hide(safe(o.text ?? '')),
          problem: o.error ? explain(o.error, await named(o.to)) : null,
          key: newFormKey(),
          now: deps.now(),
        }}
      />,
      o.error ? failStatus(o.error) : 200,
    )
  }
  for (const kind of ['task', 'forward'] as const) {
    app.get(`/chats/:id/${kind}`, (c) =>
      gate.authed(c)
        ? pickPage(c, kind, {
            picked: numbers(c.req.queries('n')),
            // 没带版本的当成旧页面。
            seen: Number(c.req.query('seen') ?? -1),
          })
        : gate.login(c),
    )
    post(`/chats/:id/${kind}`, 'chats', async (c, form) => {
      const chat_id = idOf(c)
      const view = chat.view(chat_id)
      const msgs = numbers(form.get('_msgs'))
      const to = formValue(form, '_to') ?? ''
      const text = formValue(form, '_text') ?? ''
      if (!view.ok) return missing(c, [text])
      // 没有脚本时改了勾选，按新选的再出一次名单，什么都没做。
      if (form.has('_refresh'))
        return pickPage(c, kind, { picked: msgs, seen: seenOf(form), to, text })
      const key = formValue(form, '_key') ?? newFormKey()
      const r =
        msgs.length === 0
          ? fail('usage', 'invalid_arguments', '请至少选一句')
          : to === ''
            ? fail('usage', 'invalid_arguments', '请选一个 bot')
            : kind === 'task'
              ? await chat.toTask({ chat_id, msgs, to, seen: seenOf(form), key })
              : await chat.send({
                  workspace: view.data.workspace,
                  chat_id,
                  to,
                  text,
                  refs: msgs,
                  key,
                })
      if (r.ok) return go(c, chat_id, form)
      return pickPage(c, kind, { picked: msgs, seen: seenOf(form), to, text, error: r.error })
    })
  }

  // ---------- 任务卡 ----------

  const WEB = { actor: 'user', via: 'web', caller: USER_CALLER } as const
  /**
   * 卡片上的一种操作：任务要在这个对话里；没做成时填过的留在卡上。`on` 是表单里写着"对着哪一次"的那一项
   * （见 `CardDraft.on`），不分的不写。
   */
  const onCard = (
    action: string,
    draft: { kind: CardDraft['kind']; on?: string } | null,
    run: (
      form: FormValues,
      task_id: string,
      card: ChatCard,
    ) => Result<unknown> | Promise<Result<unknown>>,
  ) =>
    post(`/chats/:id/cards/:task/${action}`, 'chats', async (c, form) => {
      const chat_id = idOf(c)
      const view = chat.view(chat_id)
      const task = c.req.param('task') ?? ''
      const card = view.ok ? view.data.cards.find((x) => x.task.id === task) : undefined
      const text = draft === null ? '' : (formValue(form, DRAFT_FIELD[draft.kind]) ?? '')
      const carried = carriedOf(form)
      if (!card) return missing(c, [draft?.kind === 'handoff' ? '' : text, ...written(carried)])
      const r = await run(form, task, card)
      if (r.ok) return go(c, chat_id, form, text)
      const who = await named(formValue(form, '_to'))
      return refused(c, chat_id, r.error, {
        who,
        carried,
        ...(draft === null
          ? {}
          : {
              card: {
                task,
                kind: draft.kind,
                on: draft.on === undefined ? '' : (formValue(form, draft.on) ?? ''),
                text: safe(text),
                message: explain(r.error, who),
              },
            }),
      })
    })

  onCard('approval', { kind: 'approval', on: '_approval' }, (form, id) => {
    const decision = formValue(form, '_decision')
    const note = formValue(form, '_note')?.trim() ?? ''
    if (decision !== 'agreed' && decision !== 'declined')
      return fail('usage', 'invalid_arguments', '请点“同意”或“不同意”')
    return deps.approvals.decide(id, {
      approval_id: formValue(form, '_approval') ?? '',
      decision,
      ...(note === '' ? {} : { note }),
    })
  })
  onCard('notes', { kind: 'note' }, (form, id) =>
    deps.notes.add(id, {
      text: formValue(form, '_text') ?? '',
      key: formValue(form, '_key') ?? newFormKey(),
    }),
  )
  onCard('reply', { kind: 'reply', on: '_block' }, (form, id, card) => {
    const option = Number(formValue(form, '_option') ?? 0)
    const text =
      option > 0
        ? card.task.blocked?.question?.options[option - 1]?.label
        : formValue(form, '_text')
    return deps.tasks.replyTask(
      id,
      // 没带或带错的当作旧页面，由任务服务核对。
      { block_seq: Number(formValue(form, '_block')) || 1, text: text ?? '' },
      WEB,
    )
  })
  onCard('accept', { kind: 'review', on: '_submission' }, (form, id) => {
    const note = formValue(form, '_note')?.trim() ?? ''
    const r = deps.delivery.acceptTask(
      id,
      { submission_id: formValue(form, '_submission') ?? '', ...(note === '' ? {} : { note }) },
      // 卡片上写着要你看的原因。
      { ...WEB, on_page: true },
    )
    return !r.ok && r.error.code === 'evidence_not_passed'
      ? fail(
          'failure',
          'evidence_not_passed',
          '自动检查还没通过，这里不能直接签收。请点“看整份结果”，看清楚再决定',
        )
      : r
  })
  onCard('return', { kind: 'review', on: '_submission' }, (form, id) => {
    const reason = formValue(form, '_note')?.trim() ?? ''
    return reason === ''
      ? fail('usage', 'invalid_arguments', '退回要写一句原因，它才知道改什么')
      : deps.delivery.returnTask(
          id,
          { submission_id: formValue(form, '_submission') ?? '', reason },
          WEB,
        )
  })
  onCard('handoff', { kind: 'handoff' }, (form, id) => {
    const to = formValue(form, '_to') ?? ''
    const submission = formValue(form, '_submission') ?? ''
    return to === ''
      ? fail('usage', 'invalid_arguments', '请先选改派给谁，这次没有改')
      : deps.delivery.handoff(
          id,
          {
            mode: 'reassign',
            to,
            seen_claim_id: formValue(form, '_claim') || null,
            ...(submission === '' ? {} : { seen_submission_id: submission }),
            ...(formValue(form, '_stopped') === 'yes' ? { stop_confirmed: true } : {}),
          },
          WEB,
        )
  })
  onCard('cancel', null, (_form, id) => deps.tasks.cancelTask(id, WEB))

  // ---------- 总入口 ----------

  /** 项目页"总入口"一节要的；第 7 块放进 `ProjectModel.entry`。 */
  const entryModel = async (
    ref: string,
    more: { draft?: EntryDraft; problem?: string; note?: string } = {},
  ): Promise<EntryModel> => {
    // 先读版本：读下面几样的时候变了，带回来的就是旧的，保存会被拒。
    const version = await entry.version(ref)
    const [projects, setting, leftover, roles, names] = await Promise.all([
      deps.projects(),
      entry.setting(ref),
      entry.leftover(ref),
      deps.candidates(ref),
      deps.names(),
    ])
    const left = (ids: readonly string[]) => ids.filter((id) => !roles.some((r) => r.id === id))
    const gone = left(setting?.can_send_to ?? [])
    return hideDeep({
      ref,
      project: projects.of(ref),
      setting,
      leftover,
      roles,
      // 这次刚勾上、保存时已经走了的也写出来。
      gone: [...new Set([...gone, ...left(more.draft?.send_to ?? [])])].map((id) => ({
        id,
        name: nameOf(`role:${id}`, names),
      })),
      version,
      deliverables: deps.deliverables(),
      draft: more.draft ?? null,
      problem: more.problem ?? null,
      note: more.note ?? null,
    })
  }
  const projectOf = async (c: Context) => {
    const ref = `ws/${idOf(c)}`
    return (await deps.projects()).refs.includes(ref) && ref !== GLOBAL_REF ? ref : null
  }
  const noProject = (c: Context) =>
    message(
      c,
      404,
      'projects',
      '找不到这个项目',
      'unknown_workspace',
      '没有这个项目，可能已经移除了。',
    )

  const onEntry = (
    path: string,
    run: (c: Context, form: FormValues, ref: string) => Promise<Response>,
  ) =>
    post(path, 'projects', async (c, form) => {
      const ref = await projectOf(c)
      return ref === null ? noProject(c) : run(c, form, ref)
    })
  /**
   * 没保存成，而页面上看到的也不是最新的设置了：给最新的请他看过再改。仍是最新的为 null，照原来的错处理。
   * 能不能写由服务在写入那一刻核。
   */
  const outdated = async (c: Context, form: FormValues, ref: string, error: RaindownError) => {
    const now = await entryModel(ref)
    if (error.code !== 'chat_changed' && formValue(form, 'version') === now.version) return null
    // 换上以后才被改的，说法和没写成的不一样，照服务说的写。
    const problem =
      error.code === 'chat_changed'
        ? error.message
        : '总入口的设置刚才变了，这次没有改。下面是最新的，请看过再改'
    return gate.page(c, <EntryPage model={{ ...now, problem }} />, 409)
  }
  const saved = async (c: Context, ref: string, note: string | null) =>
    note === null
      ? c.redirect(`${projectHref(ref)}#entry`, 303)
      : gate.page(c, <EntryPage model={await entryModel(ref, { note })} />)

  onEntry('/projects/:id/entry', async (c, form, ref) => {
    const role = formValue(form, 'role') ?? ''
    const asked = formValue(form, 'scope')
    const scope: EntryScope | '' = asked === 'all' || asked === 'some' ? asked : ''
    const send_to = form.get('send_to') ?? []
    // 它自己不用选，选了也不算。
    const others = send_to.filter((id) => id !== role)
    const deliverable = formValue(form, 'deliverable') ?? ''
    const paused = formValue(form, 'paused') === 'yes'
    const r =
      role === ''
        ? fail('usage', 'invalid_arguments', '请先选谁当总入口，这次没有保存')
        : scope === ''
          ? fail('usage', 'invalid_arguments', '请先选能派给谁，这次没有保存')
          : scope === 'some' && others.length === 0
            ? fail(
                'usage',
                'invalid_arguments',
                '只派给选中的 bot，可是一个都没选。请选几个，或者改成都能派，这次没有保存',
              )
            : formValue(form, 'deliverable') === ''
              ? fail('usage', 'invalid_arguments', '请先选用哪份交付约定，这次没有保存')
              : await entry.save(
                  ref,
                  {
                    role,
                    can_send_to: scope === 'all' ? null : others,
                    deliverable: deliverable === '' ? null : deliverable,
                    paused,
                  },
                  formValue(form, 'version') ?? '',
                )
    if (r.ok) return saved(c, ref, r.data.note)
    const old = await outdated(c, form, ref, r.error)
    if (old !== null) return old
    const draft = { role, scope, send_to, deliverable, paused, message: explain(r.error) }
    return gate.page(c, <EntryPage model={await entryModel(ref, { draft })} />, failStatus(r.error))
  })
  onEntry('/projects/:id/entry/remove', async (c, form, ref) => {
    const r = await entry.save(
      ref,
      { role: null, can_send_to: null, deliverable: null, paused: false },
      formValue(form, 'version') ?? '',
    )
    if (r.ok) return saved(c, ref, r.data.note)
    return (
      (await outdated(c, form, ref, r.error)) ??
      message(c, failStatus(r.error), 'projects', '没有取消', r.error.code, explain(r.error))
    )
  })

  return { entryModel }
}
