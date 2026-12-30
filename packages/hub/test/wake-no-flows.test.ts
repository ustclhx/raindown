import { afterAll, expect, test } from 'bun:test'
import { createWakeService } from '../src/wake/service.ts'
import { submitDrafts, write } from './connect-ledger-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { createdDraft, minutes, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'
import { type Service, trace } from './wake-no-flows.ts'
import { roundRig } from './wake-round-fixtures.ts'

const roots: string[] = []
afterAll(() => cleanRoots(roots))

/** 接上了工作流，只是一次都没有在跑。 */
const idle: Service = (o) =>
  createWakeService({
    ...o,
    flows: {
      running: () => [],
      waiting: () => {
        throw new Error('没有在跑的，不该来问')
      },
      inbox: () => [],
    },
  })

test('没有工作流在跑、一直发得了：同一串操作，接上工作流以前以后发的通知一条不差', async () => {
  let rings = 0
  let reminded = 0
  for (let seed = 1; seed <= 16; seed++) {
    const before = await trace(roots, seed, createWakeService)
    expect({ seed, log: await trace(roots, seed, idle) }).toEqual({ seed, log: before })
    rings += before.filter((x) => x.includes('/')).length
    reminded += before.filter((x) => x.includes('提醒')).length
  }
  expect(rings).toBeGreaterThan(100)
  expect(reminded).toBeGreaterThan(5)
}, 60_000)

/**
 * 占满时派来一张，名额空出来的时候正好发不了；`restart` 是这时又重启了一次。能发了以后每 30 秒清扫一次，
 * 返回接收端为它收到了几次。
 */
async function recovers(service: Service, how: 'off' | 'secret', restart: boolean) {
  const cleanups: (() => unknown)[] = []
  const secrets = new Map<string, string>()
  const wake = { url: 'secret://bots/demo', body: '{"id":"{{id}}"}', pickup_minutes: 15 }
  const r = await roundRig(roots, cleanups, { aa: { wake } }, { service, secrets })
  const url = `${r.url}/aa`
  const can = (yes: boolean) => {
    if (how === 'off') r.setRole('aa', { wake: yes && wake })
    else if (yes) secrets.set('bots/demo', url)
    else secrets.delete('bots/demo')
  }
  secrets.set('bots/demo', url)
  const plan = { role: 'aa', pickup_minutes: 15 }
  try {
    write(r.store, 0, createdDraft('t-1', { assignee: 'aa', plan }))
    await r.idle()
    write(r.store, 0, roleClaimDraft('t-1', 'aa', 1, T0 + minutes(600)))
    write(r.store, 0, createdDraft('t-2', { assignee: 'aa', plan }))
    await r.idle()
    expect(r.ids()).toHaveLength(1)
    can(false)
    write(r.store, 0, submitDrafts('t-1', 1, 1))
    for (const _ of [1, 2, 3]) {
      await r.advance(30_000)
      r.sweep()
    }
    if (restart) {
      await r.stop()
      await r.boot()
    }
    can(true)
    for (let i = 0; i < 10; i++) {
      r.sweep()
      await r.advance(30_000)
    }
    expect(new Set(r.ids()).size).toBe(r.ids().length)
    return r.ids().length - 1
  } finally {
    for (const c of cleanups.reverse()) await c()
  }
}

for (const how of ['off', 'secret'] as const)
  for (const restart of [false, true])
    test(`派的时候发得了，后来${how === 'off' ? '撤下过通知' : '缺过密钥'}${restart ? '、又重启过' : ''}：能发了补叫一次，只多这一次`, async () => {
      expect(await recovers(createWakeService, how, restart)).toBe(0)
      expect(await recovers(idle, how, restart)).toBe(1)
    })

test('排位提前到能领的份数以内，补叫一次', async () => {
  const calls = async (service: Service) => {
    const cleanups: (() => unknown)[] = []
    const r = await roundRig(roots, cleanups, { aa: { max_active: 2 } }, { service })
    const plan = { role: 'aa', pickup_minutes: 15 }
    const add = (id: string) => write(r.store, 0, createdDraft(id, { assignee: 'aa', plan }))
    try {
      // 三张一起到，只能领两张，第三张先不叫；一张都没领，上限调高。
      r.setRole('aa', { max_active: 2, wake: false })
      for (const id of ['t-1', 't-2', 't-3']) add(id)
      await r.idle()
      r.setRole('aa', { max_active: 2 })
      r.svc.sender.review('aa')
      await r.idle()
      expect(r.ids()).toHaveLength(1)
      r.setRole('aa', { max_active: 3 })
      for (const _ of [1, 2, 3]) {
        r.sweep()
        await r.advance(30_000)
      }
      return r.ids().length
    } finally {
      for (const c of cleanups.reverse()) await c()
    }
  }
  expect(await calls(createWakeService)).toBe(1)
  expect(await calls(idle)).toBe(2)
})
