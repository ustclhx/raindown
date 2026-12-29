import { expect, setDefaultTimeout, test } from 'bun:test'
import { writeKnowledge } from '@raindown/core'
import { normHeaderOf, writeKbFile } from '../../core/test/helpers.ts'
import {
  createdSteps,
  type FlowHub,
  flowBench,
  type PageStep,
  threeDrafts,
} from './flow-hub-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { normText, reviewedBy } from './norm-review-fixtures.ts'
import { commitAll } from './playbook-fixtures.ts'

/** 几步之间不能由角色复核规范：开始前就拦；开始时固定下来，途中再改规范不影响这一次。 */

setDefaultTimeout(60_000)
const APP = 'ws/demo-app'
const fresh = flowBench([APP])

const save = async (h: FlowHub, over: Record<string, unknown>, id = 'norms/tidy') =>
  must(await writeKnowledge(h.home, { id, content: normText(over) }, { actor: 'user' }))
const contractNorms = async (h: FlowHub, role: string, task: string) =>
  (await h.good(h.as(role, 'GET', `/v1/tasks/${task}?section=contract`))).knowledge.norms

test('开始时有一步适用要由角色核的规范：拒绝，写明哪一步、哪条、谁核；什么都没写', async () => {
  const h = await fresh({ inbox: true })
  const page = threeDrafts()
  const goal = (page.steps[0] as PageStep).do
  await save(h, reviewedBy('bb'))
  const seq = h.store.seq()
  const r = await h.tryStart(APP, page)
  expect(r).toMatchObject({ ok: false, error: { code: 'norms_unclear' } })
  const { message } = (r as { error: { message: string } }).error
  expect(message).toContain(`「${goal}」这一步适用的规范 norms/tidy 要由 bb 核`)
  expect(must(await h.service.preview(APP, page.id)).blocked).toBe(message)
  expect(h.store.seq()).toBe(seq)

  // 说不清的也不开；改成只提醒就能开。
  writeKbFile(h.home, 'norms/tidy.md', normHeaderOf({ check: '看情况' }), '正文\n')
  await commitAll(h.home)
  const unclear = await h.tryStart(APP, page)
  expect(unclear).toMatchObject({ ok: false, error: { code: 'norms_unclear' } })
  expect((unclear as { error: { message: string } }).error.message).toContain(`「${goal}」`)
  expect(h.store.seq()).toBe(seq)
  writeKbFile(h.home, 'norms/tidy.md', normHeaderOf(), '正文\n')
  await commitAll(h.home)
  expect((await h.tryStart(APP, page)).ok).toBe(true)
})

for (const [how, change] of Object.entries<(h: FlowHub) => Promise<unknown>>({
  途中才要由角色核: (h) => save(h, { ...reviewedBy('cc'), version: 2 }),
  途中写坏: async (h) => {
    writeKbFile(h.home, 'norms/tidy.md', normHeaderOf({ check: '看情况' }), '正文\n')
    await commitAll(h.home)
  },
  途中改了正文: async (h) => {
    writeKbFile(h.home, 'norms/tidy.md', normHeaderOf(), '换了一版\n')
    await commitAll(h.home)
  },
}))
  test(`${how}：这一次照开始时的那一版做完，不停；下一次开始才按新的`, async () => {
    const h = await fresh({ inbox: true })
    writeKbFile(h.home, 'norms/tidy.md', normHeaderOf(), '开始时的正文\n')
    await commitAll(h.home)
    const run = await h.start(APP, threeDrafts())
    for (const n of [1, 2]) await h.submit(run, 'draft', n)
    await change(h)
    await h.submit(run, 'draft', 3)
    const merge = await h.claim(run, 'merge')
    const norms = await contractNorms(h, merge.role, merge.task)
    expect(norms.map((n: { text: string }) => n.text.trim())).toEqual(['开始时的正文'])
    await h.submit(run, 'merge')
    expect(h.store.openNormReviews(merge.task)).toEqual([])
    expect(h.view(run).pauses).toEqual([])
    expect(createdSteps(h, run)).toEqual({ draft: 3, merge: 1, review: 1 })
    const again = await h.tryStart(APP, threeDrafts())
    expect(again.ok).toBe(how === '途中改了正文')
  })
