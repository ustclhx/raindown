import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadPrincipal, ok, type TaskBasis } from '@raindown/core'
import { type DeliveryHooks, joinDeliveryHooks } from '../src/delivery/hooks.ts'
import type { EventInput } from '../src/index.ts'
import { taskKeyPrefix } from '../src/ledger/task-rules.ts'
import { createTaskService, principalNowFrom } from '../src/ledger/tasks.ts'
import { chatBasis, flowBasis, flowDraft, taskFrom } from './basis-fixtures.ts'
import { deliveryEnv, type Env, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { ensureRunsOf } from './flow-ledger-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 读到一半、写到一半时事情变了（add-task-sharing-rules D2、D4、D8）：等待期间换手、换领取、任务刚建成、
 * 交的人被改掉；以及读不出角色文件、账本报错时，不能悄悄少做一步，也不能把看不到的任务说出去。
 */

/** `bot2` 的凭据；`helper` 有 1 和 4 两份。 */
const BOT2 = 3
const HELPER = 1
const HELPER_AGAIN = 4
const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

let made = 0
async function setup(
  o: Partial<DeliveryHooks> = {},
  opts: Omit<Parameters<typeof deliveryEnv>[0] & object, 'roles' | 'hooks'> = {},
) {
  const e = await deliveryEnv({ roles: true, hooks: { ...joinDeliveryHooks(), ...o }, ...opts })
  envs.push(e)
  const { deliverable } = await e.create()
  if (deliverable === null) throw new Error('没有约定')
  const put = (basis: TaskBasis | undefined, assignee = 'bot2') =>
    taskFrom(e.store, `t-race-${++made}`, basis, { workspace: WS, deliverable, assignee })
  const claimed = async (n: number, id: string) => {
    const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
    if (!r.body.ok) throw new Error(r.text)
    return r.body.data.claim.claim_id as string
  }
  const report = (n: number, id: string, body: object) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
  return { e, deliverable, put, claimed, report }
}
const ready = (claim_id: string, key = 'k-1') => ({
  claim_id,
  status: 'ready',
  summary: '写好了',
  fields: { output: '见共享文档' },
  idempotency_key: key,
})
const failed = (claim_id: string) => ({
  claim_id,
  status: 'failed',
  summary: '做不了',
  reason: '缺资料',
  idempotency_key: 'k-1',
})
const flowOf = () => flowBasis({ run_id: `r-${(++made).toString(16).padStart(16, '0')}` })
const MARK = '只给这次领取看的话'
const noted = { briefExtra: () => ({ notes: { items: [MARK] } }) } as Partial<DeliveryHooks>

/** 每次请求先认证读一次角色文件，读完再核时又读一次；在第 `at` 次读完的那一刻做 `swap`，之后没有别的等待。 */
function atRead(role: string) {
  let swap: (() => Promise<void> | void) | null = null
  let reads = 0
  let nth = 2
  return {
    during: (fn: () => Promise<void> | void, at = 2) => {
      reads = 0
      nth = at
      swap = fn
    },
    done: () => swap === null,
    afterPrincipalRead: async (id: string) => {
      if (id !== role || swap === null || ++reads < nth) return
      const go = swap
      swap = null
      await go()
    },
  }
}
const reassign = async (e: Env, id: string, to: string) => {
  const last = e.store.taskClaims(id).at(-1)?.claim_id ?? null
  must(
    e.store.append(
      {
        type: 'task.handed_off',
        task_id: id,
        workspace: WS,
        payload: {
          mode: 'reassign',
          from_claim_id: last,
          previous_claim_id: last,
          previous_claimant: e.store.taskClaims(id).at(-1)?.claimant ?? null,
          stop_confirmed_claim_id: e.store.handoffStopClaim(id),
          to_claim: {
            claim_id: `c-${(++made).toString(16).padStart(16, '0')}`,
            claimant: `role:${to}`,
            due_at: new Date(e.clock.peek() + 3_600_000).toISOString(),
          },
        },
      } as EventInput,
      { actor: 'user' },
    ),
  )
}

describe('读到一半换了手、换了领取', () => {
  test.each([
    ['说明', ''],
    ['合同', '?section=contract'],
    ['历史', '?section=history'],
  ])('%s：返回前转给了别人，按不存在返回，不带另加的一段', async (_, query) => {
    const at = atRead('bot2')
    const { e, put, claimed } = await setup(noted, { afterPrincipalRead: at.afterPrincipalRead })
    for (const basis of [chatBasis, flowOf()]) {
      const id = put(basis)
      await claimed(BOT2, id)
      const read = () => e.roleCall(BOT2, 'GET', `/v1/tasks/${id}${query}`)
      const before = await read()
      expect([before.status, before.text.includes(MARK)]).toEqual([200, query === ''])
      at.during(() => reassign(e, id, 'helper'))
      const during = await read()
      expect(at.done()).toBe(true)
      expect([during.status, during.body.error?.code]).toEqual([404, 'not_found'])
      expect(during.text).not.toContain(MARK)
    }
  })

  test('重读说明时，同一个 bot 的另一个会话接手了：旧的那份丢掉，请它重读；没有另加一段的照旧', async () => {
    for (const extra of [true, false]) {
      const at = atRead('helper')
      const { e, put, claimed } = await setup(extra ? noted : {}, {
        afterPrincipalRead: at.afterPrincipalRead,
      })
      const id = put(chatBasis, 'helper')
      const old = await claimed(HELPER, id)
      at.during(async () => {
        await claimed(HELPER_AGAIN, id)
      })
      const during = await e.roleCall(HELPER, 'GET', `/v1/tasks/${id}`)
      expect(e.store.activeClaim(id)?.claim_id).not.toBe(old)
      expect(during.body.ok).toBe(!extra)
      expect(during.text).not.toContain(MARK)
      if (extra) expect(during.body.error.code).toBe('role_unavailable')
    }
  })

  test('领到之后、返回之前被另一个会话接手：不给说明，叫它停手；没有另加一段的照旧', async () => {
    for (const extra of [true, false]) {
      const at = atRead('helper')
      const { e, put, claimed } = await setup(extra ? noted : {}, {
        afterPrincipalRead: at.afterPrincipalRead,
      })
      const id = put(chatBasis, 'helper')
      // 领取的请求读三次：认证、读完请求体、说明生成之后；换在最后一次。
      at.during(async () => {
        await claimed(HELPER_AGAIN, id)
      }, 3)
      const r = await e.roleCall(HELPER, 'POST', `/v1/tasks/${id}/claim`, {})
      expect([at.done(), e.store.taskClaims(id).length]).toEqual([true, 2])
      expect(r.body.ok).toBe(!extra)
      expect(r.text).not.toContain(MARK)
      if (extra) expect([r.status, r.body.error.code]).toEqual([409, 'claim_inactive'])
    }
  })

  test('另加的一段太长：领取照样生效，不叫它去合同里找合同没有的内容', async () => {
    const { e, put } = await setup({
      briefExtra: () => ({ notes: { items: ['长'.repeat(4000)] } }),
    } as Partial<DeliveryHooks>)
    const id = put(chatBasis)
    const r = await e.roleCall(BOT2, 'POST', `/v1/tasks/${id}/claim`, {})
    expect([r.status, r.body.data.brief]).toEqual([200, null])
    expect(r.body.data.brief_error).toContain('在合同里也读不到')
    expect(r.body.data.brief_error).not.toContain('section=contract')
  })
})

describe('账本不收时不说出别的任务', () => {
  test('同一个键被占：账本的错误本身不带任务编号', async () => {
    const { e, deliverable } = await setup()
    const o = { workspace: WS, deliverable, assignee: 'bot2', key: 'same' }
    taskFrom(e.store, 't-secret', chatBasis, o)
    const seq = e.store.seq()
    const r = (() => {
      try {
        taskFrom(e.store, 't-next', chatBasis, o)
        return ''
      } catch (err) {
        return String(err)
      }
    })()
    expect(r).toContain('幂等键')
    expect(r).not.toContain('t-secret')
    expect(e.store.seq()).toBe(seq)
  })

  test.each([
    ['交结果', ready],
    ['报失败', failed],
  ])('%s：跟着写的那张撞了键或编号，整批不收，返回里没有看不到的任务', async (_, body) => {
    let next: () => EventInput = () => {
      throw new Error('没有准备')
    }
    const t = await setup({ prepareSettle: async () => () => ok([next()]) })
    const keyed = (id: string, basis: ReturnType<typeof flowOf>) => {
      const d = flowDraft(id, { workspace: WS, deliverable: t.deliverable, role: 'helper', basis })
      const p = d.payload as { contract: object }
      const idempotency_key = `${taskKeyPrefix('hub', 'flow')}same`
      return { ...d, payload: { ...p, contract: { ...p.contract, idempotency_key } } } as EventInput
    }
    /** 草稿的运行先开跑：之后写不进去只能是因为撞了。 */
    const ready = (d: EventInput) => {
      ensureRunsOf(t.e.store, d)
      return d
    }
    must(t.e.store.append(ready(keyed('t-secret', flowOf())), { actor: 'hub' }))
    expect((await t.e.roleCall(BOT2, 'GET', '/v1/tasks/t-secret')).status).toBe(404)
    for (const make of [() => keyed('t-next', flowOf()), () => keyed('t-secret', flowOf())]) {
      const id = t.put(flowOf())
      const claim = await t.claimed(BOT2, id)
      const [clash, fine] = [
        ready(make()),
        ready(
          flowDraft(`t-ok-${++made}`, {
            workspace: WS,
            deliverable: t.deliverable,
            role: 'helper',
            basis: flowOf(),
          }),
        ),
      ]
      const seq = t.e.store.seq()
      next = () => clash
      const r = await t.report(BOT2, id, body(claim))
      expect(r.body.ok).toBe(false)
      expect(r.text).not.toContain('t-secret')
      expect(r.body.error.message).toContain('重发号')
      expect(t.e.store.seq()).toBe(seq)
      // 不再撞了，原样重发就收。
      next = () => fine
      expect((await t.report(BOT2, id, body(claim))).status).toBe(200)
    }
  })
})

describe('回答时读不出角色文件', () => {
  const question = (claim_id: string) => ({
    claim_id,
    status: 'question',
    summary: '标题用哪个',
    question: '标题用哪个？',
    options: [
      { label: '甲', description: '短' },
      { label: '乙', description: '长' },
    ],
    recommended: '甲',
    idempotency_key: 'q-1',
  })
  test('工作流的照样等它重新来领，旧编号不能用；普通任务照旧接着做', async () => {
    const t = await setup()
    const file = join(t.e.home, 'config', 'principals', 'bot2.yaml')
    const good = readFileSync(file, 'utf8')
    for (const basis of [flowOf(), undefined]) {
      const id = t.put(basis)
      const old = await t.claimed(BOT2, id)
      expect((await t.report(BOT2, id, question(old))).status).toBe(200)
      writeFileSync(file, good.replace(/claim_minutes: \d+/, 'claim_minutes: -1'))
      const block_seq = t.e.store.latestTaskEvent(id, 'task.blocked')?.seq
      const answered = await t.e.post(`/v1/tasks/${id}/reply`, { block_seq, text: '甲' })
      writeFileSync(file, good)
      expect(answered.status).toBe(200)
      const freed = t.e.store.latestTaskEvent(id, 'task.unblocked')
      const waits = freed?.type === 'task.unblocked' ? freed.payload.await_pickup : null
      const late = await t.report(BOT2, id, ready(old))
      if (basis === undefined) {
        expect(waits).toBeUndefined()
        expect(late.status).toBe(200)
        continue
      }
      expect(waits).toEqual({ role: 'bot2', minutes: 120 })
      expect(late.body.error?.code).toBe('claim_inactive')
      // 原来那次提问照样能重发；重新领到的才能交。
      expect((await t.report(BOT2, id, question(old))).status).toBe(200)
      const fresh = await t.claimed(BOT2, id)
      expect((await t.report(BOT2, id, ready(old))).body.error?.code).toBe('claim_inactive')
      expect((await t.report(BOT2, id, ready(fresh))).status).toBe(200)
    }
  })

  test('账本里已经有没写"等它来取"的回答：旧编号照样不能用', async () => {
    const t = await setup()
    const id = t.put(flowOf())
    const old = await t.claimed(BOT2, id)
    expect((await t.report(BOT2, id, question(old))).status).toBe(200)
    const at = { task_id: id, workspace: WS }
    const reply_id = 'r-abcdef012345'
    must(
      t.e.store.appendMany(
        [
          {
            ...at,
            type: 'task.replied',
            payload: { reply_id, kind: 'text', via: 'cli', text: '甲' },
          },
          { ...at, type: 'task.unblocked', payload: { reply_id } },
        ] as EventInput[],
        { actor: 'user' },
      ),
    )
    expect(t.e.store.taskRound(id)).toBeNull()
    expect((await t.report(BOT2, id, ready(old))).body.error?.code).toBe('claim_inactive')
    expect((await t.report(BOT2, id, ready(await t.claimed(BOT2, id)))).status).toBe(200)
  })
})

describe('等待之后再核一遍', () => {
  test.each([
    ['有要接着写的', true],
    ['没有要接着写的', false],
  ])('备料期间交的人被改掉，%s：不收，账本不动', async (_, more) => {
    let change = () => {}
    const t = await setup({
      prepareSettle: async () => {
        change()
        return more ? () => ok([]) : null
      },
    })
    for (const body of [ready, failed]) {
      const id = t.put(flowOf())
      const claim = await t.claimed(BOT2, id)
      const seq = t.e.store.seq()
      change = () =>
        writePrincipal(t.e.home, 'bot2', { ...ROLES.bot2.file, workspaces: [OTHER_WS] })
      expect((await t.report(BOT2, id, body(claim))).body.ok).toBe(false)
      expect(t.e.store.seq()).toBe(seq)
      writePrincipal(t.e.home, 'bot2', ROLES.bot2.file)
      change = () => {}
      expect((await t.report(BOT2, id, body(claim))).status).toBe(200)
    }
  })

  test('转给别人时任务还不存在、读角色文件期间刚建成：按不存在返回，不绕过运行页', async () => {
    let build: (() => void) | null = null
    const t = await setup(
      {},
      {
        service: {
          principals: async (id: string) => {
            build?.()
            build = null
            return loadPrincipal(t.e.home, id)
          },
        },
      },
    )
    for (const basis of [flowOf(), undefined]) {
      const id = `t-race-${made + 1}`
      build = () => void t.put(basis)
      const r = await t.e.post(`/v1/tasks/${id}/handoff`, {
        mode: 'reassign',
        to: 'helper',
        seen_claim_id: null,
      })
      expect([r.status, r.body.error?.code]).toEqual([404, 'not_found'])
      // 没找到就不往下读了，也就没等出那张任务。
      expect(t.e.store.getTask(id)).toBeNull()
      build = null
    }
  })
})

describe('最后一次等待之后，写之前再同步读一次角色文件', () => {
  /** 文件已经读完、结果还没交回来的那一刻改掉：之后没有别的等待，只有写之前的同步读看得到。 */
  const moved = { ...ROLES.bot2.file, workspaces: [OTHER_WS] }
  const broken = { ...ROLES.bot2.file, claim_minutes: -1 }

  const settles: [string, Partial<DeliveryHooks>['prepareSettle']][] = [
    ['备料返回空值', async () => null],
    ['备料返回函数', async () => () => ok([])],
  ]
  const bodies: [string, typeof ready | typeof failed][] = [
    ['交结果', ready],
    ['报失败', failed],
  ]
  const four = settles.flatMap(([a, settle]) =>
    bodies.map(([b, body]) => [`${b}，${a}`, settle, body] as const),
  )

  test.each(four)(
    '%s：这时撤掉项目或写坏角色文件都不收，账本不动，恢复后原样重交成功',
    async (_, settle, body) => {
      const at = atRead('bot2')
      const t = await setup(
        { prepareSettle: settle as DeliveryHooks['prepareSettle'] },
        { afterPrincipalRead: at.afterPrincipalRead },
      )
      for (const [file, status, code] of [
        [moved, 404, 'not_found'],
        [broken, 403, 'role_unavailable'],
      ] as const) {
        const id = t.put(flowOf())
        const claim = await t.claimed(BOT2, id)
        const seq = t.e.store.seq()
        // 上报读三次：认证、读完请求体、备料之后。
        at.during(() => writePrincipal(t.e.home, 'bot2', file), 3)
        const r = await t.report(BOT2, id, body(claim))
        expect(at.done()).toBe(true)
        expect([r.body.error?.code, t.e.store.seq()]).toEqual([code, seq])
        expect(r.status).toBe(status)
        if (code === 'role_unavailable') expect(r.body.error.message).toContain('原样重交')
        writePrincipal(t.e.home, 'bot2', ROLES.bot2.file)
        expect((await t.report(BOT2, id, body(claim))).status).toBe(200)
      }
    },
  )

  test('备料期间文件就写坏了：同样写明可以原样重交', async () => {
    let change = () => {}
    const t = await setup({
      prepareSettle: async () => {
        change()
        return null
      },
    })
    const id = t.put(flowOf())
    const claim = await t.claimed(BOT2, id)
    const seq = t.e.store.seq()
    change = () => writePrincipal(t.e.home, 'bot2', broken)
    const r = await t.report(BOT2, id, ready(claim))
    expect([r.body.error?.code, t.e.store.seq()]).toEqual(['role_unavailable', seq])
    expect(r.body.error.message).toContain('原样重交')
  })

  test.each(bodies)('%s：没有来源的普通任务走同一处', async (_, body) => {
    const at = atRead('bot2')
    const t = await setup({}, { afterPrincipalRead: at.afterPrincipalRead })
    for (const [file, code] of [
      [moved, 'not_found'],
      [broken, 'role_unavailable'],
    ] as const) {
      const id = t.put(undefined)
      const claim = await t.claimed(BOT2, id)
      const seq = t.e.store.seq()
      at.during(() => writePrincipal(t.e.home, 'bot2', file), 3)
      let r = await t.report(BOT2, id, body(claim))
      if (!at.done()) throw new Error('没有读到第三次')
      expect([r.body.error?.code, t.e.store.seq()]).toEqual([code, seq])
      writePrincipal(t.e.home, 'bot2', ROLES.bot2.file)
      r = await t.report(BOT2, id, body(claim))
      expect(r.status).toBe(200)
    }
  })

  test('能力、登记的内容变了：都按新读到的判，不收，账本不动', async () => {
    const at = atRead('bot2')
    // 工作流那一路在这里核登记的模型；现在的角色文件还没有这一项，用领取时长代替。
    const t = await setup(
      {
        prepareSettle: async () => null,
        refuse: (_task, role, act) =>
          act === 'report' && role.claim_minutes === 45
            ? { code: 'role_not_authorized', message: '登记的内容和开跑时不一样' }
            : null,
      },
      { afterPrincipalRead: at.afterPrincipalRead },
    )
    for (const [change, code] of [
      [{ can: ['task_create'] }, 'readonly_task'],
      [{ claim_minutes: 45 }, 'role_not_authorized'],
    ] as const) {
      for (const body of [ready, failed]) {
        const id = t.put(flowOf())
        const claim = await t.claimed(BOT2, id)
        const seq = t.e.store.seq()
        at.during(() => writePrincipal(t.e.home, 'bot2', { ...ROLES.bot2.file, ...change }), 3)
        const r = await t.report(BOT2, id, body(claim))
        expect([at.done(), r.body.error?.code]).toEqual([true, code])
        expect(t.e.store.seq()).toBe(seq)
        writePrincipal(t.e.home, 'bot2', ROLES.bot2.file)
      }
    }
  })

  test('领取、领下一件：这时撤掉项目或写坏角色文件，不写领取', async () => {
    const at = atRead('bot2')
    const t = await setup({}, { afterPrincipalRead: at.afterPrincipalRead })
    for (const file of [moved, broken]) {
      for (const next of [false, true]) {
        const id = t.put(undefined)
        const seq = t.e.store.seq()
        at.during(() => writePrincipal(t.e.home, 'bot2', file))
        const path = next ? '/v1/tasks/claim-next' : `/v1/tasks/${id}/claim`
        const r = await t.e.roleCall(BOT2, 'POST', path, {})
        expect([at.done(), t.e.store.seq(), t.e.store.activeClaim(id)]).toEqual([true, seq, null])
        expect(r.text).not.toContain('"claim_id"')
        writePrincipal(t.e.home, 'bot2', ROLES.bot2.file)
      }
    }
  })

  test('领到之后、返回说明之前撤掉项目：不给说明', async () => {
    const at = atRead('bot2')
    const t = await setup(noted, { afterPrincipalRead: at.afterPrincipalRead })
    const id = t.put(chatBasis)
    at.during(() => writePrincipal(t.e.home, 'bot2', moved), 3)
    const r = await t.e.roleCall(BOT2, 'POST', `/v1/tasks/${id}/claim`, {})
    expect([at.done(), r.body.ok, r.body.error?.code]).toEqual([true, false, 'role_unavailable'])
    expect(r.text).not.toContain(MARK)
  })

  /** 交付服务自己读的角色文件（转给、退回、指派的目标）：读完、交回之前改掉。 */
  const lateRead = () => {
    let swap: (() => void) | null = null
    let home = ''
    return {
      at: (dir: string, fn: () => void) => {
        home = dir
        swap = fn
      },
      service: {
        principals: async (id: string) => {
          const loaded = await loadPrincipal(home, id)
          swap?.()
          swap = null
          return loaded
        },
      },
    }
  }

  test('转给：读完目标之后它没了这个项目或文件写坏，不转', async () => {
    const late = lateRead()
    const t = await setup({}, { service: late.service })
    for (const file of [moved, broken]) {
      const id = t.put(undefined, 'helper')
      const seq = t.e.store.seq()
      late.at(t.e.home, () => writePrincipal(t.e.home, 'bot2', file))
      const r = await t.e.post(`/v1/tasks/${id}/handoff`, {
        mode: 'reassign',
        to: 'bot2',
        seen_claim_id: null,
      })
      expect([r.body.error?.code, t.e.store.seq()]).toEqual(['role_not_authorized', seq])
      writePrincipal(t.e.home, 'bot2', ROLES.bot2.file)
    }
  })

  test('退回自动完成的：读完交结果的角色之后它没了这个项目，不再指回给它', async () => {
    const late = lateRead()
    const t = await setup({}, { service: late.service })
    const id = t.put(undefined)
    const claim = await t.claimed(BOT2, id)
    const done = await t.report(BOT2, id, ready(claim))
    expect(t.e.store.getTask(id)?.status).toBe('done')
    late.at(t.e.home, () => writePrincipal(t.e.home, 'bot2', moved))
    const r = await t.e.post(`/v1/tasks/${id}/return`, {
      submission_id: done.body.data.submission.submission_id,
      reason: '标题太长',
    })
    expect([r.status, r.body.data?.unassigned]).toEqual([200, 'role_gone'])
  })

  test('重试：读完原来指派的角色之后它变得接不了了，不重试', async () => {
    const hooks: DeliveryHooks = {
      ...joinDeliveryHooks(),
      refuse: (_task, role, act) =>
        act === 'assign' && role.claim_minutes === 45
          ? { code: 'role_not_authorized', message: '它现在接不了' }
          : null,
    }
    const late = lateRead()
    const t = await setup()
    const tasks = createTaskService({
      ledger: t.e.store,
      home: t.e.home,
      hooks,
      ...late.service,
      principalNow: principalNowFrom(t.e.home),
    })
    const id = t.put(undefined)
    expect((await t.report(BOT2, id, failed(await t.claimed(BOT2, id)))).status).toBe(200)
    const seq = t.e.store.seq()
    late.at(t.e.home, () =>
      writePrincipal(t.e.home, 'bot2', { ...ROLES.bot2.file, claim_minutes: 45 }),
    )
    const r = await tasks.retryTask(id, { actor: 'user', caller: { kind: 'user' } })
    expect([r.ok ? null : r.error.code, t.e.store.seq()]).toEqual(['role_not_authorized', seq])
  })

  test('建任务：读完指派的角色之后它没了这个项目，不建', async () => {
    const late = lateRead()
    const t = await setup({}, { service: late.service })
    const seq = t.e.store.seq()
    late.at(t.e.home, () => writePrincipal(t.e.home, 'bot2', moved))
    const r = await t.e.post('/v1/delivery-tasks', {
      goal: '写一段介绍',
      workspace: WS,
      deliverable: t.deliverable.name,
      assignee: 'bot2',
    })
    expect([r.body.error?.code, t.e.store.seq()]).toEqual(['role_not_authorized', seq])
  })
})
