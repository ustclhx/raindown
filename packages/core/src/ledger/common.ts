import { z } from 'zod'

/**
 * 任务账本、事件与节点协议共用的基础类型（add-m1-ledger-daemon 1.1）。
 * 这些定义导出为 `schemas/{tasks,events,protocol}/` 下的 JSON Schema，
 * 供其他语言（例如用 Rust 重写的节点）直接复用，因此命名与格式要保持稳定。
 */

/** 账本内对象标识（任务、节点、租约）的通用格式：字母数字开头，最长 128 个字符。 */
export const LEDGER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

export const taskId = z
  .string()
  .regex(LEDGER_ID_RE, '任务 id 只能包含字母、数字、`_`、`.`、`-`')
  .meta({ description: '任务 id，由中枢在创建时分配' })

export const nodeId = z
  .string()
  .regex(LEDGER_ID_RE, '节点 id 只能包含字母、数字、`_`、`.`、`-`')
  .meta({ description: '节点 id，节点首次启动时生成并保存在 state/node-id' })

export const leaseId = z
  .string()
  .regex(LEDGER_ID_RE, '租约 id 只能包含字母、数字、`_`、`.`、`-`')
  .meta({ description: '租约 id，由中枢在分配任务时生成' })

/** 与提案的 actor 格式一致：`user`、`agent:claude`、`node:<id>`、`hub`、`scheduler` 等。 */
export const ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,63}$/

export const actor = z
  .string()
  .regex(ACTOR_RE, '操作者标识格式不合法')
  .meta({ description: '操作者标识，例如 user、agent:claude、node:<id>、hub、scheduler' })

// 保留身份放在这里而不是 protocol.ts：角色模式要引用它们，协议又依赖合同与事件，放在协议里会循环依赖。
/**
 * 保留身份（比较时不区分大小写）：`user` 只属于 `state/hub.token`；`hub`、`scheduler`、`policy`
 * 是中枢内部写事件用的身份，`unknown` 是历史上缺省的占位。`node:*` 只由中枢在节点注册流程中设置，
 * 或由签发给 `node:<id>` 的绑定 token 使用。
 */
export const RESERVED_ACTORS = ['user', 'hub', 'scheduler', 'policy', 'unknown'] as const

/**
 * 只由中枢按租约签发唤醒绑定 token 认定的身份（add-m1-supervisor D6）：`supervisor`（不区分大小写）。
 * 它仍是合法的角色名与 `raindown mcp --actor`（本机第一道防线不变），但在中枢 HTTP 鉴权中
 * user token 不能用 `X-Raindown-Actor` 降级声明它，也不能签发为绑定 token。
 */
export const HUB_ISSUED_ACTORS = ['supervisor'] as const

/** ISO 8601 时间（带时区偏移，账本内统一写 UTC 的 `Z`）。 */
export const timestamp = z.iso
  .datetime({ offset: true })
  .meta({ description: 'ISO 8601 时间，例如 2026-10-24T08:00:00.000Z' })

/** 执行器类型，例如 `fake`、`codex-orca`、`claude-sdk`、`codex-exec`。 */
export const EXECUTOR_TYPE_RE = /^[a-z][a-z0-9-]{0,63}$/

export const executorType = z
  .string()
  .regex(EXECUTOR_TYPE_RE, '执行器类型只能包含小写字母、数字和连字符')
  .meta({ description: '执行器类型，例如 fake、codex-orca、claude-sdk、codex-exec' })

/**
 * 节点能力：`<名称>` 或 `<名称>:<值>`，例如 `browser`、`executor:codex-orca`、
 * `repo:/Users/hxlee/workspace/product-res`。匹配时按整串精确比较。
 */
export const CAPABILITY_RE = /^[a-z][a-z0-9_-]*(:.+)?$/

export const capability = z
  .string()
  .max(512)
  .regex(CAPABILITY_RE, '能力应形如 <名称> 或 <名称>:<值>，名称为小写字母开头')
  .meta({ description: '节点能力，例如 browser、executor:fake、repo:/path/to/repo' })

/** 执行器自动贡献、任务按执行器隐含要求的能力。 */
export const executorCapability = (executor: string): string => `executor:${executor}`

/** 任务状态（task-ledger spec）。定义在这里，task.ts 与 delivery.ts 都从这里引用，避免循环引用。 */
export const TASK_STATUSES = [
  'queued',
  'running',
  'verifying',
  'done',
  'failed',
  'blocked',
  'cancelled',
] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
export const taskStatus = z.enum(TASK_STATUSES).meta({ description: '任务状态' })

// ---------------------------------------------------------------------------
// 接口路径模板（add-role-claims D4）：中枢鉴权、HubClient 与守卫测试共用，支持任意个 `:参数`。
// ---------------------------------------------------------------------------

/** 路径模板中的参数，例如 `/v1/roles/:id/trials/:run` 里的 `:id`、`:run`。 */
const PATH_PARAM_RE = /:([A-Za-z_][A-Za-z0-9_]*)/g

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 模板里的参数名，按出现顺序。 */
export function pathParamNames(template: string): string[] {
  return [...template.matchAll(PATH_PARAM_RE)].map((m) => m[1] as string)
}

/**
 * 统一参数名后的模板，用来比较"是不是同一个路由"：`/v1/tasks/:id` 与 `/v1/tasks/:task` 相同。
 * 比较时连同方法一起用 `routeKey`。
 */
export function normalizeRouteTemplate(template: string): string {
  return template.replace(PATH_PARAM_RE, ':')
}

/** 方法加统一参数名后的模板，例如 `GET /v1/tasks/:`。 */
export function routeKey(method: string, template: string): string {
  return `${method.toUpperCase()} ${normalizeRouteTemplate(template)}`
}

/** 按模板填入参数，参数值做 URL 编码；模板里的参数缺值时抛错（调用方写错了接口）。 */
export function fillPath(template: string, params: Readonly<Record<string, string>> = {}): string {
  return template.replace(PATH_PARAM_RE, (_, name: string) => {
    const value = Object.hasOwn(params, name) ? params[name] : undefined
    if (value === undefined) throw new Error(`路径 ${template} 缺少参数 ${name}`)
    return encodeURIComponent(value)
  })
}

/**
 * 路径与模板的匹配结果：不匹配为 null；匹配但某个参数的百分号编码不合法为 `{ ok: false }`；
 * 否则 `params` 是解码后的参数值。每个参数匹配一段（不含 `/`），与 Hono 的缺省规则一致。
 */
export type PathMatch = { ok: true; params: Record<string, string> } | { ok: false }

const patternCache = new Map<string, { re: RegExp; names: string[] }>()

function pathPattern(template: string): { re: RegExp; names: string[] } {
  let hit = patternCache.get(template)
  if (!hit) {
    const names = pathParamNames(template)
    const source = template
      .split(PATH_PARAM_RE)
      .map((part, i) => (i % 2 === 1 ? '([^/]+)' : escapeRegExp(part)))
      .join('')
    hit = { re: new RegExp(`^${source}$`), names }
    patternCache.set(template, hit)
  }
  return hit
}

export function matchPath(template: string, path: string): PathMatch | null {
  const { re, names } = pathPattern(template)
  const m = re.exec(path)
  if (!m) return null
  const params: Record<string, string> = {}
  for (const [i, name] of names.entries()) {
    try {
      params[name] = decodeURIComponent(m[i + 1] as string)
    } catch {
      return { ok: false }
    }
  }
  return { ok: true, params }
}
