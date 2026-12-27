import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, taskRev } from '@raindown/core'
import { type EventInput, openLedger } from '../src/index.ts'
import { RETIRED_TABLES } from '../src/ledger/schema.ts'
import { scrubPayload } from '../src/ledger/scrub.ts'
import { UNOPENED } from '../src/ledger/unopened.ts'
import { WS as DELIVERY_WS, deliveryEnv, type Env } from './delivery-fixtures.ts'
import {
  deliveryDrafts,
  must,
  pinnedPlain,
  submissionIdOf,
  sys,
  tempLedger,
} from './ledger-helpers.ts'
import { createdDraft, roleClaimDraft } from './wake-ledger-fixtures.ts'

/** 任务的来源进账本（add-task-sharing-rules 第 1 块）：认得、先一律拒绝；没有来源的照旧。 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const flow = {
  kind: 'flow',
  run_id: `r-${'0'.repeat(15)}1`,
  step: 'merge',
  seat: 1,
  round: 1,
  inputs: [{ step: 'draft', seat: 1, task_id: 't-up', submission_id: submissionIdOf(9) }],
  missing: [],
}
const BASES = [
  { kind: 'chat', chat_id: `h-${'0'.repeat(15)}1`, msgs: [1], via: 'self' },
  { kind: 'relayed', entry: 'demo-bot' },
  flow,
]
const withBasis = (id: string, basis: unknown): EventInput => {
  const draft = createdDraft(id, { assignee: 'aa' })
  return { ...draft, payload: { ...(draft.payload as object), basis } } as EventInput
}

const item = (source: string): EventInput =>
  ({
    type: 'inbox.item_created',
    workspace: 'ws/demo',
    payload: {
      item_id: `${source}.x1`,
      level: 'interrupt',
      source,
      source_ref: 'x1',
      title: '等你',
    },
  }) as EventInput
const run_id = `r-${'0'.repeat(15)}1`
/** 工作流的五种事件（add-flows 1.2），每种一条格式对的。 */
const FLOW_EVENTS = [
  {
    type: 'flow.started',
    payload: {
      run_id,
      flow_id: 'demo-flow',
      version: '0'.repeat(16),
      definition: {
        id: 'demo-flow',
        name: '写一份',
        use_when: '要写一份的时候',
        places: { writer: { who: ['aa'] } },
        limits: { hours: 24, parallel: 4 },
        steps: [{ id: 'draft', by: 'writer', goal: '写', gives: { text: 'doc' } }],
      },
      ask: '写一份',
      key: 'k-1',
    },
  },
  { type: 'flow.decided', payload: { run_id, seen: 1, op: 'stop' } },
  { type: 'flow.paused', payload: { run_id, reason: 'deadline' } },
  { type: 'flow.pause_cleared', payload: { run_id, reason: 'deadline' } },
  { type: 'flow.ended', payload: { run_id, how: 'done' } },
].map((d) => ({ workspace: 'ws/demo', ...d }) as EventInput)
/** 现在还不收的写法，各带一个报错里要有的词。 */
const UNSUPPORTED: [EventInput, string][] = [
  [item('chat'), 'chat'],
  [item('flow'), 'flow'],
  ...FLOW_EVENTS.map((d): [EventInput, string] => [d, d.type]),
]
/** 直接放进事件表，当作更新的版本写下的。 */
const putRaw = async (path: string, drafts: [EventInput, string][]) => {
  const db = await openDatabase(path)
  for (const [d, actor] of drafts)
    db.prepare(
      'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      '2026-12-27T00:00:00.000Z',
      d.type,
      'ws/demo',
      d.task_id ?? null,
      actor,
      JSON.stringify(d.payload),
    )
  db.close()
}

describe('账本先一律拒绝', () => {
  test('两种收件箱来源：连同同批的都不写', async () => {
    const { store, cleanup } = await tempLedger()
    cleanups.push(cleanup)
    must(store.append(createdDraft('t-1', { assignee: 'aa' }), { actor: 'user' }))
    const before = store.snapshot()
    const seq = store.latestEvent()?.seq
    for (const [draft, what] of UNSUPPORTED) {
      const r = store.appendMany([createdDraft('t-same-batch'), draft], sys)
      expect(r).toMatchObject({ ok: false, error: { code: 'invalid_event' } })
      if (!r.ok) expect(r.error.message).toContain(what)
    }
    expect(store.latestEvent()?.seq).toBe(seq)
    expect(store.snapshot()).toEqual(before)
  })

  test('建任务、重试、换手、上报的请求里夹带来源：400、不写；去掉后成功', async () => {
    const e: Env = await deliveryEnv({ roles: true })
    cleanups.push(e.cleanup)
    const seq = () => e.store.latestEvent()?.seq
    const user = (path: string, body: object) => e.post(path, body as Record<string, unknown>)
    const bot = (path: string, body: object) => e.roleCall(2, 'POST', path, body as never)
    /** 先夹带、再去掉。 */
    const both = async (call: typeof user, path: string, body: object, status: number) => {
      const before = seq()
      const bad = await call(path, { ...body, basis: flow })
      expect([path, bad.status, bad.body.error?.code]).toEqual([path, 400, 'invalid_arguments'])
      expect(seq()).toBe(before)
      const good = await call(path, body)
      expect([path, good.status]).toEqual([path, status])
      return good.body.data
    }
    const wanted = { goal: '整理反馈', workspace: DELIVERY_WS, assignee: 'bot' }
    await both(bot, '/v1/delivery-tasks', { goal: '整理反馈', workspace: DELIVERY_WS }, 201)
    const { task } = await both(user, '/v1/delivery-tasks', wanted, 201)
    expect(task).not.toHaveProperty('basis')
    expect(task).not.toHaveProperty('last_claimant')
    const claim = async () =>
      (await bot(`/v1/tasks/${task.id}/claim`, {})).body.data.claim.claim_id as string
    await both(
      bot,
      `/v1/tasks/${task.id}/report`,
      { claim_id: await claim(), status: 'failed', summary: '做不下去', reason: '缺权限' },
      200,
    )
    await both(user, `/v1/tasks/${task.id}/retry`, {}, 200)
    const seen_claim_id = await claim()
    await both(
      user,
      `/v1/tasks/${task.id}/handoff`,
      { mode: 'release', seen_claim_id, stop_confirmed: true },
      200,
    )
    expect(JSON.stringify(e.store.taskEvents(task.id))).not.toContain('"basis":{')
  })

  test('账本里已经有了：重建被拒，任务数据和账本都不变，说清该怎么办', async () => {
    for (const [draft, what] of UNSUPPORTED) {
      const { store, path, cleanup } = await tempLedger()
      try {
        must(store.append(createdDraft('t-1', { assignee: 'aa' }), { actor: 'user' }))
        const before = store.snapshot()
        await putRaw(path, [[draft, 'hub']])
        const seq = store.latestEvent()?.seq
        const r = store.rebuild()
        expect([what, r.ok]).toEqual([what, false])
        if (!r.ok) {
          expect(r.error.code).toBe('ledger_inconsistent')
          expect(r.error.message).toContain(what)
          expect(r.error.message).toContain('请换回')
        }
        expect(store.snapshot()).toEqual(before)
        expect(store.latestEvent()?.seq).toBe(seq)
      } finally {
        cleanup()
      }
    }
  })

  test('账本里已经有了：不用重建的、要重建的都打不开，文件逐字节不变', async () => {
    for (const stale of [false, true])
      for (const [draft, what] of UNSUPPORTED) {
        const { store, dir, path, cleanup } = await tempLedger()
        try {
          must(store.append(createdDraft('t-1', { assignee: 'aa' }), { actor: 'user' }))
          store.close()
          await putRaw(path, [[draft, 'hub']])
          if (stale) {
            // 有不再用的旧表，打开时就要重建。
            const db = await openDatabase(path)
            db.exec(`CREATE TABLE ${RETIRED_TABLES[0]} (id TEXT)`)
            db.close()
          }
          // `-shm` 是各进程共用的内存映像，不是账本内容，每次打开都会变。
          const files = () =>
            readdirSync(dir)
              .filter((f) => !f.endsWith('-shm'))
              .sort()
              .map((f) => [
                f,
                createHash('sha256')
                  .update(readFileSync(join(dir, f)))
                  .digest('hex'),
              ])
          const before = files()
          const opened = await openLedger(path).then(
            (l) => {
              l.close()
              return '打开了'
            },
            (e: Error) => e.message,
          )
          expect(opened).toContain('账本第 2 条是')
          expect(opened).toContain(what)
          expect(opened).toContain('请换回')
          expect(files()).toEqual(before)
        } finally {
          cleanup()
        }
      }
  })
})

test('第几版：交、退回、再交并完成、退回已完成的、报失败、重试，重建后相同', async () => {
  const { store, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  const revs: number[] = []
  const write = (drafts: EventInput[], actors: string[]) => {
    must(store.appendMany(drafts, { actor: 'user', actors }))
    const rev = store.taskRev('t-1')
    expect(rev).toBe(taskRev(store.taskEvents('t-1')))
    revs.push(rev)
  }
  const at = (n: number) =>
    deliveryDrafts('t-1', {
      claim: `c-${n.toString(16).padStart(16, '0')}`,
      submission: submissionIdOf(n),
    }) as unknown as Record<string, EventInput>
  const plain = (d: EventInput) => ({
    ...d,
    payload: { ...(d.payload as object), deliverable_version: pinnedPlain.version },
  })
  const checked = (n: number): EventInput =>
    ({
      type: 'task.checked',
      task_id: 't-1',
      workspace: 'ws/demo',
      payload: {
        submission_id: submissionIdOf(n),
        results: [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }],
      },
    }) as EventInput
  const pick = (n: number, type: string) => at(n)[type] as EventInput
  const created = pick(1, 'task.created')
  const contract = { ...(created.payload as { contract: object }).contract }
  // 退回结果单要停在等验收，自动完成要不用亲自看：两张任务各走一段。
  must(store.append(created, { actor: 'user' }))
  must(store.append(pick(1, 'task.claimed'), { actor: 'user' }))
  write([pick(1, 'task.submitted'), pick(1, 'task.checked')], ['user', 'hub'])
  write([pick(1, 'task.returned')], ['user'])
  expect(revs).toEqual([1, 2])

  const t2 = (d: EventInput) => ({ ...d, task_id: 't-2' }) as EventInput
  const rev2: number[] = []
  const write2 = (drafts: EventInput[], actors: string[]) => {
    must(store.appendMany(drafts.map(t2), { actor: 'user', actors }))
    const rev = store.taskRev('t-2')
    expect(rev).toBe(taskRev(store.taskEvents('t-2')))
    rev2.push(rev)
  }
  write2(
    [
      {
        ...created,
        payload: {
          ...(created.payload as object),
          contract: { ...contract, owner_sign_off: false },
          deliverable: pinnedPlain,
        },
      } as EventInput,
      pick(2, 'task.claimed'),
    ],
    ['user', 'user'],
  )
  write2(
    [
      plain(pick(2, 'task.submitted')) as EventInput,
      checked(2),
      {
        type: 'task.auto_accepted',
        task_id: 't-2',
        workspace: 'ws/demo',
        payload: { submission_id: submissionIdOf(2) },
      } as EventInput,
    ],
    ['user', 'hub', 'hub'],
  )
  const requeued = (payload: object) =>
    ({ type: 'task.requeued', task_id: 't-2', workspace: 'ws/demo', payload }) as EventInput
  write2(
    [
      requeued({
        reason: 'owner_return',
        submission_id: submissionIdOf(2),
        return_reason: '少了一段',
        assignee: null,
      }),
    ],
    ['user'],
  )
  write2([pick(3, 'task.claimed'), pick(3, 'task.failed')], ['user', 'user'])
  write2([requeued({ reason: 'manual' })], ['user'])
  expect(rev2).toEqual([1, 1, 2, 2, 2])
  must(store.rebuild())
  expect([store.taskRev('t-1'), store.taskRev('t-2')]).toEqual([2, 2])
})

test('没有来源的任务，判定字段一项不多', async () => {
  const { store, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  must(store.append(createdDraft('t-old', { assignee: 'aa' }), { actor: 'user' }))
  expect(store.getTask('t-old')).not.toHaveProperty('basis')
  expect(store.getTask('t-old')).not.toHaveProperty('last_claimant')
  expect(store.roleTaskLookup('t-old')?.task).not.toHaveProperty('audience')
  expect(store.roleTaskLookup('t-old')?.task).not.toHaveProperty('last_claimant')
})

// 三种来源都从 UNOPENED 删掉以后自动启用（add-task-sharing-rules 第 2 块）。
test.skipIf(UNOPENED.some(([event, path]) => event === 'task.created' && path.startsWith('basis')))(
  '账本里有来源时读得对：任务带此刻的来源和最近领取人，判定字段收窄',
  async () => {
    const { store, path, cleanup } = await tempLedger()
    cleanups.push(cleanup)
    store.close()
    await putRaw(path, [
      [withBasis('t-b0', BASES[0]), 'role:aa'],
      [withBasis('t-b1', BASES[1]), 'role:demo-bot'],
      [withBasis('t-b2', flow), 'hub'],
      [roleClaimDraft('t-b2', 'aa', 1, Date.parse('2026-12-27T01:00:00.000Z')), 'role:aa'],
    ])
    const again = await openLedger(path)
    cleanups.unshift(() => again.close())
    must(again.rebuild())
    const vis = (id: string) => again.roleTaskLookup(id)?.task
    expect(again.getTask('t-b0')).toMatchObject({ basis: BASES[0], last_claimant: null })
    expect(vis('t-b0')).toMatchObject({ audience: 'holder', last_claimant: null })
    expect(again.getTask('t-b1')).toMatchObject({ basis: BASES[1], last_claimant: null })
    expect(vis('t-b1')).not.toHaveProperty('audience')
    expect(again.getTask('t-b2')).toMatchObject({ basis: flow, last_claimant: 'role:aa' })
    expect(vis('t-b2')).toMatchObject({ audience: 'holder', last_claimant: 'role:aa' })
  },
)

test('缺席原因里的密钥入账前遮掉，两处都管', () => {
  const secret = ['ghp', 'a1B2'.repeat(9)].join('_')
  const missing = [{ step: 'draft', seat: 1, why: `报失败：${secret}` }]
  const created = JSON.stringify(scrubPayload('task.created', { basis: { ...flow, missing } }))
  const requeued = JSON.stringify(scrubPayload('task.requeued', { reason: 'flow_rework', missing }))
  for (const text of [created, requeued]) {
    expect(text).toContain('报失败：')
    expect(text).not.toContain(secret)
  }
})
