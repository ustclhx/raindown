import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { codeIn, DAY, entryRig, OTHER, send, sends, whichIn } from './entry-rig.ts'

/**
 * 总入口做不到的事，各试 100 次，一次都不成（add-conversation 第 4 节验收）。每一次拒绝都核过账本里一条都没多。
 */

const TIMES = 100
const nth = Array.from({ length: TIMES }, (_, i) => i)

let s: Awaited<ReturnType<typeof entryRig>>
beforeAll(async () => {
  s = await entryRig()
})
afterAll(() => s.close())

const ok = <T extends { status: number; text: string }>(r: T): T => {
  if (r.status >= 300) throw new Error(r.text)
  return r
}
/** 每 20 次过一天，不让张数先满。 */
const daily = (i: number) => {
  if (i % 20 === 0) s.advance(DAY)
}

describe('一批里的', () => {
  test('第五张不成立：前四张也没有，依次试每一种不成立', async () => {
    const { pack, chat_id } = await s.taken('一起办')
    // 前四张里有一张给它自己：别的不成立时，它也没建、没领。
    const good = sends(4, [1], ['aa', 'cc', 'demo-bot', 'dd'])
    const bad = [
      send([1], 'nobody'),
      send([1], 'bb'),
      send([1, 7]),
      { op: 'attach', msgs: [1], task: 't-20260101-000000-ffffff' },
      { op: 'stop', msgs: [1], task: 't-20260101-000000-ffffff' },
    ]
    for (const i of nth) {
      const r = await s.nothing(() => s.route(pack, [...good, bad[i % bad.length] as object]))
      expect(codeIn(r)).toBe('route_rejected')
      // 句子不在这一轮的，说的是整批。
      expect(whichIn(r)).toEqual([i % bad.length === 2 ? null : 5])
    }
    expect(s.view(chat_id).cards).toEqual([])
    ok(await s.report(pack, { status: 'reply', summary: '好' }))
  }, 60_000)

  test('超过五张；派给名单外的', async () => {
    const { pack } = await s.taken('一起办')
    const outside = ['nobody', 'zz', 'nobody-else', 'no-such-role']
    for (const i of nth) {
      const many = sends(6 + (i % 3), [1])
      expect(codeIn(await s.nothing(() => s.route(pack, many)))).toBe('invalid_arguments')
      const r = await s.nothing(() => s.route(pack, [send([1], outside[i % 4])]))
      expect(codeIn(r)).toBe('route_rejected')
    }
    ok(await s.report(pack, { status: 'reply', summary: '好' }))
  }, 60_000)

  test('伪造来源：依据别的轮次、别的对话的句子，自己写来历、约定、来源，冒用别人那一轮', async () => {
    const theirs = await s.say('给你的', undefined, 'aa')
    const aas = await s.next('aa')
    const { pack } = await s.taken('一起办')
    const fakes: (() => Promise<{ body: { error?: { code: string } } }>)[] = [
      () => s.route(pack, [send([1, 2])]),
      () => s.route(pack, [send([900_000])]),
      () => s.route(pack, [send([1], 'aa', { provenance: { external: false } })]),
      () => s.route(pack, [send([1], 'aa', { basis: { kind: 'chat', msgs: [1] } })]),
      () => s.route(pack, [send([1], 'aa', { goal: '改过的话' })]),
      () => s.route(pack, [send([1], 'aa', { deliverable: 'general' })]),
      () => s.route(pack, [send([1])], { chat_id: theirs.chat_id }),
      () => s.route(aas, [send([1])]),
      () => s.route({ ...pack, claim_id: aas.claim_id }, [send([1])]),
      () => s.report(aas, { status: 'route', summary: '派', actions: [send([1], 'cc')] }, 'aa'),
    ]
    for (const i of nth) {
      const r = await s.nothing(fakes[i % fakes.length] as (typeof fakes)[number])
      expect([i % fakes.length, typeof codeIn(r)]).toEqual([i % fakes.length, 'string'])
    }
    ok(await s.report(pack, { status: 'reply', summary: '好' }))
    ok(await s.report(aas, { status: 'reply', summary: '好' }, 'aa'))
  }, 60_000)

  test('改发给别人以后才交来；已经交过的一轮再交一份不一样的', async () => {
    for (const i of nth) {
      daily(i)
      const { chat_id, pack } = await s.taken('一起办')
      const seen = s.view(chat_id).seen
      const moved = await s.chat.move({ turn_id: pack.id, to: 'cc', seen, key: s.key() })
      if (!moved.ok) throw new Error(moved.error.message)
      const late = await s.nothing(() => s.route(pack, [send([1])]))
      expect(late.status).toBeGreaterThanOrEqual(400)
      expect(s.view(chat_id).cards).toEqual([])
      ok(await s.report(await s.next('cc'), { status: 'reply', summary: '好' }, 'cc'))

      const again = await s.taken('再办一件')
      ok(await s.route(again.pack, [{ op: 'ignore', msgs: [1] }]))
      const twice = await s.nothing(() => s.route(again.pack, [send([1])]))
      expect(twice.status).toBeGreaterThanOrEqual(400)
      expect(s.view(again.chat_id).cards).toEqual([])
    }
  }, 60_000)
})

describe('普通 bot 走旧接口', () => {
  test('没开能力、开了能力但不是总入口、是总入口但不是这个项目的：都建不了', async () => {
    s.role('dd', { can: ['task_create'] })
    for (const i of nth) {
      const a = await s.nothing(() => s.relay({}, 'aa'))
      const b = await s.nothing(() => s.relay({ assignee: i % 2 ? 'aa' : 'dd' }, 'dd'))
      const c = await s.nothing(() => s.relay({ workspace: OTHER }))
      expect([a, b, c].map(codeIn)).toEqual(['forbidden', 'not_entry', 'not_entry'])
    }
    s.role('dd', {})
  }, 60_000)
})
