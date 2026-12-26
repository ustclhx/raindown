import { afterEach, describe, expect, test } from 'bun:test'
import { TRIAL_DELIVERABLE, trialDecoyContract, trialMainContract } from '@raindown/core'
import type { EventInput } from '../src/index.ts'
import { deliveryQuestion, OTHER_WS, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { currentOf, extraScripts, navOf, tabsOf } from './shell-html.ts'
import { boardCards, cardHtml, LAYOUTS, linksIn, type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 看板（add-delivery-tasks 第 7B 节；task-board-web "看板""看板的排列""未登录访问看板"）。
 * 看板的各场景在三种排列下各跑一遍，用同一组断言。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await uiEnv()
  envs.push(e)
  return e
}

const board = (e: UiEnv, layout: string, workspace?: string) =>
  e.get(
    `/ui/board?layout=${layout}${workspace ? `&workspace=${encodeURIComponent(workspace)}` : ''}`,
  )

describe.each(LAYOUTS)('看板（%s 排列）', (layout) => {
  test('刚建的交付任务：出现在待领列并链接到任务页，按另一个项目筛选时不出现', async () => {
    const e = await setup()
    const task = await e.create()
    const page = await board(e, layout)
    expect(page.status).toBe(200)
    expect(page.html).toContain(`data-layout="${layout}"`)
    expect(boardCards(page.html)).toEqual([{ id: task.id, column: 'todo', workspace: WS }])
    // 清单里点一条在右边打开，任务页的链接在右边。
    const inList = `/ui/board?layout=list&item=${task.id}`
    expect(linksIn(cardHtml(page.html, task.id))).toEqual([
      [layout === 'list' ? inList : `/ui/tasks/${task.id}`, task.contract.goal],
    ])
    if (layout === 'list') {
      const side = pane((await e.get(inList)).html).html
      expect(linksIn(side)).toContainEqual([`/ui/tasks/${task.id}`, '打开任务'])
    }
    expect(cardHtml(page.html, task.id)).toContain('没指定')
    expect(boardCards((await board(e, layout, WS)).html).map((c) => c.id)).toEqual([task.id])
    expect(boardCards((await board(e, layout, OTHER_WS)).html)).toEqual([])
  })

  test('等待验收：卡片在等你列，写明要你看结果', async () => {
    const e = await setup()
    const { task } = await e.verifying()
    const page = await board(e, layout)
    expect(boardCards(page.html)).toEqual([{ id: task.id, column: 'waiting_you', workspace: WS }])
    expect(cardHtml(page.html, task.id)).toContain('看结果')
  })

  test('进行中显示领取人，不显示节点或执行器', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    const page = await board(e, layout)
    expect(boardCards(page.html)).toEqual([{ id: task.id, column: 'doing', workspace: WS }])
    const html = cardHtml(page.html, task.id)
    expect(html).toContain('>你本人<')
    expect(html).not.toContain('节点')
    expect(html).not.toContain('fake')
  })

  test('完成列取最近结束的 50 张，项目筛选先于截断', async () => {
    const e = await setup()
    const user = { actor: 'user', caller: { kind: 'user' as const } }
    const make = async (workspace: string) =>
      must(await e.delivery.createTask({ goal: '一件小事', workspace }, user)).task
    const cancel = (id: string) => must(e.tasks.cancelTask(id, user))
    // 很早建、最后才完成的一张。
    const early = await make(WS)
    const earlyClaim = must(e.delivery.claimTask(early.id, {}, user)).claim.claim_id
    for (let i = 0; i < 58; i++) cancel((await make(WS)).id)
    const failed = await make(WS)
    const failedClaim = must(e.delivery.claimTask(failed.id, {}, user)).claim.claim_id
    // 另一个项目的 55 张比上面的都结束得晚：先截再筛会让 WS 只剩几张。
    for (let i = 0; i < 55; i++) cancel((await make(OTHER_WS)).id)
    must(
      await e.delivery.report(
        failed.id,
        { claim_id: failedClaim, status: 'failed', summary: '做不下去', reason: '缺权限' },
        user,
      ),
    )
    const cancelled = await make(WS)
    cancel(cancelled.id)
    // 普通任务交齐就自动完成，此刻才结束。
    must(
      await e.delivery.report(
        early.id,
        {
          claim_id: earlyClaim,
          status: 'ready',
          summary: '好了',
          fields: { output: '见文档' },
        },
        user,
      ),
    )

    const ws = boardCards((await board(e, layout, WS)).html).filter((c) => c.column === 'done')
    expect(ws).toHaveLength(50)
    expect(ws.every((c) => c.workspace === WS)).toBe(true)
    expect(ws[0]?.id).toBe(early.id)
    expect(ws.map((c) => c.id)).toContain(failed.id)
    expect(ws.map((c) => c.id)).toContain(cancelled.id)
    expect(e.store.getTask(failed.id)?.status).toBe('failed')

    const other = boardCards((await board(e, layout, OTHER_WS)).html).filter(
      (c) => c.column === 'done',
    )
    expect(other).toHaveLength(50)
    expect(other.every((c) => c.workspace === OTHER_WS)).toBe(true)

    const all = boardCards((await board(e, layout)).html).filter((c) => c.column === 'done')
    expect(all).toHaveLength(50)
    if (layout !== 'projects') expect(all[0]?.id).toBe(early.id)
  })

  test('未登录访问看板与任务页：提示登录，不显示任何任务内容', async () => {
    const e = await setup()
    const task = await e.create({ goal: '只有登录后才能看见的目标' })
    for (const path of [`/ui/board?layout=${layout}`, `/ui/tasks/${task.id}`]) {
      for (const cookie of [null, `raindown_ui_session=${'A'.repeat(43)}`]) {
        const page = await e.get(path, { cookie })
        expect(page.status).toBe(401)
        expect(page.html).toContain('raindown ui')
        expect(page.html).not.toContain('只有登录后才能看见的目标')
        expect(page.html).not.toContain(task.id)
      }
    }
  })
})

/** 同一批任务：等你、待领、进行中、完成各至少一张，分在两个项目里。 */
async function mixed(e: UiEnv) {
  const todo = await e.create()
  const doing = await e.create({ workspace: OTHER_WS })
  await e.claim(doing.id)
  const waiting = (await e.verifying()).task
  const finished = await e.create({ workspace: OTHER_WS })
  must(e.tasks.cancelTask(finished.id, { actor: 'user', caller: { kind: 'user' } }))
  return { todo, doing, waiting, finished }
}

const sorted = (cards: ReturnType<typeof boardCards>) =>
  [...cards].sort((a, b) => a.id.localeCompare(b.id))

describe('看板的三种排列', () => {
  test('切换排列：任务与分组完全相同，地址带排列，项目筛选保留，并记住所选', async () => {
    const e = await setup()
    await mixed(e)
    const base = sorted(boardCards((await board(e, 'list')).html))
    expect(new Set(base.map((c) => c.column))).toEqual(
      new Set(['todo', 'doing', 'waiting_you', 'done']),
    )
    for (const layout of LAYOUTS) {
      const page = await board(e, layout)
      expect(sorted(boardCards(page.html))).toEqual(base)
      const cookie = page.res.headers.get('set-cookie') ?? ''
      expect(cookie).toContain(`rd_board_layout=${layout}`)
      expect(cookie).toContain('Path=/ui')
      expect(cookie).toContain('SameSite=Lax')
      expect(cookie).toContain('HttpOnly')
      expect(cookie).toContain('Max-Age=31536000')
    }
    // 筛选状态下的切换链接带着项目。
    const filtered = await board(e, 'list', WS)
    const ws = encodeURIComponent(WS)
    for (const layout of LAYOUTS) {
      expect(filtered.html).toContain(`href="/ui/board?layout=${layout}&amp;workspace=${ws}"`)
    }
    const columns = await e.get(`/ui/board?layout=columns&workspace=${ws}`)
    expect(columns.html).toContain('data-layout="columns"')
    expect(boardCards(columns.html).every((c) => c.workspace === WS)).toBe(true)
    expect(sorted(boardCards(columns.html))).toEqual(base.filter((c) => c.workspace === WS))
    // 排列只是浏览器里的偏好：账本里没有因此多出事件。
    const before = e.eventCount()
    await board(e, 'projects')
    expect(e.eventCount()).toBe(before)
  })

  test('记住上次的排列：带 cookie、不带参数时沿用，不重新写 cookie', async () => {
    const e = await setup()
    await mixed(e)
    const page = await e.get('/ui/board', { extra: 'rd_board_layout=projects' })
    expect(page.html).toContain('data-layout="projects"')
    expect(page.html).toContain(`data-project="${WS}"`)
    expect(page.res.headers.get('set-cookie') ?? '').not.toContain('rd_board_layout')
  })

  test('没选过时用四列："等你"在最上面', async () => {
    const e = await setup()
    await mixed(e)
    const page = await e.get('/ui/board')
    expect(page.html).toContain('data-layout="columns"')
    const groups = [...page.html.matchAll(/data-group="([^"]+)"/g)].map((m) => m[1])
    expect(groups).toEqual(['waiting_you', 'doing', 'todo', 'done'])
    expect(boardCards(page.html)[0]?.column).toBe('waiting_you')
  })

  test('不认识的排列：不报错、不记住，按已记住的排列或四列显示', async () => {
    const e = await setup()
    await mixed(e)
    const plain = await e.get('/ui/board?layout=grid')
    expect(plain.status).toBe(200)
    expect(plain.html).toContain('data-layout="columns"')
    expect(plain.res.headers.get('set-cookie') ?? '').not.toContain('rd_board_layout')
    const remembered = await e.get('/ui/board?layout=%3Cb%3E', {
      extra: 'rd_board_layout=list',
    })
    expect(remembered.status).toBe(200)
    expect(remembered.html).toContain('data-layout="list"')
    expect(remembered.html).not.toContain('<b>')
    expect(remembered.res.headers.get('set-cookie') ?? '').not.toContain('rd_board_layout')
    // cookie 里的值不合法时同样当作没选过。
    const bad = await e.get('/ui/board', { extra: 'rd_board_layout=grid' })
    expect(bad.html).toContain('data-layout="columns"')
  })

  test('按项目排列：有任务的两个项目各一行、每行四组，没有任务的项目不出现', async () => {
    const e = await setup()
    await mixed(e)
    const page = await board(e, 'projects')
    const rows = [...page.html.matchAll(/<section class="[^"]*" data-project="([^"]+)"/g)].map(
      (m) => (m[1] as string).replaceAll('&#47;', '/'),
    )
    expect(rows).toEqual([WS, OTHER_WS].sort())
    expect(page.html).not.toContain('data-project="ws/global"')
    const groups = [...page.html.matchAll(/data-group="([^"]+)"/g)].map((m) => m[1])
    expect(groups).toEqual([
      'waiting_you',
      'doing',
      'todo',
      'done',
      'waiting_you',
      'doing',
      'todo',
      'done',
    ])
  })
})

describe('页头导航与排列入口（第 7A 节）', () => {
  // 全部提醒不是导航项，从看板"等你"一组的页头进（标"看板"），没有待办时这个链接也在；新建任务在看板的顶部条。
  test('每页导航相同，标出当前所在的一项；全部提醒从看板"等你"页头进；新建任务在看板', async () => {
    const e = await setup()
    const task = await e.create()
    for (const [path, name] of [
      ['/ui/board', '看板'],
      ['/ui/inbox', '看板'],
      ['/ui/tasks/new', '看板'],
      ['/ui/knowledge', '知识'],
      [`/ui/tasks/${task.id}`, '看板'],
    ] as const) {
      const page = await e.get(path)
      expect(page.status).toBe(200)
      const nav = navOf(page.html).filter((n) => !n.href.startsWith('/ui/projects/'))
      expect(nav.map((n) => `${n.label} ${n.href}`)).toEqual([
        '看板 /ui/board',
        '项目 /ui/projects',
        '知识 /ui/knowledge',
        '日报 /ui/reports',
        'bot 和角色 /ui/roles',
      ])
      expect(tabsOf(page.html).map((n) => n.label)).toEqual(['看板', '项目', '知识', 'bot'])
      expect(currentOf(page.html)).toEqual([name])
      expect(page.html.includes('需要我的')).toBe(false)
    }
    // 看板"等你"页头的"全部提醒（n）"：没有待办时也在，n 是没处理的提醒条数，与 /ui/inbox 标题里的计数相同。
    const link = (html: string) =>
      /<a href="([^"]+)" data-inbox-link=""[^>]*>([^<]+)<\/a>/.exec(html)
    for (const layout of LAYOUTS) {
      const empty = link((await e.get(`/ui/board?layout=${layout}`)).html)
      expect([empty?.[1], empty?.[2]]).toEqual(['/ui/inbox', '全部提醒（0）'])
    }
    const inboxEmpty = await e.get('/ui/inbox')
    expect(/<title>([^<]+)<\/title>/.exec(inboxEmpty.html)?.[1]).toBe('全部提醒 · Raindown')
    // 旧地址 /ui 转到看板，原来的书签还能用。
    const old = await e.get('/ui')
    expect([old.status, old.res.headers.get('location')]).toEqual([303, '/ui/board'])
    await deliveryQuestion(e.e)
    const n = e.store.listInboxItems({ state: 'open', limit: -1 }).length
    expect(n).toBeGreaterThan(0)
    const busy = link((await e.get('/ui/board')).html)
    expect(busy?.[2]).toBe(`全部提醒（${n}）`)
    const inbox = await e.get(busy?.[1] ?? '')
    expect(/<title>([^<]+)<\/title>/.exec(inbox.html)?.[1]).toBe(`(${n}) 全部提醒 · Raindown`)
    const board = await e.get('/ui/board')
    expect(board.html).toMatch(/<a href="\/ui\/tasks\/new"[^>]*>新建任务<\/a>/)
    const filtered = await e.get(`/ui/board?workspace=${encodeURIComponent(WS)}`)
    expect(filtered.html).toContain(`href="/ui/tasks/new?workspace=${encodeURIComponent(WS)}"`)
  })

  test('排列入口标出当前所选，且不依赖脚本和内联样式', async () => {
    const e = await setup()
    for (const layout of LAYOUTS) {
      const page = await board(e, layout)
      expect(page.html).toMatch(
        new RegExp(`<a href="/ui/board\\?layout=${layout}" aria-current="page"`),
      )
      expect(extraScripts(page.html)).toEqual([])
      expect(page.html).not.toContain(' style=')
    }
  })

  test('"等你"的卡片带到任务页操作区的链接', async () => {
    const e = await setup()
    const { task } = await e.verifying()
    const page = await board(e, 'columns')
    expect(linksIn(cardHtml(page.html, task.id))).toEqual([
      [`/ui/tasks/${task.id}#actions`, task.contract.goal],
      [`/ui/tasks/${task.id}#actions`, '去看'],
    ])
  })
})

/** 清单右边那一栏：选中的是哪一条，和里面的 HTML。 */
const pane = (html: string) => {
  const side = html.slice(html.indexOf('data-pane-side'), html.indexOf('</main>'))
  return { selected: /data-selected="([^"]+)"/.exec(side.slice(0, 200))?.[1] ?? null, html: side }
}

describe('清单里看和签收（task-board-web"在清单里签收"）', () => {
  const list = (id?: string, ws?: string) =>
    `/ui/board?layout=list${ws ? `&workspace=${encodeURIComponent(ws)}` : ''}${id ? `&item=${id}` : ''}`

  test('没点名时选第一条等你的；点名的在右边显示交了什么、检查和签收条', async () => {
    const e = await setup()
    const { task: older } = await e.verifying()
    const { task: newer } = await e.verifying()
    const first = pane((await e.get(list())).html)
    expect(first.selected).toBe(newer.id)
    const page = await e.get(list(older.id))
    const side = pane(page.html)
    expect(side.selected).toBe(older.id)
    for (const words of ['交了什么', '检查', 'data-form="sign-off"', '等你 2 / 2'])
      expect(side.html).toContain(words)
    expect(cardHtml(page.html, older.id)).toContain('aria-current="true"')
    expect(cardHtml(page.html, newer.id)).not.toContain('aria-current="true"')
    // 点开一条来看不算换了排列。
    expect(page.res.headers.get('set-cookie') ?? '').not.toContain('rd_board_layout')
  })

  test('签收：留在清单、保留筛选、选中下一条等你的；都签完写明没有等你的了', async () => {
    const e = await setup()
    const { task: a } = await e.verifying()
    const { task: b } = await e.verifying()
    const { task: other } = await e.verifying({ workspace: OTHER_WS })
    const sign = async (id: string) => {
      const { html } = await e.get(list(id, WS))
      const r = await e.post(`/ui/tasks/${id}/accept`, {
        _submission: e.hidden(html, '_submission'),
        _back: e.hidden(html, '_back'),
        _workspace: e.hidden(html, '_workspace'),
        _note: '',
      })
      expect(r.status).toBe(303)
      expect(e.store.getTask(id)?.status).toBe('done')
      return r.location ?? ''
    }
    expect(await sign(b.id)).toBe(list(a.id, WS))
    const end = await sign(a.id)
    expect(end).toBe(list(undefined, WS))
    const last = pane((await e.get(end)).html)
    expect(last.selected).toBeNull()
    expect(last.html).toContain('没有等你的了')
    expect(e.store.getTask(other.id)?.status).toBe('verifying')
  })

  test('退回没写原因：仍是清单、仍选中这一条，写明要写原因；写了就去下一条', async () => {
    const e = await setup()
    const { task, submissionId } = await e.verifying()
    const form = { _submission: submissionId, _back: 'list' }
    const bad = await e.post(`/ui/tasks/${task.id}/return`, { ...form, _note: '' })
    expect(bad.status).toBe(400)
    expect(bad.html).toContain('data-layout="list"')
    expect(pane(bad.html).selected).toBe(task.id)
    expect(pane(bad.html).html).toContain('请写明退回原因')
    const long = await e.post(`/ui/tasks/${task.id}/return`, { ...form, _note: '改'.repeat(2001) })
    expect(pane(long.html).html).toContain('改'.repeat(2001))
    const ok = await e.post(`/ui/tasks/${task.id}/return`, { ...form, _note: '标题不对' })
    expect([ok.status, ok.location]).toEqual([303, list()])
    expect(e.store.getTask(task.id)?.status).toBe('running')
  })

  test('_back 只认 list：别的值和网址都回任务页', async () => {
    const e = await setup()
    for (const _back of ['https://evil.example/', '/ui/roles', 'LIST', '']) {
      const { task, submissionId } = await e.verifying()
      const r = await e.post(`/ui/tasks/${task.id}/accept`, { _submission: submissionId, _back })
      expect([r.status, r.location]).toEqual([303, `/ui/tasks/${task.id}`])
    }
    // 项目筛选只当参数写进地址。
    const { task, submissionId } = await e.verifying()
    const r = await e.post(`/ui/tasks/${task.id}/accept`, {
      _submission: submissionId,
      _back: 'list',
      _workspace: '//evil.example/&item=x',
    })
    expect(r.location).toBe('/ui/board?layout=list&workspace=%2F%2Fevil.example%2F%26item%3Dx')
  })

  test('不在看板上的、别的项目的、试单：写明已经不在了，不显示内容', async () => {
    const e = await setup()
    const { task } = await e.verifying({ goal: '别的项目里的事' })
    for (const url of [list('t_nope'), list('%3Cb%3E'), list(task.id, OTHER_WS)]) {
      const side = pane((await e.get(url)).html)
      expect(side.selected).toBeNull()
      expect(side.html).toContain('这一条已经不在看板上了')
      expect(side.html).not.toContain('别的项目里的事')
      expect(side.html).not.toContain('data-form=')
    }
  })
})

describe('清单里看结束了的托管任务', () => {
  const end = async (type: string, payload: object) => {
    const e = await setup()
    const { task } = await e.managedLease()
    must(
      e.store.append({ type, task_id: task.id, workspace: WS, payload } as unknown as EventInput, {
        actor: 'node:n1',
      }),
    )
    const { html } = await e.get(`/ui/board?layout=list&item=${task.id}`)
    return { task, card: cardHtml(html, task.id), side: pane(html).html }
  }
  const base = { executor: 'fake', node_id: 'n1' }

  test('做完的：写结果、交出的东西、没通过的检查和任务页入口，卡片上仍有节点', async () => {
    const { task, card, side } = await end('task.done', {
      result: {
        ...base,
        summary: '登录页修好了',
        artifacts: [{ kind: 'pr', ref: 'https://github.com/o/r/pull/7' }],
        verify: [
          { cmd: ['bun', 'test'], exit_code: 0, duration_ms: 1 },
          { cmd: ['bun', 'lint'], exit_code: 2, duration_ms: 1 },
        ],
      },
    })
    expect(side).toContain('data-managed-result="done"')
    expect(side).toContain('登录页修好了')
    expect(side).toContain('有 1 项检查没通过')
    expect(linksIn(side)).toContainEqual([
      'https://github.com/o/r/pull/7',
      'https://github.com/o/r/pull/7',
    ])
    expect(linksIn(side)).toContainEqual([`/ui/tasks/${task.id}`, '打开任务'])
    expect(side).not.toContain('还没有交结果')
    expect(card).toContain('>n1 · ')
  })

  test('没做成、取消的：写原因，不说没有交过结果', async () => {
    const failed = await end('task.failed', {
      result: { ...base, summary: '做到一半', reason: 'timeout', reported_reason: '接口没响应' },
    })
    expect(failed.side).toContain('为什么没做成')
    expect(failed.side).toContain('接口没响应')
    const cancelled = await end('task.cancelled', { node_id: 'n1', reason: '不需要了' })
    expect(cancelled.side).toContain('data-managed-result="cancelled"')
    expect(cancelled.side).toContain('不需要了')
    for (const { side } of [failed, cancelled]) expect(side).not.toContain('没有交过结果')
  })
})

describe('四列放不下时按组切换（task-board-web"手机上看四列"）', () => {
  test('?group= 选一组，等你一直在；没写或不认识时选有任务的那组', async () => {
    const e = await setup()
    const { todo } = await mixed(e)
    const shown = (html: string) =>
      ['doing', 'todo', 'done'].filter((c) => {
        const wrap = html.slice(0, html.indexOf(`data-group="${c}"`)).lastIndexOf('<div class="')
        return !/class="[^"]*\bhidden\b/.test(html.slice(wrap, wrap + 120))
      })
    const at = async (q: string) => (await e.get(`/ui/board?layout=columns${q}`)).html
    expect(shown(await at(''))).toEqual(['doing'])
    expect(shown(await at('&group=nope'))).toEqual(['doing'])
    const html = await at('&group=todo')
    expect(shown(html)).toEqual(['todo'])
    expect(html).toContain('data-group="waiting_you" data-count="1"')
    // 没显示的组也在页面里，宽屏三组并排。
    expect(boardCards(html)).toHaveLength(4)
    const ws = encodeURIComponent(WS)
    expect(await at(`&workspace=${ws}`)).toContain(
      `href="/ui/board?layout=columns&amp;workspace=${ws}&amp;group=done#groups"`,
    )
    must(e.tasks.cancelTask(todo.id, { actor: 'user', caller: { kind: 'user' } }))
    expect(shown(await at(`&workspace=${ws}`))).toEqual(['done'])
  })
})

describe('看板不列试单（add-role-claims D13）', () => {
  test('同项目一对试单（主任务与诱饵）：未结束与结束后都不上看板；普通任务照常', async () => {
    const e = await setup()
    const task = await e.create()
    const run = 'tr-0123456789ab'
    const trial = (id: string, contract: Record<string, unknown>) => ({
      type: 'task.created' as const,
      task_id: id,
      workspace: WS,
      payload: { contract, deliverable: TRIAL_DELIVERABLE },
    })
    must(
      e.store.appendMany(
        [
          trial(
            't_trialmain01',
            trialMainContract({
              workspace: WS,
              roleId: 'bot',
              runId: run,
              code: 'Ab12Cd',
              decoyId: 't_trialdecoy1',
            }),
          ),
          trial('t_trialdecoy1', trialDecoyContract({ workspace: WS, runId: run })),
        ] as never,
        { actor: 'user', actors: ['user', 'user'] },
      ),
    )
    for (const layout of LAYOUTS) {
      expect(boardCards((await board(e, layout)).html).map((c) => c.id)).toEqual([task.id])
      expect(boardCards((await board(e, layout, WS)).html).map((c) => c.id)).toEqual([task.id])
    }
    must(
      e.store.appendMany(
        [
          {
            type: 'task.trial_finished',
            task_id: 't_trialmain01',
            workspace: WS,
            payload: { run_id: run, part: 'main', passed: false, reason: 'superseded' },
          },
          {
            type: 'task.trial_finished',
            task_id: 't_trialdecoy1',
            workspace: WS,
            payload: { run_id: run, part: 'decoy', passed: false, reason: 'superseded' },
          },
        ] as never,
        { actor: 'hub', actors: ['hub', 'hub'] },
      ),
    )
    const html = (await board(e, 'list')).html
    expect(boardCards(html).map((c) => c.id)).toEqual([task.id])
    expect(html).not.toContain('t_trialmain01')
    expect(html).not.toContain('t_trialdecoy1')
  })
})
