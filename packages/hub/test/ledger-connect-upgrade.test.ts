import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type PinnedDeliverable, trialResult } from '@raindown/core'
import {
  type EventInput,
  type LedgerStore,
  openLedger,
  PROJECTION_KEYS,
  PROJECTION_TABLES,
} from '../src/index.ts'
import {
  answerDrafts,
  at,
  awaitOf,
  awaitOverdueDraft,
  reclaimDraft,
  stateOf,
  submitDrafts,
  tryWrite,
  write,
} from './connect-ledger-fixtures.ts'
import { claimIdOf, must, submissionIdOf, WS } from './ledger-helpers.ts'
import { roleCred, T0 } from './wake-ledger-fixtures.ts'

/**
 * 旧数据目录升级（add-bot-connect 2.1、2.2；task-ledger "旧库升级""旧账本重放"）：用上一版真实写出的账本
 * （`fixtures/claims-v2`），核对原有事件和投影不变、旧任务照新规则接着走，以及升级中途强行停掉不丢不重。
 */

const dirs: string[] = []
const open: LedgerStore[] = []
afterEach(() => {
  for (const s of open.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-claims-v2-'))
  dirs.push(dir)
  const path = join(dir, 'ledger.db')
  copyFileSync(join(import.meta.dir, 'fixtures', 'claims-v2', 'ledger.db'), path)
  return path
}
async function openAt(path: string) {
  const store = await openLedger(path, { now: () => T0 })
  open.push(store)
  return store
}
const NEW_TABLE = 'claim_reports'

/** 直接读库：全部事件、上一版就有的投影（不含新列）、全部定义。不经过 `openLedger`。 */
async function raw(path: string) {
  const db = await openDatabase(path)
  try {
    const all = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[]
    return {
      events: all('SELECT * FROM events ORDER BY seq'),
      projections: Object.fromEntries(
        PROJECTION_TABLES.filter((t) => ![NEW_TABLE, 'flow_runs', 'chat_turns'].includes(t)).map(
          (t) => [
            t,
            all(`SELECT * FROM ${t} ORDER BY ${PROJECTION_KEYS[t]}`).map(
              ({ await_pickup_seq: _new, basis_kind, flow_run, ...row }) => {
                // 后来补的两列（add-task-sharing-rules D1）：旧库还没有，升级后旧任务上都是空的。
                expect([basis_kind ?? null, flow_run ?? null]).toEqual([null, null])
                return row
              },
            ),
          ],
        ),
      ),
      schema: all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'),
    }
  } finally {
    db.close()
  }
}
const names = (s: { schema: Record<string, unknown>[] }) =>
  s.schema.map((d) => `${d.type} ${d.name}`)

test('升级：原有事件逐条不变，投影逐行相同，没有一张变成等它来取；再打开、重建也一样', async () => {
  const path = fixture()
  const before = await raw(path)
  // 夹具真的是旧结构，也真的有各种状态的任务。
  expect(names(before)).not.toContain(`table ${NEW_TABLE}`)
  expect(JSON.stringify(before.schema)).not.toMatch(/reclaimed|await_pickup_seq/)
  expect(before.projections.tasks?.length).toBe(22)
  for (const type of ['task.auto_closed', 'task.auto_accepted', 'task.trial_finished'])
    expect(before.events.some((e) => e.type === type)).toBe(true)

  const store = await openAt(path)
  const upgraded = await raw(path)
  expect(upgraded.events).toEqual(before.events)
  expect(upgraded.projections).toEqual(before.projections)
  expect(store.snapshot().tasks.filter((t) => t.await_pickup_seq !== null)).toEqual([])
  expect(store.awaitPickupCandidates()).toEqual([])
  expect(store.snapshot().claim_reports).toEqual([])
  // 回答后把剩余时间用完的那张：到期时间与升级前相同。
  const expired = store.taskEvents('t-expired').at(-1)
  expect([expired?.type, expired?.ts]).toEqual(['task.claim_expired', at(270)])
  expect(store.taskClaims('t-expired')[0]).toMatchObject({ end_reason: 'expired', due_at: at(270) })
  // 审查任务：交了就结束的、被取代的；自动完成后退回、重新指给 aa 的。
  const claims = (id: string) => store.taskClaims(id).map((c) => c.end_reason)
  expect(claims('t-review-old')).toEqual(['superseded'])
  expect(store.getTask('t-review-done')?.status).toBe('done')
  expect(store.getTask('t-reopened')).toMatchObject({ status: 'queued', claim: null })
  // 有结论的试单：升级前写下的结论，照新的判定重算还是一样。
  const judged = ['t-trial-pass', 't-trial-fail', 't-trial-gone'].map((id) => {
    const events = store.taskEvents(id)
    const end = events.find((e) => e.type === 'task.trial_finished')
    const contract = store.getTask(id)?.contract
    if (end?.type !== 'task.trial_finished' || !contract) throw new Error(`${id} 没有结论`)
    const again = trialResult(
      events.filter((e) => e.seq < end.seq),
      contract,
    )
    return [end.payload.passed, again.passed]
  })
  expect(judged).toEqual([
    [true, true],
    [false, false],
    [false, false],
  ])
  expect([41, 42, 43].map((n) => store.credentialPassedTrial(roleCred('aa', n).id))).toEqual([
    true,
    false,
    false,
  ])
  // 升级好的库与新建的库有同样的表和索引。
  const fresh = join(path, '..', 'fresh.db')
  await openAt(fresh)
  expect(names(upgraded)).toEqual(names(await raw(fresh)))

  const snapshot = store.snapshot()
  must(store.rebuild())
  expect(store.snapshot()).toEqual(snapshot)
  store.close()
  open.shift()
  expect((await openAt(path)).snapshot()).toEqual(snapshot)
})

test('旧任务照新规则接着走：接手、回答后等它来取、旧号续报、试单接手；重建两次逐行相同', async () => {
  const store = await openAt(fixture())
  write(store, 310, reclaimDraft('t-held', 10, 20, 370))
  expect(stateOf(store, 't-held')).toMatchObject({ claim: claimIdOf(20), due: at(370) })
  // 升级前就回答、退回过的，没在等它来取，旧号照常交、也能接手。
  write(store, 310, submitDrafts('t-answered', 2, 20))
  write(store, 310, reclaimDraft('t-returned', 5, 21, 370))
  // 升级前的提问，升级后才回答。
  const seq = write(store, 310, answerDrafts('t-asking', { await_pickup: awaitOf() }))
  write(store, 325, awaitOverdueDraft('t-asking', seq, 3))
  write(store, 326, submitDrafts('t-asking', 3, 22))
  expect(stateOf(store, 't-asking')).toMatchObject({ status: 'verifying', overdue_seq: null })
  write(store, 327, reclaimDraft('t-trial', 9, 23, null, same))
  const snapshot = store.snapshot()
  for (let i = 0; i < 2; i++) {
    must(store.rebuild())
    expect(store.snapshot()).toEqual(snapshot)
  }
})

/** 旧夹具里 `t-trial` 那一轮：领取 9 看过主任务，还没交。下面都用同一份凭据。 */
const RUN = 'tr-0123456789ab'
const same = { credential: roleCred('aa', 9) }
const observe = (claim: number, step: string) =>
  ({
    type: 'task.trial_observed',
    task_id: 't-trial',
    workspace: WS,
    payload: { run_id: RUN, step, claim_id: claimIdOf(claim) },
  }) as EventInput
const finishTrial = (passed: boolean) =>
  ['t-trial', 't-decoy'].map(
    (id, i) =>
      ({
        type: 'task.trial_finished',
        task_id: id,
        workspace: WS,
        payload: { run_id: RUN, part: i === 0 ? 'main' : 'decoy', passed, reason: 'submitted' },
      }) as EventInput,
  )
/** 照任务里固定的那份约定交：旧任务存的是建它时的文字，和现在代码里的可以不同。 */
const sheet = (store: LedgerStore, claim: number) => {
  const created = store.taskEvents('t-trial').find((e) => e.type === 'task.created')
  const payload = created?.payload as { deliverable: PinnedDeliverable } | undefined
  if (!payload) throw new Error('样例账本里没有 t-trial')
  const pinned = payload.deliverable
  const confirm = pinned.spec.checks.find((c) => c.checker === 'human_confirm')
  const [sub, checked] = submitDrafts('t-trial', claim, 60, 'aa', {
    ...same,
    deliverable_version: pinned.version,
    fields: [
      { name: 'code', type: 'text', text: 'Ab12Cd' },
      { name: 'denied', type: 'text', text: 'not_found' },
    ],
  }) as [EventInput, EventInput]
  const results = [
    { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
    {
      index: 1,
      checker: 'human_confirm',
      phase: 'review',
      outcome: 'needs_human',
      prompt: confirm?.params.prompt,
    },
  ]
  return [
    sub,
    { ...checked, payload: { submission_id: submissionIdOf(60), results } } as EventInput,
  ]
}

test.each([
  ['接手后重新做齐两项观察：通过', ['read_allowed', 'read_denied'], true],
  ['接手前看过主任务，接手后只补另一项：接手前的不算，不通过', ['read_denied'], false],
  ['接手后什么都没看就交：不通过', [], false],
] as const)('试单%s；重建后结论不变', async (_name, steps, passed) => {
  const store = await openAt(fixture())
  write(store, 310, reclaimDraft('t-trial', 9, 50, null, same))
  for (const step of steps) must(tryWrite(store, 311, [observe(50, step)], { actor: 'hub' }))
  write(store, 312, sheet(store, 50))
  // 写反的结论不收。
  const wrong = tryWrite(store, 313, finishTrial(!passed), { actor: 'hub' })
  expect(wrong.ok || wrong.error.message).toContain('重算的结果不一致')
  must(tryWrite(store, 313, finishTrial(passed), { actor: 'hub' }))
  const facts = () => [
    store.snapshot(),
    store.getTask('t-trial')?.status,
    store.credentialPassedTrial(roleCred('aa', 9).id),
  ]
  const before = facts()
  expect(before.slice(1)).toEqual([passed ? 'done' : 'cancelled', passed])
  for (let i = 0; i < 2; i++) {
    must(store.rebuild())
    expect(facts()).toEqual(before)
  }
})

test('升级中途强行停掉：数据和结构都还是旧的；再启动就升级好，不丢不重', async () => {
  const path = fixture()
  const before = await raw(path)
  const whole = fixture()
  const expected = (await openAt(whole)).snapshot()
  // 刚删掉一张表、重放开头、重放中间、提交之前。
  for (const point of ['1', '30', '150', 'commit']) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'ledger-upgrade-crash.ts')], {
      env: { ...process.env, LEDGER: path, POINT: point },
      stdout: 'ignore',
      stderr: 'pipe',
    })
    await child.exited
    expect([point, child.signalCode, await new Response(child.stderr).text()]).toEqual([
      point,
      'SIGKILL',
      '',
    ])
    expect([point, await raw(path)]).toEqual([point, before])
  }
  const store = await openAt(path)
  expect(store.snapshot()).toEqual(expected)
  expect((await raw(path)).events).toEqual(before.events)
}, 30_000)
