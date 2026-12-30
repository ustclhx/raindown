import { afterAll, describe, expect, test } from 'bun:test'
import { openDatabase, raindownPaths } from '../packages/core/src/index.ts'
import { askedSeq } from '../packages/hub/test/asked-seq.ts'
import { specPage } from '../packages/hub/test/brain-pages.ts'
import {
  addRole,
  claim,
  createWorld,
  inboxIdle,
  local,
  MIN,
  newTask,
  noModelCalls,
  report,
  taskOf,
  tempFile,
  type World,
  WS,
  waitFor,
} from './observations-e2e-fixtures.ts'

/**
 * 监测与分诊不开模型的端到端测试（add-observations-and-triage 第 11 节）：验收 4 与补充 A（审查任务）。
 * 各自一个世界（临时数据目录、子进程中枢、假时钟）。断言只比较计数、状态码、错误码和布尔值。
 */

const reviewRule = (id: string, names: string[]) =>
  [
    `- id: ${id}`,
    '  when: { on: delivered }',
    `  if: { check: deliverable_is, names: [${names.join(', ')}] }`,
    '  then: { open: review, goal: "看一下 {task} 交的结果单，有问题写清楚" }',
    '  per_day: 20',
    '',
  ].join('\n')

const GENERAL = { output: '见共享文档第三节' }
const CHECK_NOTE = `fields:
  - { name: conclusion, label: 结论, type: text }
  - { name: comments, label: 说明, type: text }
checks:
  - { checker: required_fields, params: { fields: [conclusion] } }
`
const REVIEW_OK = { conclusion: '没发现问题', comments: '看了产出和证据' }

/** 一个审查场景的世界：做事的 aa、审 general 的 reviewer，可选再加一名审查者。 */
async function reviewWorld(
  w: World,
  o: { reviewerArgs?: string[]; r2?: boolean } = {},
): Promise<{ aa: string; reviewer: string }> {
  await w.start()
  const aa = await addRole(w, 'aa', ['--kind', 'automated', '--workspace', WS])
  const reviewer = await addRole(w, 'reviewer', [
    '--kind',
    'automated',
    '--workspace',
    WS,
    '--automation-file',
    tempFile(w, 'review-rules.yaml', reviewRule('audit', ['general'])),
    ...(o.reviewerArgs ?? []),
  ])
  if (o.r2)
    await addRole(w, 'r2', [
      '--kind',
      'automated',
      '--workspace',
      WS,
      '--automation-file',
      tempFile(w, 'r2-rules.yaml', reviewRule('second', ['review', 'check-note'])),
    ])
  return { aa: aa.token, reviewer: reviewer.token }
}

/** aa 领一张指给它的任务并交结果单；等审查判定执行完，返回原任务与开出的审查任务。 */
async function delivered(
  w: World,
  aa: string,
  playbook?: string,
  fields: Record<string, unknown> = GENERAL,
) {
  const t = await newTask(w, { goal: '交一份', assignee: 'aa', ...(playbook && { playbook }) })
  expect(t.status).toBe(201)
  const c = await claim(w, t.id, aa)
  expect(c.status).toBe(200)
  if (playbook) await w.api('POST', '/v1/kb/get', { id: `skills/${playbook}`, task: t.id }, aa)
  const before = await w.seq()
  const r = await report(
    w,
    t.id,
    { claim_id: c.claimId, status: 'ready', summary: '做完了', fields },
    aa,
  )
  expect(r.status).toBe(200)
  await w.settle()
  const reviews = (await w.events(before)).filter(
    (e) => e.type === 'task.created' && e.payload.review_of?.task === t.id,
  )
  return { id: t.id, reviews }
}

describe('验收 4：审查意见不是验收也不是合并的批准', () => {
  let w: World

  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('aa 交 general → reviewer 1 张审查；reviewer 交"没发现问题"：同批自动结束、不签收、"等你"与收件箱不变、原任务逐条不变、r2 没有二跳审查；正向对照：签收原任务出现 task.accepted，r2 对别的任务开审查', async () => {
    w = await createWorld(local(2031, 6, 2, 10))
    const s = await reviewWorld(w, { r2: true })
    const T = await delivered(w, s.aa)
    expect(T.reviews.map((e) => e.payload.automation?.role)).toEqual(['reviewer'])
    const R = String(T.reviews[0]?.task_id)
    await inboxIdle(w)

    const waitingYou = async () =>
      (await w.api('GET', '/v1/tasks?stage=waiting-human&limit=200')).body?.data?.tasks?.length
    const inboxOpen = async () => (await w.api('GET', '/v1/inbox')).body?.data?.items?.length
    const tEvents = async () =>
      (await w.events()).filter((e) => e.task_id === T.id).map((e) => [e.seq, e.type])
    const tRecord = async () => {
      const d = await taskOf(w, T.id)
      return JSON.stringify([d?.task?.status, d?.delivery?.record, d?.delivery?.submissions])
    }
    const before = {
      waiting: await waitingYou(),
      inbox: await inboxOpen(),
      events: await tEvents(),
      record: await tRecord(),
    }
    expect([before.waiting, before.inbox, before.events.length > 0]).toEqual([1, 0, true])
    expect((await taskOf(w, T.id))?.task?.status).toBe('verifying')

    // reviewer 领 R、交"没发现问题"。
    const c = await claim(w, R, s.reviewer)
    expect(c.status).toBe(200)
    const seq0 = await w.seq()
    const submit = () =>
      report(
        w,
        R,
        { claim_id: c.claimId, status: 'ready', summary: '没发现问题', fields: REVIEW_OK },
        s.reviewer,
      )
    // 只让自动结束那一步失败。若提交和结束分属两次事务，结果单就会留在账本上。
    const db = await openDatabase(raindownPaths(w.home).ledgerDb)
    try {
      db.exec(`CREATE TRIGGER fail_auto_close BEFORE INSERT ON events WHEN NEW.type='task.auto_closed'
        BEGIN SELECT RAISE(ABORT, 'fail_auto_close'); END`)
      expect((await submit()).status).toBeGreaterThanOrEqual(400)
      await w.settle()
      expect(await w.seq()).toBe(seq0)
      expect((await taskOf(w, R))?.task?.status).toBe('running')
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_auto_close')
      db.close()
    }
    const sub = await submit()
    expect(sub.status).toBe(200)
    await w.settle()
    await inboxIdle(w)
    const after = await w.events(seq0)
    const onR = after.filter((e) => e.task_id === R)
    const submitted = onR.find((e) => e.type === 'task.submitted')
    const closed = onR.find((e) => e.type === 'task.auto_closed')
    // 假时钟相同不代表同一批。核对全局连续序号，不允许夹带其他任务或工作区的批准。
    expect(after.map((e) => e.type)).toEqual(['task.submitted', 'task.checked', 'task.auto_closed'])
    expect(onR.map((e) => e.seq)).toEqual([seq0 + 1, seq0 + 2, seq0 + 3])
    expect([
      closed?.ts === submitted?.ts,
      closed?.payload.reason,
      (await taskOf(w, R))?.task?.status,
    ]).toEqual([true, 'review_submitted', 'done'])
    expect([
      await waitingYou(),
      await inboxOpen(),
      JSON.stringify(await tEvents()) === JSON.stringify(before.events),
      (await tRecord()) === before.record,
    ]).toEqual([before.waiting, before.inbox, true, true])

    // 正向对照 1：签收原任务后出现 task.accepted。
    const pending = (await taskOf(w, T.id))?.delivery?.submissions?.at(-1)?.submission_id
    const seq1 = await w.seq()
    const accepted = await w.api('POST', `/v1/tasks/${T.id}/accept`, { submission_id: pending })
    expect(accepted.status).toBe(200)
    await inboxIdle(w)
    expect(
      (await w.events(seq1)).filter((e) => e.type === 'task.accepted' && e.task_id === T.id).length,
    ).toBe(1)
    expect([await waitingYou(), await inboxOpen(), (await tRecord()) === before.record]).toEqual([
      0,
      0,
      false,
    ])
    // 正向对照 2：r2 对另一种不是审查任务的结果单会开审查。
    specPage({ home: w.home, workspace: WS }, 'check-note', CHECK_NOTE)
    const T2 = await delivered(w, s.aa, 'check-note', REVIEW_OK)
    expect(T2.reviews.map((e) => e.payload.automation?.role)).toEqual(['r2'])
    expect(noModelCalls(w)).toBe(true)
    await w.stop()
  }, 120_000)
})

describe('补充 A：审查任务的其他结局', () => {
  let w: World

  afterAll(async () => {
    await w?.close()
  }, 60_000)

  test('提问 → 等你回答；报卡住 → 等你；有叫醒却没人领 → 到时转给你；领取到期 → 等你安排后重领；报失败 → 重试后再交、自动结束', async () => {
    w = await createWorld(local(2031, 6, 4, 10))
    const s = await reviewWorld(w, {
      reviewerArgs: ['--claim-minutes', '5'],
    })
    const stageOf = async (id: string) => (await taskOf(w, id))?.task?.stage as string | undefined
    const statusOf = async (id: string) => (await taskOf(w, id))?.task?.status as string | undefined
    const submitReview = async (id: string, claimId: string) => {
      const r = await report(
        w,
        id,
        { claim_id: claimId, status: 'ready', summary: '看过了', fields: REVIEW_OK },
        s.reviewer,
      )
      expect(r.status).toBe(200)
      await w.settle()
      return statusOf(id)
    }

    // 1. 提问 → 等你回答；回答后交结果单，自动结束。
    {
      const { reviews } = await delivered(w, s.aa)
      const R = String(reviews[0]?.task_id)
      const c = await claim(w, R, s.reviewer)
      const q = await report(
        w,
        R,
        {
          claim_id: c.claimId,
          status: 'question',
          summary: '要先问一句',
          question: '看哪一版？',
          options: [
            { label: '最新', description: '看最新一版' },
            { label: '上一版', description: '看上一版' },
          ],
          recommended: '最新',
        },
        s.reviewer,
      )
      expect(q.status).toBe(200)
      await inboxIdle(w)
      expect([await statusOf(R), await stageOf(R)]).toEqual(['blocked', 'waiting-human-answer'])
      const items = (await w.api('GET', '/v1/inbox')).body?.data?.items ?? []
      expect(items.some((i: { task_id?: string }) => i.task_id === R)).toBe(true)
      const replied = await w.api('POST', `/v1/tasks/${R}/reply`, {
        block_seq: askedSeq((await w.api('GET', `/v1/tasks/${R}`)).body?.data?.events ?? []),
        text: '看最新一版',
      })
      expect(replied.status).toBe(200)
      expect(await submitReview(R, c.claimId)).toBe('done')
    }

    // 2. 报卡住 → 等你。
    {
      const { reviews } = await delivered(w, s.aa)
      const R = String(reviews[0]?.task_id)
      const c = await claim(w, R, s.reviewer)
      const b = await report(
        w,
        R,
        {
          claim_id: c.claimId,
          status: 'blocked',
          summary: '卡住了',
          missing: '看不到原文',
          tried: '翻了任务说明',
        },
        s.reviewer,
      )
      expect(b.status).toBe(200)
      await inboxIdle(w)
      expect(
        (await statusOf(R)) === 'blocked' && (await stageOf(R))?.startsWith('waiting-human'),
      ).toBe(true)
    }

    // 3. 有叫醒却没人领 → 到时转给你。
    {
      const edit = await w.rd([
        'role',
        'edit',
        'reviewer',
        `--wake-url=${w.rx.url('reviewer')}`,
        '--wake-no-auth',
        '--pickup-minutes',
        '1',
      ])
      expect(edit.code).toBe(0)
      const { reviews } = await delivered(w, s.aa)
      const R = String(reviews[0]?.task_id)
      await waitFor('reviewer 被叫醒', () => (w.rx.count('reviewer') >= 1 ? true : undefined))
      const seq = await w.seq()
      await w.advance(91_000)
      await waitFor('没人来领，转给你', async () =>
        (await w.events(seq)).some((e) => e.type === 'task.pickup_overdue' && e.task_id === R)
          ? true
          : undefined,
      )
      expect([await statusOf(R), await stageOf(R)]).toEqual(['queued', 'waiting-human-reassign'])
      const self = await w.rd(['role', 'edit', 'reviewer', '--wake-self'])
      expect(self.code).toBe(0)
    }

    // 4. 领取到期 → 等你安排；放回待领后重领、交结果单，自动结束。
    {
      const { reviews } = await delivered(w, s.aa)
      const R = String(reviews[0]?.task_id)
      const c = await claim(w, R, s.reviewer)
      expect(c.status).toBe(200)
      const seq = await w.seq()
      await w.advance(6 * MIN)
      await waitFor('领取到期', async () =>
        (await w.events(seq)).some((e) => e.type === 'task.claim_expired' && e.task_id === R)
          ? true
          : undefined,
      )
      expect(await stageOf(R)).toBe('waiting-human-reassign')
      const released = await w.api('POST', `/v1/tasks/${R}/handoff`, {
        mode: 'release',
        seen_claim_id: c.claimId,
        stop_confirmed: true,
      })
      expect(released.status).toBe(200)
      const again = await claim(w, R, s.reviewer)
      expect(again.status).toBe(200)
      expect(await submitReview(R, again.claimId)).toBe('done')
    }

    // 5. 报失败 → 重试后再领、再交，自动结束。
    {
      const { reviews } = await delivered(w, s.aa)
      const R = String(reviews[0]?.task_id)
      const c = await claim(w, R, s.reviewer)
      const f = await report(
        w,
        R,
        { claim_id: c.claimId, status: 'failed', summary: '做不了', reason: '原文打不开' },
        s.reviewer,
      )
      expect(f.status).toBe(200)
      expect(await statusOf(R)).toBe('failed')
      const retried = await w.api('POST', `/v1/tasks/${R}/retry`, {})
      expect(retried.status).toBe(200)
      const again = await claim(w, R, s.reviewer)
      expect(again.status).toBe(200)
      expect(await submitReview(R, again.claimId)).toBe('done')
      const closed = (await w.events()).filter(
        (e) => e.type === 'task.auto_closed' && e.task_id === R,
      )
      expect(closed.map((e) => e.payload.reason)).toEqual(['review_submitted'])
    }
    expect(noModelCalls(w)).toBe(true)
    await w.stop()
  }, 120_000)
})
