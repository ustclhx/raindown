import {
  type EndpointDef,
  type EndpointName,
  type PendingEndpointName,
  routeKey,
} from '@raindown/core'

/**
 * "接口 × 身份"守卫表的期望（add-role-claims 4.6；add-bot-access D3、D17）：纯数据，三处共用——
 * - 守卫测试 `role-visibility-guard.test.ts` 在真实中枢上逐格比对；
 * - `bun run schemas:gen` 用 `renderGuardTable` 重生成 `docs/hub-auth.md` 里的表（`schemas:check` 核对）；
 * - `scripts/docs-hub-auth.test.ts` 逐行解析文档里的表，再与这里逐格比对。
 *
 * 新接口加一行数据即可：在 `GUARD_TABLE` 里按八种调用方各写一格，再跑 `bun run schemas:gen`。
 * 还没挂载的接口（`PENDING_ENDPOINTS`）的期望写在 `PENDING_GUARD_TABLE`，挂载时整行挪进 `GUARD_TABLE`。
 * 这个文件不引用中枢运行时，只能放数据和纯函数。
 */

/** 八种调用方，也是表的列顺序（add-observations-and-triage D17 加了接入密钥）。 */
export const CALLERS = [
  'user',
  'downgraded',
  'bound',
  'node',
  'task',
  'role',
  'key',
  'none',
] as const
export type CallerName = (typeof CALLERS)[number]

/** 文档里的列名，与 `CALLERS` 一一对应。 */
export const CALLER_LABELS: Readonly<Record<CallerName, string>> = {
  user: '本人',
  downgraded: '降级',
  bound: '绑定',
  node: '节点',
  task: '派工',
  role: '角色',
  key: '接入密钥',
  none: '无令牌',
}

/** 一格：状态码，有机器码时加一个空格和机器码（取法见 `guard-harness.ts` 的 `cellOf`）。 */
export type Cell = string
export type GuardRow = Readonly<Record<CallerName, Cell>>

export const row = (...cells: Cell[]): GuardRow => {
  if (cells.length !== CALLERS.length) throw new Error(`一行要 ${CALLERS.length} 格`)
  return Object.fromEntries(CALLERS.map((c, i) => [c, cells[i] as Cell])) as GuardRow
}

// 列：本人、降级、绑定、节点、派工、角色、接入密钥、无令牌。
const F = '403 forbidden'
const SD = '403 scope_denied'
const UO = '403 user_only'
const U = '401 unauthorized'
const BAD = '400 invalid_arguments'

/**
 * 接口 × 身份表。`ENDPOINTS` 里每一项都要有一行（双向核对）；新加的接口随所在节加一行。
 * 带条件的格（tasks.md 表里已写明条件）：
 * - `events-get` 派工：读的是别的任务的事件，得 `not_found`；本任务的事件 200 见"正例"用例。
 * 只验到达业务处理的格（请求体不合法或目标不存在，记 `400`/`404`）：成功路径在"正例"用例或
 * `POSITIVE_ELSEWHERE` 指向的测试里；其余同类格的成功路径由各模块自己的测试覆盖。
 */
export const GUARD_TABLE: Readonly<Record<EndpointName, GuardRow>> = {
  'session-binding': row('200', '200', '200', SD, '200', '200', F, U),
  // 角色：看得到的交付任务用自己的领取上报成功（第 5 节）；看不到的见下面的成对对照。
  'tasks-report': row('200', UO, UO, SD, F, '200', F, U),
  'inbox-list': row('200', '200', '200', SD, F, F, F, U),
  'inbox-act': row(BAD, BAD, BAD, SD, F, F, F, U),
  'policy-check': row(BAD, SD, SD, BAD, F, F, F, U),
  health: row('200', '200', '200', '200', '200', '200', '200', '200'),
  'hub-status': row('200', '200', '200', SD, F, F, F, U),
  'hub-rebuild': row('200', UO, UO, SD, F, F, F, U),
  'hub-tokens-issue': row(BAD, UO, UO, SD, F, F, F, U),
  'hub-tokens-list': row('200', UO, UO, SD, F, F, F, U),
  'hub-tokens-revoke': row('404 not_found', UO, UO, SD, F, F, F, U),
  // 新建项目（add-workspace-create）：只给本人，本人那格真的建一个。
  'workspaces-create': row('201', UO, UO, SD, F, F, F, U),
  'roles-list': row('200', UO, UO, SD, F, F, F, U),
  'roles-show': row('200', UO, UO, SD, F, F, F, U),
  'roles-add': row(BAD, UO, UO, SD, F, F, F, U),
  'roles-edit': row(BAD, UO, UO, SD, F, F, F, U),
  'roles-remove': row('404 role_not_found', UO, UO, SD, F, F, F, U),
  // 平台进度（add-platform-progress D7）：只给本人。
  'bot-progress': row('200', UO, UO, SD, F, F, F, U),
  // bot 存档（add-bot-archive D8）：只给本人。
  'bots-list': row('200', UO, UO, SD, F, F, F, U),
  'bots-show': row('404 bot_not_found', UO, UO, SD, F, F, F, U),
  'bots-add': row(BAD, UO, UO, SD, F, F, F, U),
  'bots-edit': row(BAD, UO, UO, SD, F, F, F, U),
  'bots-lists-try': row(BAD, UO, UO, SD, F, F, F, U),
  'bots-remove': row('404 bot_not_found', UO, UO, SD, F, F, F, U),
  'bots-sync': row('404 bot_not_found', UO, UO, SD, F, F, F, U),
  'bots-versions': row('404 bot_not_found', UO, UO, SD, F, F, F, U),
  'bots-version-show': row('404 bot_not_found', UO, UO, SD, F, F, F, U),
  'bots-export': row(BAD, UO, UO, SD, F, F, F, U),
  'bots-restore-plan': row('404 bot_not_found', UO, UO, SD, F, F, F, U),
  'bots-restore': row(BAD, UO, UO, SD, F, F, F, U),
  'bots-check-answers': row('404 bot_not_found', UO, UO, SD, F, F, F, U),
  // 签发（第 9B 节）：只给本人；表里只验到"没有这个角色"，成功路径与真实签发的角色凭据见下面的用例。
  'role-credentials-issue': row('404 role_not_found', UO, UO, SD, F, F, F, U),
  'role-credentials-revoke': row('404 not_found', UO, UO, SD, F, F, F, U),
  // 试单（第 6 节）：只给本人；表里只验到"没有这个角色 / 这一轮"，成功路径见 POSITIVE_ELSEWHERE。
  'role-trials-create': row('404 role_not_found', UO, UO, SD, F, F, F, U),
  'role-trials-show': row('404 not_found', UO, UO, SD, F, F, F, U),
  // 试一次叫醒（add-bot-access D3、D12）：只给本人，本人那格是试发结果；被拒的格子不交给发送入口。
  'role-wake-test': row('200', UO, UO, SD, F, F, F, U),
  // 再探一次（第 3 节）：本人照登记的地址探一次（靶子不在，结果是连不上，接口照常 200 并写采样）。
  'sources-probe': row('200', UO, UO, SD, F, F, F, U),
  'ui-login-code': row('201', UO, UO, SD, F, F, F, U),
  'telegram-link-code': row('500 channel_unavailable', UO, UO, SD, F, F, F, U),
  'telegram-unlink': row('200', UO, UO, SD, F, F, F, U),
  'tasks-create': row(BAD, BAD, BAD, SD, F, F, F, U),
  // 角色 bot 开了建任务的能力（第 5 节）；没开能力时 403 forbidden 见 delivery-role-claim.test.ts。
  'delivery-tasks-create': row('201', UO, UO, SD, F, '201', F, U),
  'tasks-list': row('200', '200', '200', SD, F, '200', F, U),
  'tasks-show': row('200', '200', '200', SD, F, '200', F, U),
  'events-get': row('200', F, F, SD, '404 not_found', F, F, U),
  'kb-search': row(SD, SD, SD, SD, '200', '200', F, U),
  'kb-get': row(SD, SD, SD, SD, '404 not_found', '404 not_found', F, U),
  'kb-query': row(SD, SD, SD, SD, '400 invalid_filter', F, F, U),
  // 写外部调研（add-reviewed-knowledge 第 7 节）：本人写成功；守卫角色 bot 没开"写外部调研"（它开了建任务、
  // 又不能读外部内容，按 P10 也开不了）得 403 forbidden。开了能力的角色写成功、写到范围外与项目不存在同一回复
  // 见 SCOPED_CASES 指向的 kb-research-write.test.ts。
  'kb-research-write': row('200', F, F, SD, F, F, F, U),
  'tasks-cancel': row('200', UO, UO, SD, F, F, F, U),
  'tasks-unsubscribe': row(BAD, UO, UO, SD, F, F, F, U),
  'tasks-retry': row('200', UO, UO, SD, F, F, F, U),
  'tasks-reply': row('200', UO, UO, SD, F, F, F, U),
  // 角色：看得到的交付任务能领（第 5 节）。
  'tasks-claim': row('200', UO, UO, SD, F, '200', F, U),
  // 换手只给本人（第 5 节）：角色凭据默认拒绝。
  'tasks-handoff': row('200', UO, UO, SD, F, F, F, U),
  'tasks-accept': row('200', UO, UO, SD, F, F, F, U),
  // 中枢取证再查一次（第 3 节）：本人对等验收的取证任务再查，第 1 次在途时返回它。
  'task-evidence-recheck': row('200', UO, UO, SD, F, F, F, U),
  'tasks-return': row('200', UO, UO, SD, F, F, F, U),
  events: row('200', '200', '200', SD, F, F, F, U),
  'nodes-register': row('200', SD, SD, '200', F, F, F, U),
  'nodes-list': row('200', '200', '200', SD, F, F, F, U),
  'nodes-isolation-notice': row(BAD, SD, SD, BAD, F, F, F, U),
  'leases-acquire': row('200', SD, SD, '200', F, F, F, U),
  'leases-renew': row(BAD, SD, SD, BAD, F, F, F, U),
  'leases-complete': row(BAD, SD, SD, BAD, F, F, F, U),
  'leases-ack-reply': row(BAD, SD, SD, BAD, F, F, F, U),
  // MCP 网络入口（add-bot-access D3）：合法 tools/list 请求体、双 Accept。只接受角色凭据；
  // 角色那格另断言工具清单非空且正确、带回请求 id（role-visibility-guard.test.ts）。带 Origin 的一组另测。
  mcp: row(F, F, F, SD, F, '200', F, U),
  'mcp-stream': row(F, F, F, SD, F, '405 method_not_allowed', F, U),
  // 接入密钥只在路径与自己的数据源快照一致时 200，其他数据源 403、快照失配 401（另测）。
  'data-put': row('200', F, F, SD, F, '200', '200', U),
  'data-query': row('200', F, F, SD, F, '200', F, U),
  'sources-list': row('200', F, F, SD, F, '200', F, U),
  'sources-show': row('200', UO, UO, SD, F, F, F, U),
  'sources-add': row('201', UO, UO, SD, F, F, F, U),
  'sources-edit': row('200', UO, UO, SD, F, F, F, U),
  'sources-remove': row('200', UO, UO, SD, F, F, F, U),
  'source-keys-issue': row('201', UO, UO, SD, F, F, F, U),
  'source-keys-revoke': row('200', UO, UO, SD, F, F, F, U),
  // 建议（第 6 节）：只能由开了 task_propose 的角色提，本人也是 forbidden；角色只列、看自己提的（不带指纹）。
  // 批准与驳回只给本人：每格各由角色 bot 提一条新的，本人那格批准或驳回它。
  'suggestions-create': row(F, F, F, SD, F, '201', F, U),
  'suggestions-list': row('200', F, F, SD, F, '200', F, U),
  'suggestions-show': row('200', F, F, SD, F, '200', F, U),
  'suggestions-approve': row('200', UO, UO, SD, F, F, F, U),
  'suggestions-reject': row('200', UO, UO, SD, F, F, F, U),
  // 退回（add-knowledge-evolution D7）：只给本人；本人那格拿的是还没生效的建议，退回真正生效的见 kb-revert.test.ts。
  'suggestions-revert': row('409 conflict', UO, UO, SD, F, F, F, U),
  // 自动生效的开关（add-knowledge-evolution D5）：只给本人。
  'auto-apply-show': row('200', UO, UO, SD, F, F, F, U),
  'auto-apply-set': row('200', UO, UO, SD, F, F, F, U),
  // 日报（第 8 节）：只给本人，照现有同类接口 role-wake-test。
  'reports-daily': row('200', UO, UO, SD, F, F, F, U),
  // 成效（add-decision-outcomes 第 6 节）：只给本人，照日报。
  'outcomes-list': row('200', UO, UO, SD, F, F, F, U),
  'outcomes-show': row('200', UO, UO, SD, F, F, F, U),
}

/**
 * 还没挂载的接口的期望（add-observations-and-triage D17 的 17 个里剩下的）。"范围"格按挂载后的正例写；
 * 本人专用的几行照现有同类接口 `role-wake-test`。挂载某一行时整行挪进 `GUARD_TABLE`，
 * 同时把接口从 `PENDING_ENDPOINTS` 挪进 `ENDPOINTS`，再跑 `bun run schemas:gen`。
 */
export const PENDING_GUARD_TABLE: Readonly<Record<PendingEndpointName, GuardRow>> = {}

type RouteDefs = Readonly<Record<string, Pick<EndpointDef, 'method' | 'path'>>>

const PENDING_MOVE_HINT =
  '把它从 PENDING_ENDPOINTS 挪进 ENDPOINTS、把 PENDING_GUARD_TABLE 的同名行挪进 GUARD_TABLE，再运行 bun run schemas:gen'

/**
 * 预期表的双向守卫（数据部分）：预期表与正式表不重名、不同路由，预期表的守卫期望与接口一一对应。
 * 挂载部分（预期表里的路由不能挂上）在 `route-registry.test.ts` 按实际挂载判。
 */
export function pendingTableProblems(
  endpoints: RouteDefs,
  pending: RouteDefs,
  guard: Readonly<Record<string, GuardRow>>,
  pendingGuard: Readonly<Record<string, GuardRow>>,
): string[] {
  const problems: string[] = []
  const live = new Map(Object.entries(endpoints).map(([n, d]) => [routeKey(d.method, d.path), n]))
  for (const [name, def] of Object.entries(pending)) {
    if (Object.hasOwn(endpoints, name)) {
      problems.push(
        `接口 ${name} 同时在 ENDPOINTS 和 PENDING_ENDPOINTS：已经挂载的话，${PENDING_MOVE_HINT}；没挂载就从 ENDPOINTS 删掉`,
      )
      continue
    }
    const clash = live.get(routeKey(def.method, def.path))
    if (clash) {
      problems.push(
        `预期表里的接口 ${name}（${def.method} ${def.path}）和已有接口 ${clash} 是同一个路由：换一个路径`,
      )
    }
    if (!Object.hasOwn(pendingGuard, name)) {
      problems.push(
        `预期表里的接口 ${name} 没有守卫期望：在 PENDING_GUARD_TABLE 里给八种调用方各写一格`,
      )
    }
  }
  for (const name of Object.keys(pendingGuard)) {
    if (!Object.hasOwn(pending, name)) {
      problems.push(
        `PENDING_GUARD_TABLE 里的 ${name} 不在 PENDING_ENDPOINTS：挂载了就挪进 GUARD_TABLE，否则删掉这一行`,
      )
    }
    if (Object.hasOwn(guard, name)) {
      problems.push(
        `接口 ${name} 同时在 GUARD_TABLE 和 PENDING_GUARD_TABLE：只能留一处，${PENDING_MOVE_HINT}`,
      )
    }
  }
  return problems
}

/** 挂载守卫用：预期表里的路由已经挂上时的说明。 */
export const pendingMountedProblem = (name: string, def: Pick<EndpointDef, 'method' | 'path'>) =>
  `预期表里的接口 ${name}（${def.method} ${def.path}）已经挂载：${PENDING_MOVE_HINT}`

/** 文档表的列头。 */
export const GUARD_TABLE_HEADER = `| 接口 | ${CALLERS.map((c) => CALLER_LABELS[c]).join(' | ')} |`

/** 文档表的一行：接口名与路由，再接各列。 */
export const guardTableLine = (
  name: string,
  def: Pick<EndpointDef, 'method' | 'path'>,
  r: GuardRow,
) =>
  `| \`${name}\`<br>\`${def.method} ${def.path}\` | ${CALLERS.map((c) => `\`${r[c]}\``).join(' | ')} |`

/** 按 `endpoints` 的顺序生成文档里的整张表（列头、分隔行、每个接口一行）。没有期望的接口直接报错。 */
export function renderGuardTable(
  endpoints: Readonly<Record<string, Pick<EndpointDef, 'method' | 'path'>>>,
  table: Readonly<Record<string, GuardRow>> = GUARD_TABLE,
): string {
  const lines = [GUARD_TABLE_HEADER, `|${'---|'.repeat(CALLERS.length + 1)}`]
  for (const [name, def] of Object.entries(endpoints)) {
    const r = table[name]
    if (!r) throw new Error(`接口 ${name} 没有写进守卫表：在 GUARD_TABLE 里加一行`)
    lines.push(guardTableLine(name, def, r))
  }
  return lines.join('\n')
}
