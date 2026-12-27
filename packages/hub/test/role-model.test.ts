import { afterAll, beforeAll, expect, test } from 'bun:test'
import { callMsg, type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'
import { cleanRoots, roleRecord, roleSecret } from './roles-fixtures.ts'

/** 使用者填的模型只给使用者看（add-flows D7；role-registry），经真实中枢。 */

const MODEL = 'model-of-aa'
const roots: string[] = []
let h: EntryHub
beforeAll(async () => {
  h = await startEntryHub(roots, {
    principals: { aa: { name: '示例', kind: 'automated', workspaces: ['ws/demo'], can: [] } },
    registry: [roleRecord(2, 'aa', 'automated')],
  })
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

test('本人能填、能看、能清；角色自己的绑定、任务说明里都没有', async () => {
  const token = roleSecret(2)
  const edited = await h.user('/v1/roles/aa', { model: MODEL })
  expect([edited.status, edited.body.data.role.model]).toEqual([200, MODEL])
  expect(JSON.stringify((await h.user('/v1/roles/aa')).body.data.role)).toContain(MODEL)
  await h.user('/v1/delivery-tasks', { goal: '写一份', workspace: 'ws/demo', assignee: 'aa' })
  const seen = [
    await (
      await fetch(`${h.hub.url}/v1/binding`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).text(),
    (await h.rpc(callMsg('task_claim', {}), { token })).text,
    (await h.rpc(callMsg('task_list', {}), { token })).text,
  ]
  expect(seen[0]).toContain('"aa"')
  expect(seen[1]).toContain('claim_id')
  for (const text of seen) expect(text).not.toContain(MODEL)
  const cleared = await h.user('/v1/roles/aa', { model: '' })
  expect(cleared.body.data.role).not.toHaveProperty('model')
})
