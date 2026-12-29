import { afterAll, beforeAll, expect, test } from 'bun:test'
import { writeKnowledge } from '@raindown/core'
import { type FlowLive, flowLive, LIVE_PEOPLE } from './flow-live.ts'
import { must } from './ledger-helpers.ts'
import { type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'
import { normText, reviewedBy } from './norm-review-fixtures.ts'
import { cleanRoots, commitPrincipals, roleRecord } from './roles-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'

/** 工作流里才出现要由角色核的规范（add-playbook-pages P8）：对着真在监听的中枢，看运行页和那一步的任务页怎么说。 */

const WS = 'ws/demo'
const roots: string[] = []
let h: EntryHub
let f: FlowLive
beforeAll(async () => {
  const file = (p: object) => ({
    kind: 'automated',
    workspaces: [WS],
    max_active: 20,
    claim_minutes: 10_080,
    ...p,
  })
  h = await startEntryHub(roots, {
    principals: Object.fromEntries(Object.entries(LIVE_PEOPLE).map(([id, p]) => [id, file(p)])),
    registry: Object.keys(LIVE_PEOPLE).map((id, i) => roleRecord(i + 1, id, 'automated')),
    hub: { clock: new FakeClock(new Date(2026, 11, 28, 10).getTime()) },
  })
  commitPrincipals(h.home)
  f = await flowLive({ url: h.hub.url, userToken: h.userToken, people: LIVE_PEOPLE })
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

test('合稿那一步带着要角色核的规范：交了停下来等你，写明哪条、由谁核；就用这一版就接着走', async () => {
  const flow = await f.addFlow(WS, 'three-drafts', {
    'who.writer.1': 'aa',
    'who.writer.2': 'bb',
    'who.writer.3': 'cc',
    'who.lead.1': 'demo-bot',
    'who.reviewer.1': 'bb',
  })
  const run = await f.start(flow, '写一份方案')
  const plan = { plan: '# 方案\n\n写完了', unsure: '没有' }
  for (const who of ['aa', 'bb']) await f.submit(await f.claim(who), '写好了', plan)
  must(
    await writeKnowledge(
      h.home,
      { id: 'norms/tidy', content: normText(reviewedBy('cc')) },
      { actor: 'user' },
    ),
  )
  await f.submit(await f.claim('cc'), '写好了', plan)
  const merge = await f.claim('demo-bot')
  await f.submit(merge, '合好了', { plan: '# 合稿', choices: '取了一份' })

  const said = '要由 示例丙 核，工作流里还不能复核'
  expect((await f.runPage(run)).text).toContain(`规范 norms/tidy ${said}`)
  const step = await f.page(`/ui/tasks/${merge.id}`)
  expect(step.text).toContain(said)
  expect(step.html).not.toContain('data-norm-review=')
  const board = await f.page('/ui/board')
  expect(board.html).toContain(`data-run-id="${run}"`)
  expect((await f.page('/ui/inbox')).text).toMatch(/要由 示例丙.* 核，工作流里还不能复核/)

  await f.decide(run, 'use_as_is', { step: 'merge' })
  expect((await f.runPage(run)).text).not.toContain(said)
  expect((await f.claim('bb')).id).toBeDefined()
}, 60_000)
