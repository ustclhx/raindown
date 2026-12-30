import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  DATA_PUT_BODY_MAX_BYTES,
  type DataPutData,
  type DataSource,
  dataSourceOf,
  externalExit,
  fail,
  hideSecrets,
  knowledgeSnapshots,
  localDate,
  localIsoTime,
  ok,
  type PutDataRequest,
  parsePutDataRequest,
  parseWakeUrl,
  type RegisteredSecrets,
  type Result,
  raindownPaths,
  readSource,
  readWorkspaceItemsSync,
  SAMPLES_PER_REQUEST_MAX,
  type SourceDetailData,
  type SourceFile,
  type SourceSnapshot,
  sameSourceIdentity,
  sanitizeExternal,
  saveWorkspaceItems,
  snapshotOf,
  sourceKeyIssueRequest,
  subjectKey,
  type WorkspaceItemsRead,
  wakeSecretPath,
} from '@raindown/core'
import { DRAFTS_FIELD } from '@raindown/ui'
import type { Context, Hono } from 'hono'
import { probeFacts } from '../data/facts.ts'
import type { ObservationsStore } from '../data/observations.ts'
import type { SourceService } from '../data/sources.ts'
import type { FlowSchedule } from '../flows/schedule.ts'
import type { FlowService } from '../flows/types.ts'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { PrincipalService } from '../principals/service.ts'
import type { ProbeSourceResult } from '../probe/service.ts'
import type { DailyReports } from '../reports/daily.ts'
import { redactDeep } from '../secrets/redactor.ts'
import type { CreateWorkspace } from '../workspaces/index.ts'
import type { BoardRead } from './board-routes.tsx'
import type { EntryModel } from './entry-views.tsx'
import { friendlyMessage } from './error-text.ts'
import {
  carriedDrafts,
  DATA_PUT_FORM_MAX_BYTES,
  type FormValues,
  formValue,
  readLimitedForm,
  SMALL_FORM_MAX_BYTES,
  TOO_LARGE,
} from './forms.ts'
import type { OutcomePages } from './outcome-routes.tsx'
import { lacksForEntry, playbookUse } from './playbook-use.ts'
import { playbookAnchor } from './playbook-views.tsx'
import { loadProjectNames } from './project-names.ts'
import {
  carriedPosts,
  changedPosts,
  isPostField,
  nextSwitch,
  type PostDraft,
  projectPlaybooks,
} from './project-playbooks.ts'
import { NoReportPage, ReportNotFoundPage, ReportPage } from './report-views.tsx'
import {
  emptyProjectForm,
  emptySourceForm,
  KeyIssuedPage,
  NewProjectPage,
  NewSourcePage,
  type Notice,
  PendingPage,
  type ProjectFormValues,
  type ProjectModel,
  ProjectNotFoundPage,
  ProjectPage,
  type ProjectRow,
  ProjectsPage,
  probeResultText,
  retentionText,
  type SampleRow,
  type SourceFormValues,
  SourceNotFoundPage,
  SourcePage,
  type SourcePageModel,
  type SourceProblems,
  type SourceStateView,
  SourceUnreadPage,
  type WriterChoice,
} from './source-views.tsx'
import { suggestionName } from './suggestion-names.ts'
import { readRoles, roleNames } from './task-reads.ts'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError } from './task-shared.tsx'
import { waitingAsk } from './waiting-ask.ts'
import { webWording } from './wording.tsx'

/**
 * 项目列表、项目页、数据源页与它们的写入口（add-observations-and-triage D18、第 9A 节）。
 *
 * - 每个路由自己查会话；每个 `POST` 先查同源，再查会话，最后读表单（有硬上限）；
 * - 网页不自己做业务裁决：建改删、签发撤销接入密钥调数据源服务，再探一次调探测服务，上传走收数据口同一段
 *   写入与判定（`writeSamples`），与接口、命令行同一份；
 * - 再探一次、上传、签发三张表单各带一次性随机值：同一个值再提交（刷新、后退重发、连点）不会再探、再收、再签；
 *   上一次还没结束时返回 202"结果还没确定"；
 * - 接入密钥明文只在签发成功那一次的响应里（不缓存），不进任何跳转地址；
 * - 其余成功的写操作 303 回页面，结果存成一次性编号，按编号取出显示一次。
 */

/** 项目页上列最近几次运行。 */

export interface SourcePagesDeps {
  home: string
  sources: SourceService
  /** 新建项目（与 `POST /v1/workspaces` 同一个写入口）。 */
  createProject: CreateWorkspace
  store: () => ObservationsStore
  stopping?: () => boolean
  /**
   * 收数据口同一段写入与判定（`data/routes.ts` 的 `writeSamples`）：先取好判定要的知识库快照
   * （add-reviewed-knowledge D15），返回读完数据源后同步调用的写入函数。
   */
  prepareWrite: () => Promise<
    (source: DataSource, samples: PutDataRequest['samples']) => DataPutData
  >
  /** 再探一次（与 `POST /v1/sources/:id/probe` 同一个探测服务）；没接上时按钮提交返回说明。 */
  probe?: (id: string) => Promise<Result<ProbeSourceResult>>
  ledger: Pick<
    LedgerStore,
    'listSuggestions' | 'inboxItemProvenance' | 'getTask' | 'listInboxItems'
  >
  principals?: Pick<PrincipalService, 'list'>
  /** 接入密钥明文文件的位置（登记表的同一个规则）：撤销后据此现查文件还在不在。 */
  keyFile: (keyId: string) => string
  registeredSecrets: RegisteredSecrets
  now: () => number
  /** 项目页的“做法”一节（add-playbook-flows F3）；没接上时不显示。 */
  flows?: Pick<FlowService, 'runs' | 'preview'>
  everyState?: FlowSchedule['everyState']
  /** 保存了岗位、开关或做法页以后等它一次。 */
  everySync?: FlowSchedule['sync']
  /** 日报（第 8 节）：已入账的某天、最近一天、今天到此刻。没接上时不显示日报入口。 */
  reports?: Pick<
    DailyReports,
    | 'stored'
    | 'latest'
    | 'today'
    | 'taskTitles'
    | 'taskQuestions'
    | 'knowledgeChanges'
    | 'playbookTitles'
  >
  /** 每天算日报的钟点 `HH:MM`；没给按缺省 08:30。 */
  reportTime?: () => string
  /** 决策成效（add-decision-outcomes 第 7 节）：项目页顶部与日报页的成效一节。没接上时不显示。 */
  outcomes?: Pick<OutcomePages, 'project' | 'report'>
  /** 看板的取数：项目列表的件数、项目页的等你和进行中都从这里来，和看板是同一份。没接上时不显示。 */
  board?: BoardRead
  /** 项目页的"总入口"一节（add-conversation D6）；必须写明，null 是没有对话。 */
  entry: ((ref: string) => Promise<EntryModel>) | null
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

const RESULTS_MAX = 64
const RESULT_TTL_MS = 30 * 60_000
const ONCE_MAX = 256
const SAMPLES_SHOWN = 50
const REPORT_DAYS = 7

/** 表单项 → 网页说法（问题路径不原样显示英文字段名）。 */
const SOURCE_FORM_FIELDS = new Set([
  'id',
  'name',
  'origin',
  'kind',
  'retention_days',
  'max_samples',
  'writers',
  'expect_every_minutes',
  'url',
  'every_minutes',
  'authorization',
  'expect_status',
  'expect_text',
])
const PROJECT_FORM_FIELDS = new Set(['id', 'name', 'description', 'repos', 'kind'])
const SOURCE_FORM_PARTS_MAX = 64
/** 岗位都在一张表单里，每个岗位最多九项。 */
const POSTS_FORM_PARTS_MAX = 2000
const SWITCH_FIELDS = new Set(['version', 'page', 'what', 'to', 'plan', DRAFTS_FIELD])
const DUPLICATE_ID = '这个标识已经用过了，请换一个'

/** 服务与模式的说明里的字段名换成表单上的叫法；只换叫法，不回显写进来的值。 */
const sourceWords = (text: string) =>
  webWording(text)
    .replace(/\bauthorization\b/g, '访问密钥存放位置')
    .replace(/\bexpect_every_minutes\b/g, '“正常多久收到一次”')
    .replace(/\bfields\b/g, '附加项')
    .replace(/\bsubject\b/g, '对象')
    .replace(/\borigin\b/g, '来源')

/** 数据源服务报的问题路径 → 表单项。 */
const fieldOf = (path: string): string => {
  const parts = path.split('.')
  const head = parts[0] ?? ''
  if (head === 'probe') {
    const sub = parts[1] ?? ''
    return SOURCE_FORM_FIELDS.has(sub) ? sub : 'kind'
  }
  if (head === 'workspace' || head === 'origin') return ''
  return SOURCE_FORM_FIELDS.has(head) ? head : ''
}

type OnceKind = 'probe' | 'upload' | 'issue'
type Once = {
  source: SourceSnapshot
  kind: OnceKind
  state: 'fresh' | 'pending' | 'done'
  key?: KeyDone
}
type KeyDone = { id: string; file: string }

export function mountSourcePages(app: Hono, deps: SourcePagesDeps, gate: UiGate): void {
  const knowledge = knowledgeSnapshots(raindownPaths(deps.home).brain)
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)

  // ---------- 一次性结果与随机值（只在内存里，重启清空） ----------

  const results = new Map<string, { at: number; where: string; notice: Notice }>()
  const keep = (where: string, notice: Notice): string => {
    const now = deps.now()
    for (const [k, v] of results) if (now - v.at > RESULT_TTL_MS) results.delete(k)
    while (results.size >= RESULTS_MAX) {
      const oldest = results.keys().next().value
      if (oldest === undefined) break
      results.delete(oldest)
    }
    const ticket = randomBytes(16).toString('hex')
    results.set(ticket, { at: now, where, notice })
    return ticket
  }
  const recall = (c: Context, where: string): Notice | null => {
    const ticket = c.req.query('result')
    if (!ticket) return null
    const hit = results.get(ticket)
    if (!hit || hit.where !== where || deps.now() - hit.at > RESULT_TTL_MS) return null
    results.delete(ticket)
    return hit.notice
  }

  const onces = new Map<string, Once>()
  const newOnce = (current: DataSource | null, kind: OnceKind): string => {
    if (!current) return ''
    const source = snapshotOf(current)
    while (onces.size >= ONCE_MAX) {
      const oldest = onces.keys().next().value
      if (oldest === undefined) break
      onces.delete(oldest)
    }
    const value = randomBytes(16).toString('hex')
    onces.set(value, { source, kind, state: 'fresh' })
    return value
  }
  /** 正在再探的数据源：同一个数据源上一次还没结束时，另一张表单也不再探。 */
  const probing = new Set<string>()

  // ---------- 公共部分 ----------

  /** 只在确定没写进去时用：打开页面，或写之前就被拒了。 */
  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    gate.page(
      c,
      <MessagePage current="projects" title={title} error={error} data="unchanged" />,
      status,
    )

  const pageError = (error: Failure): PageError => ({
    code: error.code,
    message: hide(sourceWords(friendlyMessage(error) ?? error.message.split('\n')[0] ?? '')),
    problems: [],
  })

  const projectNames = () => loadProjectNames(deps.home, hide)
  const workspaceRefs = async (): Promise<readonly string[]> => (await projectNames()).refs

  /** 地址里的项目：`/ui/projects/demo` 对应 `ws/demo`。 */
  const refOf = (c: Context) => `ws/${c.req.param('id') ?? ''}`
  const sourceHref = (id: string, ticket?: string) =>
    `/ui/sources/${encodeURIComponent(id)}${ticket ? `?result=${ticket}` : ''}`
  const projectHref = (ref: string, ticket?: string) =>
    `/ui/projects/${encodeURIComponent(ref.replace(/^ws\//, ''))}${ticket ? `?result=${ticket}` : ''}`

  /** 写入口：先查同源，再查会话，通过后才读表单。 */
  const write = (
    path: string,
    handler: (c: Context, form: FormValues) => Promise<Response>,
    o: { maxBytes?: number; maxParts?: number } = {},
  ) =>
    app.post(path, async (c) => {
      if (!gate.sameOrigin(c)) {
        return messagePage(c, 403, '这次操作没有生效', {
          code: 'origin_denied',
          message: friendlyMessage({ code: 'origin_denied', message: '' }) ?? '',
          problems: [],
        })
      }
      if (!gate.authed(c)) return gate.login(c)
      const form = await readLimitedForm(c, o.maxBytes ?? SMALL_FORM_MAX_BYTES, o.maxParts)
      if (!form.ok) {
        const tooLarge =
          (form.error.details as { reason?: string } | undefined)?.reason === TOO_LARGE
        return messagePage(c, tooLarge ? 413 : 400, '没有处理', pageError(form.error))
      }
      return handler(c, form.data)
    })

  /** 能选进写入名单的角色：开了 data_put 能力、能进这个项目。 */
  const writerChoices = async (workspace: string): Promise<WriterChoice[]> => {
    if (!deps.principals) return []
    const listed = await deps.principals.list()
    if (!listed.ok) return []
    return listed.data.roles
      .filter((r) => r.role?.can.includes('data_put') && r.role.workspaces.includes(workspace))
      .map((r) => ({ id: r.id, name: hide(r.role?.name ?? r.id) }))
  }

  // ---------- 表单 ↔ 服务 ----------

  const formOf = (form: FormValues): SourceFormValues => ({
    id: (formValue(form, 'id') ?? '').trim(),
    name: formValue(form, 'name') ?? '',
    origin: formValue(form, 'origin') ?? '',
    kind: formValue(form, 'kind') === 'push' ? 'push' : 'probe',
    retention_days: (formValue(form, 'retention_days') ?? '').trim(),
    max_samples: (formValue(form, 'max_samples') ?? '').trim(),
    writers: form.get('writers') ?? [],
    expect_every_minutes: (formValue(form, 'expect_every_minutes') ?? '').trim(),
    url: (formValue(form, 'url') ?? '').trim(),
    every_minutes: (formValue(form, 'every_minutes') ?? '').trim(),
    authorization: (formValue(form, 'authorization') ?? '').trim(),
    expect_status: (formValue(form, 'expect_status') ?? '').trim(),
    expect_text: formValue(form, 'expect_text') ?? '',
  })

  // 即使因别的字段先被拒，也不能把误贴的密钥或带密码的网址送回浏览器。
  const redisplay = (v: SourceFormValues): SourceFormValues => ({
    ...v,
    name: hide(v.name),
    url: parseWakeUrl(v.url).ok ? hide(v.url) : '',
    authorization: wakeSecretPath(v.authorization) === null ? '' : v.authorization,
    expect_text: hide(v.expect_text),
  })

  const valuesOf = (file: SourceFile): SourceFormValues => ({
    id: '',
    name: file.name,
    origin: file.origin,
    kind: file.probe ? 'probe' : 'push',
    retention_days: String(file.retention_days),
    max_samples: String(file.max_samples),
    writers: [...(file.writers ?? [])],
    expect_every_minutes:
      file.expect_every_minutes === undefined ? '' : String(file.expect_every_minutes),
    url: file.probe?.url ?? '',
    every_minutes: String(file.probe?.every_minutes ?? 5),
    authorization: file.probe?.authorization ?? '',
    expect_status: (file.probe?.expect_status ?? []).join(' '),
    expect_text: file.probe?.expect_text ?? '',
  })

  /**
   * 表单 → 数据源文件内容（整份）。数字只做"是不是整数"的转换，取值范围由服务裁决；转不成的在页面上直接提示。
   * 选了哪种"数据怎么来"就只带那一种的设置，另一种填过的格子忽略。
   */
  const rawOf = (
    v: SourceFormValues,
    workspace: string,
    origin: string,
  ): { raw: Record<string, unknown>; problems: SourceProblems } => {
    const problems: SourceProblems = new Map()
    const int = (key: keyof SourceFormValues, text: string): number | undefined => {
      if (text === '') return undefined
      if (/^\d{1,7}$/.test(text)) return Number(text)
      problems.set(key, ['请填整数'])
      return undefined
    }
    if (origin !== 'internal' && origin !== 'external') problems.set('origin', ['请选择内部或外部'])
    const raw: Record<string, unknown> = { name: v.name, workspace, origin }
    if (v.kind === 'probe' && v.authorization && wakeSecretPath(v.authorization) === null) {
      problems.set('authorization', [
        '只能填 secret:// 开头的存放位置，不能直接填密钥。请先在终端用 raindown secrets set 存好，再填存放位置。',
      ])
    }
    const days = int('retention_days', v.retention_days)
    if (days !== undefined) raw.retention_days = days
    const max = int('max_samples', v.max_samples)
    if (max !== undefined) raw.max_samples = max
    if (v.kind === 'push') {
      raw.writers = v.writers
      const every = int('expect_every_minutes', v.expect_every_minutes)
      if (every !== undefined) raw.expect_every_minutes = every
    } else {
      const probe: Record<string, unknown> = { url: v.url }
      const every = int('every_minutes', v.every_minutes)
      if (every !== undefined) probe.every_minutes = every
      if (v.authorization) probe.authorization = v.authorization
      if (v.expect_status) {
        const codes = v.expect_status.split(/[\s,，、]+/).filter(Boolean)
        if (codes.every((s) => /^\d{3}$/.test(s))) probe.expect_status = codes.map(Number)
        else problems.set('expect_status', ['状态码要写三位数字，用空格分开，例如 200 204'])
      }
      if (v.expect_text) probe.expect_text = v.expect_text
      raw.probe = probe
    }
    return { raw, problems }
  }

  /** 服务报的逐项问题按表单项归位，说明换成网页说法。 */
  const problemsOf = (error: Failure): SourceProblems => {
    const map: SourceProblems = new Map()
    const add = (key: string, text: string) => map.set(key, [...(map.get(key) ?? []), hide(text)])
    if (error.code === 'source_exists') add('id', DUPLICATE_ID)
    const problems = (error.details as { problems?: unknown } | undefined)?.problems
    if (Array.isArray(problems)) {
      for (const p of problems) {
        if (p === null || typeof p !== 'object') continue
        const { path, message } = p as { path?: unknown; message?: unknown }
        if (typeof message !== 'string') continue
        const key = typeof path === 'string' ? fieldOf(path) : ''
        add(key, message === '已经存在' ? DUPLICATE_ID : sourceWords(message))
      }
    }
    return map
  }

  // ---------- 读模型 ----------

  const stateOf = (s: SourceDetailData['status']): SourceStateView | null =>
    s === null ? null : (s as SourceStateView)

  const sampleText = (source: DataSource, text: string) =>
    hide(
      sanitizeExternal(
        externalExit(
          { kind: 'user' },
          {
            text,
            object: source.id,
            provenance:
              source.origin === 'external'
                ? { external: true, via: [`source:${source.id}`] }
                : undefined,
          },
        ),
      ),
    )

  const sampleRows = (source: DataSource): SampleRow[] => {
    const store = deps.store()
    const samples = store.read(snapshotOf(source), { descending: true, limit: SAMPLES_SHOWN })
    return samples.map((s): SampleRow => {
      const probe = probeFacts(s.probe)
      const httpStatus = typeof s.probe?.http_status === 'number' ? s.probe.http_status : null
      const ms = typeof s.probe?.duration_ms === 'number' ? s.probe.duration_ms : 0
      return {
        row: s.row,
        at: new Date(s.received_at).toISOString(),
        by: probe ? (probe.manual ? 'manual' : 'planned') : s.writer,
        status: s.status,
        probe: probe ? probeResultText(probe.code, httpStatus, ms) : null,
        subject: s.subject === null ? null : sampleText(source, s.subject),
        value: s.value,
        fields: s.fields === null ? null : sampleText(source, JSON.stringify(s.fields, null, 2)),
        text: s.text === null ? null : sampleText(source, s.text),
      }
    })
  }

  /** 失败中的对象名：每个对象取有效采样里最近的一条的原文；整体（没写对象）为 null。 */
  const failingNames = (source: DataSource, keys: readonly string[]): (string | null)[] => {
    const store = deps.store()
    const whole = subjectKey(undefined)
    return keys.map((key) => {
      if (key === whole) return null
      const [latest] = store.read(snapshotOf(source), {
        subject_key: key,
        descending: true,
        limit: 1,
      })
      return latest?.subject ? sampleText(source, latest.subject) : null
    })
  }

  const sourceModel = async (
    id: string,
    detail: SourceDetailData,
    extra: Partial<SourcePageModel> & { retryUpload?: string } = {},
  ): Promise<SourcePageModel> => {
    const file = detail.source
    const names = await projectNames()
    const roles = roleNames(await readRoles(deps.home), hide)
    // 标题、来源标记和采样必须来自同一份配置，不能在两次读取之间混入另一种来源。
    const source = file ? dataSourceOf(id, file) : null
    const status = stateOf(detail.status)
    const rows = source ? sampleRows(source) : []
    return {
      id,
      name: file ? hide(sanitizeExternal(file.name)) : null,
      workspace: file?.workspace ?? null,
      project: file ? names.of(file.workspace) : null,
      origin: file?.origin ?? null,
      kind: file ? (file.probe ? 'probe' : 'push') : null,
      retention_days: file?.retention_days ?? null,
      probe: file?.probe
        ? { url: hide(file.probe.url), every_minutes: file.probe.every_minutes }
        : null,
      fileProblems: detail.problems.map((p) => hide(names.inText(sourceWords(p.message)))),
      status,
      failing:
        source && status?.state === 'failing' ? failingNames(source, status.failing_subjects) : [],
      samples: rows,
      keys: detail.keys.map((k) => ({
        id: k.id,
        note: k.note === undefined ? null : hide(k.note),
        issued_at: k.issued_at,
        last_used_at: k.last_used_at,
        revoked_at: k.revoked_at,
      })),
      usedBy: detail.used_by.map((u) => ({ ...u, name: roles.get(u.role) ?? u.role })),
      values: file ? valuesOf(file) : emptySourceForm(),
      writers: file ? await writerChoices(file.workspace) : [],
      problems: new Map(),
      upload: '',
      once: {
        probe: newOnce(source, 'probe'),
        upload: extra.retryUpload ?? newOnce(source, 'upload'),
        issue: newOnce(source, 'issue'),
      },
      issueNote: '',
      notice: null,
      error: null,
      now: deps.now(),
      ...extra,
    }
  }

  /** 数据源找不到：分清是没有，还是数据源目录没读到。 */
  const sourceGone = (c: Context) =>
    deps.sources.readable()
      ? gate.page(c, <SourceNotFoundPage />, 404)
      : gate.page(c, <SourceUnreadPage />, 503)

  /** 全部数据源；没读到时为 null，不当成没有。 */
  const allSources = async () => {
    if (!deps.sources.readable()) return null
    const listed = await deps.sources.list({ kind: 'user' }).catch(() => null)
    return listed?.ok ? listed.data.sources : null
  }
  /** 设置写错、读不出项目的那几个。 */
  const brokenOf = (sources: Awaited<ReturnType<typeof allSources>>) =>
    (sources ?? []).filter((s) => s.name === null).map((s) => s.id)

  /** 渲染数据源页；数据源不存在时 404。 */
  const sourcePage = async (
    c: Context,
    id: string,
    status: number,
    extra: Partial<SourcePageModel> & { retryUpload?: string } = {},
  ) => {
    if (!deps.sources.readable()) return sourceGone(c)
    const shown = await deps.sources.show(id)
    if (!shown.ok) return sourceGone(c)
    const model = await sourceModel(id, shown.data, extra)
    return gate.page(c, <SourcePage model={model} />, status)
  }

  // ---------- 项目列表与项目页 ----------

  /** 本地日期加减天数（按日历走，夏令时长短日不影响）。 */
  const shiftDate = (date: string, days: number): string => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number]
    const shifted = new Date(0)
    shifted.setUTCFullYear(y, m - 1, d + days)
    return shifted.toISOString().slice(0, 10)
  }
  const today = () => localDate(new Date(deps.now()))
  const reportTime = () => deps.reportTime?.() ?? '08:30'
  /** 最近 7 天（不含今天）里有日报的日期，新的在前；没接上日报时为 null。 */
  const recentReports = (): string[] | null => {
    const reports = deps.reports
    if (!reports) return null
    const t = today()
    return Array.from({ length: REPORT_DAYS }, (_, i) => shiftDate(t, -(i + 1))).filter(
      (d) => reports.stored(d) !== null,
    )
  }

  app.get('/projects', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const names = await projectNames()
    const all = await allSources()
    const sources = all ?? []
    const pending = deps.ledger.listSuggestions({ state: 'pending' })
    const board = await deps.board?.count()
    const projects: ProjectRow[] = names.refs.map((ref) => {
      const mine = sources.filter((s) => s.workspace === ref)
      const suggestions = pending.filter((s) => s.workspace === ref).length
      const tasks = board?.project(ref)
      return {
        ref,
        name: names.of(ref),
        sources: all === null ? null : mine.length,
        failing: mine.filter((s) => s.status?.state === 'failing').length,
        interrupted: mine.filter((s) => s.status?.state === 'interrupted').length,
        suggestions,
        waiting: tasks === undefined ? null : tasks.waiting + suggestions,
        doing: tasks?.doing ?? null,
      }
    })
    return gate.page(
      c,
      <ProjectsPage
        model={{
          projects,
          notice: recall(c, '/projects'),
          broken: brokenOf(all),
          unread: all === null,
          reports: deps.reports !== undefined,
        }}
      />,
      200,
      board?.waiting,
    )
  })

  /** 这个项目里等你的和进行中的任务，和看板上筛了这个项目时一样。 */
  const projectTasks = async (ref: string): Promise<ProjectModel['tasks']> => {
    if (!deps.board) return null
    const { cards, runs, chats } = await deps.board.read(ref)
    const base = (t: (typeof cards)[number]) => ({
      id: t.id,
      goal: t.goal,
      who: t.who,
      at: t.updated_at,
      evidence_failed: t.evidence_failed,
    })
    return {
      runs,
      chats,
      waiting: cards
        .filter((t) => t.column === 'waiting_you')
        .map((t) => ({
          ...base(t),
          asked_on_platform: t.asked_on_platform === true,
          ask: waitingAsk(t),
        })),
      doing: cards.filter((t) => t.column === 'doing').map(base),
    }
  }

  const projectPage = async (
    c: Context,
    ref: string,
    name: string,
    more: Parameters<typeof projectPlaybooks>[2] & { status?: number; notice?: Notice } = {},
  ) => {
    const sources = await allSources()
    const roles = roleNames(await readRoles(deps.home), hide)
    const names = await projectNames()
    const suggestions = await Promise.all(
      deps.ledger.listSuggestions({ workspace: ref, state: 'pending' }).map(async (s) => ({
        id: s.id,
        // 含外部内容的建议在项目页只给编号，全文在建议页看（与看板一致）。
        goal: (await suggestionName({ ...deps, hide }, s, names)).goal,
        by: roles.get(s.by) ?? s.by,
        at: s.created_at,
      })),
    )
    return gate.page(
      c,
      <ProjectPage
        model={{
          ref,
          name,
          entry: (await deps.entry?.(ref)) ?? null,
          tasks: await projectTasks(ref),
          broken: brokenOf(sources),
          sources:
            sources === null
              ? null
              : sources
                  .filter((s) => s.workspace === ref)
                  .flatMap((s) =>
                    s.name === null || s.origin === null || s.kind === null
                      ? []
                      : [
                          {
                            id: s.id,
                            name: hide(sanitizeExternal(s.name)),
                            origin: s.origin,
                            kind: s.kind,
                            status: s.status as SourceStateView | null,
                          },
                        ],
                  ),
          suggestions,
          playbooks:
            deps.flows === undefined
              ? null
              : redactDeep(await projectPlaybooks({ ...deps, knowledge }, ref, more), hide),
          outcomes: deps.outcomes ? await deps.outcomes.project(ref) : null,
          reports: recentReports(),
          reportTime: reportTime(),
          notice: more.notice ?? recall(c, ref),
          now: deps.now(),
        }}
      />,
      more.status ?? 200,
    )
  }

  // ---------- 岗位和做法的开关（add-playbook-flows F3） ----------

  const items = (
    path: string,
    known: (field: string) => boolean,
    handler: (
      c: Context,
      form: FormValues,
      at: { ref: string; name: string; now: WorkspaceItemsRead },
    ) => Promise<Response>,
  ) =>
    write(
      path,
      async (c, form) => {
        const ref = refOf(c)
        const names = await projectNames()
        const now = names.refs.includes(ref) ? readWorkspaceItemsSync(deps.home, ref) : null
        if (now === null) return gate.page(c, <ProjectNotFoundPage />, 404)
        if ([...form.keys()].some((k) => !known(k)))
          return messagePage(c, 400, '没有保存', badForm('保存'))
        return handler(c, form, { ref, name: names.of(ref), now })
      },
      { maxParts: POSTS_FORM_PARTS_MAX },
    )
  if (deps.flows) {
    const { flows } = deps
    const NOT_RECORDED: Notice = { title: '已经生效，只是没能记进历史', lines: [] }
    const playbooksOf = (ref: string) => projectPlaybooks({ ...deps, flows, knowledge }, ref)
    items(
      '/projects/:id/playbooks/post',
      (k) => k === 'version' || k === DRAFTS_FIELD || isPostField(k),
      async (c, form, at) => {
        const changed = changedPosts(
          new Map([...form.keys()].map((k) => [k, formValue(form, k) ?? ''])),
        )
        const refused = (status: number, unsaved: string, drafts = changed) =>
          projectPage(c, at.ref, at.name, { status, drafts, unsaved })
        const before = await playbooksOf(at.ref)
        const people = new Set(before?.people.map((p) => p.id))
        const wrongIn = ({ post, who }: PostDraft): string | null => {
          const picked = who.filter((id) => id !== '')
          const gap = who.indexOf('')
          return !before?.posts.some((p) => p.post === post)
            ? `${post} 岗位已经没有做法用到了`
            : gap >= 0
              ? `第 ${gap + 1} 个还空着。先选上它，或者把后面的往前挪`
              : new Set(picked).size < picked.length
                ? '同一个 bot 选了两次，每个只选一次'
                : picked.some((id) => !people.has(id))
                  ? '有选的 bot 进不了这个项目，请换一个'
                  : null
        }
        const checked = changed.map((d) => ({ ...d, message: wrongIn(d) }))
        if (checked.some((d) => d.message !== null))
          return refused(400, '有岗位没填对，这次都没有保存。选好的都还在', checked)
        const r = await saveWorkspaceItems(
          deps.home,
          at.ref,
          changed.map(({ post, who }) => ({
            ...{ section: 'posts', item: post },
            next: who.length === 0 ? null : who,
          })),
          formValue(form, 'version') ?? '',
          () => ok(null),
        )
        if (!r.ok)
          return refused(
            statusOf(r.error.code, r.error.kind),
            r.error.code === 'chat_changed'
              ? '岗位刚才变了，这次没有保存。下面是最新的，请看过再改'
              : hide(webWording(r.error.message)),
          )
        await deps.everySync?.()
        const stuck = new Set(
          before?.pages?.flatMap(({ use }) => (use.missing.length > 0 ? [use.page] : [])),
        )
        const now = await playbooksOf(at.ref)
        const notice: Notice = {
          title: r.data.recorded ? '岗位已保存' : NOT_RECORDED.title,
          lines: [],
          links: (now?.pages ?? []).flatMap(({ use, title }) =>
            stuck.has(use.page) && use.missing.length === 0
              ? [{ text: `“${title}”能开始了`, href: `#${playbookAnchor(use.page)}` }]
              : [],
          ),
        }
        return c.redirect(projectHref(at.ref, keep(at.ref, notice)), 303)
      },
    )
    items(
      '/projects/:id/playbooks/switch',
      (k) => SWITCH_FIELDS.has(k),
      async (c, form, at) => {
        const page = formValue(form, 'page') ?? ''
        const [what, to] = [formValue(form, 'what'), formValue(form, 'to')]
        if ((what !== 'auto' && what !== 'entry') || (to !== 'on' && to !== 'off'))
          return messagePage(c, 400, '没有保存', badForm('保存'))
        const own = Object.hasOwn(at.now.playbooks, page) ? at.now.playbooks[page] : undefined
        const next = nextSwitch(own, what, to === 'on' ? localIsoTime(new Date(deps.now())) : null)
        // 占着写锁再看一遍：他看到的那一页改过、删了重建过，就不算打开的是它。
        const check = async (): Promise<Result<unknown>> => {
          if (to === 'off') return ok(null)
          const use = await playbookUse({ ...deps, flows }, await knowledge.take(), at.ref, page)
          if (use === null || use.plan === null || use.plan !== formValue(form, 'plan'))
            return fail(
              'failure',
              'flow_changed',
              '这一页做法刚才变了，这次没有打开。下面已是最新状态，请看过再点',
            )
          const lacks = what === 'entry' ? lacksForEntry(use) : use.missing
          return use[what] !== null && lacks.length === 0
            ? ok(null)
            : fail(
                'failure',
                'flow_changed',
                '这一页现在还不能开始，所以没有打开。先照那一页旁边写的补上',
              )
        }
        const edit = { section: 'playbooks', item: page, next } as const
        const seen = formValue(form, 'version') ?? ''
        const r = await saveWorkspaceItems(deps.home, at.ref, [edit], seen, check)
        const drafts = carriedPosts(carriedDrafts(form))
        if (!r.ok)
          return projectPage(c, at.ref, at.name, {
            status: statusOf(r.error.code, r.error.kind),
            drafts,
            problem:
              r.error.code === 'chat_changed'
                ? '项目设置刚才变了，这次没有生效。下面已是最新状态，请看过再点'
                : hide(webWording(r.error.message)),
          })
        await deps.everySync?.()
        const notice = r.data.recorded ? null : NOT_RECORDED
        if (drafts.length > 0)
          return projectPage(c, at.ref, at.name, { drafts, ...(notice ? { notice } : {}) })
        const ticket = notice === null ? undefined : keep(at.ref, notice)
        return c.redirect(`${projectHref(at.ref, ticket)}#${playbookAnchor(page)}`, 303)
      },
    )
  }

  // ---------- 新建项目（add-workspace-create） ----------

  const newProjectPage = (
    c: Context,
    status: number,
    values: ProjectFormValues,
    problems: SourceProblems = new Map(),
    error: PageError | null = null,
  ) =>
    gate.page(
      c,
      <NewProjectPage
        model={{
          // 即使因别的格子被拒，误贴的密钥也不送回浏览器。
          values: {
            ...values,
            id: hide(values.id),
            name: hide(values.name),
            description: hide(values.description),
            repos: hide(values.repos),
          },
          problems,
          error,
        }}
      />,
      status,
    )

  // 在 `/projects/:id` 之前登记：`new` 不能当项目标识（写入函数拒绝）。
  app.get('/projects/new', (c) =>
    gate.authed(c) ? newProjectPage(c, 200, emptyProjectForm()) : gate.login(c),
  )

  write('/projects', async (c, form) => {
    const values: ProjectFormValues = {
      id: (formValue(form, 'id') ?? '').trim(),
      name: formValue(form, 'name') ?? '',
      description: formValue(form, 'description') ?? '',
      repos: formValue(form, 'repos') ?? '',
      kind: formValue(form, 'kind') ?? 'product',
    }
    if ([...form.keys()].some((k) => !PROJECT_FORM_FIELDS.has(k))) {
      return newProjectPage(c, 400, values, new Map(), badForm('新建'))
    }
    const r = await deps.createProject({ ...values, repos: values.repos.split(/\r?\n/) })
    if (r.ok) {
      const ticket = keep(r.data.ref, { title: '项目已建好', lines: [] })
      return c.redirect(projectHref(r.data.ref, ticket), 303)
    }
    const problems: SourceProblems = new Map()
    const add = (key: string, text: string) =>
      problems.set(key, [...(problems.get(key) ?? []), hide(text)])
    if (r.error.code === 'workspace_exists') add('id', DUPLICATE_ID)
    if (r.error.code === 'invalid_workspace') {
      const found = (r.error.details as { problems: { path: string; message: string }[] }).problems
      for (const p of found) add(p.path.split('.')[0] ?? '', p.message)
    }
    return newProjectPage(
      c,
      statusOf(r.error.code, r.error.kind),
      values,
      problems,
      pageError(r.error),
    )
  })

  app.get('/projects/:id', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const ref = refOf(c)
    const projects = await projectNames()
    if (!projects.refs.includes(ref)) {
      return gate.page(c, <ProjectNotFoundPage />, 404)
    }
    return projectPage(c, ref, projects.of(ref))
  })

  // ---------- 日报页 ----------

  if (deps.reports) {
    const reports = deps.reports
    // 导航里的"日报"：打开最近的一份；一份都没有时说明什么时候会有。
    app.get('/reports', async (c) => {
      if (!gate.authed(c)) return gate.login(c)
      const latest = reports.latest()
      return latest
        ? c.redirect(`/ui/reports/${latest.date}`, 303)
        : gate.page(c, <NoReportPage reportTime={reportTime()} />)
    })
    app.get('/reports/:date', async (c) => {
      if (!gate.authed(c)) return gate.login(c)
      const date = c.req.param('date') ?? ''
      // 只认真实存在的日历日期（2026-02-30 这类转回来对不上的不认）。
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || shiftDate(date, 0) !== date) {
        return gate.page(c, <ReportNotFoundPage />, 404)
      }
      const t = today()
      const isToday = date === t
      const report = isToday ? await reports.today() : date > t ? null : reports.stored(date)
      // 名字取现在的设置（日报只存标识）；读不出名字的只写标识。数据源目录读不出时列表会抛错，
      // 日报照样显示（写资料不足），名字全部退回标识。
      const names = new Map<string, string>()
      if (report) {
        for (const s of (await allSources()) ?? []) {
          if (s.name !== null) names.set(s.id, hide(sanitizeExternal(s.name)))
        }
      }
      return gate.page(
        c,
        <ReportPage
          model={{
            date,
            today: isToday,
            report,
            prev: date === '0000-01-01' ? null : shiftDate(date, -1),
            next: date >= t ? null : shiftDate(date, 1),
            latest: report ? null : (reports.latest()?.date ?? null),
            reportTime: reportTime(),
            projects: await projectNames(),
            names,
            titles: new Map(Object.entries(reports.taskTitles(report))),
            questions: new Map(Object.entries(reports.taskQuestions(report))),
            changes: new Map(Object.entries(await reports.knowledgeChanges(report))),
            pages: new Map(Object.entries(await reports.playbookTitles(report))),
            outcomes: report?.outcomes
              ? (deps.outcomes?.report(report.outcomes.map((o) => o.record)) ?? new Map())
              : new Map(),
          }}
        />,
      )
    })
  }

  // ---------- 新建数据源 ----------

  const newSourcePage = async (
    c: Context,
    ref: string,
    project: string,
    status: number,
    values: SourceFormValues,
    problems: SourceProblems,
    error: PageError | null,
  ) =>
    gate.page(
      c,
      <NewSourcePage
        model={{
          ref,
          project,
          values: redisplay(values),
          writers: await writerChoices(ref),
          problems,
          error,
        }}
      />,
      status,
    )

  app.get('/projects/:id/sources/new', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const ref = refOf(c)
    const projects = await projectNames()
    if (!projects.refs.includes(ref)) {
      return gate.page(c, <ProjectNotFoundPage />, 404)
    }
    return newSourcePage(c, ref, projects.of(ref), 200, emptySourceForm(), new Map(), null)
  })

  const badForm = (what: '新建' | '保存'): PageError => ({
    code: 'invalid_arguments',
    message: `提交的内容格式不对，这次没有${what}。请刷新页面后再试。`,
    problems: [],
  })
  /** 逐项问题的总数（页顶写"有 N 项没填对"）。 */
  const problemCount = (problems: SourceProblems) =>
    [...problems.values()].reduce((n, list) => n + list.length, 0)
  const notFilled = (problems: SourceProblems, what: '新建' | '保存'): PageError => ({
    code: 'invalid_data_source',
    message: `有 ${problemCount(problems)} 项没填对，这次没有${what}。请按下面的红字改好后再试。`,
    problems: [],
  })
  const unknownFields = (form: FormValues, allowed: Set<string>) =>
    [...form.keys()].filter((k) => !allowed.has(k))

  write(
    '/projects/:id/sources',
    async (c, form) => {
      const ref = refOf(c)
      const projects = await projectNames()
      if (!projects.refs.includes(ref)) {
        return gate.page(c, <ProjectNotFoundPage />, 404)
      }
      const values = formOf(form)
      if (unknownFields(form, SOURCE_FORM_FIELDS).length > 0) {
        return newSourcePage(c, ref, projects.of(ref), 400, values, new Map(), badForm('新建'))
      }
      const { raw, problems } = rawOf(values, ref, values.origin)
      if (problems.size > 0) {
        return newSourcePage(
          c,
          ref,
          projects.of(ref),
          422,
          values,
          problems,
          notFilled(problems, '新建'),
        )
      }
      const r = await deps.sources.add(values.id, raw)
      if (!r.ok) {
        const fields = problemsOf(r.error)
        return newSourcePage(
          c,
          ref,
          projects.of(ref),
          statusOf(r.error.code, r.error.kind),
          values,
          fields,
          fields.size > 0 ? notFilled(fields, '新建') : pageError(r.error),
        )
      }
      const ticket = keep(values.id, { title: '数据源已建好', lines: [] })
      return c.redirect(sourceHref(values.id, ticket), 303)
    },
    { maxParts: SOURCE_FORM_PARTS_MAX },
  )

  // ---------- 数据源页 ----------

  app.get('/sources/:id', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const id = c.req.param('id') ?? ''
    return sourcePage(c, id, 200, { notice: recall(c, id) })
  })

  // 修改：整份覆盖（后写的为准）。项目与来源取页面打开时显示的那份，服务按现有文件核对，不同就拒绝。
  write(
    '/sources/:id',
    async (c, form) => {
      const id = c.req.param('id') ?? ''
      const shown = await deps.sources.show(id)
      if (!shown.ok) return sourceGone(c)
      const file = shown.data.source
      if (file === null) return sourcePage(c, id, 409, { error: pageError(invalidFile()) })
      const values = { ...formOf(form), id: '', origin: file.origin }
      if (unknownFields(form, SOURCE_FORM_FIELDS).length > 0) {
        return sourcePage(c, id, 400, { draft: redisplay(values), error: badForm('保存') })
      }
      const { raw, problems } = rawOf(values, file.workspace, file.origin)
      if (problems.size > 0) {
        return sourcePage(c, id, 422, {
          draft: redisplay(values),
          problems,
          error: notFilled(problems, '保存'),
        })
      }
      const r = await deps.sources.edit(id, raw)
      if (!r.ok) {
        if (r.error.code === 'not_found') return sourceGone(c)
        const fields = problemsOf(r.error)
        return sourcePage(c, id, statusOf(r.error.code, r.error.kind), {
          draft: redisplay(values),
          problems: fields,
          error: fields.size > 0 ? notFilled(fields, '保存') : pageError(r.error),
        })
      }
      const ticket = keep(id, { title: '设置已保存', lines: [] })
      return c.redirect(sourceHref(id, ticket), 303)
    },
    { maxParts: SOURCE_FORM_PARTS_MAX },
  )

  const invalidFile = (): Failure => ({
    kind: 'failure',
    code: 'invalid_data_source',
    message: '',
  })

  /**
   * 一次性随机值的公共判断：没有、不属于这个数据源或这种表单 → 409 表单过期；上一次还没结束 → 202；
   * 已经做完 → 回到上次的结果（不再做一遍）。返回 null 表示可以做，且已标成"正在做"。
   */
  const claimOnce = async (
    c: Context,
    id: string,
    kind: OnceKind,
    value: string,
    what: string,
  ): Promise<Response | null> => {
    const once = onces.get(value)
    const expired = () =>
      sourcePage(c, id, 409, {
        error: {
          code: 'form_expired',
          message: `这一页已经过期，这次没有${what}。请看下面的最新状态，需要的话再点一次。`,
          problems: [],
        },
      })
    if (!once || once.source.id !== id || once.kind !== kind) return expired()
    if (once.state === 'pending') {
      return gate.page(c, <PendingPage source={id} what={what} />, 202)
    }
    if (once.state === 'done') {
      if (kind === 'issue' && once.key) {
        c.header('Cache-Control', 'no-store')
        return gate.page(
          c,
          <KeyIssuedPage
            source={id}
            keyId={once.key.id}
            file={hide(once.key.file)}
            secret={null}
          />,
        )
      }
      const ticket = keep(id, {
        title: `刚才已经${what}过了，这次没有重复操作`,
        lines: ['最新结果见下面。'],
      })
      return c.redirect(sourceHref(id, ticket), 303)
    }
    once.state = 'pending'
    // 同名重建可能换了项目或来源。上传在写入前的那次读取中核对。
    if (kind !== 'upload') {
      const read = await readSource(deps.home, id)
      if (read.state !== 'ok' || !sameSourceIdentity(once.source, read.source)) {
        onces.delete(value)
        return expired()
      }
    }
    return null
  }
  /** 没做成：这个随机值可以再用（什么也没发生过）。 */
  const releaseOnce = (value: string) => {
    const once = onces.get(value)
    if (once) once.state = 'fresh'
  }
  const finishOnce = (value: string, key?: KeyDone) => {
    const once = onces.get(value)
    if (once) {
      once.state = 'done'
      if (key) once.key = key
    }
  }

  // ---------- 再探一次 ----------

  write('/sources/:id/probe', async (c, form) => {
    const id = c.req.param('id') ?? ''
    const value = formValue(form, '_once') ?? ''
    const held = await claimOnce(c, id, 'probe', value, '探测')
    if (held) return held
    if (probing.has(id)) {
      releaseOnce(value)
      return sourcePage(c, id, 409, {
        error: {
          code: 'probe_running',
          message: '这个数据源正在探测，这次没有重复探测。等 10 秒左右刷新页面，看最新一条数据。',
          problems: [],
        },
      })
    }
    if (!deps.probe) {
      releaseOnce(value)
      return sourcePage(c, id, 503, {
        error: {
          code: 'probe_unavailable',
          message: '现在没法探测：Raindown 的探测没有启动。请重启 Raindown 后再试。',
          problems: [],
        },
      })
    }
    probing.add(id)
    let r: Result<ProbeSourceResult>
    try {
      r = await deps.probe(id)
    } finally {
      probing.delete(id)
    }
    if (!r.ok) {
      releaseOnce(value)
      if (r.error.code === 'not_found') return sourceGone(c)
      return sourcePage(c, id, statusOf(r.error.code, r.error.kind), { error: pageError(r.error) })
    }
    const { reading } = r.data
    const ticket = keep(id, {
      title: `探了一次，${probeResultText(reading.code, reading.http_status, reading.duration_ms)}`,
      lines: ['这次的结果记成了一条“手动再探”，见下面最近的数据。'],
    })
    finishOnce(value)
    return c.redirect(sourceHref(id, ticket), 303)
  })

  // ---------- 上传 ----------

  /** 一行一条采样：空行跳过；行号从 1 数，说明里只给行号和固定说法，不回显写进来的内容。 */
  const linesOf = (text: string): { samples: unknown[]; problems: string[] } => {
    const samples: unknown[] = []
    const problems: string[] = []
    const lines = text.split('\n')
    for (const [i, line] of lines.entries()) {
      if (line.trim() === '') continue
      if (samples.length + problems.length === SAMPLES_PER_REQUEST_MAX) {
        return { samples, problems: [`一次最多 ${SAMPLES_PER_REQUEST_MAX} 行，请分几次上传`] }
      }
      try {
        samples.push(JSON.parse(line))
      } catch {
        problems.push(`第 ${i + 1} 行不是一条完整的 JSON，请照上面的例子写在一行里`)
      }
    }
    if (samples.length + problems.length === 0) problems.push('没有填数据')
    return { samples, problems }
  }

  /** 收数据口的问题路径 `samples.3.status` → "第 4 条"。 */
  const sampleProblem = (p: { path: string; message: string }): string => {
    const m = /^samples\.(\d+)/.exec(p.path)
    return m ? `第 ${Number(m[1]) + 1} 条：${sourceWords(p.message)}` : sourceWords(p.message)
  }

  write(
    '/sources/:id/upload',
    async (c, form) => {
      const id = c.req.param('id') ?? ''
      const value = formValue(form, '_once') ?? ''
      const text = formValue(form, 'lines') ?? ''
      const held = await claimOnce(c, id, 'upload', value, '上传')
      if (held) return held
      const rejected = (status: number, error: PageError) => {
        releaseOnce(value)
        // 被拒时保留填过的内容（遮蔽疑似密钥），用同一个随机值，改好再交只收一次。
        return sourcePage(c, id, status, {
          error,
          upload: hide(text),
          retryUpload: value,
        })
      }
      // 知识库快照在读数据源之前取好；读数据源之后到写入与判定之间不再等待。
      const writeNow = await deps.prepareWrite()
      // 与收数据口的本人写入同一套判断：数据源存在、文件合法、不是探测类。
      const read = await readSource(deps.home, id, await workspaceRefs())
      if (read.state === 'absent') {
        releaseOnce(value)
        return sourceGone(c)
      }
      if (read.state === 'invalid') {
        return rejected(409, {
          code: 'source_not_writable',
          message: '这个数据源的配置文件有问题，修好之前不收数据，这批没有收下。',
          problems: [],
        })
      }
      if (!sameSourceIdentity(onces.get(value)?.source, read.source)) {
        onces.delete(value)
        return sourcePage(c, id, 409, {
          error: {
            code: 'form_expired',
            message: '数据源的项目或来源变了，这批没有收下。请核对数据源后再上传。',
            problems: [],
          },
        })
      }
      if (read.source.probe) {
        return rejected(409, {
          code: 'source_not_writable',
          message: '这个数据源由 Raindown 按固定地址探测，不接受上传，这批没有收下。',
          problems: [],
        })
      }
      const tooLarge = () =>
        rejected(413, {
          code: 'body_too_large',
          message: `整批数据超过 ${DATA_PUT_BODY_MAX_BYTES / 1024} KB，这批没有收下。请分几次上传。`,
          problems: [],
        })
      if (Buffer.byteLength(text) > DATA_PUT_BODY_MAX_BYTES) return tooLarge()
      const lines = linesOf(text)
      if (lines.problems.length > 0) {
        return rejected(422, {
          code: 'invalid_arguments',
          message: '这批数据有问题，整批没有收下。请按下面的说明改好后再上传：',
          problems: lines.problems,
        })
      }
      const parsed = parsePutDataRequest({ samples: lines.samples }, deps.now())
      if (!parsed.ok) {
        const problems = (
          parsed.error.details as { problems?: { path: string; message: string }[] }
        )?.problems
        return rejected(422, {
          code: 'invalid_arguments',
          message: '这批数据有问题，整批没有收下。请按下面的说明改好后再上传：',
          problems: (problems ?? []).map(sampleProblem),
        })
      }
      if (Buffer.byteLength(JSON.stringify(parsed.data)) > DATA_PUT_BODY_MAX_BYTES)
        return tooLarge()
      // 读文件到写入之间没有等待：写入与判定在同一段同步代码里（与收数据口相同）。
      if (deps.stopping?.()) return c.text('Raindown 正在停止，这批数据没有收下，请稍后重试。', 503)
      const put = writeNow(read.source, parsed.data.samples)
      const ticket = keep(id, {
        title: `已收下 ${put.count} 条数据`,
        lines: put.judged ? [] : put.note ? [sourceWords(put.note)] : [],
      })
      finishOnce(value)
      return c.redirect(sourceHref(id, ticket), 303)
    },
    { maxBytes: DATA_PUT_FORM_MAX_BYTES },
  )

  // ---------- 接入密钥 ----------

  /** 签发：一次性随机值同步标成"正在签发"后才调服务；成功直接返回结果页（不缓存），明文只在这一次。 */
  write('/sources/:id/keys', async (c, form) => {
    const id = c.req.param('id') ?? ''
    c.header('Cache-Control', 'no-store')
    const value = formValue(form, '_once') ?? ''
    const held = await claimOnce(c, id, 'issue', value, '签发')
    if (held) return held
    const note = (formValue(form, 'note') ?? '').trim()
    const req = sourceKeyIssueRequest.safeParse(note ? { note } : {})
    if (!req.success) {
      releaseOnce(value)
      return sourcePage(c, id, 422, {
        error: {
          code: 'invalid_arguments',
          message: '备注最多写 200 个字，这次没有签发接入密钥。请缩短后再试。',
          problems: [],
        },
      })
    }
    const r = await deps.sources.issueKey(id, req.data.note)
    if (!r.ok) {
      releaseOnce(value)
      if (r.error.code === 'not_found') return sourceGone(c)
      const files = (r.error.details as { files_not_removed?: unknown } | undefined)
        ?.files_not_removed
      return sourcePage(c, id, statusOf(r.error.code, r.error.kind), {
        error: {
          ...pageError(r.error),
          ...(r.error.code === 'credential_not_issued'
            ? {
                message:
                  Array.isArray(files) && files.length
                    ? '接入密钥没有签发成功。请先手动删除下面的残留文件，再重新签发。'
                    : '接入密钥没有签发成功，也没有留下记录。请检查 Raindown 数据文件夹能不能写入，再点“签发一把接入密钥”。',
              }
            : {}),
          problems: Array.isArray(files)
            ? files.filter((f): f is string => typeof f === 'string').map(hide)
            : [],
        },
        issueNote: hide(note),
      })
    }
    const { key, secret, credential_file } = r.data
    finishOnce(value, { id: key.id, file: credential_file })
    // 明文原样显示（遮蔽会把它换成标记）；其余文字照常遮蔽。
    return gate.page(
      c,
      <KeyIssuedPage source={id} keyId={key.id} file={hide(credential_file)} secret={secret} />,
    )
  })

  write('/sources/:id/keys/:key/revoke', async (c) => {
    const id = c.req.param('id') ?? ''
    const keyId = c.req.param('key') ?? ''
    const shown = await deps.sources.show(id)
    if (!shown.ok) return sourceGone(c)
    // 只撤这个数据源自己的密钥；编号对不上与不存在同样处理。
    if (!shown.data.keys.some((k) => k.id === keyId)) {
      return sourcePage(c, id, 404, {
        error: {
          code: 'not_found',
          message: '这把密钥不属于这个数据源，或者已经不存在了。请看下面最新的密钥列表。',
          problems: [],
        },
      })
    }
    const r = await deps.sources.revokeKey(keyId)
    if (!r.ok)
      return sourcePage(c, id, statusOf(r.error.code, r.error.kind), { error: pageError(r.error) })
    const left = keyFilesLeft([keyId])
    const ticket = keep(id, {
      title: `接入密钥 ${keyId} 已撤销`,
      lines: [
        '拿着它的系统已经不能再送数据，不会删掉已经收下的数据。',
        ...(left.length > 0
          ? [
              '下面这个密钥文件没能自动删掉。里面的密钥已经失效，但文件里还留着内容，请你自己把文件删掉：',
            ]
          : []),
      ],
      files: left,
    })
    return c.redirect(sourceHref(id, ticket), 303)
  })

  /** 撤销后还留在磁盘上的密钥文件（按登记的位置现查，删掉了的不列）。 */
  const keyFilesLeft = (ids: readonly string[]): string[] =>
    ids
      .map((k) => deps.keyFile(k))
      .filter((f) => existsSync(f))
      .map(hide)

  // ---------- 删除 ----------

  write('/sources/:id/remove', async (c) => {
    const id = c.req.param('id') ?? ''
    const shown = await deps.sources.show(id)
    if (!shown.ok) return sourceGone(c)
    const workspace = shown.data.source?.workspace ?? null
    const days = shown.data.source?.retention_days ?? null
    const keys = shown.data.keys.map((k) => k.id)
    const r = await deps.sources.remove(id)
    if (!r.ok) {
      if (r.error.code === 'not_found') return sourceGone(c)
      const used = (r.error.details as { used_by?: { role: string }[] } | undefined)?.used_by
      return sourcePage(c, id, statusOf(r.error.code, r.error.kind), {
        error:
          r.error.code === 'source_in_use' && used && used.length > 0
            ? {
                code: 'source_in_use',
                message: `这次没有删除：角色 ${[...new Set(used.map((u) => hide(u.role)))].join('、')} 的自动化规则还在用这个数据源。请先到该角色页去掉相关规则，再回来删除。`,
                problems: [],
              }
            : pageError(r.error),
      })
    }
    const left = keyFilesLeft([...new Set([...keys, ...r.data.revoked_keys])])
    const notice: Notice = {
      title: `数据源 ${id} 已删除`,
      lines: [
        ...(r.data.revoked_keys.length > 0
          ? [`它的 ${r.data.revoked_keys.length} 把接入密钥已一起撤销。`]
          : []),
        retentionText(days),
        ...(left.length > 0
          ? [
              '下面这些密钥文件没能自动删掉。里面的密钥已经失效，但文件里还留着内容，请你自己把文件删掉：',
            ]
          : []),
      ],
      files: left,
    }
    if (workspace && (await workspaceRefs()).includes(workspace)) {
      return c.redirect(projectHref(workspace, keep(workspace, notice)), 303)
    }
    return c.redirect(`/ui/projects?result=${keep('/projects', notice)}`, 303)
  })
}
