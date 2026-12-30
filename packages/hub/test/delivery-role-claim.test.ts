import { afterEach, describe, expect, test } from 'bun:test'
import type { Caller, Principal } from '@raindown/core'
import { createDeliveryService, type DeliveryLedger } from '../src/delivery/service.ts'
import { workspaceCheckFromHome } from '../src/index.ts'
import { taskKeyPrefix } from '../src/ledger/task-rules.ts'
import { deliveryEnv, type Env, LONG_ROLE, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { testApprovalUrl } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 角色领取、建任务与上报（add-role-claims 5.1–5.3、5.8）：delivery-tasks "建交付任务""建任务防重"
 * "领取记录""上报必须指明领取""本人确认""签收与退回不给 agent""结果单记下谁交的"；worker-report 交付部分；
 * hub-daemon "只有本人能做的操作"。角色调用都经真实路由与角色凭据认证（凭据 1、4 是 helper，2 是 bot，3 是 bot2）。
 */

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function setup() {
  const e = await deliveryEnv({ roles: true })
  envs.push(e)
  return e
}

const claim = (e: Env, n: number, id: string) => e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
const report = (e: Env, n: number, id: string, body: Record<string, unknown>) =>
  e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
const sheet = (claimId: string, extra: Record<string, unknown> = {}) => ({
  claim_id: claimId,
  status: 'ready',
  summary: '整理好了',
  fields: { output: '见共享文档第三节' },
  ...extra,
})
/** 角色建任务：派给谁和重发号都必填（add-conversation D9），没写的这里补上。 */
let made = 0
const relayed = (body: Record<string, unknown>) => ({
  assignee: 'bot2',
  idempotency_key: `made-${++made}`,
  ...body,
})
const createAs = (e: Env, n: number, body: Record<string, unknown>) =>
  e.roleCall(n, 'POST', '/v1/delivery-tasks', relayed(body))

/** 一个直接构造的角色调用者（服务层测试用）。 */
const roleCaller = (
  p: Partial<Principal> & { id: string },
  kind: 'human' | 'automated' = 'automated',
): Caller => ({
  kind: 'role',
  principal: {
    name: '测试角色',
    kind,
    owner: 'user',
    workspaces: [WS],
    can: ['task_create'],
    reads_external: false,
    claim_minutes: 60,
    ...p,
  },
  // 夹具登记表里 bot 的凭据（凭据 2）：建任务写入前核它仍有效。
  credential: { id: 'tok_000000000002', kind, delegate: kind === 'human' },
})

/** 包一层记录账本调用的交付服务（查询次数、是否查键）。 */
const counted = (e: Env) => {
  const calls: string[] = []
  const ledger = new Proxy(e.store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver)
      if (typeof v !== 'function') return v
      return (...args: unknown[]) => {
        calls.push(String(prop))
        return v.apply(target, args)
      }
    },
  }) as DeliveryLedger
  const service = createDeliveryService({
    approvalUrl: testApprovalUrl,
    entry: e.entry,
    ledger,
    home: e.home,
    workspaceExists: workspaceCheckFromHome(e.home),
    now: e.clock,
    ...(e.tokens ? { credentials: e.tokens } : {}),
  })
  return { calls, service }
}

describe('抢单', () => {
  test('20 轮两个角色同时领新任务：每轮恰一个新领取、一条事件，另一方 already_claimed；赢家再领是接手，换新编号', async () => {
    const e = await setup()
    for (let round = 0; round < 20; round++) {
      const task = await e.create()
      const [a, b] = await Promise.all([claim(e, 2, task.id), claim(e, 3, task.id)])
      const results = [a, b]
      const won = results.filter((r) => r.status === 200 && r.body.data.kind === 'task')
      const lost = results.filter((r) => r.body.error?.code === 'already_claimed')
      expect([won.length, lost.length]).toEqual([1, 1])
      expect(e.types(task.id).filter((t) => t === 'task.claimed')).toHaveLength(1)
      const winner = won[0] === a ? 2 : 3
      const again = await claim(e, winner, task.id)
      expect(again.body.data.claim.claim_id).not.toBe(won[0]?.body.data.claim.claim_id)
      expect(e.types(task.id).slice(-1)).toEqual(['task.reclaimed'])
    }
  })
})

describe('领取', () => {
  test('角色领取：凭据快照来自认证、截止时间按角色当时的领取时长；返回 {kind, claim, brief, remaining}', async () => {
    const e = await setup()
    // 领取前改了时长：按领取当时的文件算。
    writePrincipal(e.home, 'bot2', { ...ROLES.bot2.file, claim_minutes: 90 })
    const task = await e.create()
    const t0 = e.clock.peek()
    const r = await claim(e, 3, task.id)
    expect(r.status).toBe(200)
    expect(Object.keys(r.body.data).sort()).toEqual(['brief', 'claim', 'kind', 'remaining'])
    expect(r.body.data.claim.mine).toBe(true)
    expect(r.body.data.brief.id).toBe(task.id)
    const stored = e.store.activeClaim(task.id)
    expect(stored?.claimant).toBe('role:bot2')
    expect(stored?.credential).toEqual({
      id: 'tok_000000000003',
      role_id: 'bot2',
      kind: 'automated',
      delegate: false,
    })
    const due = Date.parse(stored?.due_at ?? '')
    expect(due - t0).toBeGreaterThanOrEqual(90 * 60_000)
    expect(due - t0).toBeLessThan(90 * 60_000 + 10_000)
  })

  test('指派：指给 bot 的任务 bot2 领是 assigned_elsewhere，bot 能领；指给不存在或进不了项目的角色是 role_not_authorized', async () => {
    const e = await setup()
    const task = await e.create({ assignee: 'bot' })
    expect(task.contract).toMatchObject({ assignee: 'bot' })
    expect((await claim(e, 3, task.id)).body.error.code).toBe('assigned_elsewhere')
    expect((await claim(e, 2, task.id)).body.data.kind).toBe('task')
    // 普通任务换一份凭据也能接手（换凭据是常有的事）；旧编号随即作废。
    const h = await e.create()
    const first = await claim(e, 1, h.id)
    const again = await claim(e, 4, h.id)
    expect(again.body.data.claim.claim_id).not.toBe(first.body.data.claim.claim_id)
    const stopped = await report(e, 1, h.id, sheet(first.body.data.claim.claim_id))
    expect(stopped.body.error.code).toBe('claim_inactive')
    expect(stopped.body.error.details.reason).toBe('reclaimed')
    const seq = e.store.seq()
    for (const [assignee, workspace] of [
      ['nobody', WS],
      ['helper', OTHER_WS],
    ]) {
      const r = await e.post('/v1/delivery-tasks', { goal: 'g', workspace, assignee })
      expect([r.status, r.body.error.code]).toEqual([409, 'role_not_authorized'])
    }
    expect(e.store.seq()).toBe(seq)
  })

  test('已结束、待领以外的状态与他人领取：not_claimable、already_claimed', async () => {
    const e = await setup()
    const mine = await e.create()
    await e.claim(mine.id)
    expect((await claim(e, 2, mine.id)).body.error.code).toBe('already_claimed')
    const cancelled = await e.create()
    await e.post(`/v1/tasks/${cancelled.id}/cancel`, {})
    expect((await claim(e, 2, cancelled.id)).body.error.code).toBe('not_claimable')
  })

  test('隐藏对照：看得到的领取成功；看不到的与不存在的编号响应逐字节相同、账本不变', async () => {
    const a = await setup()
    const b = await setup()
    const visible = await a.create()
    const hidden = await a.create({ workspace: OTHER_WS })
    expect((await claim(a, 1, visible.id)).status).toBe(200)
    const seqA = a.store.seq()
    const seqB = b.store.seq()
    const inA = await claim(a, 1, hidden.id)
    const inB = await claim(b, 1, hidden.id)
    expect([inA.status, inA.body.error.code]).toEqual([404, 'not_found'])
    expect(inA.text).toBe(inB.text)
    expect([a.store.seq(), b.store.seq()]).toEqual([seqA, seqB])
  })

  test('建任务与领取的角色返回值从客户端解析：新建、命中、首领、接手、领下一件', async () => {
    const e = await setup()
    e.must(await e.setEntry('bot'))
    const maker = e.roleClient(2)
    const client = e.roleClient(3)
    const body = {
      goal: '整理反馈',
      workspace: WS,
      assignee: 'bot2',
      idempotency_key: 'weekly',
    }
    const created = await maker.createRoleDeliveryTask(body)
    if (!created.ok) throw new Error(created.error.message)
    if (!('task' in created.data)) throw new Error('该建成一张任务')
    expect(created.data.created).toBe(true)
    expect(created.data.task.idempotency_key).toBe('weekly')
    const hit = await maker.createRoleDeliveryTask(body)
    if (!hit.ok) throw new Error(hit.error.message)
    if (!('task' in hit.data)) throw new Error('该建成一张任务')
    expect([hit.data.created, hit.data.task.id]).toEqual([false, created.data.task.id])
    const first = await client.claimRoleTask(created.data.task.id)
    if (!first.ok) throw new Error(first.error.message)
    if (first.data.kind !== 'task') throw new Error('没有领到')
    expect(first.data.brief?.id).toBe(created.data.task.id)
    const repeat = await client.claimRoleTask(created.data.task.id)
    if (!repeat.ok) throw new Error(repeat.error.message)
    if (repeat.data.kind !== 'task') throw new Error('没有接手')
    expect(repeat.data.claim.claim_id).not.toBe(first.data.claim.claim_id)
    const next = await client.claimRoleTask()
    if (!next.ok) throw new Error(next.error.message)
    expect(next.data).toMatchObject({
      kind: 'none',
      reason: 'empty',
      held: [{ task_id: created.data.task.id }],
    })
  })

  test('领取已写入但任务说明生成失败：返回领取、写明是哪一张、领取已生效不要重领', async () => {
    // 路由读到的历史里混进一条外壳超长的退回记录：置顶项放不下，说明生成失败。
    const e = await deliveryEnv({
      roles: true,
      routesLedger: (store) =>
        new Proxy(store, {
          get(target, prop, receiver) {
            if (prop !== 'taskEvents') return Reflect.get(target, prop, receiver)
            return (id: string) => {
              const events = target.taskEvents(id)
              const last = events.at(-1)
              if (!last) return events
              return [
                ...events,
                {
                  ...last,
                  seq: last.seq + 1,
                  type: 'task.returned',
                  actor: 'user',
                  ts: `2026-12-20T10:00:00.000Z${' '.repeat(800)}`,
                  payload: { submission_id: 's-0000000000000000', reason: '退回' },
                },
              ]
            }
          },
        }),
    })
    envs.push(e)
    const task = await e.create()
    const r = await claim(e, 2, task.id)
    expect([r.status, r.body.data.task_id, r.body.data.brief]).toEqual([200, task.id, null])
    const claimId = r.body.data.claim.claim_id
    expect(r.body.data.brief_error).toContain(`领取已生效（领取编号 ${claimId}）`)
    expect(r.body.data.brief_error).toContain('不要重新领取')
    expect(e.store.activeClaim(task.id)?.claim_id).toBe(claimId)
  })
})

describe('建任务', () => {
  test('没有建任务能力的角色在读请求体之前 403 forbidden；开了的要是总入口才建得成，记 created_by 为角色', async () => {
    const e = await setup()
    const seq = e.store.seq()
    const slow = e.slowRoleCall(1, '/v1/delivery-tasks', { goal: 'g', workspace: WS })
    const denied = await slow.response
    expect([denied.status, denied.body.error.code]).toEqual([403, 'forbidden'])
    expect(slow.reads()).toBe(0)
    expect(e.store.seq()).toBe(seq)
    const notYet = await createAs(e, 2, { goal: '整理反馈', workspace: WS })
    expect([notYet.status, notYet.body.error.code]).toEqual([403, 'not_entry'])
    expect(e.store.seq()).toBe(seq)
    e.must(await e.setEntry('bot'))
    const made = await createAs(e, 2, { goal: '整理反馈', workspace: WS })
    expect([made.status, made.body.data.created]).toEqual([201, true])
    const stored = e.store.getTask(made.body.data.task.id)
    expect(stored?.created_by).toBe('role:bot')
  })

  test('范围按 D6 的顺序：项目不在范围与不存在同为 unknown_workspace；父任务看不到与不存在同为 parent_not_found，查询次数相同、不写', async () => {
    const a = await setup()
    const b = await setup()
    const hiddenParent = await a.create({ workspace: OTHER_WS })
    const visibleParent = await a.create()
    // bot 只留 WS：OTHER_WS 不在范围。
    for (const e of [a, b]) {
      writePrincipal(e.home, 'bot', { ...ROLES.bot.file, workspaces: [WS] })
      e.must(await e.setEntry('bot'))
    }
    expect((await createAs(a, 2, { goal: 'g', workspace: OTHER_WS })).body.error.code).toBe(
      'unknown_workspace',
    )
    expect((await createAs(a, 2, { goal: 'g', workspace: 'ws/nope' })).body.error.code).toBe(
      'unknown_workspace',
    )
    const bot = roleCaller({ id: 'bot', workspaces: [WS] })
    const ca = counted(a)
    const cb = counted(b)
    const body = relayed({ goal: 'g', workspace: WS, parent: hiddenParent.id })
    const seqs = [a.store.seq(), b.store.seq()]
    const ra = await ca.service.createTask(body, { caller: bot })
    const rb = await cb.service.createTask(body, { caller: bot })
    expect(!ra.ok && ra.error.code).toBe('parent_not_found')
    expect(JSON.stringify(ra)).toBe(JSON.stringify(rb))
    expect(ca.calls).toEqual(cb.calls)
    expect([a.store.seq(), b.store.seq()]).toEqual(seqs)
    // 看得到的同项目父任务：建成；每次都先认重发号，没有旧的才核父任务。
    const cv = counted(a)
    const made = await cv.service.createTask(
      relayed({ goal: 'g', workspace: WS, parent: visibleParent.id, idempotency_key: 'order' }),
      { caller: bot },
    )
    expect(made.ok && made.data.created).toBe(true)
    expect(
      cv.calls.filter((x) => x === 'roleTaskLookup' || x === 'findTaskByIdempotencyKey'),
    ).toEqual([
      'findTaskByIdempotencyKey',
      'roleTaskLookup',
      'findTaskByIdempotencyKey',
      'findTaskByIdempotencyKey',
      'roleTaskLookup',
    ])
    const ok = await createAs(a, 2, { goal: 'g', workspace: WS, parent: visibleParent.id })
    expect(ok.status).toBe(201)
  })

  test('看得到的跨项目父任务：新键是 workspace_mismatch，用过的键是内容不一样；都不写', async () => {
    const e = await setup()
    e.must(await e.setEntry('bot'))
    const parent = await e.create({ workspace: OTHER_WS })
    const bot = roleCaller({ id: 'bot', workspaces: [WS, OTHER_WS] })
    const first = await e.delivery.createTask(
      relayed({ goal: 'g', workspace: WS, idempotency_key: 'k' }),
      { caller: bot },
    )
    expect(first.ok).toBe(true)
    const seq = e.store.seq()
    for (const [key, code] of [
      ['k', 'idempotency_conflict'],
      ['fresh', 'workspace_mismatch'],
    ] as const) {
      const r = await e.delivery.createTask(
        relayed({ goal: 'g', workspace: WS, parent: parent.id, idempotency_key: key }),
        { caller: bot },
      )
      expect(!r.ok && r.error.code).toBe(code)
    }
    // 经真实路由同样如此。
    const http = await createAs(e, 2, {
      goal: 'g',
      workspace: WS,
      parent: parent.id,
      idempotency_key: 'k',
    })
    expect(http.body.error.code).toBe('idempotency_conflict')
    expect(e.store.seq()).toBe(seq)
  })

  test('键：使用者与角色同一个键各建一张，重建投影后各自取回自己的；角色响应里是原键', async () => {
    const e = await setup()
    e.must(await e.setEntry('bot'))
    const body = {
      goal: '整理反馈',
      workspace: WS,
      assignee: 'bot2',
      idempotency_key: 'same',
    }
    const user = await e.post('/v1/delivery-tasks', body)
    const role = await createAs(e, 2, body)
    expect(user.body.data.task.id).not.toBe(role.body.data.task.id)
    expect(role.body.data.task.idempotency_key).toBe('same')
    expect(role.text).not.toContain('role:bot:')
    expect(e.store.getTask(role.body.data.task.id)?.contract.idempotency_key).toBe(
      `${taskKeyPrefix('role:bot', 'relayed')}same`,
    )
    expect(e.store.rebuild().ok).toBe(true)
    const user2 = await e.post('/v1/delivery-tasks', body)
    const role2 = await createAs(e, 2, body)
    expect(user2.body.data.task.id).toBe(user.body.data.task.id)
    expect([role2.body.data.task.id, role2.body.data.created]).toEqual([
      role.body.data.task.id,
      false,
    ])
  })

  test('键：使用者用 role: 开头的键返回 reserved_idempotency_key', async () => {
    const e = await setup()
    const seq = e.store.seq()
    const r = await e.post('/v1/delivery-tasks', {
      goal: 'g',
      workspace: WS,
      idempotency_key: 'role:bot:x',
    })
    expect(r.body.error.code).toBe('reserved_idempotency_key')
    expect(e.store.seq()).toBe(seq)
  })

  test('键：24 字符角色经真实路由用 200 字符原键新建、重试、重建投影后再取，三次都返回原键；201 字符 400', async () => {
    const e = await setup()
    e.must(await e.setEntry(LONG_ROLE))
    const key = 'k'.repeat(200)
    const body = { goal: 'g', workspace: WS, idempotency_key: key }
    const first = await createAs(e, 5, body)
    const retry = await createAs(e, 5, body)
    expect(e.store.rebuild().ok).toBe(true)
    const rebuilt = await createAs(e, 5, body)
    const replies = [first, retry, rebuilt]
    expect(replies.map((r) => r.status)).toEqual([201, 200, 200])
    expect(replies.map((r) => r.body.data.task.idempotency_key)).toEqual([key, key, key])
    expect(new Set(replies.map((r) => r.body.data.task.id)).size).toBe(1)
    expect(e.store.getTask(first.body.data.task.id)?.contract.idempotency_key).toBe(
      `${taskKeyPrefix(`role:${LONG_ROLE}`, 'relayed')}${key}`,
    )
    const tooLong = await createAs(e, 5, { ...body, idempotency_key: 'k'.repeat(201) })
    expect([tooLong.status, tooLong.body.error.code]).toEqual([400, 'invalid_arguments'])
  })
})

describe('上报与代交', () => {
  test('请求体里的凭据、代交对象字段被拒，不写账本', async () => {
    const e = await setup()
    const task = await e.create()
    const c = (await claim(e, 1, task.id)).body.data.claim.claim_id
    const seq = e.store.seq()
    for (const extra of [
      { credential: { kind: 'user' } },
      { on_behalf_of: 'user' },
      { self_confirmed: true },
    ]) {
      const r = await report(e, 1, task.id, sheet(c, extra))
      expect([r.status, r.body.error.code]).toEqual([400, 'invalid_arguments'])
    }
    expect(e.store.seq()).toBe(seq)
  })

  test('代交：人参与的角色用代交凭据交，记凭据快照与代使用者交；本人签收记本人确认；自动化角色交的不是本人确认', async () => {
    const e = await setup()
    const task = await e.create()
    const c = (await claim(e, 1, task.id)).body.data.claim.claim_id
    const r = await report(e, 1, task.id, sheet(c))
    expect(r.status).toBe(200)
    const sub = e.store.pendingSubmission(task.id)
    expect(sub?.submitted_by).toBe('role:helper')
    expect(sub?.on_behalf_of).toBe('user')
    expect(sub?.credential).toEqual({
      id: 'tok_000000000001',
      role_id: 'helper',
      kind: 'human',
      delegate: true,
    })
    const accepted = await e.post(`/v1/tasks/${task.id}/accept`, {
      submission_id: sub?.submission_id,
    })
    expect(accepted.body.data.submission.decision.self_confirmed).toBe(true)
    const shown = await e.show(task.id)
    expect(shown.delivery.record).toMatchObject({
      handled_by: 'role:helper',
      submitted: { submitted_by: 'role:helper', on_behalf_of: 'user' },
      signed: { by: 'user', self_confirmed: true },
    })

    const auto = await e.create()
    const c2 = (await claim(e, 2, auto.id)).body.data.claim.claim_id
    await report(e, 2, auto.id, sheet(c2))
    const s2 = e.store.pendingSubmission(auto.id)
    expect(s2?.on_behalf_of).toBeNull()
    const a2 = await e.post(`/v1/tasks/${auto.id}/accept`, { submission_id: s2?.submission_id })
    expect(a2.body.data.submission.decision.self_confirmed).toBe(false)
    // 本人自己领、自己交、自己签：本人确认。
    const own = await e.create()
    const c3 = await e.claim(own.id)
    const s3 = await e.submitted(own.id, c3)
    const a3 = await e.post(`/v1/tasks/${own.id}/accept`, { submission_id: s3 })
    expect(a3.body.data.submission.decision.self_confirmed).toBe(true)
  })

  test('同一角色的另一张凭据续交旧领取成功；角色失去项目权限后看不到（删除重建见 roles-manage，到期见 delivery-expiry）', async () => {
    const e = await setup()
    const task = await e.create()
    const c = (await claim(e, 1, task.id)).body.data.claim.claim_id
    // 凭据 4 是同一角色（同类别）的另一份凭据。
    const r = await report(e, 4, task.id, sheet(c))
    expect(r.status).toBe(200)
    expect(e.store.pendingSubmission(task.id)?.credential).toMatchObject({ id: 'tok_000000000004' })

    const gone = await e.create()
    const cg = (await claim(e, 1, gone.id)).body.data.claim.claim_id
    writePrincipal(e.home, 'helper', { ...ROLES.helper.file, workspaces: [OTHER_WS] })
    const seq = e.store.seq()
    const denied = await report(e, 4, gone.id, sheet(cg))
    expect([denied.status, denied.body.error.code]).toEqual([404, 'not_found'])
    expect(e.store.seq()).toBe(seq)
  })

  test('上报隐藏对照：看得到的成功；看不到的与不存在的经真实上报路由响应相同，账本不变', async () => {
    const a = await setup()
    const b = await setup()
    const visible = await a.create()
    const c = (await claim(a, 1, visible.id)).body.data.claim.claim_id
    expect((await report(a, 1, visible.id, sheet(c))).status).toBe(200)
    const hidden = await a.create({ workspace: OTHER_WS })
    const hc = await a.claim(hidden.id)
    const seqs = [a.store.seq(), b.store.seq()]
    const inA = await report(a, 1, hidden.id, sheet(hc))
    const inB = await report(b, 1, hidden.id, sheet(hc))
    expect([inA.status, inA.body.error.code]).toEqual([404, 'not_found'])
    expect(inA.text).toBe(inB.text)
    expect([a.store.seq(), b.store.seq()]).toEqual(seqs)
  })

  test('使用者令牌声明 claude 经真实交付入口：领取、上报、换手都是 user_only，且没有事件', async () => {
    const e = await setup()
    const task = await e.create()
    const c = await e.claim(task.id)
    const seq = e.store.seq()
    const claude = e.as('claude')
    const calls = [
      e.call('POST', `/v1/tasks/${task.id}/claim`, {}, claude),
      e.call('POST', `/v1/tasks/${task.id}/report`, sheet(c), claude),
      e.call('POST', `/v1/tasks/${task.id}/handoff`, { mode: 'release', seen_claim_id: c }, claude),
    ]
    for (const r of await Promise.all(calls)) {
      expect([r.status, r.body.error.code]).toEqual([403, 'user_only'])
    }
    expect(e.store.seq()).toBe(seq)
  })

  test('本人持有领取时助手直接交：not_claimant，账本不变', async () => {
    const e = await setup()
    const task = await e.create()
    const c = await e.claim(task.id)
    const seq = e.store.seq()
    const r = await report(e, 1, task.id, sheet(c))
    expect(r.body.error.code).toBe('not_claimant')
    expect(e.store.seq()).toBe(seq)
  })
})
