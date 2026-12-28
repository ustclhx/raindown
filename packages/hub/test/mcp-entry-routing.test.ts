import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ENDPOINTS,
  type EndpointName,
  historyCursorQuery,
  matchPath,
  PRINCIPAL_CAPABILITIES,
  raindownPaths,
  roleSessionToolNames,
} from '@raindown/core'
import { entryInFile } from './entry-file.ts'
import {
  AA,
  BB,
  callMsg,
  type EntryHub,
  type RpcDoc,
  roleSecret,
  startEntryHub,
  toolDoc,
} from './mcp-entry-fixtures.ts'
import { cleanRoots, roleRecord, writePrincipal } from './roles-fixtures.ts'

/**
 * 工具调用重走现有接口（add-bot-access 2.6、D2；role-network-entry "工具调用重走现有接口"）：
 * 给进程内的内部请求包一层记录器，逐个调用角色会话的工具，按期望表核对每个工具产生的内部请求的接口名、次数，
 * 凭据是否等于外层凭据、预期角色头是否等于角色（都算成布尔值再比）。另测拒绝注入不改走本地、知识越界、
 * 任务说明 8192 字节上限与历史分页游标。
 */

/**
 * 每个角色工具会请求哪些内部接口（按顺序）。领取不带编号时是 `tasks-claim-next`，见 `CLAIM_NEXT_ROUTE`。新的角色工具要在这里登记，否则下面的运行测试失败。
 */
export const ROUTES: Readonly<Record<string, readonly EndpointName[]>> = {
  task_list: ['tasks-list'],
  task_claim: ['tasks-claim'],
  task_show: ['tasks-show'],
  raindown_report: ['tasks-report'],
  kb_search: ['kb-search'],
  kb_get: ['kb-get'],
  task_create: ['delivery-tasks-create'],
  data_put: ['data-put'],
  data_query: ['data-query'],
  task_propose: ['suggestions-create'],
  kb_propose: ['suggestions-create'],
  kb_research: ['kb-research-write'],
}

/** 领取不带编号：同一个工具，换一个接口。 */
const CLAIM_NEXT_ROUTE: readonly EndpointName[] = ['tasks-claim-next']

/** 守卫的判定：角色会话会列出的每个工具（含全部能力开关对应的）都要在路由表里，表里也不能有多余的。 */
export function routingProblems(
  tools: readonly string[],
  table: Readonly<Record<string, unknown>>,
): string[] {
  const problems = tools
    .filter((name) => !(name in table))
    .map((name) => `新角色工具 ${name} 要在网络入口路由表里登记它会请求哪些接口`)
  for (const name of Object.keys(table)) {
    if (!tools.includes(name)) problems.push(`网络入口路由表里的 ${name} 不是角色工具：删掉这一行`)
  }
  return problems
}

/** 内部请求按方法与路径认出接口名（参数值不同的同一接口算同一个）。 */
function endpointOf(method: string, path: string): string {
  const pathname = path.split('?')[0] ?? ''
  for (const [name, def] of Object.entries(ENDPOINTS)) {
    if (def.method === method && matchPath(def.path, pathname)) return name
  }
  return `? ${method} ${pathname}`
}

/** 能力全集取自能力定义本身（以后加能力自动纳入）；ROUTES 仍是独立写下的期望。 */
const ALL_CAPS = [...PRINCIPAL_CAPABILITIES]
const roots: string[] = []
const hubs: EntryHub[] = []
afterAll(async () => {
  for (const h of hubs.splice(0)) await h.hub.stop()
  cleanRoots(roots)
})
const start = async (o: Parameters<typeof startEntryHub>[1] = {}) => {
  const h = await startEntryHub(roots, o)
  hubs.push(h)
  return h
}

describe('路由表', () => {
  test('角色会话的全部工具（含能力开关对应的）都已登记，表里没有多余的', () => {
    expect(routingProblems(roleSessionToolNames(ALL_CAPS), ROUTES)).toEqual([])
  })

  test('反向：夹具给角色会话加一个新工具而不登记，守卫失败并写明怎么补', () => {
    expect(routingProblems([...roleSessionToolNames(ALL_CAPS), 'task_peek'], ROUTES)).toEqual([
      '新角色工具 task_peek 要在网络入口路由表里登记它会请求哪些接口',
    ])
  })
})

describe('按工具核对内部请求', () => {
  test('逐个调用六个工具与开启能力后的 task_create、task_propose、kb_propose、data_put、data_query：内部接口与次数与表一致，凭据等于外层、预期角色等于 aa', async () => {
    const h = await start({
      principals: {
        aa: {
          name: '甲',
          kind: 'automated',
          workspaces: ['ws/demo'],
          can: ['task_create', 'task_propose', 'kb_propose', 'data_put', 'data_query'],
        },
      },
    })
    writePrincipal(h.home, 'cc', { name: '丙', kind: 'automated', workspaces: ['ws/demo'] })
    entryInFile(h.home, 'ws/demo', 'aa')
    // aa 在这个内部数据源的写入名单里：data_put、data_query 都能成功。
    mkdirSync(join(raindownPaths(h.home).config, 'sources'), { recursive: true })
    writeFileSync(
      join(raindownPaths(h.home).config, 'sources', 'site.yaml'),
      'name: 官网\nworkspace: ws/demo\norigin: internal\nwriters: [aa]\n',
    )
    const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: 'ws/demo' })
    const id = created.body.data.task.id as string
    const args: Record<string, Record<string, unknown>> = {
      task_list: {},
      task_claim: { id },
      task_show: { id },
      raindown_report: {},
      kb_search: { query: '周报' },
      kb_get: { id: 'internal/none' },
      task_create: {
        goal: '另一张',
        workspace: 'ws/demo',
        assignee: 'cc',
        idempotency_key: 'k1',
      },
      data_put: { source: 'site', status: 'ok', value: 1 },
      data_query: { source: 'site' },
      task_propose: {
        workspace: 'ws/demo',
        goal: '把健康检查超时调到 5 秒',
        why: '连续失败',
        touches: ['config'],
      },
      kb_propose: {
        path: 'internal/routing-note',
        after:
          '---\ntype: note\ntitle: 路由笔记\nsummary: 路由笔记\nworkspace: ws/demo\n---\n正文\n',
        why: '补一条笔记',
      },
    }
    // kb_research 要求能读外部内容（P10），与 task_create 不能同开，下一个用例单独调。
    const tools = roleSessionToolNames(ALL_CAPS).filter((t) => t !== 'kb_research')
    expect(tools.length).toBe(11)
    const got: Record<string, unknown> = {}
    const want: Record<string, unknown> = {}
    let claimId = ''
    for (const name of tools) {
      const input =
        name === 'raindown_report'
          ? {
              id,
              claim_id: claimId,
              status: 'ready',
              summary: '整理好了',
              fields: { output: '周报' },
            }
          : (args[name] ?? {})
      const before = h.internal.length
      const r = await h.rpc(callMsg(name, input))
      const doc = toolDoc(r.json())
      if (name === 'task_claim') claimId = doc.body.data.claim.claim_id
      const seen = h.internal.slice(before)
      got[name] = {
        endpoints: seen.map((x) => endpointOf(x.method, x.path)),
        sameBearer: seen.every((x) => x.bearer === roleSecret(AA)),
        expectRole: seen.every((x) => x.expectRole === 'aa'),
      }
      want[name] = { endpoints: ROUTES[name], sameBearer: true, expectRole: true }
      // kb_get 读的是不存在的条目，其余都成功。
      expect([name, doc.isError]).toEqual([name, name === 'kb_get'])
    }
    expect(got).toEqual(want)
    // 总入口建的那张派给了 cc，再给 aa 一张它能领的。
    await h.user('/v1/delivery-tasks', { goal: '再整理一份', workspace: 'ws/demo' })
    const before = h.internal.length
    const next = toolDoc((await h.rpc(callMsg('task_claim', {}))).json())
    expect([next.isError, next.body.data.kind]).toEqual([false, 'task'])
    expect(h.internal.slice(before).map((x) => endpointOf(x.method, x.path))).toEqual([
      ...CLAIM_NEXT_ROUTE,
    ])
  })

  test('能读外部内容、开了 kb_research 的角色调 kb_research：内部请求只有 kb-research-write 一次，凭据等于外层；回执只有编号、项目、到期日', async () => {
    const record = roleRecord(AA, 'aa', 'automated')
    record.role = { id: 'aa', kind: 'automated', delegate: false, reads_external: true }
    const h = await start({
      principals: {
        aa: {
          name: '调研员',
          kind: 'automated',
          workspaces: ['ws/demo'],
          reads_external: true,
          can: ['kb_research'],
        },
      },
      registry: [record],
    })
    const listed = (await h.rpc({ jsonrpc: '2.0', id: 'l', method: 'tools/list' })).json() as {
      result: { tools: { name: string }[] }
    }
    expect(listed.result.tools.map((t) => t.name)).toEqual(roleSessionToolNames(['kb_research']))
    const before = h.internal.length
    const doc = toolDoc(
      (
        await h.rpc(
          callMsg('kb_research', {
            workspace: 'ws/demo',
            title: '竞品定价',
            summary: '三家的公开价格',
            body: '正文\n',
            sources: ['https://example.com/pricing'],
          }),
        )
      ).json(),
    )
    const seen = h.internal.slice(before)
    expect([
      doc.isError,
      Object.keys(doc.body.data).sort(),
      seen.map((x) => endpointOf(x.method, x.path)),
      seen.every((x) => x.bearer === roleSecret(AA) && x.expectRole === 'aa'),
    ]).toEqual([false, ['expires_on', 'id', 'workspace'], ['kb-research-write'], true])
  })

  // 被拒时不读本地凭据、配置、不另开账本的读取计数在 fixtures/network-reads-probe.ts（隔离子进程里数）。
  test('内部请求被拒时不改走本地：注入 403，工具返回 forbidden，只发了这一次内部请求', async () => {
    const h = await start()
    h.setInternal(async () =>
      Response.json(
        {
          ok: false,
          error: { kind: 'failure', code: 'forbidden', message: '不行', retryable: false },
        },
        { status: 403 },
      ),
    )
    const before = h.internal.length
    try {
      const r = toolDoc((await h.rpc(callMsg('task_list'))).json())
      expect([r.isError, r.body.error.code]).toEqual([true, 'forbidden'])
    } finally {
      h.setInternal(undefined)
    }
    expect(h.internal.slice(before).map((x) => endpointOf(x.method, x.path))).toEqual([
      'tasks-list',
    ])
    // 正向对照：不注入时同一个工具成功。
    expect(toolDoc((await h.rpc(callMsg('task_list'))).json()).isError).toBe(false)
  })
})

/** 往数据目录写一条知识条目（直接写文件，中枢按文件检索）。 */
function writeNote(home: string, id: string, title: string, workspace: string) {
  const dir = join(raindownPaths(home).brain, 'internal')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}.md`),
    `---\ntype: note\ntitle: ${title}\nsummary: ${title}\nworkspace: ${workspace}\n---\n正文\n`,
  )
}

describe('知识越界', () => {
  test('检索结果里没有不可见项目的标记；同一个条目编号在"不可见"与"不存在"两份数据里读取，完整返回逐字相同', async () => {
    const seen = `seen${crypto.randomUUID().slice(0, 8)}`
    const hidden = `hidden${crypto.randomUUID().slice(0, 8)}`
    // bb 只在不可见的那个项目里：用来证明那条条目确实在、确实检索得到。
    const a = await start({
      principals: {
        aa: { name: '甲', kind: 'automated', workspaces: ['ws/demo'] },
        bb: { name: '乙', kind: 'automated', workspaces: ['ws/demo-other'] },
      },
    })
    writeNote(a.home, 'visible', `可见 ${seen}`, 'ws/demo')
    writeNote(a.home, 'secret', `不可见 ${hidden}`, 'ws/demo-other')
    const b = await start()
    writeNote(b.home, 'visible', `可见 ${seen}`, 'ws/demo')
    const search = async (h: EntryHub, q: string) =>
      toolDoc((await h.rpc(callMsg('kb_search', { query: q }))).json())
    const hit = await search(a, seen)
    expect(hit.body.data.results.map((r: { id: string }) => r.id)).toEqual(['internal/visible'])
    const miss = await search(a, hidden)
    // 搜那条看不到的，只列出看得到的里意思相近的；与库里根本没有它时的返回逐字相同。
    expect([
      miss.isError,
      miss.text.includes(hidden),
      miss.body.data.results.map((r: { id: string }) => r.id),
      miss.text === (await search(b, hidden)).text,
    ]).toEqual([false, false, ['internal/visible'], true])
    // 正向对照：能进那个项目的 bb 检索得到、读得到它。
    const other = toolDoc(
      (await a.rpc(callMsg('kb_search', { query: hidden }), { token: roleSecret(BB) })).json(),
    )
    expect(other.body.data.results.map((r: { id: string }) => r.id)).toEqual(['internal/secret'])
    const otherGet = toolDoc(
      (await a.rpc(callMsg('kb_get', { id: 'internal/secret' }), { token: roleSecret(BB) })).json(),
    )
    expect(otherGet.isError).toBe(false)
    const get = async (h: EntryHub) =>
      (await h.rpc(callMsg('kb_get', { id: 'internal/secret' }))).text
    const [inHidden, inMissing] = [await get(a), await get(b)]
    // 先比较再断言：失败时不把完整返回打出来。
    expect(inHidden.length > 0 && inHidden === inMissing).toBe(true)
    expect(toolDoc(JSON.parse(inHidden)).body.error.code).toBe('not_found')
    // 正向对照：看得见的条目能读到。
    expect(
      toolDoc((await a.rpc(callMsg('kb_get', { id: 'internal/visible' }))).json()).isError,
    ).toBe(false)
  })
})

describe('任务说明上限与历史游标', () => {
  test('经网络入口：任务说明不超过 8192 字节；历史至少两页，按游标续页拼回原文，每页不超过 8192 字节', async () => {
    const h = await start()
    const goal = `"引号"\\反斜杠\n换行🙂${'周报'.repeat(1990)}`
    const context = Array.from({ length: 20 }, (_, i) => `第 ${i} 条上下文：${'资料'.repeat(200)}`)
    const created = await h.user('/v1/delivery-tasks', { goal, context, workspace: 'ws/demo' })
    expect(created.status).toBe(201)
    const id = created.body.data.task.id as string
    expect(toolDoc((await h.rpc(callMsg('task_claim', { id }))).json()).isError).toBe(false)
    const brief = toolDoc((await h.rpc(callMsg('task_show', { id }))).json())
    expect([brief.isError, brief.body.data.id]).toEqual([false, id])
    expect(Buffer.byteLength(JSON.stringify(brief.body.data)) <= 8192).toBe(true)
    // 正向对照：合同里是完整的目标，比 8192 字节长。
    const contract = toolDoc(
      (await h.rpc(callMsg('task_show', { id, section: 'contract' }))).json(),
    )
    expect([contract.body.data.goal === goal, Buffer.byteLength(goal) > 8192]).toEqual([true, true])
    const pages: RpcDoc[] = []
    let cursor = historyCursorQuery()
    while (cursor !== null) {
      const page = toolDoc(
        (await h.rpc(callMsg('task_show', { id, section: 'history', ...cursor }))).json(),
      )
      expect(page.isError).toBe(false)
      expect(Buffer.byteLength(JSON.stringify(page.body.data)) <= 8192).toBe(true)
      pages.push(page.body.data)
      cursor = historyCursorQuery(page.body.data)
    }
    expect(pages.length >= 2).toBe(true)
    const bySeq = new Map<number, string>()
    for (const piece of pages.flatMap((p) => p.items) as RpcDoc[]) {
      const text = 'event' in piece ? JSON.stringify(piece.event) : piece.chunk
      bySeq.set(piece.seq, (bySeq.get(piece.seq) ?? '') + text)
    }
    const events = [...bySeq.values()].map((t) => JSON.parse(t))
    expect(events.map((e) => e.type)).toEqual(['task.created', 'task.claimed'])
    expect(events[0].payload.contract.goal === goal).toBe(true)
  })
})
