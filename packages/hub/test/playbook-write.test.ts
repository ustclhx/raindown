import { afterEach, expect, test } from 'bun:test'
import { writeKnowledge } from '@raindown/core'
import { WS } from './delivery-fixtures.ts'
import {
  approveKb,
  CURATOR,
  commits,
  fingerprintKb,
  type KbEnv,
  kbEnv,
  ledgerState,
  NARROW,
  proposedKb,
  proposeKb,
} from './kb-diff-fixtures.ts'
import { BOOK, bookText, noteText, TERMS } from './playbook-fixtures.ts'

/** 写错的“怎么跑”进不了库：本人写、角色提、批准，三个入口各一错一对（add-playbook-pages P1）。 */

const envs: KbEnv[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})
async function start() {
  const e = await kbEnv()
  envs.push(e)
  const save = (id: string, content: string | null) =>
    writeKnowledge(e.home, { id, content }, { actor: 'user' })
  e.must(await save(TERMS, noteText('活跃：七天内登录过', { workspace: WS })))
  return { e, save }
}
const FILE = BOOK
const good = bookText({ workspace: WS })
/** 键写错、类型写错、必读页不存在，三处。 */
const bad = bookText({
  workspace: WS,
  gives: ['{ name: risk, label: 风险, type: enum, requierd: true }'],
  reads: ['internal/nope'],
})
const SAID = ['requierd', 'enum', 'internal/nope']

test('本人写：三处一次列全，各写明第几行，brain 没有提交；写对的存得进', async () => {
  const { e, save } = await start()
  const before = await commits(e)
  const r = await save(BOOK, bad)
  if (r.ok) throw new Error('不该存进去')
  const { issues } = r.error.details as { issues: { field: string; message: string }[] }
  expect([r.error.code, issues.length]).toEqual(['validation_failed', 3])
  expect(issues.every((i) => /^第 \d+ 行$/.test(i.field))).toBe(true)
  const text = JSON.stringify(issues)
  expect(SAID.map((s) => text.includes(s))).toEqual([true, true, true])
  expect(text).toContain('choice')
  expect(await commits(e)).toBe(before)
  e.must(await save(BOOK, good))
  expect(await commits(e)).toBe(before + 1)
})

test('角色提：同样三处当场拒绝，不进收件箱；写对的提得上来', async () => {
  const { e } = await start()
  const before = await commits(e)
  const r = await proposeKb(e, CURATOR, FILE, bad)
  expect([r.body.error?.code, SAID.every((s) => r.text.includes(s))]).toEqual([
    'validation_failed',
    true,
  ])
  expect(e.store.listInboxItems({ state: 'open' })).toEqual([])
  expect(await commits(e)).toBe(before)
  await proposedKb(e, CURATOR, FILE, good)
})

test('角色提：必读页不存在和它看不到，回答除标识外逐字节相同', async () => {
  const { e, save } = await start()
  e.must(await save('internal/secret', noteText('别人的', { workspace: 'ws/website-saas' })))
  const say = async (id: string) => {
    const r = await proposeKb(e, NARROW, FILE, bookText({ workspace: WS, reads: [id] }))
    return [r.status, r.text.replaceAll(id, 'X')]
  }
  const [hidden, missing] = [await say('internal/secret'), await say('internal/absent')]
  expect(hidden).toEqual(missing)
  expect(hidden[1]).toContain('或者你看不到它')
})

test('批准：提上来以后必读页被取代了，批准被拒、brain 不变；没变的批得进', async () => {
  const { e, save } = await start()
  const id = await proposedKb(e, CURATOR, FILE, good)
  e.must(await save('internal/new-terms', noteText('新的', { workspace: WS })))
  e.must(
    await save(TERMS, noteText('旧的', { workspace: WS, superseded_by: 'internal/new-terms' })),
  )
  const before = await commits(e)
  const refused = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
  expect(refused.body.ok).toBe(false)
  expect(JSON.stringify(refused.body.error)).toContain('已经被取代')
  expect([await commits(e), ledgerState(e.store, id).approved]).toEqual([before, 0])

  const fresh = await proposedKb(
    e,
    CURATOR,
    FILE,
    bookText({ workspace: WS, reads: ['internal/new-terms'] }),
  )
  expect((await approveKb(e, fresh, { fingerprint: await fingerprintKb(e, fresh) })).body.ok).toBe(
    true,
  )
  expect(await commits(e)).toBeGreaterThan(before)
})
