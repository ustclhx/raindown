import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  briefHistoryPageSchema,
  ENDPOINTS,
  type EndpointDef,
  type EndpointName,
  roleTaskListData,
  taskBriefSchema,
} from '@raindown/core'
import { Hono } from 'hono'
import { type RunningHub, runHub } from '../src/index.ts'
import { mountedRoutes, staticRouteKeys } from '../src/server/auth.ts'
import { CELL_REQUESTS, type Shared } from './guard-cells.ts'
import {
  CALLERS,
  type CallerName,
  GUARD_ROLE,
  type GuardHub,
  OTHER_WS,
  startGuardHub,
} from './guard-harness.ts'
import {
  cleanRoots,
  roleHome,
  roleRecord,
  roleSecret,
  writePrincipal,
  writeRegistry,
} from './roles-fixtures.ts'

/**
 * "接口 × 身份"守卫（add-role-claims 4.6；role-visibility "接口与身份的守卫""角色凭据默认拒绝"）。
 *
 * 在真实中枢（`runHub`）上，九种调用方各拿真实凭据，逐个请求每个接口，断言状态码与错误码。
 * 表里标"基准"的格（tasks.md 第 4 节）在本节改行为之前先对原代码实跑，按实际结果写进来；之后任何改动都要改表。
 * 第 4 节验读取、默认拒绝和"看不到 = 不存在"；第 5 节放行角色的领取、上报、建任务（写成功与隐藏对照见
 * `delivery-role-claim.test.ts`），试单在第 6 节补，第 9B 节跑最终全表：加了签发接口，并用真实签发出的凭据
 * 重跑角色那一列。
 *
 * 每格的请求见 `guard-cells.ts`：会改动状态的接口每格各建一张新任务，本人那格按正常流程准备好。
 */

type Cell = string
type Row = Readonly<Record<CallerName, Cell>>

const row = (...cells: Cell[]): Row => {
  if (cells.length !== CALLERS.length) throw new Error(`一行要 ${CALLERS.length} 格`)
  return Object.fromEntries(CALLERS.map((c, i) => [c, cells[i] as Cell])) as Row
}

// 列：本人、降级、绑定、节点、远程、唤醒、派工、角色、无令牌。
const F = '403 forbidden'
const SD = '403 scope_denied'
const RN = '403 remote_not_allowed'
const UO = '403 user_only'
const U = '401 unauthorized'
const BAD = '400 invalid_arguments'

/**
 * 接口 × 身份表。`ENDPOINTS` 里每一项都要有一行（双向核对）；本节之后新加的接口随所在节加一行。
 * 带条件的格（tasks.md 表里已写明条件）：
 * - `tasks-cancel` 唤醒：这里取消的是本人所建的任务，不是本次唤醒所建，先撞上唤醒范围检查得 `scope_denied`；
 * - `events-get` 派工：读的是别的任务的事件，得 `not_found`；本任务的事件 200 见"正例"用例。
 * 只验到达业务处理的格（请求体不合法或目标不存在，记 `400`/`404`）：成功路径在"正例"用例或
 * `POSITIVE_ELSEWHERE` 指向的测试里；其余同类格的成功路径由各模块自己的测试覆盖。
 */
const GUARD_TABLE: Readonly<Record<EndpointName, Row>> = {
  'session-binding': row('200', '200', '200', SD, RN, '200', '200', '200', U),
  // 角色：看得到的交付任务用自己的领取上报成功（第 5 节）；看不到的见下面的成对对照。
  'tasks-report': row('200', UO, UO, SD, RN, UO, F, '200', U),
  'inbox-list': row('200', '200', '200', SD, RN, '200', F, F, U),
  'inbox-act': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'policy-check': row(BAD, SD, SD, BAD, RN, SD, F, F, U),
  health: row('200', '200', '200', '200', '200', '200', '200', '200', '200'),
  'hub-status': row('200', '200', '200', SD, RN, '200', F, F, U),
  'hub-rebuild': row('200', UO, UO, SD, RN, UO, F, F, U),
  'hub-tokens-issue': row(BAD, UO, UO, SD, RN, UO, F, F, U),
  'hub-tokens-list': row('200', UO, UO, SD, RN, UO, F, F, U),
  'hub-tokens-revoke': row('404 not_found', UO, UO, SD, RN, UO, F, F, U),
  'roles-list': row('200', UO, UO, SD, RN, UO, F, F, U),
  'roles-show': row('200', UO, UO, SD, RN, UO, F, F, U),
  'roles-add': row(BAD, UO, UO, SD, RN, UO, F, F, U),
  'roles-edit': row(BAD, UO, UO, SD, RN, UO, F, F, U),
  'roles-remove': row('404 role_not_found', UO, UO, SD, RN, UO, F, F, U),
  // 签发（第 9B 节）：只给本人；表里只验到"没有这个角色"，成功路径与真实签发的角色凭据见下面的用例。
  'role-credentials-issue': row('404 role_not_found', UO, UO, SD, RN, UO, F, F, U),
  'role-credentials-revoke': row('404 not_found', UO, UO, SD, RN, UO, F, F, U),
  // 试单（第 6 节）：只给本人；表里只验到"没有这个角色 / 这一轮"，成功路径见 POSITIVE_ELSEWHERE。
  'role-trials-create': row('404 role_not_found', UO, UO, SD, RN, UO, F, F, U),
  'role-trials-show': row('404 not_found', UO, UO, SD, RN, UO, F, F, U),
  'ui-login-code': row('201', UO, UO, SD, RN, UO, F, F, U),
  'telegram-link-code': row('500 channel_unavailable', UO, UO, SD, RN, UO, F, F, U),
  'telegram-unlink': row('200', UO, UO, SD, RN, UO, F, F, U),
  'supervisor-wake': row(BAD, UO, UO, SD, RN, UO, F, F, U),
  'supervisor-status': row('200', UO, UO, SD, RN, UO, F, F, U),
  'supervisor-report': row('200', UO, UO, SD, RN, UO, F, F, U),
  'tasks-create': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  // 角色 bot 开了建任务的能力（第 5 节）；没开能力时 403 forbidden 见 delivery-role-claim.test.ts。
  'delivery-tasks-create': row('201', UO, UO, SD, RN, UO, F, '201', U),
  'tasks-list': row('200', '200', '200', SD, RN, '200', F, '200', U),
  'tasks-show': row('200', '200', '200', SD, RN, '200', F, '200', U),
  'events-get': row('200', F, F, SD, RN, '200', '404 not_found', F, U),
  'kb-search': row(SD, SD, SD, SD, RN, SD, '200', '200', U),
  'kb-get': row(SD, SD, SD, SD, RN, SD, '404 not_found', '404 not_found', U),
  'kb-query': row(SD, SD, SD, SD, RN, SD, '400 invalid_filter', F, U),
  'tasks-cancel': row('200', UO, UO, SD, RN, SD, F, F, U),
  'tasks-unsubscribe': row(BAD, UO, UO, SD, RN, UO, F, F, U),
  'tasks-retry': row('200', UO, UO, SD, RN, UO, F, F, U),
  'tasks-reply': row('200', UO, UO, SD, RN, UO, F, F, U),
  // 角色：看得到的交付任务能领（第 5 节）。
  'tasks-claim': row('200', UO, UO, SD, RN, UO, F, '200', U),
  // 换手只给本人（第 5 节）：角色凭据默认拒绝。
  'tasks-handoff': row('200', UO, UO, SD, RN, UO, F, F, U),
  'tasks-accept': row('200', UO, UO, SD, RN, UO, F, F, U),
  'tasks-return': row('200', UO, UO, SD, RN, UO, F, F, U),
  events: row('200', '200', '200', SD, RN, '200', F, F, U),
  'nodes-register': row('200', SD, SD, '200', RN, SD, F, F, U),
  'nodes-list': row('200', '200', '200', SD, RN, '200', F, F, U),
  'nodes-isolation-notice': row(BAD, SD, SD, BAD, RN, SD, F, F, U),
  'leases-acquire': row('200', SD, SD, '200', RN, SD, F, F, U),
  'leases-renew': row(BAD, SD, SD, BAD, RN, SD, F, F, U),
  'leases-complete': row(BAD, SD, SD, BAD, RN, SD, F, F, U),
  'briefs-update': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'briefs-context': row('200', '200', '200', SD, RN, '200', F, F, U),
  'supervisor-ask': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'supervisor-patrol-report': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'task-proposals-create': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'decisions-review': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'merge-requests-create': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'supervisor-respond': row(BAD, BAD, BAD, SD, RN, BAD, F, F, U),
  'leases-ack-reply': row(BAD, SD, SD, BAD, RN, SD, F, F, U),
}

/**
 * 可见范围用例表：每个按范围放行（scoped）的接口写明角色看得到什么、看不到时与不存在是否相同，
 * 以及在哪组测试里验。新的 scoped 接口不加这一条，守卫失败。
 */
const SCOPED_CASES: Readonly<Record<string, string>> = {
  'session-binding': '角色读到自己的绑定（公开字段）；不按编号读任务，没有隐藏对象',
  'tasks-list':
    '只列看得到的交付任务（精简项）；筛选在排序、计数、截页之前；托管、试单诱饵、别的项目都不出现',
  'tasks-show': '看得到：任务说明 / 历史 / 合同；看不到与不存在逐字节相同、查询次数相同',
  'tasks-claim':
    '看得到的领取成功、返回任务说明；看不到与不存在逐字节相同、账本序号不变（delivery-role-claim.test.ts 隐藏对照）',
  'tasks-report':
    '看得到的用自己的领取上报成功；看不到、托管与不存在逐字节相同（含格式错误的请求体）、账本序号不变',
  'delivery-tasks-create':
    '开了能力的建任务成功、不含授权依据；没开能力 403 forbidden；父任务看不到与不存在都是 parent_not_found、查询次数相同、不写入',
  'kb-search': '只命中角色项目里的条目，不命中日志；看不到的条目不出现',
  'kb-get': '别的项目的条目、日志与不存在的条目逐字节相同',
}

const scopedHint = (name: string) =>
  `新接口 ${name} 按范围放行，请在可见范围用例表里加一条：角色看得到什么、看不到时与不存在是否相同`

/** 守卫的判定（单独成函数，以便反向验证）：两张表与接口清单双向核对，返回问题（空数组表示通过）。 */
function guardProblems(
  endpoints: Readonly<Record<string, Pick<EndpointDef, 'role'>>>,
  table: Readonly<Record<string, unknown>>,
  cases: Readonly<Record<string, string>>,
): string[] {
  const problems: string[] = []
  for (const [name, def] of Object.entries(endpoints)) {
    if (!(name in table)) {
      problems.push(`新接口 ${name} 没有写进接口 × 身份表：给九种调用方各写一格状态码与错误码`)
    }
    if (def.role === 'scoped' && !(name in cases)) problems.push(scopedHint(name))
  }
  for (const name of Object.keys(table)) {
    if (!(name in endpoints)) problems.push(`接口 × 身份表里的 ${name} 不在接口清单里：删掉这一行`)
  }
  for (const name of Object.keys(cases)) {
    if (endpoints[name]?.role !== 'scoped') {
      problems.push(`可见范围用例表里的 ${name} 不是按范围放行的接口：删掉这一条`)
    }
  }
  return problems
}

/** 表里只验到拒绝或输入错误、成功路径在别处测的格：接口 → [测试文件, 用例名]。守卫自检核对用例确实存在。 */
const POSITIVE_ELSEWHERE: Readonly<Record<string, readonly [string, string]>> = {
  'role-credentials-issue': [
    'packages/hub/test/roles-issue.test.ts',
    '经接口签发：201、只这一次带明文；文件 0600、目录 0700；登记表有编号、身份、类别、代交标记、时间与摘要，没有明文；明文能认证',
  ],
  'role-trials-create': [
    'packages/hub/test/role-trial.test.ts',
    '真实中枢：本人经两个试单接口跑试单、看结果，角色凭据与降级身份被拒',
  ],
  'role-trials-show': [
    'packages/hub/test/role-trial.test.ts',
    '真实中枢：本人经两个试单接口跑试单、看结果，角色凭据与降级身份被拒',
  ],
  'leases-renew': [
    'packages/hub/test/actor-tokens.test.ts',
    'node: 绑定 token 只能访问节点协议接口与自己持有租约的任务',
  ],
  'leases-complete': [
    'packages/hub/test/actor-tokens.test.ts',
    '托管任务不收卡住原因 claim_expired：建任务、续约、完成都 400，序号与租约不变',
  ],
}

describe('守卫自检', () => {
  test('两张表与 ENDPOINTS 双向一致；scoped 的恰好是规定的八个', () => {
    expect(guardProblems(ENDPOINTS, GUARD_TABLE, SCOPED_CASES)).toEqual([])
    expect(
      Object.entries(ENDPOINTS)
        .filter(([, d]) => d.role === 'scoped')
        .map(([n]) => n)
        .sort(),
    ).toEqual(Object.keys(SCOPED_CASES).sort())
  })

  test('别处的正例确实存在：文件里有这个用例名', () => {
    const root = join(import.meta.dir, '..', '..', '..')
    for (const [name, [file, title]] of Object.entries(POSITIVE_ELSEWHERE)) {
      expect([name, readFileSync(join(root, file), 'utf8').includes(`'${title}'`)]).toEqual([
        name,
        true,
      ])
    }
  })

  test('反向：加一个 scoped 的假接口而不写用例，守卫失败并写明怎么补', () => {
    const fake = {
      ...ENDPOINTS,
      'tasks-export': { role: 'scoped' as const },
    }
    expect(guardProblems(fake, { ...GUARD_TABLE, 'tasks-export': {} }, SCOPED_CASES)).toEqual([
      '新接口 tasks-export 按范围放行，请在可见范围用例表里加一条：角色看得到什么、看不到时与不存在是否相同',
    ])
    expect(guardProblems(fake, GUARD_TABLE, SCOPED_CASES)).toEqual([
      '新接口 tasks-export 没有写进接口 × 身份表：给九种调用方各写一格状态码与错误码',
      scopedHint('tasks-export'),
    ])
    const { 'kb-get': _drop, ...fewer } = SCOPED_CASES
    expect(guardProblems(ENDPOINTS, GUARD_TABLE, fewer)).toEqual([scopedHint('kb-get')])
  })
})

const roots: string[] = []
afterAll(() => cleanRoots(roots))

describe('接口 × 身份（真实中枢，九种调用方）', () => {
  let h: GuardHub
  let shared: Shared
  beforeAll(async () => {
    h = await startGuardHub(roots)
    const s = await h.submitted()
    const detail = await h.user(`/v1/tasks/${s.id}`)
    shared = { visible: s.id, visibleSeq: detail.body.data.events[0].seq }
  }, 60_000)
  afterAll(async () => {
    await h?.hub.stop()
  })

  test('每个接口逐格断言状态码与错误码', async () => {
    const got: Record<string, Row> = {}
    for (const name of Object.keys(ENDPOINTS) as EndpointName[]) {
      const cells: Cell[] = []
      for (const caller of CALLERS) {
        const req = await CELL_REQUESTS[name](h, caller, shared)
        const r = await h.call(req.path, caller, {
          method: req.method ?? 'GET',
          ...(req.method === 'POST' ? { body: req.body } : {}),
        })
        cells.push(`${r.status}${r.body?.error?.code ? ` ${r.body.error.code}` : ''}`)
      }
      got[name] = row(...cells)
    }
    expect(got).toEqual(GUARD_TABLE as Record<string, Row>)
  }, 120_000)

  /**
   * 正例：表里这几格只验到了拒绝或输入错误（编号不存在、请求体不合法），这里用合法数据补上成功路径。
   * 节点续约、读自己持有租约的任务的正例在 POSITIVE_ELSEWHERE 指向的测试里。
   */
  test('正例：派工读本任务与本任务的事件、知识读命中（派工与角色）、本人增改角色', async () => {
    // 派工令牌读本任务的详情与本任务的事件：200（表里 events-get 那格读的是别的任务的事件，404）。
    const own = await h.user(`/v1/tasks/${h.dispatchTask}`)
    const ownSeq = own.body.data.events[0].seq as number
    expect((await h.call(`/v1/tasks/${h.dispatchTask}`, 'task')).status).toBe(200)
    const ev = await h.call(`/v1/events/${ownSeq}`, 'task')
    expect([ev.status, ev.body.data.event.task_id]).toEqual([200, h.dispatchTask])
    // 知识读命中：ws/demo 的条目对派工（ws/demo 的任务）与角色（只有 ws/demo）都看得到。
    mkdirSync(join(h.home, 'brain', 'notes'), { recursive: true })
    writeFileSync(
      join(h.home, 'brain', 'notes', 'guard-hit.md'),
      '---\ntype: note\ntitle: 守卫命中 周报模板\nsummary: 命中\nscope: work\nworkspace: ws/demo\n---\n正文\n',
    )
    for (const caller of ['task', 'role'] as const) {
      const got = await h.call('/v1/kb/get', caller, {
        method: 'POST',
        body: { id: 'notes/guard-hit' },
      })
      expect([caller, got.status, got.body.data?.id]).toEqual([caller, 200, 'notes/guard-hit'])
      const found = await h.call('/v1/kb/search', caller, {
        method: 'POST',
        body: { query: '守卫命中' },
      })
      expect([caller, found.body.data.results.map((r: { id: string }) => r.id)]).toEqual([
        caller,
        ['notes/guard-hit'],
      ])
    }
    const q = await h.call('/v1/kb/query', 'task', {
      method: 'POST',
      body: { filters: ['type=note'] },
    })
    expect(q.status).toBe(200)
    expect(q.body.data.results.map((r: { id: string }) => r.id)).toContain('notes/guard-hit')
    // 本人增改角色：201 / 200；降级身份同样请求仍 user_only。
    const add = await h.call('/v1/roles', 'user', {
      method: 'POST',
      body: { id: 'guard-new', name: '新角色', kind: 'automated', workspaces: ['ws/demo'] },
    })
    expect(add.status).toBe(201)
    const edit = await h.call('/v1/roles/guard-new', 'user', {
      method: 'POST',
      body: { name: '改名' },
    })
    expect([edit.status, edit.body.data.role.name]).toEqual([200, '改名'])
    const denied = await h.call('/v1/roles/guard-new', 'downgraded', {
      method: 'POST',
      body: { name: '再改' },
    })
    expect([denied.status, denied.body.error.code]).toEqual([403, 'user_only'])
  })

  test('真实签发的角色凭据（第 9B 节）：本人经签发接口给 bot 签发，用它重跑角色那一列，每格与表一致；建任务记在这个角色名下，领取、上报记在这份凭据上', async () => {
    const issued = await h.user(`/v1/roles/${GUARD_ROLE}/credentials`, { note: '守卫全表' })
    expect(issued.status).toBe(201)
    const secret = issued.body.data.secret as string
    const credential = issued.body.data.credential.id as string
    const fixture = h.tokens.role
    h.tokens.role = secret
    try {
      const got: Record<string, Cell> = {}
      const want: Record<string, Cell> = {}
      for (const name of Object.keys(ENDPOINTS) as EndpointName[]) {
        const req = await CELL_REQUESTS[name](h, 'role', shared)
        const r = await h.call(req.path, 'role', {
          method: req.method ?? 'GET',
          ...(req.method === 'POST' ? { body: req.body } : {}),
        })
        got[name] = `${r.status}${r.body?.error?.code ? ` ${r.body.error.code}` : ''}`
        want[name] = GUARD_TABLE[name].role
      }
      expect(got).toEqual(want)
      // 写入确实用的是这份凭据：会话绑定报它的编号；领取记在它名下。
      const binding = await h.call('/v1/binding', 'role')
      expect(binding.body.data.credential).toEqual({ id: credential, delegate: false })
      type Ev = { type: string; actor: string; payload: Record<string, unknown> }
      const eventsOf = async (task: string) =>
        (await h.user(`/v1/tasks/${task}`)).body.data.events as Ev[]
      // 建任务：事件没有凭据字段，写入者是这个角色。
      const created = await h.call('/v1/delivery-tasks', 'role', {
        method: 'POST',
        body: { goal: '整理周报', workspace: 'ws/demo' },
      })
      const createdId = created.body.data.task.id as string
      expect((await eventsOf(createdId)).find((e) => e.type === 'task.created')?.actor).toBe(
        `role:${GUARD_ROLE}`,
      )
      // 领取、上报：事件里的凭据编号就是这份。
      const id = await h.newDelivery()
      const claim = await h.roleClaim(id)
      const reported = await h.call(`/v1/tasks/${id}/report`, 'role', {
        method: 'POST',
        body: {
          claim_id: claim,
          status: 'ready',
          summary: '整理好了',
          fields: { output: '周报正文' },
        },
      })
      expect(reported.status).toBe(200)
      const events = await eventsOf(id)
      for (const type of ['task.claimed', 'task.submitted']) {
        expect([type, events.find((e) => e.type === type)?.payload.credential]).toMatchObject([
          type,
          { id: credential, role_id: GUARD_ROLE },
        ])
      }
    } finally {
      h.tokens.role = fixture
    }
  }, 120_000)

  test('角色读到的是过滤后的内容：列表只有 ws/demo 的交付任务，详情是任务说明', async () => {
    const hidden = await h.newDelivery(OTHER_WS)
    const managed = await h.newManaged()
    const list = await h.call('/v1/tasks?limit=50', 'role')
    expect(
      roleTaskListData.parse(list.body.data).tasks.every((t) => t.workspace === 'ws/demo'),
    ).toBe(true)
    expect(list.text).not.toContain(hidden)
    expect(list.text).not.toContain(managed)
    const show = await h.call(`/v1/tasks/${shared.visible}`, 'role')
    expect(taskBriefSchema.parse(show.body.data).id).toBe(shared.visible)
    // 任务说明与历史都不带提交键与摘要。
    expect(show.text).not.toContain('submit_key')
    expect(show.text).not.toContain('digest')
    const history = await h.call(`/v1/tasks/${shared.visible}?section=history`, 'role')
    expect(briefHistoryPageSchema.parse(history.body.data).items.length).toBeGreaterThan(0)
    expect(history.text).not.toContain('submit_key')
  })
})

// ---------- 表外路由：两种注册顺序 ----------

describe('表外挂了一个读接口（真实挂载的应用，两种注册顺序）', () => {
  for (const order of ['export-first', 'detail-first'] as const) {
    test(`${order}：角色请求 /v1/tasks/export 得到 403 forbidden，/v1/tasks/<编号> 照任务详情放行；挂载守卫报它没归类`, async () => {
      const home = await roleHome(roots)
      writePrincipal(home, GUARD_ROLE, { kind: 'automated', workspaces: ['ws/demo'] })
      writeRegistry(home, [roleRecord(2, GUARD_ROLE, 'automated')])
      const extra = new Hono()
      if (order === 'detail-first') {
        // 同一模板先挂一层只放行的处理器，再挂 export：/v1/tasks/:id 的注册先于 export。
        extra.get('/v1/tasks/:id', async (_c, next) => {
          await next()
        })
      }
      extra.get('/v1/tasks/export', (c) => c.text('全部任务导出'))
      let hub: RunningHub | undefined
      try {
        const started = await runHub({
          home,
          port: 0,
          logger: { info() {}, warn() {} },
          secrets: { watch: false },
          inbox: { watch: false },
          mount: [{ path: '/', app: extra }],
        })
        if (!started.ok) throw new Error(started.error.message)
        hub = started.data
        const routes = hub.routes.filter((r) => !r.middleware).map((r) => `${r.method} ${r.path}`)
        const exportAt = routes.indexOf('GET /v1/tasks/export')
        const detailAt = routes.indexOf('GET /v1/tasks/:id')
        expect(order === 'export-first' ? exportAt < detailAt : detailAt < exportAt).toBe(true)
        const user = (await Bun.file(`${home}/state/hub.token`).text()).trim()
        const get = async (path: string, token: string) => {
          const res = await fetch(`${hub?.url}${path}`, {
            headers: { Authorization: `Bearer ${token}` },
          })
          return { status: res.status, text: await res.text() }
        }
        const created = await fetch(`${hub.url}/v1/delivery-tasks`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${user}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ goal: '整理周报', workspace: 'ws/demo' }),
        })
        const id = ((await created.json()) as { data: { task: { id: string } } }).data.task.id
        const exp = await get('/v1/tasks/export', roleSecret(2))
        expect(exp.status).toBe(403)
        expect(JSON.parse(exp.text).error.code).toBe('forbidden')
        expect(exp.text).not.toContain('全部任务导出')
        expect((await get('/v1/tasks/export', user)).text).toBe('全部任务导出')
        const detail = await get(`/v1/tasks/${id}`, roleSecret(2))
        expect(detail.status).toBe(200)
        expect(taskBriefSchema.parse(JSON.parse(detail.text).data).id).toBe(id)
        // 第 0A 节的挂载守卫：export 不在 ENDPOINTS、也不在网页表里，没有归类。
        const listed = new Set(
          Object.values(ENDPOINTS).map((d) => `${d.method} ${d.path.replace(/:[A-Za-z_]+/g, ':')}`),
        )
        expect(
          staticRouteKeys(mountedRoutes(hub.routes as never)).filter(
            (k) => k.startsWith('GET /v1/') && !listed.has(k),
          ),
        ).toEqual(['GET /v1/tasks/export'])
      } finally {
        await hub?.stop()
      }
    }, 30_000)
  }
})

// 共用判定 canSeeTask / canClaimTask 的纯函数表测在 core/test/role-visibility.test.ts。
