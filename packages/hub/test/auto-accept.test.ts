import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AUTO_ACCEPTED_TEXT,
  deliverableVersion,
  openDatabase,
  REPORT_AUTO_ACCEPTED_MAX,
  type TaskView,
  withDeliverableDefaults,
} from '@raindown/core'
import { createInboxReactor, type EventInput, type LedgerStore, openLedger } from '../src/index.ts'
import { readPages, specPage } from './brain-pages.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import {
  claimIdOf,
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  must,
  stepClock,
  submissionIdOf,
  tempLedger,
} from './ledger-helpers.ts'
import { type ProbeTarget, portReleased, startTarget } from './probe-target.ts'
import { principalPath, writePrincipal } from './roles-fixtures.ts'

/**
 * 普通的活查过就完成（add-auto-accept D1–D6）：交付服务、取证、账本核验、退回、收件箱与日报。
 * 普通任务交齐即完成且不打扰人；要亲自看的、取证没通过的各自仍等本人；谁也不能伪造自动完成；
 * 不对再退回，由原来的角色接着做。
 */

const BOT = 2
const HELPER = 1
const BOT2 = 3
const PLAIN = { owner_sign_off: false }

const cleanups: (() => void)[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const t of targets.splice(0)) {
    await t.close()
    expect(await portReleased(t.port)).toBe(true)
  }
})
async function setup(o: Parameters<typeof deliveryEnv>[0] = {}) {
  const e = await deliveryEnv({ roles: true, reactor: true, ...o })
  cleanups.push(e.cleanup)
  return e
}

const ready = (claimId: string, output = '见共享文档第三节') => ({
  claim_id: claimId,
  status: 'ready',
  summary: '整理好了',
  fields: { output },
})
async function roleClaim(e: Env, n: number, id: string): Promise<string> {
  const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  if (r.status !== 200) throw new Error(r.text)
  return r.body.data.claim.claim_id
}
/** 角色领取并交一份齐全的结果单，返回回执。 */
async function roleSubmit(e: Env, n: number, id: string, output?: string) {
  const claimId = await roleClaim(e, n, id)
  readPages(e.store, id)
  const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, ready(claimId, output))
  if (r.status !== 200) throw new Error(r.text)
  return { claimId, receipt: r.body.data.submission }
}
const giveBack = (e: Env, id: string, submission_id: string, reason = '结论写反了') =>
  e.post(`/v1/tasks/${id}/return`, { submission_id, reason })
/** 账本里与这张任务有关的收件箱事件（开条目、推送都算）。 */
const inboxEvents = (store: LedgerStore, id: string) =>
  store
    .eventsAfter(0, {}, 100_000)
    .filter((e) => e.type.startsWith('inbox.') && JSON.stringify(e).includes(id))
/** 中枢重启的账本痕迹：在途的取证随之作废。 */
const hubStarted = (e: Env) =>
  must(
    e.store.append(
      { type: 'hub.started', payload: { version: '0', pid: 1, port: 1, runtime: 'bun' } },
      { actor: 'hub' },
    ),
  )
const stage = async (e: Env, id: string) => (await e.show(id)).task.stage

const writeSpec = (e: Env, name: string, checks: string[]) =>
  specPage(
    { home: e.home, workspace: WS },
    name,
    [
      'title: 测试约定',
      'fields:',
      '  - { name: output, label: 产出, type: text }',
      'checks:',
      '  - { checker: required_fields, params: { fields: [output] } }',
      ...checks,
      '',
    ].join('\n'),
  )

// ---------- 交齐即完成 ----------

describe('普通任务交齐即完成', () => {
  test('同批写结果单、检查、自动完成；领取以"完成"结束；没有收件箱条目与推送，重启后也没有', async () => {
    const e = await setup()
    const task = await e.create({ ...PLAIN, assignee: 'bot' })
    const { claimId, receipt } = await roleSubmit(e, BOT, task.id)
    expect(receipt).toMatchObject({ state: 'auto_accepted', status: 'done', waiting: null })
    expect(e.types(task.id).slice(-3)).toEqual([
      'task.submitted',
      'task.checked',
      'task.auto_accepted',
    ])
    const last = e.events(task.id).at(-1)
    expect([last?.actor, last?.payload]).toEqual(['hub', { submission_id: receipt.submission_id }])
    const shown = await e.show(task.id)
    expect(shown.task.finished_at).not.toBeNull()
    expect(shown.delivery.claims).toMatchObject([
      { claim_id: claimId, state: 'ended', end_reason: 'done' },
    ])
    // 不当作本人签收：没有签收人，也不标本人确认。
    expect(shown.delivery.record).toMatchObject({ signed: null, auto_accepted: true })
    expect(shown.delivery.submissions[0]).toMatchObject({ state: 'auto_accepted' })
    expect(shown.delivery.submissions[0].decision ?? null).toBeNull()
    await e.reactor?.idle()
    expect(inboxEvents(e.store, task.id)).toEqual([])

    // 重启（账本重新打开、反应器从头续跑）后仍没有。
    e.reactor?.stop()
    const again = createInboxReactor({ ledger: e.store })
    hubStarted(e)
    again.start()
    await again.idle()
    again.stop()
    expect(inboxEvents(e.store, task.id)).toEqual([])
    const before = e.store.snapshot()
    must(e.store.rebuild())
    expect(e.store.snapshot()).toEqual(before)
  })

  test('本人自己领、自己交的普通任务同样自动完成', async () => {
    const e = await setup()
    const { task } = await e.verifying(PLAIN)
    expect(e.store.getTask(task.id)?.status).toBe('done')
    expect(e.types(task.id)).not.toContain('task.accepted')
  })

  test('缺必填项当场拒收，不完成；补齐再交就完成', async () => {
    const e = await setup()
    const task = await e.create({ ...PLAIN, assignee: 'bot' })
    const claimId = await roleClaim(e, BOT, task.id)
    const bad = await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/report`, {
      ...ready(claimId),
      fields: {},
    })
    expect(bad.body.error.code).toBe('submission_rejected')
    expect(e.store.getTask(task.id)?.status).toBe('running')
    await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/report`, ready(claimId))
    expect(e.store.getTask(task.id)?.status).toBe('done')
  })

  test('同键同内容再交：返回原回执、不多写事件；同一领取交新内容 claim_inactive', async () => {
    const e = await setup()
    const task = await e.create({ ...PLAIN, assignee: 'bot' })
    const { claimId, receipt } = await roleSubmit(e, BOT, task.id)
    const seq = e.store.seq()
    const dup = await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/report`, ready(claimId))
    expect(dup.body.data.submission).toMatchObject({
      submission_id: receipt.submission_id,
      state: 'auto_accepted',
      duplicate: true,
    })
    const fresh = await e.roleCall(
      BOT,
      'POST',
      `/v1/tasks/${task.id}/report`,
      ready(claimId, '另一份'),
    )
    expect(fresh.body.error.code).toBe('claim_inactive')
    expect(e.store.seq()).toBe(seq)
  })
})

// ---------- 仍等本人 ----------

describe('要你亲自看的仍等本人', () => {
  test('建任务时要求亲自看：停在等验收，看板在"等你"，签收后才完成', async () => {
    const e = await setup()
    const task = await e.create({ owner_sign_off: true, assignee: 'bot' })
    const { receipt } = await roleSubmit(e, BOT, task.id)
    expect(receipt).toMatchObject({ state: 'pending', status: 'verifying', waiting: 'owner' })
    expect(await stage(e, task.id)).toBe('waiting-human-review')
    const r = await e.post(`/v1/tasks/${task.id}/accept`, { submission_id: receipt.submission_id })
    expect(r.body.data.submission.state).toBe('accepted')
    expect(e.store.getTask(task.id)?.status).toBe('done')
  })

  test('约定里有人工确认：没勾亲自看也等本人', async () => {
    const e = await setup()
    writeSpec(e, 'manual', ['  - { checker: human_confirm }'])
    const task = await e.create({ ...PLAIN, playbook: 'manual', assignee: 'bot' })
    const { receipt } = await roleSubmit(e, BOT, task.id)
    expect(receipt).toMatchObject({ status: 'verifying', waiting: 'owner' })
    expect(await stage(e, task.id)).toBe('waiting-human-review')
  })

  test('旧合同没有这一项：仍等本人签收，重放结果一样', async () => {
    const e = await setup()
    // 旧版写下的任务：合同里没有 owner_sign_off，约定只有必填项检查。
    const now = await e.create(PLAIN)
    const created = e.events(now.id)[0]
    if (created?.type !== 'task.created') throw new Error('没有建任务事件')
    const { owner_sign_off: _gone, ...contract } = created.payload.contract as Record<
      string,
      unknown
    >
    must(
      e.store.append(
        {
          type: 'task.created',
          task_id: 't-old',
          workspace: WS,
          payload: { ...created.payload, contract },
        } as EventInput,
        { actor: 'user' },
      ),
    )
    const claimId = await e.claim('t-old')
    const r = await e.submit('t-old', claimId)
    expect(r.body.data.submission).toMatchObject({ status: 'verifying', waiting: 'owner' })
    expect(await stage(e, 't-old')).toBe('waiting-human-review')
    must(e.store.rebuild())
    expect(e.store.getTask('t-old')?.status).toBe('verifying')
    // 正向对照：同一份约定、新建的任务自动完成。
    await e.submit(now.id, await e.claim(now.id))
    expect(e.store.getTask(now.id)?.status).toBe('done')
  })
})

// ---------- 中枢取证 ----------

/** 带中枢取证的约定与数据源；靶子先挂着，`status(n)` 定回什么、`t.release()` 后才回。 */
async function probeSetup(checks: string[] = []) {
  let code = 200
  const t = await startTarget((_q, res) => {
    res.statusCode = code
    res.end('ok')
  })
  targets.push(t)
  const e = await setup({ probe: { timeoutMs: 5_000 } })
  mkdirSync(join(e.home, 'config', 'sources'), { recursive: true })
  writeFileSync(
    join(e.home, 'config', 'sources', 'site.yaml'),
    [
      'name: 站点',
      `workspace: ${WS}`,
      'origin: internal',
      'probe:',
      `  url: ${t.url()}`,
      '  every_minutes: 5',
      '',
    ].join('\n'),
  )
  writeSpec(e, 'probed', ['  - { checker: hub_probe, params: { source: site } }', ...checks])
  t.hold()
  const start = async (over: Record<string, unknown> = {}) => {
    const task = await e.create({ ...PLAIN, playbook: 'probed', assignee: 'bot', ...over })
    const { claimId, receipt } = await roleSubmit(e, BOT, task.id)
    return { task, claimId, receipt }
  }
  /** 放行并等取证落账。 */
  const settle = async (n = 200) => {
    code = n
    await t.waitRequests(t.requests.length === 0 ? 1 : t.requests.length)
    t.release()
    await e.evidence?.idle()
  }
  const setStatus = (n: number) => {
    code = n
  }
  return { e, t, start, settle, setStatus }
}
const autoAccepts = (e: Env, id: string) =>
  e.events(id).filter((ev) => ev.type === 'task.auto_accepted')
const finished = (e: Env, id: string) =>
  e
    .events(id)
    .filter((ev) => ev.type === 'task.evidence_checked' && ev.payload.phase === 'finished')

describe('有中枢取证的普通任务', () => {
  test('交了先返回、不找本人；查到通过后同批完成，写明第几次', async () => {
    const { e, start, settle } = await probeSetup()
    const { task, receipt } = await start()
    expect(receipt).toMatchObject({ state: 'pending', status: 'verifying', waiting: 'evidence' })
    expect(await stage(e, task.id)).toBe('working')
    expect((await e.reports.today()).waiting.verifying).toBe(0)
    await settle(200)
    expect(e.store.getTask(task.id)?.status).toBe('done')
    const tail = e.events(task.id).slice(-2)
    expect(tail.map((x) => x.type)).toEqual(['task.evidence_checked', 'task.auto_accepted'])
    expect(tail[1]?.payload).toEqual({ submission_id: receipt.submission_id, evidence_attempt: 1 })
    await e.reactor?.idle()
    expect(inboxEvents(e.store, task.id)).toEqual([])
  })

  test('没通过、没测成：都等本人；再查一次通过后自动完成', async () => {
    const { e, t, start, settle, setStatus } = await probeSetup()
    const { task, receipt } = await start()
    await settle(500)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    expect(await stage(e, task.id)).toBe('waiting-human-review')
    expect((await e.reports.today()).waiting.verifying).toBe(1)
    // 没测成：数据源配置读不到。
    const file = join(e.home, 'config', 'sources', 'site.yaml')
    const { readFileSync } = await import('node:fs')
    const saved = readFileSync(file, 'utf8')
    rmSync(file)
    await e.post(`/v1/tasks/${task.id}/evidence`)
    expect((await e.show(task.id)).delivery.evidence.state).toBe('unknown')
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    writeFileSync(file, saved)
    setStatus(200)
    expect(t.held()).toBe(0)
    const r = await e.post(`/v1/tasks/${task.id}/evidence`)
    expect(r.body.data.evidence).toMatchObject({ attempt: 3, state: 'pass' })
    expect(e.store.getTask(task.id)?.status).toBe('done')
    expect(autoAccepts(e, task.id).map((x) => x.payload)).toEqual([
      { submission_id: receipt.submission_id, evidence_attempt: 3 },
    ])
  })

  test('重启打断：任务进"等你"，不自动补查也不完成；再查一次通过后完成', async () => {
    const { e, t, start } = await probeSetup()
    const { task } = await start()
    await t.waitRequests(1)
    hubStarted(e)
    expect(e.store.getTask(task.id)?.status).toBe('verifying')
    expect(await stage(e, task.id)).toBe('waiting-human-review')
    // 作废之后才回来的旧结果不算数。
    t.release()
    await e.evidence?.idle()
    expect(autoAccepts(e, task.id)).toEqual([])
    const r = await e.post(`/v1/tasks/${task.id}/evidence`)
    expect(r.body.data.evidence).toMatchObject({ attempt: 2, state: 'pass' })
    expect(e.store.getTask(task.id)?.status).toBe('done')
  })

  test('要求亲自看、约定里有人工确认：取证通过也等本人', async () => {
    const own = await probeSetup()
    const a = await own.start({ owner_sign_off: true })
    await own.settle(200)
    expect(own.e.store.getTask(a.task.id)?.status).toBe('verifying')
    const both = await probeSetup(['  - { checker: human_confirm }'])
    const b = await both.start()
    expect(b.receipt.waiting).toBe('owner')
    await both.settle(200)
    expect(both.e.store.getTask(b.task.id)?.status).toBe('verifying')
  })

  for (const [what, act] of [
    [
      '换手',
      (e: Env, id: string, claim: string, sub: string) =>
        e.post(`/v1/tasks/${id}/handoff`, {
          mode: 'release',
          seen_claim_id: claim,
          seen_submission_id: sub,
          stop_confirmed: true,
        }),
    ],
    ['取消', (e: Env, id: string) => e.post(`/v1/tasks/${id}/cancel`, { reason: '不做了' })],
    ['退回', (e: Env, id: string, _c: string, sub: string) => giveBack(e, id, sub)],
  ] as const) {
    test(`取证期间${what}：晚到的通过只记下来，不完成任务`, async () => {
      const { e, t, start, settle } = await probeSetup()
      const { task, claimId, receipt } = await start()
      await t.waitRequests(1)
      const r = await act(e, task.id, claimId, receipt.submission_id)
      expect(r.status).toBe(200)
      const status = e.store.getTask(task.id)?.status
      expect(status).not.toBe('verifying')
      await settle(200)
      expect(finished(e, task.id)).toHaveLength(1)
      expect(autoAccepts(e, task.id)).toEqual([])
      expect(e.store.getTask(task.id)?.status).toBe(status as TaskView['status'])
    })
  }

  test('退回后交了新版，旧版晚到的通过不完成新版', async () => {
    const { e, t, start } = await probeSetup()
    const { task, claimId, receipt } = await start()
    await t.waitRequests(1)
    await giveBack(e, task.id, receipt.submission_id)
    const second = await e.roleCall(
      BOT,
      'POST',
      `/v1/tasks/${task.id}/report`,
      ready(claimId, '新版'),
    )
    const newer = second.body.data.submission.submission_id
    await t.waitRequests(2)
    t.release()
    await e.evidence?.idle()
    expect(autoAccepts(e, task.id).map((x) => x.payload)).toEqual([
      { submission_id: newer, evidence_attempt: 1 },
    ])
  })
})

// ---------- 谁能定、谁不能伪造 ----------

describe('角色只能要求亲自看', () => {
  test('角色写 false：403，不建任务；写 true 或不写可以；它看到自己建的要不要你看', async () => {
    const e = await setup()
    e.must(await e.setEntry('bot'))
    const seq = e.store.seq()
    let n = 0
    const make = (over: Record<string, unknown>) =>
      e.roleCall(BOT, 'POST', '/v1/delivery-tasks', {
        goal: '查一下',
        workspace: WS,
        assignee: 'bot2',
        idempotency_key: `k${++n}`,
        ...over,
      })
    const no = await make({ owner_sign_off: false })
    expect([no.status, no.body.error.code]).toEqual([403, 'user_only'])
    expect(e.store.seq()).toBe(seq)
    const yes = await make({ owner_sign_off: true })
    expect(yes.body.data.task.owner_sign_off).toBe(true)
    const plain = await make({})
    expect(plain.body.data.task.owner_sign_off).toBe(false)
    const c = e.store.getTask(plain.body.data.task.id)?.contract
    expect(c?.kind === 'delivery' && c.owner_sign_off).toBe(false)
  })

  test('角色不能签收、不能退回自动完成的任务', async () => {
    const e = await setup()
    const waiting = await e.create({ owner_sign_off: true, assignee: 'bot' })
    const a = await roleSubmit(e, BOT, waiting.id)
    const plain = await e.create({ ...PLAIN, assignee: 'bot' })
    const b = await roleSubmit(e, BOT, plain.id)
    const seq = e.store.seq()
    const accept = await e.roleCall(BOT, 'POST', `/v1/tasks/${waiting.id}/accept`, {
      submission_id: a.receipt.submission_id,
    })
    const back = await e.roleCall(BOT, 'POST', `/v1/tasks/${plain.id}/return`, {
      submission_id: b.receipt.submission_id,
      reason: '再来',
    })
    expect([accept.status, back.status]).toEqual([403, 403])
    expect(e.store.seq()).toBe(seq)
  })
})

/** 只有必填项检查的约定副本。 */
const plainSpec = withDeliverableDefaults({
  title: '只查必填',
  fields: [
    { name: 'output', label: '产出在哪', type: 'text', max_length: 2000 },
    { name: 'evidence', label: '证据线索', type: 'evidence', max_items: 5 },
  ],
  checks: [{ checker: 'required_fields', params: { fields: ['output'] } }],
  observation: null,
})
const plainPinned = { name: 'general', version: deliverableVersion(plainSpec), spec: plainSpec }
const PASS = [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }] as const

describe('账本自己核验自动完成', () => {
  /** 建一张并领取，返回交单、检查、自动完成的草稿。 */
  function ledgerTask(
    store: LedgerStore,
    id: string,
    n: number,
    contract: Record<string, unknown>,
  ) {
    const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
    must(
      store.append(
        {
          ...d['task.created'],
          payload: {
            ...d['task.created'].payload,
            contract: deliveryContractOf(contract),
            deliverable: plainPinned,
          },
        },
        { actor: 'user' },
      ),
    )
    must(store.append(d['task.claimed'], { actor: 'user' }))
    const submitted = {
      ...d['task.submitted'],
      payload: { ...d['task.submitted'].payload, deliverable_version: plainPinned.version },
    } as EventInput
    const checked = {
      ...d['task.checked'],
      payload: { submission_id: submissionIdOf(n), results: [...PASS] },
    } as EventInput
    const auto: EventInput = {
      type: 'task.auto_accepted',
      task_id: id,
      workspace: d['task.created'].workspace,
      payload: { submission_id: submissionIdOf(n) },
    }
    const put = (drafts: EventInput[], actors: string[]) =>
      store.appendMany(drafts, { actor: actors[0] as string, actors })
    return { submitted, checked, auto, put }
  }
  const setupLedger = async () => {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    return l
  }

  test('正向对照：同批、中枢写入时收下', async () => {
    const { store } = await setupLedger()
    const t = ledgerTask(store, 't1', 1, { owner_sign_off: false })
    must(t.put([t.submitted, t.checked, t.auto], ['user', 'hub', 'hub']))
    expect(store.getTask('t1')?.status).toBe('done')
  })

  test('角色、本人直接写：都拒绝', async () => {
    const { store } = await setupLedger()
    const t = ledgerTask(store, 't1', 1, { owner_sign_off: false })
    for (const who of ['user', 'role:bot', 'codex']) {
      const r = t.put([t.submitted, t.checked, t.auto], ['user', 'hub', who])
      expect(r.ok ? null : r.error.code).toBe('actor_mismatch')
    }
    expect(store.getTask('t1')?.status).toBe('running')
  })

  test('中枢也不能写错的：要亲自看的、旧合同、引用不存在的取证、不是这份结果单', async () => {
    const { store } = await setupLedger()
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ['要亲自看', { owner_sign_off: true }, {}],
      ['旧合同', {}, {}],
      ['带了取证次数', { owner_sign_off: false }, { evidence_attempt: 1 }],
      ['别的结果单', { owner_sign_off: false }, { submission_id: submissionIdOf(999) }],
    ]
    for (const [i, [, contract, over]] of cases.entries()) {
      const t = ledgerTask(store, `t${i}`, i + 1, contract)
      const seq = store.seq()
      const forged = {
        ...t.auto,
        payload: { ...(t.auto.payload as object), ...over },
      } as EventInput
      const r = t.put([t.submitted, t.checked, forged], ['user', 'hub', 'hub'])
      expect(r.ok ? null : r.error.code).toBe('invalid_event')
      expect(store.seq()).toBe(seq)
    }
  })

  test('漏写自动完成、分两批补写：都拒绝', async () => {
    const { store } = await setupLedger()
    const t = ledgerTask(store, 't1', 1, { owner_sign_off: false })
    const missing = t.put([t.submitted, t.checked], ['user', 'hub'])
    expect(missing.ok ? null : missing.error.code).toBe('invalid_event')
    // 要亲自看的正向对照：本来就不写自动完成；之后单独补一条也不收。
    const own = ledgerTask(store, 't2', 2, { owner_sign_off: true })
    must(own.put([own.submitted, own.checked], ['user', 'hub']))
    expect(own.put([own.auto], ['hub']).ok).toBe(false)
    expect(store.getTask('t2')?.status).toBe('verifying')
  })

  test('退回事件：只能退当前自动完成的那份，只能指给交这一版的人，原因必填', async () => {
    const { store } = await setupLedger()
    const t = ledgerTask(store, 't1', 1, { owner_sign_off: false })
    must(t.put([t.submitted, t.checked, t.auto], ['user', 'hub', 'hub']))
    const back = (over: Record<string, unknown>): EventInput =>
      ({
        type: 'task.requeued',
        task_id: 't1',
        workspace: t.auto.workspace,
        payload: {
          reason: 'owner_return',
          submission_id: submissionIdOf(1),
          return_reason: '不对',
          assignee: null,
          ...over,
        },
      }) as EventInput
    for (const over of [
      { submission_id: submissionIdOf(2) },
      { assignee: 'bot' },
      { return_reason: undefined },
      { assignee: undefined },
      { retry_reason: '夹带' },
      { reason: 'manual' },
    ]) {
      expect(store.append(back(over), { actor: 'user' }).ok).toBe(false)
    }
    expect(store.append(back({}), { actor: 'hub' }).ok).toBe(false)
    expect(store.getTask('t1')?.status).toBe('done')
    must(store.append(back({}), { actor: 'user' }))
    expect(store.getTask('t1')).toMatchObject({
      status: 'queued',
      finished_at: null,
      assignee: null,
    })
  })

  test('旧约束的数据目录：升级后能写自动完成，重启、重建后投影逐行相同', async () => {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    // 升级前：一张旧任务签收过、一张还在等验收；表定义换回没有 auto_accepted 的旧约束。
    for (const [id, n] of [
      ['t_old', 1],
      ['t_wait', 2],
    ] as const) {
      createDelivery(l.store, id)
      const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n) })
      must(l.store.append(d['task.claimed'], { actor: 'user' }))
      must(
        l.store.appendMany([d['task.submitted'], d['task.checked']], {
          actor: 'user',
          actors: ['user', 'hub'],
        }),
      )
      if (id === 't_old') must(l.store.append(d['task.accepted'], { actor: 'user' }))
    }
    const rows = l.store.snapshot().task_submissions
    l.store.close()
    const raw = await openDatabase(l.path)
    const ddl = () =>
      (
        raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'task_submissions'").get() as {
          sql: string
        }
      ).sql
    const old = ddl().replace(/,\s*'auto_accepted'/, '')
    expect(old).not.toBe(ddl())
    raw.exec('ALTER TABLE task_submissions RENAME TO tmp_subs')
    raw.exec(old)
    raw.exec('INSERT INTO task_submissions SELECT * FROM tmp_subs')
    raw.exec('DROP TABLE tmp_subs')
    expect(ddl()).not.toContain('auto_accepted')
    raw.close()

    let store = await openLedger(l.path, { now: stepClock(Date.parse('2026-12-21T00:00:00.000Z')) })
    expect(store.snapshot().task_submissions).toEqual(rows)
    // 旧任务没有这一项：升级后仍等本人，不会被悄悄完成。
    expect(store.getTask('t_wait')?.status).toBe('verifying')
    const t = ledgerTask(store, 't_new', 9, { owner_sign_off: false })
    must(t.put([t.submitted, t.checked, t.auto], ['user', 'hub', 'hub']))
    const baseline = store.snapshot()
    store.close()
    store = await openLedger(l.path, { now: stepClock(Date.parse('2026-12-21T01:00:00.000Z')) })
    cleanups.push(() => store.close())
    expect(store.snapshot()).toEqual(baseline)
    must(store.rebuild())
    expect(store.snapshot()).toEqual(baseline)
  })
})

// ---------- 退回 ----------

describe('退回自动完成的任务', () => {
  async function done(e: Env, n = BOT, assignee: string | null = 'bot') {
    const task = await e.create({ ...PLAIN, ...(assignee ? { assignee } : {}) })
    const r = await roleSubmit(e, n, task.id)
    return { task, ...r }
  }

  test('回到原角色：能再领、说明里置顶原因、交新版再完成；旧领取不恢复，期限按新领取算', async () => {
    const e = await setup()
    const { task, claimId, receipt } = await done(e)
    const reason = '第二节的结论写反了'
    const r = await giveBack(e, task.id, receipt.submission_id, reason)
    expect(r.body.data).toMatchObject({
      unassigned: null,
      task: { status: 'queued', assignee: 'bot', finished_at: null },
      submission: { state: 'returned', decision: { by: 'user', text: reason } },
    })
    // 指给了 bot：别的角色领不了。
    const other = await e.roleCall(BOT2, 'POST', `/v1/tasks/${task.id}/claim`, {})
    expect(other.status).not.toBe(200)
    // 旧领取同内容再交得到原回执（已退回），新内容要重新领。
    const dup = await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/report`, ready(claimId))
    expect(dup.body.data.submission).toMatchObject({ state: 'returned', duplicate: true })
    const claimed = await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/claim`, {})
    expect(claimed.status).toBe(200)
    const next = claimed.body.data.claim
    expect(next.claim_id).not.toBe(claimId)
    expect(Date.parse(next.due_at)).toBe(
      Date.parse(e.store.activeClaim(task.id)?.claimed_at ?? '') + 60 * 60_000,
    )
    expect(claimed.text.indexOf(reason)).toBeGreaterThan(-1)
    const again = await e.roleCall(
      BOT,
      'POST',
      `/v1/tasks/${task.id}/report`,
      ready(next.claim_id, '改好了'),
    )
    expect(again.body.data.submission).toMatchObject({ state: 'auto_accepted', status: 'done' })
    expect(
      (await e.show(task.id)).delivery.submissions.map((s: { state: string }) => s.state),
    ).toEqual(['returned', 'auto_accepted'])
    const before = e.store.snapshot()
    must(e.store.rebuild())
    expect(e.store.snapshot()).toEqual(before)
  })

  test('没指给谁、由 bot2 领走交的：退回指给 bot2，不看建任务时写了谁', async () => {
    const e = await setup()
    const { task, receipt } = await done(e, BOT2, null)
    const r = await giveBack(e, task.id, receipt.submission_id)
    expect(r.body.data.task.assignee).toBe('bot2')
    expect((await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/claim`, {})).status).not.toBe(200)
  })

  test('并发退回只成功一次；换了版、已退回的都是 stale_submission，不写事件', async () => {
    const e = await setup()
    const { task, receipt } = await done(e)
    const both = await Promise.all([
      giveBack(e, task.id, receipt.submission_id, '甲'),
      giveBack(e, task.id, receipt.submission_id, '乙'),
    ])
    expect(both.map((r) => (r.body.ok ? 'ok' : r.body.error.code)).sort()).toEqual([
      'ok',
      'stale_submission',
    ])
    expect(e.types(task.id).filter((t) => t === 'task.requeued')).toHaveLength(1)
    const second = await roleSubmit(e, BOT, task.id, '第二版')
    const seq = e.store.seq()
    const old = await giveBack(e, task.id, receipt.submission_id)
    expect(old.body.error).toMatchObject({
      code: 'stale_submission',
      details: { current: second.receipt.submission_id },
    })
    expect(e.store.seq()).toBe(seq)
  })

  test('角色没了、进不了项目、本人交的：不指给任何人，写明原因，任务能由别人领', async () => {
    const e = await setup()
    const gone = await done(e)
    const moved = await done(e, BOT2, 'bot2')
    const mine = await e.verifying(PLAIN)
    rmSync(principalPath(e.home, 'bot'))
    writePrincipal(e.home, 'bot2', {
      name: '整理机器人',
      kind: 'automated',
      workspaces: ['ws/website-saas'],
    })
    const a = await giveBack(e, gone.task.id, gone.receipt.submission_id)
    const b = await giveBack(e, moved.task.id, moved.receipt.submission_id)
    const c = await giveBack(e, mine.task.id, mine.submissionId)
    expect([a, b, c].map((r) => [r.body.data.unassigned, r.body.data.task.assignee])).toEqual([
      ['role_gone', null],
      ['role_gone', null],
      ['self', null],
    ])
    expect((await e.roleCall(HELPER, 'POST', `/v1/tasks/${gone.task.id}/claim`, {})).status).toBe(
      200,
    )
  })

  test('本人签收过的不能这样退回：not_verifying', async () => {
    const e = await setup()
    const v = await e.verifying()
    await e.post(`/v1/tasks/${v.task.id}/accept`, { submission_id: v.submissionId })
    const seq = e.store.seq()
    const r = await giveBack(e, v.task.id, v.submissionId)
    expect(r.body.error.code).toBe('not_verifying')
    expect(e.store.seq()).toBe(seq)
  })

  test('退回后新一轮的提问不会被旧的完成关掉，重启续跑也不会；再完成时才关', async () => {
    const e = await setup()
    const { task, receipt } = await done(e)
    await giveBack(e, task.id, receipt.submission_id)
    const claimId = await roleClaim(e, BOT, task.id)
    await e.roleCall(BOT, 'POST', `/v1/tasks/${task.id}/report`, {
      claim_id: claimId,
      status: 'question',
      summary: '要确认',
      question: '用哪一版？',
      options: [
        { label: 'A', description: '旧版' },
        { label: 'B', description: '新版' },
      ],
      recommended: 'A',
    })
    await e.reactor?.idle()
    const open = () => e.store.listInboxItems({ task_id: task.id, state: 'open' }).map((i) => i.id)
    const items = open()
    expect(items).toHaveLength(1)
    e.reactor?.stop()
    const again = createInboxReactor({ ledger: e.store })
    again.start()
    await again.idle()
    again.stop()
    expect(open()).toEqual(items)
  })
})

// ---------- 防重、经验、日报 ----------

describe('同一个幂等键', () => {
  test('要不要亲自看不同：冲突，不建第二张；相同返回原任务；旧任务没有这一项不比', async () => {
    const e = await setup()
    const make = (over: Record<string, unknown>) =>
      e.post('/v1/delivery-tasks', { goal: '对账', workspace: WS, idempotency_key: 'k1', ...over })
    const first = await make({})
    const seq = e.store.seq()
    const clash = await make({ owner_sign_off: true })
    expect([clash.status, clash.body.error.code]).toEqual([409, 'idempotency_conflict'])
    const same = await make({ owner_sign_off: false })
    expect([same.body.data.created, same.body.data.task.id]).toEqual([
      false,
      first.body.data.task.id,
    ])
    expect(e.store.seq()).toBe(seq)
  })
})

describe('不算本人认可', () => {
  test('角色经验只取本人签收过的，不含自动完成的', async () => {
    const e = await setup()
    const plain = await e.create({ ...PLAIN, assignee: 'bot' })
    await roleSubmit(e, BOT, plain.id)
    const rows = () => JSON.stringify(e.store.roleExperienceRows('bot', WS, 10))
    expect(rows()).not.toContain(plain.id)
    const signed = await e.create({ owner_sign_off: true, assignee: 'bot' })
    const { receipt } = await roleSubmit(e, BOT, signed.id)
    await e.post(`/v1/tasks/${signed.id}/accept`, { submission_id: receipt.submission_id })
    expect(rows()).toContain(signed.id)
  })
})

describe('日报', () => {
  test('完成数里含自动完成的，同一张退回后又完成只算一次；最多列 10 张，标题现取、不写进日报', async () => {
    const e = await setup()
    const ids: string[] = []
    for (let i = 0; i < 12; i++) {
      const { task } = await e.verifying({ ...PLAIN, goal: `第 ${i} 件` })
      ids.push(task.id)
    }
    const signed = await e.verifying()
    await e.post(`/v1/tasks/${signed.task.id}/accept`, { submission_id: signed.submissionId })
    // 最后一张退回再做一遍：仍只算一张。
    const last = ids[11] as string
    const sub = e.store.taskSubmissions(last)[0]?.submission_id as string
    await giveBack(e, last, sub)
    await e.submit(last, await e.claim(last))
    const counts = e.store.dailyTaskCounts('2000-01-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z')
    expect(counts).toMatchObject({ created: 13, done: 13, auto_accepted: { count: 12 } })
    expect(counts.auto_accepted?.tasks).toEqual(ids.slice(2).reverse())
    expect(counts.auto_accepted?.tasks).toHaveLength(REPORT_AUTO_ACCEPTED_MAX)
  })

  test('界面与命令行的说法：自动完成，没有经过你确认', () => {
    expect(AUTO_ACCEPTED_TEXT).toBe('自动完成，没有经过你确认')
  })
})
