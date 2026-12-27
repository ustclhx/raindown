import {
  fail,
  type HandoffBasis,
  hideSecrets,
  isTerminalStatus,
  type RegisteredSecrets,
  type Result,
  sanitizeExternal,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import type { ChatCard, ChatService, ChatView, EntryService } from '../chat/types.ts'
import type { ApprovalService, NoteService } from '../delivery/approval.ts'
import type { DeliveryService } from '../delivery/service.ts'
import { statusOf } from '../ledger/routes.ts'
import type { TaskService } from '../ledger/tasks.ts'
import { USER_CALLER } from '../principals/caller.ts'
import { redactDeep } from '../secrets/redactor.ts'
import {
  type CardDraft,
  ChatLive,
  ChatPage,
  type ChatPageModel,
  ChatsPage,
  PickPage,
  sendTarget,
} from './chat-views.tsx'
import { type EntryCandidate, type EntryDraft, type EntryModel, EntryPage } from './entry-views.tsx'
import { friendlyMessage } from './error-text.ts'
import {
  type FormValues,
  formValue,
  newFormKey,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
} from './forms.ts'
import { chatHref } from './page.tsx'
import { GLOBAL_REF, type ProjectNames, projectHref } from './project-names.ts'
import { fragment } from './render.ts'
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
  /** 这张任务带不带外面来的内容（`ledger.taskObservation(id)?.external`）。 */
  external: (task_id: string) => boolean
  projects: () => Promise<ProjectNames>
  /** 角色标识 → 名字；已经断开、不在项目里的也要有。 */
  names: () => Promise<RoleNames>
  /** 能进这个项目的 bot。 */
  candidates: (workspace: string) => Promise<EntryCandidate[]>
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
  'external_task',
  'external_reader_limit',
  'readonly_task',
  'approval_closed',
  'note_refused',
])

const sentence = (text: string) => (/[。！？]$/.test(text) ? text : `${text}。`)

const numbers = (list: string[] | undefined): number[] =>
  (list ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0)

export function mountChatPages(app: Hono, deps: ChatPagesDeps, gate: UiGate) {
  const { chat, entry } = deps
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideDeep = <T,>(value: T): T => redactDeep(value, hide)
  const explain = (e: Failure): string =>
    hide(sentence(OWN_WORDS.has(e.code) ? e.message : (friendlyMessage(e) ?? e.message)))

  const failStatus = (e: Failure) => statusOf(e.code, e.kind)

  const message = (
    c: Context,
    status: number,
    current: 'chats' | 'projects',
    title: string,
    code: string,
    text: string,
  ) =>
    gate.page(
      c,
      <MessagePage
        current={current}
        title={title}
        error={{ code, message: text, problems: [] }}
        data="unchanged"
      />,
      status,
    )
  const missing = (c: Context) =>
    message(c, 404, 'chats', '找不到这个对话', 'not_found', '没有这个对话，可能已经删掉了。')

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
      const form = await readLimitedForm(c, SMALL_FORM_MAX_BYTES)
      if (!form.ok)
        return message(c, 413, current, '没有提交', form.error.code, explain(form.error))
      return run(c, form.data)
    })
  const go = (c: Context, chat_id: string) => c.redirect(`${chatHref(chat_id)}#end`, 303)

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
    const workspace = [asked, chats[0]?.workspace].find(known) ?? list[0]?.ref ?? ''
    return gate.page(
      c,
      <ChatsPage
        model={{
          projects: list,
          workspace,
          chats: chats.map((x) => {
            // 摘要没有写是不是外面来的内容，看最近那一句。
            const view = chat.view(x.chat_id)
            const folded = view.ok && view.data.messages.at(-1)?.external === true
            return {
              ...x,
              excerpt: folded ? null : hide(x.excerpt),
              project: projects.of(x.workspace),
            }
          }),
          names,
          key: more.key ?? newFormKey(),
          draft: more.draft ? hideDeep(more.draft) : null,
          error: more.error
            ? { code: more.error.code, message: explain(more.error), problems: [] }
            : null,
          now: deps.now(),
        }}
      />,
      more.error ? failStatus(more.error) : 200,
    )
  }

  app.get('/chats', (c) =>
    gate.authed(c) ? chatsPage(c, c.req.query('workspace') ?? null) : gate.login(c),
  )

  /** 有密钥的不写回页面，其余填过的留着。 */
  const keep = (e: Failure, text: string) => (e.code === 'secret_detected' ? '' : text)

  post('/chats', 'chats', async (c, form) => {
    const workspace = formValue(form, 'workspace') ?? ''
    const target = formValue(form, '_to') ?? ''
    const text = formValue(form, '_text') ?? ''
    const key = formValue(form, '_key') ?? newFormKey()
    const prefix = sendTarget(workspace, '')
    const to = target.startsWith(prefix) ? target.slice(prefix.length) : ''
    const r =
      to === ''
        ? fail('usage', 'invalid_arguments', '请在选好的项目里选一个 bot，这次没有发出去')
        : await chat.send({ workspace, to, text, key })
    if (r.ok) return go(c, r.data.chat_id)
    return chatsPage(c, workspace, {
      draft: { to: target, text: keep(r.error, text) },
      error: r.error,
    })
  })

  // ---------- 对话 ----------

  interface More {
    status?: number
    draft?: ChatPageModel['draft']
    card?: CardDraft
    error?: Failure
  }
  const modelOf = async (view: ChatView, more: More = {}): Promise<ChatPageModel | null> => {
    const [names, projects, compose] = await Promise.all([
      deps.names(),
      deps.projects(),
      chat.compose({ workspace: view.workspace, chat_id: view.chat_id }),
    ])
    if (!compose.ok) return null
    const open = view.cards.filter((x) => !isTerminalStatus(x.task.status))
    const outside = new Set(view.cards.map((x) => x.task.id).filter(deps.external))
    /** 带外部内容的先清洗再遮蔽，别的只遮蔽。 */
    const shown = <T,>(outer: boolean, value: T): T =>
      outer ? redactDeep(value, (text) => hide(sanitizeExternal(text))) : hideDeep(value)
    return {
      view: {
        ...hideDeep(view),
        messages: view.messages.map((m) => shown(m.external, m)),
        cards: view.cards.map((x) => shown(outside.has(x.task.id), x)),
      },
      project: projects.of(view.workspace),
      compose: hideDeep(compose.data),
      names,
      external: outside,
      handoff: new Map(
        open.flatMap((x) => {
          const h = deps.handoff(x.task.id)
          return h ? [[x.task.id, h] as const] : []
        }),
      ),
      draft: more.draft ? hideDeep(more.draft) : null,
      card: more.card ? hideDeep(more.card) : null,
      error: more.error
        ? { code: more.error.code, message: explain(more.error), problems: [] }
        : null,
      key: newFormKey,
      now: deps.now(),
    }
  }
  const chatPage = async (c: Context, chat_id: string, more: More = {}) => {
    const view = chat.view(chat_id)
    const model = view.ok ? await modelOf(view.data, more) : null
    if (!model) return missing(c)
    return gate.page(c, <ChatPage model={model} />, more.status ?? 200)
  }
  /** 没做成：按最新的样子重新出这一页，上面写原因。 */
  const refused = (c: Context, chat_id: string, e: Failure, more: More = {}) =>
    e.code === 'not_found' && !chat.view(chat_id).ok
      ? missing(c)
      : chatPage(c, chat_id, { ...more, error: e, status: failStatus(e) })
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
    if (!view.ok) return missing(c)
    const to = formValue(form, '_to') ?? ''
    const text = formValue(form, '_text') ?? ''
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
    if (r.ok) return go(c, chat_id)
    // 原因写在输入框下面，那里一直看得见。
    return chatPage(c, chat_id, {
      status: failStatus(r.error),
      draft: { to, text: keep(r.error, text), message: explain(r.error) },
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
      if (!view.ok || !view.data.turns.some((t) => t.turn_id === turn_id)) return missing(c)
      const r = await run(form, turn_id)
      return r.ok ? go(c, idOf(c)) : refused(c, idOf(c), r.error)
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

  post('/chats/:id/remove', 'chats', async (c) => {
    const r = chat.remove(idOf(c))
    return r.ok ? c.redirect('/ui/chats', 303) : missing(c)
  })

  // ---------- 选几句 ----------

  const pickPage = async (
    c: Context,
    kind: 'task' | 'forward',
    o: { picked: number[]; to?: string; text?: string; error?: Failure },
  ) => {
    const view = chat.view(idOf(c))
    if (!view.ok) return missing(c)
    const [names, compose] = await Promise.all([
      deps.names(),
      chat.compose({ workspace: view.data.workspace, chat_id: view.data.chat_id }),
    ])
    if (!compose.ok) return missing(c)
    return gate.page(
      c,
      <PickPage
        model={{
          kind,
          view: hideDeep(view.data),
          compose: hideDeep(compose.data),
          names,
          picked: new Set(o.picked),
          to: o.to ?? '',
          text: hide(o.text ?? ''),
          problem: o.error ? explain(o.error) : null,
          key: newFormKey(),
          now: deps.now(),
        }}
      />,
      o.error ? failStatus(o.error) : 200,
    )
  }
  for (const kind of ['task', 'forward'] as const) {
    app.get(`/chats/:id/${kind}`, (c) =>
      gate.authed(c) ? pickPage(c, kind, { picked: numbers(c.req.queries('n')) }) : gate.login(c),
    )
    post(`/chats/:id/${kind}`, 'chats', async (c, form) => {
      const chat_id = idOf(c)
      const view = chat.view(chat_id)
      if (!view.ok) return missing(c)
      const msgs = numbers(form.get('_msgs'))
      const to = formValue(form, '_to') ?? ''
      const text = formValue(form, '_text') ?? ''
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
      if (r.ok) return go(c, chat_id)
      // 对话变了：先让他看见变成什么样了，再决定要不要点。
      if (r.error.code === 'chat_changed') return refused(c, chat_id, r.error)
      return pickPage(c, kind, { picked: msgs, to, text: keep(r.error, text), error: r.error })
    })
  }

  // ---------- 任务卡 ----------

  const WEB = { actor: 'user', via: 'web', caller: USER_CALLER } as const
  /** 卡片上的一种操作：任务要在这个对话里；没做成时填过的留在卡上。 */
  const onCard = (
    action: string,
    kind: CardDraft['kind'] | null,
    field: string,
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
      if (!card) return missing(c)
      const r = await run(form, task, card)
      if (r.ok) return go(c, chat_id)
      const text = keep(r.error, formValue(form, field) ?? '')
      return refused(c, chat_id, r.error, {
        ...(kind === null ? {} : { card: { task, kind, text, message: explain(r.error) } }),
      })
    })

  onCard('approval', 'approval', '_note', (form, id) => {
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
  onCard('notes', 'note', '_text', (form, id) =>
    deps.notes.add(id, {
      text: formValue(form, '_text') ?? '',
      key: formValue(form, '_key') ?? newFormKey(),
    }),
  )
  onCard('reply', 'reply', '_text', (form, id, card) => {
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
  onCard('accept', 'review', '_note', (form, id) => {
    const note = formValue(form, '_note')?.trim() ?? ''
    const r = deps.delivery.acceptTask(
      id,
      { submission_id: formValue(form, '_submission') ?? '', ...(note === '' ? {} : { note }) },
      WEB,
    )
    return !r.ok && r.error.code === 'evidence_not_passed'
      ? fail(
          'failure',
          'evidence_not_passed',
          '自动检查还没通过，这里不能直接签收。请点“看整份结果”，看清楚再决定',
        )
      : r
  })
  onCard('return', 'review', '_note', (form, id) => {
    const reason = formValue(form, '_note')?.trim() ?? ''
    return reason === ''
      ? fail('usage', 'invalid_arguments', '退回要写一句原因，它才知道改什么')
      : deps.delivery.returnTask(
          id,
          { submission_id: formValue(form, '_submission') ?? '', reason },
          WEB,
        )
  })
  onCard('handoff', 'handoff', '_to', (form, id) => {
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
  onCard('cancel', null, '', (_form, id) => deps.tasks.cancelTask(id, WEB))

  // ---------- 总入口 ----------

  /** 项目页"总入口"一节要的；第 7 块放进 `ProjectModel.entry`。 */
  const entryModel = async (ref: string, draft: EntryDraft | null = null): Promise<EntryModel> => {
    const [projects, setting, leftover, roles] = await Promise.all([
      deps.projects(),
      entry.setting(ref),
      entry.leftover(ref),
      deps.candidates(ref),
    ])
    return hideDeep({
      ref,
      project: projects.of(ref),
      setting,
      leftover,
      roles,
      deliverables: deps.deliverables(),
      draft,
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

  post('/projects/:id/entry', 'projects', async (c, form) => {
    const ref = await projectOf(c)
    if (ref === null) return noProject(c)
    const role = formValue(form, 'role') ?? ''
    const send_to = form.get('send_to') ?? []
    const deliverable = formValue(form, 'deliverable') ?? ''
    const paused = formValue(form, 'paused') === 'yes'
    const r =
      role === ''
        ? fail('usage', 'invalid_arguments', '请先选谁当总入口，这次没有保存')
        : await entry.save(ref, {
            role,
            can_send_to: send_to.length === 0 ? null : send_to,
            deliverable: deliverable === '' ? null : deliverable,
            paused,
          })
    if (r.ok) return c.redirect(`${projectHref(ref)}#entry`, 303)
    const draft = { role, send_to, deliverable, paused, message: explain(r.error) }
    return gate.page(c, <EntryPage model={await entryModel(ref, draft)} />, failStatus(r.error))
  })
  post('/projects/:id/entry/remove', 'projects', async (c) => {
    const ref = await projectOf(c)
    if (ref === null) return noProject(c)
    const r = await entry.save(ref, {
      role: null,
      can_send_to: null,
      deliverable: null,
      paused: false,
    })
    return r.ok
      ? c.redirect(`${projectHref(ref)}#entry`, 303)
      : message(c, failStatus(r.error), 'projects', '没有取消', r.error.code, explain(r.error))
  })

  return { entryModel }
}
