import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { openDatabase } from '@raindown/core'
import type { EventInput } from '../src/index.ts'
import { type Env, WS } from './delivery-fixtures.ts'
import { claimIdOf, must } from './ledger-helpers.ts'
import { normBench as bench, DOER, EDITOR, LEGAL, type NormBench } from './norm-review-fixtures.ts'

/** 规范复核写入账本时的核对（add-playbook-pages，task-ledger）：程序写错时整批不写；重建前后一样。 */

setDefaultTimeout(60_000)
const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})
const normBench = (norms: Record<string, string | null>) => bench(envs, norms)
const MET = ['做到了', '写得清楚'] as const
const UNMET = ['没做到', '没写数字从哪来'] as const

const draft = (type: string, task_id: string, payload: object) =>
  ({ type, task_id, workspace: WS, payload }) as EventInput
const completed = (task: string, submission_id: string) =>
  draft('task.auto_accepted', task, { submission_id })
const returned = (task: string, submission_id: string) =>
  draft('task.returned', task, { submission_id, reason: '规范没做到' })
const cancelled = (task: string) => draft('task.cancelled', task, { reason: '到时间没人来领' })
/** 写不进去，说法里有 `why`，一条也没多。 */
function refused(b: NormBench, drafts: EventInput[], why: string, actor = 'hub') {
  const seq = b.e.store.seq()
  const r = b.e.store.appendMany(drafts, { actor })
  expect([why, r.ok, b.e.store.seq()]).toEqual([why, false, seq])
  expect((r as { error: { message: string } }).error.message).toContain(why)
}
/** 已经交完的一张复核写下的三条事件，换成另一张的编号。 */
function ending(b: NormBench, done: string, open: string, claim_id: string): EventInput[] {
  const submission_id = `s-${'e'.repeat(16)}`
  return b.e
    .events(done)
    .filter((e) => ['task.submitted', 'task.checked', 'task.auto_closed'].includes(e.type))
    .map((e) => {
      const payload = { ...(e.payload as Record<string, unknown>) }
      if ('submission_id' in payload) payload.submission_id = submission_id
      if ('claim_id' in payload) payload.claim_id = claim_id
      if ('task' in payload) payload.task = open
      if ('by_submission' in payload) payload.by_submission = submission_id
      if ('idempotency_key' in payload) payload.idempotency_key = 'other'
      return draft(e.type, open, payload)
    })
}

describe('自动完成和退回', () => {
  test('复核没结束不能完成；拿旧的那一份也不能', async () => {
    const b = await normBench({ tidy: 'editor' })
    const { task, receipt } = await b.sent()
    refused(b, [completed(task, receipt.submission_id)], '规范还没核完')
    b.must(
      await b.e.post(`/v1/tasks/${task}/return`, {
        submission_id: receipt.submission_id,
        reason: '换个写法',
      }),
    )
    const claim_id = await b.claim(DOER, task)
    b.must(await b.submit(DOER, task, claim_id, '第二版'))
    refused(b, [completed(task, receipt.submission_id)], '待验收的结果单')
  })

  test('有核不了或没核成的不能退回，也不能完成', async () => {
    const b = await normBench({ tidy: 'editor', words: 'legal' })
    const { task, receipt } = await b.sent()
    const { editor, legal } = b.open(task) as Record<string, string>
    b.must(await b.judge(EDITOR, editor as string, [UNMET]))
    const sub = receipt.submission_id
    const why = '中枢只在规范都核完、有没做到的、没有没核成的时候退回'
    refused(b, [returned(task, sub)], why)
    refused(b, [cancelled(legal as string), returned(task, sub)], why)
    refused(b, [cancelled(legal as string), completed(task, sub)], '不能自动完成')
    must(b.e.store.appendMany([cancelled(legal as string)], { actor: 'hub' }))
    expect(await b.stage(task)).toBe('waiting-human-review')
  })

  test('第三次不能再由中枢退回', async () => {
    const b = await normBench({ tidy: 'editor' })
    const first = await b.sent()
    const { task } = first
    let { claim_id } = first
    for (const _ of [1, 2]) {
      b.must(await b.judge(EDITOR, b.open(task).editor as string, [UNMET]))
      claim_id = await b.claim(DOER, task)
      b.must(await b.submit(DOER, task, claim_id))
    }
    b.must(await b.judge(EDITOR, b.open(task).editor as string, [UNMET]))
    const sub = b.e.store.pendingSubmission(task)?.submission_id as string
    refused(b, [returned(task, sub)], '最多两次')
  })

  test('最后一份结束，处置要在同一批；处置要紧跟在它后面', async () => {
    const b = await normBench({ tidy: 'editor' })
    const model = await b.sent()
    const done = b.open(model.task).editor as string
    b.must(await b.judge(EDITOR, done, [MET]))
    const { task, receipt } = await b.sent()
    const review = b.open(task).editor as string
    const end = ending(b, done, review, await b.claim(EDITOR, review))
    // 交的那一条由角色写，后面两条和处置由中枢写。
    const write = (drafts: EventInput[]) =>
      b.e.store.appendMany(drafts, {
        actor: 'hub',
        actors: drafts.map((d) => (d.type === 'task.submitted' ? 'role:editor' : undefined)),
      })
    const seq = b.e.store.seq()
    expect(write(end)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('要在同一批里把原任务完成或退回') },
    })
    expect(b.e.store.seq()).toBe(seq)
    must(write([...end, completed(task, receipt.submission_id)]))
    expect(b.status(task)).toBe('done')
  })

  test('原任务不再等验收时没有收掉复核：不收', async () => {
    const b = await normBench({ tidy: 'editor' })
    const { task, receipt } = await b.sent()
    const sub = receipt.submission_id
    const why = '要在同一批里取消它没结束的规范复核'
    refused(
      b,
      [draft('task.accepted', task, { submission_id: sub, self_confirmed: false })],
      why,
      'user',
    )
    refused(b, [returned(task, sub)], why, 'user')
    refused(b, [draft('task.cancelled', task, {})], why, 'user')
  })
})

describe('复核任务自己', () => {
  /** 一张要开的复核，照中枢真写过的那一条改。 */
  async function made() {
    const b = await normBench({ tidy: 'editor' })
    const { task, receipt } = await b.sent()
    const review = b.open(task).editor as string
    const [created] = b.e.events(review)
    const payload = created?.payload as Record<string, unknown> & {
      contract: Record<string, unknown>
      knowledge: { norms: unknown[] }
    }
    const again = (over: Record<string, unknown>) =>
      draft('task.created', 't-20261024-000000-abcdef', { ...payload, ...over })
    return { b, task, receipt, review, payload, again }
  }

  test('建单：每份结果每个角色只开一张，只读，只指给规范里写的角色，只带要它核的那几条', async () => {
    const { b, task, payload, again } = await made()
    refused(b, [again({})], '只开一张规范复核')
    refused(b, [again({ readonly: undefined })], '必须是只读的')
    const other = {
      contract: { ...payload.contract, assignee: 'legal' },
      wake_plan: { role: 'legal', pickup_minutes: 60 },
    }
    refused(b, [again(other)], '指给原任务的规范里写的角色')
    refused(b, [again({ knowledge: { ...payload.knowledge, norms: [] } })], '只带要这个角色核的')
    refused(
      b,
      [again({ basis: { kind: 'norm_review', task, submission_id: `s-${'0'.repeat(16)}` } })],
      '当前待验收的那份结果单',
    )
    refused(b, [again({})], '', 'user')
  })

  test('不能指给交这份结果的角色自己：整批不写；已经写进去的，重建也不认', async () => {
    const { b, review: model, payload } = await made()
    b.must(await b.judge(EDITOR, model, [MET]))
    // 规范指给 editor，这一份也是 editor 交的：服务没有开复核。
    const id = (await b.e.create({ owner_sign_off: false })).id
    const submission_id = b.must(await b.submit(EDITOR, id, await b.claim(EDITOR, id))).submission
      .submission_id as string
    expect(b.open(id)).toEqual({})
    const self = 't-20261024-000000-abcdef'
    const bad = draft('task.created', self, {
      ...payload,
      basis: { kind: 'norm_review', task: id, submission_id },
    })
    const claimed = b.e.events(model).find((e) => e.type === 'task.claimed')
    const claim_id = claimIdOf(9)
    const drafts = [
      bad,
      draft('task.claimed', self, { ...(claimed?.payload as object), claim_id }),
      ...ending(b, model, self, claim_id),
      completed(id, submission_id),
    ]
    const before = b.e.store.snapshot()
    const r = b.e.store.appendMany(drafts, {
      actor: 'hub',
      actors: drafts.map((d) =>
        d.type === 'task.claimed' || d.type === 'task.submitted' ? 'role:editor' : 'hub',
      ),
    })
    expect(r).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('不能指给交这份结果的角色自己') },
    })
    expect(b.e.store.snapshot()).toEqual(before)

    const db = await openDatabase(b.e.ledgerPath)
    db.prepare(
      'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      new Date(b.e.clock.peek()).toISOString(),
      bad.type,
      WS,
      self,
      'hub',
      JSON.stringify(bad.payload),
    )
    db.close()
    expect(b.e.store.rebuild()).toMatchObject({
      ok: false,
      error: { code: 'ledger_inconsistent' },
    })
    expect(b.e.store.snapshot()).toEqual(before)
  })

  test('领取：只有指定的角色；不能换手，不能重新排队', async () => {
    const { b, review } = await made()
    const claim = (claimant: string, credential: object) =>
      draft('task.claimed', review, {
        claim_id: claimIdOf(9),
        claimant,
        credential,
        due_at: claimant === 'user' ? null : '2026-10-25T00:00:00.000Z',
      })
    refused(b, [claim('user', { kind: 'user' })], '只能由指定的角色 editor 领取', 'user')
    const token = { kind: 'role', credential_id: 'tok_000000000003' }
    refused(b, [claim('role:bot2', token)], '', 'role:bot2')
    b.must(await b.e.post(`/v1/tasks/${review}/cancel`))
    refused(b, [draft('task.requeued', review, { reason: 'retry' })], '', 'user')
  })

  test('没人来领要同批取消', async () => {
    const { b, task, review } = await made()
    const [created] = b.e.events(review)
    b.e.clock.advance(3 * 60 * 60_000)
    const overdue = draft('task.pickup_overdue', review, {
      queued_seq: created?.seq,
      role: 'editor',
    })
    refused(b, [overdue], '要在同一批里紧接着取消')
    must(b.e.store.appendMany([overdue, cancelled(review)], { actor: 'hub' }))
    expect(b.settle(task)?.norms).toMatchObject([{ why: '到时间没来领' }])
  })
})

test('重建投影：完成、退回、等使用者、签收、正在核的，前后逐项相同', async () => {
  const b = await normBench({ tidy: 'editor', words: 'legal' })
  const both = async (picks: readonly (readonly [string, string])[]) => {
    const s = await b.sent()
    const { editor, legal } = b.open(s.task) as Record<string, string>
    b.must(await b.judge(EDITOR, editor as string, [picks[0] ?? MET]))
    b.must(await b.judge(LEGAL, legal as string, [picks[1] ?? MET]))
    return s.task
  }
  await both([MET, MET])
  await both([UNMET, MET])
  await both([UNMET, ['核不了', '看不到原始数据']])
  const signed = await b.sent()
  b.must(
    await b.e.post(`/v1/tasks/${signed.task}/accept`, {
      submission_id: signed.receipt.submission_id,
    }),
  )
  const open = await b.sent()
  b.must(await b.judge(EDITOR, b.open(open.task).editor as string, [MET]))
  const look = async () => {
    const tasks = b.e.store.listTasks({ limit: -1 })
    return {
      tasks,
      settled: tasks.map((t) => [t.id, b.settle(t.id), b.open(t.id)]),
      stages: await Promise.all(tasks.map((t) => b.stage(t.id))),
    }
  }
  const before = await look()
  expect(before.tasks.map((t) => t.status).toSorted()).toContain('running')
  must(b.e.store.rebuild())
  expect(await look()).toEqual(before)
  expect(b.open(open.task)).toEqual({ legal: expect.any(String) })
})
