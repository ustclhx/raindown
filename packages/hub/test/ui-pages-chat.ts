import type { FillOptions, FormFields } from './browser-form.ts'
import { WS } from './delivery-fixtures.ts'
import type { UiEnv } from './ui-fixtures.ts'
import type { PageWorld, UiPage } from './ui-pages.ts'

/**
 * 对话几页的演示内容（add-conversation 第 7 块）：对话服务、总入口、任务都是真的，和看板、项目页在同一套环境里。
 * 各种少见的样子另在 `chat-pages.tsx` 用假服务摆；这里每条地址都用真服务出一遍。
 */

/** `demo-bot` 手里的凭据，见 `CONNECT_ROLES`。 */
const ENTRY = 41

/** 说几句、让总入口派出一张、另一个对话还在等回话。放在试一试做完以后：它一次只领一件。 */
export async function demoChats(u: UiEnv, roleCall: PageWorld['o']['roleCall']) {
  const say = async (text: string, to = 'demo-bot') => {
    await u.get('/ui/chats')
    const r = await u.post('/ui/chats', { workspace: WS, _to: `${WS}:${to}`, _text: text })
    const id = /\/ui\/chats\/(h-[0-9a-f]{16})/.exec(r.location ?? '')?.[1]
    if (id === undefined) throw new Error(`演示环境没有发出去：${r.status} ${r.html}`)
    return id
  }
  const answer = async (body: Record<string, unknown>) => {
    const got = await roleCall(ENTRY, 'POST', '/v1/tasks/claim-next', {})
    const { kind, id, claim_id } = got.body.data ?? {}
    if (kind !== 'entry') throw new Error(`演示环境没有领到对话：${got.text}`)
    const r = await roleCall(ENTRY, 'POST', `/v1/tasks/${id}/report`, {
      claim_id,
      idempotency_key: `demo-${id}`,
      ...body,
    })
    if (r.status >= 300) throw new Error(`演示环境没有回话：${r.text}`)
  }
  const sent = await say('把首页的标题改短一点，改好了告诉我')
  await answer({
    status: 'route',
    summary: '派给整理机器人',
    actions: [
      { op: 'dispatch', msgs: [1], to: 'bot2', title: '把首页的标题改到二十个字以内' },
      { op: 'reply', msgs: [1], text: '已经派给整理机器人，改好了你在这里能看到。' },
    ],
  })
  const answered = await say('上周的反馈里，大家最常提的是什么？')
  await answer({ status: 'reply', summary: '最常提的是打开慢，十二条里有七条。' })
  const waiting = await say('明天要发的公告准备好了吗？')
  const removed = await say('这一句不用了')
  return { sent, answered, waiting, removed }
}

type Row = [name: string, route: string, open: UiPage['open']]
type Path = (w: PageWorld) => string
const chat =
  (key: keyof PageWorld['ids']['chats'], rest = ''): Path =>
  (w) =>
    `/ui/chats/${w.ids.chats[key]}${rest}`
const get =
  (path: Path): UiPage['open'] =>
  async (w) => {
    const url = path(w)
    const { status, html } = await w.u.get(url)
    return { status, html, url }
  }
/** 从 `from` 那一页交一张表单；被拒的按原样返回，做成的返回跳过去的那一页。 */
const post =
  (from: Path, path: Path, fields: FormFields, o: FillOptions = {}): UiPage['open'] =>
  async (w) => {
    await w.u.get(from(w))
    const r = await w.u.post(path(w), fields, o)
    if (r.status !== 303) return { status: r.status, html: r.html, url: null }
    const next = await w.u.get((r.location ?? '').replace(/#.*$/, ''))
    return { status: next.status, html: next.html, url: null }
  }
/** 选几句的那一页要带着对话现在的版本。 */
const pick =
  (kind: 'task' | 'forward'): Path =>
  (w) => {
    const r = w.o.chat?.view(w.ids.chats.answered)
    return chat('answered', `/${kind}?n=1&seen=${r?.ok ? r.data.seen : ''}`)(w)
  }
const HAND = { handmade: true } as const
/** 那张表单已经不在、或没填：返回带说明的整页。 */
const refused = (path: Path, fields: FormFields = {}) => post(chat('sent'), path, fields, HAND)
const card = (action: string): Path => chat('sent', `/cards/t-none/${action}`)
const turn = (action: string): Path => chat('sent', `/turns/c-none/${action}`)
const project: Path = () => '/ui/projects/product-app'

export const REAL_CHAT_PAGES: Row[] = [
  ['real-chats', 'GET /ui/chats', get(() => '/ui/chats')],
  ['real-chat-sent', 'GET /ui/chats/:id', get(chat('sent'))],
  ['real-chat-answered', 'GET /ui/chats/:id', get(chat('answered'))],
  ['real-chat-waiting', 'GET /ui/chats/:id', get(chat('waiting'))],
  [
    'real-chats-new-rejected',
    'POST /ui/chats',
    post(
      () => '/ui/chats',
      () => '/ui/chats',
      { workspace: WS, _to: '', _text: '看一下' },
      HAND,
    ),
  ],
  [
    'real-chat-send-rejected',
    'POST /ui/chats/:id/messages',
    refused(chat('sent', '/messages'), { _to: '', _text: '再改一下' }),
  ],
  ['real-chat-pick-task', 'GET /ui/chats/:id/task', get(pick('task'))],
  ['real-chat-pick-forward', 'GET /ui/chats/:id/forward', get(pick('forward'))],
  [
    'real-chat-task-rejected',
    'POST /ui/chats/:id/task',
    refused(chat('answered', '/task'), { _msgs: '1', _to: '' }),
  ],
  [
    'real-chat-forward-rejected',
    'POST /ui/chats/:id/forward',
    refused(chat('answered', '/forward'), { _msgs: '1', _to: '' }),
  ],
  ...(['move', 'again', 'stop'] as const).map(
    (a): Row => [`real-chat-${a}-missing`, `POST /ui/chats/:id/turns/:turn/${a}`, refused(turn(a))],
  ),
  ...(['approval', 'notes', 'reply', 'accept', 'return', 'handoff', 'cancel'] as const).map(
    (a): Row => [`real-card-${a}-missing`, `POST /ui/chats/:id/cards/:task/${a}`, refused(card(a))],
  ),
  [
    'real-chat-removed',
    'POST /ui/chats/:id/remove',
    post(chat('removed'), chat('removed', '/remove'), {}),
  ],
]

export const REAL_ENTRY_PAGES: Row[] = [
  [
    'real-entry-rejected',
    'POST /ui/projects/:id/entry',
    post(project, () => '/ui/projects/product-app/entry', { role: '' }, HAND),
  ],
  [
    'real-entry-remove-rejected',
    'POST /ui/projects/:id/entry/remove',
    post(project, () => '/ui/projects/product-app/entry/remove', { version: 'old' }, HAND),
  ],
]
