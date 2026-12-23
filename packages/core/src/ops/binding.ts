import { CAPABILITY_TOOLS } from '../principals/types.ts'
import { fail, ok, type Result } from '../result.ts'
import { WS_REF_RE } from '../schema/common.ts'
import type { OpBinding, Operation, RoleBinding, WorkspaceBinding } from './operation.ts'

/**
 * MCP 会话绑定（add-m1-supervisor D6；tasks 4.1；knowledge-access "MCP 会话按 workspace 绑定"）。
 *
 * `raindown mcp --workspace <ws> --task <id>` 启动的会话：
 * - 写类操作只能作用于绑定的 workspace，否则 `workspace_mismatch`（各操作的 `bind` 负责）；
 * - `task_create_managed` 未写 `parent` 时自动以绑定的任务为 parent（MCP 填写，中枢不代填）；
 * - reply 唤醒（`replyOnly`）只放行只读操作与 `replyAllowed` 的操作，其余 `reply_only_wake`。
 *
 * 这里只是本地预检：经中枢的写由中枢按唤醒绑定 token 独立校验；本地执行的 `kb_journal`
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

/** reply 唤醒在本地拒绝的错误（与中枢同一错误码）。 */
export const replyOnlyWake = (name: string) =>
  fail(
    'failure',
    'reply_only_wake',
    `reply 唤醒只能调用 task_respond 与只读操作，不能调用 ${name}`,
    { tool: name },
  )

/** worker 只能访问只读知识、本任务详情与结构化上报。 */
export function taskBindingAllows(op: Pick<Operation<never, unknown>, 'name' | 'access'>): boolean {
  return ['raindown_report', 'task_show', 'event_get', 'kb_search', 'kb_get', 'kb_query'].includes(
    op.name,
  )
}

/**
 * 只属于角色会话的工具（add-observations-and-triage D1、D13）：开了对应能力的角色才列出，
 * 使用者自己的会话、主管会话、worker 会话都不列出。
 */
export const ROLE_ONLY_TOOLS = ['task_propose', 'kb_propose', 'kb_research'] as const

/**
 * 主管会话（绑定了项目、不是 worker 的会话）另外不列出的工具：数据源、采样与建议是使用者和开了能力的
 * 角色用的，主管提任务走 `supervisor_task_propose`（add-observations-and-triage D1）。
 */
export const SUPERVISOR_HIDDEN_TOOLS = [
  'source_list',
  'data_put',
  'data_query',
  'suggestion_list',
  'suggestion_show',
] as const

/**
 * 按会话种类筛工具（`raindown mcp` 的普通会话）：不绑定是使用者自己的会话；绑定了且是 worker
 * （`kind: task`）只给 `taskBindingAllows`；其余绑定（唤醒）是主管会话。角色会话另走 `roleSessionAllows`。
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
  return !(SUPERVISOR_HIDDEN_TOOLS as readonly string[]).includes(op.name)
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
    '列出你能进的项目里你看得到的交付任务，包括指给你、仍在进行的试单主任务。可传 workspace、status、mine、offset、limit；只看你能领的和你持有的任务时传 mine=true。默认每页 20 条，最多 50 条；还有更多时返回 has_more 和 next_offset',
  kb_search:
    '检索你能看的知识条目（按你能进的项目过滤）。角色读不到工作日志：即使传 includeJournal=true 也不会返回日志',
  // 能力对应工具的说明只写在能力表里一处（principals/types.ts 的 CAPABILITY_TOOLS）。
  task_create: CAPABILITY_TOOLS.task_create.description,
  task_propose: CAPABILITY_TOOLS.task_propose.description,
  kb_propose: CAPABILITY_TOOLS.kb_propose.description,
  kb_research: CAPABILITY_TOOLS.kb_research.description,
  data_put: CAPABILITY_TOOLS.data_put.description,
  data_query: CAPABILITY_TOOLS.data_query.description,
  task_show:
    '查看一张任务。不带 section 时返回一份不超过 8 KB 的任务说明（目标、领取、谁处理、置顶的提问与留言）；要读更多用 section：section=contract 读完整的目标、上下文和交付约定（交结果单前先读），section=history 分页读历史，首次不带游标，续页把上一页的 until_seq、next.seq、next.part 分别填到 until_seq、seq、part',
  raindown_report:
    '向中枢上报你领取的交付任务：都要写 id（任务编号）和 claim_id（领取时拿到的领取编号）。做完交结果单：status 写 ready，summary 写结论，fields 按 task_show section=contract 里交付约定的字段填写。有问题要问使用者：status 写 question，question 写问题，options 给 2–8 个选项，recommended 写你推荐的那个。卡住写 blocked（missing 写缺什么，tried 写试过什么），做不成写 failed（reason 写原因）。领取失效时按返回的说明处理，说请停手就停手',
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
  op: Pick<Operation<I, unknown>, 'name' | 'access' | 'replyAllowed' | 'bind'>,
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
  if (binding.replyOnly && !op.replyAllowed) return replyOnlyWake(op.name)
  return op.bind ? op.bind(input, binding) : ok(input)
}
