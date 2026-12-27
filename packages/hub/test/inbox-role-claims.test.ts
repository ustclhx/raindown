import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type InboxItemView,
  TRIAL_CONFIRM_PROMPT,
  TRIAL_DELIVERABLE,
  TRIAL_DENIED_CODE,
  trialDecoyContract,
  trialMainContract,
} from '@raindown/core'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import {
  createInboxReactor,
  type EventInput,
  expiredItemId,
  type InboxReactor,
  type LedgerStore,
  TRIAL_TITLE_PREFIX,
} from '../src/index.ts'
import { askedSeq } from './asked-seq.ts'
import { inboxRig, local } from './channel-fixtures.ts'
import { deliveryEnv, type Env, ROLES } from './delivery-fixtures.ts'
import { claimIdOf, WS as LEDGER_WS, must, stepClock, tempLedger } from './ledger-helpers.ts'

/**
 * 角色领取的收件箱（add-role-claims 7.3）：inbox "交付任务的条目"里领取到期、换手关闭提问、
 * 提问与到期跨重启、换手前没回答的提问跨重启、提问未答时不会到期、试单里的提问。
 *
 * 角色经真实路由与凭据调用（凭据 1 helper、2 bot、3 bot2，见 `ROLES`）；到期由第 5 节的清扫函数写
 * `task.claim_expired`。"重启"是停掉反应器、用同一个游标文件新建一个再启动：补处理停机期间的事件，
 * 再做一次补偿核对（与中枢启动时一样）。时钟步长为 0，只有测试推进时间。
 */

const DAY = '2026-12-20'
const at = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00.000Z`)
const iso = (hhmm: string) => new Date(at(hhmm)).toISOString()

/**
 * 条目里的时间按中枢所在时区显示：本文件固定在东八区，预期直接写字面值（10:00Z 显示为 18:00，
 * 16:30Z 已是次日 00:30），不拿生产代码的格式化函数算预期。
 */
const savedTz = process.env.TZ
beforeAll(() => {
  process.env.TZ = 'Asia/Shanghai'
})
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ
  else process.env.TZ = savedTz
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

const QUESTION = {
  status: 'question',
  summary: '要确认标题',
  question: '标题用哪个？',
  options: [
    { label: 'A', description: '短' },
    { label: 'B', description: '长' },
  ],
  recommended: 'A',
}

async function setup() {
  const clock = stepClock(at('09:00'), 0)
  const e: Env = await deliveryEnv({ clock, roles: true })
  cleanups.push(e.cleanup)
  const dir = mkdtempSync(join(tmpdir(), 'raindown-inbox-roles-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const cursorPath = join(dir, 'inbox-reactor.json')
  let reactor: InboxReactor
  const startReactor = () => {
    reactor = createInboxReactor({ ledger: e.store, home: e.home, cursorPath })
    reactor.start()
  }
  startReactor()
  cleanups.push(() => reactor.stop())
  /** 停机再启动：新的反应器读同一个游标文件，补处理并核对。 */
  const restart = async () => {
    await reactor.idle()
    reactor.stop()
    startReactor()
    await reactor.idle()
  }
  /** 停机（不再处理新事件），返回"再启动"。 */
  const crash = async () => {
    await reactor.idle()
    reactor.stop()
    return async () => {
      startReactor()
      await reactor.idle()
    }
  }
  const idle = () => reactor.idle()
  const set = (hhmm: string) => clock.advance(at(hhmm) - clock.peek())
  const claim = async (n: number, id: string) => {
    const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})
    if (r.status !== 200) throw new Error(r.text)
    return r.body.data.claim.claim_id as string
  }
  const ask = async (n: number, id: string, claimId: string) => {
    const r = await e.roleCall(n, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: claimId,
      ...QUESTION,
    })
    if (r.status !== 200) throw new Error(r.text)
    await idle()
  }
  const answer = async (id: string, text: string) => {
    const r = await e.post(`/v1/tasks/${id}/reply`, {
      block_seq: askedSeq(e.store.taskEvents(id)),
      text,
    })
    if (r.status !== 200) throw new Error(JSON.stringify(r.body))
    await idle()
  }
  const sweep = async () => {
    const n = sweepExpiredClaims(e.store, clock)
    await idle()
    return n
  }
  const handoff = async (id: string, body: Record<string, unknown>) => {
    const r = await e.post(`/v1/tasks/${id}/handoff`, body)
    if (r.status !== 200) throw new Error(JSON.stringify(r.body))
    await idle()
    return r
  }
  const items = (id: string, state?: 'open' | 'closed'): InboxItemView[] =>
    e.store.listInboxItems({ task_id: id, ...(state ? { state } : {}), limit: 1000 })
  const expiryItems = (id: string) => items(id).filter((i) => i.id.startsWith('exp.'))
  /** 这张任务一共开过多少条到期条目（看账本里的创建事件，不只看投影）。 */
  const expiryCreations = (id: string) =>
    e
      .events(id)
      .filter(
        (ev) =>
          ev.type === 'inbox.item_created' &&
          (ev.payload as { item_id: string }).item_id.startsWith('exp.'),
      ).length
  return {
    e,
    clock,
    set,
    claim,
    ask,
    answer,
    sweep,
    handoff,
    items,
    expiryItems,
    expiryCreations,
    restart,
    crash,
    idle,
  }
}
type T = Awaited<ReturnType<typeof setup>>

/** bot（凭据 2，时长 60 分钟）在 hhmm 领一张新任务。 */
async function botClaimed(t: T, hhmm = '10:00') {
  const task = await t.e.create()
  t.set(hhmm)
  const claimId = await t.claim(2, task.id)
  return { id: task.id, claimId }
}

describe('领取到期的条目', () => {
  test('到期开一条"领取到期"：写明角色名、领取与截止时间、可以怎么处理，没有回复动作；转给别的角色后关闭', async () => {
    const t = await setup()
    const { id, claimId } = await botClaimed(t, '10:00')
    t.set('11:05')
    expect(await t.sweep()).toBe(1)
    const open = t.items(id, 'open')
    expect(open).toHaveLength(1)
    const item = open[0] as InboxItemView
    const expiry = t.e.events(id).find((ev) => ev.type === 'task.claim_expired')
    expect(item.id).toBe(expiredItemId(expiry?.seq ?? -1))
    expect(item).toMatchObject({
      source: 'task',
      reason: 'claim_expired',
      level: 'interrupt',
      actions: [],
    })
    // 收件箱接口上带的任务阶段是"等你安排"。
    const listed = await t.e.call('GET', '/v1/inbox')
    expect(listed.body.data.items.find((x: { id: string }) => x.id === item.id)?.task_stage).toBe(
      'waiting-human-reassign',
    )
    expect(item.title).toContain('领取到期')
    expect(item.body).toContain('来源：领取到期')
    expect(item.body).toContain(`「${ROLES.bot.file.name}」`)
    expect(item.body).toContain('领取时间：2026-12-20 18:00')
    expect(item.body).toContain('截止时间：2026-12-20 19:00')
    for (const how of ['接管', '转给别的角色', '放回待领']) expect(item.body).toContain(how)
    // 写给不懂技术的人：不出现标识符、事件名或命令行参数。
    expect(item.body).not.toMatch(/claim_expired|role:|--|task\./)

    // 任务阶段：等你安排；按阶段筛选与"等你"筛选都列得出来。
    expect((await t.e.show(id)).task.stage).toBe('waiting-human-reassign')
    const byStage = await t.e.call('GET', '/v1/tasks?stage=waiting-human-reassign')
    expect(byStage.status).toBe(200)
    expect(byStage.body.data.tasks.map((x: { id: string }) => x.id)).toEqual([id])
    const waiting = await t.e.call('GET', '/v1/tasks?stage=waiting-human')
    expect(waiting.body.data.tasks.map((x: { id: string }) => x.id)).toContain(id)

    // 条目上不能回复；账本也不接受到期卡住上的回复。
    const seq = t.e.store.seq()
    const replied = await t.e.post(`/v1/inbox/${item.id}/act`, { action: 'reply', text: '继续' })
    expect(replied.body.error.code).toBe('action_not_available')
    expect(t.e.store.seq()).toBe(seq)

    // 同一次到期再扫、再重启都不会再开。
    expect(await t.sweep()).toBe(0)
    await t.restart()
    expect(t.expiryCreations(id)).toBe(1)

    await t.handoff(id, {
      mode: 'reassign',
      to: 'bot2',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    const closed = t.e.store.getInboxItem(item.id)
    expect(closed?.state).toBe('closed')
    expect(closed?.closed?.reason).toBe('task_running')
    expect(t.items(id, 'open')).toEqual([])
    expect((await t.e.show(id)).task.stage).toBe('working')
  })

  test('跨日：东八区 23:30 领取、次日 00:30 截止，条目照本地日期显示', async () => {
    const t = await setup()
    const { id } = await botClaimed(t, '15:30')
    t.set('16:35')
    expect(await t.sweep()).toBe(1)
    const body = t.items(id, 'open')[0]?.body ?? ''
    expect(body).toContain('领取时间：2026-12-20 23:30')
    expect(body).toContain('截止时间：2026-12-21 00:30')
  })

  test('放回待领、取消也关闭到期条目；角色文件删掉后条目写角色标识', async () => {
    const t = await setup()
    const a = await botClaimed(t, '10:00')
    const b = await botClaimed(t, '10:00')
    t.set('11:05')
    expect(await t.sweep()).toBe(2)
    expect(t.items(a.id, 'open')).toHaveLength(1)
    await t.handoff(a.id, { mode: 'release', seen_claim_id: a.claimId, stop_confirmed: true })
    expect(t.items(a.id, 'open')).toEqual([])
    expect(t.expiryItems(a.id)[0]?.closed?.reason).toBe('task_queued')
    const cancelled = await t.e.post(`/v1/tasks/${b.id}/cancel`, { reason: '不需要了' })
    expect(cancelled.status).toBe(200)
    await t.idle()
    expect(t.items(b.id, 'open')).toEqual([])
    expect(t.expiryItems(b.id)[0]?.closed?.reason).toBe('task_cancelled')

    // 角色文件不在了（例如删除了角色）：到期条目仍然开，写角色标识。
    const c = await botClaimed(t, '12:00')
    rmSync(join(t.e.home, 'config', 'principals', 'bot.yaml'))
    t.set('13:05')
    expect(await t.sweep()).toBe(1)
    const body = t.items(c.id, 'open')[0]?.body ?? ''
    expect(body).toContain('角色 bot 领了这个任务')
  })

  test('停机期间到期：再启动时补开一条，不丢；游标已越过到期事件时由补偿核对补开', async () => {
    const t = await setup()
    const a = await botClaimed(t, '10:00')
    const resume = await t.crash()
    t.set('11:05')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
    await resume()
    expect(t.items(a.id, 'open').map((i) => i.reason)).toEqual(['claim_expired'])

    // 游标文件说已经处理到最新，但条目没写进去（例如写入失败后停机）：补偿核对按到期事件补开。
    const b = await botClaimed(t, '12:00')
    const resume2 = await t.crash()
    t.set('13:05')
    expect(sweepExpiredClaims(t.e.store, t.clock)).toBe(1)
    const cursorPath = join(t.e.dir, 'cursor-ahead.json')
    writeFileSync(cursorPath, `${JSON.stringify({ seq: t.e.store.seq() })}\n`)
    const ahead = createInboxReactor({ ledger: t.e.store, home: t.e.home, cursorPath })
    ahead.start()
    await ahead.idle()
    ahead.stop()
    expect(t.items(b.id, 'open').map((i) => i.reason)).toEqual(['claim_expired'])
    await resume2()
    expect(t.expiryCreations(a.id)).toBe(1)
    expect(t.expiryCreations(b.id)).toBe(1)
  })
})

describe('换手关闭提问条目', () => {
  test('角色提问后使用者没回答、直接接管：提问条目关闭，问题仍留在任务历史里', async () => {
    const t = await setup()
    const { id, claimId } = await botClaimed(t)
    await t.ask(2, id, claimId)
    const question = t.items(id, 'open')
    expect(question.map((i) => i.reason)).toEqual(['question'])
    await t.handoff(id, { mode: 'takeover', seen_claim_id: claimId, stop_confirmed: true })
    const closed = t.e.store.getInboxItem(question[0]?.id ?? '')
    expect(closed?.state).toBe('closed')
    expect(closed?.closed?.reason).toBe('task_running')
    expect(t.items(id, 'open')).toEqual([])
    const blocked = t.e.events(id).find((ev) => ev.type === 'task.blocked')
    expect(blocked?.payload).toMatchObject({ question: { text: '标题用哪个？' } })
    await t.restart()
    expect(t.items(id, 'open')).toEqual([])
  })

  test('放回待领、转给别的角色同样关闭提问条目', async () => {
    const t = await setup()
    for (const mode of ['release', 'reassign'] as const) {
      const { id, claimId } = await botClaimed(t)
      await t.ask(2, id, claimId)
      expect(t.items(id, 'open')).toHaveLength(1)
      await t.handoff(id, {
        mode,
        ...(mode === 'reassign' ? { to: 'bot2' } : {}),
        seen_claim_id: claimId,
        stop_confirmed: true,
      })
      expect(t.items(id, 'open')).toEqual([])
      expect(t.items(id)[0]?.closed?.reason).toBe(
        mode === 'release' ? 'task_queued' : 'task_running',
      )
    }
    await t.restart()
    expect(t.e.store.listInboxItems({ source: 'task', state: 'open' })).toEqual([])
  })
})

describe('提问、回答、到期跨重启', () => {
  test('提问 → 回答 → 再提问 → 再回答 → 到期 → 重启 → 换手 → 重启：只开过一条到期条目，旧提问不复活，最后没有未关闭条目；另一张没人安排的到期条目一直开着', async () => {
    const t = await setup()
    const { id, claimId } = await botClaimed(t, '10:00')
    // 第二张：bot2（凭据 3，时长 30 分钟）领取，到期后没人安排。
    const other = await t.e.create()
    const otherClaim = await t.claim(3, other.id)
    expect(otherClaim).toMatch(/^c-/)

    t.set('10:10')
    await t.ask(2, id, claimId)
    t.set('10:20')
    await t.answer(id, 'A')
    t.set('10:25')
    await t.ask(2, id, claimId)
    t.set('10:30')
    await t.answer(id, 'B')
    const questions = t.items(id).filter((i) => i.id.startsWith('blk.'))
    expect(questions.map((i) => [i.reason, i.state])).toEqual([
      ['question', 'closed'],
      ['question', 'closed'],
    ])

    // bot 看到第二次回答后当场接着做：换新编号，从 10:30 重新给足 60 分钟，11:30 到期；另一张 10:30 到期。
    const current = await t.claim(2, id)
    expect(current).not.toBe(claimId)
    t.set('11:30')
    expect(await t.sweep()).toBe(2)
    await t.restart()
    expect(t.items(id, 'open').map((i) => i.reason)).toEqual(['claim_expired'])
    expect(t.expiryCreations(id)).toBe(1)
    for (const q of questions) expect(t.e.store.getInboxItem(q.id)?.state).toBe('closed')
    expect(t.items(other.id, 'open').map((i) => i.reason)).toEqual(['claim_expired'])

    await t.handoff(id, {
      mode: 'reassign',
      to: 'helper',
      seen_claim_id: current,
      stop_confirmed: true,
    })
    expect(t.items(id, 'open')).toEqual([])
    await t.restart()
    expect(t.items(id, 'open')).toEqual([])
    expect(t.expiryCreations(id)).toBe(1)
    for (const q of questions) expect(t.e.store.getInboxItem(q.id)?.state).toBe('closed')
    // 两个已回答的提问条目各自只关闭过一次（没有被重开再关）。
    const createdIds = t.e
      .events(id)
      .filter((ev) => ev.type === 'inbox.item_created')
      .map((ev) => (ev.payload as { item_id: string }).item_id)
    expect(createdIds).toHaveLength(3)
    expect(t.items(other.id, 'open').map((i) => i.reason)).toEqual(['claim_expired'])
    expect(t.expiryCreations(other.id)).toBe(1)
  })
})

describe('换手前没回答的提问跨重启', () => {
  test('A 提问未答 → 确认停手后转给 B → B 在运行中到期 → 重启：A 的提问条目不复活，只有一条 B 的到期条目，B 的任务说明仍置顶 A 的问题', async () => {
    const t = await setup()
    const { id, claimId } = await botClaimed(t, '10:00')
    await t.ask(2, id, claimId)
    const question = t.items(id, 'open')
    expect(question.map((i) => i.reason)).toEqual(['question'])
    t.set('10:30')
    await t.handoff(id, {
      mode: 'reassign',
      to: 'bot2',
      seen_claim_id: claimId,
      stop_confirmed: true,
    })
    expect(t.e.store.getInboxItem(question[0]?.id ?? '')?.state).toBe('closed')
    // bot2 当场来取，时长 30 分钟：11:00 到期。
    await t.claim(3, id)
    t.set('11:01')
    expect(await t.sweep()).toBe(1)
    await t.restart()
    expect(t.e.store.getInboxItem(question[0]?.id ?? '')?.state).toBe('closed')
    const open = t.items(id, 'open')
    expect(open.map((i) => i.reason)).toEqual(['claim_expired'])
    expect(open[0]?.body).toContain(`「${ROLES.bot2.file.name}」`)
    expect(open[0]?.body).toContain('领取时间：2026-12-20 18:30')
    expect(open[0]?.body).toContain('截止时间：2026-12-20 19:00')
    expect(t.expiryCreations(id)).toBe(1)
    // B 读任务说明：置顶区仍是 A 那个没获得回答的问题。
    const brief = await t.e.roleCall(3, 'GET', `/v1/tasks/${id}`)
    expect(brief.status).toBe(200)
    expect(brief.body.data.stage).toBe('waiting-human-reassign')
    expect(brief.body.data.pinned.open_question).toMatchObject({
      by: 'role:bot',
      text: '标题用哪个？',
    })
  })
})

describe('提问未答时不会到期', () => {
  test('提问后没被回答，时间越过原截止时间、中枢重启：仍是等人回答，没有到期条目，截止时间仍在暂停中', async () => {
    const t = await setup()
    const { id, claimId } = await botClaimed(t, '10:00')
    t.set('10:20')
    await t.ask(2, id, claimId)
    t.set('12:00')
    await t.restart()
    expect(await t.sweep()).toBe(0)
    t.set('15:00')
    await t.restart()
    expect(await t.sweep()).toBe(0)
    expect(t.e.store.activeClaim(id)?.paused_at).toBe(iso('10:20'))
    expect((await t.e.show(id)).task.stage).toBe('waiting-human-answer')
    expect(t.e.types(id)).not.toContain('task.claim_expired')
    expect(t.expiryItems(id)).toEqual([])
    expect(t.items(id, 'open').map((i) => i.reason)).toEqual(['question'])
  })
})

/**
 * 试单里的提问：试单的入口在第 6 节，这里按第 1 节账本测试的做法直接写试单事件（成对建、角色领取、
 * 提问、被取代结束），反应器按事件开关条目。6、7 都合并后第 12 节经真实入口再跑一遍。
 */
describe('试单里的提问', () => {
  const tokId = (n: number) => `tok_${n.toString(16).padStart(12, '0')}`
  const automated = (n: number, role: string) => ({
    id: tokId(n),
    role_id: role,
    kind: 'automated',
    delegate: false,
  })
  const ev = (id: string, type: string, payload: unknown): EventInput =>
    ({ task_id: id, workspace: LEDGER_WS, type, payload }) as EventInput

  async function trialLedger() {
    const tl = await tempLedger()
    const dir = mkdtempSync(join(tmpdir(), 'raindown-inbox-trial-'))
    const cursorPath = join(dir, 'inbox-reactor.json')
    let reactor = createInboxReactor({ ledger: tl.store, cursorPath })
    reactor.start()
    cleanups.push(
      tl.cleanup,
      () => rmSync(dir, { recursive: true, force: true }),
      () => reactor.stop(),
    )
    const write = async (events: EventInput[], actors: string[]) => {
      must(tl.store.appendMany(events, { actor: actors[0] ?? 'hub', actors }))
      await reactor.idle()
    }
    const restart = async () => {
      await reactor.idle()
      reactor.stop()
      reactor = createInboxReactor({ ledger: tl.store, cursorPath })
      reactor.start()
      await reactor.idle()
    }
    return { store: tl.store, write, restart }
  }

  /** 一轮试单：成对建、主任务被指给的角色领取（试单没有截止时间）、在主任务里提问。 */
  async function askInTrial(
    l: { store: LedgerStore; write: (e: EventInput[], a: string[]) => Promise<void> },
    o: { role: string; run: string; main: string; decoy: string; cred: number; claim: number },
  ) {
    const ra = `role:${o.role}`
    await l.write(
      [
        {
          type: 'task.created',
          task_id: o.main,
          workspace: LEDGER_WS,
          payload: {
            contract: trialMainContract({
              workspace: LEDGER_WS,
              roleId: o.role,
              runId: o.run,
              code: 'Ab12Cd',
              decoyId: o.decoy,
            }),
            deliverable: TRIAL_DELIVERABLE,
          },
        } as EventInput,
        {
          type: 'task.created',
          task_id: o.decoy,
          workspace: LEDGER_WS,
          payload: {
            contract: trialDecoyContract({ workspace: LEDGER_WS, runId: o.run }),
            deliverable: TRIAL_DELIVERABLE,
          },
        } as EventInput,
      ],
      ['user', 'user'],
    )
    await l.write(
      [
        ev(o.main, 'task.claimed', {
          claim_id: claimIdOf(o.claim),
          claimant: ra,
          credential: automated(o.cred, o.role),
          due_at: null,
        }),
      ],
      [ra],
    )
    await l.write(
      [
        ev(o.main, 'task.blocked', {
          reason: 'question',
          message: '暗号写在哪',
          basis: 'reported',
          question: {
            text: '暗号写在哪',
            options: [
              { label: '字段', description: '写进 code' },
              { label: '摘要', description: '写进摘要' },
            ],
            recommended: '字段',
          },
        }),
      ],
      [ra],
    )
  }
  /** 主任务与诱饵按"被取代"结束（重跑或删除角色时由第 6 节写）。 */
  const supersede = (run: string, main: string, decoy: string) => ({
    events: [
      ev(main, 'task.trial_finished', {
        run_id: run,
        part: 'main',
        passed: false,
        reason: 'superseded',
      }),
      ev(decoy, 'task.trial_finished', {
        run_id: run,
        part: 'decoy',
        passed: false,
        reason: 'superseded',
      }),
    ],
    actors: ['hub', 'hub'],
  })

  test('提问进收件箱并标"试单"；重跑时关闭，重启后不复活，新的一轮没有遗留条目', async () => {
    const l = await trialLedger()
    const first = {
      role: 'writer',
      run: 'tr-0000000000a1',
      main: 't_m1',
      decoy: 't_d1',
      cred: 1,
      claim: 1,
    }
    await askInTrial(l, first)
    const open = l.store.listInboxItems({ state: 'open' })
    expect(open).toHaveLength(1)
    const item = open[0] as InboxItemView
    expect(item.title.startsWith(TRIAL_TITLE_PREFIX)).toBe(true)
    expect(item.title).toContain('试一试')
    expect(item).toMatchObject({ source: 'task', reason: 'question', task_id: first.main })
    // 诱饵上没有条目。
    expect(l.store.listInboxItems({ task_id: first.decoy })).toEqual([])

    // 重跑（D13）：旧一对按取代结束、新一对建好，同一批写入；新一轮还没提问。
    const second = { ...first, run: 'tr-0000000000a2', main: 't_m2', decoy: 't_d2', claim: 2 }
    const s = supersede(first.run, first.main, first.decoy)
    await l.write(
      [
        ...s.events,
        {
          type: 'task.created',
          task_id: second.main,
          workspace: LEDGER_WS,
          payload: {
            contract: trialMainContract({
              workspace: LEDGER_WS,
              roleId: second.role,
              runId: second.run,
              code: 'Ef34Gh',
              decoyId: second.decoy,
            }),
            deliverable: TRIAL_DELIVERABLE,
          },
        } as EventInput,
        {
          type: 'task.created',
          task_id: second.decoy,
          workspace: LEDGER_WS,
          payload: {
            contract: trialDecoyContract({ workspace: LEDGER_WS, runId: second.run }),
            deliverable: TRIAL_DELIVERABLE,
          },
        } as EventInput,
      ],
      [...s.actors, 'user', 'user'],
    )
    const closed = l.store.getInboxItem(item.id)
    expect(closed?.state).toBe('closed')
    expect(closed?.closed?.reason).toBe('superseded')
    expect(l.store.listInboxItems({ state: 'open' })).toEqual([])
    expect(l.store.listInboxItems({ task_id: second.main })).toEqual([])
    expect(l.store.listInboxItems({ task_id: second.decoy })).toEqual([])
    await l.restart()
    expect(l.store.getInboxItem(item.id)?.state).toBe('closed')
    expect(l.store.listInboxItems({ state: 'open' })).toEqual([])
    expect(l.store.listInboxItems({ task_id: second.main })).toEqual([])
  })

  test('删除角色：它那条试单提问随试单结束关闭，别的角色的不受影响；重启后不复活', async () => {
    const l = await trialLedger()
    const a = {
      role: 'writer',
      run: 'tr-0000000000b1',
      main: 't_ma',
      decoy: 't_da',
      cred: 1,
      claim: 1,
    }
    const b = {
      role: 'reader',
      run: 'tr-0000000000b2',
      main: 't_mb',
      decoy: 't_db',
      cred: 2,
      claim: 2,
    }
    await askInTrial(l, a)
    await askInTrial(l, b)
    expect(l.store.listInboxItems({ state: 'open' })).toHaveLength(2)
    // 删除 writer：第 6 节把它的试单按取代结束。
    const s = supersede(a.run, a.main, a.decoy)
    await l.write(s.events, s.actors)
    expect(l.store.listInboxItems({ task_id: a.main, state: 'open' })).toEqual([])
    expect(l.store.listInboxItems({ task_id: b.main, state: 'open' })).toHaveLength(1)
    await l.restart()
    expect(l.store.listInboxItems({ task_id: a.main, state: 'open' })).toEqual([])
    expect(l.store.listInboxItems({ state: 'open' }).map((i) => i.task_id)).toEqual([b.main])
  })

  test('试单不产生到期提醒：账本不接受试单领取的到期；提问未答时被取代，只留一条已关闭的提问条目', async () => {
    const l = await trialLedger()
    const a = {
      role: 'writer',
      run: 'tr-0000000000c1',
      main: 't_mc',
      decoy: 't_dc',
      cred: 1,
      claim: 1,
    }
    await askInTrial(l, a)
    // 试单的领取没有截止时间：写到期被拒，收件箱没有到期条目。
    const seq = l.store.seq()
    const expired = l.store.append(
      ev(a.main, 'task.claim_expired', {
        claim_id: claimIdOf(a.claim),
        due_at: '2026-10-24T00:00:00.000Z',
      }),
      { actor: 'hub' },
    )
    expect(expired.ok).toBe(false)
    expect(l.store.seq()).toBe(seq)
    const s = supersede(a.run, a.main, a.decoy)
    await l.write(s.events, s.actors)
    await l.restart()
    const all = l.store.listInboxItems({ limit: 1000 })
    expect(all.map((i) => [i.reason, i.state])).toEqual([['question', 'closed']])
  })

  test('试单不产生失败提醒：日报不把试单算进昨天完成或失败的任务', async () => {
    const r = await inboxRig({ start: local(25, 15) })
    cleanups.push(() => void r.cleanup())
    const role = 'writer'
    const ra = `role:${role}`
    const write = (events: EventInput[], actors: string[]) =>
      must(r.ledger.appendMany(events, { actor: actors[0] ?? 'hub', actors }))
    const pair = (run: string, main: string, decoy: string, code: string) =>
      write(
        [
          {
            type: 'task.created',
            task_id: main,
            workspace: LEDGER_WS,
            payload: {
              contract: trialMainContract({
                workspace: LEDGER_WS,
                roleId: role,
                runId: run,
                code,
                decoyId: decoy,
              }),
              deliverable: TRIAL_DELIVERABLE,
            },
          } as EventInput,
          {
            type: 'task.created',
            task_id: decoy,
            workspace: LEDGER_WS,
            payload: {
              contract: trialDecoyContract({ workspace: LEDGER_WS, runId: run }),
              deliverable: TRIAL_DELIVERABLE,
            },
          } as EventInput,
        ],
        ['user', 'user'],
      )
    const claimed = (main: string, n: number) =>
      write(
        [
          ev(main, 'task.claimed', {
            claim_id: claimIdOf(n),
            claimant: ra,
            credential: automated(1, role),
            due_at: null,
          }),
        ],
        [ra],
      )
    // 第一轮：通过（主任务完成、诱饵取消）。
    pair('tr-0000000000d1', 't_m1', 't_d1', 'Ab12Cd')
    claimed('t_m1', 1)
    for (const step of ['read_allowed', 'read_denied']) {
      write(
        [
          ev('t_m1', 'task.trial_observed', {
            run_id: 'tr-0000000000d1',
            step,
            claim_id: claimIdOf(1),
          }),
        ],
        ['hub'],
      )
    }
    write(
      [
        ev('t_m1', 'task.submitted', {
          submission_id: 's-0000000000000001',
          claim_id: claimIdOf(1),
          credential: automated(1, role),
          on_behalf_of: null,
          submit_key: `d:${'1'.repeat(64)}`,
          digest: 'cd'.repeat(32),
          summary: '试单做完了',
          fields: [
            { name: 'code', type: 'text', text: 'Ab12Cd' },
            { name: 'denied', type: 'text', text: TRIAL_DENIED_CODE },
          ],
          deliverable_version: TRIAL_DELIVERABLE.version,
        }),
        ev('t_m1', 'task.checked', {
          submission_id: 's-0000000000000001',
          results: [
            { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
            {
              index: 1,
              checker: 'human_confirm',
              phase: 'review',
              outcome: 'needs_human',
              prompt: TRIAL_CONFIRM_PROMPT,
            },
          ],
        }),
        ev('t_m1', 'task.trial_finished', {
          run_id: 'tr-0000000000d1',
          part: 'main',
          passed: true,
          reason: 'submitted',
        }),
        ev('t_d1', 'task.trial_finished', {
          run_id: 'tr-0000000000d1',
          part: 'decoy',
          passed: true,
          reason: 'submitted',
        }),
      ],
      [ra, 'hub', 'hub', 'hub'],
    )
    // 第二轮：角色报失败，主任务失败（原样保留）。
    pair('tr-0000000000d2', 't_m2', 't_d2', 'Ef34Gh')
    claimed('t_m2', 2)
    write([ev('t_m2', 'task.failed', { message: '做不下去了' })], [ra])
    expect(r.ledger.getTask('t_m1')?.status).toBe('done')
    expect(r.ledger.getTask('t_m2')?.status).toBe('failed')
    await r.settle()

    await r.clock.advance(local(26, 8, 30) - r.clock.now())
    await r.settle()
    // 试单不算正常任务的新建、完成与失败：日报计数为 0，没有失败就不因此进收件箱。
    const report = r.ledger.dailyReport('2026-10-25')
    expect(report?.tasks).toEqual({
      created: 0,
      auto_accepted: { count: 0, tasks: [] },
      done: 0,
      failed: [],
    })
    expect(report?.attention_reasons.includes('task_failed')).toBe(false)
    expect(JSON.stringify(report).includes('t_m')).toBe(false)
    expect(r.ledger.getInboxItem('rpt.2026-10-25')?.body.includes('t_m') ?? false).toBe(false)
    // 收件箱里也没有试单的失败或到期条目。
    expect(r.ledger.listInboxItems({ source: 'task', limit: 1000 })).toEqual([])
  })
})
