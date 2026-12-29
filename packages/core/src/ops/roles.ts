import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { z } from 'zod'
import { describeRule, RULE_FIXED_LIMITS } from '../automation/describe.ts'
import { HubClient } from '../daemon/client.ts'
import { loadHubConfig, resolveHubUrl } from '../daemon/config.ts'
import type {
  AffectedGroup,
  AffectedTasksView,
  PrincipalView,
  RoleCredentialView,
  RoleSummaryView,
  RoleWakeTestData,
  RoleWakeView,
  ShowRoleTrialData,
  TrialCapability,
  TrialWakeView,
} from '../ledger/protocol.ts'
import { hubTokenId } from '../ledger/protocol.ts'
import { LOCAL_COMMAND_ARGS_MAX } from '../local-command/limits.ts'
import {
  type AgentConfig,
  type AgentTool,
  agentConfigText,
  NETWORK_AGENT_TOOLS,
  NETWORK_ENTRY_PATH,
  type NetworkAgentTool,
  renderAgentConfig,
} from '../principals/agent-config.ts'
import {
  MAX_ACTIVE_DEFAULT,
  MAX_ACTIVE_MAX,
  PICKUP_MINUTES_MAX,
  PICKUP_MINUTES_MIN,
  PRINCIPAL_CAPABILITIES_DESCRIPTION,
  PRINCIPAL_MODEL_MAX,
  quotedCapability,
  WAKE_HEADERS_MAX,
  wakeSecretPath,
} from '../principals/types.ts'
import {
  WAKE_TEST_CLI_TIMEOUT_MS,
  type WakeCleared,
  type WakeEditInput,
} from '../principals/wake.ts'
import {
  isChatTrigger,
  isRunTrigger,
  type WakeRecentRecord,
  wakeAddressProblem,
} from '../principals/wake-result.ts'
import { withWakeSecrets } from '../principals/wake-secret.ts'
import { fail, ok, type Result } from '../result.ts'
import { problemsText } from '../validation-issue.ts'
import { roleSessionToolNames } from './binding.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * 角色管理（add-role-claims D16）：列出、查看、新建、修改、删除角色，签发、撤销角色凭据，生成接入配置，
 * 跑试单、看试单结果。
 * "角色"是能领任务的身份（`config/principals/`）。
 * 都只给使用者本人：MCP 不列出，命令行在 `run` 开头 `requireUser`，接口在定义上 `userOnly: true`。
 * 标识与各字段的取值由中枢逐字段核对（`invalid_role`），这里只核对类型。
 */

const client = (ctx: OpContext) => new HubClient(ctx)

const KIND_LABEL: Record<string, string> = {
  human: '人带着的 agent（代你交）',
  automated: '自动化',
}
const kindLabel = (kind: string) => KIND_LABEL[kind] ?? kind

const GROUP_LABEL: Record<AffectedGroup, string> = {
  running: '进行中',
  blocked: '等回答或其他卡住',
  verifying: '已交结果，正在检查或等你签收',
  expired: '已到期，等你安排',
  assigned: '指给它的待领',
}

/** 受影响的任务：按组列出（空组不出现），写明能怎么处理。 */
/** 删除角色时没删掉的凭据文件。 */
export function describeFilesLeft(paths: readonly string[]): string {
  if (paths.length === 0) return ''
  return [
    '凭据已全部撤销。以下凭据文件没能删除，请手动删除它们。',
    ...paths.map((p) => `  ${p}`),
  ].join('\n')
}

export function describeAffected(affected: AffectedTasksView): string {
  if (affected.length === 0) return ''
  return [
    '它手里还有这些任务，中枢没有自动放回或改派，需要你处理：',
    ...affected.flatMap((g) => [
      `${GROUP_LABEL[g.group]}（${g.actions.includes('change_assignee') ? '可以改派' : '可以接管或转给别的角色'}）：`,
      ...g.tasks.map((t) => `  ${t.id} ${t.goal}${t.due_at ? `（截止 ${t.due_at}）` : ''}`),
    ]),
  ].join('\n')
}

function describeRole(role: PrincipalView): string {
  return [
    `${role.name}（${role.id}）`,
    `类别：${kindLabel(role.kind)}`,
    `项目：${role.workspaces.join('、')}`,
    `另开的能力：${role.can.length > 0 ? role.can.join('、') : '无'}`,
    ...(role.reads_external
      ? [`能读外部内容：是（只能领只读任务，不能开${quotedCapability('task_create')}）`]
      : []),
    `领取时长：${role.claim_minutes} 分钟`,
    `同时最多做：${role.max_active ?? MAX_ACTIVE_DEFAULT} 张`,
    ...(role.model === undefined ? [] : [`用的模型：${role.model}`]),
    ...(role.automation && role.automation.length > 0
      ? [
          `自动化规则（${RULE_FIXED_LIMITS}）`,
          ...role.automation.map((r) => `  ${describeRule(r)}`),
        ]
      : []),
  ].join('\n')
}

/** 开着建任务、又不是哪个项目的总入口：用不上，可以关掉。 */
export const UNUSED_TASK_CREATE = `它不是任何项目的总入口，${quotedCapability('task_create')}用不上，可以关掉`

/** 是哪几个项目的总入口；和它没关系时为空。 */
function describeEntry(role: PrincipalView, entry_of: string[]): string {
  if (entry_of.length > 0) return `总入口：${entry_of.join('、')}`
  return role.can.includes('task_create') ? UNUSED_TASK_CREATE : ''
}

/** 叫醒方式的一段文字（只给本人看）：调用哪个地址、带不带鉴权、另带的请求头和正文，或执行哪条命令；等多久转给你。 */
export function describeWake(wake: RoleWakeView | null): string {
  if (wake === null) return '通知方式：自己来（中枢不通知它，它自己按时来领）'
  const target =
    'url' in wake
      ? `${wakeSecretPath(wake.url) === null ? `调用地址 ${wake.url}` : `调用密钥库 ${wake.url} 里存的网址`}（${wake.authorization ? `鉴权 ${wake.authorization}` : '不带鉴权'}）`
      : `运行本机命令 ${JSON.stringify(wake.command)}`
  const extras =
    'url' in wake
      ? [
          ...Object.entries(wake.headers ?? {}).map(
            ([name, value]) => `  请求头 ${name}：${value}`,
          ),
          ...(wake.body === undefined ? [] : [`  正文样板：${wake.body}`]),
        ]
      : []
  return [
    `通知方式：有活时${target}；有活后 ${wake.pickup_minutes} 分钟没来就转给你（手上满着的时间不算）`,
    ...extras,
  ].join('\n')
}

/** 换掉地址时一起清掉的请求头和正文样板，提醒重填（add-bot-connect D15）。 */
function describeCleared(cleared: WakeCleared | undefined): string {
  if (cleared === undefined) return ''
  const what = [
    ...(cleared.headers.length > 0 ? [`请求头 ${cleared.headers.join('、')}`] : []),
    ...(cleared.body ? ['正文样板'] : []),
  ].join('和')
  return `原来的${what}不会带到新的设置里，已经清掉。新地址还需要的话请重新填：--wake-header、--wake-header-file、--wake-body`
}

const WAKE_TRIGGER_LABEL: Record<WakeRecentRecord['trigger'], string> = {
  auto: '有活时自动发',
  test: '试一次',
}

const triggerWhat = (t: WakeRecentRecord['triggers'][number]) =>
  isChatTrigger(t) ? '对话' : isRunTrigger(t) ? '运行' : '任务'
/** 触发它的几件事：全是任务时只写一次"任务"，混着别的逐个写明。 */
const triggersText = (triggers: WakeRecentRecord['triggers']) =>
  triggers.some((t) => triggerWhat(t) !== '任务')
    ? triggers.map((t) => `${triggerWhat(t)} ${t.task_id}`).join('、')
    : `任务 ${triggers.map((t) => t.task_id).join('、')}`

const recentWakeLine = (r: WakeRecentRecord) =>
  [
    `  ${r.started_at}`,
    WAKE_TRIGGER_LABEL[r.trigger],
    r.method === 'url' ? '调用地址' : '执行命令',
    r.result === null ? '还在进行' : `结果 ${r.result}`,
    r.duration_ms === null ? '' : `用时 ${r.duration_ms} 毫秒`,
    r.triggers.length > 0
      ? `${triggersText(r.triggers)}${r.more_triggers > 0 ? ` 等另外 ${r.more_triggers} 个` : ''}`
      : '',
  ]
    .filter(Boolean)
    .join('  ')

const summaryLine = (r: RoleSummaryView) =>
  r.role
    ? `${r.id}  ${r.role.name}  ${kindLabel(r.role.kind)}  项目 ${r.role.workspaces.join('、')}  有效凭据 ${r.active_credentials}${r.last_used_at ? `  最近使用 ${r.last_used_at}` : ''}`
    : `${r.id}  文件有问题：${problemsText(r.problems)}`

const credentialLine = (c: RoleCredentialView) =>
  [
    `  ${c.id}  ${c.delegate ? '代交凭据' : '角色凭据'}`,
    c.revoked_at ? `已撤销 ${c.revoked_at}` : '有效',
    `签发 ${c.issued_at}`,
    c.last_used_at ? `最近使用 ${c.last_used_at}` : '从未使用',
    // 登录签发的没有文件，靠备注认是哪个工具登录的。
    c.note ?? '',
    c.file ? `文件 ${c.file}` : '',
  ]
    .filter(Boolean)
    .join('  ')

const roleId = z.string().min(1).max(200).meta({ description: '角色标识' })
const fields = {
  name: z.string().max(200).meta({ description: '显示名，1–40 字' }),
  kind: z.string().max(40).meta({ description: 'human（人带着的 agent）或 automated（自动化）' }),
  workspace: z
    .array(z.string().max(200))
    .min(1)
    .max(200)
    .meta({ description: '能进的项目（ws/<id>），可以写多次' }),
  can: z.array(z.string().max(40)).max(10).meta({
    description: PRINCIPAL_CAPABILITIES_DESCRIPTION,
  }),
  claim_minutes: z.number().meta({ description: '领取时长（分钟），5–10080，缺省 120' }),
  max_active: z.number().meta({
    description: `同时最多做几张，1–${MAX_ACTIVE_MAX}，缺省 ${MAX_ACTIVE_DEFAULT}；提问、卡住、等签收和等它来取的不算`,
  }),
  model: z
    .string()
    .max(200)
    .meta({
      description: `用的是什么模型，1–${PRINCIPAL_MODEL_MAX} 字；只用来核对工作流里要求的不同模型`,
    }),
}

/**
 * 叫醒选项（add-bot-access D16）：按名字显式定义，命令行生成 `--wake-url=`、`--wake-auth=`、`--wake-no-auth`、
 * `--wake-header=`、`--wake-header-file=`（可写多次）、`--wake-headers-clear`、`--wake-body=`、
 * `--wake-command=`、`--wake-arg=`（可写多次）、`--wake-self`、`--pickup-minutes`。
 * 组装成角色文件格式由中枢用 `applyWakeEdit` 完成，这里不另写规则。
 */
const wakeOptions = {
  wake_url: z.string().max(4096).optional().meta({
    description:
      '有活时调用的地址。网址本身就能通知到它时，先把整条网址存进密钥库，再写 --wake-url=secret://<路径>，不用写鉴权；普通地址写成 --wake-url=<地址>，必须同时写 --wake-auth=secret://<路径> 或 --wake-no-auth',
  }),
  wake_auth: z.string().max(4096).optional().meta({
    description:
      '调用地址时带的鉴权引用，写成 --wake-auth=secret://<路径>（先用 raindown secrets set 存好密钥）',
  }),
  wake_no_auth: z.boolean().optional().meta({ description: '调用地址时不带鉴权' }),
  wake_header: z
    .array(z.string().max(8192))
    .max(64)
    .optional()
    .meta({
      description: `通知另带的一个请求头，写成 --wake-header=<名字>=<值>，可以写多次，最多 ${WAKE_HEADERS_MAX} 个；放密钥的值写成 secret://<路径>，或改用 --wake-header-file。写了就整组替换原来的请求头`,
    }),
  wake_header_file: z.array(z.string().max(8192)).max(64).optional().meta({
    description:
      '值是密钥的请求头，写成 --wake-header-file=<名字>=<文件>，文件写 - 表示从标准输入读（只能有一个）；值存进密钥库的新位置，角色文件只写位置。和 --wake-header 合起来整组替换',
  }),
  wake_headers_clear: z
    .boolean()
    .optional()
    .meta({ description: '清除通知另带的全部请求头（不能和另外两个请求头选项一起用）' }),
  wake_body: z.string().max(8192).optional().meta({
    description:
      '通知的正文样板（JSON），字符串值里可以写 {{role}}、{{text}}、{{id}}，写成 --wake-body=<JSON>；写空的 --wake-body= 改回只发三个字段',
  }),
  wake_command: z.string().max(4096).optional().meta({
    description: '有活时执行这个本机程序，写成 --wake-command=<绝对路径>',
  }),
  wake_arg: z
    .array(z.string().max(4096))
    .max(64)
    .optional()
    .meta({
      description: `命令的一个参数，写成 --wake-arg=<参数>（等号不能省），可以写多次，最多 ${LOCAL_COMMAND_ARGS_MAX} 个`,
    }),
  wake_self: z
    .boolean()
    .optional()
    .meta({ description: '改成自己来：不再通知它（不能和其他通知选项一起写）' }),
  pickup_minutes: z
    .number({
      error: `等待时间请填 ${PICKUP_MINUTES_MIN} 到 ${PICKUP_MINUTES_MAX} 的整数，单位为分钟`,
    })
    .optional()
    .meta({
      description: `有活后多久没来领、没来取就转给你（分钟，手上满着的时间不算），${PICKUP_MINUTES_MIN}–${PICKUP_MINUTES_MAX}，缺省 15；只写它时保留原来的通知目标`,
    }),
}

/**
 * 自动化规则文件（add-observations-and-triage D9）：`--automation-file <yaml>` 整组替换、`--automation-clear` 清除。
 * 文件里写一组规则（YAML 列表），也可以照抄角色文件写成 `automation:` 下面一组；命令行只读文件、按 YAML 解析，
 * 规则本身由中枢逐条核对（`invalid_role`）。
 */
const automationOptions = {
  automation_file: z.string().min(1).max(4096).optional().meta({
    description:
      '自动化规则文件（YAML）：写一组规则，整组替换这个角色现有的规则；只有自动化类别的角色能写，最多 8 条',
  }),
}

/** 读规则文件：返回要交给中枢的规则数组；文件读不了或不是一组规则时返回用法错误。 */
async function readAutomationFile(path: string) {
  const abs = isAbsolute(path) ? path : resolve(path)
  let text: string
  try {
    text = await readFile(abs, 'utf8')
  } catch {
    return fail('usage', 'invalid_arguments', `读不了规则文件 ${path}：请确认文件存在`)
  }
  let value: unknown
  try {
    value = parse(text, { maxAliasCount: 0 })
  } catch {
    return fail('usage', 'invalid_arguments', `规则文件 ${path} 不是合法的 YAML`)
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === 'automation')
      value = (value as { automation: unknown }).automation
  }
  if (!Array.isArray(value)) {
    return fail(
      'usage',
      'invalid_arguments',
      `规则文件 ${path} 要写一组规则（YAML 列表，每条以 "- id:" 开头），或者写成 automation: 下面一组`,
    )
  }
  return ok(value as unknown[])
}

/** 命令行另有的三个请求头选项：在这里换成接口的 `wake_headers`。 */
interface WakeHeaderOptions {
  wake_header?: string[] | undefined
  wake_header_file?: string[] | undefined
  wake_headers_clear?: boolean | undefined
}
type WakeCliInput = Omit<WakeEditInput, 'wake_headers'> & WakeHeaderOptions

/** 从文件或标准输入读一个密钥，去掉末尾换行；说明里不带内容。 */
async function readSecretSource(source: string): Promise<Result<string>> {
  try {
    if (source === '-') {
      if (process.stdin.isTTY) {
        return fail('usage', 'invalid_arguments', '从标准输入读密钥时，请用管道把它传进来')
      }
      const chunks: Buffer[] = []
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
      return ok(
        Buffer.concat(chunks)
          .toString('utf8')
          .replace(/[\r\n]+$/, ''),
      )
    }
    const abs = isAbsolute(source) ? source : resolve(source)
    return ok((await readFile(abs, 'utf8')).replace(/[\r\n]+$/, ''))
  } catch {
    return fail('usage', 'invalid_arguments', '读不了请求头的密钥文件：请确认文件存在')
  }
}

/**
 * 请求头选项换成接口的 `wake_headers`；都没写返回 undefined（保持不变）。密钥只读出来放在 `secrets`，
 * 由 `wakeRequest` 存进密钥库、再把位置填回 `entries` 的最后几项。
 * 说明里只说第几个，不带写的内容：填错位置的密钥可能正好写在里面。
 */
async function wakeHeadersOf(
  o: WakeHeaderOptions,
): Promise<Result<{ entries: [name: string, value: string][]; secrets: string[] } | undefined>> {
  const usage = (message: string) => fail('usage', 'invalid_arguments', message)
  const plain = o.wake_header ?? []
  const files = o.wake_header_file ?? []
  if (o.wake_headers_clear) {
    return plain.length + files.length > 0
      ? usage('--wake-headers-clear 不能和 --wake-header、--wake-header-file 一起用')
      : ok({ entries: [], secrets: [] })
  }
  if (plain.length + files.length === 0) return ok(undefined)
  const entries: [name: string, value: string][] = []
  for (const [option, list] of [
    ['--wake-header', plain],
    ['--wake-header-file', files],
  ] as const) {
    for (const [i, text] of list.entries()) {
      const at = text.indexOf('=')
      if (at <= 0)
        return usage(`第 ${i + 1} 个 ${option} 要写成 <名字>=<${list === plain ? '值' : '文件'}>`)
      entries.push([text.slice(0, at), text.slice(at + 1)])
    }
  }
  const names = entries.map(([name]) => name.toLowerCase())
  if (new Set(names).size !== names.length) return usage('请求头有重名的（不分大小写），请只写一个')
  if (files.filter((text) => text.endsWith('=-')).length > 1) {
    return usage('只能有一个 --wake-header-file 从标准输入读')
  }
  const values: string[] = []
  for (const [, source] of entries.slice(plain.length)) {
    const read = await readSecretSource(source)
    if (!read.ok) return read
    values.push(read.data)
  }
  return ok({ entries, secrets: values })
}

/**
 * 操作输入里的叫醒选项换成接口的写法，再交给 `save`；没写的不带。密钥先存进密钥库的新位置，角色没保存成就删掉
 * （见 `withWakeSecrets`），所以存之前先确认中枢开着。
 */
async function wakeRequest<I extends WakeCliInput, T>(
  ctx: OpContext,
  role: string,
  { wake_header, wake_header_file, wake_headers_clear, ...rest }: I,
  save: (
    request: Omit<I, keyof WakeHeaderOptions> & Pick<WakeEditInput, 'wake_headers'>,
  ) => Promise<Result<T>>,
): Promise<Result<T>> {
  const read = await wakeHeadersOf({ wake_header, wake_header_file, wake_headers_clear })
  if (!read.ok) return read
  const { entries, secrets } = read.data ?? { entries: [], secrets: [] }
  if (secrets.length > 0) {
    const up = await client(ctx).health()
    if (!up.ok) return up
  }
  return withWakeSecrets(ctx.home, role, secrets, (refs) => {
    const plain = entries.length - refs.length
    const headers =
      read.data &&
      Object.fromEntries(entries.map(([name, value], i) => [name, refs[i - plain] ?? value]))
    return save(
      Object.fromEntries(
        Object.entries({ ...rest, wake_headers: headers }).filter(([, v]) => v !== undefined),
      ) as Omit<I, keyof WakeHeaderOptions> & Pick<WakeEditInput, 'wake_headers'>,
    )
  })
}

export const roleListOp = defineOperation({
  name: 'role_list',
  cli: 'role list',
  summary: '列出全部角色（能领任务的身份）：名字、类别、项目、有效凭据数（只限使用者本人）',
  input: z.strictObject({}),
  access: 'read',
  userOnly: true,
  run: async (_input: Record<string, never>, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('roles-list')
  },
  human: ({ roles }) =>
    roles.length === 0
      ? '还没有角色。用 raindown role add 新建一个。'
      : roles.map(summaryLine).join('\n'),
})

export const roleShowOp = defineOperation({
  name: 'role_show',
  cli: 'role show',
  summary: '查看一个角色的设置和它的全部凭据（只限使用者本人；不显示凭据明文）',
  input: z.strictObject({ id: roleId }),
  positional: ['id'],
  access: 'read',
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('roles-show', undefined, { id: input.id })
  },
  human: ({ role, credentials, wake, recent_wakes, entry_of }) =>
    [
      role.role ? describeRole(role.role) : summaryLine(role),
      role.role ? describeEntry(role.role, entry_of) : '',
      role.role ? describeWake(wake) : '',
      wakeAddressProblem(recent_wakes) ?? '',
      `凭据（有效 ${role.active_credentials} 份）：`,
      ...(credentials.length > 0 ? credentials.map(credentialLine) : ['  还没有签发过凭据']),
      ...(recent_wakes.length > 0
        ? ['最近的通知（中枢重启后清空）：', ...recent_wakes.map(recentWakeLine)]
        : []),
    ]
      .filter(Boolean)
      .join('\n'),
})

export const roleAddOp = defineOperation({
  name: 'role_add',
  cli: 'role add',
  summary:
    '新建一个角色（能领任务的身份），写进 config/principals/<标识>.yaml 并提交（只限使用者本人）',
  input: z.strictObject({
    id: roleId,
    name: fields.name,
    kind: fields.kind,
    workspace: fields.workspace,
    can: fields.can.optional(),
    claim_minutes: fields.claim_minutes.optional(),
    max_active: fields.max_active.optional(),
    model: fields.model.optional(),
    reads_external: z
      .boolean()
      .optional()
      .meta({
        description: `这个角色能读外部内容（外部数据源、外部来的文字）：只能在新建时选，之后不能改；它不能开${quotedCapability('task_create')}，只能领只读任务`,
      }),
    ...automationOptions,
    ...wakeOptions,
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: {
      id: string
      name: string
      kind: string
      workspace: string[]
      can?: string[]
      claim_minutes?: number
      max_active?: number
      model?: string
      reads_external?: boolean
      automation_file?: string
    } & WakeCliInput,
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { workspace, automation_file, ...rest } = input
    const automation =
      automation_file === undefined ? null : await readAutomationFile(automation_file)
    if (automation && !automation.ok) return automation
    return wakeRequest(ctx, input.id, rest, (request) =>
      client(ctx).request('roles-add', {
        ...request,
        workspaces: workspace,
        ...(automation ? { automation: automation.data } : {}),
      }),
    )
  },
  human: ({ role, wake }) => `已建好角色：${describeRole(role)}\n${describeWake(wake)}`,
})

export const roleEditOp = defineOperation({
  name: 'role_edit',
  cli: 'role edit',
  summary:
    '修改角色的名字、类别、项目、能力、领取时长、同时最多做几张、用的模型或通知方式，下一次调用就生效（只限使用者本人；标识不能改）',
  input: z.strictObject({
    id: roleId,
    name: fields.name.optional(),
    kind: fields.kind.optional(),
    workspace: fields.workspace.optional(),
    can: fields.can.optional(),
    clear_can: z.boolean().optional().meta({
      description: '收回全部另开的能力（不能和 --can 一起用）；省略 --can 时能力保持不变',
    }),
    claim_minutes: fields.claim_minutes.optional(),
    max_active: fields.max_active.optional(),
    model: fields.model.optional().meta({
      description: `用的是什么模型，1–${PRINCIPAL_MODEL_MAX} 字；写成 --model= 就是清除`,
    }),
    reads_external: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .optional()
      .meta({
        description:
          '能不能读外部内容（true 或 false）：建角色时定下，之后不能改；写了与现在不同的值会被拒绝，要换请新建一个角色',
      }),
    ...automationOptions,
    automation_clear: z.boolean().optional().meta({
      description: '清除这个角色的全部自动化规则（不能和 --automation-file 一起用）',
    }),
    ...wakeOptions,
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: {
      id: string
      name?: string
      kind?: string
      workspace?: string[]
      can?: string[]
      clear_can?: boolean
      claim_minutes?: number
      max_active?: number
      model?: string
      reads_external?: boolean | 'true' | 'false'
      automation_file?: string
      automation_clear?: boolean
    } & WakeCliInput,
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, workspace, clear_can, reads_external, automation_file, automation_clear, ...rest } =
      input
    if (clear_can && rest.can !== undefined) {
      return fail('usage', 'invalid_arguments', '--clear-can 与 --can 不能同时使用')
    }
    if (automation_clear && automation_file !== undefined) {
      return fail(
        'usage',
        'invalid_arguments',
        '--automation-clear 与 --automation-file 不能同时使用',
      )
    }
    const automation =
      automation_file === undefined ? null : await readAutomationFile(automation_file)
    if (automation && !automation.ok) return automation
    return wakeRequest(ctx, id, rest, (request) =>
      client(ctx).request(
        'roles-edit',
        {
          ...request,
          ...(automation ? { automation: automation.data } : {}),
          ...(automation_clear ? { automation: [] } : {}),
          // 命令行写成 --reads-external false：按文字转成布尔值，由中枢按"不能改"判定。
          ...(reads_external === undefined
            ? {}
            : { reads_external: reads_external === true || reads_external === 'true' }),
          ...(clear_can ? { can: [] } : {}),
          ...(workspace === undefined ? {} : { workspaces: workspace }),
        },
        { id },
      ),
    )
  },
  human: ({ role, wake, wake_cleared, affected }) =>
    [
      `已修改角色：${describeRole(role)}`,
      describeWake(wake),
      describeCleared(wake_cleared),
      describeAffected(affected),
    ]
      .filter(Boolean)
      .join('\n'),
})

export const roleRemoveOp = defineOperation({
  name: 'role_remove',
  cli: 'role remove',
  summary:
    '删除一个角色：先撤销它的全部凭据，再删角色文件；不会自动放回它手里的任务（只限使用者本人）',
  input: z.strictObject({ id: roleId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('roles-remove', {}, { id: input.id })
  },
  human: ({ id, revoked, files_not_removed, affected }) =>
    [
      `已删除角色 ${id}，撤销了 ${revoked.length} 份凭据。`,
      describeFilesLeft(files_not_removed),
      describeAffected(affected),
    ]
      .filter(Boolean)
      .join('\n'),
})

export const roleCredentialIssueOp = defineOperation({
  name: 'role_credential_issue',
  cli: 'role credential issue',
  summary:
    '给一个角色签发一份凭据，写进数据目录里的凭据文件（只限使用者本人；输出凭据编号和文件路径，不显示明文）',
  input: z.strictObject({
    id: roleId,
    note: z.string().max(200).optional().meta({ description: '备注，例如给哪个工具用' }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string; note?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const issued = await client(ctx).request(
      'role-credentials-issue',
      input.note === undefined ? {} : { note: input.note },
      { id: input.id },
    )
    if (!issued.ok) return issued
    // 明文只留在中枢那一次响应和凭据文件里：命令行与结构化返回都只给编号和文件路径（D3）。
    const { role, credential } = issued.data
    return ok({ role, credential })
  },
  human: ({ role, credential }) =>
    [
      `已给角色 ${role} 签发${credential.delegate ? '代交凭据（代你交）' : '角色凭据'} ${credential.id}。`,
      `凭据文件：${credential.file}`,
      '配置工具时引用这个文件的路径，不要把里面的内容复制到别处。生成配置用 raindown role config。',
    ].join('\n'),
})

export const roleCredentialRevokeOp = defineOperation({
  name: 'role_credential_revoke',
  cli: 'role credential revoke',
  summary: '撤销一份角色凭据，立即生效，并删掉它的凭据文件（只限使用者本人）',
  input: z.strictObject({ id: hubTokenId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('role-credentials-revoke', {}, { id: input.id })
  },
  human: ({ credential, role, credential_file, affected }) =>
    [
      `已撤销角色 ${role} 的凭据 ${credential.id}。`,
      // 登录签发的没有文件，没什么要手动删的（add-bot-connect）。
      credential_file.removed || credential_file.path === null
        ? ''
        : `凭据文件没删掉：${credential_file.path}。本机会话还能读到旧值，但中枢会拒绝它；请手动删除这个文件。`,
      describeAffected(affected),
    ]
      .filter(Boolean)
      .join('\n'),
})

const WAKE_METHOD_TEXT = { url: '调用地址', command: '运行本机命令' } as const

export const roleWakeTestOp = defineOperation({
  name: 'role_wake_test',
  cli: 'role wake',
  summary:
    '按角色登记的通知方式试一次通知，等结束后告诉你结果码、用时和排查提示（只限使用者本人；不显示命令输出和对方的响应）',
  input: z.strictObject({ id: roleId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    // 命令方式最长 30 秒加 2 秒宽限，命令行等 45 秒（D12）。
    return new HubClient({ ...ctx, timeoutMs: WAKE_TEST_CLI_TIMEOUT_MS }).request(
      'role-wake-test',
      {},
      { id: input.id },
    )
  },
  human: (r: RoleWakeTestData) =>
    [
      `试了一次通知（${WAKE_METHOD_TEXT[r.method]}）：${r.result === 'ok' ? '成功' : `没成功，结果 ${r.result}`}，用时 ${r.duration_ms} 毫秒。`,
      r.hint,
    ].join('\n'),
})

export const roleTrialStartOp = defineOperation({
  name: 'role_trial_start',
  cli: 'role trial start',
  summary:
    '让一个角色试一试：建一张指给它的练习任务和一张它不该看到的对照任务，给出可复制给工具的提示词；上一轮没结束的一起结束（只限使用者本人）',
  input: z.strictObject({ id: roleId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('role-trials-create', {}, { id: input.id })
  },
  human: ({ role, run_id, main_task_id, prompt, superseded }) =>
    [
      `已给角色 ${role} 开了一轮试一试 ${run_id}，练习任务是 ${main_task_id}。`,
      superseded.length > 0 ? `上一轮没结束的练习任务已一起结束：${superseded.join('、')}。` : '',
      '把下面这段话原样复制给接入的工具：',
      prompt,
      `做完后用 raindown role trial show ${role} ${run_id} 看结果。`,
    ]
      .filter(Boolean)
      .join('\n'),
})

const CAPABILITY_LABEL: Record<TrialCapability, string> = {
  claim: '领取任务',
  read: '查看任务',
  denied_hidden: '看不到没开放给它的任务',
  submit: '交结果',
  task_list: '列出任务（task_list）',
  kb_search: '搜索知识（kb_search）',
  kb_get: '读取知识（kb_get）',
  task_create: '建任务（task_create）',
  other_workspaces: '看不到别的项目',
}
const STEP_LABEL: Record<keyof ShowRoleTrialData['steps'], string> = {
  claimed: '1. 领取',
  read_allowed: '2. 查看这张任务',
  read_denied: '3. 查看对照任务被拒绝',
  submitted: '4. 交结果（暗号与错误码都对）',
}

const WAKE_METHOD_LABEL = { url: '调用地址', command: '运行本机命令' } as const
/** 没有真的对外发出的两种结果（存的网址或鉴权密钥用不了、补发前核对已无需通知）：写"开始尝试于"。 */
const NOT_SENT_RESULTS = new Set(['secret_missing', 'skipped'])

/**
 * 试单里的叫醒情况与观察（D16 五个分支）。只写方式、时间、结果码，没有地址、命令和对方的响应。
 * 成功时另起一行写观察"叫醒成功，领取晚于开始发送"（按开始发送的时间比较），并写明它不说明对方已读到、不证明领取由通知引起。
 */
export function describeTrialWake(w: TrialWakeView): string[] {
  switch (w.state) {
    case 'not_applicable':
      return ['通知：不适用（这个角色是自己来的，中枢不通知它）']
    case 'not_woken':
      return [
        `通知：这次试一试没有发通知（开始时这个角色还是自己来的；现在登记的是${WAKE_METHOD_LABEL[w.method]}，下一轮才会通知）`,
      ]
    case 'no_record':
      return [
        '通知：没有这次的通知记录（之后又通知过很多次、改过通知设置，或中枢重启过）。想看通知能不能用，请再试一试，或用 raindown role wake 试一次',
      ]
    case 'in_progress':
      return [`通知：还在进行（${WAKE_METHOD_LABEL[w.method]}，开始发送于 ${w.started_at}）`]
    case 'failed':
      return [
        `通知：没成功，结果 ${w.result}（${WAKE_METHOD_LABEL[w.method]}，${NOT_SENT_RESULTS.has(w.result) ? '开始尝试于' : '开始发送于'} ${w.started_at}，用时 ${w.duration_ms} 毫秒）。用 raindown role wake 试一次可以看到排查提示`,
      ]
    case 'succeeded':
      return [
        `通知：成功（${WAKE_METHOD_LABEL[w.method]}，开始发送于 ${w.started_at}，用时 ${w.duration_ms} 毫秒）`,
        w.lit
          ? `通知成功，领取晚于开始发送：是（领取于 ${w.claimed_at}）`
          : w.claimed_at === null
            ? '通知成功，领取晚于开始发送：还没有领取'
            : `通知成功，领取晚于开始发送：否（领取于 ${w.claimed_at}，不晚于开始发送的时间）`,
        '  这一项只比较开始发送通知的时间和领取时间：不说明对方已经读到通知，也不证明领取是通知引起的',
      ]
  }
}

function describeTrial(t: ShowRoleTrialData): string {
  const status = t.finished
    ? t.finished.reason === 'superseded'
      ? '已被新的一轮或删除角色取代'
      : `已结束（${t.finished.passed ? '通过' : '没通过'}）`
    : t.status === 'failed'
      ? '角色报了失败'
      : '还在进行中'
  return [
    `角色 ${t.role} 的试一试 ${t.run_id}：${status}${t.passed ? '，四步全部通过' : ''}`,
    `练习任务 ${t.main_task_id}，建于 ${t.created_at}`,
    ...(Object.keys(STEP_LABEL) as (keyof typeof STEP_LABEL)[]).map(
      (k) => `  ${STEP_LABEL[k]}：${t.steps[k].passed ? `通过（${t.steps[k].at}）` : '没通过'}`,
    ),
    t.credential_id ? `用的凭据：${t.credential_id}` : '还没有领取',
    t.service_ms === null ? '' : `从建练习任务到交结果：${Math.round(t.service_ms / 1000)} 秒`,
    '能力：',
    ...t.capabilities.map(
      (c) =>
        `  ${CAPABILITY_LABEL[c.name]}：${c.state === 'passed' ? '已验证' : c.state === 'not_passed' ? '没通过' : '试一试没覆盖'}`,
    ),
    ...describeTrialWake(t.wake),
  ]
    .filter(Boolean)
    .join('\n')
}

export const roleTrialShowOp = defineOperation({
  name: 'role_trial_show',
  cli: 'role trial show',
  summary:
    '看一次试一试的结果：四步是否通过、用的哪份凭据、用了多久，只点亮实测通过的能力（只限使用者本人）',
  input: z.strictObject({
    id: roleId,
    run: z.string().max(200).meta({ description: '试一试编号（tr- 开头）' }),
  }),
  positional: ['id', 'run'],
  access: 'read',
  userOnly: true,
  run: async (input: { id: string; run: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('role-trials-show', undefined, { id: input.id, run: input.run })
  },
  human: describeTrial,
})

/**
 * 本机 Raindown 命令行的启动命令：当前的 bun 与本安装目录里 `packages/cli/src/main.ts` 的绝对路径（D14）。
 * 只算路径，不读文件。命令行 `role config` 与网页角色页的配置共用。
 */
export function raindownLaunch(): { command: string; args: string[] } {
  return {
    command: process.versions.bun ? process.execPath : 'bun',
    args: [fileURLToPath(new URL('../../../cli/src/main.ts', import.meta.url))],
  }
}

export const roleConfigOp = defineOperation({
  name: 'role_config',
  cli: 'role config',
  summary:
    '生成把工具（claude、codex、agy；网络方式另有通用说明 generic）接成这个角色的配置，只输出文字，不写任何文件（只限使用者本人）',
  input: z.strictObject({
    id: roleId,
    tool: z.enum(NETWORK_AGENT_TOOLS).meta({
      description: '工具：claude、codex 或 agy；加了 --network 时还可以选 generic（通用说明）',
    }),
    network: z.boolean().optional().meta({
      description:
        '生成网络方式的配置：工具经中枢的网络入口连接，配置按工具说明引用凭据，生成时不读取凭据内容',
    }),
    service: z
      .string()
      .max(200)
      .optional()
      .meta({ description: '服务名，缺省 raindown；同一个工具里接多个角色时换一个' }),
    credential_file: z
      .string()
      .min(1)
      .max(4096)
      .meta({ description: '这个角色的凭据文件（raindown role credential issue 输出的路径）' }),
  }),
  positional: ['id'],
  access: 'read',
  userOnly: true,
  run: async (
    input: {
      id: string
      tool: NetworkAgentTool
      network?: boolean
      service?: string
      credential_file: string
    },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    // generic 只有网络方式才有（D16）：本机方式的工具只有三种，不发请求就报用法错误。
    if (input.network !== true && input.tool === 'generic') {
      return fail(
        'usage',
        'invalid_arguments',
        '通用说明（--tool generic）只用于网络方式，请加上 --network；本机方式请选 claude、codex 或 agy',
      )
    }
    // 先经中枢取已校验的角色（D14），工具清单按它开了的能力算；这里不读角色文件。
    const shown = await client(ctx).request('roles-show', undefined, { id: input.id })
    if (!shown.ok) return shown
    const role = shown.data.role.role
    if (!role) {
      return fail(
        'failure',
        'invalid_role',
        `角色 ${input.id} 的文件有问题，先改好再生成配置：${problemsText(shown.data.role.problems)}`,
      )
    }
    const common = {
      role: role.id,
      tools: roleSessionToolNames(role.can),
      ...(input.service === undefined ? {} : { service: input.service }),
      credentialFile: isAbsolute(input.credential_file)
        ? input.credential_file
        : resolve(input.credential_file),
    }
    if (input.network === true) {
      // 网络入口在中枢的端口上，只监听本机（D1、D5）；地址只取 `config/hub.yaml`。
      const hub = await loadHubConfig(ctx.home)
      if (!hub.ok) return hub
      return renderAgentConfig({
        ...common,
        connect: 'network',
        tool: input.tool,
        url: `${resolveHubUrl(hub.data)}${NETWORK_ENTRY_PATH}`,
      })
    }
    return renderAgentConfig({
      ...common,
      tool: input.tool as AgentTool,
      home: resolve(ctx.home),
      launch: raindownLaunch(),
    })
  },
  human: (config: AgentConfig) => agentConfigText(config),
})
