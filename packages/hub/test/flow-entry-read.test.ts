import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  ENTRY_DAILY_RELAYED_MAX,
  FLOW_RUNS_PER_WORKSPACE,
  type KnowledgeSnapshots,
  knowledgeSnapshots,
  raindownPaths,
} from '@raindown/core'
import { ENTRY_LIST_MAX } from '../src/flows/entry-view.ts'
import { APP, daily, ENTRY, entryBench, MORE, OPEN, runs, single } from './flow-entry-fixtures.ts'
import { type Json, makeAndCheck, PEOPLE, type Person, threeDrafts } from './flow-hub-fixtures.ts'

/** 总入口读运行（add-playbook-flows F7）：都经真实的角色凭据，工具走网络入口。 */

setDefaultTimeout(30_000)
const fresh = entryBench()
/** 前后几步的人都能读外部内容，交的都带标记。 */
const outside = entryBench({
  ...PEOPLE,
  aa: { ...(PEOPLE.aa as Person), reads_external: true },
  bb: { ...(PEOPLE.bb as Person), reads_external: true },
})
/** 写的两个里只有 aa 能读外部内容；合的要接得了它交的。 */
const mixed = entryBench({
  ...PEOPLE,
  aa: { ...(PEOPLE.aa as Person), reads_external: true },
  dd: { ...(PEOPLE.dd as Person), model: 'model-e', reads_external: true },
  'demo-bot': { ...(PEOPLE['demo-bot'] as Person), reads_external: true },
})
/** 三人各写一份，有两份就合。 */
const drafts = threeDrafts({
  posts: { writer: ['aa', 'bb', 'cc'], lead: ['demo-bot'], reviewer: ['dd'] },
})
type Hub = Awaited<ReturnType<typeof fresh>>
const HIDDEN = '这里有外部内容，没有给你'
const NEVER = 'r-0000000000000000'

const list = async (h: Hub, who = ENTRY, args: Json = {}) =>
  (await h.tool(who, 'task_list', args)).body.data as Json
const show = async (h: Hub, id: string, who = ENTRY) => h.tool(who, 'task_show', { id })
/** 和这个编号不存在时逐字节相同。 */
async function hidden(h: Hub, who: string, id: string) {
  const none = id.startsWith('r-') ? NEVER : 'miss-999999'
  const path = (x: string) => `/v1/tasks/${x}`
  const [got, gone] = [await h.as(who, 'GET', path(id)), await h.as(who, 'GET', path(none))]
  expect([got.status, got.text.replaceAll(id, none)]).toEqual([gone.status, gone.text])
  expect(got.status).toBe(404)
  expect((await show(h, id, who)).body).toMatchObject({ error: { code: 'not_found' } })
}

describe('读得到', () => {
  test('用工具从头到尾：看到能用的做法、开工、列、读、原样重发；在跑的不给稿子，走完给结果', async () => {
    const h = await fresh()
    await h.allow(runs)
    expect((await list(h)).playbooks).toEqual(['make-and-check：一人做一人核'])
    const args = {
      ...{ workspace: APP, goal: '给新功能写一份方案', playbook: runs.id },
      idempotency_key: 'one',
    }
    const { run_id } = (await h.tool(ENTRY, 'task_create', args)).body.data
    await h.submit(run_id, 'make')
    expect((await list(h)).runs).toEqual([
      expect.stringMatching(new RegExp(`^${run_id} make-and-check：在走「核一遍.*」$`)),
    ])
    const going = await show(h, run_id)
    expect(going.body.data).toMatchObject({
      ...{ id: run_id, workspace: APP, page: runs.id, ask: '给新功能写一份方案' },
      steps: [
        '「把这件事做出来，交完整的结果」：aa 交了',
        '「核一遍，有必须改的就退回，逐条写清要改什么」：bb 等它来领',
        '「你来看」：还没轮到',
      ],
    })
    expect(going.text).not.toContain('写好了')
    expect(going.body.data.result).toBeUndefined()

    await h.submit(run_id, 'check')
    expect((await list(h)).runs[0]).toContain('等使用者看稿')
    await h.decide(run_id, { op: 'seen', step: 'confirm' })
    expect((await show(h, run_id)).body.data).toMatchObject({
      status: '走完了，没写预期',
      ended_at: expect.any(String),
      result: { who: 'aa', summary: '写好了，aa 的这一份', fields: [{ name: 'result' }] },
    })
    expect((await list(h)).runs).toEqual([`${run_id} make-and-check：走完了，没写预期`])
    const again = await h.tool(ENTRY, 'task_create', args)
    expect(again.body.data).toEqual({ run_id, created: false })
  })

  test('例行检查有异常，第二天没开成：列表里都有，按编号读到选的那一项和原因', async () => {
    const h = await fresh()
    const run = await h.every('2026-12-28')
    await h.submit(run, 'look', 1, { verdict: '有异常', summary: '少了一半' })
    const missed = h.miss('2026-12-29', '岗位 keeper 里的话不给它')
    expect((await list(h)).runs).toEqual([
      `${missed} daily-check：没开成，做法页或岗位有问题，请使用者到那一页看`,
      `${run} daily-check：走完了，和预期不同`,
    ])
    expect((await show(h, run)).body.data).toMatchObject({
      status: '走完了，和预期不同',
      result: { summary: '少了一半', fields: [{ name: 'state', text: '有异常' }, {}] },
    })
    const why = await show(h, missed)
    expect(why.body.data).toMatchObject({ page: daily.id, planned: '2026-12-29T09:00' })
    expect(why.body.data.status).toContain('做法页或岗位有问题')
    expect(why.text).not.toContain('keeper')
    await h.clock.advance(24 * 3_600_000 + 1)
    expect((await list(h)).runs).toBeUndefined()
    expect((await show(h, run)).status).toBe(200)
  })

  test('停下的写明为什么停、第几轮；停掉的只写停掉了', async () => {
    const h = await fresh()
    await h.allow(runs)
    const { run_id } = (await h.ask({ playbook: runs.id })).body.data
    await h.submit(run_id, 'make')
    for (let i = 0; i < 2; i++) {
      await h.submit(run_id, 'check', 1, { verdict: 'fix' })
      await h.submit(run_id, 'make')
    }
    await h.submit(run_id, 'check', 1, { verdict: 'fix' })
    const { status, why, steps } = (await show(h, run_id)).body.data
    expect(status).toMatch(/^停在「.*」，等使用者处理$/)
    expect(why).toEqual([expect.stringContaining('已经退回改过 2 次')])
    expect(steps[0]).toContain('aa 第 3 轮交了')
    await h.decide(run_id, { op: 'stop' })
    const { data } = (await show(h, run_id)).body
    expect([data.status, data.why, data.result]).toEqual(['使用者停掉了', undefined, undefined])
  })
})

describe('读不到', () => {
  test('参与的、没参与的、换下来的前任、暂停和不够格的，都和编号不存在一样；换上来的读得到', async () => {
    const h = await fresh()
    await h.allow(runs)
    const { run_id } = (await h.ask({ playbook: runs.id })).body.data
    const missed = h.miss('2026-12-28')
    const mine = await h.start(APP, runs)
    const nobody = async (who: string) => {
      for (const id of [run_id, missed]) await hidden(h, who, id)
      const got = await list(h, who)
      expect([got.runs, got.playbooks]).toEqual([undefined, undefined])
    }
    await hidden(h, ENTRY, mine)
    expect(JSON.stringify(await list(h))).not.toContain(mine)
    for (const who of ['aa', 'dd']) await nobody(who)

    h.set({ paused: true })
    await nobody(ENTRY)
    h.set({})
    expect((await list(h)).runs).toHaveLength(2)

    h.edit('dd', { can: ['task_create'] })
    h.set({ role: 'dd' })
    await nobody(ENTRY)
    for (const id of [run_id, missed]) expect((await show(h, id, 'dd')).status).toBe(200)
    expect((await list(h, 'dd')).runs).toHaveLength(2)
    h.edit('dd', { can: [] })
    await nobody('dd')
  })

  test('没有读得到的运行，也没有能用的做法时，列表和原来逐字节相同；别的角色一直相同', async () => {
    const h = await fresh()
    const same = async (who: string) => {
      const [a, b] = [
        await h.as(who, 'GET', '/v1/tasks?chats=true&runs=true'),
        await h.as(who, 'GET', '/v1/tasks?chats=true'),
      ]
      expect([a.status, a.text]).toEqual([200, b.text])
      expect(a.text).not.toMatch(/"(runs|playbooks)"/)
    }
    await h.start(APP, runs)
    await same(ENTRY)
    await h.allow(runs)
    await h.ask({ playbook: runs.id })
    await same('aa')
    expect((await h.as(ENTRY, 'GET', '/v1/tasks?chats=true')).text).not.toContain('"runs"')
  })

  test('另带参数的不收；只看一个项目时只给那个项目的，几个项目一起看时写明是哪个', async () => {
    const h = await fresh()
    h.set({}, MORE)
    await h.allow(runs)
    await h.allow(runs, OPEN, MORE)
    const { run_id } = (await h.ask({ playbook: runs.id, workspace: MORE })).body.data
    const all = await list(h)
    expect(all.playbooks).toEqual([APP, MORE].map((w) => `${w} make-and-check：一人做一人核`))
    expect(all.runs[0]).toStartWith(`${run_id} ${MORE} make-and-check`)
    const one = await list(h, ENTRY, { workspace: APP })
    expect([one.runs, one.playbooks]).toEqual([undefined, ['make-and-check：一人做一人核']])
    const odd = await h.as(ENTRY, 'GET', `/v1/tasks/${run_id}?section=history`)
    expect(odd.body.error.code).toBe('invalid_arguments')
  })
})

test('外部内容：摘要、字段、停因、没做成的原因都只剩那一句；别的照给', async () => {
  const h = await outside()
  await h.allow(runs)
  const open = async () => (await h.ask({ playbook: runs.id })).body.data.run_id as string
  const SECRET = '网上说的'
  const seen = async (id: string) => {
    const r = await show(h, id)
    expect(r.text).not.toContain(SECRET)
    return r.body.data
  }
  const said = { summary: `${SECRET}摘要`, fields: { result: `# ${SECRET}稿子` } }

  const lost = await open()
  await h.lose(lost, 'make', 1, `${SECRET}连不上`)
  expect((await seen(lost)).why).toEqual([HIDDEN, `aa：${HIDDEN}`])

  const back = await open()
  for (let i = 0; i < 3; i++) {
    await h.submit(back, 'make', 1, said)
    await h.submit(back, 'check', 1, { verdict: 'fix', fields: { must: `${SECRET}要改` } })
  }
  expect((await seen(back)).why).toEqual([HIDDEN])

  const done = await open()
  await h.submit(done, 'make', 1, said)
  await h.submit(done, 'check')
  await h.decide(done, { op: 'seen', step: 'confirm' })
  const data = await seen(done)
  expect(data.result).toEqual({
    ...{ who: 'aa', summary: HIDDEN },
    fields: [{ name: 'result', text: HIDDEN }],
  })
  expect([data.status, data.steps.length]).toEqual(['走完了，没写预期', 3])
})

test('一人读外部、另一人没做成：只遮来自外部的那一份，内部的原因照给', async () => {
  const h = await mixed()
  await h.allow(drafts)
  const { run_id } = (await h.ask({ playbook: drafts.id })).body.data
  await h.lose(run_id, 'draft', 1, '网上说的连不上')
  await h.lose(run_id, 'draft', 2, '缺一份名单')
  const { why } = (await show(h, run_id)).body.data
  expect(why).toContain(`aa：${HIDDEN}`)
  expect(why).toContain('bb：报失败：缺一份名单')
  expect(JSON.stringify(why)).not.toContain('网上说的')
})

test('参与过的后来当了总入口：读得到以前那次的全部原因；没当之前读不到', async () => {
  const h = await fresh()
  await h.allow(runs)
  const { run_id } = (await h.ask({ playbook: runs.id })).body.data
  await h.submit(run_id, 'make')
  await h.lose(run_id, 'check', 1, '缺一份对照表')
  await hidden(h, 'aa', run_id)
  h.edit('aa', { can: ['task_create'] })
  h.set({ role: 'aa' })
  expect((await show(h, run_id, 'aa')).body.data.why).toContain('bb：报失败：缺一份对照表')
  await hidden(h, ENTRY, run_id)
})

describe('放得下', () => {
  test('运行最多列 5 条、不超过 600 字，写明还有几次；没列的按编号照样读得到', async () => {
    const h = await fresh()
    await h.allow(runs)
    const ids: string[] = []
    for (let i = 0; i < 7; i++) ids.push(h.miss(`2026-12-${20 + i}`))
    const { run_id } = (await h.ask({ playbook: runs.id })).body.data
    const got: string[] = (await list(h)).runs
    expect(got.slice(0, -1).map((x) => x.split(' ')[0])).toEqual([
      run_id,
      ...ids.toReversed().slice(0, ENTRY_LIST_MAX.runs - 1),
    ])
    expect(got.at(-1)).toBe('还有 3 次没列')
    expect(JSON.stringify(got).length).toBeLessThanOrEqual(ENTRY_LIST_MAX.chars)
    expect((await show(h, ids[0] as string)).status).toBe(200)
  })

  test('按编号读不超过 6000 字节：先截摘要，写明还有多少字，别的都在', async () => {
    const h = await fresh()
    await h.allow(runs)
    const { run_id } = (await h.ask({ playbook: runs.id, goal: '长'.repeat(1000) })).body.data
    const summary = '很长的摘要'.repeat(400)
    await h.submit(run_id, 'make', 1, { summary })
    await h.submit(run_id, 'check')
    await h.decide(run_id, { op: 'seen', step: 'confirm' })
    const r = await h.as(ENTRY, 'GET', `/v1/tasks/${run_id}`)
    const size = Buffer.byteLength(r.text)
    expect(size).toBeLessThanOrEqual(6000)
    expect(size).toBeGreaterThan(5800)
    const { result, steps } = r.body.data
    const [, kept = '', left] = /^(.*)…（还有 (\d+) 字）$/.exec(result.summary) ?? []
    expect(kept.length + Number(left)).toBe(2000)
    expect([steps.length, result.fields[0].text]).toEqual([3, expect.stringMatching(/字$/)])
  })
})

describe('能用的做法', () => {
  test('只列此刻真能用的，按项目里写的先后；说明太长的截到 40 字', async () => {
    const h = await fresh({ can_send_to: ['aa', 'bb'] })
    const named = (id: string, over = {}) => makeAndCheck('aa', 'bb', { id, ...over })
    await h.allow(named('b-page', { description: '很'.repeat(60) }))
    await h.allow(named('a-page'))
    await h.allow(single())
    await h.allow(named('closed'), null)
    await h.allow(named('rebuilt'), '2020-01-01T00:00:00+08:00')
    await h.allow(single({}))
    const one = () => list(h)
    expect((await one()).playbooks).toEqual([`b-page：${'很'.repeat(39)}…`, 'a-page：一人做一人核'])
    await h.allow(single())
    expect((await one()).playbooks).toHaveLength(3)
    // 候补不在名单里、岗位没人、岗位里的都做不了。
    h.change(APP, { section: 'posts', item: 'writer', next: ['aa', 'cc'] })
    expect((await one()).playbooks).toHaveLength(2)
    h.change(APP, { section: 'posts', item: 'writer', next: ['aa'] })
    h.change(APP, { section: 'posts', item: 'checker', next: null })
    expect((await one()).playbooks).toEqual([expect.stringMatching(/^one-step：/)])
    h.edit('aa', { workspaces: [APP] })
    expect((await one()).playbooks).toBeUndefined()
  })

  test('列出来的此刻都开得成：读的途中关掉的、今天次数用完的、同时在跑的到数的都不列', async () => {
    let during = () => {}
    let real: KnowledgeSnapshots | undefined
    const knowledge: KnowledgeSnapshots = {
      take: async () => {
        const snap = await (real as KnowledgeSnapshots).take()
        during()
        return snap
      },
    }
    const h = await fresh({}, { knowledge })
    real = knowledgeSnapshots(raindownPaths(h.home).brain)
    await h.allow(runs)
    await h.allow(single())
    const names = async () =>
      ((await list(h)).playbooks as string[] | undefined)?.map((x) => x.split('：')[0])
    expect(await names()).toEqual([runs.id, 'one-step'])

    during = () => {
      during = () => {}
      h.change(APP, { section: 'playbooks', item: 'one-step', next: null })
    }
    expect(await names()).toEqual([runs.id])
    await h.allow(single())

    const open: string[] = []
    for (let i = 0; i < FLOW_RUNS_PER_WORKSPACE; i++)
      open.push((await h.ask({ playbook: runs.id })).body.data.run_id)
    expect(await names()).toEqual(['one-step'])
    expect((await h.nothing(() => h.ask({ playbook: runs.id }))).body.error.code).toBe('flow_limit')
    await h.decide(open[0] as string, { op: 'stop' })
    expect(await names()).toEqual([runs.id, 'one-step'])

    for (let i = FLOW_RUNS_PER_WORKSPACE; i < ENTRY_DAILY_RELAYED_MAX; i++)
      expect((await h.ask({ assignee: 'aa' })).status).toBe(201)
    expect((await list(h)).playbooks).toBeUndefined()
    const full = await h.nothing(() => h.ask({ playbook: 'one-step' }))
    expect(full.body.error.code).toBe('dispatch_limit')
  })

  test('这个项目今天剩的份数不够这一页用：不列，别的照列；第二天又有', async () => {
    const h = await fresh()
    await h.allow(runs)
    await h.allow(single())
    const names = async () => ((await list(h)).playbooks as string[]).map((x) => x.split('：')[0])
    for (;;) {
      const r = await h.tryStart(APP, runs)
      if (!r.ok) {
        expect(r.error.code).toBe('flow_limit')
        break
      }
      expect(await names()).toContain('one-step')
      await h.decide(r.data.run_id, { op: 'stop' })
    }
    expect(await names()).toEqual(['one-step'])
    await h.clock.advance(24 * 3_600_000)
    expect(await names()).toEqual([runs.id, 'one-step'])
  })

  test('超过 10 页的写明还有几页、去哪里找', async () => {
    const h = await fresh()
    for (let i = 10; i < 23; i++) await h.allow(makeAndCheck('aa', 'bb', { id: `page-${i}` }))
    const { playbooks } = await list(h)
    expect(playbooks).toHaveLength(ENTRY_LIST_MAX.playbooks + 1)
    expect(playbooks.at(-1)).toBe('还有 3 页没列，用 kb_search 找')
    expect(JSON.stringify(playbooks).length).toBeLessThanOrEqual(ENTRY_LIST_MAX.chars)
  })

  test('读知识库时被暂停：两段都没有；被移出项目：请它重读', async () => {
    let during = () => {}
    let real: KnowledgeSnapshots | undefined
    const knowledge: KnowledgeSnapshots = {
      take: async () => {
        const snap = await (real as KnowledgeSnapshots).take()
        during()
        return snap
      },
    }
    const h = await fresh({}, { knowledge })
    real = knowledgeSnapshots(raindownPaths(h.home).brain)
    await h.allow(runs)
    await h.ask({ playbook: runs.id })
    expect((await list(h)).runs).toHaveLength(1)
    during = () => h.set({ paused: true })
    const got = await list(h)
    expect([got.runs, got.playbooks]).toEqual([undefined, undefined])
    h.set({})
    during = () => h.edit(ENTRY, { workspaces: [MORE] })
    const moved = await h.as(ENTRY, 'GET', '/v1/tasks?runs=true')
    expect(moved.body.error.code).toBe('role_unavailable')
  })
})
