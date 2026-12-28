import { afterEach, describe, expect, test } from 'bun:test'
import { EXTERNAL_PLACEHOLDER, policyVersion, UNAVAILABLE_KNOWLEDGE } from '@raindown/core'
import { hubTaskCreated } from '../src/delivery/hub-task.ts'
import { generateTaskId } from '../src/ledger/tasks.ts'
import { deliveryEnv, type Env, ROLES, WS } from './delivery-fixtures.ts'
import { hubTask } from './hub-task-fixtures.ts'
import { deliveryContractOf, must, pinnedGeneral } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 领取规则、只读与来源标记（add-observations-and-triage 5.1、5.3、5.4）：
 * delivery-tasks "只读任务与含外部内容任务的领取""结果单带上来源标记""建交付任务"（本人建只读任务、
 * 角色建任务带只读）；provenance "外部数据源引出的分诊""只提问不交结果""请求里夹带标记""换人"。
 *
 * 角色：dev（bot，凭据 2，有"建任务"）、triage-bot（bot2，凭据 3，没有动手能力）、
 * fr 与 fr2（凭据 6、7，能读外部内容）。中枢建的分诊任务用 5.8 的建单函数写入（`hubTask`）。
 */

const DEV = 2
const TB = 3
const FR = 6
const FR2 = 7

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const reader = (name: string) => ({
  file: {
    name,
    kind: 'automated' as const,
    workspaces: [WS],
    reads_external: true,
    claim_minutes: 60,
  },
})

async function setup() {
  const e = await deliveryEnv({
    roles: true,
    reactor: true,
    extraRoles: {
      fr: { ...reader('外部读者'), creds: [FR] },
      fr2: { ...reader('外部读者二'), creds: [FR2] },
    },
  })
  envs.push(e)
  return e
}

const claim = (e: Env, n: number, id: string) => e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
const report = (e: Env, n: number, id: string, body: Record<string, unknown>) =>
  e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
const sheet = (claimId: string, extra: Record<string, unknown> = {}) => ({
  claim_id: claimId,
  status: 'ready',
  summary: '诊断完了',
  fields: { output: '见说明' },
  ...extra,
})
const ask = (claimId: string, text = '要不要重启？') => ({
  claim_id: claimId,
  status: 'question',
  summary: '需要确认',
  question: text,
  options: [
    { label: 'A', description: '重启' },
    { label: 'B', description: '不重启' },
  ],
  recommended: 'A',
})
const handoff = (e: Env, id: string, body: Record<string, unknown>) =>
  e.post(`/v1/tasks/${id}/handoff`, body)
const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code ?? 'ok'

/** 账本里这张任务某类事件最后一条的来源标记。 */
const markOf = (e: Env, id: string, type: string) =>
  (e.events(id).findLast((x) => x.type === type)?.payload as { provenance?: { via: string[] } })
    ?.provenance

describe('只读任务与含外部内容任务的领取（P2–P4，每次动作都核）', () => {
  test('能建任务的角色领只读任务：readonly_task、账本不变；没有动手能力的角色领同一张成功', async () => {
    const e = await setup()
    const id = hubTask(e.store, { workspace: WS, role: 'bot2', external: false, source: 'site' })
    const seq = e.store.seq()
    const r = await claim(e, DEV, id)
    expect([r.status, code(r), e.store.seq()]).toEqual([403, 'readonly_task', seq])
    expect(code(await claim(e, TB, id))).toBe('ok')
  })

  test('能读外部内容的角色领普通任务：external_reader_limit', async () => {
    const e = await setup()
    const task = await e.create()
    const seq = e.store.seq()
    const r = await claim(e, FR, task.id)
    expect([r.status, code(r), e.store.seq()]).toEqual([403, 'external_reader_limit', seq])
  })

  test('普通角色领含外部内容的任务：external_task（同时违反只读也先报它）；转给普通角色同样被拒', async () => {
    const e = await setup()
    const id = hubTask(e.store, { workspace: WS, role: 'fr' })
    const seq = e.store.seq()
    expect([code(await claim(e, TB, id)), code(await claim(e, DEV, id))]).toEqual([
      'external_task',
      'external_task',
    ])
    const c = (await claim(e, FR, id)).body.data.claim.claim_id
    const after = e.store.seq()
    const r = await handoff(e, id, {
      mode: 'reassign',
      to: 'bot2',
      seen_claim_id: c,
      stop_confirmed: true,
    })
    expect([r.status, code(r), e.store.seq()]).toEqual([403, 'external_task', after])
    expect(after).toBe(seq + 1)
  })

  test('领取之后加了动手能力：交结果、提问、报失败都 readonly_task，账本不变', async () => {
    const e = await setup()
    const id = hubTask(e.store, { workspace: WS, role: 'bot2', external: false, source: 'site' })
    const c = (await claim(e, TB, id)).body.data.claim.claim_id
    writePrincipal(e.home, 'bot2', { ...ROLES.bot2.file, can: ['task_create'] })
    const seq = e.store.seq()
    const results = [
      await report(e, TB, id, sheet(c)),
      await report(e, TB, id, ask(c)),
      await report(e, TB, id, {
        claim_id: c,
        status: 'failed',
        summary: '做不了',
        reason: '缺权限',
      }),
      await claim(e, TB, id),
    ]
    expect(results.map((r) => [r.status, code(r)])).toEqual([
      [403, 'readonly_task'],
      [403, 'readonly_task'],
      [403, 'readonly_task'],
      [403, 'readonly_task'],
    ])
    expect(e.store.seq()).toBe(seq)
  })
})

describe('指派检查（建任务、重试、换手转给）', () => {
  test('四处指派一致：指给能读外部内容的角色的普通任务三处都 external_reader_limit；换成 triage-bot 都成功', async () => {
    const e = await setup()
    // 1. 建任务。
    let seq = e.store.seq()
    const created = await e.post('/v1/delivery-tasks', {
      goal: '整理',
      workspace: WS,
      assignee: 'fr',
    })
    expect([created.status, code(created), e.store.seq()]).toEqual([
      403,
      'external_reader_limit',
      seq,
    ])
    expect(created.body.error.message).toContain('加上只读')
    expect(
      code(await e.post('/v1/delivery-tasks', { goal: '整理', workspace: WS, assignee: 'bot2' })),
    ).toBe('ok')

    // 2. 重试（夹具直接写一张原指派为 fr 的普通任务，本人领取后报失败）。
    const failedFor = async (assignee: string) => {
      const id = generateTaskId(Date.now())
      must(
        e.store.append(
          {
            type: 'task.created',
            task_id: id,
            workspace: WS,
            payload: {
              contract: deliveryContractOf({ workspace: WS, assignee }),
              deliverable: pinnedGeneral,
              knowledge: UNAVAILABLE_KNOWLEDGE,
            },
          },
          { actor: 'user' },
        ),
      )
      const c = await e.claim(id)
      const failed = await e.report(id, {
        claim_id: c,
        status: 'failed',
        summary: '做不了',
        reason: '缺权限',
      })
      if (!failed.body.ok) throw new Error(`报失败没成功：${failed.body.error.code}`)
      return id
    }
    const forFr = await failedFor('fr')
    seq = e.store.seq()
    const retried = await e.post(`/v1/tasks/${forFr}/retry`, {})
    expect([retried.status, code(retried), e.store.seq()]).toEqual([
      403,
      'external_reader_limit',
      seq,
    ])
    expect(code(await e.post(`/v1/tasks/${await failedFor('bot2')}/retry`, {}))).toBe('ok')

    // 3. 批准建议：第 6 节（建议）接上之后在 suggestions 的测试里验收。
    // 4. 换手转给。
    const plain = await e.create()
    const c = await e.claim(plain.id)
    seq = e.store.seq()
    const moved = await handoff(e, plain.id, {
      mode: 'reassign',
      to: 'fr',
      seen_claim_id: c,
      stop_confirmed: true,
    })
    expect([moved.status, code(moved), e.store.seq()]).toEqual([403, 'external_reader_limit', seq])
    expect(
      code(
        await handoff(e, plain.id, {
          mode: 'reassign',
          to: 'bot2',
          seen_claim_id: c,
          stop_confirmed: true,
        }),
      ),
    ).toBe('ok')
  })

  test('本人建只读任务：指给能读外部内容的角色，它能领；角色建任务带只读返回 user_only、账本不变', async () => {
    const e = await setup()
    const task = await e.create({ assignee: 'fr', readonly: true })
    expect(e.events(task.id)[0]?.payload).toMatchObject({ readonly: true })
    expect(code(await claim(e, FR, task.id))).toBe('ok')
    e.must(await e.setEntry('bot'))
    const seq = e.store.seq()
    const r = await e.roleCall(DEV, 'POST', '/v1/delivery-tasks', {
      goal: '整理',
      workspace: WS,
      readonly: true,
    })
    expect([r.status, code(r), e.store.seq()]).toEqual([403, 'user_only', seq])
    const plain = await e.roleCall(DEV, 'POST', '/v1/delivery-tasks', {
      goal: '整理',
      workspace: WS,
      assignee: 'bot2',
      idempotency_key: 'k1',
    })
    expect(plain.status).toBe(201)
  })
})

describe('来源标记（provenance）', () => {
  test('外部数据源引出的分诊：任务带 source、结果单带 task 与 role，任务累计为带外部内容', async () => {
    const e = await setup()
    const id = hubTask(e.store, { workspace: WS, role: 'fr', source: 'demo-feed' })
    expect(markOf(e, id, 'task.created')?.via).toEqual(['source:demo-feed'])
    const c = (await claim(e, FR, id)).body.data.claim.claim_id
    expect(code(await report(e, FR, id, sheet(c)))).toBe('ok')
    expect(markOf(e, id, 'task.submitted')?.via).toEqual([`task:${id}`, 'role:fr'])
    expect(e.store.taskObservation(id)?.external?.external).toBe(true)
  })

  test('只提问不交结果：提问带标记、任务从此带外部内容；普通角色读历史时问题换成固定提示', async () => {
    const e = await setup()
    const task = await e.create({ readonly: true })
    expect(e.store.taskObservation(task.id)?.external).toBeNull()
    const c = (await claim(e, FR, task.id)).body.data.claim.claim_id
    const secret = ['抄来', '的外部', '文字'].join('')
    expect(code(await report(e, FR, task.id, ask(c, secret)))).toBe('ok')
    expect(markOf(e, task.id, 'task.blocked')?.via).toEqual(['role:fr'])
    expect(e.store.taskObservation(task.id)?.external?.external).toBe(true)
    const history = await e.roleCall(TB, 'GET', `/v1/tasks/${task.id}?section=history`)
    expect([
      history.status,
      history.text.includes(secret),
      history.text.includes(EXTERNAL_PLACEHOLDER),
    ]).toEqual([200, false, true])
  })

  test('请求里夹带标记（delivery-tasks"夹带来源标记"）：按格式错误拒绝、账本不变；去掉后由中枢算出', async () => {
    const e = await setup()
    const task = await e.create({ readonly: true })
    const c = (await claim(e, FR, task.id)).body.data.claim.claim_id
    const seq = e.store.seq()
    const forged = await report(
      e,
      FR,
      task.id,
      sheet(c, { provenance: { external: true, via: ['role:fr'] } }),
    )
    expect([forged.status, code(forged), e.store.seq()]).toEqual([400, 'invalid_arguments', seq])
    expect(code(await report(e, FR, task.id, sheet(c)))).toBe('ok')
    expect(markOf(e, task.id, 'task.submitted')?.via).toEqual(['role:fr'])
  })

  test('换人：带标记的分诊任务由 fr 领取后转给 fr2，fr2 交的结果单带标记，任务仍带外部内容', async () => {
    const e = await setup()
    const id = hubTask(e.store, { workspace: WS, role: 'fr' })
    const c = (await claim(e, FR, id)).body.data.claim.claim_id
    const moved = await handoff(e, id, {
      mode: 'reassign',
      to: 'fr2',
      seen_claim_id: c,
      stop_confirmed: true,
    })
    expect(code(moved)).toBe('ok')
    const c2 = e.store.activeClaim(id)?.claim_id ?? ''
    expect(code(await report(e, FR2, id, sheet(c2)))).toBe('ok')
    expect(markOf(e, id, 'task.submitted')?.via).toEqual([`task:${id}`, 'role:fr2'])
    expect(e.store.taskObservation(id)?.external?.external).toBe(true)
  })
})

test('代交者加了建任务能力，即使已到截止时间也先拒绝上报，不写到期事件', async () => {
  const e = await setup()
  const { id } = await e.create({ readonly: true })
  const c = (await claim(e, 1, id)).body.data.claim.claim_id
  writePrincipal(e.home, 'helper', { ...ROLES.helper.file, can: ['task_create'] })
  e.clock.advance(61 * 60_000)
  const seq = e.store.seq()
  for (const body of [
    sheet(c),
    { claim_id: c, status: 'blocked', summary: '卡住', missing: '资料', tried: '查找' },
  ]) {
    const result = await report(e, 1, id, body)
    expect([result.status, code(result), e.store.seq() === seq]).toEqual([
      403,
      'readonly_task',
      true,
    ])
  }
})

test('带外部内容的原任务派生的审查仍带标记，原交单人不能接手审查', async () => {
  const e = await setup()
  const { id } = await e.create({ readonly: true })
  const c = (await claim(e, FR, id)).body.data.claim.claim_id
  const sub = (await report(e, FR, id, sheet(c))).body.data.submission.submission_id
  const review = generateTaskId(e.clock())
  const target = { task: id, submission_id: sub }
  const draft = hubTaskCreated(review, {
    workspace: WS,
    goal: '审查结果',
    deliverable: pinnedGeneral,
    knowledge: UNAVAILABLE_KNOWLEDGE,
    role: 'fr2',
    rule: 'audit',
    open: 'review',
    cond: '0123456789abcdef',
    review_of: target,
    mark: {
      target: 'review_task',
      reviewed: {
        task: id,
        task_external: e.store.taskObservation(id)?.external != null,
        submission_external: false,
      },
    },
    policyVersion: policyVersion([]),
  })
  must(
    e.store.appendMany(
      [
        draft,
        {
          type: 'automation.fired',
          workspace: WS,
          payload: {
            role: 'fr2',
            rule: 'audit',
            day: '2026-10-24',
            trigger: 'delivered',
            target,
            outcome: 'opened',
            task: review,
          },
        },
      ],
      { actor: 'hub' },
    ),
  )
  expect(markOf(e, review, 'task.created')?.via).toEqual([`task:${id}`])
  const seq = e.store.seq()
  const r = await handoff(e, review, { mode: 'reassign', to: 'fr', seen_claim_id: null })
  expect([r.status, code(r), e.store.seq() === seq]).toEqual([403, 'review_conflict', true])
  expect((await claim(e, FR2, review)).status).toBe(200)
})
