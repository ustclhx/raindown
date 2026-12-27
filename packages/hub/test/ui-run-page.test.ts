import { afterEach, expect, test } from 'bun:test'
import type { TaskBasis } from '@raindown/core'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { chatBasis, flowTask, RUN, relayedBasis, taskFrom } from './basis-fixtures.ts'
import { WS } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 归运行页管的任务，任务页不给办不了的按钮，写一句去哪儿办（add-task-sharing-rules D2）；
 * "不会通知"那句只对没有来源的角色建单显示（D7）。
 */

const BOT2 = 3
const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const clock = stepClock(Date.parse('2026-12-20T10:00:00.000Z'), 0)
  const e = await uiEnv({ roles: true, clock })
  envs.push(e)
  const { deliverable } = await e.create()
  if (deliverable === null) throw new Error('没有约定')
  let n = 0
  const flow = () =>
    flowTask(e.store, `t-flow-${++n}`, {
      workspace: WS,
      deliverable,
      role: 'bot2',
      basis: { run_id: n === 1 ? RUN : `r-${String(n).padStart(16, '0')}` },
    })
  const claim = async (id: string) =>
    (await e.roleCall(BOT2, 'POST', `/v1/tasks/${id}/claim`, {})).body.data.claim.claim_id as string
  const report = async (id: string, body: object) => {
    const r = await e.roleCall(BOT2, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: await claim(id),
      idempotency_key: 'k-1',
      ...body,
    })
    if (r.status !== 200) throw new Error(r.text)
  }
  /** 角色建的，指给 bot2。 */
  const byRole = (basis?: TaskBasis) =>
    taskFrom(e.store, `t-role-${++n}`, basis, { workspace: WS, deliverable, assignee: 'bot2' })
  const open = async (id: string) => (await e.get(`/ui/tasks/${id}`)).html
  return { e, clock, flow, claim, report, byRole, open }
}

const BUTTONS = [
  'data-form="claim"',
  'data-form="handoff"',
  'data-form="retry"',
  'data-form="return"',
  '/cancel"',
]
const buttons = (html: string) => BUTTONS.filter((b) => html.includes(b))
const notes = (html: string) => html.split('data-run-page').length - 1

test('待领、在做、到期、没做成、做完了：都没有办不了的按钮，只写一句去运行页', async () => {
  const t = await setup()
  const queued = t.flow()
  const failed = t.flow()
  await t.report(failed, { status: 'failed', summary: '做不了', reason: '缺资料' })
  const done = t.flow()
  await t.report(done, { status: 'ready', summary: '好了', fields: { output: '见文档' } })
  const running = t.flow()
  await t.claim(running)
  for (const id of [queued, running, failed, done]) {
    const html = await t.open(id)
    expect([id, buttons(html), notes(html)]).toEqual([id, [], 1])
  }
  t.clock.advance(3 * 60 * 60_000)
  sweepExpiredClaims(t.e.store, t.clock)
  const expired = await t.open(running)
  expect(expired).toContain('data-expired')
  expect([buttons(expired), notes(expired)]).toEqual([[], 1])
  expect(visibleText(expired)).not.toContain('请接管')
  // 正向对照：没有来源的这几处都有按钮。
  const plain = await t.e.create({ assignee: 'bot2' })
  expect(buttons(await t.open(plain.id))).toEqual([
    'data-form="claim"',
    'data-form="handoff"',
    '/cancel"',
  ])
})

test('绕过页面直接提交：留在任务页，写明要去哪次运行，账本不动', async () => {
  const t = await setup()
  const id = t.flow()
  const seq = t.e.store.seq()
  const r = await t.e.post(`/ui/tasks/${id}/cancel`, {}, { handmade: true })
  expect(r.status).toBe(409)
  expect(visibleText(r.html)).toContain(RUN)
  expect(t.e.store.seq()).toBe(seq)
})

test('"不会通知指给的角色"只对没有来源的角色建单显示', async () => {
  const t = await setup()
  const shown = async (id: string) => (await t.open(id)).includes('data-role-created')
  expect(await shown(t.byRole())).toBe(true)
  expect(await shown(t.byRole(chatBasis))).toBe(false)
  expect(await shown(t.byRole(relayedBasis))).toBe(false)
})
