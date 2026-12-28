import { expect, test } from 'bun:test'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { sweepPickupOverdue } from '../src/delivery/pickup-overdue.ts'
import { flowBench, HOUR, threeDrafts } from './flow-hub-fixtures.ts'
import { startReceiver } from './wake-hub-fixtures.ts'

/**
 * 设置这一刻读不出来，不等于人不在了（add-flows D3）：这一刻不判人合不合适，不停、不叫、不催，下次清扫再看；
 * 读出来确实不在了才停。
 */

const APP = 'ws/demo-app'
const LATER = '设置暂时读不出来'
const rx = startReceiver()
const fresh = flowBench([APP])
type Hub = Awaited<ReturnType<typeof fresh>>

/** 弄坏的几种办法，各返回怎么弄好。 */
const damaged = (path: string, text: string) => () => {
  const good = readFileSync(path, 'utf8')
  writeFileSync(path, text)
  return () => writeFileSync(path, good)
}
const moved = (path: string) => () => {
  renameSync(path, `${path}.away`)
  return () => renameSync(`${path}.away`, path)
}
const BREAKS: Record<string, (h: Hub) => () => () => void> = {
  项目文件只写了一半: (h) =>
    damaged(join(raindownPaths(h.home).workspaces, 'demo-app.yaml'), 'id: ['),
  角色文件只写了一半: (h) =>
    damaged(join(raindownPaths(h.home).config, 'principals', 'aa.yaml'), 'name: ['),
  角色文件少了几项: (h) =>
    damaged(join(raindownPaths(h.home).config, 'principals', 'aa.yaml'), 'name: 示例甲\n'),
  项目目录一时没有: (h) => moved(raindownPaths(h.home).workspaces),
  角色目录一时没有: (h) => moved(join(raindownPaths(h.home).config, 'principals')),
  整个设置目录一时没有: (h) => moved(raindownPaths(h.home).config),
}

let made = 0
async function hub() {
  const h = await fresh({ wake: true, inbox: true })
  const tag = `u${made++}`
  for (const id of Object.keys(h.people))
    h.edit(id, { wake: { url: rx.url(`${tag}-${id}`), pickup_minutes: 60 } })
  const step = async () => {
    await h.runtime.sweep()
    h.wake?.refreshSlots()
    sweepPickupOverdue(h.store, undefined, h.wake?.waited)
    await h.reactor?.idle()
    h.reactor?.syncFlows()
    while ((h.wake?.sender.activeRoles().length ?? 0) > 0) await Bun.sleep(5)
  }
  return { h, step, count: (id: string) => rx.count(`${tag}-${id}`), nth: rx.nth, tag }
}
const items = (h: Hub) => h.store.listInboxItems({ source: 'flow', limit: -1 })

for (const [how, breaks] of Object.entries(BREAKS))
  test(`${how}：不停、不叫、不催，好了接着走`, async () => {
    const { h, step, count } = await hub()
    const run = await h.start(APP, threeDrafts({ limits: { hours: 24, parallel: 1 } }))
    await step()
    expect(count('aa')).toBe(1)
    const seq = h.store.seq()
    const fix = breaks(h)()
    for (let i = 0; i < 3; i++) {
      h.clock.time += HOUR
      await step()
    }
    expect(h.store.seq()).toBe(seq)
    expect(items(h)).toEqual([])
    expect(h.view(run).pauses).toEqual([])
    expect(['aa', 'bb', 'cc'].map(count)).toEqual([1, 0, 0])
    // 要选人的按钮写明为什么现在点不了，点了也不收。
    const seat = h.view(run).rows.flat()[0]?.seats[0]
    const swap = seat?.offers.find((o) => o.op === 'swap')
    expect(swap?.blocked).toContain(LATER)
    const r = await h.service.decide(
      run,
      { op: 'swap', step: 'draft', seat: 1, to: 'dd' },
      h.view(run).seq,
    )
    expect(r.ok ? '' : r.error.message).toContain(LATER)
    fix()
    await step()
    expect(h.view(run).status).toBe('running')
    // 甲没有因为这一阵再被叫一次；该催的照样催。
    expect(count('aa')).toBe(1)
    expect(h.store.pickupOverdueRounds().map((x) => x.task_id)).toEqual([h.taskOf(run, 'draft', 1)])
  }, 20_000)

/** 每种坏法，提醒里写着去修哪里。 */
const WHERE: Record<string, string> = {
  项目文件只写了一半: '项目文件 config/workspaces/demo-app.yaml',
  角色文件只写了一半: '角色文件 config/principals/aa.yaml',
  角色文件少了几项: '角色文件 config/principals/aa.yaml',
  项目目录一时没有: '整个项目目录（config/workspaces）',
  角色目录一时没有: '整个角色目录（config/principals）',
  整个设置目录一时没有: '整个项目目录（config/workspaces）',
}
for (const [how, breaks] of Object.entries(BREAKS))
  test(`${how}：到了时限照样停下提醒，写明去修哪里；能延长，延长后到时又停`, async () => {
    const { h, step } = await hub()
    const run = await h.start(APP, threeDrafts({ limits: { hours: 24, parallel: 1 } }))
    await step()
    const fix = breaks(h)()
    h.clock.time += 24 * HOUR - 1
    await step()
    expect([items(h), h.view(run).pauses]).toEqual([[], []])
    h.clock.time += 1
    await step()
    const open = () => items(h).filter((i) => i.state === 'open')
    expect(open().map((i) => i.body)).toEqual([expect.stringContaining('24 小时的时限')])
    expect(open()[0]?.body).toContain(`${LATER}：${WHERE[how]}`)
    await step()
    expect(items(h)).toHaveLength(1)
    // 延长不用读人：点了就清掉，到了新的时限再停一次。
    await h.decide(run, { op: 'more_time', hours: 2 })
    await step()
    expect([open(), h.view(run).pauses]).toEqual([[], []])
    h.clock.time += 2 * HOUR
    await step()
    expect(open()).toHaveLength(1)
    // 修好了，还停在时限上，提醒里不再说读不出来。
    fix()
    await step()
    expect(open().map((i) => i.body)).toEqual([expect.not.stringContaining(LATER)])
    await h.decide(run, { op: 'more_time', hours: 2 })
    await step()
    expect(h.view(run).status).toBe('running')
  }, 20_000)

test('已经停着的，读不出来时那条提醒不关、话不改；停掉整次运行照样行', async () => {
  const { h, step } = await hub()
  const run = await h.start(APP, threeDrafts())
  h.edit('aa', { model: undefined })
  await step()
  const before = items(h)
  expect(before).toHaveLength(1)
  const fix = BREAKS.项目文件只写了一半?.(h)() as () => void
  h.clock.time += 60_000
  await step()
  await h.lose(run, 'draft', 2, '额度用完').catch(() => null)
  await step()
  expect(items(h)).toEqual(before)
  expect(h.view(run).pauses).toHaveLength(1)
  await h.decide(run, { op: 'stop' })
  expect(h.view(run).status).toBe('stopped')
  fix()
})

test('读出来确实不在了才停；弄坏的是不相干的人不影响', async () => {
  const { h, step } = await hub()
  const run = await h.start(APP, threeDrafts())
  const dir = join(raindownPaths(h.home).config, 'principals')
  writeFileSync(join(dir, 'dd.yaml'), 'name: [')
  rmSync(join(dir, 'aa.yaml'))
  await step()
  const { pauses } = h.view(run)
  expect(pauses.map((p) => p.message)).toEqual([expect.stringContaining('aa 不在了')])
  expect(items(h)).toHaveLength(1)
})

test('读不出来时开跑、保存、选人都说明原因，不说人不在了', async () => {
  const { h } = await hub()
  const saved = await h.service.save(APP, threeDrafts(), null)
  if (!saved.ok) throw new Error(saved.error.message)
  const go = () =>
    h.service.start({
      workspace: APP,
      flow: 'three-drafts',
      version: saved.data.version,
      ask: '写一份',
      key: 'k1',
    })
  for (const how of ['项目文件只写了一半', '角色文件只写了一半']) {
    const fix = BREAKS[how]?.(h)() as () => void
    for (const r of [await go(), await h.service.save(APP, threeDrafts(), saved.data.version)])
      expect(JSON.stringify(r)).toContain(LATER)
    const people = await h.service.people(APP)
    expect([how, JSON.stringify(people)]).toEqual([how, expect.stringContaining(LATER)])
    fix()
  }
  expect((await go()).ok).toBe(true)
})
