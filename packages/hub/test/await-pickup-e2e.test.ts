import { afterEach, expect, test } from 'bun:test'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
import {
  finished,
  type Json,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  WS,
} from './wake-hub-fixtures.ts'

/**
 * 使用者回答之后等角色来取，整条路都走真实接口（add-bot-connect D13、D15、D16）：
 * 提问、回答、写下等它来取、发通知、没来取时提醒本人、来取之后提醒自动关闭。
 */

const roots: string[] = []
let h: WakeHub | undefined
let receiver: WakeReceiver | undefined
afterEach(async () => {
  await h?.stop()
  receiver?.stop()
  cleanRoots(roots)
})

test('提问后得到回答：通知一次；到时没来取，收件箱多一条；不带编号来取到新编号后，那一条自动关闭，不再提醒', async () => {
  const rx = startReceiver()
  receiver = rx
  const hub = await startWakeHub(roots, [
    { id: 'aa', n: 1, wake: { url: rx.url('aa'), pickup_minutes: 15 } },
  ])
  h = hub
  const user = async (method: string, path: string, body?: unknown): Promise<Json> => {
    const r = await hub.call(method, path, hub.userToken, body)
    if (!r.body?.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(r.body)}`)
    return r.body.data
  }
  const role = async (path: string, body: unknown = {}): Promise<Json> => {
    const r = await hub.call('POST', path, roleSecret(1), body)
    if (!r.body?.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(r.body)}`)
    return r.body.data
  }
  const { id } = (
    await user('POST', '/v1/delivery-tasks', { goal: '整理对比', workspace: WS, assignee: 'aa' })
  ).task
  await rx.nth('aa', 1)
  expect(await finished(hub, id)).toBe('ok')

  const first = await role('/v1/tasks/claim-next')
  expect(first.brief.id).toBe(id)
  await role(`/v1/tasks/${id}/report`, {
    claim_id: first.claim.claim_id,
    status: 'question',
    summary: '标题用哪个',
    question: '标题用哪个？',
    options: [
      { label: 'A', description: '短' },
      { label: 'B', description: '长' },
    ],
    recommended: 'A',
  })
  // 还在等使用者：来领也领不到，过再久也不算没来取。
  expect((await role('/v1/tasks/claim-next')).kind).toBe('none')
  await hub.clock.advance(60 * 60_000)
  const picks = async (): Promise<Json[]> => {
    const lists = await Promise.all(
      ['open', 'closed'].map((state) => user('GET', `/v1/inbox?state=${state}`)),
    )
    return lists.flatMap((l) => l.items).filter((i: Json) => i.source === 'pick')
  }
  expect([rx.count('aa'), await picks()]).toEqual([1, []])

  const events = async () => (await hub.events()).filter((e) => e.task_id === id)
  const asked = (await events()).findLast((e) => e.type === 'task.blocked')
  await user('POST', `/v1/tasks/${id}/reply`, { block_seq: asked?.seq, text: 'A' })
  const answered = (await events()).find((e) => e.payload.await_pickup !== undefined)
  expect(answered?.payload.await_pickup).toEqual({ role: 'aa', minutes: 15 })
  await rx.nth('aa', 2)

  await hub.clock.advance(14 * 60_000)
  expect(await picks()).toEqual([])
  await hub.clock.advance(2 * 60_000)
  const overdue = (await events()).filter((e) => e.type === 'task.pickup_overdue')
  expect(overdue.map((e) => e.payload)).toEqual([
    { queued_seq: answered?.seq, role: 'aa', claim_id: first.claim.claim_id },
  ])
  const [item, ...rest] = await picks()
  expect([item.title, item.task_id, item.closed, rest]).toEqual([
    '回答后没见它来取：整理对比',
    id,
    null,
    [],
  ])

  const again = await role('/v1/tasks/claim-next')
  expect(again.brief.id).toBe(id)
  expect(again.claim.claim_id).not.toBe(first.claim.claim_id)
  await hub.clock.advance(60 * 60_000)
  const closed = await picks()
  expect(closed.map((i) => [i.id, i.closed?.reason])).toEqual([[item.id, 'task_running']])
  expect((await events()).filter((e) => e.type === 'task.pickup_overdue')).toHaveLength(1)
  // 回答只通知了一次；提醒和来取都不再多发。
  expect(rx.count('aa')).toBe(2)
})
