import { HubClient, LEASE_TOKEN_FILE_ENV } from '../daemon/client.ts'
import { readRaindownEnv } from '../env.ts'
import { type KbReader, LOCAL_READER } from '../kb/access.ts'
import { fail, type Result } from '../result.ts'
import {
  type GetOutput,
  kbGetInput,
  kbQueryInput,
  kbSearchInput,
  type QueryOutput,
  type SearchInput,
  type SearchOutput,
} from '../schema/search.ts'
import { getEntry, getPinnedSkillEntry, queryIndex, searchIndex } from '../search/index-db.ts'
import { roleSessionOf } from './binding.ts'
import { defineOperation, type OpContext } from './operation.ts'

/**
 * 任务绑定会话（worker 的派工 MCP）的知识读取经中枢执行（add-worker-credential-isolation D3）：
 * worker 侧进程不读取 raindown-home，凭证只用派工令牌文件。角色会话同样经中枢，由中枢按角色的
 * 项目范围过滤（add-role-claims D7）。其余会话仍在本地读取。
 */
const viaHub = (ctx: OpContext) => ctx.binding?.kind === 'task' || !!roleSessionOf(ctx.binding)

/**
 * 本地读取的读取上下文（add-reviewed-knowledge D7）：只有本人命令行（`via === 'cli'` 且 `actor === 'user'`）
 * 是 `user`，其他本机调用（MCP 会话、`--actor` 指定的 agent）一律 `local`，拿公开视图。
 */
const localReader = (ctx: OpContext): KbReader =>
  ctx.via === 'cli' && ctx.actor === 'user' ? { kind: 'user' } : LOCAL_READER

/**
 * 经中枢检索最多等多久。第一次检索（或一次改了很多条）要先把每一段的向量算出来：500 条空闲时约 13 秒，
 * 电脑忙时实测到过 36 秒。
 */
export const KB_SEARCH_TIMEOUT_MS = 2 * 60_000

/** 旧中枢没有 kb 路由时的错误：鉴权中间件对派工令牌访问未知接口返回 forbidden，或路由不存在。 */
function missingRoute(error: { code: string; message: string }): boolean {
  return (
    error.code === 'forbidden' ||
    (error.code === 'not_found' && error.message.startsWith('没有这个接口'))
  )
}

/**
 * 调用中枢的 kb 读取路由。不回退到本地读取：回退会让 worker 重新需要读取 raindown-home，使隔离失效。
 */
async function hubKb<T>(
  ctx: OpContext,
  name: 'kb-search' | 'kb-get' | 'kb-query',
  input: unknown,
): Promise<Result<T>> {
  const client = new HubClient(
    name === 'kb-search' ? { ...ctx, timeoutMs: KB_SEARCH_TIMEOUT_MS } : ctx,
  )
  // 角色会话：本机会话的凭据只来自角色凭据文件（缺了 HubClient 在本地报 credential_missing）；
  // 网络入口的调用经网络通道带着这次请求的凭据重走 /v1（缺了在入口就是 401）。两种都不回退本地读取。
  if (roleSessionOf(ctx.binding)) return client.request(name, input) as Promise<Result<T>>
  // 只用派工令牌：没有令牌文件时 HubClient 会回退到其他中枢凭证，这里直接拒绝。
  if (!readRaindownEnv(LEASE_TOKEN_FILE_ENV)) {
    return fail(
      'failure',
      'lease_token_required',
      '任务绑定会话的知识读取需要派工令牌文件（RAINDOWN_LEASE_TOKEN_FILE）',
    )
  }
  const r = await client.request(name, input)
  if (!r.ok && missingRoute(r.error)) {
    return fail(
      'failure',
      'hub_kb_unsupported',
      '中枢不支持任务绑定的知识读取（中枢版本过旧？请先升级中枢再升级节点）；为保持隔离，不会回退到本地读取',
    )
  }
  return r as Result<T>
}

export const kbSearchOp = defineOperation({
  name: 'kb_search',
  access: 'read',
  cli: 'kb search',
  summary:
    '按词和意思检索规范、内部知识、技能，按词检索工作日志，可另查未核实的外部调研；不写词就列出知识目录',
  input: kbSearchInput,
  // 角色读不到工作日志（中枢按角色范围判），不列这个开关。
  roleInput: kbSearchInput.omit({ includeJournal: true }),
  roleParams: {
    query: '不写就给目录',
    limit: '',
    tier: '',
    type: '内部知识的种类',
    research: '另查外部调研（未核实，单独列在 research 里；没有权限时总是空的）',
  },
  positional: ['query'],
  run: (input: SearchInput, ctx) =>
    viaHub(ctx)
      ? hubKb<SearchOutput>(ctx, 'kb-search', input)
      : searchIndex(ctx.home, input, localReader(ctx)),
  human: (output) =>
    [
      output.results.map(resultHuman).join('\n'),
      output.note ?? '',
      output.catalogue ? catalogueHuman(output.catalogue) : '',
      output.research ? researchHuman(output.research) : '',
    ]
      .filter((part) => part !== '')
      .join('\n\n'),
})

const DECISION_STATUS_HUMAN: Record<
  NonNullable<SearchOutput['results'][number]['status']>,
  string
> = {
  proposed: '提议中',
  approved: '已批准',
  rejected: '已否决',
  superseded: '已被新决定取代',
}

/** 一条结果：标题与摘要一行，核实日期、过期和决策状态一行（有才写），片段一行。 */
function resultHuman(r: SearchOutput['results'][number]): string {
  const facts = [
    ...(r.status === undefined ? [] : [DECISION_STATUS_HUMAN[r.status]]),
    ...(r.verified_on === undefined
      ? []
      : [r.verified_on === null ? '还没核实过' : `核实于 ${r.verified_on}`]),
    ...(r.stale ? ['已过期，要重新核实'] : []),
  ]
  return [
    `${r.id} — ${r.title}：${r.summary}`,
    ...(facts.length > 0 ? [`  ${facts.join('，')}`] : []),
    `  ${r.snippet}`,
  ].join('\n')
}

const catalogueHuman = (c: NonNullable<SearchOutput['catalogue']>): string =>
  c.text === '' && c.omitted === 0
    ? '知识目录是空的'
    : [c.text, ...(c.hint === undefined ? [] : [c.hint])].join('\n')

/** 去掉包裹标记，只给本人在终端里读（角色与 MCP 拿到的仍是包住的原文）。 */
const unfence = (text: string) =>
  text.replace(/^⟦外部内容 RD-[0-9a-f]{16}⟧/, '').replace(/⟦\/外部内容 RD-[0-9a-f]{16}⟧$/, '')

/** `kb search --research` 的人读输出：外部调研单独列一节，标明未核实（D7）。 */
function researchHuman(section: NonNullable<SearchOutput['research']>): string {
  const field = (item: number, name: string) =>
    (section.data ?? [])
      .filter((d) => d.item === item && d.field === name)
      .map((d) => unfence(d.text))
      .join('')
      .replace(/\s+/gu, ' ')
      .trim()
  const lines = section.items.map(
    (r, i) =>
      `${r.id}（${r.workspace}，${r.expires_on} 到期）— ${field(i, 'title')}：${field(i, 'summary')}\n  ${field(i, 'snippet')}`,
  )
  return ['外部调研（未核实）', ...(lines.length > 0 ? lines : ['没有找到'])].join('\n')
}

export const kbGetOp = defineOperation({
  name: 'kb_get',
  access: 'read',
  cli: 'kb get',
  summary: '按标识读取完整知识条目',
  input: kbGetInput,
  roleParams: { id: '检索结果里的 id；按路径写时不带 .md', task: '读任务指定的技能时带上任务编号' },
  positional: ['id'],
  run: (input: { id: string; task?: string | undefined }, ctx) =>
    viaHub(ctx)
      ? hubKb<GetOutput>(ctx, 'kb-get', {
          id: input.id,
          ...(input.task === undefined ? {} : { task: input.task }),
        })
      : input.task === undefined
        ? getEntry(ctx.home, input.id, localReader(ctx))
        : localPinnedSkill(ctx, input.id, input.task),
  human: (output) => {
    const text = JSON.stringify(output, null, 2)
    // 本人命令行直接读文件、不连中枢，返回里没有成效（add-decision-outcomes D8）：带度量的决策下面说去哪看。
    const measured =
      'fields' in output &&
      output.type === 'decision' &&
      output.fields.measure !== undefined &&
      output.outcomes === undefined
    return measured ? `${text}\n\n${OUTCOME_HINT}` : text
  },
})

/** 带度量的决策，本人命令行读出来后多一句：成效不在文件里，去哪看。 */
export const OUTCOME_HINT = '成效请用 `raindown outcome list` 或网页查看'

/**
 * 本机带 `task` 读（D9）：从中枢读这张任务（看不到与不存在都是 `not_found`），取建单事件里固定的技能树编号，
 * 再在本机按那棵树读。只有本人的任务详情带树编号；其他身份拿不到就按读不到处理，不回退到当前版本。
 */
async function localPinnedSkill(
  ctx: OpContext,
  id: string,
  task: string,
): Promise<Result<GetOutput>> {
  const notFound = fail('failure', 'not_found', `未找到条目：${id}`)
  const shown = await new HubClient(ctx).showTask(task)
  if (!shown.ok) return shown.error.code === 'not_found' ? notFound : shown
  const created = shown.data.events.find((e) => e.type === 'task.created')
  const knowledge =
    created?.type === 'task.created' && created.payload.knowledge !== undefined
      ? created.payload.knowledge
      : undefined
  const pins = (knowledge?.skills ?? []).flatMap((s) =>
    'tree' in s && typeof s.tree === 'string' ? [{ id: s.id, tree: s.tree }] : [],
  )
  return getPinnedSkillEntry(ctx.home, pins, id, localReader(ctx))
}

export const kbQueryOp = defineOperation({
  name: 'kb_query',
  access: 'read',
  cli: 'kb query',
  summary: '按头部字段筛选知识条目',
  input: kbQueryInput,
  positional: ['filters'],
  run: (input: { filters: string[] }, ctx) =>
    viaHub(ctx)
      ? hubKb<QueryOutput>(ctx, 'kb-query', { filters: input.filters })
      : queryIndex(ctx.home, input.filters, localReader(ctx)),
  human: (output) =>
    output.results
      .map((r) => `${r.id} — ${r.title}：${r.summary}${r.superseded ? '（已被取代）' : ''}`)
      .join('\n'),
})
