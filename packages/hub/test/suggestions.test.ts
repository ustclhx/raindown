import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadPrincipal,
  type Principal,
  type Result,
  SUGGESTION_PENDING_MAX,
  suggestionApproveOp,
  suggestionDigest,
  suggestionListOp,
  suggestionShowOp,
} from '@raindown/core'
import { createDeliveryService } from '../src/delivery/service.ts'
import { actOnInbox } from '../src/inbox/actions.ts'
import type { AppendOptions, EventInput } from '../src/ledger/store.ts'
import { createSuggestionService } from '../src/suggestions/service.ts'
import { deliveryEnv, type Env, OTHER_WS, REGISTERED, WS } from './delivery-fixtures.ts'
import { testApprovalUrl } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/**
 * 建议（add-observations-and-triage D13，第 6 节；suggestions 全部场景，另含 inbox"建议生成条目"、
 * provenance"批准摘标记"、delivery-tasks"四处指派一致"的批准部分、role-visibility"别人的建议"）。
 *
 * 角色：triage（自动化，开了 task_propose，能进两个项目，凭据 6）；fr（能读外部内容，开了 task_propose，
 * 凭据 7）；aa、bb（执行人，凭据 8、9）。夹具里的 helper（人带的助手，代交凭据 1）、bot2（没开能力，凭据 3）。
 */

const TRIAGE = 6
const FR = 7
const HELPER = 1
const BOT2 = 3

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const TRIAGE_FILE = {
  name: '分诊',
  kind: 'automated',
  workspaces: [WS, OTHER_WS],
  can: ['task_propose'],
  claim_minutes: 60,
} as const
const AA_FILE = { name: '执行甲', kind: 'automated', workspaces: [WS], claim_minutes: 60 } as const

async function setup() {
  const e = await deliveryEnv({
    roles: true,
    extraRoles: {
      triage: { file: { ...TRIAGE_FILE }, creds: [TRIAGE] },
      fr: {
        file: {
          name: '外部读者',
          kind: 'automated',
          workspaces: [WS],
          reads_external: true,
          can: ['task_propose'],
          claim_minutes: 60,
        },
        creds: [FR],
      },
      aa: { file: { ...AA_FILE }, creds: [8] },
      bb: { file: { name: '执行乙', kind: 'automated', workspaces: [WS] }, creds: [9] },
    },
  })
  envs.push(e)
  return e
}

const GOAL = '把健康检查超时从 2 秒调到 5 秒'
const body = (over: Record<string, unknown> = {}) => ({
  workspace: WS,
  kind: 'task',
  task: { goal: GOAL },
  why: '最近一周连续失败都是超时',
  touches: ['config'],
  ...over,
})

const propose = (e: Env, n = TRIAGE, over: Record<string, unknown> = {}) =>
  e.roleCall(n, 'POST', '/v1/suggestions', body(over))

async function proposed(e: Env, n = TRIAGE, over: Record<string, unknown> = {}) {
  const r = await propose(e, n, over)
  if (r.status !== 201) throw new Error(`${r.status} ${r.body.error?.code}`)
  return r.body.data.suggestion.id as string
}

/** 本人看详情（可带候选组合），返回整个响应。 */
const show = (e: Env, id: string, query = '') => e.call('GET', `/v1/suggestions/${id}${query}`)

async function fingerprint(e: Env, id: string, query = ''): Promise<string> {
  const r = await show(e, id, query)
  const fp = r.body.data?.candidate?.fingerprint
  if (typeof fp !== 'string') throw new Error(`${r.status} ${r.body.error?.code}`)
  return fp
}

const approve = (
  e: Env,
  id: string,
  over: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  e.call(
    'POST',
    `/v1/suggestions/${id}/approve`,
    { assignee: 'none', readonly: false, ...over },
    headers,
  )

const seq = (e: Env) => e.store.eventsAfter(0, {}, 100_000).at(-1)?.seq ?? 0
const eventsOf = (e: Env, type: string) =>
  e.store.eventsAfter(0, {}, 100_000).filter((ev) => ev.type === type)
const state = (e: Env, id: string) => e.store.getSuggestion(id)?.state
/** 由某条建议建出的任务（上下文里带 `suggestion:<编号>`）。 */
const tasksFrom = (e: Env, id: string) =>
  eventsOf(e, 'task.created').filter((ev) =>
    JSON.stringify(ev.payload).includes(`suggestion:${id}`),
  )

describe('提建议', () => {
  test('分诊后提修法：建议入账；收件箱多一条 Decide 条目，标题以"建议："开头，正文写谁提的、理由、涉及配置', async () => {
    const e = await setup()
    const t = await e.create({ readonly: true, assignee: 'triage' })
    const claimed = await e.roleCall(TRIAGE, 'POST', `/v1/tasks/${t.id}/claim`, {})
    expect(claimed.status).toBe(200)
    const r = await propose(e, TRIAGE, { from_task: t.id, target: 'deploy/health.yaml' })
    expect(r.status).toBe(201)
    const id = r.body.data.suggestion.id as string
    expect(r.body.data.suggestion).toMatchObject({
      workspace: WS,
      by: 'triage',
      kind: 'task',
      title: GOAL,
      state: 'pending',
      external: false,
    })
    // 账本：角色写的创建事件；内容摘要按入账内容算。
    const created = eventsOf(e, 'suggestion.created').at(-1)
    expect(created?.actor).toBe('role:triage')
    const {
      id: _id,
      digest,
      provenance: _p,
      ...content
    } = (created?.payload ?? {}) as Record<string, unknown>
    expect(digest).toBe(suggestionDigest(content as never))
    expect(content).toMatchObject({ from_task: t.id, touches: ['config'] })
    // 收件箱（inbox"建议生成条目"）。
    const item = e.store.getInboxItem(`sug.${id}`)
    expect(item).toMatchObject({
      level: 'decide',
      source: 'suggestion',
      source_ref: id,
      state: 'open',
      workspace: WS,
    })
    expect(item?.title.startsWith(`建议：${GOAL.slice(0, 6)}`)).toBe(true)
    expect([
      item?.body.includes('triage'),
      item?.body.includes('连续失败'),
      item?.body.includes('配置'),
    ]).toEqual([true, true, true])
  })

  test('出自看不到的任务：别的项目的任务、看不到的任务与不存在的编号逐字节相同；取代别人的与不存在的也相同；账本不变', async () => {
    const e = await setup()
    const other = await e.create({ workspace: OTHER_WS })
    const before = seq(e)
    // triage 能进两个项目：出自别的项目的任务与不存在的编号相同；fr 只能进 WS：看不到的任务与不存在的相同。
    const texts = []
    for (const [n, from] of [
      [TRIAGE, other.id],
      [TRIAGE, 't-zzzzzzzzzzzz'],
      [FR, other.id],
      [FR, 't-zzzzzzzzzzzz'],
    ] as const) {
      const r = await propose(e, n, { from_task: from })
      expect([r.status, r.body.error?.code]).toEqual([404, 'not_found'])
      texts.push(r.text)
    }
    expect(new Set(texts).size).toBe(1)
    // 取代：别人（fr）的建议与不存在的编号。
    const others = await proposed(e, FR)
    const mid = seq(e)
    const replaced = []
    for (const old of [others, 'sg-ffffffffffff']) {
      const r = await propose(e, TRIAGE, { replaces: old })
      expect([r.status, r.body.error?.code]).toEqual([404, 'not_found'])
      replaced.push(r.text)
    }
    expect(new Set(replaced).size).toBe(1)
    expect([before, mid - 2]).toEqual([before, before])
    expect(seq(e)).toBe(mid)
    // 正向对照：自己看得见的同项目任务照常。
    const own = await e.create({ readonly: true, assignee: 'triage' })
    expect((await propose(e, TRIAGE, { from_task: own.id })).status).toBe(201)
  })

  test('取代：S1 变成已被取代、条目以 superseded 关闭；S2 有新条目；再取代 S1 返回 suggestion_closed', async () => {
    const e = await setup()
    const s1 = await proposed(e)
    const r = await propose(e, TRIAGE, { replaces: s1, why: '换个更稳的做法' })
    expect(r.status).toBe(201)
    const s2 = r.body.data.suggestion.id as string
    expect(r.body.data.superseded).toBe(s1)
    expect([state(e, s1), state(e, s2)]).toEqual(['superseded', 'pending'])
    expect(e.store.getInboxItem(`sug.${s1}`)?.closed?.reason).toBe('superseded')
    expect(e.store.getInboxItem(`sug.${s2}`)?.state).toBe('open')
    const again = await propose(e, TRIAGE, { replaces: s1 })
    expect([again.status, again.body.error?.code]).toEqual([409, 'suggestion_closed'])
  })

  test('上限：同一项目第 20 条成功、第 21 条 409 too_many_suggestions；取代按净增量照常；别的项目不受影响', async () => {
    const e = await setup()
    const ids: string[] = []
    for (let i = 0; i < SUGGESTION_PENDING_MAX; i++) ids.push(await proposed(e))
    expect(ids).toHaveLength(20)
    const before = seq(e)
    const over = await propose(e)
    expect([over.status, over.body.error?.code]).toEqual([409, 'too_many_suggestions'])
    expect(seq(e)).toBe(before)
    expect((await propose(e, TRIAGE, { replaces: ids[0] })).status).toBe(201)
    expect((await propose(e, TRIAGE, { workspace: OTHER_WS })).status).toBe(201)
    // 处理掉一条之后又能提。
    expect((await e.call('POST', `/v1/suggestions/${ids[1]}/reject`, {})).status).toBe(200)
    expect((await propose(e)).status).toBe(201)
  })

  test('疑似密钥整条拒绝且不回显；没开能力的角色、本人 403 forbidden；范围外、执行人不存在、约定不存在各自报错，账本不变', async () => {
    const e = await setup()
    const before = seq(e)
    const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
    for (const over of [
      { task: { goal: `把 ${REGISTERED} 换掉` } },
      { why: `日志里有 ${token}` },
    ]) {
      const r = await propose(e, TRIAGE, over)
      expect([r.status, r.body.error?.code]).toEqual([400, 'secret_suspected'])
      expect([r.text.includes(REGISTERED), r.text.includes(token)]).toEqual([false, false])
    }
    const user = await e.call('POST', '/v1/suggestions', body())
    expect([user.status, user.body.error?.code]).toEqual([403, 'forbidden'])
    const bot2 = await propose(e, BOT2)
    expect([bot2.status, bot2.body.error?.code]).toEqual([403, 'forbidden'])
    const scope = await propose(e, FR, { workspace: OTHER_WS })
    expect(scope.body.error?.code).toBe('unknown_workspace')
    const who = await propose(e, TRIAGE, { task: { goal: GOAL, assignee: 'nobody' } })
    expect(who.body.error?.code).toBe('unknown_role')
    const what = await propose(e, TRIAGE, { task: { goal: GOAL, deliverable: 'no-such' } })
    expect(what.body.error?.code).toBe('unknown_deliverable')
    expect(seq(e)).toBe(before)
  })

  test('外读角色提的建议带来源标记，via 含 role:fr（provenance"外部数据源引出的分诊"建议部分）', async () => {
    const e = await setup()
    const id = await proposed(e, FR)
    expect(e.store.getSuggestion(id)?.payload.provenance).toEqual({
      external: true,
      via: ['role:fr'],
    })
    expect(e.store.getInboxItem(`sug.${id}`)?.title.length).toBeGreaterThan(0)
    // triage 不读外部内容：不带标记。
    expect(e.store.getSuggestion(await proposed(e))?.payload.provenance).toBeUndefined()
  })
})

describe('列、看按当前范围再核', () => {
  test('移出项目后：角色列表里没有、查看与不存在相同；本人仍能看、详情写"提议的角色已不在这个项目"，批准照常建出任务', async () => {
    const e = await setup()
    const id = await proposed(e)
    writePrincipal(e.home, 'triage', { ...TRIAGE_FILE, workspaces: [OTHER_WS] })
    const list = await e.roleCall(TRIAGE, 'GET', '/v1/suggestions')
    expect(list.status).toBe(200)
    expect(list.text.includes(id)).toBe(false)
    const own = await e.roleCall(TRIAGE, 'GET', `/v1/suggestions/${id}`)
    const none = await e.roleCall(TRIAGE, 'GET', '/v1/suggestions/sg-ffffffffffff')
    expect([own.status, own.text === none.text]).toEqual([404, true])
    const mine = await show(e, id)
    expect(mine.body.data.by_in_scope).toBe(false)
    expect(suggestionShowOp.human?.(mine.body.data).includes('提议的角色已不在这个项目')).toBe(true)
    const ok = await approve(e, id, { fingerprint: mine.body.data.candidate.fingerprint })
    expect(ok.status).toBe(200)
    expect(tasksFrom(e, id)).toHaveLength(1)
  })

  test('别人的建议（role-visibility）：fr 读 triage 的建议与不存在的编号逐字节相同；triage 读自己的有内容、没有指纹', async () => {
    const e = await setup()
    const id = await proposed(e)
    const others = await e.roleCall(FR, 'GET', `/v1/suggestions/${id}`)
    const none = await e.roleCall(FR, 'GET', '/v1/suggestions/sg-ffffffffffff')
    expect([others.status, others.body.error?.code, others.text === none.text]).toEqual([
      404,
      'not_found',
      true,
    ])
    expect((await e.roleCall(FR, 'GET', '/v1/suggestions')).text.includes(id)).toBe(false)
    const own = await e.roleCall(TRIAGE, 'GET', `/v1/suggestions/${id}`)
    expect(own.status).toBe(200)
    expect(own.body.data.content.task.goal).toBe(GOAL)
    expect([own.body.data.candidate === undefined, own.text.includes('fingerprint')]).toEqual([
      true,
      false,
    ])
    // 本人那份有指纹。
    expect(typeof (await show(e, id)).body.data.candidate.fingerprint).toBe('string')
  })
})

describe('只有本人能批或驳回', () => {
  test('人带的助手代批、角色、降级身份、agent 命令行都被拒，建议仍待批、账本不变；本人批准成功', async () => {
    const e = await setup()
    const id = await proposed(e)
    const fp = await fingerprint(e, id)
    const before = seq(e)
    const req = { fingerprint: fp, assignee: 'none', readonly: false }
    const helper = await e.roleCall(HELPER, 'POST', `/v1/suggestions/${id}/approve`, req)
    expect([helper.status, helper.body.error?.code]).toEqual([403, 'forbidden'])
    const role = await e.roleCall(TRIAGE, 'POST', `/v1/suggestions/${id}/reject`, {})
    expect([role.status, role.body.error?.code]).toEqual([403, 'forbidden'])
    const degraded = await approve(e, id, { fingerprint: fp }, e.as('claude'))
    expect([degraded.status, degraded.body.error?.code]).toEqual([403, 'user_only'])
    // agent 在命令行里冒用本人命令：操作自己先拒（user_only），不发请求。
    const cli = await suggestionApproveOp.run(
      { id, fingerprint: fp },
      { home: e.home, actor: 'claude', via: 'cli' },
    )
    expect(cli.ok ? 'ok' : cli.error.code).toBe('user_only')
    expect([seq(e) - before, state(e, id)]).toEqual([0, 'pending'])
    // 正向对照。
    const ok = await approve(e, id, { fingerprint: fp })
    expect([ok.status, state(e, id)]).toEqual([200, 'approved'])
  })

  test('驳回：可附理由，条目以 rejected 关闭；已驳回的再驳回、再批准都是 suggestion_closed', async () => {
    const e = await setup()
    const id = await proposed(e)
    const fp = await fingerprint(e, id)
    const r = await e.call('POST', `/v1/suggestions/${id}/reject`, { reason: '先不改' })
    expect([r.status, r.body.data]).toEqual([200, { id, state: 'rejected' }])
    expect(eventsOf(e, 'suggestion.rejected').at(-1)).toMatchObject({
      actor: 'user',
      payload: { id, reason: '先不改' },
    })
    expect(e.store.getInboxItem(`sug.${id}`)?.closed?.reason).toBe('rejected')
    const again = await e.call('POST', `/v1/suggestions/${id}/reject`, {})
    const late = await approve(e, id, { fingerprint: fp })
    expect([again.body.error?.code, late.body.error?.code]).toEqual([
      'suggestion_closed',
      'suggestion_closed',
    ])
  })
})

describe('批的是当时显示的那一件事', () => {
  test('只传指纹按建议种类处理，执行人和只读都不能被悄悄改成缺省值', async () => {
    const e = await setup()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, assignee: 'aa' } })
    const submit = (fingerprint: string) =>
      e.call('POST', `/v1/suggestions/${id}/approve`, { fingerprint })
    for (const query of ['', '?assignee=none&readonly=true']) {
      const result = await submit(await fingerprint(e, id, query))
      expect([result.status, result.body.error?.code, tasksFrom(e, id).length]).toEqual([
        409,
        'suggestion_changed',
        0,
      ])
    }
    const result = await submit(await fingerprint(e, id, '?assignee=none'))
    expect(result.body.data.effect).toMatchObject({ kind: 'task', readonly: false })
  })

  test('批准：同一批写下任务与批准，任务以本人身份建、上下文含建议与出自的任务；条目以 approved 关闭', async () => {
    const e = await setup()
    const from = await e.create({ readonly: true, assignee: 'triage' })
    const id = await proposed(e, TRIAGE, {
      from_task: from.id,
      task: { goal: GOAL, assignee: 'aa' },
    })
    const fp = await fingerprint(e, id)
    const r = await approve(e, id, { fingerprint: fp, assignee: 'aa' })
    expect(r.status).toBe(200)
    const taskId = r.body.data.effect.task as string
    expect(r.body.data).toEqual({ id, effect: { kind: 'task', task: taskId, readonly: false } })
    const created = tasksFrom(e, id)
    expect(created).toHaveLength(1)
    const approved = eventsOf(e, 'suggestion.approved').at(-1)
    expect([
      created[0]?.actor,
      approved?.actor,
      (approved?.seq ?? 0) - (created[0]?.seq ?? 0),
    ]).toEqual(['user', 'user', 1])
    expect(created[0]?.payload).toMatchObject({ suggestion: { id, fingerprint: fp } })
    expect(JSON.stringify(created[0]?.payload).includes(`task:${from.id}`)).toBe(true)
    const view = await e.show(taskId)
    expect([view.task.contract.goal, view.task.created_by]).toEqual([GOAL, 'user'])
    expect(e.store.getInboxItem(`sug.${id}`)?.closed?.reason).toBe('approved')
  })

  test('执行人的范围变了：新旧指纹不同；旧指纹批准返回 suggestion_changed、没有建任务；用新指纹批准成功', async () => {
    const e = await setup()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, assignee: 'aa' } })
    const old = await fingerprint(e, id)
    writePrincipal(e.home, 'aa', { ...AA_FILE, can: ['task_create'] })
    const fresh = await fingerprint(e, id)
    expect(old === fresh).toBe(false)
    const before = seq(e)
    const r = await approve(e, id, { fingerprint: old, assignee: 'aa' })
    expect([r.status, r.body.error?.code]).toEqual([409, 'suggestion_changed'])
    expect([seq(e), tasksFrom(e, id).length, state(e, id)]).toEqual([before, 0, 'pending'])
    expect((await approve(e, id, { fingerprint: fresh, assignee: 'aa' })).status).toBe(200)
  })

  test('交付约定换了版本：新旧指纹不同，旧指纹批准返回 suggestion_changed', async () => {
    const e = await setup()
    const id = await proposed(e)
    const old = await fingerprint(e, id)
    const file = join(e.home, 'config', 'deliverables', 'general.yaml')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^title: .*$/m, 'title: 改过的通用约定'))
    const fresh = await fingerprint(e, id)
    expect(old === fresh).toBe(false)
    const r = await approve(e, id, { fingerprint: old })
    expect([r.status, r.body.error?.code, tasksFrom(e, id).length]).toEqual([
      409,
      'suggestion_changed',
      0,
    ])
  })

  test('执行人只能接只读任务：不勾只读批准返回 403 external_reader_limit、账本不变；勾上只读重新取指纹后成功，任务只读', async () => {
    const e = await setup()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, assignee: 'fr' } })
    const fp = await fingerprint(e, id)
    const before = seq(e)
    const r = await approve(e, id, { fingerprint: fp, assignee: 'fr' })
    expect([r.status, r.body.error?.code]).toEqual([403, 'external_reader_limit'])
    expect([seq(e), state(e, id)]).toEqual([before, 'pending'])
    const ro = await fingerprint(e, id, '?readonly=true')
    expect(ro === fp).toBe(false)
    const ok = await approve(e, id, { fingerprint: ro, assignee: 'fr', readonly: true })
    expect([ok.status, ok.body.data.effect.readonly]).toEqual([200, true])
    expect(e.store.taskObservation(ok.body.data.effect.task)?.readonly).toBe(true)
  })

  test('四处指派一致（批准部分）：执行人 triage（没有动手能力、不读外部内容）不勾只读也能批', async () => {
    const e = await setup()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, assignee: 'triage' } })
    const r = await approve(e, id, { fingerprint: await fingerprint(e, id), assignee: 'triage' })
    expect(r.status).toBe(200)
  })

  test('拿不勾只读的指纹批只读：返回 409 suggestion_changed，没有建任务', async () => {
    const e = await setup()
    const id = await proposed(e)
    const fp = await fingerprint(e, id)
    expect(fp === (await fingerprint(e, id, '?readonly=true'))).toBe(false)
    const r = await approve(e, id, { fingerprint: fp, readonly: true })
    expect([r.status, r.body.error?.code, tasksFrom(e, id).length]).toEqual([
      409,
      'suggestion_changed',
      0,
    ])
  })

  test('批准时换了执行人：按 bb 重新取指纹后批准，建出的任务指给 bb', async () => {
    const e = await setup()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, assignee: 'aa' } })
    const forAa = await fingerprint(e, id)
    const forBb = await fingerprint(e, id, '?assignee=bb')
    expect(forAa === forBb).toBe(false)
    const wrong = await approve(e, id, { fingerprint: forAa, assignee: 'bb' })
    expect(wrong.body.error?.code).toBe('suggestion_changed')
    const r = await approve(e, id, { fingerprint: forBb, assignee: 'bb' })
    expect(r.status).toBe(200)
    expect(tasksFrom(e, id)[0]?.payload).toMatchObject({ contract: { assignee: 'bb' } })
  })

  test('批准摘标记（provenance）：建出的任务不带标记；建议本身和历史仍带；批准事件 provenance_cleared 为真', async () => {
    const e = await setup()
    const id = await proposed(e, FR)
    const r = await approve(e, id, { fingerprint: await fingerprint(e, id) })
    expect(r.status).toBe(200)
    const taskId = r.body.data.effect.task as string
    expect(e.store.taskObservation(taskId)?.external).toBeNull()
    expect(e.store.getSuggestion(id)?.payload.provenance?.via).toEqual(['role:fr'])
    expect(eventsOf(e, 'suggestion.approved').at(-1)?.payload).toMatchObject({
      id,
      provenance_cleared: true,
    })
    // 不带标记的建议批准时不写这个字段。
    const plain = await proposed(e)
    await approve(e, plain, { fingerprint: await fingerprint(e, plain) })
    expect(
      Object.hasOwn(eventsOf(e, 'suggestion.approved').at(-1)?.payload ?? {}, 'provenance_cleared'),
    ).toBe(false)
  })
})

describe('批准与取代只有一个成功', () => {
  /** 批准读执行人角色文件时停住，让取代先写进去（或反过来）。 */
  async function racing() {
    const e = await setup()
    let hold: Promise<void> | null = null
    let entered!: () => void
    const reading = new Promise<void>((r) => {
      entered = r
    })
    const service = createSuggestionService({
      ledger: e.store,
      home: e.home,
      delivery: e.delivery,
      principals: async (id: string): Promise<Result<Principal>> => {
        if (id === 'aa' && hold) {
          entered()
          await hold
        }
        return loadPrincipal(e.home, id)
      },
      registeredSecrets: e.registeredSecrets,
    })
    return {
      e,
      service,
      pause() {
        let release!: () => void
        hold = new Promise<void>((r) => {
          release = r
        })
        return { reading, release }
      },
    }
  }

  test('批准等着读文件时角色取代了它：批准返回 suggestion_closed，没有建任务', async () => {
    const { e, service, pause } = await racing()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, assignee: 'aa' } })
    const fp = await fingerprint(e, id)
    const gate = pause()
    const approving = service.approve(id, { fingerprint: fp, assignee: 'aa', readonly: false })
    await gate.reading
    expect((await propose(e, TRIAGE, { replaces: id })).status).toBe(201)
    gate.release()
    const r = await approving
    expect(r.ok ? 'ok' : r.error.code).toBe('suggestion_closed')
    expect([tasksFrom(e, id).length, state(e, id)]).toEqual([0, 'superseded'])
  })

  test('先批准再取代：取代返回 suggestion_closed，账本不变', async () => {
    const e = await setup()
    const id = await proposed(e)
    expect((await approve(e, id, { fingerprint: await fingerprint(e, id) })).status).toBe(200)
    const before = seq(e)
    const r = await propose(e, TRIAGE, { replaces: id })
    expect([r.status, r.body.error?.code, seq(e)]).toEqual([409, 'suggestion_closed', before])
  })
})

test('目标和最终建单逐字一致，首尾空白按交付任务规则处理', async () => {
  const e = await setup()
  const id = await proposed(e, TRIAGE, { task: { goal: '  核对交付范围\n' } })
  const { content, candidate } = (await show(e, id)).body.data
  const r = await approve(e, id, { fingerprint: candidate.fingerprint })
  expect(r.status).toBe(200)
  const view = await e.show(r.body.data.effect.task)
  expect([content.task.goal, candidate.goal]).toEqual([
    view.task.contract.goal,
    view.task.contract.goal,
  ])
})

test('同时批准两次、批准与驳回同时发生，各只处理一次', async () => {
  const e = await setup()
  for (const reject of [false, true]) {
    const id = await proposed(e)
    const req = { fingerprint: await fingerprint(e, id) }
    const results = await Promise.all([
      approve(e, id, req),
      reject ? e.call('POST', `/v1/suggestions/${id}/reject`, {}) : approve(e, id, req),
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe('suggestion_closed')
    expect(tasksFrom(e, id).length).toBe(state(e, id) === 'approved' ? 1 : 0)
    expect(e.store.getInboxItem(`sug.${id}`)?.closed?.reason === state(e, id)).toBe(true)
  }
})

test('并发争最后一个名额只收一条，跨项目替换与不存在相同', async () => {
  const e = await setup()
  const other = await proposed(e, TRIAGE, { workspace: OTHER_WS })
  const hidden = await propose(e, TRIAGE, { replaces: other })
  const missing = await propose(e, TRIAGE, { replaces: 'sg-ffffffffffff' })
  expect([hidden.status, hidden.text === missing.text]).toEqual([404, true])
  for (let i = 1; i < SUGGESTION_PENDING_MAX; i++) await proposed(e)
  const both = await Promise.all([propose(e), propose(e)])
  expect(both.map((r) => r.status).sort()).toEqual([201, 409])
  expect(e.store.countPendingSuggestions(WS, 'triage')).toBe(SUGGESTION_PENDING_MAX)
})

test('提交期间凭据被撤销不入账', async () => {
  const e = await setup()
  const slow = e.slowRoleCall(TRIAGE, '/v1/suggestions', body())
  await slow.opened
  const revoked = await e.tokens?.revoke('tok_000000000006')
  slow.release()
  expect(revoked?.ok).toBe(true)
  expect((await slow.response).status).toBe(401)
  expect(e.store.countPendingSuggestions(WS, 'triage')).toBe(0)
})

test('本人批准和驳回使用与代交凭据被拒时相同的请求，收件箱条目和渠道动作不能处理建议', async () => {
  const e = await setup()
  for (const action of ['approve', 'reject'] as const) {
    const id = await proposed(e, FR)
    const path = `/v1/suggestions/${id}/${action}`
    const req =
      action === 'approve'
        ? { fingerprint: await fingerprint(e, id), assignee: 'none', readonly: false }
        : { reason: '先不改' }
    const before = seq(e)
    expect((await e.roleCall(HELPER, 'POST', path, req)).status).toBe(403)
    expect(
      (await e.call('POST', `/v1/inbox/sug.${id}/act`, { action: 'reply', text: '好' })).body.error
        ?.code,
    ).toBe('action_not_available')
    const channel = await actOnInbox(
      e.inboxDeps,
      `sug.${id}`,
      { action: 'reply', text: '好', via: 'telegram' },
      'user',
    )
    expect(channel.ok ? 'ok' : channel.error.code).toBe('action_not_available')
    expect(seq(e)).toBe(before)
    expect((await e.call('POST', path, req)).status).toBe(200)
    expect(e.store.getSuggestion(id)?.payload.provenance?.external).toBe(true)
  }
})

test('执行人已移出项目不能用旧指纹批准，改为不指派后可批', async () => {
  const e = await setup()
  const id = await proposed(e, TRIAGE, { task: { goal: GOAL, assignee: 'aa' } })
  const old = await fingerprint(e, id)
  writePrincipal(e.home, 'aa', { ...AA_FILE, workspaces: [OTHER_WS] })
  const fresh = await fingerprint(e, id, '?assignee=none')
  expect(old === fresh).toBe(false)
  expect((await approve(e, id, { assignee: 'aa', fingerprint: old })).body.error?.code).toBe(
    'role_not_authorized',
  )
  expect(tasksFrom(e, id)).toHaveLength(0)
  expect((await approve(e, id, { fingerprint: fresh })).status).toBe(200)
})

test('换约定需重看，按新指纹批准仍要通过取证数据源检查', async () => {
  const e = await setup()
  const id = await proposed(e)
  const old = await fingerprint(e, id)
  writeFileSync(
    join(e.home, 'config', 'deliverables', 'probe-check.yaml'),
    `title: 修好官网
fields:
  - { name: output, label: 产出, type: text }
checks:
  - { checker: required_fields, params: { fields: [output] } }
  - { checker: hub_probe, params: { source: site } }
`,
  )
  const fresh = await fingerprint(e, id, '?deliverable=probe-check')
  expect(old === fresh).toBe(false)
  for (const [fp, code] of [
    [old, 'suggestion_changed'],
    [fresh, 'invalid_deliverable'],
  ] as const) {
    const r = await approve(e, id, { deliverable: 'probe-check', fingerprint: fp })
    expect(r.body.error?.code).toBe(code)
  }
  expect(tasksFrom(e, id)).toHaveLength(0)
  expect(state(e, id)).toBe('pending')
})

test('看过建议后原任务新增外部上报，只批准原先看到的目标', async () => {
  const e = await setup()
  const t = await e.create({ readonly: true })
  const id = await proposed(e, TRIAGE, { from_task: t.id })
  const fp = await fingerprint(e, id)
  const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${t.id}/claim`, {})
  const asked = await e.roleCall(FR, 'POST', `/v1/tasks/${t.id}/report`, {
    claim_id: claimed.body.data.claim.claim_id,
    status: 'question',
    summary: '补充信息',
    question: '如何处理',
    options: [
      { label: '甲', description: '选项一' },
      { label: '乙', description: '选项二' },
    ],
    recommended: '甲',
  })
  expect(asked.status).toBe(200)
  expect(e.store.taskObservation(t.id)?.external?.external).toBe(true)
  const approved = await approve(e, id, { fingerprint: fp })
  expect(approved.status).toBe(200)
  const task = await e.show(approved.body.data.effect.task)
  expect(task.task.contract.context).toEqual([`suggestion:${id}`, `task:${t.id}`])
  expect(task.task.contract.goal === GOAL).toBe(true)
  expect(e.store.taskObservation(t.id)?.external?.external).toBe(true)
  expect(e.store.taskObservation(task.task.id)?.external).toBeNull()
})

test('命令行把外部多行文字和本人的批准命令分开，列表不展示原文', async () => {
  const e = await setup()
  const marker = '外部第二行'
  const id = await proposed(e, FR, { task: { goal: `核对配置\n${marker}` } })
  const list = await e.call('GET', '/v1/suggestions')
  expect(suggestionListOp.human?.(list.body.data).includes(marker)).toBe(false)
  const detail = suggestionShowOp.human?.((await show(e, id)).body.data)
  expect(detail?.includes(`\n│ ${marker}`)).toBe(true)
  expect(detail?.includes('目标不再标为外部内容')).toBe(true)
  expect(detail?.includes(`\n批准：raindown suggestion approve ${id} `)).toBe(true)
})

describe('建议转成任务不丢"要不要亲自看"（add-auto-accept D3）', () => {
  const contractOf = (e: Env, id: string) => {
    const c = e.store.getTask(id)?.contract
    return c?.kind === 'delivery' ? c.owner_sign_off : null
  }

  test('提议里要求的：预览写明，批准时去不掉，建出的任务要你亲自看', async () => {
    const e = await setup()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, owner_sign_off: true } })
    const seen = await show(e, id, '?owner_sign_off=false')
    expect(seen.body.data.candidate.owner_sign_off).toBe(true)
    const r = await approve(e, id, {
      owner_sign_off: false,
      fingerprint: seen.body.data.candidate.fingerprint,
    })
    expect(r.status).toBe(200)
    expect(contractOf(e, r.body.data.effect.task)).toBe(true)
  })

  test('角色取代自己的建议时去不掉：没写也沿用旧的要求，连着取代两次也一样；账本单独拒绝', async () => {
    const e = await setup()
    const first = await proposed(e, TRIAGE, { task: { goal: GOAL, owner_sign_off: true } })
    const second = await proposed(e, TRIAGE, { task: { goal: '换个说法' }, replaces: first })
    const third = await proposed(e, TRIAGE, { task: { goal: '再换个说法' }, replaces: second })
    const r = await approve(e, third, { fingerprint: await fingerprint(e, third) })
    expect(contractOf(e, r.body.data.effect.task)).toBe(true)

    const kept = await proposed(e, TRIAGE, { task: { goal: GOAL, owner_sign_off: true } })
    const payload = e.store.getSuggestion(kept)?.payload as { task: object; by: string }
    const seq = e.store.seq()
    const swap = (task: object) =>
      e.store.appendMany(
        [
          {
            type: 'suggestion.created',
            workspace: WS,
            payload: { ...payload, id: 'sg-00000000abcd', task, replaces: kept },
          } as unknown as EventInput,
        ],
        { actor: `role:${payload.by}` },
      )
    const r2 = swap({ goal: GOAL })
    expect(r2.ok ? null : r2.error.message).toContain('不能去掉这一条')
    expect(e.store.seq()).toBe(seq)
  })

  test('提议里没要求的：你能加上，进指纹；不加就是查过就完成', async () => {
    const e = await setup()
    const id = await proposed(e)
    const plain = await fingerprint(e, id)
    const asked = await fingerprint(e, id, '?owner_sign_off=true')
    expect(asked).not.toBe(plain)
    // 看的是"不要亲自看"，批的却是要：指纹对不上，不建任务。
    const seq = e.store.seq()
    const wrong = await approve(e, id, { owner_sign_off: true, fingerprint: plain })
    expect(wrong.body.error.code).toBe('suggestion_changed')
    expect(e.store.seq()).toBe(seq)
    const r = await approve(e, id, { owner_sign_off: true, fingerprint: asked })
    expect(contractOf(e, r.body.data.effect.task)).toBe(true)
    const second = await proposed(e)
    const r2 = await approve(e, second, { fingerprint: await fingerprint(e, second) })
    expect(contractOf(e, r2.body.data.effect.task)).toBe(false)
  })

  test('角色不能提"不用看"：写 false 不合法', async () => {
    const e = await setup()
    const r = await propose(e, TRIAGE, { task: { goal: GOAL, owner_sign_off: false } })
    expect(r.body.error.code).toBe('invalid_arguments')
  })

  test('账本单独拒绝：建出的任务去掉了提议里的要求', async () => {
    const e = await setup()
    const id = await proposed(e, TRIAGE, { task: { goal: GOAL, owner_sign_off: true } })
    const fp = await fingerprint(e, id)
    // 绕过服务：用改写过合同的账本批准。
    const ledger = new Proxy(e.store, {
      get(target, key) {
        if (key !== 'appendMany') return Reflect.get(target, key)
        return (drafts: EventInput[], opts: AppendOptions) =>
          target.appendMany(
            drafts.map((d) =>
              d.type === 'task.created'
                ? ({
                    ...d,
                    payload: {
                      ...d.payload,
                      contract: {
                        ...(d.payload as { contract: object }).contract,
                        owner_sign_off: false,
                      },
                    },
                  } as EventInput)
                : d,
            ),
            opts,
          )
      },
    })
    const delivery = createDeliveryService({
      approvalUrl: testApprovalUrl,
      entry: null,
      ledger,
      home: e.home,
      workspaceExists: () => true,
      now: e.clock,
    })
    const svc = createSuggestionService({
      ledger: e.store,
      home: e.home,
      delivery,
      principals: (r) => loadPrincipal(e.home, r),
      registeredSecrets: e.registeredSecrets,
    })
    const r = await svc.approve(id, { fingerprint: fp })
    expect(r.ok ? null : r.error.code).toBe('invalid_event')
    expect(e.store.getSuggestion(id)?.state).toBe('pending')
  })
})
