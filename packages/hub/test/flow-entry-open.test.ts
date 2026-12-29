import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ENTRY_DAILY_RELAYED_MAX,
  editWorkspaceEntry,
  raindownPaths,
  type TaskView,
  type WorkspaceEntryNext,
} from '@raindown/core'
import { pageGives } from '../../core/test/flow-def.ts'
import {
  type FlowHub,
  type FlowPage,
  flowBench,
  flowPage,
  makeAndCheck,
  type Reply,
} from './flow-hub-fixtures.ts'

/** 总入口用指定的做法开工：都经真实的角色凭据和建任务接口（add-playbook-flows F7）。 */

setDefaultTimeout(30_000)
const APP = 'ws/demo-app'
const MORE = 'ws/demo-site'
const ENTRY = 'entry-bot'
const OPEN = '2099-01-01T00:00:00+08:00'
const runs = makeAndCheck('aa', 'bb')
/** 只有一步的页：开出来是一张普通任务。 */
const single = (top: Record<string, unknown> = { post: 'writer' }): FlowPage => ({
  ...flowPage('one-step', { writer: ['bb', 'aa'] }, []),
  top: { steps: undefined, gives: pageGives({ text: 'doc' }), ...top },
})
const bench = flowBench([APP, MORE])

let keys = 0
async function fresh(entry: Partial<WorkspaceEntryNext> = {}) {
  const h = await bench()
  const set = (next: Partial<WorkspaceEntryNext> | null, workspace = APP) => {
    const path = join(raindownPaths(h.home).workspaces, `${workspace.slice(3)}.yaml`)
    const text = editWorkspaceEntry(
      readFileSync(path, 'utf8'),
      next && { role: ENTRY, ...next },
    ) as string
    writeFileSync(path, text)
  }
  set(entry)
  return {
    ...h,
    set,
    /** 存好这一页、填好岗位，让总入口能用。 */
    async allow(page: FlowPage, at: string | null = OPEN, workspace = APP) {
      await h.prepare(workspace, page)
      const next = at === null ? null : { entry: at }
      h.change(workspace, { section: 'playbooks', item: page.id, next })
    },
    ask: (more: object = {}, who = ENTRY): Promise<Reply> =>
      h.as(who, 'POST', '/v1/delivery-tasks', {
        ...{ workspace: APP, goal: '做一份', idempotency_key: `e-${keys++}` },
        ...more,
      }),
    /** 做这件事，账本里一条都没多。 */
    async nothing(run: () => Promise<Reply>): Promise<Reply> {
      const seq = h.store.seq()
      const r = await run()
      expect(h.store.seq()).toBe(seq)
      return r
    },
  }
}
const code = (r: Reply) => r.body.error?.code
const why = (r: Reply): string => r.body.error?.message ?? ''
const total = (h: FlowHub) =>
  h.service.runs(APP, 50).length + h.store.listTasks({ limit: -1 }).filter(relayed).length
const relayed = (t: TaskView) => t.basis?.kind === 'relayed'

describe('开工', () => {
  test('会开成运行的：返回运行编号，写着谁开的；全程不用本人点', async () => {
    const h = await fresh()
    await h.allow(runs)
    const r = await h.ask({ playbook: runs.id, goal: '给新功能写一份方案' })
    expect([r.status, r.body.data]).toEqual([201, { run_id: expect.any(String), created: true }])
    const run = h.view(r.body.data.run_id)
    expect(run).toMatchObject({ by: { kind: 'entry', role: ENTRY }, ask: '给新功能写一份方案' })
    expect(run.status).toBe('running')
    expect(h.seatOf(run.run_id, 'make').who.id).toBe('aa')
    expect(h.service.waitingRuns(null)).toEqual([])
  })

  test('只有一步的：开出普通任务，由岗位里第一个做得了的做，要求和通知照原来的', async () => {
    const h = await fresh()
    h.edit('bb', { workspaces: [APP] })
    await h.allow(single())
    const { task } = (await h.ask({ playbook: 'one-step' })).body.data
    // bb 读不到全局的这一页，轮到候补。
    expect(task).toMatchObject({ assignee: 'aa', status: 'queued' })
    expect(h.store.getTask(task.id)).toMatchObject({
      basis: { kind: 'relayed', entry: ENTRY },
      contract: { playbook: 'one-step', owner_sign_off: false },
    })
    const strict = await h.ask({ playbook: 'one-step', owner_sign_off: true })
    expect(strict.body.data.task).toMatchObject({ owner_sign_off: true })
    const [created] = h.store.taskEvents(task.id)
    expect(created?.payload).toMatchObject({ knowledge: { playbook: { id: 'skills/one-step' } } })
  })

  test('没指定的页、不存在的页、指定以后删了重建的：除名字外一字不差；不是总入口的是 not_entry', async () => {
    const h = await fresh()
    await h.allow(runs, null)
    const said = async (playbook: string) => {
      const r = await h.nothing(() => h.ask({ playbook }))
      return [r.status, r.text.replaceAll(playbook, '某页')]
    }
    const none = await said('no-such')
    expect(none[1]).toContain('没有指定给你用')
    expect(await said(runs.id)).toEqual(none)
    h.change(APP, { section: 'playbooks', item: runs.id, next: { auto: OPEN } })
    expect(await said(runs.id)).toEqual(none)
    await h.allow(runs, '2020-01-01T00:00:00+08:00')
    expect(await said(runs.id)).toEqual(none)
    await h.allow(runs)
    h.edit('dd', { can: ['task_create'] })
    expect(code(await h.nothing(() => h.ask({ playbook: runs.id }, 'dd')))).toBe('not_entry')
    expect((await h.ask({ playbook: runs.id })).status).toBe(201)
  })

  test('候补不在名单里：运行和普通任务都没有开始，写明是谁；放进名单就能开', async () => {
    const h = await fresh({ can_send_to: ['aa', 'bb'] })
    const page = makeAndCheck('aa', 'bb', { posts: { maker: ['aa'], checker: ['bb', 'cc'] } })
    await h.allow(page)
    await h.allow({ ...single(), posts: { writer: ['aa', 'cc'] } })
    for (const playbook of [page.id, 'one-step']) {
      const r = await h.nothing(() => h.ask({ playbook }))
      expect(why(r)).toContain('cc 不在你能派的人里')
    }
    h.set({ can_send_to: ['aa', 'bb', 'cc'] })
    for (const playbook of [page.id, 'one-step'])
      expect((await h.ask({ playbook })).status).toBe(201)
  })

  test('两样都写、都不写、自己选约定、运行兑现不了的、没写岗位、岗位没人：不开，写明怎么办', async () => {
    const h = await fresh()
    await h.allow(runs)
    await h.allow(single({}))
    const cases: [object, string][] = [
      [{ playbook: runs.id, assignee: 'aa' }, '必须写一样'],
      [{}, '必须写一样'],
      [{ playbook: runs.id, deliverable: 'general' }, 'deliverable'],
      [{ playbook: runs.id, context: ['上次的'] }, '参考资料'],
      [{ playbook: runs.id, owner_sign_off: true }, 'human_confirm'],
      [{ playbook: 'one-step' }, 'post'],
    ]
    for (const [more, says] of cases)
      expect([more, why(await h.nothing(() => h.ask(more)))]).toEqual([
        more,
        expect.stringContaining(says),
      ])
    await h.allow(single({ post: 'nobody' }))
    expect(why(await h.nothing(() => h.ask({ playbook: 'one-step' })))).toContain('还没有人')
  })

  test('换了总入口、暂停：两页归新的用，原来的再用就被拒；它开的照常走', async () => {
    const h = await fresh()
    await h.allow(runs)
    const run = (await h.ask({ playbook: runs.id })).body.data.run_id
    h.edit('dd', { can: ['task_create'] })
    h.set({ role: 'dd' })
    expect(code(await h.nothing(() => h.ask({ playbook: runs.id })))).toBe('not_entry')
    expect((await h.ask({ playbook: runs.id }, 'dd')).status).toBe(201)
    await h.submit(run, 'make')
    expect(h.seatOf(run, 'check').state).toBe('open')
    h.set({ role: 'dd', paused: true })
    expect(code(await h.nothing(() => h.ask({ playbook: runs.id }, 'dd')))).toBe('not_entry')
  })
})

describe('次数和重发', () => {
  test('同一个号：一样的返回原来那次，不论开的是哪种、后来还让不让用；内容或项目不一样的不开', async () => {
    const h = await fresh()
    h.set({}, MORE)
    await h.allow(runs)
    await h.allow(single())
    await h.allow(runs, OPEN, MORE)
    for (const playbook of [runs.id, 'one-step']) {
      const first = { playbook, idempotency_key: `same-${playbook}` }
      const made = (await h.ask(first)).body.data
      h.change(APP, { section: 'playbooks', item: playbook, next: null })
      const again = await h.nothing(() => h.ask(first))
      expect([again.status, again.body.data]).toEqual([200, { ...made, created: false }])
      for (const more of [
        { goal: '做两份' },
        { context: ['还有这个'] },
        { workspace: MORE },
        { playbook: playbook === runs.id ? 'one-step' : runs.id },
        { playbook: undefined, assignee: 'aa' },
      ]) {
        const r = await h.nothing(() => h.ask({ ...first, ...more }))
        expect([more, code(r)]).toEqual([more, 'idempotency_conflict'])
      }
      h.set({ paused: true })
      expect(code(await h.nothing(() => h.ask(first)))).toBe('not_entry')
      h.set({})
    }
  })

  test('只剩一次时同时派一张、开一次：恰好成一样；成的那样原样重发拿回来，不再算次数', async () => {
    const h = await fresh()
    await h.allow(runs)
    for (let i = 1; i < ENTRY_DAILY_RELAYED_MAX; i++)
      expect((await h.ask({ assignee: 'aa' })).status).toBe(201)
    const two = [
      { assignee: 'aa', idempotency_key: 'last-1' },
      { playbook: runs.id, idempotency_key: 'last-2' },
    ]
    const both = await Promise.all(two.map((more) => h.ask(more)))
    expect(both.map((r) => r.status).toSorted()).toEqual([201, 409])
    expect(total(h)).toBe(ENTRY_DAILY_RELAYED_MAX)
    const won = both.findIndex((r) => r.status === 201)
    const again = await h.nothing(() => h.ask(two[won]))
    expect(again.body.data).toEqual({ ...both[won]?.body.data, created: false })
    const lost = await h.nothing(() => h.ask(two[1 - won]))
    expect(why(lost)).toContain('请使用者直接派')
  })

  test('运行占的次数和口头派的合在一起算，第二天重新算；本人开的不算', async () => {
    const h = await fresh()
    await h.allow(runs)
    await h.start(APP, runs)
    expect((await h.ask({ playbook: runs.id })).status).toBe(201)
    for (let i = 1; i < ENTRY_DAILY_RELAYED_MAX; i++)
      expect((await h.ask({ assignee: 'aa' })).status).toBe(201)
    for (const more of [{ playbook: runs.id }, { assignee: 'aa' }])
      expect(code(await h.nothing(() => h.ask(more)))).toBe('dispatch_limit')
    await h.clock.advance(24 * 3_600_000)
    expect((await h.ask({ assignee: 'aa' })).status).toBe(201)
  })
})
