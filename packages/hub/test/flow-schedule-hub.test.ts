import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { pageText, setPosts } from './flow-page-fixtures.ts'
import { broken, daily, local, MIN, savePageAt, turn } from './flow-schedule-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'
import { startWakeHub, type WakeHub, WS } from './wake-hub-fixtures.ts'

/** 真实中枢里的自己开始：手改后半分钟内登记、停机错过、关得干净（add-playbook-flows F5，2.1、2.2）。 */

setDefaultTimeout(30_000)
const roots: string[] = []
let hub: WakeHub | undefined
afterEach(async () => {
  await hub?.stop()
  hub = undefined
  cleanRoots(roots)
})

const every = async (h: WakeHub) =>
  (await h.events()).flatMap((e) =>
    e.type === 'flow.started' || e.type === 'flow.missed'
      ? [[e.type, e.payload.key, e.payload.reason ?? e.payload.by?.kind]]
      : [],
  )
/** 等账本里有这么多条。 */
async function wait(h: WakeHub, n: number) {
  const deadline = Date.now() + 10_000
  for (;;) {
    const all = await every(h)
    if (all.length >= n) return all
    if (Date.now() > deadline) throw new Error(`只有 ${all.length} 条`)
    await Bun.sleep(5)
  }
}

test('写坏的页手改好、手改了几点，都在半分钟内生效；停机错过的启动后记下，不补开', async () => {
  const clock = new FakeClock(local('2026-12-28T08:00'))
  const h = await startWakeHub(roots, [{ id: 'aa', n: 2, workspaces: [WS, 'ws/global'] }], {
    clock,
  })
  hub = h
  const page = daily({ daily_at: '08:03' })
  await savePageAt(h.home, page.id, broken(page), local('2026-12-28T08:00'))
  setPosts(h.home, WS, page.posts)
  turn(h.home, page.id, local('2026-12-28T08:00'), WS)
  await h.restart()

  // 启动时是坏的，改好后不用重启。
  await savePageAt(h.home, page.id, pageText(page), local('2026-12-28T08:01'))
  const before = clock.pending
  await clock.advance(30_000)
  // 核对要读知识库，和假时钟不同步：登记上了会多一个等着的定时。
  const deadline = Date.now() + 10_000
  while (clock.pending <= before) {
    if (Date.now() > deadline) throw new Error('半分钟以后还没有登记上')
    await Bun.sleep(5)
  }
  await clock.advance(3 * MIN)
  expect(await wait(h, 1)).toEqual([
    ['flow.started', 'every:daily-check:2026-12-28T08:03', 'every'],
  ])

  const later = pageText(daily({ daily_at: '09:00' }))
  await savePageAt(h.home, page.id, later, local('2026-12-28T08:10'))
  await h.hub.stop()
  clock.time = local('2026-12-28T10:00')
  await h.restart()
  expect((await wait(h, 2))[1]).toEqual([
    'flow.missed',
    'every:daily-check:2026-12-28T09:00',
    'not_on_time',
  ])
  const shown = await h.call('GET', '/v1/inbox', h.userToken)
  expect(JSON.stringify(shown.body)).toContain('那时 Raindown 没在运行')
  await h.restart()
  expect(await every(h)).toHaveLength(2)
})
