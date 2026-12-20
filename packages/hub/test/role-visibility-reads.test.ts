import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  briefHistoryPageSchema,
  canSeeTask,
  fail,
  HubClient,
  historyCursorQuery,
  ok,
  type Principal,
  roleTaskContract,
  roleTaskListData,
  TRIAL_DELIVERABLE,
  taskBriefSchema,
  taskEventOut,
  taskNotFound,
  trialDecoyContract,
  trialMainContract,
} from '@raindown/core'
import { createHubApp } from '../src/app.ts'
import { createDeliveryRoutes } from '../src/delivery/routes.ts'
import type { DeliveryService } from '../src/delivery/service.ts'
import { createTaskRoutes } from '../src/ledger/routes.ts'
import type { EventInput, LedgerStore } from '../src/ledger/store.ts'
import { createTaskService, type TaskService } from '../src/ledger/tasks.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import { createWorkerReportRoutes } from '../src/worker-report/routes.ts'
import {
  anyRole,
  claimIdOf,
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  drafts,
  must,
  pinnedGeneral,
  tempLedger,
} from './ledger-helpers.ts'
import { roleSecret } from './roles-fixtures.ts'
import { sseReader, testToken } from './server-fixtures.ts'

/**
 * 角色的读路由（add-role-claims 4.1–4.4；role-visibility "角色只看得到被授权项目的交付任务"
 * "角色看到的历史经过净化""非本人读到的原始事件不带提交键""唤醒令牌只看自己的项目"）。
 *
 * 路由用真实实现，账本用临时库；账本外面套一层计数，"看不到 = 不存在"同时比较响应字节与账本读取次数。
 */

const ROLE = 'bot'
const CRED = 'tok_000000000002'
const principal = (over: Partial<Principal> = {}): Principal => ({
  id: ROLE,
  name: '自动评审',
  kind: 'automated',
  owner: 'user',
  workspaces: ['ws/demo'],
  can: [],
  claim_minutes: 120,
  ...over,
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

/** 账本外面套一层计数：记录路由调用了哪些账本读写（顺序与名字）。 */
function counted(store: LedgerStore) {
  const calls: string[] = []
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        calls.push(String(prop))
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
  return { proxy, calls }
}

/** 交付服务的替身：被调用就记下来（看不到的任务不应走到这里）。 */
function deliveryStub(hits: string[]): DeliveryService {
  const reached = (what: string) => {
    hits.push(what)
    return fail('failure', 'user_only', '只给本人')
  }
  return {
    createTask: async () => reached('createTask'),
    claimTask: () => reached('claimTask'),
    report: () => reached('report'),
    acceptTask: () => reached('acceptTask'),
    returnTask: () => reached('returnTask'),
  }
}

async function world(o: { principal?: Principal; tasks?: (s: LedgerStore) => TaskService } = {}) {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  const { proxy, calls } = counted(l.store)
  const tasks =
    o.tasks?.(proxy) ??
    createTaskService({ ledger: proxy, workspaceExists: () => true, roles: anyRole })
  const hits: string[] = []
  const delivery = deliveryStub(hits)
  const shutdown = new AbortController()
  cleanups.push(() => shutdown.abort())
  const app = createHubApp({
    token: testToken,
    ledger: l.store,
    signal: shutdown.signal,
    tokens: {
      authenticate: (t: string) =>
        t === roleSecret(2)
          ? {
              id: CRED,
              actor: `role:${ROLE}`,
              remote: false,
              role: { id: ROLE, kind: 'automated', delegate: false },
            }
          : null,
    } as unknown as HubTokenStore,
    principals: async () => ok(o.principal ?? principal()),
    wakeTokens: {
      authenticate: (t) =>
        t === 'wake-token-fixture'
          ? {
              actor: 'supervisor',
              task_id: 'wake-1',
              workspace: 'ws/demo',
              lease_id: 'lease-wake',
              origin: 'instruction',
              generation: 1,
            }
          : null,
    },
    mount: [
      { path: '/', app: createTaskRoutes({ ledger: proxy, tasks }) },
      { path: '/', app: createDeliveryRoutes(delivery, proxy) },
      { path: '/', app: createWorkerReportRoutes({ ledger: proxy, delivery }) },
    ],
  })
  const call = async (
    path: string,
    o2: { body?: string; token?: string; actor?: string; method?: string } = {},
  ): Promise<{ status: number; text: string; calls: string[] }> => {
    calls.length = 0
    const res = await app.request(path, {
      method: o2.method ?? (o2.body === undefined ? 'GET' : 'POST'),
      headers: {
        Authorization: `Bearer ${o2.token ?? roleSecret(2)}`,
        ...(o2.actor ? { 'X-Raindown-Actor': o2.actor } : {}),
        'Content-Type': 'application/json',
      },
      ...(o2.body === undefined ? {} : { body: o2.body }),
    })
    return { status: res.status, text: await res.text(), calls: [...calls] }
  }
  return { store: l.store, call, hits, calls, app }
}

const RUN = 'tr-0123456789ab'
const trialPair = (main: string, decoy: string, roleId = ROLE, runId = RUN): EventInput[] => [
  {
    type: 'task.created',
    task_id: main,
    workspace: 'ws/demo',
    payload: {
      contract: trialMainContract({
        workspace: 'ws/demo',
        roleId,
        runId,
        code: 'Ab12Cd',
        decoyId: decoy,
      }),
      deliverable: TRIAL_DELIVERABLE,
    },
  } as EventInput,
  {
    type: 'task.created',
    task_id: decoy,
    workspace: 'ws/demo',
    payload: {
      contract: trialDecoyContract({ workspace: 'ws/demo', runId }),
      deliverable: TRIAL_DELIVERABLE,
    },
  } as EventInput,
]
const user = { actor: 'user' }

/** 同一个格式合法的编号 X 在各套数据里的样子；`missing` 是不存在。 */
const ID = 't_0000000000x1'
const HIDDEN: Record<string, (s: LedgerStore) => void> = {
  别的项目的交付任务: (s) => createDelivery(s, ID, 'ws/demo-other'),
  托管任务: (s) => must(s.append(drafts(ID)['task.created'], { actor: 'user' })),
  试单诱饵: (s) =>
    must(s.appendMany(trialPair('t_main', ID), { actor: 'user', actors: ['user', 'user'] })),
  指给别的角色的试单主任务: (s) =>
    must(
      s.appendMany(trialPair(ID, 't_decoy', 'other'), { actor: 'user', actors: ['user', 'user'] }),
    ),
  结束了的试单主任务: (s) => {
    must(s.appendMany(trialPair(ID, 't_decoy'), { actor: 'user', actors: ['user', 'user'] }))
    must(
      s.appendMany(
        [
          {
            type: 'task.trial_finished',
            task_id: ID,
            workspace: 'ws/demo',
            payload: { run_id: RUN, part: 'main', passed: false, reason: 'superseded' },
          },
          {
            type: 'task.trial_finished',
            task_id: 't_decoy',
            workspace: 'ws/demo',
            payload: { run_id: RUN, part: 'decoy', passed: false, reason: 'superseded' },
          },
        ] as EventInput[],
        { actor: 'hub', actors: ['hub', 'hub'] },
      ),
    )
  },
}

const REQUESTS: [string, string, string?][] = [
  ['详情', `/v1/tasks/${ID}`],
  ['详情 history', `/v1/tasks/${ID}?section=history`],
  ['详情 不认识的 section', `/v1/tasks/${ID}?section=events`],
  ['领取', `/v1/tasks/${ID}/claim`, '{}'],
  ['领取 请求体格式错误', `/v1/tasks/${ID}/claim`, '{'],
  [
    '上报',
    `/v1/tasks/${ID}/report`,
    JSON.stringify({
      claim_id: claimIdOf(1),
      status: 'ready',
      summary: 'x',
      fields: { output: 'x' },
    }),
  ],
  ['上报 请求体格式错误', `/v1/tasks/${ID}/report`, '{"claim_id":'],
]

describe('看不到 = 不存在：同一个编号在两套数据里各请求一次', () => {
  for (const [kind, setup] of Object.entries(HIDDEN)) {
    test(`${kind}：详情、领取、上报（含格式错误的请求体）逐字节相同、账本读取相同，不写事件、不进服务`, async () => {
      const hidden = await world()
      setup(hidden.store)
      const missing = await world()
      // 两套数据的其余内容相同：都有一张看得到的任务（编号不同）。
      createDelivery(hidden.store, 't_visible00001')
      createDelivery(missing.store, 't_visible00001')
      const before = hidden.store.latestEvent()?.seq
      for (const [what, path, body] of REQUESTS) {
        const a = await hidden.call(path, body === undefined ? {} : { body })
        const b = await missing.call(path, body === undefined ? {} : { body })
        expect([what, a.status, a.text]).toEqual([what, 404, b.text])
        expect(JSON.parse(a.text)).toEqual({
          ok: false,
          error: {
            kind: 'failure',
            code: 'not_found',
            message: `没有任务 ${ID}`,
            retryable: false,
          },
        })
        expect([what, a.calls]).toEqual([what, b.calls])
        // 只查一次判定信息。
        expect([what, a.calls]).toEqual([what, ['roleTaskLookup']])
      }
      expect(hidden.store.latestEvent()?.seq).toBe(before)
      expect(hidden.hits).toEqual([])
      expect(missing.hits).toEqual([])
    })
  }

  test('看得到的任务：领取、上报照常走到交付服务（本节仍只给本人，第 5 节接上）', async () => {
    const w = await world()
    createDelivery(w.store, ID)
    expect((await w.call(`/v1/tasks/${ID}/claim`, { body: '{}' })).status).toBe(403)
    expect((await w.call(`/v1/tasks/${ID}/report`, { body: '{}' })).status).toBe(403)
    expect(w.hits).toEqual(['claimTask'])
  })
})

describe('角色读详情', () => {
  test('任务说明、历史（三个标量翻页）、合同（不含父任务、幂等键、授权依据）；结果单不带提交键与摘要', async () => {
    const w = await world()
    must(
      w.store.append(
        {
          ...deliveryDrafts(ID)['task.created'],
          payload: {
            contract: deliveryContractOf({
              parent: 't_parent00001',
              idempotency_key: 'k-secret',
              context: ['资料 A'],
            }),
            deliverable: pinnedGeneral,
            mandate: {
              created_by: 'user',
              origin: 'user',
              policy_version: 'abcdef012345',
              matched_rules: [],
            },
          },
        } as EventInput,
        user,
      ),
    )
    must(w.store.append(deliveryDrafts(ID)['task.claimed'], user))
    must(w.store.append(deliveryDrafts(ID)['task.submitted'], user))
    const brief = await w.call(`/v1/tasks/${ID}`)
    expect(brief.status).toBe(200)
    expect(taskBriefSchema.parse(JSON.parse(brief.text).data).id).toBe(ID)
    for (const text of [brief.text]) {
      expect(text).not.toContain('submit_key')
      expect(text).not.toContain('digest')
      expect(text).not.toContain('k-secret')
    }
    // 历史：第一页不带游标；之后把上一页的 until_seq 与 next 拆成三个标量带回，直到 next 为空。
    let page = briefHistoryPageSchema.parse(
      JSON.parse((await w.call(`/v1/tasks/${ID}?section=history`)).text).data,
    )
    const seen = [...page.items]
    for (let q = historyCursorQuery(page); q !== null; q = historyCursorQuery(page)) {
      const r = await w.call(
        `/v1/tasks/${ID}?section=history&until_seq=${q.until_seq}&seq=${q.seq}&part=${q.part}`,
      )
      page = briefHistoryPageSchema.parse(JSON.parse(r.text).data)
      seen.push(...page.items)
    }
    expect(seen.map((i) => i.seq)).toEqual([1, 2, 3])
    expect(JSON.stringify(seen)).not.toContain('submit_key')
    // 只带一部分游标、带 offset 都是 invalid_arguments；不认识的 section 也是。
    for (const q of [
      'section=history&until_seq=3',
      'section=history&offset=1',
      'section=events',
      'section=summary',
    ]) {
      const r = await w.call(`/v1/tasks/${ID}?${q}`)
      expect([q, r.status, JSON.parse(r.text).error.code]).toEqual([q, 400, 'invalid_arguments'])
    }
    const contract = roleTaskContract.parse(
      JSON.parse((await w.call(`/v1/tasks/${ID}?section=contract`)).text).data,
    )
    expect(contract).toEqual({
      id: ID,
      workspace: 'ws/demo',
      section: 'contract',
      goal: '整理对比',
      context: ['资料 A'],
      deliverable: pinnedGeneral,
    })
    const raw = (await w.call(`/v1/tasks/${ID}?section=contract`)).text
    for (const leak of ['t_parent00001', 'k-secret', 'mandate', 'policy_version'])
      expect(raw).not.toContain(leak)
  })

  test('本人与非角色带 history、contract 或游标：invalid_arguments', async () => {
    const w = await world()
    createDelivery(w.store, ID)
    for (const q of ['section=history', 'section=contract', 'until_seq=1&seq=1&part=0']) {
      const r = await w.call(`/v1/tasks/${ID}?${q}`, { token: testToken })
      expect([q, r.status]).toEqual([q, 400])
    }
  })

  test('任务说明与列表项生成失败（validation_failed）：500、不可重试、原错误码保留；列表不悄悄跳过', async () => {
    const broken = () => fail('failure', 'validation_failed', '装不下')
    const w = await world({
      tasks: (s) => {
        const real = createTaskService({ ledger: s, workspaceExists: () => true, roles: anyRole })
        return { ...real, roleShowTask: broken, roleListTasks: broken }
      },
    })
    createDelivery(w.store, ID)
    for (const path of [`/v1/tasks/${ID}`, '/v1/tasks']) {
      const r = await w.call(path)
      expect([path, r.status, JSON.parse(r.text).error]).toEqual([
        path,
        500,
        { kind: 'failure', code: 'validation_failed', message: '装不下', retryable: false },
      ])
    }
    // 真实的列表：某一项的必留部分装不下时整份列表失败，不返回其余几项。
    const real = await world()
    createDelivery(real.store, 't_fine0000001')
    createDelivery(real.store, ID)
    const listTasks = real.store.listTasks.bind(real.store)
    real.store.listTasks = (f) =>
      listTasks(f).map((t) =>
        t.id === ID ? { ...t, created_at: `2026-01-01T00:00:00.${'0'.repeat(1100)}Z` } : t,
      )
    const r = await real.call('/v1/tasks')
    expect([r.status, JSON.parse(r.text).error.code]).toEqual([500, 'validation_failed'])
    expect(r.text).not.toContain('t_fine0000001')
  })
})

describe('角色的列表', () => {
  test('看不到的任务占满第一页：仍列出可见的 3 张，没有下一页，总数为 3', async () => {
    const w = await world()
    for (let i = 0; i < 60; i++)
      createDelivery(w.store, `t_other${String(i).padStart(7, '0')}`, 'ws/demo-other')
    for (let i = 0; i < 3; i++) createDelivery(w.store, `t_mine0${String(i).padStart(7, '0')}`)
    const data = roleTaskListData.parse(JSON.parse((await w.call('/v1/tasks')).text).data)
    expect(data.tasks.map((t) => t.id)).toEqual([
      't_mine00000002',
      't_mine00000001',
      't_mine00000000',
    ])
    expect({ total: data.total, has_more: data.has_more, limit: data.limit }).toEqual({
      total: 3,
      has_more: false,
      limit: 20,
    })
    expect(data.next_offset).toBeUndefined()
  })

  test('带别的项目、kind=managed 返回空列表；托管、诱饵、别的角色的试单不出现；截页与总数只数看得到的', async () => {
    const w = await world()
    for (let i = 0; i < 25; i++) createDelivery(w.store, `t_mine0${String(i).padStart(7, '0')}`)
    createDelivery(w.store, 't_other0000001', 'ws/demo-other')
    must(w.store.append(drafts('t_managed00001')['task.created'], user))
    must(
      w.store.appendMany(trialPair('t_mainA0000001', 't_decoyA000001', 'other'), {
        actor: 'user',
        actors: ['user', 'user'],
      }),
    )
    const page1 = roleTaskListData.parse(JSON.parse((await w.call('/v1/tasks')).text).data)
    expect([page1.tasks.length, page1.total, page1.has_more, page1.next_offset]).toEqual([
      20,
      25,
      true,
      20,
    ])
    const page2 = roleTaskListData.parse(
      JSON.parse((await w.call('/v1/tasks?offset=20')).text).data,
    )
    expect([page2.tasks.length, page2.has_more]).toEqual([5, false])
    const all = [...page1.tasks, ...page2.tasks].map((t) => t.id)
    expect(new Set(all).size).toBe(25)
    for (const q of ['workspace=ws/demo-other', 'kind=managed']) {
      const d = roleTaskListData.parse(JSON.parse((await w.call(`/v1/tasks?${q}`)).text).data)
      expect([q, d.tasks, d.total]).toEqual([q, [], 0])
    }
    for (const q of [
      'limit=51',
      'trial=true',
      'pr=https://github.com/a/b/pull/1',
      'stage=queued',
    ]) {
      expect([q, (await w.call(`/v1/tasks?${q}`)).status]).toEqual([q, 400])
    }
    // 自己的试单主任务（未结束）可见。
    must(
      w.store.appendMany(trialPair('t_mainB0000001', 't_decoyB000001', ROLE, 'tr-0123456789bb'), {
        actor: 'user',
        actors: ['user', 'user'],
      }),
    )
    const withTrial = roleTaskListData.parse(
      JSON.parse((await w.call('/v1/tasks?limit=50')).text).data,
    )
    expect(withTrial.total).toBe(26)
    expect(withTrial.tasks.map((t) => t.id)).toContain('t_mainB0000001')
    expect(withTrial.tasks.map((t) => t.id)).not.toContain('t_decoyB000001')
  })

  test('mine：我能领的（待领、没指派或指给我）与我持有的；在计数和截页之前', async () => {
    const w = await world()
    createDelivery(w.store, 't_free0000001')
    must(
      w.store.append(
        {
          ...deliveryDrafts('t_tome0000001')['task.created'],
          payload: { contract: deliveryContractOf({ assignee: ROLE }), deliverable: pinnedGeneral },
        } as EventInput,
        user,
      ),
    )
    must(
      w.store.append(
        {
          ...deliveryDrafts('t_toother0001')['task.created'],
          payload: {
            contract: deliveryContractOf({ assignee: 'other' }),
            deliverable: pinnedGeneral,
          },
        } as EventInput,
        user,
      ),
    )
    createDelivery(w.store, 't_held0000001')
    must(
      w.store.append(
        {
          type: 'task.claimed',
          task_id: 't_held0000001',
          workspace: 'ws/demo',
          payload: {
            claim_id: claimIdOf(9),
            claimant: `role:${ROLE}`,
            credential: { id: CRED, role_id: ROLE, kind: 'automated', delegate: false },
            due_at: '2026-12-31T00:00:00.000Z',
          },
        } as EventInput,
        { actor: `role:${ROLE}` },
      ),
    )
    createDelivery(w.store, 't_userheld001')
    must(w.store.append(deliveryDrafts('t_userheld001')['task.claimed'], user))
    const mine = roleTaskListData.parse(
      JSON.parse((await w.call('/v1/tasks?mine=true&limit=1')).text).data,
    )
    expect([mine.total, mine.tasks.length, mine.has_more]).toEqual([3, 1, true])
    const ids = roleTaskListData
      .parse(JSON.parse((await w.call('/v1/tasks?mine=true')).text).data)
      .tasks.map((t) => t.id)
      .sort()
    expect(ids).toEqual(['t_free0000001', 't_held0000001', 't_tome0000001'])
    // 列表项带 assignee、claimant，没有 mine 字段。
    const all = roleTaskListData.parse(JSON.parse((await w.call('/v1/tasks')).text).data)
    expect(all.total).toBe(5)
    const held = all.tasks.find((t) => t.id === 't_held0000001')
    expect(held).toMatchObject({ claimant: `role:${ROLE}`, assignee: null })
    expect(held && 'mine' in held).toBe(false)
  })

  test('HEAD 请求按 GET 的处理器执行，拿到的同样是过滤后的结果', async () => {
    const w = await world()
    createDelivery(w.store, 't_other0000001', 'ws/demo-other')
    createDelivery(w.store, 't_mine00000001')
    expect((await w.call('/v1/tasks/t_other0000001', { method: 'HEAD' })).status).toBe(404)
    expect((await w.call('/v1/tasks/t_mine00000001', { method: 'HEAD' })).status).toBe(200)
    // HEAD 不带响应体，用 GET 对照同一个处理器的结果：列表只有看得到的那张。
    expect((await w.call('/v1/tasks', { method: 'HEAD' })).status).toBe(200)
    const list = roleTaskListData.parse(JSON.parse((await w.call('/v1/tasks')).text).data)
    expect(list.tasks.map((t) => t.id)).toEqual(['t_mine00000001'])
  })
})

describe('本人与唤醒令牌的列表', () => {
  test('本人缺省不含试单，trial=true 只列试单，mine 是用法错误', async () => {
    const w = await world()
    createDelivery(w.store, ID)
    must(
      w.store.appendMany(trialPair('t_main', 't_decoy'), {
        actor: 'user',
        actors: ['user', 'user'],
      }),
    )
    const ids = (q: string) =>
      w.call(`/v1/tasks${q}`, { token: testToken }).then((r) =>
        JSON.parse(r.text)
          .data.tasks.map((t: { id: string }) => t.id)
          .sort(),
      )
    expect(await ids('')).toEqual([ID])
    expect(await ids('?trial=true')).toEqual(['t_decoy', 't_main'])
    expect((await w.call('/v1/tasks?mine=true', { token: testToken })).status).toBe(400)
  })

  test('唤醒令牌：不论带不带 pr、kind 一律限在所属项目；带别的项目返回空列表', async () => {
    const w = await world()
    createDelivery(w.store, 't_a0000000001')
    createDelivery(w.store, 't_b0000000001', 'ws/demo-other')
    const ids = async (q: string) => {
      const r = await w.call(`/v1/tasks${q}`, { token: 'wake-token-fixture' })
      expect([q, r.status]).toEqual([q, 200])
      return JSON.parse(r.text).data.tasks.map((t: { id: string }) => t.id)
    }
    expect(await ids('')).toEqual(['t_a0000000001'])
    expect(await ids('?kind=delivery')).toEqual(['t_a0000000001'])
    expect(await ids('?workspace=ws/demo-other')).toEqual([])
    expect(await ids('?workspace=ws/demo-other&pr=https://github.com/a/b/pull/1')).toEqual([])
    const kindText = (await w.call('/v1/tasks?kind=delivery', { token: 'wake-token-fixture' })).text
    expect(kindText).not.toContain('t_b0000000001')
  })
})

describe('非本人读到的原始事件不带提交键', () => {
  test('降级身份读详情与分页：没有提交键与摘要；本人有', async () => {
    const w = await world()
    createDelivery(w.store, ID)
    must(w.store.append(deliveryDrafts(ID)['task.claimed'], user))
    must(w.store.append(deliveryDrafts(ID)['task.submitted'], user))
    const submittedOf = (text: string, section: boolean) => {
      const data = JSON.parse(text).data
      return (
        data.events.find((e: { type: string }) => e.type === 'task.submitted')?.payload ??
        (section ? null : null)
      )
    }
    for (const q of ['', '?section=events']) {
      const mine = submittedOf(
        (await w.call(`/v1/tasks/${ID}${q}`, { token: testToken })).text,
        q !== '',
      )
      const other = submittedOf(
        (await w.call(`/v1/tasks/${ID}${q}`, { token: testToken, actor: 'claude' })).text,
        q !== '',
      )
      expect([q, 'submit_key' in mine, 'digest' in mine]).toEqual([q, true, true])
      expect([q, 'submit_key' in other, 'digest' in other]).toEqual([q, false, false])
      expect(other.summary).toBe(mine.summary)
    }
    // 降级身份读单条事件仍被拒。
    expect((await w.call('/v1/events/3', { token: testToken, actor: 'claude' })).status).toBe(403)
    // 唤醒令牌读单条事件：去掉提交键与摘要。
    const wake = JSON.parse((await w.call('/v1/events/3', { token: 'wake-token-fixture' })).text)
      .data.event
    expect(wake.type).toBe('task.submitted')
    expect('submit_key' in wake.payload || 'digest' in wake.payload).toBe(false)
    const own = JSON.parse((await w.call('/v1/events/3', { token: testToken })).text).data.event
    expect('submit_key' in own.payload && 'digest' in own.payload).toBe(true)
  })
})

describe('建任务的父任务：本节只验共用判定（真实写入归第 5 节）', () => {
  test('看不到的父任务与不存在的父任务经同一次查询、同一个出口，结果相同', async () => {
    for (const [kind, setup] of Object.entries(HIDDEN)) {
      const hidden = await world()
      setup(hidden.store)
      const missing = await world()
      const judge = (store: LedgerStore) => {
        const found = store.roleTaskLookup(ID)
        return found && canSeeTask(principal(), found.task) ? ok(found.task.id) : taskNotFound(ID)
      }
      expect([kind, judge(hidden.store)]).toEqual([kind, judge(missing.store)])
      expect(judge(hidden.store)).toEqual(taskNotFound(ID))
    }
    const visible = await world()
    createDelivery(visible.store, ID)
    const found = visible.store.roleTaskLookup(ID)
    expect(found && canSeeTask(principal(), found.task)).toBe(true)
  })
})

describe('唤醒令牌只看自己的项目', () => {
  const WAKE = 'wake-token-fixture'
  async function wakeWorld() {
    const w = await world()
    createDelivery(w.store, 't_a0000000001')
    must(w.store.append(deliveryDrafts('t_a0000000001')['task.claimed'], user))
    must(w.store.append(deliveryDrafts('t_a0000000001')['task.submitted'], user))
    createDelivery(w.store, 't_b0000000001', 'ws/demo-other')
    const home = mkdtempSync(join(tmpdir(), 'raindown-wake-'))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const client = new HubClient({
      home,
      actor: 'supervisor',
      token: WAKE,
      fetch: async (req) => w.app.request(req),
    })
    return { ...w, client }
  }

  test('HubClient 解析详情与单条事件：按 TaskEventOut 解码，不带提交键与摘要', async () => {
    const w = await wakeWorld()
    const shown = must(await w.client.request('tasks-show', {}, 't_a0000000001'))
    const submitted =
      'events' in shown ? shown.events.find((e) => e.type === 'task.submitted') : undefined
    expect(submitted).toBeDefined()
    expect(taskEventOut.parse(submitted).payload).not.toHaveProperty('submit_key')
    expect(JSON.stringify(shown)).not.toContain('digest')
    const one = must(await w.client.request('events-get', undefined, String(submitted?.seq)))
    expect(taskEventOut.parse(one.event).type).toBe('task.submitted')
    expect(JSON.stringify(one)).not.toContain('submit_key')
    const listed = must(await w.client.request('tasks-list', { kind: 'delivery' }))
    expect(listed.tasks.map((t) => t.id)).toEqual(['t_a0000000001'])
  })

  const frameReader = (res: Response) => {
    const reader = sseReader(res)
    return {
      cancel: () => reader.cancel(),
      async next() {
        const message = await reader.next()
        const data = message.split('\n').find((line) => line.startsWith('data: '))
        if (!data) throw new Error('缺少事件信封')
        return taskEventOut.parse(JSON.parse(data.slice(6)))
      },
    }
  }
  const subscribe = (w: Awaited<ReturnType<typeof wakeWorld>>, after: number) =>
    w.app.request(`/v1/events?after=${after}`, { headers: { Authorization: `Bearer ${WAKE}` } })

  test('事件流实时：订阅后两个项目各产生一条，只收到本项目那条', async () => {
    const w = await wakeWorld()
    const res = await subscribe(w, w.store.latestEvent()?.seq ?? 0)
    expect(res.status).toBe(200)
    const reader = frameReader(res)
    try {
      createDelivery(w.store, 't_b0000000002', 'ws/demo-other')
      createDelivery(w.store, 't_a0000000002')
      const got = await reader.next()
      expect([got.task_id, got.workspace]).toEqual(['t_a0000000002', 'ws/demo'])
    } finally {
      await reader.cancel()
    }
  })

  test('事件流断线补发：断开期间两个项目各有事件，带 after 重连只补本项目的，之后实时也只收本项目；结果单不带提交键', async () => {
    const w = await wakeWorld()
    const first = frameReader(await subscribe(w, 0))
    const seen = []
    for (let i = 0; i < 3; i++) seen.push(await first.next())
    await first.cancel()
    const after = seen.at(-1)?.seq ?? 0
    createDelivery(w.store, 't_b0000000002', 'ws/demo-other')
    createDelivery(w.store, 't_a0000000002')
    const second = frameReader(await subscribe(w, after))
    try {
      seen.push(await second.next())
      createDelivery(w.store, 't_b0000000003', 'ws/demo-other')
      createDelivery(w.store, 't_a0000000003')
      seen.push(await second.next())
    } finally {
      await second.cancel()
    }
    expect(seen.map((e) => e.task_id)).toEqual([
      't_a0000000001',
      't_a0000000001',
      't_a0000000001',
      't_a0000000002',
      't_a0000000003',
    ])
    expect(seen.every((e) => e.workspace === 'ws/demo')).toBe(true)
    const submitted = seen.find((e) => e.type === 'task.submitted')
    expect(submitted?.payload).toBeDefined()
    expect(JSON.stringify(seen)).not.toContain('submit_key')
    expect(JSON.stringify(seen)).not.toContain('digest')
  })
})
