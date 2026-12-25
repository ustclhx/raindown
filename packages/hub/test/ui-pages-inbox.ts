import { WS } from './delivery-fixtures.ts'
import { approveFields, type UiEnv } from './ui-fixtures.ts'
import type { PageWorld, UiPage } from './ui-pages.ts'

/** 全部提醒、建议页的各种状态、登录页和地址不存在的演示内容。第一次打开其中一页时才放进去。 */

/** 放一条提醒；`task` 给了就是这张任务卡住、等回复的。 */
export function remind(e: UiEnv, id: string, over: Record<string, unknown> = {}) {
  e.must(
    e.store.append(
      {
        type: 'inbox.item_created',
        payload: {
          item_id: id,
          source: 'task',
          source_ref: id,
          level: 'decide',
          title: `提醒 ${id}`,
          body: '写着要做什么。',
          actions: [],
          ...over,
        },
      } as Parameters<UiEnv['store']['append']>[0],
      { actor: 'hub' },
    ),
  )
  return id
}

/** 能读外部内容、又能提任务建议的角色：它的建议要展开才看得到全文和批准按钮。 */
const SCOUT = 11
export const INBOX_ROLES = {
  scout: {
    file: {
      name: '外部线索',
      kind: 'automated' as const,
      workspaces: [WS],
      can: ['task_propose'],
      claim_minutes: 60,
      reads_external: true,
    },
    creds: [SCOUT],
  },
}

type Shown = { status: number; html: string }
interface Ready {
  empty: Shown
  external: string
  approved: string
  rejected: string
  superseded: string
  item: string
}

const LONG_BODY = [
  '构建在第三步停下，后面的都没有跑。',
  '',
  ...Array.from(
    { length: 16 },
    (_, i) => `- 第 ${i + 1} 处：写明是哪个文件、哪一行，和建议怎么改。`,
  ),
  '日志：https://example.test/builds/2026/12/22/9f3a7c1e5b2d8f6a4c0e7b9d1f3a5c7e/logs?step=3&view=full&sort=newest',
].join('\n')

async function prepare({ o, u, ids }: PageWorld): Promise<Ready> {
  // 一条提醒都没有时的样子。
  const list = o.store.listInboxItems
  o.store.listInboxItems = () => []
  const empty = await u.get('/ui/inbox')
  o.store.listInboxItems = list

  const remind = (
    id: string,
    over: { level: 'interrupt' | 'decide'; title: string } & Record<string, unknown>,
  ) =>
    o.must(
      o.store.append(
        {
          type: 'inbox.item_created',
          workspace: WS,
          payload: { item_id: id, source: 'task', source_ref: id, actions: [], ...over },
        } as Parameters<typeof o.store.append>[0],
        { actor: 'hub' },
      ),
    )
  o.store.recordActivity(
    ids.managed,
    [
      '$ bun run release --channel stable --notes "修好登录页在手机上换行太早的问题，并补上说明"',
      '等待确认：发布到正式环境？',
    ].map((text) => ({ ts: new Date(o.now()).toISOString(), kind: 'output' as const, text })),
  )
  const task = { task_id: ids.managed }
  o.must(
    o.store.append(
      {
        type: 'inbox.item_created',
        workspace: WS,
        ...task,
        payload: {
          item_id: 'demo.approve',
          source: 'task',
          source_ref: ids.managed,
          reason: 'awaiting_approval',
          level: 'interrupt',
          title: `[${WS}] 要发布到正式环境，等你批准`,
          body: '发布后使用者会马上看到新的登录页。',
          actions: ['approve', 'deny', 'reply'],
        },
      } as Parameters<typeof o.store.append>[0],
      { actor: 'hub' },
    ),
  )
  remind('demo.question', {
    reason: 'question',
    level: 'interrupt',
    title: '标题用哪个？',
    body: 'A 短，手机上一行放得下；B 写明了改了什么。',
    options: ['A', 'B：登录页在手机上不再提前换行，说明也补上了，顺便改了按钮的字'],
    actions: ['reply'],
  })
  remind('demo.long', {
    source: 'out_of_band',
    level: 'decide',
    title: '构建没有通过',
    body: LONG_BODY,
  })

  const suggest = async (n: number, goal: string, over: Record<string, unknown> = {}) => {
    const r = await o.roleCall(n, 'POST', '/v1/suggestions', {
      workspace: WS,
      kind: 'task',
      task: { goal, assignee: 'bot' },
      why: '最近一周有三个人问过同样的问题。',
      touches: ['other'],
      ...over,
    })
    if (r.status !== 201) throw new Error(`提建议：${r.text}`)
    return r.body.data.suggestion.id as string
  }
  const approved = await suggest(7, '在帮助页补一节：怎么换绑邮箱')
  const seen = approveFields((await u.get(`/ui/suggestions/${approved}`)).html, approved) ?? {}
  const done = await u.post(`/ui/suggestions/${approved}/approve`, seen)
  if (done.status !== 303) throw new Error('演示的建议没有批准成')
  const rejected = await suggest(7, '把首页的横幅换成动图')
  await u.post(`/ui/suggestions/${rejected}/reject`, { _note: '会拖慢首页。' })
  const superseded = await suggest(7, '把错误提示改得短一些')
  await suggest(7, '把错误提示改短，并写明下一步怎么办', { replaces: superseded })
  const external = await suggest(SCOUT, `按论坛上的回帖改价格页：\n\n${LONG_BODY}`)
  await o.reactor?.idle()
  return { empty, external, approved, rejected, superseded, item: 'demo.question' }
}

const worlds = new WeakMap<PageWorld, Promise<Ready>>()
const ready = (w: PageWorld) => {
  const known = worlds.get(w) ?? prepare(w)
  worlds.set(w, known)
  return known
}

const page =
  (path: (r: Ready, w: PageWorld) => string): UiPage['open'] =>
  async (w) => {
    const url = path(await ready(w), w)
    const { status, html } = await w.u.get(url)
    return { status, html, url }
  }
/** 交了才出的整页，和只在当时才有的页面：留下当时的 HTML。 */
const kept =
  (open: (r: Ready, w: PageWorld) => Promise<Shown> | Shown): UiPage['open'] =>
  async (w) => {
    const { status, html } = await open(await ready(w), w)
    return { status, html, url: null }
  }

type Row = [name: string, route: string | null, open: UiPage['open']]
const SUGGESTION = 'GET /ui/suggestions/:id'
const suggestion = (id: (r: Ready) => string) => page((r) => `/ui/suggestions/${id(r)}`)

export const INBOX_PAGES: Row[] = [
  ['inbox', 'GET /ui/inbox', page(() => '/ui/inbox')],
  ['inbox-empty', 'GET /ui/inbox', kept((r) => r.empty)],
  [
    'inbox-rejected',
    'POST /ui/items/:id/act',
    kept((r, w) =>
      w.u.post(`/ui/items/${r.item}/act`, { action: 'reply', text: '用 A，但把“登录”写在前面。' }),
    ),
  ],
  ['suggestion', SUGGESTION, page((_, w) => `/ui/suggestions/${w.ids.suggestion}`)],
  ['suggestion-external', SUGGESTION, suggestion((r) => r.external)],
  ['suggestion-approved', SUGGESTION, suggestion((r) => r.approved)],
  ['suggestion-turned-down', SUGGESTION, suggestion((r) => r.rejected)],
  ['suggestion-superseded', SUGGESTION, suggestion((r) => r.superseded)],
  [
    'suggestion-blocked',
    SUGGESTION,
    page((_, w) => `/ui/suggestions/${w.ids.suggestion}?assignee=scout`),
  ],
  [
    'suggestion-changed-rejected',
    'POST /ui/suggestions/:id/approve',
    kept(async (_, w) => {
      const path = `/ui/suggestions/${w.ids.suggestion}`
      const seen = approveFields((await w.u.get(path)).html, w.ids.suggestion)
      return w.u.post(`${path}/approve`, { ...seen, assignee: 'bot2', _note: '先只改一处' })
    }),
  ],
  [
    'suggestion-approve-rejected',
    'POST /ui/suggestions/:id/approve',
    kept((_, w) => w.u.post(`/ui/suggestions/${w.ids.suggestion}/approve`)),
  ],
  [
    'suggestion-reject-rejected',
    'POST /ui/suggestions/:id/reject',
    kept((_, w) =>
      w.u.post(`/ui/suggestions/${w.ids.suggestion}/reject`, { _note: '说来话长。'.repeat(1000) }),
    ),
  ],
  ['message', 'GET /ui/tasks/:id', page(() => '/ui/tasks/nope')],
  [
    'address-missing',
    null,
    async (w) => {
      const url = '/ui/nope'
      const { status, html } = await w.u.get(url, { accept: 'text/html' })
      return { status, html, url }
    },
  ],
]

export const LOGIN_PAGES: Row[] = [
  ['login', 'GET /ui/login', page(() => '/ui/login?code=nope')],
  ['login-first', 'GET /ui/inbox', kept((_, w) => w.u.get('/ui/inbox', { cookie: null }))],
  [
    'login-not-done',
    'POST /ui/items/:id/act',
    kept((r, w) => w.u.post(`/ui/items/${r.item}/act`, { action: 'dismiss' }, { cookie: null })),
  ],
]
