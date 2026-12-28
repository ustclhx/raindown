import { afterEach, describe, expect, test } from 'bun:test'
import { fail, ok, type Principal, type TaskBasis, type TaskView } from '@raindown/core'
import {
  type DeliveryHooks,
  type HookAct,
  joinDeliveryHooks,
  type SettleFn,
  type SettleOutcome,
} from '../src/delivery/hooks.ts'
import type { EventInput } from '../src/index.ts'
import { createTrialService } from '../src/principals/trial.ts'
import { askedSeq } from './asked-seq.ts'
import { chatBasis, flowBasis, taskFrom } from './basis-fixtures.ts'
import { deliveryEnv, type Env, OTHER_WS, ROLES, WS } from './delivery-fixtures.ts'
import { must } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 四个接入点真的接在领取、上报、说明和结算上（add-task-sharing-rules D8）：什么时候问、问的先后、
 * 说不行时账本不动、重发不再算一遍、写到一半出错整批不落账。
 */

const BOT = 2
const BOT2 = 3
const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

async function setup(hooks: Partial<DeliveryHooks>, o: Parameters<typeof deliveryEnv>[0] = {}) {
  const e = await deliveryEnv({
    roles: true,
    hooks: { ...joinDeliveryHooks(), ...hooks },
    ...o,
  })
  envs.push(e)
  const auto = (over: object = {}) =>
    e.create({ assignee: 'bot', owner_sign_off: false, ...over }).then((t) => t.id)
  const claim = (id: string, n = BOT) => e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
  const claimed = async (id: string, n = BOT) => {
    const r = await claim(id, n)
    if (!r.body.ok) throw new Error(r.text)
    return r.body.data.claim.claim_id as string
  }
  const report = (id: string, body: object, n = BOT) =>
    e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, body)
  const next = (n = BOT) => e.roleCall(n, 'POST', '/v1/tasks/claim-next', {})
  const answer = (id: string) =>
    e.post(`/v1/tasks/${id}/reply`, { block_seq: askedSeq(e.store.taskEvents(id)), text: 'A' })
  const items = () =>
    e.store.eventsAfter(0, {}, 100_000).filter((x) => x.type === 'inbox.item_created')
  /** 账本里真的带着来源的一张，指给 bot2（它能接只读任务）。 */
  let made = 0
  const from = async (basis?: TaskBasis) => {
    const { deliverable } = await e.create()
    if (deliverable === null) throw new Error('没有约定')
    return taskFrom(e.store, `t-from-${++made}`, basis, {
      workspace: WS,
      deliverable,
      assignee: 'bot2',
    })
  }
  return { e, from, auto, claim, claimed, report, next, answer, items }
}

const sheet = (claim_id: string, extra: object = {}) => ({
  claim_id,
  status: 'ready',
  summary: '整理好了',
  fields: { output: '见共享文档' },
  ...extra,
})
const failed = (claim_id: string, extra: object = {}) => ({
  claim_id,
  status: 'failed',
  summary: '做不下去',
  reason: '缺权限',
  ...extra,
})
const question = (claim_id: string, extra: object = {}) => ({
  claim_id,
  status: 'question',
  summary: '标题用哪个',
  question: '标题用哪个？',
  options: [
    { label: 'A', description: '短' },
    { label: 'B', description: '长' },
  ],
  recommended: 'A',
  ...extra,
})
/** 结算时多写的一条：用收件箱条目代替下一步的任务。 */
const nextStep = (n: number | string): EventInput => ({
  type: 'inbox.item_created',
  workspace: WS,
  payload: {
    item_id: `dg.next-${n}`,
    level: 'digest',
    source: 'digest',
    source_ref: `next-${n}`,
    title: '下一步',
    body: '',
    actions: [],
  },
})
const NO = { code: 'not_claimable', message: '同时在做的满了' } as const

describe('不带编号领取时先问有没有对话', () => {
  test('没有对话照常给任务；有对话、出错都不领任务', async () => {
    let answer: ReturnType<DeliveryHooks['beforeTasks']> = null
    const asked: string[] = []
    const t = await setup({
      beforeTasks: (caller) => {
        asked.push(caller.principal.id)
        return answer
      },
    })
    const id = await t.auto()
    const seq = t.e.store.seq()
    answer = ok({ turn_id: 'q-1', claim_id: 'c-1' })
    // 给出的一轮由对话那一路的路由备好；还没装时如实报错，不当成领到了任务。
    expect((await t.next()).body.error.code).toBe('internal_error')
    answer = fail('failure', 'not_claimable', '这一轮给不了')
    expect((await t.next()).body.error.code).toBe('not_claimable')
    expect(t.e.store.seq()).toBe(seq)
    answer = null
    expect((await t.next()).body.data.brief.id).toBe(id)
    expect(asked).toEqual(['bot', 'bot', 'bot'])
  })

  test('问的时候带的是请求到达的时刻：之后认角色、读请求体花了多久都不算进去', async () => {
    const at: number[] = []
    const reads: number[] = []
    let clock: Env['clock'] | undefined
    const t = await setup(
      {
        beforeTasks: (_caller, when) => {
          at.push(when)
          return null
        },
      },
      {
        // 每读一次角色文件，时钟走一分钟：第一次在进路由之前，第二次在读完请求体之后。
        afterPrincipalRead: async () => {
          clock?.advance(60_000)
          if (clock) reads.push(clock.peek())
        },
      },
    )
    clock = t.e.clock
    const sent = clock.peek()
    expect((await t.next()).body.data).toMatchObject({ kind: 'none' })
    expect(reads.length).toBeGreaterThan(1)
    expect(at).toEqual([sent])
  })

  test('有试单先给试单，不问对话；名额满了照样问', async () => {
    let asked = 0
    const t = await setup({
      beforeTasks: () => {
        asked++
        return null
      },
    })
    writePrincipal(t.e.home, 'bot', { ...ROLES.bot.file, max_active: 1 })
    const trial = createTrialService({
      ledger: t.e.store,
      home: t.e.home,
      tokens: t.e.tokens as NonNullable<Env['tokens']>,
    })
    const run = must(await trial.start('bot'))
    const first = await t.next()
    expect([first.body.data.kind, asked]).toEqual(['task', 0])
    expect(first.body.data.brief.id).toBe(run.main_task_id)
    await t.claimed(await t.auto())
    await t.auto()
    expect((await t.next()).body.data).toMatchObject({ kind: 'none' })
    expect(asked).toBe(1)
  })
})

describe('不让经手的', () => {
  test('按编号领被拒并说明原因，不带编号当作没有这张；放行后照常领', async () => {
    let no = true
    const t = await setup({ refuse: (_t, _r, act) => (no && act === 'claim' ? NO : null) })
    const id = await t.auto()
    const seq = t.e.store.seq()
    const r = await t.claim(id)
    expect([r.status, r.body.error.code, r.body.error.message]).toEqual([409, NO.code, NO.message])
    expect((await t.next()).body.data.kind).toBe('none')
    expect(t.e.store.seq()).toBe(seq)
    no = false
    expect((await t.next()).body.data.brief.id).toBe(id)
  })

  test('看不到的、领取规则不让领的，都不问到接入点', async () => {
    const asked: string[] = []
    const t = await setup({
      refuse: (_task, role, act) => {
        asked.push(`${role.id} ${act}`)
        return NO
      },
    })
    // 能建任务的角色不能接只读任务；bot2 进不了另一个项目。
    const readonly = await t.e.create({ readonly: true })
    expect((await t.claim(readonly.id)).body.error.code).not.toBe(NO.code)
    const other = await t.e.create({ workspace: OTHER_WS })
    expect((await t.claim(other.id, BOT2)).body.error.code).toBe('not_found')
    expect(asked).toEqual([])
    // 正向对照。
    const plain = await t.e.create()
    expect((await t.claim(plain.id, BOT2)).body.error.code).toBe(NO.code)
    expect(asked).toEqual(['bot2 claim'])
  })

  test('领取后、返回说明前才变成不让的：不给说明，写明原因', async () => {
    let claims = 0
    const t = await setup({
      refuse: (_t, _r, act) => (act === 'claim' && ++claims > 1 ? NO : null),
    })
    const r = await t.claim(await t.auto())
    expect([r.body.error?.code, r.body.data]).toEqual([NO.code, undefined])
  })

  test('上报被拒时账本不动，也不结算', async () => {
    let settled = 0
    const t = await setup({
      refuse: (_t, _r, act) => (act === 'report' ? NO : null),
      prepareSettle: async () => () => {
        settled++
        return ok([])
      },
    })
    const id = await t.auto()
    const c = await t.claimed(id)
    const seq = t.e.store.seq()
    for (const body of [sheet(c), failed(c), question(c)])
      expect((await t.report(id, body)).body.error.code).toBe(NO.code)
    expect([t.e.store.seq(), settled]).toEqual([seq, 0])
  })

  test('重新指派时也问：转给别人、重试被拒；退回已完成的改由使用者安排', async () => {
    const acts: [HookAct, string][] = []
    let no = false
    const t = await setup({
      refuse: (_task: TaskView, role: Principal, act) => {
        if (act === 'assign') acts.push([act, role.id])
        return no && act === 'assign' ? NO : null
      },
    })
    const a = await t.auto()
    const c = await t.claimed(a)
    no = true
    const moved = await t.e.post(`/v1/tasks/${a}/handoff`, {
      mode: 'reassign',
      to: 'bot2',
      seen_claim_id: c,
      stop_confirmed: true,
    })
    expect(moved.body.error.code).toBe(NO.code)
    await t.report(a, failed(c))
    expect((await t.e.post(`/v1/tasks/${a}/retry`)).body.error.code).toBe(NO.code)
    expect(t.e.store.getTask(a)?.status).toBe('failed')

    const b = await t.auto()
    const done = await t.report(b, sheet(await t.claimed(b)))
    const back = await t.e.post(`/v1/tasks/${b}/return`, {
      submission_id: done.body.data.submission.submission_id,
      reason: '再改',
    })
    expect(back.status).toBe(200)
    const requeued = t.e.store.latestTaskEvent(b, 'task.requeued')
    expect(requeued?.payload).toMatchObject({ assignee: null, reason: 'owner_return' })
    expect(back.body.data.unassigned).toBe('role_unfit')
    expect(acts).toEqual([
      ['assign', 'bot2'],
      ['assign', 'bot'],
      ['assign', 'bot'],
    ])
  })
})

describe('收尾时同一批接着写', () => {
  /** 记下每次结算拿到的结果，并多写一条。 */
  function recorder() {
    const outcomes: SettleOutcome[] = []
    const settle: SettleFn = (outcome) => {
      outcomes.push(outcome)
      return ok([nextStep(outcomes.length)])
    }
    return { outcomes, hooks: { prepareSettle: async () => settle } }
  }

  test('自动完成、报失败各写一条，以中枢的身份排在同一批最后；回执里的序号还是上报那条', async () => {
    const { outcomes, hooks } = recorder()
    const t = await setup(hooks)
    const a = await t.auto()
    expect((await t.report(a, sheet(await t.claimed(a)))).status).toBe(200)
    const b = await t.auto()
    const down = await t.report(b, failed(await t.claimed(b)))
    const failedAt = t.e.store.latestTaskEvent(b, 'task.failed')?.seq as number
    expect(down.body.data).toEqual({ seq: failedAt })
    expect(outcomes).toEqual([
      {
        kind: 'done',
        submission: {
          submission_id: t.e.store.taskSubmissions(a)[0]?.submission_id as string,
          summary: '整理好了',
          fields: [expect.objectContaining({ name: 'output' })],
          external: false,
        },
      },
      { kind: 'failed', reason: '缺权限', external: false },
    ])
    const [one, two] = t.items()
    expect([one?.actor, two?.actor]).toEqual(['hub', 'hub'])
    expect(one?.seq).toBe((t.e.store.latestTaskEvent(a, 'task.auto_accepted')?.seq as number) + 1)
    expect(two?.seq).toBe(failedAt + 1)
  })

  test('要使用者看的、提问、报卡住都不结算', async () => {
    const { outcomes, hooks } = recorder()
    const t = await setup(hooks)
    const a = await t.auto({ owner_sign_off: true })
    await t.report(a, sheet(await t.claimed(a)))
    expect(t.e.store.getTask(a)?.status).toBe('verifying')
    const b = await t.auto()
    await t.report(b, question(await t.claimed(b)))
    expect([outcomes, t.items()]).toEqual([[], []])
  })

  test('重发 100 次：返回原来那次，不再算一遍，多写的还是一条', async () => {
    const { outcomes, hooks } = recorder()
    const t = await setup(hooks)
    for (const body of [sheet, failed]) {
      const id = await t.auto()
      const c = await t.claimed(id)
      const before = outcomes.length
      for (let i = 0; i < 100; i++)
        expect((await t.report(id, body(c, { idempotency_key: 'k-1' }))).status).toBe(200)
      expect(outcomes.length).toBe(before + 1)
    }
    expect(t.items()).toHaveLength(2)
  })

  test('算不出来、写到一半出错：整批不落账，领取还在；重发后恰好一条', async () => {
    let mode: 'refuse' | 'bad' | 'fine' = 'refuse'
    const t = await setup({
      prepareSettle: async () => () =>
        mode === 'refuse'
          ? fail('failure', 'not_claimable', '接手的模型不对')
          : ok([
              nextStep(`${t.items().length}`),
              ...(mode === 'bad'
                ? [{ ...nextStep('x'), payload: { item_id: '' } } as unknown as EventInput]
                : []),
            ]),
    })
    for (const body of [sheet, failed]) {
      const id = await t.auto()
      const c = await t.claimed(id)
      const seq = t.e.store.seq()
      const had = t.items().length
      const send = () => t.report(id, body(c, { idempotency_key: 'k-1' }))
      mode = 'refuse'
      const r = await send()
      expect([r.body.error.code, r.body.error.message]).toEqual(['not_claimable', '接手的模型不对'])
      mode = 'bad'
      expect((await send()).body.ok).toBe(false)
      expect(t.e.store.seq()).toBe(seq)
      expect(t.e.store.activeClaim(id)?.claim_id).toBe(c)
      mode = 'fine'
      expect((await send()).status).toBe(200)
      expect((await send()).status).toBe(200)
      expect(t.items().length).toBe(had + 1)
    }
  })

  test('两份同时交，100 轮：两份都完成时恰好多写一条', async () => {
    const pairs = new Map<string, string>()
    const t = await setup({
      // 备料时让出一次，两份的同步段才会真的一前一后挨着。
      prepareSettle: async (task) => {
        await Promise.resolve()
        const other = pairs.get(task.id) as string
        return () => ok(t.e.store.getTask(other)?.status === 'done' ? [nextStep(task.id)] : [])
      },
    })
    for (let round = 0; round < 100; round++) {
      const [a, b] = [await t.auto(), await t.auto()]
      pairs.set(a, b).set(b, a)
      const [ca, cb] = [await t.claimed(a), await t.claimed(b)]
      const both = await Promise.all([t.report(a, sheet(ca)), t.report(b, sheet(cb))])
      expect(both.map((r) => r.status)).toEqual([200, 200])
      expect(t.items().length).toBe(round + 1)
    }
  }, 60_000)

  test('备料期间交的人被改掉：按刚读到的身份重新核，不收也不写', async () => {
    let change = () => {}
    const t = await setup({
      prepareSettle: async () => {
        change()
        return () => ok([nextStep(1)])
      },
    })
    const id = await t.auto()
    const c = await t.claimed(id)
    const seq = t.e.store.seq()
    change = () => writePrincipal(t.e.home, 'bot', { ...ROLES.bot.file, workspaces: [OTHER_WS] })
    expect((await t.report(id, sheet(c))).body.ok).toBe(false)
    expect(t.e.store.seq()).toBe(seq)
  })
})

describe('按来源要求上报', () => {
  test('工作流的四种上报都要带重发号，没带的说明怎么改、账本不动；带上就收', async () => {
    const t = await setup({})
    let run = 0
    for (const body of [
      sheet,
      failed,
      question,
      (c: string) => ({
        claim_id: c,
        status: 'blocked',
        summary: '缺资料',
        missing: '反馈表',
        tried: '找过',
      }),
    ]) {
      const id = await t.from(flowBasis({ run_id: `r-${String(++run).padStart(16, '0')}` }))
      const c = await t.claimed(id, BOT2)
      const seq = t.e.store.seq()
      const r = await t.report(id, body(c), BOT2)
      expect([r.status, r.body.error.code]).toEqual([400, 'invalid_arguments'])
      expect(r.body.error.message).toContain('idempotency_key')
      expect(r.body.error.details).toEqual([
        expect.objectContaining({ field: 'idempotency_key', code: 'missing_field' }),
      ])
      expect(t.e.store.seq()).toBe(seq)
      expect((await t.report(id, { ...body(c), idempotency_key: 'k-1' }, BOT2)).status).toBe(200)
    }
  })

  test('回答之后：工作流的旧编号不能用，重新领一次才行；重发原来那次照样返回原结果', async () => {
    const t = await setup({})
    const id = await t.from(flowBasis())
    const c = await t.claimed(id, BOT2)
    const asked = await t.report(id, question(c, { idempotency_key: 'k-1' }), BOT2)
    await t.answer(id)
    const seq = t.e.store.seq()
    for (const body of [sheet, failed, question]) {
      const r = await t.report(id, body(c, { idempotency_key: 'k-2' }), BOT2)
      expect([r.status, r.body.error.code]).toEqual([409, 'claim_inactive'])
      expect(r.body.error.message).toContain('再领一次')
    }
    const again = await t.report(id, question(c, { idempotency_key: 'k-1' }), BOT2)
    expect(again.body.data).toEqual({ seq: asked.body.data.seq, duplicate: true })
    expect(t.e.store.seq()).toBe(seq)
    const fresh = await t.next(BOT2)
    expect(fresh.body.data.brief.id).toBe(id)
    const now = fresh.body.data.claim.claim_id
    expect((await t.report(id, sheet(now, { idempotency_key: 'k-3' }), BOT2)).status).toBe(200)
  })

  test('没有来源的和对话里的照旧：不带重发号也收，回答之后旧编号接着用', async () => {
    const t = await setup({})
    for (const basis of [undefined, chatBasis]) {
      const id = await t.from(basis)
      const c = await t.claimed(id, BOT2)
      expect((await t.report(id, question(c), BOT2)).status).toBe(200)
      await t.answer(id)
      expect((await t.report(id, sheet(c), BOT2)).status).toBe(200)
      expect(t.e.store.getTask(id)?.status).toBe('done')
    }
  })
})

describe('说明里另加的一段', () => {
  test('领到时和之后重读都有，只给手上领着的人；没有内容时说明逐字节不变', async () => {
    let on = true
    const rooms: number[] = []
    const t = await setup({
      briefExtra: (_task, claim, room) => {
        rooms.push(room)
        return on ? { flow: { claim: claim.claim_id }, notes: ['补一句'] } : null
      },
    })
    const { id } = await t.e.create({ assignee: 'bot' })
    const got = await t.claim(id)
    const c = got.body.data.claim.claim_id
    expect(got.body.data.brief).toMatchObject({ flow: { claim: c }, notes: ['补一句'] })
    const read = await t.e.roleCall(BOT, 'GET', `/v1/tasks/${id}`)
    expect(read.body.data.brief ?? read.body.data).toMatchObject({ flow: { claim: c } })
    // 同项目的别人读同一张：没有这一段，也不问。
    const asked = rooms.length
    const other = await t.e.roleCall(BOT2, 'GET', `/v1/tasks/${id}`)
    expect([other.status, other.text.includes('"flow"'), rooms.length]).toEqual([200, false, asked])
    expect(rooms.every((r) => r > 0 && r <= 8192)).toBe(true)
    on = false
    const without = await t.e.roleCall(BOT, 'GET', `/v1/tasks/${id}`)
    const plain = await setup({})
    expect(without.text).not.toContain('"flow"')
    expect(Object.keys(without.body.data)).toEqual(
      Object.keys(
        await (async () => {
          const task = await plain.e.create({ assignee: 'bot' })
          await plain.claimed(task.id)
          return (await plain.e.roleCall(BOT, 'GET', `/v1/tasks/${task.id}`)).body.data
        })(),
      ),
    )
  })
})
