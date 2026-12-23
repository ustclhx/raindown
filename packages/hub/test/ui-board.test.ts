import { afterEach, describe, expect, test } from 'bun:test'
import { TRIAL_DELIVERABLE, trialDecoyContract, trialMainContract } from '@raindown/core'
import { deliveryQuestion, OTHER_WS, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { boardCards, cardHtml, LAYOUTS, type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 看板（add-delivery-tasks 第 7B 节；task-board-web "看板""看板的三种排列""未登录访问看板"）。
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
    expect(cardHtml(page.html, task.id)).toContain(`href="/ui/tasks/${task.id}"`)
    expect(cardHtml(page.html, task.id)).toContain('待领')
    expect(boardCards((await board(e, layout, WS)).html).map((c) => c.id)).toEqual([task.id])
    expect(boardCards((await board(e, layout, OTHER_WS)).html)).toEqual([])
  })

  test('等待验收：卡片在等你列，阶段为等人审阅', async () => {
    const e = await setup()
    const { task } = await e.verifying()
    const page = await board(e, layout)
    expect(boardCards(page.html)).toEqual([{ id: task.id, column: 'waiting_you', workspace: WS }])
    expect(cardHtml(page.html, task.id)).toContain('等人审阅')
  })

  test('进行中显示领取人，不显示节点或执行器', async () => {
    const e = await setup()
    const task = await e.create()
    await e.claim(task.id)
    const page = await board(e, layout)
    expect(boardCards(page.html)).toEqual([{ id: task.id, column: 'doing', workspace: WS }])
    const html = cardHtml(page.html, task.id)
    expect(html).toContain('<span class="who">领取人 你本人</span>')
    expect(html).not.toContain('节点')
    expect(html).not.toContain('fake')
  })

  test('完成列取最近结束的 50 张，项目筛选先于截断', async () => {
    const e = await setup()
    const user = { actor: 'user', caller: { kind: 'user' as const } }
    const make = async (workspace: string) =>
      must(await e.delivery.createTask({ goal: '一件小事', workspace }, user)).task
    const cancel = (id: string) => must(e.tasks.cancelTask(id, user))
    // 很早建、最后才签收的一张。
    const early = await make(WS)
    const earlyClaim = must(e.delivery.claimTask(early.id, {}, user)).claim.claim_id
    for (let i = 0; i < 58; i++) cancel((await make(WS)).id)
    const failed = await make(WS)
    const failedClaim = must(e.delivery.claimTask(failed.id, {}, user)).claim.claim_id
    // 另一个项目的 55 张比上面的都结束得晚：先截再筛会让 WS 只剩几张。
    for (let i = 0; i < 55; i++) cancel((await make(OTHER_WS)).id)
    must(
      e.delivery.report(
        failed.id,
        { claim_id: failedClaim, status: 'failed', summary: '做不下去', reason: '缺权限' },
        user,
      ),
    )
    const cancelled = await make(WS)
    cancel(cancelled.id)
    const submitted = must(
      e.delivery.report(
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
    const sid = 'submission' in submitted ? submitted.submission.submission_id : ''
    must(e.delivery.acceptTask(early.id, { submission_id: sid }, user))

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
    expect(page.html).toContain('class="project-row"')
    expect(page.res.headers.get('set-cookie') ?? '').not.toContain('rd_board_layout')
  })

  test('没选过时用清单："等你"在最上面', async () => {
    const e = await setup()
    await mixed(e)
    const page = await e.get('/ui/board')
    expect(page.html).toContain('data-layout="list"')
    const groups = [...page.html.matchAll(/data-group="([^"]+)"/g)].map((m) => m[1])
    expect(groups).toEqual(['waiting_you', 'doing', 'todo', 'done'])
    expect(boardCards(page.html)[0]?.column).toBe('waiting_you')
  })

  test('不认识的排列：不报错、不记住，按已记住的排列或清单显示', async () => {
    const e = await setup()
    await mixed(e)
    const plain = await e.get('/ui/board?layout=grid')
    expect(plain.status).toBe(200)
    expect(plain.html).toContain('data-layout="list"')
    expect(plain.res.headers.get('set-cookie') ?? '').not.toContain('rd_board_layout')
    const remembered = await e.get('/ui/board?layout=%3Cb%3E', {
      extra: 'rd_board_layout=columns',
    })
    expect(remembered.status).toBe(200)
    expect(remembered.html).toContain('data-layout="columns"')
    expect(remembered.html).not.toContain('<b>')
    expect(remembered.res.headers.get('set-cookie') ?? '').not.toContain('rd_board_layout')
    // cookie 里的值不合法时同样当作没选过。
    const bad = await e.get('/ui/board', { extra: 'rd_board_layout=grid' })
    expect(bad.html).toContain('data-layout="list"')
  })

  test('按项目排列：有任务的两个项目各一行、每行四组，没有任务的项目不出现', async () => {
    const e = await setup()
    await mixed(e)
    const page = await board(e, 'projects')
    const rows = [...page.html.matchAll(/class="project-row" data-project="([^"]+)"/g)].map((m) =>
      (m[1] as string).replaceAll('&#47;', '/'),
    )
    expect(rows).toEqual([WS, OTHER_WS].sort())
    expect(page.html).not.toContain('data-project="ws/global"')
    const groups = [...page.html.matchAll(/data-group="([^"]+)"/g)].map((m) => m[1])
    expect(groups).toEqual([
      'waiting_you',
      'todo',
      'doing',
      'done',
      'waiting_you',
      'todo',
      'doing',
      'done',
    ])
  })
})

describe('页头导航与排列入口（第 7A 节）', () => {
  const current = (html: string) =>
    [...html.matchAll(/<a href="([^"]+)" aria-current="page">([^<]+)<\/a>/g)].map((m) => m[2])

  // 导航改成四项（add-observations-and-triage D18、第 9A 节）："新建任务"移出导航，改在看板页头与项目页上的按钮；
  // 新建任务页标"看板"。add-reviewed-knowledge D16（8B.1）再改为"项目、看板、角色、知识"："需要我的"不再是导航项，
  // 改名"全部提醒"，地址 /ui/inbox，从看板"等你"一组的页头进（标"看板"），没有待办时这个链接也在；原断言按新导航改写。
  test('每页导航恰好是项目、看板、角色、知识，并标出当前所在页；全部提醒从看板"等你"页头进；新建任务在看板页头', async () => {
    const e = await setup()
    const task = await e.create()
    const nav = (html: string) =>
      [
        ...(/<nav class="site-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? '').matchAll(
          /<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g,
        ),
      ].map((m) => `${m[2]} ${m[1]}`)
    for (const [path, name] of [
      ['/ui/board', '看板'],
      ['/ui/inbox', '看板'],
      ['/ui/tasks/new', '看板'],
      ['/ui/knowledge', '知识'],
      [`/ui/tasks/${task.id}`, null],
    ] as const) {
      const page = await e.get(path)
      expect(page.status).toBe(200)
      expect(nav(page.html)).toEqual([
        '项目 /ui/projects',
        '看板 /ui/board',
        '角色 /ui/roles',
        '知识 /ui/knowledge',
      ])
      expect(current(page.html)).toEqual(name === null ? [] : [name])
      expect(page.html.includes('需要我的')).toBe(false)
    }
    // 看板"等你"页头的"全部提醒（n）"：没有待办时也在，n 是没处理的提醒条数，与 /ui/inbox 标题里的计数相同。
    const link = (html: string) =>
      /<a class="group-link" href="([^"]+)"[^>]*>([^<]+)<\/a>/.exec(html)
    for (const layout of LAYOUTS) {
      const empty = link((await e.get(`/ui/board?layout=${layout}`)).html)
      expect([empty?.[1], empty?.[2]]).toEqual(['/ui/inbox', '全部提醒（0）'])
    }
    const inboxEmpty = await e.get('/ui/inbox')
    expect(/<title>([^<]+)<\/title>/.exec(inboxEmpty.html)?.[1]).toBe('全部提醒 · Raindown')
    // 旧地址 /ui 转到 /ui/inbox，原来的书签还能用。
    const old = await e.get('/ui')
    expect([old.status, old.res.headers.get('location')]).toEqual([303, '/ui/inbox'])
    await deliveryQuestion(e.e)
    const n = e.store.listInboxItems({ state: 'open', limit: -1 }).length
    expect(n).toBeGreaterThan(0)
    const busy = link((await e.get('/ui/board')).html)
    expect(busy?.[2]).toBe(`全部提醒（${n}）`)
    const inbox = await e.get(busy?.[1] ?? '')
    expect(/<title>([^<]+)<\/title>/.exec(inbox.html)?.[1]).toBe(`(${n}) 全部提醒 · Raindown`)
    const board = await e.get('/ui/board')
    expect(board.html).toMatch(
      /<a class="btn primary small" href="\/ui\/tasks\/new" data-action="new-task">新建任务<\/a>/,
    )
    const filtered = await e.get(`/ui/board?workspace=${encodeURIComponent(WS)}`)
    expect(filtered.html).toContain(
      `href="/ui/tasks/new?workspace=${encodeURIComponent(WS)}" data-action="new-task"`,
    )
  })

  test('排列入口标出当前所选，且不依赖脚本和内联样式', async () => {
    const e = await setup()
    for (const layout of LAYOUTS) {
      const page = await board(e, layout)
      expect(page.html).toMatch(
        new RegExp(
          `data-layout="${layout}"[^>]*aria-current="true"|aria-current="true"[^>]*data-layout="${layout}"`,
        ),
      )
      expect(page.html).not.toContain('<script')
      expect(page.html).not.toContain(' style=')
    }
  })

  test('清单里"等你"的卡片带到任务页操作区的链接', async () => {
    const e = await setup()
    const { task } = await e.verifying()
    const page = await board(e, 'list')
    expect(cardHtml(page.html, task.id)).toContain(`href="/ui/tasks/${task.id}#actions"`)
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
