import {
  aliasesOf,
  bodyLinks,
  CHECKERS,
  checkText,
  classifyEntryId,
  commitPatrolFiles,
  DEFAULT_NORM_LABELS,
  entryIdToPath,
  externalExit,
  FIELD_WEIGHTS,
  hasUncommitted,
  hideSecrets,
  isCurrent,
  isStale,
  KB_LIMIT_DEFAULT,
  KNOWLEDGE_KIND_TEXT,
  lastAutoApplied,
  listDeliverables,
  listPrincipals,
  localDate,
  PATROL_KINDS,
  type PatrolKind,
  parseFrontmatter,
  patrolHeadCommit,
  patrolSnapshot,
  type RankField,
  type RegisteredSecrets,
  type Result,
  raindownPaths,
  rankDocs,
  rankFieldsOf,
  rankKnowledge,
  readKbFacts,
  sanitizeExternal,
  skillVersionOf,
  supersededById,
  type TrustedEntry,
  withWriteLock,
  writeKnowledge,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { nextBatchAt } from '../outcomes/preview.ts'
import { redactDeep } from '../secrets/redactor.ts'
import type { SuggestionService } from '../suggestions/service.ts'
import { deliverableLabels } from './deliverable-label.ts'
import { friendlyMessage } from './error-text.ts'
import { type FormValues, formValue, readLimitedForm, TOO_LARGE } from './forms.ts'
import { kbErrorText } from './kb-error-text.ts'
import {
  emptyKbForm,
  INTERNAL_TYPE_TEXT,
  type InternalTypeName,
  KB_FORM_FIELDS,
  type KbFormTier,
  type KbFormValues,
  kbFileOf,
  kbFormFrom,
  kbFormOf,
  RESOURCE_KIND_TEXT,
  skillAliases,
} from './knowledge-form.ts'
import { type KbFormModel, KbFormPage, type KbReplacement } from './knowledge-form-views.tsx'
import {
  entryWorkspace,
  type KbSnapshot,
  type ResearchItem,
  readAttachmentText,
  readKbSnapshot,
  readResearchBody,
} from './knowledge-read.ts'
import {
  KB_TIER_SLUGS,
  type KbAutoModel,
  type KbEntryModel,
  KbEntryPage,
  type KbField,
  type KbFound,
  KbHomePage,
  KbListPage,
  type KbListRow,
  type KbPatrolGroup,
  KbPatrolPage,
  type KbState,
  type KbTierSlug,
  kbEditHref,
  mergesGlobal,
  SLUG_OF_TIER,
  scopeText,
  TIER_TEXT,
} from './knowledge-views.tsx'
import {
  headerMeasureWords,
  internalSources,
  type MeasureSourceOption,
  measureFormInfo,
  measureProblem,
  measureSourceKind,
  withMeasureDefaults,
} from './measure-form.ts'
import type { OutcomePages } from './outcome-routes.tsx'
import { absoluteTime, KB_AUTO, kbEntryHref } from './page.tsx'
import { GLOBAL_REF, loadProjectNames, type ProjectNames } from './project-names.ts'
import { knowledgeChange } from './suggestion-names.ts'
import type { UiGate } from './task-routes.tsx'
import { MessagePage, type PageError } from './task-shared.tsx'
import { webWording } from './wording.tsx'

/**
 * 知识页的路由（add-reviewed-knowledge D16，第 8B 节）：只给本人（网页会话），每个 `POST` 先查同源、再查会话、
 * 最后读表单。读的是 `brain` 当前提交；写只调本人写入 `writeKnowledge`（与 `raindown kb write` 同一套校验与
 * 写锁），Raindown 在停时不写。
 */

/** 保存成功后条目页上方的一句。规范和技能说明只影响之后新建的任务。 */
const savedText = (kind: string | undefined) =>
  kind === 'norm' || kind === 'skill'
    ? '已保存，已经生效（只影响之后新建的任务，已建任务不变）。'
    : '已保存，已经生效。'

export interface KnowledgePagesDeps {
  home: string
  ledger: Pick<LedgerStore, 'listSuggestions' | 'autoAppliedSuggestions' | 'dailyReport'>
  /** 自动生效的开关与进度（add-knowledge-evolution D9）；没给就不显示这一块。 */
  suggestions?: Pick<SuggestionService, 'autoApply' | 'setAutoApply'>
  registeredSecrets: RegisteredSecrets
  now: () => number
  /** Raindown 开始停止后为真：等待写锁前后都要看，停了就不写。 */
  stopping?: () => boolean
  /** 策略里有的动作（规范"怎么检查"的选项）。 */
  policyActions?: () => ReadonlySet<string>
  /** 每天算日报的钟点 `HH:MM`（决策度量的判定日按下一次算日报预填）；没给按缺省 08:30。 */
  reportTime?: () => string
  /** 决策写了成效目标时，保存后说清目标什么时候开始检查；没接上成效时照平常的说法。 */
  outcomes?: Pick<OutcomePages, 'savedMeasure'>
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 保存没成时的状态码：格式不对是 400（写入函数的 validation_failed 不在接口错误表里），其余按接口的同一张表。 */
/** 表单里用下拉框选的项。 */
const CHOICE_FIELDS = new Set(['resource_kind', 'status', 'type', 'check'])

const kbStatus = (error: Failure): number =>
  error.code === 'validation_failed' ? 400 : statusOf(error.code, error.kind)

const TIER_OF_SLUG = {
  norms: 'norm',
  internal: 'internal',
  skills: 'skill',
  research: 'research',
} as const

/** 头部字段名 → 表单上的叫法（说明文字里出现字段名时换掉）。 */
const FIELD_LABEL: Record<string, string> = {
  title: '标题',
  summary: '摘要',
  version: '版本',
  effective_on: '生效日期',
  workspace: '项目',
  deliverables: '适用的交付约定',
  enforced_by: '怎么检查',
  owner: '负责人',
  type: '种类',
  sources: '出处',
  verified_on: '最近核实的日期',
  aliases: '常见问法',
  superseded_by: '被哪一条取代',
  resource_kind: '资源的种类',
  status: '决策的状态',
  expected_outcome: '预期结果',
  decided_on: '决定的日期',
  measure: '成效目标',
  judge_on: '判定日',
  name: '技能名',
  description: '描述',
  license: '许可证',
  compatibility: '适用环境',
  'metadata.version': '显示版本',
  'metadata.workspace': '项目',
  metadata: '附加信息',
}

/** 校验问题的字段 → 表单项。 */
const FORM_FIELD_OF: Record<string, keyof KbFormValues> = {
  'metadata.version': 'skill_version',
  'metadata.workspace': 'workspace',
  'metadata.aliases': 'aliases',
  enforced_by: 'check',
}

/** 这几条说明只换字段名读不通，按表单上看到的重写。 */
const OWN_WORDS: { field: string; when: RegExp; say: string }[] = [
  {
    field: 'metadata.aliases',
    when: /不超过/,
    say: '常见问法总共最多 200 字，请删掉几条或写短一点。',
  },
  {
    field: 'status',
    when: /superseded_by/,
    say: '已选“被哪一条取代”，这里请改为“已被新决定取代”。',
  },
  { field: 'superseded_by', when: /自己$/, say: '不能选当前这条，请换一条。' },
  { field: 'superseded_by', when: /不存在/, say: '选的这条找不到了，请重新选。' },
  {
    field: 'superseded_by',
    when: /另一个项目/,
    say: '选的这条不属于同一个项目，请改选同一个项目里的。',
  },
  {
    field: 'superseded_by',
    when: /一圈/,
    say: '不能互相取代，也不能绕一圈又指回当前这条，请换一条。',
  },
]

/** 说明里的字段名换成表单上的叫法（长的先换）。 */
function fieldWords(text: string): string {
  let s = text
  for (const k of Object.keys(FIELD_LABEL).sort((a, b) => b.length - a.length)) {
    s = s.replace(
      new RegExp(`(?<![A-Za-z_.])${k.replace('.', '\\.')}(?![A-Za-z_])`, 'g'),
      FIELD_LABEL[k] as string,
    )
  }
  // 原话里字段名两边的空格是给英文留的，换成中文叫法后去掉（"显示版本 只能是" → "显示版本只能是"）。
  return s.replace(/(?<=[\p{Script=Han}”）])\s+(?=[\p{Script=Han}“（])/gu, '')
}

/** 出处只有外部调研时的说法（规格"整理成内部知识"）。 */
const NO_TRUSTED_SOURCE_TEXT =
  '出处里还要有一条不是外部调研的：比如网址、文件位置、另一条知识的地址（如 norms/no-secrets）、task:<任务编号>，或“用户确认（2026-12-01）”。外部调研可以留着作为额外的出处。'

/** 各类问题怎么改（网页说法：说表单上的叫法，不说文件和字段名）。 */
const PATROL_FIX: Record<PatrolKind, string> = {
  invalid:
    '这些知识格式不对，任务和查找都用不上，网页上也打不开。请找懂的人在知识库文件夹里把对应的文件改好。',
  legacy:
    '这些是旧格式的文件，Raindown 不会读取。还用得上的，在网页上新建一条把内容搬过来；用不上的直接在知识库文件夹里删掉。',
  norm_too_long:
    '某个项目和交付约定合起来要带的规范总字数超了，放不下。点进去精简这些规范的正文、合并几条，或缩小它们适用的项目和交付约定。',
  broken_link:
    '这些知识里引用了已经不存在的知识、检查方式或交付约定，或者写着被取代，取代它的那一条却不在了、换了项目、又绕回了自己。标题下面是有问题的那一项。点进去改掉它，或者把缺的那一项补上。',
  no_source:
    '这些知识的出处只有外部调研。点进去补至少一条不是外部调研的出处（例如网址、文件位置，或“用户确认（2026-12-01）”）。',
  stale:
    '这些项目说明、计划或资源超过 90 天没核实了。点进去核对内容，确认无误后把“最近核实的日期”改成今天并保存。',
  orphan:
    '没有其他知识提到这些计划、资源或决策。点进去看看：还用得上的，从项目说明或相关知识里链接到它；确认用不上了，到知识库文件夹里删掉。',
  research_expired:
    '这些外部调研已过保质期，角色查找资料时已经看不到。确认用不上了，可以在终端运行 raindown kb research remove 删掉。',
}
/** 规范由哪项检查管，换成网页的说法。 */
const normLabel = {
  checker: (id: string) => webWording(DEFAULT_NORM_LABELS.checker(id)),
  policy: (action: string) => webWording(DEFAULT_NORM_LABELS.policy(action)),
}

/** 没给日报钟点时的缺省（收件箱配置的缺省摘要时间）。 */
const DEFAULT_REPORT_TIME = '08:30'

/** 搜索最多列几条：一句话会碰上很多只沾一点边的，后面的没有用。 */
const FOUND_MAX = 20

/** 首页列最近自动生效的几条。 */
const RECENT_AUTO = 10

const isSlug = (s: string): s is KbTierSlug => (KB_TIER_SLUGS as readonly string[]).includes(s)

export function mountKnowledgePages(app: Hono, deps: KnowledgePagesDeps, gate: UiGate): void {
  const hide = (text: string) => hideSecrets(text, deps.registeredSecrets)
  const hideAll = <T,>(value: T): T => redactDeep(value, hide)
  const nextReport = () =>
    nextBatchAt(deps.now(), deps.reportTime?.() ?? DEFAULT_REPORT_TIME, deps.ledger)
  const today = () => localDate(new Date(deps.now()))
  const stopped = () => deps.stopping?.() === true

  /** 只在确定没写进去时用：打开页面，或写之前就被拒了。 */
  const messagePage = (c: Context, status: number, title: string, error: PageError) =>
    gate.page(
      c,
      <MessagePage current="knowledge" title={title} error={error} data="unchanged" />,
      status,
    )

  const notFound = (c: Context) =>
    messagePage(c, 404, '找不到这条知识', {
      code: 'not_found',
      message: '地址可能有误，或者这条知识已经删掉了。请回到知识页看看现在有哪些。',
      problems: [],
    })

  const unreadable = (c: Context) =>
    messagePage(c, 503, '没有打开这条知识', {
      code: 'git_failed',
      message: '现在读不到知识库，请稍后刷新再试。',
      problems: [],
    })

  /** 外部调研的文字：经出口函数（本人有资格，原样）、清洗控制字符、遮蔽疑似密钥。 */
  const researchText = (id: string, text: string) =>
    hide(
      sanitizeExternal(
        externalExit(
          { kind: 'user' },
          { text, object: id, provenance: { external: true, via: [`kb:${id}`] } },
        ),
      ),
    )

  const projectNames = () => loadProjectNames(deps.home, hide)

  const roleNames = async () => {
    const { entries } = await listPrincipals(deps.home)
    return new Map(
      entries.flatMap((e) => (e.ok ? [[e.principal.id, e.principal.name] as const] : [])),
    )
  }

  /** 角色的名字；已经删除的写标识。 */
  const roleName = (names: ReadonlyMap<string, string>, id: string) => names.get(id) ?? id

  const pendingDiffs = () =>
    deps.ledger
      .listSuggestions({ state: 'pending' })
      .flatMap((s) =>
        s.payload.kind === 'kb_diff'
          ? [{ s, payload: s.payload, path: s.payload.kb_diff.path }]
          : [],
      )

  const uncommitted = () => hasUncommitted(raindownPaths(deps.home).brain)

  const titleOf = (e: TrustedEntry) => (e.tier === 'skill' ? e.header.name : e.header.title)

  // ---------- 列表里的一条、搜索 ----------

  /** 标题下面那一行里，项目后面的几项。 */
  const factsOf = (e: TrustedEntry): string[] => {
    if (e.tier === 'norm')
      return [
        `第 ${e.header.version} 版`,
        `${e.header.effective_on} 起生效`,
        e.header.enforced_by === undefined ? '需要人核对' : '由程序检查',
      ]
    if (e.tier === 'internal')
      return [INTERNAL_TYPE_TEXT[e.header.type as InternalTypeName] ?? e.header.type]
    const v = skillVersionOf(e.header)
    return v === null ? [] : [`版本 ${v}`]
  }
  const stateOf = (e: TrustedEntry): KbState | null => {
    if (!isCurrent(e)) return 'superseded'
    if (e.tier !== 'internal') return null
    if (isStale(e.header, today())) return 'stale'
    return e.header.type === 'decision' ? ((e.header as { status: KbState }).status ?? null) : null
  }
  const rowOf = (e: TrustedEntry, projects: ProjectNames): KbListRow => ({
    id: e.id,
    slug: SLUG_OF_TIER[e.tier],
    title: titleOf(e),
    summary: e.tier === 'skill' ? e.header.description : e.header.summary,
    project: scopeText(e, projects),
    facts: factsOf(e),
    state: stateOf(e),
  })
  const researchRow = (r: ResearchItem, projects: ProjectNames): KbListRow => ({
    id: r.id,
    slug: 'research',
    title: researchText(r.id, r.title),
    summary: researchText(r.id, r.summary),
    project: projects.of(r.workspace),
    facts: [`保质期到 ${r.expires_on}`],
    state: null,
  })

  const queryOf = (c: Context) => (c.req.query('q') ?? '').trim().slice(0, 100)
  const listed = (rows: KbListRow[], similar = false): KbFound => ({
    rows: rows.slice(0, FOUND_MAX),
    more: Math.max(0, rows.length - FOUND_MAX),
    similar,
  })
  /** 遮住的内容不能靠搜索试出来。 */
  const hidden = (fields: RankField[]) => fields.map((f) => ({ ...f, text: hide(f.text) }))
  /** 只按词排：外部调研用。 */
  const ranked = <T extends { id: string }>(
    query: string,
    list: readonly T[],
    fieldsOf: (item: T) => RankField[],
  ): T[] =>
    rankDocs(
      query,
      list.map((item) => ({
        ref: item,
        id: item.id,
        fields: hidden(fieldsOf(item)),
      })),
    ).map((h) => h.ref)
  /**
   * 标识不参与打分，对得上的另外加：写全了的放最前；搜的字像标识（带斜杠或短横线）时，
   * 含这一段的跟在后面，不像时放最后。
   */
  const withIds = <T extends { id: string }>(
    query: string,
    list: readonly T[],
    found: readonly T[],
  ): T[] => {
    const id = query.toLowerCase()
    const byId = list.filter((x) => x.id.includes(id))
    const whole = byId.filter((x) => x.id === id || x.id.split('/').at(-1) === id)
    return [...new Set([...whole, ...(/[/-]/.test(id) ? byId : []), ...found, ...byId])]
  }
  /**
   * 搜可信的知识，和角色的检索是同一套排法：先由调用方按级和项目筛好；被取代的不算。
   * 对上词的都列；只是意思相近的，排进检索默认给的前几条才列，免得每次都拖着一长串不相干的。
   * `similar`：没有一条对得上词或标识，列出来的都只是意思相近。
   */
  const search = async (
    query: string,
    entries: readonly TrustedEntry[],
  ): Promise<{ found: TrustedEntry[]; similar: boolean }> => {
    const live = entries.filter(isCurrent)
    const { ids, matched } = await rankKnowledge(
      deps.home,
      query,
      live.map((e) => ({ id: e.id, fields: hidden(rankFieldsOf(e)) })),
    )
    const byId = new Map(live.map((e) => [e.id, e]))
    const near = ids
      .filter((id, i) => matched.has(id) || i < KB_LIMIT_DEFAULT)
      .flatMap((id) => byId.get(id) ?? [])
    const similar = matched.size === 0 && withIds(query, live, []).length === 0
    return { found: withIds(query, live, near), similar: similar && near.length > 0 }
  }
  const searched = async (
    query: string,
    entries: readonly TrustedEntry[],
    projects: ProjectNames,
  ): Promise<KbFound> => {
    const { found, similar } = await search(query, entries)
    return listed(
      found.map((e) => rowOf(e, projects)),
      similar,
    )
  }
  /** 外部调研只找标题和摘要：正文只在它自己的条目页现读。 */
  const searchResearch = (query: string, rows: readonly KbListRow[]): KbListRow[] =>
    withIds(
      query,
      rows,
      ranked(query, rows, (r) => [
        { text: r.title, weight: FIELD_WEIGHTS.title },
        { text: r.summary, weight: FIELD_WEIGHTS.summary },
      ]),
    )

  /** 巡检不读外部调研的内容，格式不对的不会列；列表里说"没有算进来"的，要在"需要整理"里都找得到。 */
  const withBroken = (
    issues: readonly { kind: PatrolKind; id: string; target?: string | undefined }[],
    snap: KbSnapshot,
  ) => {
    const listed = new Set(issues.flatMap((i) => (i.kind === 'invalid' ? [i.id] : [])))
    const missing = snap.ok ? Object.values(snap.broken).flat() : []
    return [
      ...issues,
      ...missing
        .filter((id) => !listed.has(id))
        .map((id) => ({ kind: 'invalid' as const, id, target: undefined })),
    ]
  }

  // ---------- 首页 ----------

  /** 自动生效一块：开关与进度，加最近自动写进去的几条。 */
  const autoOf = async (
    names: ReadonlyMap<string, string>,
    projects: ProjectNames,
  ): Promise<KbAutoModel | null> => {
    if (!deps.suggestions) return null
    return {
      status: deps.suggestions.autoApply(),
      recent: await Promise.all(
        deps.ledger.autoAppliedSuggestions(RECENT_AUTO).flatMap((s) => {
          const { payload } = s
          if (payload.kind !== 'kb_diff') return []
          return [
            knowledgeChange(deps.home, { workspace: s.workspace, payload }, projects).then(
              ({ title }) => ({
                id: s.id,
                title,
                by: roleName(names, s.by),
                at: s.decided_at ?? s.created_at,
                reverted: s.reverted !== null,
              }),
            ),
          ]
        }),
      ),
    }
  }

  const renderHome = async (c: Context, status = 200, notice: PageError | null = null) => {
    const day = today()
    const snap = await readKbSnapshot(deps.home, day)
    // 条数与巡检出自同一个提交（同一次请求只读一遍树）。
    const issues =
      snap.ok && snap.commit !== null && snap.tree !== null
        ? await patrolSnapshot(
            deps.home,
            { commit: snap.commit, ...commitPatrolFiles(snap.tree.tree, snap.tree.blobs) },
            { today: day },
          )
        : null
    const names = await roleNames()
    const query = queryOf(c)
    const projects = await projectNames()
    const model = hideAll({
      notice,
      auto: query === '' ? await autoOf(names, projects) : null,
      query,
      found:
        query === '' || !snap.ok
          ? null
          : {
              trusted: await searched(query, snap.entries, projects),
              research: listed(
                searchResearch(
                  query,
                  snap.research.map((r) => researchRow(r, projects)),
                ),
              ),
            },
      counts: snap.ok
        ? {
            norms: snap.entries.filter((e) => e.tier === 'norm').length,
            internal: snap.entries.filter((e) => e.tier === 'internal').length,
            skills: snap.entries.filter((e) => e.tier === 'skill').length,
            research: snap.research.length,
          }
        : null,
      broken: {
        norms: snap.ok ? snap.broken.norm.length : 0,
        internal: snap.ok ? snap.broken.internal.length : 0,
        skills: snap.ok ? snap.broken.skill.length : 0,
        research: snap.ok ? snap.broken.research.length : 0,
      },
      research_expired: snap.ok ? snap.research.filter((r) => r.expired).length : 0,
      pending: await Promise.all(
        pendingDiffs().map(async ({ s, payload }) => ({
          id: s.id,
          title: (await knowledgeChange(deps.home, { workspace: s.workspace, payload }, projects))
            .title,
          by: roleName(names, s.by),
          created_at: s.created_at,
          external: payload.provenance !== undefined,
        })),
      ),
      // 还没有任何提交：没有生效的知识，也就没有要整理的。
      patrol: !snap.ok
        ? null
        : snap.commit === null
          ? 0
          : issues && withBroken(issues, snap).length,
      uncommitted: snap.ok ? await uncommitted() : false,
      now: deps.now(),
    })
    return gate.page(c, <KbHomePage model={model} />, status)
  }

  app.get('/knowledge', (c) => (gate.authed(c) ? renderHome(c) : gate.login(c)))

  app.post('/knowledge/auto-apply', async (c) => {
    const form = await readForm(c, (k) => k === 'state')
    if (form instanceof Response) return form
    const state = formValue(form, 'state')
    if (!deps.suggestions || (state !== 'on' && state !== 'off'))
      return renderHome(c, 400, {
        code: 'invalid_arguments',
        message: kbErrorText(state === 'on' ? 'on' : 'off', 'invalid_arguments'),
        problems: [],
      })
    const r = await deps.suggestions.setAutoApply({ state })
    if (r.ok) return c.redirect(KB_AUTO, 303)
    return renderHome(c, statusOf(r.error.code, r.error.kind), {
      code: r.error.code,
      message: kbErrorText(
        state,
        r.error.code,
        (r.error.details as { reason?: string } | undefined)?.reason,
      ),
      problems: [],
    })
  })

  // ---------- 需要整理 ----------

  app.get('/knowledge/patrol', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const [r, snap, projects] = await Promise.all([
      patrolHeadCommit(deps.home, { today: today() }),
      readKbSnapshot(deps.home, today()),
      projectNames(),
    ])
    const titles = new Map(snap.ok ? snap.entries.map((e) => [e.id, titleOf(e)] as const) : [])
    const found = r.ok ? withBroken(r.issues, snap) : []
    // 还没有任何提交：没有生效的知识，也就没有要整理的。
    const groups: KbPatrolGroup[] | null = r.ok
      ? PATROL_KINDS.flatMap((kind) => {
          const items = found.filter((i) => i.kind === kind)
          if (items.length === 0) return []
          return [
            {
              kind,
              title: KNOWLEDGE_KIND_TEXT[kind],
              fix: PATROL_FIX[kind],
              items: items.map((i) => ({
                id: i.id,
                // 外部调研只写标识（不读标题），格式不对的读不出标题。
                title: titles.get(i.id) ?? null,
                target:
                  i.target === undefined
                    ? null
                    : kind === 'norm_too_long'
                      ? projects.inText(i.target)
                      : i.target,
                href:
                  kind === 'legacy' || kind === 'invalid' || classifyEntryId(i.id) === null
                    ? null
                    : kind === 'no_source'
                      ? kbEditHref(i.id)
                      : kbEntryHref(i.id),
              })),
            },
          ]
        })
      : r.reason === 'no_commit'
        ? []
        : null
    const model = hideAll({ groups, uncommitted: groups === null ? false : await uncommitted() })
    return gate.page(c, <KbPatrolPage model={model} />)
  })

  // ---------- 新建与编辑 ----------

  const checkOptions = (current: string) => {
    const policies = [...(deps.policyActions?.() ?? [])].sort()
    const list = [
      { value: 'human', label: '需要人核对' },
      ...Object.keys(CHECKERS).map((id) => ({
        value: `checker:${id}`,
        label: `由程序检查：${normLabel.checker(id)}`,
      })),
      ...policies.map((a) => ({
        value: `policy:${a}`,
        label: `由程序检查：${normLabel.policy(a)}`,
      })),
    ]
    // 现在写着、但已不在登记里的检查方式：照写，保存时由校验说明。
    if (!list.some((o) => o.value === current)) {
      const [kind, ...rest] = current.split(':')
      const target = rest.join(':')
      if (kind === 'checker' || kind === 'policy') {
        list.push({
          value: current,
          label: `由程序检查：${kind === 'checker' ? normLabel.checker(target) : normLabel.policy(target)}（现在的设置）`,
        })
      }
    }
    return list
  }

  /** 交付约定的显示名（与新建任务页同一种写法）。 */
  const deliverableTitles = () =>
    deliverableLabels(
      listDeliverables(deps.home, {
        registry: CHECKERS,
        registeredSecrets: deps.registeredSecrets,
      }).entries.flatMap((e) => (e.ok ? [e] : [])),
    )

  type FormBase = Omit<
    KbFormModel,
    'projects' | 'deliverables' | 'checks' | 'measure' | 'replacements'
  > & {
    projects?: ProjectNames
  }
  /** 能选来取代这一条的：还在用的、不是它自己。 */
  const replacementsFor = async (self: string | null): Promise<KbReplacement[] | null> => {
    const snap = await readKbSnapshot(deps.home, today())
    if (!snap.ok) return null
    const list = snap.entries.filter((e) => e.id !== self && isCurrent(e))
    const kind = (e: TrustedEntry) =>
      e.tier === 'internal'
        ? INTERNAL_TYPE_TEXT[e.header.type]
        : TIER_TEXT[SLUG_OF_TIER[e.tier]].name
    const label = (e: TrustedEntry) => `${titleOf(e)}（${kind(e)}）`
    const labels = list.map(label)
    return list.map((e, i) => ({
      id: e.id,
      // 同名的写上标识才分得开。
      label: labels.filter((l) => l === labels[i]).length > 1 ? `${label(e)} ${e.id}` : label(e),
      workspace: entryWorkspace(e) ?? GLOBAL_REF,
    }))
  }
  const formModel = async (base: FormBase): Promise<KbFormModel> => {
    const listed = listDeliverables(deps.home, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    })
    const titles = deliverableLabels(listed.entries.flatMap((e) => (e.ok ? [e] : [])))
    const valid = [...titles].map(([value, label]) => ({ value, label }))
    // 交付约定被移走时也要保留勾选，否则下一次保存可能变成适用全部。
    for (const name of base.values.deliverables) {
      if (!valid.some((d) => d.value === name))
        valid.push({ value: name, label: `${name}（目前读不到）` })
    }
    const decision = base.tier === 'internal' && base.values.type === 'decision'
    return hideAll({
      ...base,
      projects: base.projects ?? (await projectNames()),
      deliverables: valid,
      checks: checkOptions(base.values.check),
      measure: decision
        ? await measureFormInfo(deps.home, {
            workspace: base.values.workspace,
            observeDays: base.values.m_observe_days,
            nextAt: nextReport(),
          })
        : null,
      replacements: base.tier === 'internal' ? await replacementsFor(base.id) : [],
    })
  }

  const renderForm = async (c: Context, base: FormBase, status = 200) => {
    const model = await formModel(base)
    if (base.mode === 'edit' && JSON.stringify(model.values) !== JSON.stringify(base.values))
      return messagePage(c, 409, '无法完整显示这条知识', {
        code: 'secret_detected',
        message: '内容有遮挡，保存会覆盖原文。请在本机核对原文件。',
        problems: [],
      })
    return gate.page(c, <KbFormPage model={model} />, status)
  }

  const formTierOf = (id: string): KbFormTier | null => {
    const k = classifyEntryId(id)?.kind
    return k === 'norm'
      ? 'norm'
      : k === 'internal'
        ? 'internal'
        : k === 'skill'
          ? 'skill'
          : k === 'skill_file'
            ? 'file'
            : null
  }

  app.get('/knowledge/new', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const q = c.req.query()
    const tier = TIER_OF_SLUG[(q.tier ?? '') as KbTierSlug] ?? (q.tier as string)
    if (tier !== 'norm' && tier !== 'internal' && tier !== 'skill') {
      return messagePage(c, 400, '没有打开新建页', {
        code: 'invalid_arguments',
        message: '要新建哪一种知识没有说清。请回到知识页，从某一级的“新建”按钮进来。',
        problems: [],
      })
    }
    const values = emptyKbForm()
    values.effective_on = today()
    // 整理成内部知识：只带项目与出处，不带标题、摘要和正文。
    const workspace = q.workspace ?? ''
    const source = q.source ?? ''
    const projects = await projectNames()
    if (projects.refs.includes(workspace)) values.workspace = workspace
    if (source !== '' && classifyEntryId(source)?.kind === 'research') values.sources = source
    const type = q.type ?? ''
    if (tier === 'internal' && Object.hasOwn(INTERNAL_TYPE_TEXT, type))
      values.type = type as InternalTypeName
    const prefilled =
      values.type === 'decision' ? withMeasureDefaults(values, nextReport()) : values
    const carry = [
      values.workspace ? `&workspace=${encodeURIComponent(values.workspace)}` : '',
      values.sources ? `&source=${encodeURIComponent(values.sources)}` : '',
    ].join('')
    return renderForm(c, {
      mode: 'new',
      tier,
      id: null,
      base: null,
      values: prefilled,
      projects,
      problems: new Map(),
      error: null,
      choose_type: tier === 'internal' && values.type === '',
      carry,
    })
  })

  /** 写入失败 → 页面上的总说明与逐项问题。 */
  const failureOf = (
    error: Failure,
    kind: ReturnType<typeof measureSourceKind>,
  ): { error: PageError; problems: Map<string, string[]> } => {
    const problems = new Map<string, string[]>()
    const add = (field: string, message: string) =>
      problems.set(field, [...(problems.get(field) ?? []), hide(webWording(message))])
    const details = error.details as
      | { issues?: { field?: string; code?: string; message?: string }[]; reason?: string }
      | undefined
    if (error.code === 'validation_failed' && Array.isArray(details?.issues)) {
      for (const i of details.issues) {
        const field = i.field ?? ''
        // 决策的度量与判定日：按表单上的哪一项、用表单的说法报。
        const m = measureProblem(field, i.code, i.message ?? '', kind)
        if (m) {
          add(m.key, m.text)
          continue
        }
        const key = FORM_FIELD_OF[field] ?? (field.split('.')[0] as string)
        const known = Object.hasOwn(emptyKbForm(), key) ? key : ''
        // 下拉框的取值不对（多半是没选）：说"请选一项"，不列英文取值。
        const msg =
          i.code === 'no_trusted_source'
            ? NO_TRUSTED_SOURCE_TEXT
            : (OWN_WORDS.find((w) => w.field === field && w.when.test(i.message ?? ''))?.say ??
              (CHOICE_FIELDS.has(known) && /只能是/.test(i.message ?? '')
                ? '请从下拉框里选一项。'
                : fieldWords(i.message ?? '')))
        add(known, known === '' && field ? `${FIELD_LABEL[field] ?? field}：${msg}` : msg)
      }
      return {
        error: { code: error.code, message: kbErrorText('save', error.code), problems: [] },
        problems,
      }
    }
    const message = kbErrorText('save', error.code, details?.reason)
    if (error.code === 'invalid_path') add('name', message)
    return { error: { code: error.code, message, problems: [] }, problems }
  }

  const busy = (): Result<never> => ({
    ok: false,
    error: { kind: 'retryable', code: 'hub_busy', message: 'Raindown 正在停止' },
  })

  /** 写入口：先查同源，再查会话，通过后才读表单；表单只认这些项。 */
  const readForm = async (
    c: Context,
    known = (k: string) => k === 'tier' || KB_FORM_FIELDS.has(k),
  ): Promise<Response | FormValues> => {
    if (!gate.sameOrigin(c)) {
      return messagePage(c, 403, '这次操作没有生效', {
        code: 'origin_denied',
        message: friendlyMessage({ code: 'origin_denied', message: '' }) ?? '',
        problems: [],
      })
    }
    if (!gate.authed(c)) return gate.login(c)
    const form = await readLimitedForm(c, 144 * 1024) // 64 KiB 正文按 CRLF 传输，另留表单开销
    if (!form.ok) {
      return messagePage(
        c,
        (form.error.details as { reason?: string } | undefined)?.reason === TOO_LARGE ? 413 : 400,
        '没有保存',
        {
          code: form.error.code,
          message: hide(webWording(form.error.message)),
          problems: [],
        },
      )
    }
    if (![...form.data.keys()].every(known)) {
      return messagePage(c, 400, '没有保存', {
        code: 'invalid_arguments',
        message: '提交的内容格式不对，这次没有保存。请刷新页面后再填。',
        problems: [],
      })
    }
    return form.data
  }

  /** 持写锁保存一份全文。`check` 在锁内、写之前按当前提交核对（新建：名字没被占；编辑：打开后没被改过）。 */
  const save = (
    id: string,
    content: (current: string | null) => string,
    check: (current: string | null, base: string | null) => Result<null> | null,
  ) => {
    if (stopped()) return Promise.resolve(busy())
    return withWriteLock(deps.home, async (lock) => {
      if (stopped()) return busy()
      const facts = await readKbFacts(deps.home, id, null)
      if (!facts.ok) return facts
      const problem = check(facts.data.current, facts.data.base)
      if (problem) return problem
      return writeKnowledge(
        deps.home,
        { id, content: content(facts.data.current) },
        { actor: 'user', lock, now: new Date(deps.now()) },
      )
    })
  }

  const idOfNew = (tier: KbFormTier, name: string) =>
    tier === 'norm' ? `norms/${name}` : tier === 'internal' ? `internal/${name}` : `skills/${name}`

  app.post('/knowledge/new', async (c) => {
    const form = await readForm(c)
    if (form instanceof Response) return form
    const tierRaw = formValue(form, 'tier') ?? ''
    if (tierRaw !== 'norm' && tierRaw !== 'internal' && tierRaw !== 'skill') {
      return messagePage(c, 400, '没有保存', {
        code: 'invalid_arguments',
        message: '提交的内容格式不对，这次没有保存。请刷新页面后再填。',
        problems: [],
      })
    }
    const tier: Exclude<KbFormTier, 'file'> = tierRaw
    const values = kbFormFrom(form)
    const name = values.name.trim()
    const id = idOfNew(tier, name)
    const again = (status: number, f: { error: PageError; problems: Map<string, string[]> }) =>
      renderForm(
        c,
        {
          mode: 'new',
          tier,
          id: null,
          base: null,
          values,
          problems: f.problems,
          error: f.error,
          choose_type: tier === 'internal' && values.type === '',
          carry: '',
        },
        status,
      )
    if (tier === 'internal' && values.type === '') {
      return again(400, {
        error: { code: 'invalid_arguments', message: '请先选内部知识的种类。', problems: [] },
        problems: new Map(),
      })
    }
    const kind = classifyEntryId(id)?.kind
    if (name === '' || kind !== tier) {
      return again(400, {
        error: { code: 'invalid_path', message: '名字的写法不对，这次没有保存。', problems: [] },
        problems: new Map([
          [
            'name',
            [
              tier === 'internal'
                ? '只能用小写英文字母、数字和短横线（-），以字母或数字开头，最多 64 个字符；分组写成 分组/名字，只能有一层。'
                : '只能用小写英文字母、数字和短横线（-），以字母或数字开头，最多 64 个字符。',
            ],
          ],
        ]),
      })
    }
    if (tier === 'skill') values.name = name
    const sourceKind = measureSourceKind(await internalSources(deps.home), values.m_source)
    const r = await save(
      id,
      () => kbFileOf(tier, values, null, null, sourceKind === 'probe'),
      (current) =>
        current === null
          ? null
          : {
              ok: false,
              error: {
                kind: 'failure',
                code: 'entry_exists',
                message:
                  '已经有一条用这个名字的知识了，这次没有保存。请换一个名字，或去修改已有的那一条。',
              },
            },
    )
    if (r.ok) return c.redirect(`${kbEntryHref(id)}?saved=1`, 303)
    if (r.error.code === 'entry_exists') {
      return again(409, {
        error: { code: 'entry_exists', message: r.error.message, problems: [] },
        problems: new Map([['name', ['这个名字已经被占用了']]]),
      })
    }
    return again(kbStatus(r.error), failureOf(r.error, sourceKind))
  })

  // ---------- 条目页与编辑页（标识里有斜杠，用通配） ----------

  /** 地址里 `/ui/knowledge/entry/` 之后的部分 → 标识与是否编辑页。 */
  const entryTarget = (c: Context): { id: string; edit: boolean } | null => {
    const prefix = '/ui/knowledge/entry/'
    const path = c.req.path
    if (!path.startsWith(prefix)) return null
    let tail = path.slice(prefix.length)
    const edit = tail.endsWith('/edit')
    if (edit) tail = tail.slice(0, -'/edit'.length)
    let id: string
    try {
      id = decodeURIComponent(tail)
    } catch {
      return null
    }
    return classifyEntryId(id) === null ? null : { id, edit }
  }

  /** 编辑页：按当前提交预填。 */
  const editModel = async (
    id: string,
  ): Promise<
    | { ok: true; tier: KbFormTier; values: KbFormValues; base: string; title: string }
    | { ok: false; status: number }
  > => {
    const tier = formTierOf(id)
    if (tier === null) return { ok: false, status: 404 }
    const facts = await readKbFacts(deps.home, id, null)
    if (!facts.ok) return { ok: false, status: 503 }
    const current = facts.data.current
    if (current === null || facts.data.base === null) return { ok: false, status: 404 }
    if (tier === 'file') {
      const values = emptyKbForm()
      values.content = current
      return { ok: true, tier, values, base: facts.data.base, title: id }
    }
    const parsed = parseFrontmatter(current)
    if (!parsed.ok) return { ok: false, status: 404 }
    const read = kbFormOf(tier, parsed.data.data, parsed.data.body, today())
    // 还没写度量的决策：度量各项先按缺省填好（指标空着就不写，保存时不会带上）。
    const values =
      read.type === 'decision' && read.m_metric === ''
        ? withMeasureDefaults(read, nextReport())
        : read
    return {
      ok: true,
      tier,
      values,
      base: facts.data.base,
      title: typeof parsed.data.data.title === 'string' ? parsed.data.data.title : id,
    }
  }

  const replacedBy = (
    snap: Extract<KbSnapshot, { ok: true }>,
    e: TrustedEntry,
  ): KbEntryModel['superseded_by'] => {
    const id = supersededById(e)
    if (id === null) return null
    const target = snap.entries.find((x) => x.id === id)
    return {
      id,
      title: target ? titleOf(target) : null,
      why: Object.values(snap.broken).flat().includes(id) ? 'broken' : 'gone',
      decision: e.tier === 'internal' && e.header.type === 'decision',
    }
  }

  /** 正文前面就要看到的：决策期待什么、怎么算达到、哪天判定。 */
  const leadOf = (e: TrustedEntry, sources: readonly MeasureSourceOption[]): KbField[] => {
    if (e.tier !== 'internal' || e.header.type !== 'decision') return []
    const h = e.header as Record<string, unknown>
    const measure = headerMeasureWords(h, sources)
    return [
      { label: '预期结果', value: String(h.expected_outcome ?? '') },
      ...(measure === null
        ? []
        : [
            {
              label: '成效目标',
              value: measure === 'invalid' ? '写得不对，到期不会检查；请点“修改”重新选填' : measure,
            },
            { label: '判定日', value: typeof h.judge_on === 'string' ? h.judge_on : '没写' },
          ]),
    ]
  }

  const aliasField = (e: TrustedEntry): KbField[] => {
    const words = aliasesOf(e).flatMap((w) => (e.tier === 'skill' ? skillAliases(w) : [w]))
    return words.length > 0 ? [{ label: '常见问法', value: [...new Set(words)] }] : []
  }
  const fieldsOf = (e: TrustedEntry): KbField[] => [...aliasField(e), ...ownFieldsOf(e)]
  const ownFieldsOf = (e: TrustedEntry): KbField[] => {
    const h = e.header as Record<string, unknown>
    if (e.tier === 'norm') {
      const by = e.header.enforced_by
      return [
        {
          label: '适用的交付约定',
          value: e.header.deliverables
            ? e.header.deliverables.map((d) => deliverableTitles().get(d) ?? d)
            : '所有交付约定',
        },
        {
          label: '怎么检查',
          value: checkText(
            by === undefined
              ? { kind: 'human' }
              : 'checker' in by
                ? {
                    kind: 'checker',
                    id: by.checker,
                    label: normLabel.checker(by.checker),
                  }
                : {
                    kind: 'policy',
                    action: by.policy,
                    label: normLabel.policy(by.policy),
                  },
          ),
        },
      ]
    }
    if (e.tier === 'internal') {
      const type = e.header.type as InternalTypeName
      return [
        ...(type === 'resource'
          ? [
              {
                label: '资源的种类',
                value:
                  RESOURCE_KIND_TEXT[h.resource_kind as keyof typeof RESOURCE_KIND_TEXT] ??
                  String(h.resource_kind),
              },
            ]
          : []),
        ...(type === 'decision'
          ? [
              {
                label: '决定的日期',
                value: typeof h.decided_on === 'string' ? h.decided_on : '还没定',
              },
            ]
          : []),
        {
          label: '出处',
          value:
            Array.isArray(h.sources) && h.sources.length > 0 ? (h.sources as string[]) : '没写',
        },
        ...(type !== 'note' || h.verified_on !== undefined
          ? [
              {
                label: '最近核实的日期',
                value: typeof h.verified_on === 'string' ? h.verified_on : '从没核实过',
              },
            ]
          : []),
      ]
    }
    return [
      ...(e.header.license ? [{ label: '许可证', value: e.header.license }] : []),
      ...(e.header.compatibility ? [{ label: '适用环境', value: e.header.compatibility }] : []),
    ]
  }

  /** 正文引用到、现在还在的知识（标识 → 标题）；已经不在的不做成链接。 */
  const linkedTitles = (
    snap: Extract<KbSnapshot, { ok: true }>,
    id: string,
    body: string,
  ): Record<string, string> => {
    const wanted = new Set(bodyLinks(body, entryIdToPath(id) ?? id).map((l) => l.target))
    return Object.fromEntries([
      ...snap.entries.filter((e) => wanted.has(e.id)).map((e) => [e.id, titleOf(e)]),
      ...snap.attachments
        .filter((a) => wanted.has(a.id))
        .map((a) => [a.id, a.id.split('/').at(-1) ?? a.id]),
    ])
  }

  /** 表单与字段表没管到的头部键：原样列出（例如资源的自定义字段、决策的度量）。 */
  const SHOWN: Record<string, readonly string[]> = {
    norm: [
      'title',
      'summary',
      'aliases',
      'version',
      'effective_on',
      'owner',
      'workspace',
      'deliverables',
      'enforced_by',
    ],
    internal: [
      'type',
      'title',
      'summary',
      'workspace',
      'sources',
      'verified_on',
      'aliases',
      'superseded_by',
      'resource_kind',
      'status',
      'expected_outcome',
      'decided_on',
      'measure',
      'judge_on',
    ],
    skill: ['name', 'description', 'license', 'compatibility'],
  }
  const otherOf = (e: TrustedEntry): KbEntryModel['other'] => {
    const h = { ...(e.header as Record<string, unknown>) }
    if (e.tier === 'skill') {
      const meta = { ...((h.metadata ?? {}) as Record<string, unknown>) }
      delete meta.version
      delete meta.workspace
      delete meta.aliases
      delete h.metadata
      if (Object.keys(meta).length > 0) h.metadata = meta
    }
    return Object.entries(h)
      .filter(([k]) => !(SHOWN[e.tier] ?? []).includes(k))
      .map(([key, v]) => ({
        key,
        value: typeof v === 'string' ? v : JSON.stringify(v, null, 2),
      }))
  }

  app.get('/knowledge/entry/*', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const target = entryTarget(c)
    if (target === null) return notFound(c)
    const { id, edit } = target
    if (edit) {
      const m = await editModel(id)
      if (!m.ok)
        return m.status === 404
          ? notFound(c)
          : messagePage(c, 503, '没有打开修改页', {
              code: 'git_failed',
              message: '现在读不到知识库，请稍后刷新再试。',
              problems: [],
            })
      return renderForm(c, {
        mode: 'edit',
        tier: m.tier,
        id,
        base: m.base,
        values: m.values,
        problems: new Map(),
        error: null,
        choose_type: false,
        carry: '',
      })
    }
    const day = today()
    const snap = await readKbSnapshot(deps.home, day)
    if (!snap.ok || snap.commit === null) {
      return snap.ok ? notFound(c) : unreadable(c)
    }
    const kind = classifyEntryId(id)?.kind
    const justSaved = c.req.query('saved') === '1'
    let saved = justSaved ? savedText(kind) : null
    const pending = pendingDiffs()
      .filter((d) => d.path === id)
      .map((d) => ({ id: d.s.id }))
    // 历史读不出时照常显示条目，只是少这一句。
    const { commit } = snap
    const autoLast = async () => {
      const last = await lastAutoApplied(deps.home, id, commit)
      return last.ok ? last.data : null
    }
    let model: KbEntryModel
    if (kind === 'research') {
      const r = snap.research.find((x) => x.id === id)
      const body = r ? await readResearchBody(deps.home, snap.commit, id) : null
      if (!r) return notFound(c)
      if (body === null) return unreadable(c)
      const t = (s: string) => researchText(id, s)
      model = {
        id,
        slug: 'research',
        title: t(r.title),
        summary: t(r.summary),
        project: (await projectNames()).of(r.workspace),
        facts: [`保质期到 ${r.expires_on}`],
        state: null,
        superseded_by: null,
        lead: [],
        fields: [
          { label: '出处', value: r.sources.map(t) },
          {
            label: '谁写的',
            value:
              r.written_by === 'user'
                ? '你本人'
                : roleName(await roleNames(), r.written_by.replace(/^role:/, '')),
          },
          { label: '写的时间', value: absoluteTime(r.written_at) },
        ],
        other: [],
        body: t(body),
        titles: {},
        skill: null,
        files: [],
        research: {
          expired: r.expired,
          distill: `/ui/knowledge/new?tier=internal&workspace=${encodeURIComponent(r.workspace)}&source=${encodeURIComponent(id)}`,
        },
        pending: [],
        auto: null,
      }
    } else if (kind === 'skill_file') {
      const a = snap.attachments.find((x) => x.id === id)
      const file = a ? await readAttachmentText(deps.home, snap.commit, id) : null
      if (!a) return notFound(c)
      if (file === null) return unreadable(c)
      if (file === 'not_text')
        return messagePage(c, 415, '这个文件不能在网页上看', {
          code: 'not_text',
          message: '它不是文字文件。请在知识库文件夹里打开。',
          problems: [],
        })
      const { text } = file
      model = hideAll({
        id,
        slug: 'skills',
        title: id.split('/').at(-1) ?? id,
        summary: '',
        project: null,
        facts: [],
        state: null,
        superseded_by: null,
        lead: [],
        fields: [],
        other: [],
        body: text,
        titles: linkedTitles(snap, id, text),
        skill: a.skill,
        files: [],
        research: null,
        pending,
        auto: await autoLast(),
      })
    } else {
      const e = snap.entries.find((x) => x.id === id)
      if (!e) return notFound(c)
      // 决策写了成效目标：保存了不等于目标已经开始检查，写清什么时候开始。
      if (justSaved && deps.outcomes && e.tier === 'internal') {
        const h = e.header
        if ('status' in h && h.measure !== undefined && typeof h.judge_on === 'string')
          saved = await deps.outcomes.savedMeasure({
            id,
            workspace: h.workspace,
            approved: h.status === 'approved',
            judge_on: h.judge_on,
          })
      }
      model = hideAll({
        id,
        slug: SLUG_OF_TIER[e.tier],
        title: titleOf(e),
        summary: e.tier === 'skill' ? e.header.description : e.header.summary,
        project: scopeText(e, await projectNames()),
        // 规范怎么检查写在"详情"里，标题下面不再写一遍。
        facts: e.tier === 'norm' ? factsOf(e).slice(0, 2) : factsOf(e),
        state: stateOf(e),
        superseded_by: replacedBy(snap, e),
        lead: leadOf(e, await internalSources(deps.home)),
        fields: fieldsOf(e),
        other: otherOf(e),
        body: e.body,
        titles: linkedTitles(snap, id, e.body),
        skill: null,
        files:
          e.tier === 'skill' ? snap.attachments.filter((a) => a.skill === id).map((a) => a.id) : [],
        research: null,
        pending,
        auto: await autoLast(),
      })
    }
    return gate.page(c, <KbEntryPage model={model} saved={saved} />)
  })

  app.post('/knowledge/entry/*', async (c) => {
    const target = entryTarget(c)
    // 只有编辑页收表单；先查同源与会话，再看地址。
    const form = await readForm(c)
    if (form instanceof Response) return form
    if (target === null || !target.edit) return notFound(c)
    const { id } = target
    const tier = formTierOf(id)
    if (tier === null) return notFound(c)
    const values = kbFormFrom(form)
    // 种类和项目不在修改页上改（只读显示、不随表单提交）：一律按当前文件。先按打开时读一次，没保存时页面照样显示；
    // 锁里写之前再按锁里读到的那份定。
    const fixed = (from: KbFormValues) => {
      values.workspace = from.workspace
      if (tier === 'internal') values.type = from.type
    }
    const pre = await editModel(id)
    if (pre.ok) fixed(pre.values)
    const base = formValue(form, '_base') ?? ''
    const sourceKind = measureSourceKind(await internalSources(deps.home), values.m_source)
    let fresh: string | null = null
    const r = await save(
      id,
      (current) => {
        if (tier === 'file') return values.content
        const parsed = current === null ? null : parseFrontmatter(current)
        const header = parsed?.ok ? parsed.data.data : null
        if (header && parsed?.ok) fixed(kbFormOf(tier, header, parsed.data.body, today()))
        return kbFileOf(tier, values, header, current, sourceKind === 'probe')
      },
      (current, digest) => {
        if (current === null)
          return { ok: false, error: { kind: 'failure', code: 'not_found', message: '' } }
        if (digest !== base) {
          fresh = current
          return {
            ok: false,
            error: { kind: 'failure', code: 'entry_changed', message: '' },
          }
        }
        return null
      },
    )
    if (r.ok) return c.redirect(`${kbEntryHref(id)}?saved=1`, 303)
    if (r.error.code === 'not_found') return notFound(c)
    if (r.error.code === 'entry_changed' && fresh !== null) {
      // 打开编辑页之后这条又改过：不保存，换成最新内容让人重新改。
      const m = await editModel(id)
      if (!m.ok) return notFound(c)
      return renderForm(
        c,
        {
          mode: 'edit',
          tier: m.tier,
          id,
          base: m.base,
          values: m.values,
          draft: kbFormFrom(form),
          problems: new Map(),
          error: {
            code: 'entry_changed',
            message:
              '你打开修改页之后，这条知识又被改过（可能是批准了一份修改，或在别处保存过），这次没有保存。下面已换成最新内容，请在它的基础上重新改。',
            problems: [],
          },
          choose_type: false,
          carry: '',
        },
        409,
      )
    }
    const f = failureOf(r.error, sourceKind)
    return renderForm(
      c,
      {
        mode: 'edit',
        tier,
        id,
        base,
        values,
        problems: f.problems,
        error: f.error,
        choose_type: false,
        carry: '',
      },
      kbStatus(r.error),
    )
  })

  // ---------- 某一级的列表 ----------

  app.get('/knowledge/:tier', async (c) => {
    if (!gate.authed(c)) return gate.login(c)
    const slug = c.req.param('tier') ?? ''
    if (!isSlug(slug)) return notFound(c)
    const asked = c.req.query('workspace') || null
    const filter = asked === GLOBAL_REF && mergesGlobal(slug) ? 'global' : asked
    const snap = await readKbSnapshot(deps.home, today())
    const keep = (ws: string | null) =>
      filter === null ||
      (filter === 'global'
        ? ws === null || (mergesGlobal(slug) && ws === GLOBAL_REF)
        : ws === filter)
    const query = queryOf(c)
    const projects = await projectNames()
    const research = (expired: boolean) => {
      const rows =
        snap.ok && slug === 'research'
          ? snap.research
              .filter((r) => r.expired === expired && keep(r.workspace))
              .map((r) => researchRow(r, projects))
          : []
      return query === '' ? rows : searchResearch(query, rows)
    }
    const tier = TIER_OF_SLUG[slug]
    // 先按级和项目筛，再排：别的项目不影响次序。
    const inScope = snap.ok
      ? snap.entries.filter((e) => e.tier === tier && keep(entryWorkspace(e)))
      : []
    const shown: KbFound =
      query === ''
        ? {
            rows: slug === 'research' ? research(false) : inScope.map((e) => rowOf(e, projects)),
            more: 0,
            similar: false,
          }
        : slug === 'research'
          ? listed(research(false))
          : await searched(query, inScope, projects)
    const model = hideAll({
      slug,
      query,
      filter,
      projects,
      rows: snap.ok ? shown.rows : null,
      more: shown.more,
      similar: shown.similar,
      expired: research(true),
      broken: snap.ok ? snap.broken[tier].length : 0,
    })
    return gate.page(c, <KbListPage model={model} />)
  })
}
