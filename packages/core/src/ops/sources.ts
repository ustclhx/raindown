import { z } from 'zod'
import { HubClient } from '../daemon/client.ts'
import type {
  SourceDetailData,
  SourceKeyIssueData,
  SourceKeyRevokeData,
  SourcesListData,
  SourcesRemoveData,
} from '../ledger/observation-protocol.ts'
import { hubTokenId } from '../ledger/protocol.ts'
import { fail, ok } from '../result.ts'
import { LOCAL_REASON_TEXT } from '../sources/samples.ts'
import { type SourceFile, sourceId } from '../sources/schema.ts'
import { defineOperation, type OpContext, requireUser } from './operation.ts'

/**
 * 数据源管理（add-observations-and-triage D2、D4）：列出、查看、新建、修改、删除数据源，签发、撤销接入密钥。
 * 列出按调用者的范围给（接口是 scoped）；其余都只给使用者本人：MCP 不列出，命令行在 `run` 开头 `requireUser`，管理接口在定义上 `userOnly: true`。
 * 各字段的取值、跨文件检查（项目、写入名单）由中枢核对（`invalid_data_source`），这里只核对类型。
 */

const client = (ctx: OpContext) => new HubClient(ctx)

const STATE_TEXT = {
  no_data: '暂无数据',
  interrupted: '监测中断',
  failing: '失败中',
  ok: '正常',
} as const

type SourceSummary = SourcesListData['sources'][number]

function stateText(status: SourceSummary['status']): string {
  if (status === null) return '—'
  if (status.state === 'interrupted') {
    // 只写事实；原因只取最近一条采样自己带的本机原因（D7），不推算"中枢停过"。
    const why = status.reason ? `；原因：${LOCAL_REASON_TEXT[status.reason]}` : ''
    return `${STATE_TEXT.interrupted}（自 ${status.since} 起没收到新数据${why}）`
  }
  return STATE_TEXT[status.state]
}

const summaryLine = (s: SourceSummary) =>
  s.name === null
    ? `${s.id}  文件有问题：${s.problems.map((p) => (p.path ? `${p.path} ${p.message}` : p.message)).join('；')}`
    : `${s.id}  ${s.name}  ${s.workspace}  ${s.origin === 'external' ? '外部' : '内部'}  ${s.kind === 'probe' ? '探测' : '推送'}  ${stateText(s.status)}`

function describeSource(id: string, s: SourceFile): string {
  return [
    `${id}  ${s.name}`,
    `  项目：${s.workspace}；来源：${s.origin === 'external' ? '外部' : '内部'}`,
    `  保留 ${s.retention_days} 天，最多 ${s.max_samples} 条`,
    s.probe
      ? `  每 ${s.probe.every_minutes} 分钟探测 ${s.probe.url}`
      : `  写入名单：${s.writers && s.writers.length > 0 ? s.writers.join('、') : '（只有本人和接入密钥）'}`,
    s.expect_every_minutes ? `  每 ${s.expect_every_minutes} 分钟应收到一次` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const describeDetail = (d: SourceDetailData) =>
  [
    d.source
      ? describeSource(d.id, d.source)
      : `${d.id}  文件 ${d.file} 有问题：${d.problems.map((p) => (p.path ? `${p.path} ${p.message}` : p.message)).join('；')}`,
    d.status ? `  状态：${stateText(d.status)}` : '',
    d.keys.length > 0
      ? `  接入密钥：${d.keys.map((k) => `${k.id}${k.revoked_at ? '（已撤销）' : ''}${k.note ? ` ${k.note}` : ''}`).join('、')}`
      : '',
    d.used_by.length > 0
      ? `  被这些自动化规则引用：${d.used_by.map((u) => `${u.role} 的 ${u.rule}`).join('、')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n')

/** 命令行与工具共用的字段选项（类型宽松，取值由中枢核对）。 */
const options = {
  name: z.string().max(200).meta({ description: '显示名，1–40 个字' }),
  workspace: z.string().max(200).meta({ description: '归哪个项目（ws/<id>）；登记后不能改' }),
  origin: z
    .string()
    .max(16)
    .meta({ description: 'internal（内部）或 external（外部）；登记后不能改' }),
  retention_days: z.number().meta({ description: '保留天数，2–90，缺省 7' }),
  max_samples: z.number().meta({ description: '最多存多少条，100–100000，缺省 10000' }),
  writer: z
    .array(z.string().max(40))
    .max(32)
    .meta({ description: '能用 data_put 写进来的角色，可以写多次' }),
  expect_every_minutes: z
    .number()
    .meta({ description: '多久没收到算"监测中断"的基准间隔（分钟）' }),
  probe_url: z.string().max(2048).meta({ description: '探测地址（只能用于内部数据源）' }),
  every: z.number().meta({ description: '每几分钟探测一次' }),
  probe_auth: z
    .string()
    .max(200)
    .meta({ description: '探测请求的 Authorization 头，写 secret://<路径> 引用' }),
  expect_status: z
    .array(z.number())
    .max(16)
    .meta({ description: '算成功的状态码，可以写多次；缺省 200–399' }),
  expect_text: z.string().max(400).meta({ description: '响应里要出现的文字' }),
}

type SourceOptions = {
  name?: string
  workspace?: string
  origin?: string
  retention_days?: number
  max_samples?: number
  writer?: string[]
  expect_every_minutes?: number
  probe_url?: string
  every?: number
  probe_auth?: string
  expect_status?: number[]
  expect_text?: string
}

const PROBE_KEYS = ['probe_url', 'every', 'probe_auth', 'expect_status', 'expect_text'] as const

/** 把命令行选项叠到一份数据源内容上（新建时 `base` 为空对象）。 */
function applyOptions(base: Record<string, unknown>, o: SourceOptions): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  const set = (key: string, value: unknown) => {
    if (value !== undefined) out[key] = value
  }
  set('name', o.name)
  set('workspace', o.workspace)
  set('origin', o.origin)
  set('retention_days', o.retention_days)
  set('max_samples', o.max_samples)
  set('writers', o.writer)
  set('expect_every_minutes', o.expect_every_minutes)
  if (PROBE_KEYS.some((k) => o[k] !== undefined)) {
    const probe: Record<string, unknown> = {
      ...((base.probe as Record<string, unknown> | undefined) ?? {}),
    }
    if (o.probe_url !== undefined) probe.url = o.probe_url
    if (o.every !== undefined) probe.every_minutes = o.every
    if (o.probe_auth !== undefined) probe.authorization = o.probe_auth
    if (o.expect_status !== undefined) probe.expect_status = o.expect_status
    if (o.expect_text !== undefined) probe.expect_text = o.expect_text
    out.probe = probe
  }
  return out
}

export const sourceListOp = defineOperation({
  name: 'source_list',
  cli: 'source list',
  summary:
    '列出数据源：名字、项目、来源、类型和状态。使用者本人看到全部；角色只看到自己能读或能写的',
  input: z.strictObject({
    workspace: z.string().max(200).optional().meta({ description: '只看这个项目（ws/<id>）' }),
  }),
  access: 'read',
  run: async (input: { workspace?: string }, ctx) => client(ctx).request('sources-list', input),
  human: ({ sources }: SourcesListData) =>
    sources.length === 0
      ? '还没有数据源。用 raindown source add 新建一个。'
      : sources.map(summaryLine).join('\n'),
})

export const sourceShowOp = defineOperation({
  name: 'source_show',
  cli: 'source show',
  summary: '查看一个数据源的设置、状态、接入密钥和引用它的自动化规则（只限使用者本人）',
  input: z.strictObject({ id: sourceId }),
  positional: ['id'],
  access: 'read',
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('sources-show', undefined, { id: input.id })
  },
  human: describeDetail,
})

export const sourceAddOp = defineOperation({
  name: 'source_add',
  cli: 'source add',
  summary:
    '新建一个数据源，写进 config/sources/<标识>.yaml 并提交（只限使用者本人）；推送类用 --writer 列出能写的角色，探测类用 --probe-url 与 --every',
  input: z.strictObject({
    id: sourceId,
    name: options.name,
    workspace: options.workspace,
    origin: options.origin,
    retention_days: options.retention_days.optional(),
    max_samples: options.max_samples.optional(),
    writer: options.writer.optional(),
    expect_every_minutes: options.expect_every_minutes.optional(),
    probe_url: options.probe_url.optional(),
    every: options.every.optional(),
    probe_auth: options.probe_auth.optional(),
    expect_status: options.expect_status.optional(),
    expect_text: options.expect_text.optional(),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: SourceOptions & { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, ...rest } = input
    return client(ctx).request('sources-add', { id, ...applyOptions({}, rest) })
  },
  human: (d: SourceDetailData) => `已建好数据源：\n${describeDetail(d)}`,
})

export const sourceEditOp = defineOperation({
  name: 'source_edit',
  cli: 'source edit',
  summary:
    '修改数据源的名字、保留天数、最多条数、写入名单或探测设置（只限使用者本人）；项目和来源登记后不能改，要换请新登记一个数据源',
  input: z.strictObject({
    id: sourceId,
    name: options.name.optional(),
    workspace: options.workspace.optional(),
    origin: options.origin.optional(),
    retention_days: options.retention_days.optional(),
    max_samples: options.max_samples.optional(),
    writer: options.writer.optional(),
    clear_writers: z.boolean().optional().meta({ description: '清空写入名单' }),
    expect_every_minutes: options.expect_every_minutes.optional(),
    clear_expect: z.boolean().optional().meta({ description: '去掉"多久没收到算中断"' }),
    probe_url: options.probe_url.optional(),
    every: options.every.optional(),
    probe_auth: options.probe_auth.optional(),
    expect_status: options.expect_status.optional(),
    expect_text: options.expect_text.optional(),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (
    input: SourceOptions & { id: string; clear_writers?: boolean; clear_expect?: boolean },
    ctx,
  ) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const { id, clear_writers, clear_expect, ...rest } = input
    if (clear_writers && rest.writer !== undefined) {
      return fail('usage', 'invalid_arguments', '--clear-writers 与 --writer 不能同时使用')
    }
    if (clear_expect && rest.expect_every_minutes !== undefined) {
      return fail(
        'usage',
        'invalid_arguments',
        '--clear-expect 与 --expect-every-minutes 不能同时使用',
      )
    }
    // 修改接口收整份新内容：先读现在的，再把选项叠上去。
    const current = await client(ctx).request('sources-show', undefined, { id })
    if (!current.ok) return current
    if (current.data.source === null) {
      return fail(
        'failure',
        'invalid_data_source',
        `数据源文件 ${current.data.file} 有问题，命令行改不了；请先按 raindown source show ${id} 的提示修好文件`,
      )
    }
    const next = applyOptions(current.data.source, rest)
    if (clear_writers) delete next.writers
    if (clear_expect) delete next.expect_every_minutes
    return client(ctx).request('sources-edit', next, { id })
  },
  human: (d: SourceDetailData) => `已修改数据源：\n${describeDetail(d)}`,
})

export const sourceRemoveOp = defineOperation({
  name: 'source_remove',
  cli: 'source remove',
  summary:
    '删除一个数据源：先撤销它的全部接入密钥，再删文件；被自动化规则引用时不能删（只限使用者本人）。已收的采样到保留期自然清掉',
  input: z.strictObject({ id: sourceId }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('sources-remove', {}, { id: input.id })
  },
  human: ({ id, revoked_keys }: SourcesRemoveData) =>
    `已删除数据源 ${id}${revoked_keys.length > 0 ? `，撤销了 ${revoked_keys.length} 把接入密钥` : ''}。`,
})

export const sourceKeyIssueOp = defineOperation({
  name: 'source_key_issue',
  cli: 'source key issue',
  summary:
    '给一个推送类数据源签发接入密钥，写进数据目录里的凭据文件（只限使用者本人；输出密钥编号和文件路径，不显示明文）',
  input: z.strictObject({
    id: sourceId,
    note: z.string().max(200).optional().meta({ description: '备注，例如给哪个系统用' }),
  }),
  positional: ['id'],
  userOnly: true,
  run: async (input: { id: string; note?: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    const issued = await client(ctx).request(
      'source-keys-issue',
      input.note === undefined ? {} : { note: input.note },
      { id: input.id },
    )
    if (!issued.ok) return issued
    // 明文只留在中枢那一次响应和凭据文件里：命令行与结构化返回都只给编号和文件路径（D4）。
    const { source, key, credential_file } = issued.data
    return ok({ source, key, credential_file })
  },
  human: ({ source, key, credential_file }: Omit<SourceKeyIssueData, 'secret'>) =>
    [
      `已给数据源 ${source} 签发接入密钥 ${key.id}。`,
      `密钥文件：${credential_file}`,
      '外部系统推送时把文件里的内容放进 Authorization: Bearer 请求头；不要把它贴进聊天、文档或代码仓库。',
    ].join('\n'),
})

export const sourceKeyRevokeOp = defineOperation({
  name: 'source_key_revoke',
  cli: 'source key revoke',
  summary: '撤销一把接入密钥，立即生效（只限使用者本人）',
  input: z.strictObject({ key: hubTokenId }),
  positional: ['key'],
  userOnly: true,
  run: async (input: { key: string }, ctx) => {
    const denied = requireUser(ctx)
    if (!denied.ok) return denied
    return client(ctx).request('source-keys-revoke', {}, { key: input.key })
  },
  human: ({ key }: SourceKeyRevokeData) => `已撤销接入密钥 ${key.id}。`,
})
