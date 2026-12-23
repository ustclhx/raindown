import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHECKERS,
  type DailyReport,
  deriveProvenance,
  EMPTY_INBOX_CONFIG,
  getEntry,
  git,
  kbGetOp,
  kbQueryOp,
  kbResearchAddOp,
  kbSearchOp,
  knowledgeSnapshots,
  layoutTaskBrief,
  loadDeliverable,
  loadSyncTargets,
  type OpContext,
  ok,
  type Principal,
  publicTaskKnowledge,
  raindownPaths,
  removeResearch,
  renderDailyReport,
  renderManagedBlock,
  suggestionCreatedPayload,
  suggestionDigest,
  taskKnowledgeOf,
  taskView,
  writeResearch,
  wsBriefOp,
  wsResourcesOp,
} from '@raindown/core'
import { type Hono, Hono as HonoApp } from 'hono'
import { stringify } from 'yaml'
import { commands } from '../../cli/src/commands/index.ts'
import { runCli } from '../../cli/src/run.ts'
import { internalHeaderOf, normHeaderOf, writeKbFile, writeText } from '../../core/test/helpers.ts'
import { resolveContext } from '../../node/src/codex-orca/spec.ts'
import { createHubApp } from '../src/app.ts'
import type { DeliveryService } from '../src/delivery/service.ts'
import { createKbRoutes } from '../src/kb/index.ts'
import { createKbResearchRoutes } from '../src/kb/research.ts'
import { knownSecretRedactor } from '../src/ledger/scrub.ts'
import { openLedger } from '../src/ledger/store.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import { createSuggestionRoutes } from '../src/suggestions/routes.ts'
import { createSuggestionService } from '../src/suggestions/service.ts'
import { mountKnowledgePages } from '../src/ui/knowledge-routes.tsx'
import { dataHome, ROLE_TOKENS, startDataHub } from './data-fixtures.ts'
import { deliveryEnv } from './delivery-fixtures.ts'
import {
  cleanRoots,
  commitPrincipals,
  credId,
  roleHome,
  roleSecret,
  writePrincipal,
} from './roles-fixtures.ts'

/**
 * 外部调研的隔离守卫（add-reviewed-knowledge design D7"守卫"、2.5；research-isolation 全部读取场景）。
 *
 * 一句话：没有资格的身份，不管怎么问，都看不出某条外部调研存在；有资格的也只在主动要求时看到，且标着"未核实"。
 *
 * 做法——**同一请求、两份库**：每一组准备两份只差"有没有目标外部调研"的临时库（另按组放空库、正常、损坏、过期、
 * 已删、另一项目的外部调研作背景），固定请求，以九种身份逐一走每条读取路径，比较状态码、响应头与响应体
 * （或渲染输出）。没资格的身份在两份库上必须逐字节相同；有资格的身份另做正向对照。
 *
 * **怎么追加一条路径**：在"读取路径"一节末尾加一段 `isolationPath({ name, readers, run })`。`run(lib, who)` 返回这个身份
 * 走这条路径看到的东西（字符串，含状态码与响应体），readers 明列要比较的身份，列出的身份返回 null 会失败。
 * 后面的节（任务说明、建议详情、日报、网页……）各自追加一段。
 *
 * 断言只比较布尔值与标识；失败时只报"在 <路径> 里找到标记 #n"，不打印原文。
 */

// ---------- 标记串（运行时拼接）与常量 ----------

/** 标题、摘要、正文、出处各一个标记串。 */
const MARKS = [1, 2, 3, 4].map((n) => ['RDISO', 'MARK', String(n), 'K9Q'].join('-'))
const QUERY = '竞品定价'
const WS = 'ws/demo'
const OTHER_WS = 'ws/demo-other'
/** 目标外部调研的标识（随机源注入，两份库请求同一个标识）。 */
const TARGET_HEX = '0a0a0a0a0a0a'
const TARGET_ID = `research/demo/r-${TARGET_HEX}`

/** 在一组文件里找标记串：返回"在 <路径> 里找到标记 #n"，不带原文。 */
export function findMarks(files: readonly { path: string; text: string }[]): string[] {
  const out: string[] = []
  for (const f of files)
    MARKS.forEach((m, i) => {
      if (f.text.includes(m)) out.push(`在 ${f.path} 里找到标记 #${i + 1}`)
    })
  return out
}

// ---------- 身份 ----------

/** 九种身份：本人、能读外部内容的角色、范围外的能读外部内容的角色、普通角色、派工、唤醒、主管、降级身份、本机未绑定会话。 */
const IDENTITIES = [
  'user',
  'fr',
  'fx',
  'aa',
  'task',
  'wake',
  'supervisor',
  'degraded',
  'local',
] as const
type Who = (typeof IDENTITIES)[number]
/** 有资格看到目标外部调研（`ws/demo`）的身份。 */
const QUALIFIED: readonly Who[] = ['user', 'fr']

const USER_TOKEN = 'user-iso-fixture'
const TASK_TOKEN = 'fls_iso-task'
const WAKE_TOKEN = 'fwk_iso-wake'
const SUPERVISOR_TOKEN = 'fht_iso-supervisor'
const ROLES: Record<'fr' | 'fx' | 'aa', { n: number; principal: Principal }> = {
  fr: { n: 2, principal: principalOf('fr', [WS, 'ws/global'], true) },
  fx: { n: 5, principal: principalOf('fx', [OTHER_WS], true) },
  aa: { n: 1, principal: principalOf('aa', [WS, 'ws/global'], false) },
}

function principalOf(id: string, workspaces: string[], reads_external: boolean): Principal {
  return {
    id,
    name: id,
    kind: 'automated',
    owner: 'user',
    workspaces,
    can: [],
    reads_external,
    claim_minutes: 120,
  }
}

/** 中枢的知识路由：鉴权用替身，路由与读取是真实实现。`principals` 可换，用来在读的过程中改角色。 */
function hubApp(
  home: string,
  principals: (id: string) => Principal = (id) => principalById(id),
  extra: { path: string; app: Hono }[] = [],
) {
  const roleIdentity = (key: keyof typeof ROLES) => ({
    id: credId(ROLES[key].n),
    actor: `role:${key}`,
    // 能读外部内容的角色，凭据登记时也固定了这一点（add-observations-and-triage D11）。
    role: {
      id: key,
      kind: 'automated' as const,
      delegate: false,
      ...(ROLES[key].principal.reads_external ? { reads_external: true } : {}),
    },
  })
  const byToken = new Map(
    (Object.keys(ROLES) as (keyof typeof ROLES)[]).map((k) => [roleSecret(ROLES[k].n), k]),
  )
  return createHubApp({
    token: USER_TOKEN,
    tokens: {
      authenticate: (t: string) => {
        if (t === SUPERVISOR_TOKEN) return { id: 'tok_supervisor', actor: 'supervisor' }
        const k = byToken.get(t)
        return k ? roleIdentity(k) : null
      },
      active: (id: string) => {
        const k = (Object.keys(ROLES) as (keyof typeof ROLES)[]).find(
          (key) => credId(ROLES[key].n) === id,
        )
        return k ? roleIdentity(k) : null
      },
    } as unknown as HubTokenStore,
    principals: async (id) => ok(principals(id)),
    wakeTokens: {
      authenticate: (t) =>
        t === WAKE_TOKEN
          ? {
              actor: 'supervisor',
              task_id: 'w1',
              workspace: WS,
              lease_id: 'lw',
              origin: 'instruction',
              generation: 1,
            }
          : null,
    },
    taskTokens: {
      authenticate: (t) =>
        t === TASK_TOKEN
          ? { actor: 'dev', task_id: 't1', workspace: WS, lease_id: 'l1', attempt: 1 }
          : null,
    },
    mount: [{ path: '/', app: createKbRoutes({ home }) }, ...extra],
  })
}
const principalById = (id: string) => (ROLES[id as keyof typeof ROLES] ?? ROLES.aa).principal

/** 走中枢的身份：令牌与请求头。本人与本机会话在本机读，不走这里。 */
function hubCredentials(who: Who): { token: string; headers: Record<string, string> } | null {
  switch (who) {
    case 'fr':
    case 'fx':
    case 'aa':
      return { token: roleSecret(ROLES[who].n), headers: {} }
    case 'task':
      return { token: TASK_TOKEN, headers: {} }
    case 'wake':
      return { token: WAKE_TOKEN, headers: {} }
    case 'supervisor':
      return { token: SUPERVISOR_TOKEN, headers: {} }
    case 'degraded':
      return { token: USER_TOKEN, headers: { 'X-Raindown-Actor': 'codex' } }
    default:
      return null
  }
}

/** 本机读取的操作上下文：本人命令行，或未绑定的 agent 会话。 */
function localContext(lib: Lib, who: Who): OpContext | null {
  if (who === 'user') return { home: lib.home, actor: 'user', via: 'cli' }
  if (who === 'local') return { home: lib.home, actor: 'codex', via: 'mcp' }
  return null
}

// ---------- 库与分组 ----------

interface Lib {
  home: string
  app: ReturnType<typeof createHubApp>
  /** 同一份库上挂着建议路由的中枢（第 6 节）：角色都开了 kb_propose，fr 只剩 ws/global。 */
  suggest: ReturnType<typeof createHubApp>
}

/** 两份库共有的可信内容：一条规范、一条项目说明、一条资源（出处里列了目标外部调研的标识）、一条笔记。 */
function seedTrusted(home: string): void {
  writeKbFile(home, 'norms/commit.md', normHeaderOf({ title: `${QUERY} 提交规范` }))
  writeKbFile(
    home,
    'internal/demo.md',
    internalHeaderOf('project', { title: `${QUERY} 项目`, summary: '项目说明', workspace: WS }),
  )
  writeKbFile(
    home,
    'internal/domains/demo-com.md',
    internalHeaderOf('resource', {
      title: `${QUERY} 域名`,
      summary: '域名',
      workspace: WS,
      sources: ['用户确认（2026-12-01）', TARGET_ID],
    }),
  )
  writeKbFile(home, 'internal/note.md', { type: 'note', title: `${QUERY} 笔记`, summary: '笔记' })
}

/** 直接放一条外部调研文件（不经写入口：模拟坏文件、过期文件）。 */
function researchFile(home: string, id: string, header: Record<string, unknown>, body: string) {
  writeText(join(home, 'brain', `${id}.md`), `---\n${stringify(header)}---\n${body}`)
}
const researchHeader = (workspace: string, expires_on: string) => ({
  title: `${QUERY} 背景调研`,
  summary: '背景',
  workspace,
  sources: ['https://example.com/background'],
  written_by: 'user',
  written_at: '2026-12-01T10:00:00+08:00',
  expires_on,
})

/** 背景组：两份库都放同样的背景，再只在一份里写目标。 */
const GROUPS: Record<string, (home: string) => Promise<void>> = {
  空库: async () => {},
  正常: async (home) => {
    seedTrusted(home)
    researchFile(home, 'research/demo/r-0b0b0b0b0b0b', researchHeader(WS, '2099-01-01'), '背景\n')
  },
  损坏: async (home) => {
    seedTrusted(home)
    writeText(join(home, 'brain/research/demo/r-0c0c0c0c0c0c.md'), `---\n坏: [\n---\n${QUERY}\n`)
    writeText(join(home, 'brain/research/demo/notes.md'), `${QUERY}\n`)
  },
  过期: async (home) => {
    seedTrusted(home)
    researchFile(home, 'research/demo/r-0d0d0d0d0d0d', researchHeader(WS, '2000-01-01'), '旧\n')
  },
  已删: async (home) => {
    seedTrusted(home)
    const w = await writeResearch(home, researchInput(WS), {
      writer: { kind: 'user' },
      random: () => '0e0e0e0e0e0e',
    })
    if (!w.ok) throw new Error(w.error.code)
    const r = await removeResearch(home, w.data.id, { actor: 'user' })
    if (!r.ok) throw new Error(r.error.code)
  },
  另一项目: async (home) => {
    seedTrusted(home)
    researchFile(
      home,
      'research/demo-other/r-0f0f0f0f0f0f',
      researchHeader(OTHER_WS, '2099-01-01'),
      '别的项目\n',
    )
  },
}

const researchInput = (workspace: string) => ({
  workspace,
  title: `${QUERY} 调研 ${MARKS[0]}`,
  summary: `摘要 ${MARKS[1]}`,
  body: `正文 ${MARKS[2]}\n`,
  sources: [`https://example.com/${MARKS[3]}`],
})

/** 写目标外部调研（本人经写入函数写，标识固定）。 */
async function writeTarget(home: string): Promise<void> {
  const w = await writeResearch(home, researchInput(WS), {
    writer: { kind: 'user' },
    random: () => TARGET_HEX,
  })
  if (!w.ok || w.data.id !== TARGET_ID) throw new Error('目标外部调研没写进去')
}

// ---------- 读取路径（每条一段；后面的节在末尾追加） ----------

interface IsolationPath {
  name: string
  readers: readonly Who[]
  run(lib: Lib, who: Who): Promise<string | null>
}
const PATHS: IsolationPath[] = []
function isolationPath(p: IsolationPath): void {
  if (!p.readers.length) throw new Error(`${p.name} 请列出要对照的身份`)
  PATHS.push(p)
}

/** 中枢请求：状态码、全部响应头与响应体。 */
async function hubCall(lib: Lib, who: Who, path: string, body: unknown): Promise<string | null> {
  const cred = hubCredentials(who)
  if (!cred) return null
  const res = await lib.app.request(path, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cred.token}`,
      'Content-Type': 'application/json',
      ...cred.headers,
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return JSON.stringify({
    status: res.status,
    headers: Array.from(res.headers.entries()),
    text,
  })
}

/** 建议路由的请求（第 6 节）：状态码、全部响应头与响应体。 */
async function suggestCall(
  app: Lib['suggest'],
  who: Who,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<string | null> {
  const cred = hubCredentials(who)
  if (!cred) return null
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${cred.token}`,
      'Content-Type': 'application/json',
      ...cred.headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return JSON.stringify({
    status: res.status,
    headers: Array.from(res.headers.entries()),
    text: await res.text(),
  })
}

/** 本机操作：结果原样序列化。 */
async function localRun<I>(
  lib: Lib,
  who: Who,
  op: { run: (input: I, ctx: OpContext) => unknown },
  input: I,
): Promise<string | null> {
  const ctx = localContext(lib, who)
  if (!ctx) return null
  return JSON.stringify(await op.run(input, ctx))
}

/** 包裹标记每次响应都新生成：比较前换成固定写法（只在有资格的正向组里出现）。 */
const normalizeFence = (text: string) => text.replace(/RD-[0-9a-f]{16}/g, 'RD-TAG')

const unqualified = IDENTITIES.filter((who) => !QUALIFIED.includes(who))
// kb_search 默认
isolationPath({
  name: 'kb_search 默认',
  readers: IDENTITIES,
  run: async (lib, who) =>
    (await localRun(lib, who, kbSearchOp, { query: QUERY })) ??
    hubCall(lib, who, '/v1/kb/search', { query: QUERY }),
})

// kb_search research: true（标题词与摘要里的标记各查一次）
isolationPath({
  name: 'kb_search research: true',
  readers: unqualified,
  run: async (lib, who) => {
    const parts: (string | null)[] = []
    for (const query of [QUERY, MARKS[1] as string, '竞品']) {
      const input = { query, research: true }
      parts.push(
        (await localRun(lib, who, kbSearchOp, input)) ??
          (await hubCall(lib, who, '/v1/kb/search', input)),
      )
    }
    return parts.some((p) => p === null) ? null : normalizeFence(JSON.stringify(parts))
  },
})

// kb_get：目标外部调研
isolationPath({
  name: 'kb_get 外部调研',
  readers: unqualified,
  run: async (lib, who) =>
    (await localRun(lib, who, kbGetOp, { id: TARGET_ID })) ??
    hubCall(lib, who, '/v1/kb/get', { id: TARGET_ID }),
})

// kb_get：引用了目标外部调研的可信条目（公开视图去掉外部调研出处）
isolationPath({
  name: 'kb_get 引用外部调研的资源',
  readers: unqualified,
  run: async (lib, who) =>
    who === 'user'
      ? null
      : ((await localRun(lib, who, kbGetOp, { id: 'internal/domains/demo-com' })) ??
        hubCall(lib, who, '/v1/kb/get', { id: 'internal/domains/demo-com' })),
})

// 字段查询
isolationPath({
  name: '字段查询',
  readers: IDENTITIES,
  run: async (lib, who) => {
    const input = { filters: [`workspace=${WS}`] }
    return (await localRun(lib, who, kbQueryOp, input)) ?? hubCall(lib, who, '/v1/kb/query', input)
  },
})

// ws_brief（本机读）
isolationPath({
  name: 'ws_brief',
  readers: ['user', 'local'],
  run: (lib, who) => localRun(lib, who, wsBriefOp, { workspace: WS }),
})

// ws_resources（本机读）
isolationPath({
  name: 'ws_resources',
  readers: ['user', 'local'],
  run: (lib, who) => localRun(lib, who, wsResourcesOp, { workspace: WS }),
})

// 受管区块（与身份无关：只在本机会话这一格跑）
isolationPath({
  name: '受管区块',
  readers: ['local'],
  run: async (lib, who) => {
    if (who !== 'local') return null
    const targets = await loadSyncTargets(lib.home)
    if (!targets.ok || !targets.data.length) throw new Error('受管区块缺少可比内容')
    return targets.data.map((t) => renderManagedBlock(t.input)).join('\n')
  },
})

// 托管任务的上下文（与身份无关）：外部调研、别的项目的条目、旧格式文件都按"没找到"
isolationPath({
  name: '托管上下文',
  readers: ['local'],
  run: async (lib, who) => {
    if (who !== 'local') return null
    const items = await resolveContext(
      lib.home,
      [TARGET_ID, 'internal/domains/demo-com', 'research/demo-other/r-0f0f0f0f0f0f', 'notes/old'],
      WS,
    )
    // 渲染是纯函数（node 的 codex-orca-spec 测试另验两份库上的 spec.md 逐字节相同）。
    return JSON.stringify(items)
  },
})

// 命令行人读输出（本人与 --actor 指定的本机 agent）
isolationPath({
  name: '命令行人读输出',
  readers: ['local'],
  run: async (lib, who) => {
    if (who !== 'user' && who !== 'local') return null
    const previous = process.env.RAINDOWN_HOME
    process.env.RAINDOWN_HOME = lib.home
    try {
      const actor = who === 'local' ? ['--actor', 'codex'] : []
      const outs: string[] = []
      for (const argv of [
        ['kb', 'search', QUERY, '--research', ...actor],
        ['kb', 'search', QUERY, ...actor],
        ['kb', 'get', TARGET_ID, ...actor],
      ]) {
        const r = await runCli(argv, commands)
        outs.push(JSON.stringify(r))
      }
      return outs.join('\n')
    } finally {
      if (previous === undefined) delete process.env.RAINDOWN_HOME
      else process.env.RAINDOWN_HOME = previous
    }
  },
})

// 任务说明（第 5 节）：上下文写着外部调研标识，按这份库的知识快照固定规范与技能，角色读到的说明在两份库上相同
isolationPath({
  name: '任务说明',
  readers: ['fr', 'fx', 'aa'],
  run: async (lib, who) => {
    if (who !== 'fr' && who !== 'fx' && who !== 'aa') return null
    const snap = await knowledgeSnapshots(raindownPaths(lib.home).brain).take()
    const pinned = loadDeliverable(lib.home, 'general', {
      registry: CHECKERS,
      registeredSecrets: (t) => t,
    })
    if (!pinned.ok) throw new Error(pinned.error.code)
    const fixed = taskKnowledgeOf(snap, {
      workspace: WS,
      deliverable: pinned.data,
      today: '2026-12-21',
      policyActions: new Set(),
      creator: { kind: 'user' },
    })
    if (!fixed.ok) throw new Error(fixed.error.code)
    const task = taskView.parse({
      id: 't-iso',
      workspace: WS,
      status: 'queued',
      contract: {
        kind: 'delivery',
        goal: `看一下 ${QUERY}`,
        workspace: WS,
        owner: 'user',
        deliverable: 'general',
        context: [TARGET_ID],
      },
      deliverable: pinned.data,
      claim: null,
      attempt: 0,
      created_at: '2026-12-21T00:00:00.000Z',
      updated_at: '2026-12-21T00:00:00.000Z',
      started_at: null,
      finished_at: null,
      cancel_requested: false,
      blocked: null,
      lease: null,
      result: null,
      created_by: 'user',
      origin: null,
      branch: null,
      last_activity_at: null,
    })
    const brief = layoutTaskBrief({ ...task, stage: null }, [], ROLES[who].principal, {
      knowledge: {
        norms: { pins: fixed.data.norms, omitted: fixed.data.norms_omitted },
        skills: fixed.data.skills,
      },
    })
    return JSON.stringify({ brief, knowledge: publicTaskKnowledge(fixed.data) })
  },
})

// 知识差异的引用检查（第 6 节）：提一份 sources 里写着目标外部调研的差异。没资格的身份（含已不能进 ws/demo 的 fr）
// 在两份库上的回复逐字节相同：不可见与不存在同一句，先判范围再判存在。
const ISO_DIFF_HEADER = { type: 'note', title: `${QUERY} 笔记`, summary: '笔记' }
const isoDiffAfter = (workspace?: string) =>
  `---\n${stringify({
    ...ISO_DIFF_HEADER,
    ...(workspace ? { workspace } : {}),
    sources: ['用户确认（2026-12-01）', TARGET_ID],
  })}---\n正文\n`
isolationPath({
  name: '差异引用检查',
  readers: ['fr', 'fx', 'aa', 'task', 'wake', 'supervisor', 'degraded'],
  run: async (lib, who) => {
    const outs: (string | null)[] = []
    for (const [path, workspace] of [
      ['internal/iso-demo-note', WS],
      ['internal/iso-global-note', undefined],
    ] as const) {
      outs.push(
        await suggestCall(lib.suggest, who, 'POST', '/v1/suggestions', {
          kind: 'kb_diff',
          kb_diff: { path, after: isoDiffAfter(workspace) },
          why: '补出处',
        }),
      )
    }
    return outs.some((o) => o === null) ? null : outs.join('\n')
  },
})

// 建议详情与列表（第 6 节）：fr 提过一份引用目标外部调研的全局笔记差异，之后被移出 ws/demo（仍能进 ws/global）。
// 它和其余身份看列表与详情，两份库逐字节相同：不带原始 after、摘要、指纹，也不带它读不到的来源。
const SEEDED_SUGGESTION = 'sg-0a0a0a0a0a0a'
isolationPath({
  name: '建议详情',
  readers: ['fr', 'fx', 'aa', 'task', 'wake', 'supervisor', 'degraded'],
  run: async (lib, who) => {
    const list = await suggestCall(lib.suggest, who, 'GET', '/v1/suggestions')
    const show = await suggestCall(lib.suggest, who, 'GET', `/v1/suggestions/${SEEDED_SUGGESTION}`)
    return list === null || show === null ? null : `${list}\n${show}`
  },
})

// 角色经接口写入（第 7 节）：没资格写到 ws/demo 的身份往目标所在项目写一条与目标同标题、同出处的外部调研，
// 两份库逐字节相同——不因"已有同名调研"多出任何不同（范围外与项目不存在同一回复，其余身份 403）。
// fx 能读外部内容、开了写外部调研，但只能进 ws/demo-other；aa 不能读外部内容，按 P10 开不了这项能力。
// 本机未绑定的会话走本人命令，被"只给本人"挡住。写都失败，库不变。
isolationPath({
  name: '角色经接口写入',
  readers: unqualified,
  run: async (lib, who) => {
    const input = researchInput(WS)
    return (
      (who === 'local' ? await localRun(lib, who, kbResearchAddOp, input) : null) ??
      suggestCall(await researchApp(lib.home), who, 'POST', '/v1/kb/research', input)
    )
  },
})

/** 第 7 节的角色：能读外部内容的 fr、fx 开了写外部调研（aa 按 P10 开不了）。 */
const researchPrincipal = (id: string): Principal => {
  const p = principalById(id)
  return p.reads_external ? { ...p, can: ['kb_research'] } : p
}
const researchApps = new Map<string, Lib['suggest']>()
async function researchApp(home: string): Promise<Lib['suggest']> {
  const cached = researchApps.get(home)
  if (cached) return cached
  const app = hubApp(home, researchPrincipal, [
    {
      path: '/',
      app: createKbResearchRoutes({ home, now: () => Date.parse('2026-12-21T00:00:00Z') }),
    },
  ])
  researchApps.set(home, app)
  return app
}

/** 第 6 节的角色：都开了 kb_propose；`fr` 默认只剩 ws/global（已不能进引用项目），`fullFr` 为真时仍能进。 */
const suggestPrincipal =
  (fullFr = false) =>
  (id: string): Principal => {
    const p = { ...principalById(id), can: ['kb_propose' as const] }
    return id === 'fr' && !fullFr ? { ...p, workspaces: ['ws/global'] } : p
  }

/** 在一份库上开账本、放一条 fr 提的差异，挂上建议路由。 */
async function suggestApp(home: string, fullFr = false): Promise<Lib['suggest']> {
  const key = `${home}|${fullFr}`
  const cached = suggestApps.get(key)
  if (cached) return cached
  const app = await buildSuggestApp(home, fullFr)
  suggestApps.set(key, app)
  return app
}
const suggestApps = new Map<string, Lib['suggest']>()
async function buildSuggestApp(home: string, fullFr: boolean): Promise<Lib['suggest']> {
  const ledger = await openLedger(
    join(home, 'state', `iso-suggest-${fullFr ? 'full' : 'cut'}.db`),
    {
      now: () => Date.parse('2026-12-21T00:00:00Z'),
    },
  )
  const after = isoDiffAfter()
  const content = {
    workspace: 'ws/global',
    by: 'fr',
    kind: 'kb_diff' as const,
    kb_diff: {
      tier: 'internal' as const,
      path: 'internal/iso-seeded-note',
      base: null,
      after,
      after_digest: createHash('sha256').update(after, 'utf8').digest('hex'),
    },
    why: '补出处',
    touches: ['other' as const],
    target: 'internal/iso-seeded-note',
  }
  const provenance = deriveProvenance({
    target: 'kb_diff',
    by: { id: 'fr', reads_external: true },
    research: [TARGET_ID],
  })
  const payload = suggestionCreatedPayload.parse({
    id: SEEDED_SUGGESTION,
    ...content,
    ...(provenance ? { provenance } : {}),
    digest: suggestionDigest(content),
  })
  const written = ledger.appendMany(
    [{ type: 'suggestion.created', workspace: 'ws/global', payload }],
    { actor: 'role:fr' },
  )
  if (!written.ok) throw new Error(written.error.code)
  const principals = suggestPrincipal(fullFr)
  const service = createSuggestionService({
    ledger,
    home,
    delivery: {} as DeliveryService,
    principals: async (id) => ok(principals(id)),
    registeredSecrets: knownSecretRedactor((t) => t),
    levels: () => EMPTY_INBOX_CONFIG,
    now: () => new Date('2026-12-21T00:00:00Z'),
  })
  ledgers.push(ledger)
  return hubApp(home, principals, [{ path: '/', app: createSuggestionRoutes(service) }])
}
const ledgers: { close(): void }[] = []

// 网页知识页（第 8B 节）：知识页只认本人的网页会话。本人以外的身份带着各自的凭据去打开首页、外部调研列表、
// 目标的条目页、"需要整理"与整理入口，两份库逐字节相同（只有登录提示）；fr 能读外部内容，但角色凭据建立不了网页会话。
// 本人的正向对照在文件末尾。
const WEB_SESSION = ['raindown', 'ui', 'session=iso-web'].join('_')
const webApps = new Map<string, Hono>()
function webApp(home: string): Hono {
  const cached = webApps.get(home)
  if (cached) return cached
  const app = new HonoApp().basePath('/ui')
  mountKnowledgePages(
    app,
    {
      home,
      ledger: { listSuggestions: () => [], dailyReport: () => null },
      registeredSecrets: (t) => t,
      now: () => Date.parse('2026-12-21T00:00:00Z'),
    },
    {
      authed: (c) => (c.req.header('cookie') ?? '') === WEB_SESSION,
      sameOrigin: () => true,
      login: (c) => c.html('请运行 raindown ui 登录', 401),
    },
  )
  webApps.set(home, app)
  return app
}
const WEB_PATHS = [
  '/ui/knowledge',
  '/ui/knowledge/research',
  `/ui/knowledge/entry/${TARGET_ID}`,
  '/ui/knowledge/patrol',
  `/ui/knowledge/new?tier=internal&workspace=${encodeURIComponent(WS)}&source=${encodeURIComponent(TARGET_ID)}`,
]
async function webCall(lib: Lib, who: Who, path: string, cookie?: string): Promise<string> {
  const cred = hubCredentials(who)
  const res = await webApp(lib.home).request(path, {
    headers: {
      ...(cred ? { Authorization: `Bearer ${cred.token}`, ...cred.headers } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  })
  return JSON.stringify({ status: res.status, text: await res.text() })
}
isolationPath({
  name: '网页知识页',
  readers: IDENTITIES.filter((who) => who !== 'user'),
  run: async (lib, who) => {
    const outs: string[] = []
    for (const path of WEB_PATHS) outs.push(await webCall(lib, who, path))
    return outs.join('\n')
  },
})

// ---------- 驱动：同一请求、两份库 ----------

const roots: string[] = []
afterAll(() => {
  for (const l of ledgers.splice(0)) l.close()
  cleanRoots(roots)
})

/** 每组：[有目标, 没目标] 两份库。 */
const libs = new Map<string, [Lib, Lib]>()

beforeAll(async () => {
  for (const [group, seed] of Object.entries(GROUPS)) {
    const pair: Lib[] = []
    for (const withTarget of [true, false]) {
      const home = await roleHome(roots, 'raindown-iso-')
      // 受管区块按项目的仓库生成：给 ws/demo 一个仓库，让这条路径有内容可比。
      writeText(
        join(home, 'config/workspaces/demo.yaml'),
        stringify({
          id: 'demo',
          kind: 'product',
          name: 'demo',
          description: '测试',
          repos: ['/tmp/raindown-iso-repo'],
        }),
      )
      await seed(home)
      if (withTarget) await writeTarget(home)
      pair.push({ home, app: hubApp(home), suggest: await suggestApp(home) })
    }
    libs.set(group, pair as [Lib, Lib])
  }
}, 120_000)

describe('同一请求、两份库：没资格的身份逐字节相同', () => {
  for (const group of Object.keys(GROUPS)) {
    test(`${group}组`, async () => {
      const [withTarget, without] = libs.get(group) as [Lib, Lib]
      const differ: string[] = []
      let compared = 0
      for (const path of PATHS) {
        for (const who of path.readers) {
          const a = await path.run(withTarget, who)
          const b = await path.run(without, who)
          compared++
          // 先断言两边非空，再逐字节比较；不同只报路径与身份，不打印内容。
          if (a === null || b === null || a.length === 0 || a !== b) {
            const pathName = `${path.name} × ${who}`
            const leaks = findMarks([{ path: pathName, text: a ?? '' }])
            differ.push(...(leaks.length ? leaks : [pathName]))
          }
        }
      }
      expect(compared).toBeGreaterThan(30)
      expect(differ).toEqual([])
    }, 60_000)
  }
})

describe('正向对照：有资格的身份主动要求时看得到，且标着未核实', () => {
  test('本人与能读外部内容的角色：检索标题或摘要能命中（在包裹里），kb_get 读到正文与出处', async () => {
    const [withTarget, without] = libs.get('正常') as [Lib, Lib]
    for (const who of QUALIFIED) {
      const search = (await PATHS.find((p) => p.name === 'kb_search research: true')?.run(
        withTarget,
        who,
      )) as string
      const get = (await PATHS.find((p) => p.name === 'kb_get 外部调研')?.run(
        withTarget,
        who,
      )) as string
      expect([
        who,
        search.includes(TARGET_ID),
        [0, 1].every((i) => search.includes(MARKS[i] as string)),
        get.replaceAll('\\', '').includes('"unverified":true'),
        [2, 3].every((i) => get.includes(MARKS[i] as string)),
      ]).toEqual([who, true, true, true, true])
      // 默认检索仍然没有它。
      const plain = (await PATHS[0]?.run(withTarget, who)) as string
      expect([who, plain.includes(TARGET_ID)]).toEqual([who, false])
      // 没有这条的库上看不到它。
      const absent = (await PATHS[1]?.run(without, who)) as string
      expect([who, absent.includes(TARGET_ID)]).toEqual([who, false])
    }
    // 命令行人读输出单独列出"外部调研（未核实）"。
    const cli = (await PATHS.find((p) => p.name === '命令行人读输出')?.run(
      withTarget,
      'user',
    )) as string
    expect([cli.includes('外部调研（未核实）'), cli.includes(TARGET_ID)]).toEqual([true, true])
  })

  test('范围外的能读外部内容的角色、只读内部内容的角色：research 节固定为空', async () => {
    const [withTarget] = libs.get('正常') as [Lib, Lib]
    for (const who of ['fx', 'aa'] as const) {
      const r = (await PATHS[1]?.run(withTarget, who)) as string
      // 三次检索的 research 一节都是固定空节（响应体是转义过的 JSON，按去掉反斜杠后的写法找）。
      const plain = r.replaceAll('\\', '')
      const empty = plain.split('"research":{"hint":').length - 1
      const emptyItems = plain.split('"items":[]').length - 1
      expect([who, empty, emptyItems, r.includes('/r-0')]).toEqual([who, 3, 3, false])
    }
  })
})

describe('角色经接口写入的对照（第 7 节）', () => {
  test('范围外的 fx 与项目不存在同一回复，aa 没开能力 403，本机会话被只给本人挡住；仍能进 ws/demo 的 fr 写得进', async () => {
    const [withTarget] = libs.get('正常') as [Lib, Lib]
    const path = PATHS.find((p) => p.name === '角色经接口写入') as IsolationPath
    const codeOf = (out: string | null) => {
      const doc = JSON.parse(out as string) as { status?: number; text?: string; ok?: boolean }
      if (doc.text === undefined) return ['local', doc.ok]
      return [doc.status, (JSON.parse(doc.text) as { error?: { code: string } }).error?.code]
    }
    const app = await researchApp(withTarget.home)
    const missing = await suggestCall(app, 'fx', 'POST', '/v1/kb/research', {
      ...researchInput(WS),
      workspace: 'ws/nope',
    })
    expect([
      codeOf(await path.run(withTarget, 'fx')),
      codeOf(missing),
      codeOf(await path.run(withTarget, 'aa')),
      codeOf(await path.run(withTarget, 'local')),
    ]).toEqual([
      [422, 'unknown_workspace'],
      [422, 'unknown_workspace'],
      [403, 'forbidden'],
      ['local', false],
    ])
    // fr（能进 ws/demo、能读外部内容、开了能力）写得进：回执里只有编号、项目、到期日。
    const fr = JSON.parse(
      (await suggestCall(app, 'fr', 'POST', '/v1/kb/research', researchInput(WS))) as string,
    ) as { status: number; text: string }
    const data = (JSON.parse(fr.text) as { data: Record<string, unknown> }).data
    expect([fr.status, Object.keys(data).sort(), data.expires_on]).toEqual([
      200,
      ['expires_on', 'id', 'workspace'],
      '2027-03-21',
    ])
    await expect(
      removeResearch(withTarget.home, data.id as string, { actor: 'user' }),
    ).resolves.toMatchObject({ ok: true })
  })
})

describe('知识差异的正向对照（第 6 节）', () => {
  test('仍能进 ws/demo 的 fr：引用目标外部调研的差异在有它的库里提得进、没有它的库里被拒；详情里看得到这条来源', async () => {
    const [withTarget, without] = libs.get('正常') as [Lib, Lib]
    const body = {
      kind: 'kb_diff',
      kb_diff: { path: 'internal/iso-demo-note', after: isoDiffAfter(WS) },
      why: '补出处',
    }
    const a = JSON.parse(
      (await suggestCall(
        await suggestApp(withTarget.home, true),
        'fr',
        'POST',
        '/v1/suggestions',
        body,
      )) as string,
    )
    const b = JSON.parse(
      (await suggestCall(
        await suggestApp(without.home, true),
        'fr',
        'POST',
        '/v1/suggestions',
        body,
      )) as string,
    )
    expect([a.status, b.status, b.text.includes('validation_failed')]).toEqual([201, 400, true])
    const shown = (await suggestCall(
      await suggestApp(withTarget.home, true),
      'fr',
      'GET',
      `/v1/suggestions/${SEEDED_SUGGESTION}`,
    )) as string
    expect([shown.includes(TARGET_ID), shown.includes(`kb:${TARGET_ID}`)]).toEqual([true, true])
    // 被移出 ws/demo 之后：同一条详情里不再有这条来源，也没有基线、摘要与指纹。
    const cut = (await suggestCall(
      withTarget.suggest,
      'fr',
      'GET',
      `/v1/suggestions/${SEEDED_SUGGESTION}`,
    )) as string
    expect([
      cut.includes('"status":200'),
      cut.includes(TARGET_ID),
      cut.includes('全文不再给你显示'),
      cut.includes('after_digest'),
      cut.includes('fingerprint'),
      cut.includes('"base"'),
    ]).toEqual([true, false, true, false, false, false])
  })
})

describe('读到一半失去资格', () => {
  test('中枢读完外部调研、返回之前，本人把角色的 ws/demo 去掉：与库里没有这条时同一请求的结果相同', async () => {
    const [withTarget, without] = libs.get('正常') as [Lib, Lib]
    const reduced = principalOf('fr', ['ws/global'], true)
    // 认证时（第一次读角色文件）还有 ws/demo；之后（返回前的复核）已经去掉。
    const flipping = (home: string) => {
      let calls = 0
      return hubApp(home, (id) => (id === 'fr' && calls++ > 0 ? reduced : principalById(id)))
    }
    const afterwards = (home: string) =>
      hubApp(home, (id) => (id === 'fr' ? reduced : principalById(id)))
    const call = async (app: Lib['app'], path: string, body: unknown) => {
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${roleSecret(ROLES.fr.n)}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return JSON.stringify({ status: res.status, text: await res.text() })
    }
    for (const [path, body] of [
      ['/v1/kb/get', { id: TARGET_ID }],
      ['/v1/kb/search', { query: QUERY, research: true }],
    ] as const) {
      const mid = await call(flipping(withTarget.home), path, body)
      const absent = await call(afterwards(without.home), path, body)
      expect([path, mid.includes(MARKS[0] as string), mid === absent]).toEqual([path, false, true])
    }
    // 正向对照：没有改角色时读得到。
    const steady = await call(hubApp(withTarget.home), '/v1/kb/get', { id: TARGET_ID })
    expect(steady.includes(MARKS[0] as string)).toBe(true)
  })
})

describe('出处里的外部调研', () => {
  test('笔记只有外部出处与没写出处，对非本人公开结果同形；非笔记只有外部出处是非法样本，与不存在相同', async () => {
    const [lib] = libs.get('空库') as [Lib, Lib]
    writeKbFile(lib.home, 'internal/n-ext.md', {
      type: 'note',
      title: '笔记',
      summary: '笔记',
      sources: [TARGET_ID],
    })
    writeKbFile(lib.home, 'internal/n-none.md', { type: 'note', title: '笔记', summary: '笔记' })
    writeKbFile(
      lib.home,
      'internal/r-only-ext.md',
      internalHeaderOf('resource', { workspace: WS, sources: [TARGET_ID] }),
    )
    for (const reader of [
      { kind: 'local' as const },
      { kind: 'task' as const, workspace: WS },
      { kind: 'role' as const, principal: { ...ROLES.fr.principal, can: [] } },
    ]) {
      const a = await getEntry(lib.home, 'internal/n-ext', reader)
      const b = await getEntry(lib.home, 'internal/n-none', reader)
      const shape = (r: typeof a) =>
        JSON.stringify(r).replaceAll('n-ext', 'X').replaceAll('n-none', 'X')
      expect([reader.kind, a.ok, shape(a) === shape(b)]).toEqual([reader.kind, true, true])
      const bad = await getEntry(lib.home, 'internal/r-only-ext', reader)
      const missing = await getEntry(lib.home, 'internal/r-missing', reader)
      const same =
        JSON.stringify(bad).replace('r-only-ext', 'X') ===
        JSON.stringify(missing).replace('r-missing', 'X')
      expect([reader.kind, bad.ok, same]).toEqual([reader.kind, false, true])
    }
  })
})

// ---------- 磁盘：日志、索引、账本、中枢日志与提交说明里找不到 ----------

describe('磁盘上找不到', () => {
  test('角色经接口写一条外部调研后跑检索、建任务、巡检、受管区块：log.md、journal/、index.md、账本库（含 -wal）、中枢日志与提交说明里都没有标记', async () => {
    const rootsHere: string[] = []
    const home = await dataHome(rootsHere)
    const h = await startDataHub(home)
    try {
      // 有资格的角色经接口写（第 7 节）：fr 能读外部内容、开了写外部调研。
      writePrincipal(home, 'fr', {
        kind: 'automated',
        can: ['data_put', 'data_query', 'kb_research'],
        reads_external: true,
      })
      commitPrincipals(home)
      const written = await h.call('/v1/kb/research', ROLE_TOKENS.fr, {
        method: 'POST',
        body: researchInput(WS),
      })
      expect(written.status).toBe(200)
      const w = { data: written.body.data as { id: string } }
      // 有资格的角色检索标题与摘要里的标记能命中，kb_get 读到正文与出处（正向对照）。
      const hit = await h.call('/v1/kb/search', ROLE_TOKENS.fr, {
        method: 'POST',
        body: { query: MARKS[0], research: true },
      })
      const hit2 = await h.call('/v1/kb/search', ROLE_TOKENS.fr, {
        method: 'POST',
        body: { query: MARKS[1], research: true },
      })
      const got = await h.call('/v1/kb/get', ROLE_TOKENS.fr, {
        method: 'POST',
        body: { id: w.data.id },
      })
      expect([
        hit.text.includes(w.data.id),
        hit2.text.includes(w.data.id),
        got.text.includes(MARKS[2] as string) && got.text.includes(MARKS[3] as string),
      ]).toEqual([true, true, true])
      // 没资格的角色也检索一遍。
      await h.call('/v1/kb/search', ROLE_TOKENS.aa, {
        method: 'POST',
        body: { query: MARKS[0], research: true },
      })
      // 建一张任务、生成受管区块、跑巡检。
      const created = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: WS })
      expect(created.status).toBe(201)
      const targets = await loadSyncTargets(home)
      const blocks = targets.ok ? targets.data.map((t) => renderManagedBlock(t.input)) : []
      const previous = process.env.RAINDOWN_HOME
      process.env.RAINDOWN_HOME = home
      let patrol: string
      try {
        patrol = JSON.stringify(await runCli(['kb', 'validate', '--json'], commands))
      } finally {
        if (previous === undefined) delete process.env.RAINDOWN_HOME
        else process.env.RAINDOWN_HOME = previous
      }
      const paths = raindownPaths(home)
      const files: { path: string; text: string }[] = [
        { path: 'brain/log.md', text: readFileSync(join(paths.brain, 'log.md'), 'utf8') },
        { path: 'brain/index.md', text: readFileSync(join(paths.brain, 'index.md'), 'utf8') },
        { path: '中枢日志', text: h.logs.join('\n') },
        { path: '受管区块', text: blocks.join('\n') },
        { path: '巡检输出', text: patrol },
        {
          path: 'brain 提交说明',
          text: (await git(paths.brain, ['log', '--format=%B'])).stdout,
        },
      ]
      if (existsSync(paths.journal))
        for (const name of readdirSync(paths.journal))
          files.push({
            path: `brain/journal/${name}`,
            text: readFileSync(join(paths.journal, name), 'latin1'),
          })
      for (const suffix of ['', '-wal', '-shm']) {
        const p = `${paths.ledgerDb}${suffix}`
        if (existsSync(p))
          files.push({ path: `账本库${suffix}`, text: readFileSync(p).toString('utf8') })
      }
      expect(files.length).toBeGreaterThanOrEqual(7)
      expect(findMarks(files)).toEqual([])
      // 标识可以出现在日志与提交说明里（正向对照：确实写过）。
      expect(files[0]?.text.includes(w.data.id)).toBe(true)
    } finally {
      await h.stop()
      cleanRoots(rootsHere)
    }
  }, 60_000)

  test('守卫自身：放进标记的文件被报出，报错只有路径与编号', () => {
    const problems = findMarks([
      { path: 'brain/log.md', text: `x ${MARKS[1]} y` },
      { path: 'brain/index.md', text: 'clean' },
    ])
    expect(problems).toEqual(['在 brain/log.md 里找到标记 #2'])
    expect(problems.some((p) => MARKS.some((m) => p.includes(m)))).toBe(false)
  })
})

// ---------- 日报（8A.2） ----------

/**
 * 同一个知识库"有它／没有它"各算一份日报：没过期的外部调研让日报逐字节相同；过期的只让
 * `knowledge.counts.research_expired` 多 1（这个计数只给本人，所以不套用上面的逐字节比较），key 不变、不提醒。
 */
describe('日报里外部调研只出现计数', () => {
  const PLANNED = new Date(2026, 11, 22, 8, 30).getTime()
  const DATE = '2026-12-21'
  const RESEARCH = 'brain/research/xuanxue-saas/r-0123456789ab.md'
  const BROKEN_RESEARCH = 'brain/research/xuanxue-saas/r-ba9876543210.md'

  /** 运行时拼出的标记串：标题、摘要、正文、出处各一个。 */
  const marks = [1, 2, 3, 4].map((n) => ['RD', 'RESEARCH', 'DAILY', String(n)].join('-'))

  function writeDailyResearch(home: string, expiresOn: string): void {
    writeKbFile(
      home,
      RESEARCH.slice('brain/'.length),
      {
        title: `标题 ${marks[0]}`,
        summary: `摘要 ${marks[1]}`,
        workspace: 'ws/xuanxue-saas',
        sources: [`https://example.com/${marks[3]}`],
        written_by: 'user',
        written_at: '2026-12-01T00:00:00Z',
        expires_on: expiresOn,
      },
      `正文 ${marks[2]}\n`,
    )
    // 一条坏的外部调研：头部读不出来，同样只该是一个标识。
    writeText(join(home, BROKEN_RESEARCH), `---\ntitle: [${marks[0]}\n---\n${marks[2]}\n`)
  }

  async function commitAll(home: string): Promise<void> {
    const dir = join(home, 'brain')
    expect((await git(dir, ['add', '-A'])).code).toBe(0)
    const c = await git(dir, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'x',
    ])
    expect(c.code).toBe(0)
  }

  /** 一个知识库：一条断链、一条过期资源，外部调研按 `research` 给。算一份日报，带回能看到的全部输出。 */
  async function run(research: 'none' | 'fresh' | 'expired') {
    const e = await deliveryEnv()
    try {
      writeKbFile(
        e.home,
        'internal/hub.md',
        internalHeaderOf('note'),
        '见 [[internal/nope]]、[[internal/old]]\n',
      )
      writeKbFile(
        e.home,
        'internal/old.md',
        internalHeaderOf('resource', { verified_on: '2026-01-01' }),
      )
      if (research !== 'none')
        writeDailyResearch(e.home, research === 'fresh' ? '2027-12-31' : '2026-01-01')
      await commitAll(e.home)
      // 正向对照：标记串确实在知识库的文件里。
      const planted =
        research === 'none' ||
        marks.every((m) => readFileSync(join(e.home, RESEARCH), 'utf8').includes(m))
      const logs: string[] = []
      const reports = createDailyReports({
        ledger: e.store,
        clock: { now: () => PLANNED },
        home: e.home,
        logger: { warn: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? '')}`) },
      })
      expect(await reports.fire(PLANNED)).toBe(true)
      const report = e.store.dailyReport(DATE) as DailyReport
      const events = JSON.stringify(
        e.store.eventsAfter(0, undefined, 100_000).filter((x) => x.type === 'report.daily'),
      )
      const items = JSON.stringify(e.store.listInboxItems({ limit: 1000 }))
      const files = [e.ledgerPath, `${e.ledgerPath}-wal`]
        .filter((p) => existsSync(p))
        .map((p) => readFileSync(p).toString('latin1'))
      const utf8Marks = marks.map((m) => Buffer.from(m, 'utf8').toString('latin1'))
      const leaked = {
        events: marks.some((m) => events.includes(m)),
        items: marks.some((m) => items.includes(m)),
        text: marks.some((m) => renderDailyReport(report).includes(m)),
        logs: marks.some((m) => logs.join('\n').includes(m)),
        ledger: utf8Marks.some((m) => files.some((f) => f.includes(m))),
      }
      return { report, text: renderDailyReport(report), leaked, planted, logs }
    } finally {
      e.cleanup()
    }
  }

  const NO_LEAK = { events: false, items: false, text: false, ledger: false, logs: false }

  test('没过期的外部调研：有它与没有它的日报逐字节相同', async () => {
    const without = await run('none')
    const withIt = await run('fresh')
    expect(withIt.planted).toBe(true)
    expect(JSON.stringify(withIt.report)).toBe(JSON.stringify(without.report))
    expect(withIt.text).toBe(without.text)
    expect([withIt.leaked, without.leaked]).toEqual([NO_LEAK, NO_LEAK])
    // 两份都有知识一节，确实跑了巡检（断链与过期都在）。
    expect([
      without.report.knowledge?.counts.broken_link,
      without.report.knowledge?.counts.stale,
    ]).toEqual([1, 1])
  })

  test('过期的外部调研：只多一个 research_expired 计数，key、新问题、提醒都不变；四处标记都不出现', async () => {
    const without = await run('none')
    const expired = await run('expired')
    expect(expired.planted).toBe(true)
    expect(expired.report.knowledge?.counts.research_expired).toBe(1)
    const k = expired.report.knowledge as NonNullable<DailyReport['knowledge']>
    const normalized = {
      ...expired.report,
      knowledge: { ...k, counts: { ...k.counts, research_expired: 0 } },
    }
    expect(JSON.stringify(normalized)).toBe(JSON.stringify(without.report))
    expect(expired.leaked).toEqual(NO_LEAK)
    expect(expired.text).toContain('外部调研过了保质期 1 处')
  })
})

describe('网页知识页的正向对照（第 8B 节）', () => {
  test('本人的网页会话：有目标的库里外部调研列表列出它、条目页把正文放进外框并写明未核实；没目标的库里没有', async () => {
    const [withTarget, without] = libs.get('正常') as [Lib, Lib]
    const listA = await webCall(withTarget, 'user', '/ui/knowledge/research', WEB_SESSION)
    const listB = await webCall(without, 'user', '/ui/knowledge/research', WEB_SESSION)
    const entry = JSON.parse(
      await webCall(withTarget, 'user', `/ui/knowledge/entry/${TARGET_ID}`, WEB_SESSION),
    ) as { status: number; text: string }
    const box = /<section class="external-box"[\s\S]*?<\/section>/.exec(entry.text)?.[0] ?? ''
    expect([
      listA.includes(TARGET_ID),
      listB.includes(TARGET_ID),
      entry.status,
      box.includes(MARKS[2] as string),
      box.includes('未核实'),
    ]).toEqual([true, false, 200, true, true])
  })
})
