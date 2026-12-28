import { expect, test } from 'bun:test'
import { ENTRY_DAILY_RELAYED_MAX } from '@raindown/core'
import { codeIn, DAY, entryRig } from './entry-rig.ts'

/** 口头交代的最后一张，两个会话抢 100 次（add-conversation 4.4）。 */

/** 四处各跑 25 次，合起来 100 次。 */
const LANES = 4
const nth = Array.from({ length: 100 / LANES }, (_, i) => i)
const ok = <T extends { status: number; text: string }>(r: T): T => {
  if (r.status >= 300) throw new Error(r.text)
  return r
}

test('口头交代：两个会话同时来，只成一个；到数以后用过的号重发拿回原来那张', async () => {
  const lane = async () => {
    const s = await entryRig()
    try {
      for (const i of nth) {
        s.advance(DAY)
        const first = { goal: `第 ${i} 天`, idempotency_key: s.key() }
        const made = ok(await s.relay(first))
        for (let n = 2; n < ENTRY_DAILY_RELAYED_MAX; n++) ok(await s.relay())
        const before = s.count()
        const both = await Promise.all([s.relay({}, 'demo-bot', 0), s.relay({}, 'demo-bot', 1)])
        expect(both.map(codeIn).sort()).toEqual(['dispatch_limit', undefined])
        expect(s.count()).toBe(before + 1)
        const again = await s.nothing(() => s.relay(first))
        expect([again.status, again.body.data.task]).toEqual([200, made.body.data.task])
        expect(codeIn(await s.nothing(() => s.relay()))).toBe('dispatch_limit')
      }
    } finally {
      await s.close()
    }
  }
  await Promise.all(Array.from({ length: LANES }, lane))
}, 120_000)
