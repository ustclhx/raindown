import { afterEach, expect, test } from 'bun:test'
import { openDatabase, raindownPaths } from '@raindown/core'
import {
  AA,
  BB,
  type Bench,
  BOOK,
  bookText,
  NEAR,
  playbookHub,
  RISK,
  save,
  TERMS,
} from './playbook-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'

/** 真实中枢走一遍（add-playbook-pages 1.9）：只改一页，旧任务照旧过、新任务被退、补齐就过。 */

const roots: string[] = []
const benches: Bench[] = []
afterEach(async () => {
  for (const b of benches.splice(0)) await b.h.stop()
  cleanRoots(roots)
})

test('只改一页就换了要求：旧任务照旧完成，新任务缺一项被退，补上重交即完成；重放一样', async () => {
  const b = await playbookHub(roots)
  benches.push(b)
  const old = await b.open({ assignee: 'aa' })
  await save(b.home, BOOK, bookText({ gives: [RISK] }))
  const next = await b.open({ assignee: 'bb' })

  const a = await b.claim(AA, old)
  const c = await b.claim(BB, next)
  expect(a.brief.playbook.slice(1)).toEqual([`${BOOK} 第1版`, `${TERMS} 第1版`])
  expect(c.brief.playbook.slice(1)).toEqual([`${BOOK} 第2版`, `${TERMS} 第1版`])
  await b.readAll(AA, old)
  await b.readAll(BB, next)

  const passed = await b.submit(AA, old, a.claim_id)
  expect([passed.status, passed.body.data?.submission.status]).toEqual([200, 'done'])
  const refused = await b.submit(BB, next, c.claim_id)
  expect(refused.body.error.code).toBe('submission_rejected')
  expect(refused.body.error.details.problems).toEqual([
    expect.objectContaining({ field: 'risk', code: 'missing' }),
  ])
  const filled = await b.submit(BB, next, c.claim_id, { risk: '没有' })
  expect(filled.body.data?.submission.status).toBe('done')

  // 全程没人要点头。
  const events = await b.h.events()
  expect(events.filter((e) => e.type.startsWith('inbox.'))).toEqual([])
  expect(events.filter((e) => e.type === 'task.auto_accepted').map((e) => e.task_id)).toEqual([
    old,
    next,
  ])

  // 从账本重放：投影和读取记录都一样。
  const tables = async () => {
    const db = await openDatabase(raindownPaths(b.home).ledgerDb)
    try {
      return ['tasks', 'task_claims', 'task_submissions'].map((t) =>
        db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all(),
      )
    } finally {
      db.close()
    }
  }
  const before = [await tables(), await b.reads(old), await b.reads(next)]
  const rebuilt = await b.h.cli.rebuild()
  expect(rebuilt.ok ? null : rebuilt.error).toBeNull()
  expect([await tables(), await b.reads(old), await b.reads(next)]).toEqual(before)
}, 60_000)

test('没读的交不了，没权限的指不了、领不到', async () => {
  const b = await playbookHub(roots)
  benches.push(b)
  const task = await b.open()
  const { claim_id } = await b.claim(AA, task)
  const unread = await b.submit(AA, task, claim_id)
  expect(unread.body.error.code).toBe('submission_rejected')
  expect(unread.body.error.message).toContain(`kb_get {"id":"${BOOK}","task":"${task}"}`)
  expect(unread.body.error.message).toContain(`kb_get {"id":"${TERMS}","task":"${task}"}`)

  const blind = await b.create({ assignee: 'near' })
  expect([blind.status, blind.body.error.code]).toEqual([403, 'pages_unreadable'])
  expect(blind.body.error.message).toContain(BOOK)
  const claim = await b.as(NEAR, 'POST', `/v1/tasks/${task}/claim`, {})
  expect(claim.body.error.code).toBe('pages_unreadable')
}, 60_000)
