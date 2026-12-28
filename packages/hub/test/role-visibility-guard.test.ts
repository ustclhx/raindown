import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '@raindown/core'
import {
  briefHistoryPageSchema,
  ENDPOINTS,
  type EndpointDef,
  type EndpointName,
  openDatabase,
  roleTaskListData,
  TERMINAL_STATUSES,
  taskBriefSchema,
} from '@raindown/core'
import { Hono } from 'hono'
import { type RunningHub, runHub } from '../src/index.ts'
import { ENTRY_AUTH_TEXT } from '../src/mcp-entry/index.ts'
import { mountedRoutes, staticRouteKeys } from '../src/server/auth.ts'
import { CELL_REQUESTS, MCP_ACCEPT, MCP_LIST_ID, type Shared } from './guard-cells.ts'
import {
  cellOf,
  GUARD_ROLE,
  GUARD_WAKE_ROLE,
  type GuardHub,
  hasGuardDoc,
  INBOX_EVENT,
  OTHER_WS,
  type Reply,
  startGuardHub,
} from './guard-harness.ts'
import { CALLERS, type Cell, GUARD_TABLE, type GuardRow, row } from './guard-table.ts'
import { deliveryContractOf, tempLedger } from './ledger-helpers.ts'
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
 * 在真实中枢（`runHub`）上，六种调用方各拿真实凭据，逐个请求每个接口，断言状态码与错误码。
 * 期望是共享的纯数据 `guard-table.ts`（也用来生成 `docs/hub-auth.md` 的表）；每格按接口的信封取机器码（`cellOf`）。
 * 表里标"基准"的格（tasks.md 第 4 节）在本节改行为之前先对原代码实跑，按实际结果写进来；之后任何改动都要改表。
 * 第 4 节验读取、默认拒绝和"看不到 = 不存在"；第 5 节放行角色的领取、上报、建任务（写成功与隐藏对照见
 * `delivery-role-claim.test.ts`），试单在第 6 节补，第 9B 节跑最终全表：加了签发接口，并用真实签发出的凭据
 * 重跑角色那一列。
 *
 * 每格的请求见 `guard-cells.ts`：会改动状态的接口每格各建一张新任务，本人那格按正常流程准备好。
 */

/**
 * 可见范围用例表：每个按范围放行（scoped）的接口写明角色看得到什么、看不到时与不存在是否相同，
 * 以及在哪组测试里验。新的 scoped 接口不加这一条，守卫失败。
 */
const SCOPED_CASES: Readonly<Record<string, string>> = {
  'session-binding': '角色读到自己的绑定（公开字段）；不按编号读任务，没有隐藏对象',
  'tasks-list':
    '只列看得到的交付任务（精简项）；筛选在排序、计数、截页之前；试单诱饵、别的项目都不出现',
  'tasks-show': '看得到：任务说明 / 历史 / 合同；看不到与不存在逐字节相同、查询次数相同',
  'tasks-claim':
    '看得到的领取成功、返回任务说明；看不到与不存在逐字节相同、账本序号不变（delivery-role-claim.test.ts 隐藏对照）',
  'tasks-report':
    '看得到的用自己的领取上报成功；看不到与不存在逐字节相同（含格式错误的请求体）、账本序号不变',
  'delivery-tasks-create':
    '总入口建任务成功、不含授权依据；没开能力 403 forbidden，不是总入口 403 not_entry；父任务看不到与不存在都是 parent_not_found、查询次数相同、不写入',
  'kb-search': '只命中角色项目里的条目，不命中日志；看不到的条目不出现',
  'kb-get': '别的项目的条目、日志与不存在的条目逐字节相同',
  'kb-research-write':
    '开了 kb_research、能读外部内容、项目在范围内的角色写成功（只回编号、项目、到期日）；范围外与不存在的项目逐字节相同（422 unknown_workspace），被拒时知识库没有新提交（kb-research-write.test.ts）',
  mcp: '网络入口本身不读写数据：工具调用用同一份凭据重走上面各接口，可见范围与直接调用相同（mcp-entry-parity.test.ts 逐字比较两个入口）',
  'mcp-stream': '不开推送流：角色得到 405，不返回任何数据',
  'tasks-claim-next':
    '只给看得到、按规则能领的任务；看不见的占着名额时，返回里的编号和张数都不含它（delivery-claim-next.test.ts）',
  'mcp-connect':
    '只认在这个地址上登录签发的令牌，手填的角色凭据 401；放行之后与 mcp 是同一个处理（connect-hub.test.ts）；不能用的地址一律 404，不看凭据',
  'mcp-connect-stream': '同上，不返回任何数据',
  'data-put':
    '列在写入名单、开了 data_put、来源与能否读外部内容相符的角色写成功；看不到的数据源与不存在逐字节相同（404）、看得到不能写 403 source_not_writable，行数不变（data-put.test.ts）',
  'data-query':
    '开了 data_query、项目在范围内的角色查得到；外部数据源而角色不能读外部内容、项目不在范围、不存在三者返回体逐字相同（data-query.test.ts）',
  'sources-list':
    '只列角色能读或能写的数据源；只能写不能查的不给状态；看不到的不出现（data-query.test.ts）',
  'suggestions-create':
    '开了 task_propose、项目在范围内的角色提成功；出自的任务在别的项目或不存在、取代别人的建议与不存在都逐字节相同（404），账本不变（suggestions.test.ts）',
  'suggestions-list':
    '只列自己提的、项目仍在范围里的建议；别人的、移出项目后的都不出现（suggestions.test.ts）',
  'suggestions-show':
    '自己提的、项目仍在范围里的返回内容但没有指纹；别人的、移出项目后的与不存在逐字节相同（suggestions.test.ts）',
}

/** 知识库的提交数（写外部调研那一行用：被拒的格子不应多出提交）。 */
function brainCommits(home: string): number {
  const r = Bun.spawnSync(['git', '-C', join(home, 'brain'), 'rev-list', '--count', 'HEAD'])
  return r.exitCode === 0 ? Number(r.stdout.toString().trim()) : 0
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
      problems.push(
        `新接口 ${name} 没有写进接口 × 身份表：在 guard-table.ts 的 GUARD_TABLE 里给六种调用方各写一格状态码与错误码`,
      )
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
}

describe('守卫自检', () => {
  test('两张表与 ENDPOINTS 双向一致；scoped 的恰好是规定的十五个加网络入口两个', () => {
    expect(guardProblems(ENDPOINTS, GUARD_TABLE, SCOPED_CASES)).toEqual([])
    expect(
      Object.entries(ENDPOINTS)
        .filter(([, d]) => d.role === 'scoped')
        .map(([n]) => n)
        .sort(),
    ).toEqual(Object.keys(SCOPED_CASES).sort())
  })

  test('按接口的信封取机器码：/v1 信封取 error.code；MCP 入口 200 时取 JSON-RPC 码或工具结果里的码', () => {
    const v1 = ENDPOINTS['tasks-list']
    const mcp: EndpointDef = { ...v1, path: '/v1/mcp', method: 'POST', envelope: 'mcp' }
    const forbidden = { status: 403, body: { ok: false, error: { code: 'forbidden' } } }
    expect([cellOf(v1, forbidden), cellOf(mcp, forbidden)]).toEqual([
      '403 forbidden',
      '403 forbidden',
    ])
    const rpc = { status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32601 } } }
    const tool = {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          isError: true,
          content: [
            { type: 'text', text: JSON.stringify({ ok: false, error: { code: 'not_found' } }) },
          ],
        },
      },
    }
    const listed = { status: 200, body: { jsonrpc: '2.0', id: 1, result: { tools: [{}] } } }
    expect([cellOf(mcp, rpc), cellOf(mcp, tool), cellOf(mcp, listed)]).toEqual([
      '200 jsonrpc -32601',
      '200 tool not_found',
      '200',
    ])
    // /v1 信封的接口不按 JSON-RPC 读：同样的响应只记状态码。
    expect([cellOf(v1, tool), cellOf(v1, listed)]).toEqual(['200', '200'])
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
      '新接口 tasks-export 没有写进接口 × 身份表：在 guard-table.ts 的 GUARD_TABLE 里给六种调用方各写一格状态码与错误码',
      scopedHint('tasks-export'),
    ])
    const { 'kb-get': _drop, ...fewer } = SCOPED_CASES
    expect(guardProblems(ENDPOINTS, GUARD_TABLE, fewer)).toEqual([scopedHint('kb-get')])
  })
})

const roots: string[] = []
afterAll(() => cleanRoots(roots))

/** 网络入口错误说明是哪一句固定文字：入口自己的两句、认证层的 `认证 <码>`，都不是记 `其他`，没有说明记 `无`。 */
function fixedName(message: unknown): string {
  if (message === undefined) return '无'
  if (message === '网络入口只接受角色凭据') return '只接受角色凭据'
  if (message === '网络入口只接受 POST：每条 MCP 消息用一个 POST 发送，不开推送流')
    return '不开推送流'
  const code = Object.entries(ENTRY_AUTH_TEXT).find(([, text]) => text === message)?.[0]
  return code ? `认证 ${code}` : '其他'
}

describe('接口 × 身份（真实中枢，六种调用方）', () => {
  let h: GuardHub
  let shared: Shared
  beforeAll(async () => {
    h = await startGuardHub(roots)
    // 共用的那张任务交的是长文：每个接口、每种身份的响应都顺带核有没有全文。
    const s = await h.submittedDoc()
    const detail = await h.user(`/v1/tasks/${s.id}`)
    shared = { visible: s.id, visibleSeq: detail.body.data.events[0].seq }
  }, 60_000)
  afterAll(async () => {
    await h?.hub.stop()
  })

  test('同一份批准或驳回请求，其余身份都拒绝后本人成功', async () => {
    for (const name of ['suggestions-approve', 'suggestions-reject'] as const) {
      const req = await CELL_REQUESTS[name](h, 'user', shared)
      const before = await h.seq()
      for (const caller of CALLERS) {
        if (caller === 'user') continue
        const r = await h.call(req.path, caller, { method: 'POST', body: req.body })
        expect(cellOf(ENDPOINTS[name], r)).toBe(GUARD_TABLE[name][caller])
      }
      expect(await h.seq()).toBe(before)
      expect((await h.user(req.path, req.body)).status).toBe(200)
    }
  })

  test('每个接口逐格断言状态码与错误码', async () => {
    const got: Record<string, GuardRow> = {}
    // 实际发出的请求数：每格一次，不多不少。
    let requests = 0
    // 接入密钥一列（add-observations-and-triage D4）：被拒的格子账本序号不变。
    const keyWrote: string[] = []
    // 网络入口每格交给角色服务的次数：只有角色那格的 POST 是 1，其他格（含 GET 的 405）都是 0。
    const handledBy: string[] = []
    // 网络入口两行逐格：服务端请求体是否被读过（服务端请求对象的 bodyUsed）、交给角色服务几次、内部请求几次。
    const entryCells: Record<string, string> = {}
    let roleList: Reply | undefined
    // 试一次叫醒每格交给发送入口的次数：只有本人那格是 1。
    const wakeTestedBy: string[] = []
    // 写外部调研每格前后知识库的提交数：只有本人那格多一次提交，被拒的格子不写。
    const researchCommits: string[] = []
    // 收件箱事件只给本人：别的身份的响应里出现就记下（返回前没过 toEventOut / toEventsOut）。
    const inboxRead: string[] = []
    // 长文只有本人读得到全文：别的身份的响应里出现就记下（返回前没过 toEventOut、exitSubmission）。
    const docRead: string[] = []
    let ownDocs = 0
    for (const name of Object.keys(ENDPOINTS) as EndpointName[]) {
      const cells: Cell[] = []
      for (const caller of CALLERS) {
        const req = await CELL_REQUESTS[name](h, caller, shared)
        const seqBefore = caller === 'key' ? await h.seq() : 0
        const commitsBefore = name === 'kb-research-write' ? brainCommits(h.home) : 0
        const wakeBefore = h.wakeTested()
        const before = h.mcpHandled()
        const internalBefore = h.mcpInternal()
        const tracesBefore = h.mcpTraces().length
        const write = name === 'kb-research-write' ? spyOn(core, 'writeResearch') : undefined
        const r = await h
          .call(req.path, caller, {
            method: req.method ?? 'GET',
            ...(req.method === 'POST' ? { body: req.body } : {}),
            ...(req.headers ? { headers: req.headers } : {}),
          })
          .finally(() => {
            if (!write) return
            const calls = write.mock.calls.length
            write.mockRestore()
            expect(calls).toBe(caller === 'user' ? 1 : 0)
          })
        if (h.mcpHandled() !== before)
          handledBy.push(`${name} ${caller} ${h.mcpHandled() - before}`)
        if (h.wakeTested() !== wakeBefore)
          wakeTestedBy.push(`${name} ${caller} ${h.wakeTested() - wakeBefore}`)
        if (name === 'mcp' || name === 'mcp-stream') {
          const traces = h.mcpTraces().slice(tracesBefore)
          const t = traces[0]
          entryCells[`${name} ${caller}`] = [
            `记录 ${traces.length}`,
            `读体 ${t?.body_used === true}`,
            `读到字节 ${(t?.body_bytes ?? 0) > 0}`,
            `处理 ${h.mcpHandled() - before}`,
            `内部 ${h.mcpInternal() - internalBefore}`,
            // 说明是哪一句固定文字（先比较成名字再断言，不把说明原文交给 expect）。
            `说明 ${fixedName(r.body?.error?.message)}`,
          ].join('，')
        }
        requests++
        if (caller === 'key' && (await h.seq()) !== seqBefore) keyWrote.push(name)
        if (name === 'kb-research-write' && brainCommits(h.home) !== commitsBefore)
          researchCommits.push(`${caller} ${brainCommits(h.home) - commitsBefore}`)
        if (name === 'mcp' && caller === 'role') roleList = r
        if (caller !== 'user' && INBOX_EVENT.test(r.text)) inboxRead.push(`${name} ${caller}`)
        if (hasGuardDoc(r.text)) caller === 'user' ? ownDocs++ : docRead.push(`${name} ${caller}`)
        cells.push(cellOf(ENDPOINTS[name], r))
      }
      got[name] = row(...cells)
    }
    expect(got).toEqual({ ...GUARD_TABLE })
    expect(requests).toBe(Object.keys(ENDPOINTS).length * CALLERS.length)
    expect(keyWrote).toEqual([])
    expect(inboxRead).toEqual([])
    expect([docRead, ownDocs > 0]).toEqual([[], true])
    expect(handledBy).toEqual(['mcp role 1'])
    expect(wakeTestedBy).toEqual(['role-wake-test user 1'])
    expect(researchCommits).toEqual(['user 1'])
    // 被拒的格子（含 GET 的 405）请求体没被任何代码读过、没交给角色服务、没有内部请求；
    // 角色合法的 tools/list 读到了非空请求体、处理 1 次，清单不经内部请求。
    // 说明：入口自己的拒绝用入口的固定文字（只接受角色凭据、不开推送流），认证层的拒绝换成 ENTRY_AUTH_TEXT 里那一句。
    const textOf: Record<string, string> = {
      user: '只接受角色凭据',
      downgraded: '只接受角色凭据',
      bound: '只接受角色凭据',
      task: '认证 forbidden',
      key: '认证 forbidden',
      node: '认证 scope_denied',
      none: '认证 unauthorized',
    }
    const expectedCells: Record<string, string> = {}
    for (const name of ['mcp', 'mcp-stream'])
      for (const caller of CALLERS)
        expectedCells[`${name} ${caller}`] =
          `记录 1，读体 false，读到字节 false，处理 0，内部 0，说明 ${textOf[caller]}`
    expectedCells['mcp role'] = '记录 1，读体 true，读到字节 true，处理 1，内部 0，说明 无'
    expectedCells['mcp-stream role'] =
      '记录 1，读体 false，读到字节 false，处理 0，内部 0，说明 不开推送流'
    expect(entryCells).toEqual(expectedCells)
    // 角色那格的 200 不只是状态码：合法的 tools/list 结果、带回请求 id、工具清单非空且是这个角色该有的
    // （六个基础工具，开了建任务、提建议、往数据源写数据、查数据的能力多 task_create、task_propose、data_put、data_query）。
    expect(roleList?.body.jsonrpc).toBe('2.0')
    expect(roleList?.body.id).toBe(MCP_LIST_ID)
    const names = (roleList?.body.result?.tools ?? []).map((t: { name: string }) => t.name)
    expect(names).toEqual([
      'task_list',
      'task_claim',
      'task_show',
      'raindown_report',
      'kb_search',
      'kb_get',
      'task_create',
      'task_propose',
      'data_put',
      'data_query',
    ])
  }, 120_000)

  test('网络入口：角色调 task_list 内部请求 1 次；格式错误要读请求体，读体前就拒绝的不读', async () => {
    const entry = async (
      caller: 'role' | 'user',
      o: { body?: unknown; raw?: string },
    ): Promise<string> => {
      const before = { handled: h.mcpHandled(), internal: h.mcpInternal() }
      const tracesBefore = h.mcpTraces().length
      const r = await h.call('/v1/mcp', caller, { method: 'POST', ...o, headers: MCP_ACCEPT })
      const t = h.mcpTraces().slice(tracesBefore)[0]
      return [
        cellOf(ENDPOINTS.mcp, r),
        `读体 ${t?.body_used === true}`,
        `处理 ${h.mcpHandled() - before.handled}`,
        `内部 ${h.mcpInternal() - before.internal}`,
      ].join('，')
    }
    const call = {
      jsonrpc: '2.0',
      id: 'guard-call-1',
      method: 'tools/call',
      params: { name: 'task_list', arguments: {} },
    }
    expect(await entry('role', { body: call })).toBe('200，读体 true，处理 1，内部 1')
    // 消息格式错误：本来就要读请求体才知道，读了、没处理、没内部请求。
    expect(await entry('role', { raw: '{"jsonrpc":' })).toBe(
      '400 invalid_arguments，读体 true，处理 0，内部 0',
    )
    // 读请求体之前就按身份拒绝：同样的坏正文一个字节都不读。
    expect(await entry('user', { raw: '{"jsonrpc":' })).toBe(
      '403 forbidden，读体 false，处理 0，内部 0',
    )
    expect(await entry('user', { body: call })).toBe('403 forbidden，读体 false，处理 0，内部 0')
  })

  test('网络入口带 Origin：六种调用方（含不带令牌）一律 403 origin_not_allowed，不交给角色服务', async () => {
    const got: Record<string, string> = {}
    const before = h.mcpHandled()
    const names = ['mcp', 'mcp-stream', 'mcp-connect', 'mcp-connect-stream'] as const
    for (const name of names) {
      for (const caller of CALLERS) {
        const req = await CELL_REQUESTS[name](h, caller, shared)
        const r = await h.call(req.path, caller, {
          method: req.method ?? 'GET',
          ...(req.method === 'POST' ? { body: req.body } : {}),
          headers: { ...req.headers, Origin: 'http://evil.example' },
        })
        got[`${name} ${caller}`] = cellOf(ENDPOINTS[name], r)
      }
    }
    expect(Object.keys(got).length).toBe(CALLERS.length * names.length)
    expect(new Set(Object.values(got))).toEqual(new Set(['403 origin_not_allowed']))
    expect(h.mcpHandled()).toBe(before)
  })

  /**
   * 正例：表里这几格只验到了拒绝或输入错误（编号不存在、请求体不合法），这里用合法数据补上成功路径。
   */
  test('正例：角色的知识读命中、本人增改角色', async () => {
    // 知识读命中：ws/demo 的条目对角色（只有 ws/demo）看得到。
    mkdirSync(join(h.home, 'brain', 'internal'), { recursive: true })
    writeFileSync(
      join(h.home, 'brain', 'internal', 'guard-hit.md'),
      '---\ntype: note\ntitle: 守卫命中 周报模板\nsummary: 命中\nworkspace: ws/demo\n---\n正文\n',
    )
    for (const caller of ['role'] as const) {
      const got = await h.call('/v1/kb/get', caller, {
        method: 'POST',
        body: { id: 'internal/guard-hit' },
      })
      expect([caller, got.status, got.body.data?.id]).toEqual([caller, 200, 'internal/guard-hit'])
      const found = await h.call('/v1/kb/search', caller, {
        method: 'POST',
        body: { query: '守卫命中' },
      })
      expect([caller, found.body.data.results.map((r: { id: string }) => r.id)]).toEqual([
        caller,
        ['internal/guard-hit'],
      ])
    }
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
          ...(req.headers ? { headers: req.headers } : {}),
        })
        got[name] = cellOf(ENDPOINTS[name], r)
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
        body: {
          goal: '整理周报',
          workspace: 'ws/demo',
          assignee: GUARD_WAKE_ROLE,
          idempotency_key: 'issued-1',
        },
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
    const list = await h.call('/v1/tasks?limit=50', 'role')
    expect(
      roleTaskListData.parse(list.body.data).tasks.every((t) => t.workspace === 'ws/demo'),
    ).toBe(true)
    expect(list.text).not.toContain(hidden)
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

// ---------- 来源 × 状态 × 指给谁 × 最近是谁领的 ----------

/**
 * 按编号的判定（`canSeeTask`）和列表的 SQL 是同一条规则的两份写法（add-task-sharing-rules D4）。每种组合各放一张
 * 任务，两边都和这里写明的期望比。行直接放进表里：有些组合正常走不到，规则也不能放过。
 */
test('来源、最近领取人两个维度：按编号判、列表、计数三处一致，只有现在经手的看得到', async () => {
  const { store, path, cleanup } = await tempLedger()
  const db = await openDatabase(path)
  try {
    const BASES = {
      没有: null,
      别处交代: { kind: 'relayed', entry: 'demo-bot' },
      对话: { kind: 'chat', chat_id: `h-${'0'.repeat(16)}`, msgs: [1], via: 'entry' },
      工作流: {
        kind: 'flow',
        run_id: `r-${'0'.repeat(16)}`,
        step: 'draft',
        seat: 1,
        round: 1,
        inputs: [],
        missing: [],
      },
    }
    const HOLDER: readonly string[] = ['对话', '工作流']
    const PEOPLE = [null, 'aa', 'bb'] as const
    const at = '2026-12-27T00:00:00.000Z'
    const want = new Map<string, string[]>()
    let n = 0
    for (const [name, basis] of Object.entries(BASES))
      for (const status of ['queued', 'running', 'blocked', 'verifying', ...TERMINAL_STATUSES])
        for (const assignee of PEOPLE)
          for (const last of [...PEOPLE, 'user'] as const)
            for (const workspace of ['ws/demo-app', 'ws/other']) {
              const id = `t-${++n}`
              const contract = deliveryContractOf({ workspace, ...(assignee ? { assignee } : {}) })
              const { seq } = db
                .prepare(
                  `INSERT INTO events (ts, type, workspace, task_id, actor, payload_json)
                   VALUES (?, 'task.created', ?, ?, 'hub', ?) RETURNING seq`,
                )
                .get(
                  at,
                  workspace,
                  id,
                  JSON.stringify({ contract, ...(basis ? { basis } : {}) }),
                ) as { seq: number }
              db.prepare(
                `INSERT INTO tasks (id, workspace, status, kind, contract_json, created_seq, last_seq,
                   created_at, updated_at, created_by, assignee, basis_kind, flow_run, deliverable_json)
                 VALUES (?, ?, ?, 'delivery', ?, ?, ?, ?, ?, 'hub', ?, ?, ?, 'null')`,
              ).run(
                id,
                workspace,
                status,
                JSON.stringify(contract),
                seq,
                seq,
                at,
                at,
                assignee,
                basis?.kind ?? null,
                name === '工作流' ? `r-${'0'.repeat(16)}` : null,
              )
              // 更早的一次总是 bb 领的：只该看最近一次。
              const claims =
                last === null ? [] : ['role:bb', last === 'user' ? last : `role:${last}`]
              for (const [i, claimant] of claims.entries())
                db.prepare(
                  `INSERT INTO task_claims (claim_id, task_id, claimant, credential_json, claimed_at,
                     claimed_seq, state, ended_at, end_reason)
                   VALUES (?, ?, ?, '{"kind":"user"}', ?, ?, 'ended', ?, 'handed_off')`,
                ).run(`c-${n}-${i}`, id, claimant, at, i + 1, at)
              const mine = (role: string) =>
                workspace === 'ws/demo-app' &&
                (!HOLDER.includes(name) ||
                  (status === 'queued' ? assignee === role : last === role))
              want.set(
                id,
                ['aa', 'bb', 'cc'].filter((r) => mine(r)),
              )
            }
    for (const role of ['aa', 'bb', 'cc']) {
      const who = { id: role, workspaces: ['ws/demo-app'] }
      const expected = [...want].filter(([, seers]) => seers.includes(role)).map(([id]) => id)
      const byId = [...want.keys()].filter((id) => {
        const found = store.roleTaskLookup(id)
        return found !== null && core.canSeeTask(who, found.task)
      })
      const listed = store.listTasks({ role: who, limit: -1 })
      expect([role, byId]).toEqual([role, expected])
      expect([role, listed.map((t) => t.id).sort()]).toEqual([role, [...expected].sort()])
      expect(store.countTasks({ role: who })).toBe(expected.length)
      // 完整任务算出的判定字段，和只取判定列的相同。
      for (const t of listed)
        expect(core.visibilityOfTask(t)).toEqual(
          store.roleTaskLookup(t.id)?.task as core.VisibilityTask,
        )
    }
  } finally {
    db.close()
    cleanup()
  }
})

// 共用判定 canSeeTask / canClaimTask 的纯函数表测在 core/test/role-visibility.test.ts。
