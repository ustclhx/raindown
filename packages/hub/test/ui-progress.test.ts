import { afterEach, describe, expect, test } from 'bun:test'
import {
  PROGRESS_FAILURES,
  type ProgressEntry,
  type ProgressSourceStatus,
  type ProgressView,
  progressFailureText,
} from '@raindown/core'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { mainOf } from './shell-html.ts'
import {
  boardCards,
  boardItem,
  cardHtml,
  LAYOUTS,
  linksIn,
  type UiEnv,
  uiEnv,
} from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** bot 平台上的事在看板与任务页上（add-platform-progress 第 3 节，design D5–D7）。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const source = (o: Partial<ProgressSourceStatus> = {}): ProgressSourceStatus => ({
  id: 'demo-bot',
  name: '示例机器人',
  platform: '示例平台',
  last_success_at: '2026-12-20T02:00:00.000Z',
  problem: null,
  failing_since: null,
  ...o,
})
const entry = (id: string, o: Partial<ProgressEntry> = {}): ProgressEntry => ({
  id,
  title: `平台上的事 ${id}`,
  state: 'doing',
  updated_at: '2026-12-20T01:00:00.000Z',
  waiting_for: null,
  question: null,
  note: null,
  place: null,
  number: null,
  links: [],
  platform: '示例平台',
  bots: [{ id: 'demo-bot', name: '示例机器人' }],
  closed_at: o.state === 'done' || o.state === 'cancelled' ? '2026-12-20T01:30:00.000Z' : null,
  task_id: null,
  ...o,
})
const viewOf = (items: ProgressEntry[], o: Partial<ProgressView> = {}): ProgressView => ({
  bots: [source()],
  registrations_unreadable: false,
  items,
  not_shown: { needs_owner: 0, open: 0, closed: 0 },
  ...o,
})

/** 假的读取口：`task` 只给关联这张的，和真的一样。 */
async function setup() {
  let view = viewOf([])
  const e = await uiEnv({
    ui: () => ({
      progress: {
        view: async ({ task } = {}) => ({
          ...view,
          items: view.items.filter((i) => task === undefined || i.task_id === task),
        }),
      },
    }),
  })
  envs.push(e)
  return Object.assign(e, {
    set: (v: ProgressView) => {
      view = v
    },
  })
}
const board = async (e: UiEnv, layout: string, workspace?: string, item?: string) => {
  const page = await e.get(
    `/ui/board?layout=${layout}${workspace ? `&workspace=${encodeURIComponent(workspace)}` : ''}${item ? `&item=${item}` : ''}`,
  )
  expect(page.status).toBe(200)
  expect(webWordingProblems(page.html)).toEqual([])
  return page.html
}
/** 单独成行的平台事项：编号与所在分组，按页面顺序。 */
const rows = (html: string) =>
  [
    ...html.matchAll(
      /<(?:article|li) class="[^"]*" data-progress-id="([^"]+)" data-column="([^"]+)"/g,
    ),
  ].map((m) => `${m[1]}:${m[2]}`)
const rowHtml = (html: string, id: string) => {
  const row = boardItem(html, `data-progress-id="${id}"`)
  expect(row).not.toBe('')
  return row
}
/** 每一组页头显示的数，同名的组（按项目排列）相加；没写数的当 0，和 `data-count` 必须一致。 */
const counts = (html: string) => {
  const out: Record<string, number> = {}
  for (const part of html.split(/(?=data-group=")/).slice(1)) {
    const [, group, count] = /^data-group="([^"]+)" data-count="(\d+)"/.exec(part) ?? []
    const shown = /<\/h[23]><span class="[^"]*\btabular-nums\b[^"]*">(\d+)<\/span>/.exec(part)?.[1]
    expect([group, shown ?? '0']).toEqual([group, count as string])
    expect(shown).not.toBe('0')
    out[group as string] = (out[group as string] ?? 0) + Number(shown ?? 0)
  }
  return out
}

describe.each(LAYOUTS)('平台上的事（%s 排列）', (layout) => {
  test('按状态进四组，计数与标题跟着变；写明哪个 bot、去哪处理，没有签收和退回', async () => {
    const e = await setup()
    await e.create()
    e.set(
      viewOf([
        entry('ask', {
          state: 'needs_owner',
          question: '用哪一版？',
          place: '日常频道',
          number: '#12',
        }),
        entry('run', { waiting_for: '数据组' }),
        entry('next', { state: 'todo' }),
        entry('ok', { state: 'done' }),
        entry('off', { state: 'cancelled' }),
      ]),
    )
    const html = await board(e, layout)
    expect(rows(html).sort()).toEqual([
      'ask:waiting_you',
      'next:todo',
      'off:done',
      'ok:done',
      'run:doing',
    ])
    expect(counts(html)).toEqual({ waiting_you: 1, todo: 2, doing: 1, done: 2 })
    expect(html).toContain('<title>(1) 看板')
    const ask = visibleText(rowHtml(html, 'ask'))
    for (const words of ['示例机器人', '用哪一版？', '去 示例平台 处理（日常频道 · #12）']) {
      expect(ask).toContain(words)
    }
    expect(visibleText(rowHtml(html, 'run'))).toContain('在等：数据组')
    expect(visibleText(rowHtml(html, 'run'))).toContain('示例平台')
    expect(visibleText(rowHtml(html, 'off'))).toContain('已取消')
    expect(visibleText(rowHtml(html, 'ok'))).not.toContain('已取消')
    for (const id of ['ask', 'run', 'next', 'ok', 'off']) {
      // 没有签收和退回；点了只在看板的清单里看全文。
      expect(rowHtml(html, id)).not.toMatch(/<button|<form/)
      const to = `/ui/board?layout=list&item=${id}`
      const links = linksIn(rowHtml(html, id))
      expect(links[0]).toEqual([to, `平台上的事 ${id}`])
      expect(links.slice(1)).toEqual(id === 'ask' && layout !== 'list' ? [[to, '去看']] : [])
    }
  })

  test('关联的卡片显示出来时收进卡片；被项目筛掉时单独一行', async () => {
    const e = await setup()
    const task = await e.create()
    e.set(viewOf([entry('linked', { task_id: task.id, note: '写到第三节' })]))
    const html = await board(e, layout)
    expect(rows(html)).toEqual([])
    const card = cardHtml(html, task.id)
    expect(card).toContain('data-linked-progress="linked"')
    expect(visibleText(card)).toContain('写到第三节')
    // 只是有进展：分组仍以 Raindown 的状态为准。
    expect(boardCards(html)).toEqual([{ id: task.id, column: 'todo', workspace: WS }])
    const filtered = await board(e, layout, OTHER_WS)
    expect(boardCards(filtered)).toEqual([])
    expect(rows(filtered)).toEqual(['linked:doing'])
  })

  test('平台上在等本人：关联的卡片也进"等你"，写明平台上在问，不给去不了的按钮', async () => {
    const e = await setup()
    const task = await e.create()
    const { task: review } = await e.verifying()
    e.set(
      viewOf([
        entry('q1', { state: 'needs_owner', question: '要不要发？', task_id: task.id }),
        entry('q2', { state: 'needs_owner', task_id: review.id }),
      ]),
    )
    const html = await board(e, layout)
    expect(rows(html)).toEqual([])
    expect(boardCards(html).map((c) => c.column)).toEqual(['waiting_you', 'waiting_you'])
    expect(html).toContain('<title>(2) 看板')
    const card = cardHtml(html, task.id)
    expect(visibleText(card)).toContain('示例机器人 在 示例平台 等你回答：')
    expect(visibleText(card)).toContain('要不要发？')
    expect(card).not.toContain('#actions')
    // Raindown 这边本来就在等验收的，按钮照旧。
    if (layout !== 'list')
      expect(linksIn(cardHtml(html, review.id)).map(([href]) => href)).toEqual(
        Array(2).fill(`/ui/tasks/${review.id}#actions`),
      )
    else expect(await board(e, layout, undefined, review.id)).toContain('data-form="sign-off"')
    expect(e.store.getTask(task.id)?.status).toBe('queued')
  })

  test('没有任务、只有平台上的事：不写"还没有任务"，都没有时照旧写', async () => {
    const e = await setup()
    e.set(viewOf([entry('run')]))
    expect(await board(e, layout)).not.toContain('data-board-empty')
    e.set(viewOf([]))
    expect(await board(e, layout)).toContain('还没有任务')
  })

  test('有来源没读到：全空和另有本地任务时，都只说已读到的内容里没有', async () => {
    const e = await setup()
    const problem = { reason: 'command_failed', command: 'open' } as const
    const unknown: Partial<ProgressView>[] = [
      { bots: [], registrations_unreadable: true },
      { bots: [source({ problem })] },
      { bots: [source({ last_success_at: null, problem })] },
      { bots: [source({ last_success_at: null })] },
    ]
    const notes = (html: string) =>
      [
        ...html.matchAll(/<p [^>]*data-empty-note="">([\s\S]*?)<\/p>/g),
        ...html.matchAll(/data-board-empty=""[^>]*><p [^>]*>([\s\S]*?)<\/p>/g),
      ].map((m) => visibleText(m[1] as string).trim())
    for (const o of unknown) {
      e.set(viewOf([], o))
      const empty = notes(await board(e, layout))
      expect(empty).toEqual(['已读到的内容里，还没有任务'])
      expect(notes(await board(e, layout, WS))).toEqual(['已读到的内容里，这个项目下还没有任务'])
    }
    await e.create()
    for (const o of unknown) {
      e.set(viewOf([], o))
      const local = notes(await board(e, layout))
      // 按项目排列的空格子只写"没有"，读没读全看最上面的提示。
      expect(local.sort()).toEqual(
        layout === 'projects'
          ? ['没有', '没有', '没有']
          : ['已读到的内容里没有任务', '已读到的内容里没有任务', '已读到的内容里没有待处理事项'],
      )
    }
    if (layout === 'list') {
      // 右边一栏同样不说成没有了。
      const side = async (item?: string) => {
        const html = await board(e, layout, undefined, item)
        return visibleText(html.slice(html.indexOf('data-pane-side')))
      }
      expect(await side()).toContain('已读到的内容里没有等你的')
      expect(await side('not-read')).toContain('已读到的内容里没有这一条')
      expect(await side('not-read')).not.toContain('已经不在看板上了')
    }
    // 都读到了：照原来的说法。
    e.set(viewOf([]))
    expect(notes(await board(e, layout)).sort()).toEqual(
      layout === 'projects' ? ['没有', '没有', '没有'] : ['没有任务', '没有任务', '没有待处理事项'],
    )
  })

  test('同一张卡关联几件事：没有问题的写标题，有等待对象的列出来', async () => {
    const e = await setup()
    const { id: task_id } = await e.create()
    e.set(
      viewOf([
        entry('a', { state: 'needs_owner', title: '定封面', waiting_for: '设计组', task_id }),
        entry('b', { state: 'needs_owner', title: '定标题', task_id }),
        entry('c', { state: 'needs_owner', title: '有问题的', question: '选哪个？', task_id }),
        entry('d', { title: '排版', waiting_for: '数据组', task_id }),
        entry('f', { state: 'done', title: '校对', waiting_for: '不再等', task_id }),
      ]),
    )
    const card = visibleText(cardHtml(await board(e, layout), task_id))
    for (const words of [
      '等你处理：定封面',
      '在等：设计组',
      '等你处理：定标题',
      '等你回答：',
      '选哪个？',
      '进行中，排版',
      '在等：数据组',
      '已完成，校对',
    ]) {
      expect(card).toContain(words)
    }
    expect(card).not.toContain('有问题的')
    expect(card).not.toContain('不再等')
  })

  test('读不到：写明哪个 bot、最后一次读到的时间、要做什么，上一份照常显示', async () => {
    const e = await setup()
    e.set(
      viewOf([entry('old')], {
        bots: [
          source({
            problem: { reason: 'command_failed', command: 'open' },
            failing_since: '2026-12-20T03:00:00.000Z',
          }),
          source({
            id: 'new-bot',
            name: '另一个',
            last_success_at: null,
            problem: { reason: 'command_not_started', command: 'open' },
            failing_since: '2026-12-20T03:00:00.000Z',
          }),
          source({ id: 'fresh-bot', name: '刚登记的', last_success_at: null }),
          source({ id: 'fine-bot', name: '好的' }),
          source({ id: 'bad-file', name: '写坏的', problem: { reason: 'registration_invalid' } }),
          source({
            id: 'never-ok',
            name: 'never-ok',
            platform: null,
            last_success_at: null,
            problem: { reason: 'registration_invalid' },
          }),
        ],
      }),
    )
    const html = await board(e, layout)
    expect(rows(html)).toEqual(['old:doing'])
    const notice = (id: string) => {
      const at = html.indexOf(`data-progress-unread="${id}"`)
      return at < 0
        ? null
        : visibleText(html.slice(html.indexOf('>', at) + 1, html.indexOf('</p>', at)))
    }
    // 几个 bot 合成一条，外面只有一行；各自的原因点开看。
    expect(html.split('data-progress-notice=""')).toHaveLength(2)
    expect(
      visibleText(
        /<summary[\s\S]*?<\/summary>/.exec(
          html.slice(html.indexOf('data-progress-notice=""')),
        )?.[0] ?? '',
      ),
    ).toMatch(
      /^\s*没读到 示例机器人、另一个 等 5 个 bot 的最新进度，显示的是\s+上次读到\s+的情况\s*$/,
    )
    expect(notice('demo-bot')).toMatch(/示例机器人 在 示例平台 上：\s*显示的是\s+2026-12-20/)
    expect(notice('demo-bot')).not.toMatch(/open|recent|items|fields/)
    expect(notice('demo-bot')).toContain('请看看平台开着没有')
    expect(notice('new-bot')).toMatch(/另一个 在 示例平台 上：\s*还没有读到过/)
    expect(notice('new-bot')).toContain('有没有事在等你')
    expect(notice('fresh-bot')).toMatch(/还没有读到过.*一两分钟内/)
    expect(notice('bad-file')).toContain('设置文件读不出来')
    expect(notice('never-ok')).toMatch(/never-ok 在平台上：\s*还没有读到过.*设置文件读不出来/)
    expect(notice('fine-bot')).toBeNull()
    // 提示在最前面。
    expect(html.indexOf('data-progress-notices')).toBeLessThan(html.indexOf('data-group='))
  })

  test('只有一个没读到：外面写明哪个 bot、哪个平台、什么时候的情况；刚登记的只说等一两分钟', async () => {
    const e = await setup()
    const failing = source({ problem: { reason: 'items_missing', command: 'open_next' } })
    e.set(viewOf([entry('old')], { bots: [failing] }))
    const html = await board(e, layout)
    const at = html.indexOf('data-progress-notice=""')
    const [outside, inside] = html.slice(at, html.indexOf('</details>', at)).split('</summary>')
    expect(visibleText(outside as string)).toMatch(
      /没读到 示例机器人 在 示例平台 上的最新进度，显示的是\s+2026-12-20 \d\d:00\s+的情况/,
    )
    expect(visibleText(inside as string)).toContain('请重新登记一次它的平台进度')
    expect(visibleText(inside as string)).not.toMatch(/open|items/)
    e.set(viewOf([], { bots: [source({ last_success_at: null })] }))
    const fresh = await board(e, layout)
    expect(visibleText(fresh)).toContain(
      '还没有读到过 示例机器人 在 示例平台 上的事，通常一两分钟内会读到',
    )
    expect(fresh).not.toContain('data-progress-notice=""')
  })

  test('关联着别的项目的任务：筛选后单独显示，跟着链接打开能看全文、筛选还在', async () => {
    const e = await setup()
    const task = await e.create()
    e.set(
      viewOf([entry('far', { state: 'needs_owner', question: '发哪一版？', task_id: task.id })]),
    )
    const html = await board(e, layout, OTHER_WS)
    const links = linksIn(rowHtml(html, 'far')).map(([href]) => href)
    const to = `/ui/board?layout=list&workspace=${encodeURIComponent(OTHER_WS)}&item=far`
    expect(links).toEqual(layout === 'list' ? [to] : [to, to])
    const opened = (await e.get(links[0] as string)).html
    const side = visibleText(opened.slice(opened.indexOf('data-pane-side')))
    expect(side).toContain('发哪一版？')
    expect(side).not.toContain('已经不在看板上了')
  })

  test('放登记的文件夹读不了：不当成没有配置，写明不知道有没有事在等', async () => {
    const e = await setup()
    e.set(viewOf([], { bots: [], registrations_unreadable: true }))
    expect(visibleText(await board(e, layout))).toContain('不知道登记了哪些 bot')
    // 手里还有上一份的照常写明时间，不再逐个说设置文件写错。
    e.set(
      viewOf([entry('old')], {
        bots: [source({ problem: { reason: 'registration_invalid' } })],
        registrations_unreadable: true,
      }),
    )
    const html = await board(e, layout)
    expect(rows(html)).toEqual(['old:doing'])
    expect(visibleText(html)).toContain('2026-12-20')
    expect(html).not.toContain('看哪里写错了')
  })

  test('没有显示的写明还有几条；单独的已结束事项最多 50 条，其余计入', async () => {
    const e = await setup()
    const done = Array.from({ length: 53 }, (_, i) =>
      entry(`d${i}`, { state: 'done', closed_at: new Date(1_750_000_000_000 + i).toISOString() }),
    )
    e.set(viewOf(done, { not_shown: { needs_owner: 2, open: 4, closed: 10 } }))
    const html = await board(e, layout)
    expect(rows(html)).toHaveLength(50)
    expect(rows(html)[0]).toBe('d52:done')
    expect(visibleText(html)).toContain('2 件在等你的、4 件没做完的、13 件最近结束的，请到平台上看')
  })
})

test('手机上打开清单里的一条：左边收起，右边最上面仍有没读到的提示', async () => {
  const e = await setup()
  const bots = [source({ problem: { reason: 'timeout', command: 'open' } })]
  e.set(viewOf([entry('old')], { bots }))
  const html = await board(e, 'list', undefined, 'old')
  const side = html.slice(html.indexOf('data-pane-side'))
  expect(side.indexOf('data-progress-notice=""')).toBeGreaterThan(-1)
  expect(side.indexOf('data-progress-notice=""')).toBeLessThan(side.indexOf('平台上的事 old'))
  expect(visibleText(side)).toMatch(/显示的是\s+2026-12-20/)
  // 宽屏左边已经有，右边这条不显示。
  expect(side.slice(0, side.indexOf('data-progress-notice=""'))).toContain('lg:hidden')
  // 没有点名打开某一条时，窄屏看的是左边，右边不放。
  const list = await board(e, 'list')
  expect(list.slice(list.indexOf('data-pane-side'))).not.toContain('data-progress-notice=""')
})

test('按项目排列：平台上没有事在等本人就排在项目后面，有就排最前', async () => {
  const e = await setup()
  await e.verifying()
  const order = (html: string) =>
    [...html.matchAll(/<section class="[^"]*" data-(project|progress-row)=/g)].map((m) => m[1])
  e.set(viewOf([entry('a', { state: 'doing' })]))
  expect(order(await board(e, 'projects'))).toEqual(['project', 'progress-row'])
  e.set(viewOf([entry('a', { state: 'needs_owner' })]))
  expect(order(await board(e, 'projects'))).toEqual(['progress-row', 'project'])
})

test('"完成"先列 10 件，其余收起来；页头仍写全部件数，已经结束的不带进展说明', async () => {
  const e = await setup()
  const done = (n: number) =>
    Array.from({ length: n }, (_, i) => entry(`d${i}`, { state: 'done', note: '做到哪了' }))
  e.set(viewOf(done(10)))
  expect(await board(e, 'columns')).not.toContain('data-more-done')
  e.set(viewOf(done(12)))
  const html = await board(e, 'columns')
  expect(counts(html).done).toBe(12)
  expect(rows(html.slice(0, html.indexOf('data-more-done')))).toHaveLength(10)
  expect(visibleText(html)).toContain('再看 2 件')
  expect(html).not.toContain('做到哪了')
})

test('没有登记平台进度：看板与任务页和没有这个功能时逐字相同', async () => {
  const now = Date.parse('2026-12-20T05:00:00.000Z')
  const e = await setup()
  const { task } = await e.verifying()
  const plain = await uiEnv({ base: e.e, ui: () => ({ now: () => now }) })
  const empty = await uiEnv({
    base: e.e,
    ui: () => ({
      now: () => now,
      progress: { view: async () => viewOf([], { bots: [] }) },
    }),
  })
  // 每次渲染新生成的幂等键不比。
  const stable = (html: string) => html.replace(/name="_key" value="[^"]*"/g, '')
  for (const path of [...LAYOUTS.map((l) => `/ui/board?layout=${l}`), `/ui/tasks/${task.id}`]) {
    expect(stable((await empty.get(path)).html)).toBe(stable((await plain.get(path)).html))
  }
})

test('超出完成列 50 张、试单：关联的平台事项单独显示', async () => {
  const e = await setup()
  const user = { actor: 'user', caller: { kind: 'user' as const } }
  const make = async () => {
    const made = must(await e.delivery.createTask({ goal: '一件小事', workspace: WS }, user))
    if (!('task' in made)) throw new Error('该建成一张任务')
    return made.task
  }
  const first = await make()
  must(e.tasks.cancelTask(first.id, user))
  for (let i = 0; i < 50; i++) must(e.tasks.cancelTask((await make()).id, user))
  e.set(viewOf([entry('q', { state: 'needs_owner', task_id: first.id })]))
  const html = await board(e, 'list')
  expect(boardCards(html).map((c) => c.id)).not.toContain(first.id)
  expect(rows(html)).toEqual(['q:waiting_you'])
})

test('平台来的文字当普通文字；只有 http、https 做成链接', async () => {
  const e = await setup()
  const task = await e.create()
  const evil = '<img src=x onerror=alert(1)>'
  const links = [
    'https://example.test/a',
    'http://example.test/b',
    'javascript:alert(1)',
    ' data:text/html,x',
    '//example.test/c',
    '见附件',
  ]
  const item = {
    state: 'needs_owner' as const,
    title: evil,
    question: evil,
    note: evil,
    waiting_for: evil,
    place: evil,
    number: evil,
    platform: evil,
    bots: [{ id: 'demo-bot', name: evil }],
    links,
  }
  const bots = [
    source({
      name: evil,
      platform: evil,
      problem: {
        reason: 'status_unknown',
        command: 'open',
        field: 'status',
        item: 1,
        status: evil,
      },
    }),
  ]
  e.set(viewOf([entry('alone', item), entry('linked', { ...item, task_id: task.id })], { bots }))
  const pages = [
    await board(e, 'list', undefined, 'alone'),
    (await e.get(`/ui/tasks/${task.id}`)).html,
  ]
  for (const html of pages) {
    expect(mainOf(html)).not.toContain('<img')
    expect(html).toContain('&lt;img')
    const hrefs = [...html.matchAll(/<a href="([^"]*)" target="_blank"/g)].map((m) => m[1])
    expect([...new Set(hrefs)]).toEqual(['https://example.test/a', 'http://example.test/b'])
    expect(html).not.toMatch(/href="\s*(?:javascript|data):/)
    expect(visibleText(html)).toContain('见附件')
  }
})

test('任务页列出关联的平台事项；来源没读成时写明是什么时候读到的；没关联的没有这一节', async () => {
  const e = await setup()
  const task = await e.create()
  const other = await e.create()
  e.set(
    viewOf([
      entry('a', { task_id: task.id, state: 'needs_owner', question: '选哪个？', number: '#7' }),
      entry('b', { task_id: task.id, state: 'cancelled' }),
      entry('c'),
    ]),
  )
  const page = async (id: string) => (await e.get(`/ui/tasks/${id}`)).html
  const html = await page(task.id)
  expect(webWordingProblems(html)).toEqual([])
  const text = visibleText(html.slice(html.indexOf('data-section="platform-progress"')))
  for (const words of ['平台上的进展', '选哪个？', '去 示例平台 处理（#7）', '已取消']) {
    expect(text).toContain(words)
  }
  expect(html).not.toContain('平台上的事 c')
  expect(html).not.toContain('data-progress-unread')
  expect(await page(other.id)).not.toContain('platform-progress')
  e.set(
    viewOf([entry('a', { task_id: task.id })], {
      bots: [source({ problem: { reason: 'timeout', command: 'open' } })],
    }),
  )
  expect(visibleText(await page(task.id))).toMatch(
    /没读到 示例机器人 的最新进度\s*，下面是.*2026-12-20/,
  )
})

test('没登录：看不到平台上的任何文字', async () => {
  const e = await setup()
  e.set(viewOf([entry('a', { title: '只有本人能看的标题' })]))
  for (const layout of LAYOUTS) {
    const page = await e.get(`/ui/board?layout=${layout}`, { cookie: null })
    expect(page.status).toBe(401)
    expect(page.html).not.toContain('只有本人能看的标题')
    expect(page.html).not.toContain('示例机器人')
  }
})

test('每种没读成的原因都能给网页用', () => {
  for (const reason of PROGRESS_FAILURES) {
    const text = progressFailureText({
      reason,
      command: 'open_next',
      field: 'updated_at',
      item: 2,
      status: 'x',
    })
    expect([reason, webWordingProblems(`<p>${text}</p>`)]).toEqual([reason, []])
  }
})
