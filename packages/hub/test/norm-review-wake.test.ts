import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { writeKnowledge } from '@raindown/core'
import { must } from './ledger-helpers.ts'
import { normText, reviewedBy } from './norm-review-fixtures.ts'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'
import {
  type Json,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  WS,
} from './wake-hub-fixtures.ts'

/** 规范复核在真实的中枢上走一遍（add-playbook-pages P7）：谁收到通知，使用者什么时候才被打扰。 */

setDefaultTimeout(60_000)
const roots: string[] = []
let h: WakeHub | undefined
let receiver: WakeReceiver | undefined
afterEach(async () => {
  await h?.stop()
  receiver?.stop()
  cleanRoots(roots)
})

test('交了通知复核的人，没有找使用者；没做到通知做的人来改；它没来取才提醒使用者，写明是自动退回的', async () => {
  const rx = startReceiver()
  receiver = rx
  const hub = await startWakeHub(roots, [
    { id: 'writer', n: 2, wake: { url: rx.url('writer'), pickup_minutes: 15 } },
    { id: 'editor', n: 3, wake: { url: rx.url('editor'), pickup_minutes: 15 } },
  ])
  h = hub
  must(
    await writeKnowledge(
      hub.home,
      { id: 'norms/tidy', content: normText(reviewedBy('editor')) },
      { actor: 'user' },
    ),
  )
  const call = async (secret: string, method: string, path: string, body?: unknown) => {
    const r = await hub.call(method, path, secret, body)
    if (!r.body?.ok) throw new Error(`${path} ${r.status} ${JSON.stringify(r.body)}`)
    return r.body.data as Json
  }
  const inbox = async (): Promise<Json[]> =>
    (await call(hub.userToken, 'GET', '/v1/inbox?state=open')).items
  const made = await call(hub.userToken, 'POST', '/v1/delivery-tasks', {
    goal: '整理对比',
    workspace: WS,
    assignee: 'writer',
    owner_sign_off: false,
  })
  const { id } = made.task
  await rx.nth('writer', 1)
  const [writer, editor] = [roleSecret(2), roleSecret(3)]
  const mine = await call(writer, 'POST', '/v1/tasks/claim-next', {})
  await call(writer, 'POST', `/v1/tasks/${id}/report`, {
    claim_id: mine.claim.claim_id,
    status: 'ready',
    summary: '写好了',
    fields: { output: '见文档' },
  })
  await rx.nth('editor', 1)
  expect(await inbox()).toEqual([])
  expect((await hub.events()).filter((e: Json) => e.type.startsWith('inbox.'))).toEqual([])

  const review = await call(editor, 'POST', '/v1/tasks/claim-next', {})
  expect(review.brief.id).not.toBe(id)
  await call(editor, 'POST', `/v1/tasks/${review.brief.id}/report`, {
    claim_id: review.claim.claim_id,
    status: 'ready',
    summary: '核过了',
    fields: { n1_result: '没做到', n1_reason: '没写来源' },
  })
  await rx.nth('writer', 2)
  expect(await inbox()).toEqual([])

  await hub.clock.advance(16 * 60_000)
  const [item, ...more] = await inbox()
  expect(more).toEqual([])
  expect(item?.body).toContain('它交的结果有规范没做到，自动退回了')
  expect(item?.body).not.toContain('你在')
})
