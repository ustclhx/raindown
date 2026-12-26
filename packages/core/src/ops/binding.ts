import { CAPABILITY_TOOLS } from '../principals/types.ts'
import { fail, ok, type Result } from '../result.ts'
import { WS_REF_RE } from '../schema/common.ts'
import type { OpBinding, Operation, RoleBinding, WorkspaceBinding } from './operation.ts'

/**
 * MCP 会话绑定（add-m1-supervisor D6；tasks 4.1；knowledge-access "MCP 会话按 workspace 绑定"）。
 *
 * `raindown mcp --workspace <ws> --task <id>` 启动的会话：
 * - 写类操作只能作用于绑定的 workspace，否则 `workspace_mismatch`（各操作的 `bind` 负责）；
 * - `task_create_managed` 未写 `parent` 时自动以绑定的任务为 parent（MCP 填写，中枢不代填）。
 *
 * 这里只是本地预检：经中枢的写由中枢独立校验；本地执行的 `kb_journal`
 * 只有这一层检查（D6 已接受的风险：写错 workspace 的 journal）。
 */

/** `ws/<id>` 或 `<id>` 统一为完整引用。 */
export const toWorkspaceRef = (value: string): string =>
  value.startsWith('ws/') ? value : `ws/${value}`

/** 校验并规范化绑定的 workspace；不合法时返回 undefined。 */
export function normalizeBindingWorkspace(value: string): string | undefined {
  const ref = toWorkspaceRef(value.trim())
  return WS_REF_RE.test(ref) ? ref : undefined
}

/** 写类操作的目标 workspace 是否与绑定一致；不一致时返回 `workspace_mismatch`。 */
export function checkBoundWorkspace(target: string, binding: WorkspaceBinding): Result<string> {
  const ref = toWorkspaceRef(target)
  if (ref === binding.workspace) return ok(ref)
  return fail('failure', 'workspace_mismatch', `本会话绑定 ${binding.workspace}，不能写 ${ref}`, {
    workspace: ref,
    bound: binding.workspace,
  })
}

/** worker 只能访问只读知识、本任务详情与结构化上报。 */
export function taskBindingAllows(op: Pick<Operation<never, unknown>, 'name' | 'access'>): boolean {
  return ['raindown_report', 'task_show', 'event_get', 'kb_search', 'kb_get', 'kb_query'].includes(
    op.name,
  )
}

/**
 * 只属于角色会话的工具（add-observations-and-triage D1、D13）：开了对应能力的角色才列出，
 * 使用者自己的会话、只绑定项目的会话、worker 会话都不列出。
 */
export const ROLE_ONLY_TOOLS = ['task_propose', 'kb_propose', 'kb_research'] as const

/**
 * 只绑定项目的会话（`--workspace`，不是 worker）另外不列出的工具：数据源、采样与建议是使用者和开了能力的
 * 角色用的（add-observations-and-triage D1）。
 */
export const WORKSPACE_HIDDEN_TOOLS = [
  'source_list',
  'data_put',
  'data_query',
  'suggestion_list',
  'suggestion_show',
] as const

/**
 * 按会话种类筛工具（`raindown mcp` 的普通会话）：不绑定是使用者自己的会话；绑定了且是 worker
 * （`kind: task`）只给 `taskBindingAllows`；其余绑定只绑定项目。角色会话另走 `roleSessionAllows`。
 */
export function sessionAllows(
  op: Pick<Operation<never, unknown>, 'name' | 'access'>,
  binding: WorkspaceBinding | undefined,
): boolean {
  if ((ROLE_ONLY_TOOLS as readonly string[]).includes(op.name)) return false
  if (binding?.kind === 'task') return taskBindingAllows(op)
  if (op.name === 'raindown_report') return false
  if (op.name === 'event_get') return binding?.task !== undefined
  if (binding === undefined) return true
  return !(WORKSPACE_HIDDEN_TOOLS as readonly string[]).includes(op.name)
}

/**
 * 角色会话（add-role-claims D7）能用的工具：白名单，按这个顺序列出。名单之外的操作不列出，
 * 按名调用是 `unknown_tool`。试单提示词（`principals/trial.ts`）里写的工具名要与这里一致。
 */
export const ROLE_SESSION_TOOLS = [
  'task_list',
  'task_claim',
  'task_show',
  'raindown_report',
  'kb_search',
  'kb_get',
] as const

/** 角色能力开关对应的工具：角色的 `can` 里有这一项时，会话多列出这个工具。 */
export const ROLE_CAPABILITY_TOOLS = {
  task_create: 'task_create',
  task_propose: 'task_propose',
  kb_propose: 'kb_propose',
  data_put: 'data_put',
  data_query: 'data_query',
  kb_research: 'kb_research',
} as const

/**
 * 角色会话里替换操作通用说明的工具说明（D7）：代码常量，不随角色配置变化，
 * 两个不同角色的会话列出的说明逐字节相同。
 */
export const ROLE_SESSION_SUMMARIES: Readonly<Record<string, string>> = {
  task_list:
    '列出你看得到的任务，含进行中的试单，缺省 20 条；mine=true 只列你能领的和你持有的。has_more 为真时把 next_offset 填到 offset 续读',
  task_claim:
    '领取一张任务，返回领取编号 claim.claim_id（上报都要带）和任务说明 brief；没放全的内容按 brief.more 去读',
  kb_search:
    '检索你能看的规范、内部知识和技能（不含工作日志），要全文再用 kb_get。结果答不上问题就是没有记录，如实说',
  // 能力对应工具的说明只写在能力表里一处（principals/types.ts 的 CAPABILITY_TOOLS）。
  task_create: CAPABILITY_TOOLS.task_create.description,
  task_propose: CAPABILITY_TOOLS.task_propose.description,
  kb_propose: CAPABILITY_TOOLS.kb_propose.description,
  kb_research: CAPABILITY_TOOLS.kb_research.description,
  data_put: CAPABILITY_TOOLS.data_put.description,
  data_query: CAPABILITY_TOOLS.data_query.description,
  task_show:
    '重读任务说明，例如提问得到回答之后。没放全的内容按说明里的 more 去读：section=contract 读完整的目标、上下文和交付约定；section=history 读历史，首页不带游标，续页把上一页的 until_seq、next.seq、next.part 填到 until_seq、seq、part',
  raindown_report:
    '上报你领取的任务，claim_id 填领取时拿到的，summary 写一句结论。status：ready 交结果单，fields 按说明里的交付约定填；question 问使用者，带 question、options、recommended（填推荐项的 label）；blocked 卡住，带 missing（缺什么）、tried（试过什么）；failed 做不成，带 reason。返回说请停手就停手',
}

/** 会话是不是角色会话：所有"按会话身份选择"的地方都只用这一处判断。 */
export const roleSessionOf = (binding: OpBinding | undefined): RoleBinding | undefined =>
  binding?.kind === 'role' ? binding : undefined

/** 角色会话里这个操作能不能用（白名单加能力开关对应的工具；能力是否真有由中枢每次判）。 */
export function roleSessionAllows(op: Pick<Operation<never, unknown>, 'name'>): boolean {
  return (
    (ROLE_SESSION_TOOLS as readonly string[]).includes(op.name) ||
    (Object.values(ROLE_CAPABILITY_TOOLS) as string[]).includes(op.name)
  )
}

/**
 * 角色会话会列出的工具名：先按 `ROLE_SESSION_TOOLS` 的顺序，再按能力加上开关对应的工具。
 * 会话列工具与生成接入配置（`renderAgentConfig` 的工具清单）都用这一份。
 */
export function roleSessionToolNames(can: readonly string[]): string[] {
  return [
    ...ROLE_SESSION_TOOLS,
    ...Object.entries(ROLE_CAPABILITY_TOOLS)
      .filter(([capability]) => can.includes(capability))
      .map(([, tool]) => tool),
  ]
}

/** 角色会话列出的操作（顺序同 `roleSessionToolNames`）。名单里的操作缺了是代码错误，直接抛出。 */
export function roleSessionOperations<T extends Pick<Operation<never, unknown>, 'name'>>(
  ops: readonly T[],
  can: readonly string[],
): T[] {
  return roleSessionToolNames(can).map((name) => {
    const op = ops.find((o) => o.name === name)
    if (!op) throw new Error(`角色会话的工具 ${name} 没有对应的操作`)
    return op
  })
}

/**
 * 角色会话实际列出的工具名与说明（顺序同 `roleSessionToolNames`）：说明先取角色专用的
 * `ROLE_SESSION_SUMMARIES`，没有的取操作的通用说明。MCP 角色会话列工具与网页向导的预览都用这一份。
 */
export function roleSessionToolDescriptions<
  T extends Pick<Operation<never, unknown>, 'name' | 'summary'>,
>(ops: readonly T[], can: readonly string[]): { op: T; name: string; description: string }[] {
  return roleSessionOperations(ops, can).map((op) => ({
    op,
    name: op.name,
    description: ROLE_SESSION_SUMMARIES[op.name] ?? op.summary,
  }))
}

/** 按会话绑定检查并改写操作输入；没有绑定时原样返回。 */
export function applyBinding<I>(
  op: Pick<Operation<I, unknown>, 'name' | 'access' | 'bind'>,
  input: I,
  binding: OpBinding | undefined,
): Result<I> {
  if (!binding) return ok(input)
  if (binding.kind === 'role') {
    return roleSessionAllows(op) ? ok(input) : fail('usage', 'unknown_tool', `未知工具：${op.name}`)
  }
  if (binding.kind === 'task') {
    if (!taskBindingAllows(op)) return fail('failure', 'forbidden', `任务绑定不能调用 ${op.name}`)
    if (op.name === 'task_show' || op.name === 'raindown_report') {
      const id = (input as { id?: string }).id
      if (id !== undefined && id !== binding.task)
        return fail('failure', 'forbidden', '任务绑定只能访问本任务')
    }
    return ok(input)
  }
  if (op.access === 'read') return ok(input)
  return op.bind ? op.bind(input, binding) : ok(input)
}
