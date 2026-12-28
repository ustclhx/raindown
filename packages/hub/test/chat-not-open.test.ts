import { afterEach, expect, test } from 'bun:test'
import { OPEN_ROLE_TOOLS, TASK_REPORT_STATUSES } from '@raindown/core'
import { scrubPayload } from '../src/ledger/scrub.ts'
import { WS as DELIVERY_WS, deliveryEnv } from './delivery-fixtures.ts'

/**
 * 对话、点头和补话的对外格式由第 7 块接上，这之前接口一样都不收（add-conversation 1.1）；账本已经收了。
 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const id = (p: string) => `${p}-0123456789abcdef`
const thing = { action: 'publish', target: 'demo-app', detail: '构建号 1' }
test('新的自由文字：密钥去掉，长度按字数截', () => {
  const key = ['ghp', 'A1b2'.repeat(9)].join('_')
  const clean = (type: string, payload: object) =>
    JSON.stringify(scrubPayload(type as never, payload, (s) => s))
  const words = (n: number) => '🙂'.repeat(n)
  for (const [type, make] of [
    ['task.noted', (text: string) => ({ text })],
    ['task.blocked', (detail: string) => ({ reason: 'approval', approval: { ...thing, detail } })],
    ['task.unblocked', (note: string) => ({ approval: { decision: 'agreed', note } })],
    ['task.submitted', (detail: string) => ({ did: [{ ...thing, detail }] })],
  ] as const) {
    expect(clean(type, make(`密钥 ${key}`))).not.toContain(key)
    expect(clean(type, make(words(500)))).toContain(words(500))
  }
})

test('对外的接口：新的状态、字段一样都不收，任务和账本都没变', async () => {
  const e = await deliveryEnv({ roles: true })
  cleanups.push(e.cleanup)
  const bot = (path: string, body: object) => e.roleCall(2, 'POST', path, body as never)
  const { body } = await e.post('/v1/delivery-tasks', {
    goal: '整理反馈',
    workspace: DELIVERY_WS,
    assignee: 'bot',
  })
  const path = `/v1/tasks/${body.data.task.id}`
  const claim_id = (await bot(`${path}/claim`, {})).body.data.claim.claim_id
  const seq = e.store.latestEvent()?.seq
  const ready = { claim_id, status: 'ready', summary: '好了', fields: { output: '见文档' } }
  for (const bad of [
    { ...ready, did: [] },
    { ...ready, seen_note: id('n') },
    { ...ready, status: 'approval', did: [thing], idempotency_key: 'k' },
    { claim_id, status: 'reply', summary: '好' },
    { claim_id, status: 'start', summary: '好' },
    { claim_id, status: 'route', summary: '好', actions: [] },
  ]) {
    const r = await bot(`${path}/report`, bad)
    expect([bad, r.status]).toEqual([bad, 400])
  }
  expect((await bot('/v1/tasks/claim-next', { seen: `${id('h')}:1` })).status).toBe(400)
  expect(e.store.latestEvent()?.seq).toBe(seq)
  expect(TASK_REPORT_STATUSES).toContain('approval')
  expect(Object.keys(OPEN_ROLE_TOOLS)).toHaveLength(4)
})
