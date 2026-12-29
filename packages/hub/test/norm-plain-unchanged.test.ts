import { afterEach, expect, test } from 'bun:test'
import { writeKnowledge } from '@raindown/core'
import { deliveryEnv, type Env } from './delivery-fixtures.ts'
import { normText } from './norm-review-fixtures.ts'

/**
 * 合格的普通任务从交到完成，写下的事件和返回的内容（add-playbook-pages 第 3 组）：加了规范复核之后一样都没变。
 * 期望值是在加复核之前的代码上录的。
 */

const BOT = 2
const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

/** 每次都不同的编号换成固定的记号。 */
const steady = (value: unknown, ids: Record<string, string>): unknown => {
  let text = JSON.stringify(value)
  for (const [name, id] of Object.entries(ids)) text = text.replaceAll(id, `<${name}>`)
  return JSON.parse(text.replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"<ts>"'))
}

test.each([
  ['没有规范', false],
  ['只有提醒的规范', true],
])('%s：交了当场完成，事件和回执与原来一样', async (_name, hint) => {
  const e = await deliveryEnv({ roles: true, reactor: true })
  envs.push(e)
  if (hint)
    e.must(
      await writeKnowledge(e.home, { id: 'norms/tidy', content: normText() }, { actor: 'user' }),
    )
  const task = (await e.create({ owner_sign_off: false })).id
  const claimed = await e.roleCall(BOT, 'POST', `/v1/tasks/${task}/claim`, {})
  const claim = claimed.body.data.claim.claim_id
  const before = e.events(task).length
  const sent = await e.roleCall(BOT, 'POST', `/v1/tasks/${task}/report`, {
    claim_id: claim,
    status: 'ready',
    summary: '写好了',
    fields: { output: '见共享文档第三节' },
    idempotency_key: 'k-1',
  })
  const sub = sent.body.data?.submission?.submission_id
  const ids = { task, claim, sub }
  const events = e
    .events(task)
    .slice(before)
    .map(({ type, actor, payload }) => ({ type, actor, payload }))
  const credential = { id: 'tok_000000000002', role_id: 'bot', kind: 'automated', delegate: false }
  const results = [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }]
  expect(steady(sent.body, ids)).toEqual({
    ok: true,
    data: {
      seq: 3,
      submission: {
        task_id: '<task>',
        claim_id: '<claim>',
        submission_id: '<sub>',
        state: 'auto_accepted',
        duplicate: false,
        status: 'done',
        checks: results,
        waiting: null,
      },
      remaining: 0,
    },
  })
  expect(steady(events, ids)).toEqual([
    {
      type: 'task.submitted',
      actor: 'role:bot',
      payload: {
        submission_id: '<sub>',
        claim_id: '<claim>',
        submit_key: 'k:7c35c5a1785d20704e44d5de4beb81c1fce91b6fe48ed7c3159af6f7f832078b',
        credential,
        on_behalf_of: null,
        digest: '39f4478bdf70882dc5a2508a9ab776e0ff0096685db3b39cf010aaab3f3636e2',
        summary: '写好了',
        fields: [{ name: 'output', type: 'text', text: '见共享文档第三节' }],
        deliverable_version: '6584c6d6fc1d3184',
      },
    },
    { type: 'task.checked', actor: 'hub', payload: { submission_id: '<sub>', results } },
    { type: 'task.auto_accepted', actor: 'hub', payload: { submission_id: '<sub>' } },
  ])
  expect(e.store.listInboxItems({ limit: -1 })).toEqual([])
})
