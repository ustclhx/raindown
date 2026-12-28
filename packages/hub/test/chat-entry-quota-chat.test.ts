import { expect, test } from 'bun:test'
import { ENTRY_DAILY_CHAT_MAX } from '@raindown/core'
import { codeIn, DAY, entryRig, HERE, send, sends } from './entry-rig.ts'

/** 对话里派的最后一张，同一轮的两份决定抢 100 次（add-conversation 4.3）。 */

/** 四处各跑 25 次，合起来 100 次。 */
const LANES = 4
const nth = Array.from({ length: 100 / LANES }, (_, i) => i)
const ok = <T extends { status: number; text: string }>(r: T): T => {
  if (r.status >= 300) throw new Error(r.text)
  return r
}

test('对话里派：最后一张两份决定同时来，只成一个；满了以后一张都没有', async () => {
  const lane = async () => {
    const s = await entryRig()
    try {
      for (const _ of nth) {
        s.advance(DAY)
        for (let left = ENTRY_DAILY_CHAT_MAX - 1; left > 0; left -= 5) {
          const { pack } = await s.taken('办')
          ok(await s.route(pack, sends(Math.min(5, left), [1])))
        }
        const { pack } = await s.taken('办')
        const before = s.count()
        // 一个角色同时只有一轮，能抢的是同一轮交来的两份不一样的。
        const both = await Promise.all(['aa', 'cc'].map((to) => s.route(pack, [send([1], to)])))
        expect(both.map((r) => r.status === 200).sort()).toEqual([false, true])
        expect(s.count()).toBe(before + 1)
        const late = await s.taken('再办')
        const over = await s.nothing(() => s.route(late.pack, [send([1])]))
        expect(codeIn(over)).toBe('dispatch_limit')
        ok(await s.report(late.pack, { status: 'reply', summary: '好' }))
      }
      expect((await s.entry.setting(HERE))?.today.chat).toBe(ENTRY_DAILY_CHAT_MAX)
    } finally {
      await s.close()
    }
  }
  await Promise.all(Array.from({ length: LANES }, lane))
}, 300_000)
