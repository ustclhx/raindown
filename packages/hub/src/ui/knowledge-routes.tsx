import {
  aliasesOf,
  bodyLinks,
  CHECKERS,
  classifyEntryId,
  commitPatrolFiles,
  currentPageVersion,
  entryIdToPath,
  externalExit,
  FIELD_WEIGHTS,
  hasUncommitted,
  hideSecrets,
  isCurrent,
  isStale,
  KB_LIMIT_DEFAULT,
  type KbIssue,
  KNOWLEDGE_KIND_TEXT,
  type KnowledgeSnapshot,
  knowledgeSnapshots,
  lastAutoApplied,
  listDeliverables,
  listPrincipals,
  localDate,
  nextNormVersion,
  normHeader,
  PATROL_KINDS,
  type PatrolKind,
  type PlaybookImpact,
  pageVersionsAt,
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
  readPlaybookImpact,
  sanitizeExternal,
  skillMetadata,
  supersededById,
  type TrustedEntry,
  trustedEntryOf,
  withWriteLock,
  writeKnowledge,
} from '@raindown/core'
import type { Context, Hono } from 'hono'
import type { FlowSchedule } from '../flows/schedule.ts'
import type { FlowService } from '../flows/types.ts'
import { statusOf } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { nextBatchAt } from '../outcomes/preview.ts'
import { redactDeep } from '../secrets/redactor.ts'
import type { SuggestionService } from '../suggestions/service.ts'
import { deliverableLabels } from './deliverable-label.ts'
import { friendlyMessage } from './error-text.ts'
import { type FormValues, formValue, readLimitedForm, TOO_LARGE } from './forms.ts'
import { impactReason, kbErrorText } from './kb-error-text.ts'
import { FIELD_LABEL, fieldWords, normWords } from './kb-words.ts'
import {
  brokenNormItems,
  DATASET_BODY,
  emptyKbForm,
  INTERNAL_TYPE_TEXT,
  type InternalTypeName,
  KB_FORM_FIELDS,
  type KbFormTier,
  type KbFormValues,
  kbFileOf,
  kbFormFrom,
  kbFormOf,
  NORM_CHECK_CHOICES,
  RESOURCE_KIND_TEXT,
  WORKSPACE_BROKEN,
  WORKSPACE_BROKEN_TEXT,
} from './knowledge-form.ts'
import { type KbFormModel, KbFormPage, type KbReplacement } from './knowledge-form-views.tsx'
import {
  entryTitle,
  headerLines,
  isPlaybook,
  normCheckText,
  type PlaybookView,
  type PlaybookViewContext,
  playbookDraft,
  playbookIssueText,
  playbookOk,
  playbookView,
  requiredFields,
  tasksUsing,
  type UsedByLedger,
  wordCount,
} from './knowledge-pages.ts'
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
  type KbBrokenModel,
  KbBrokenPage,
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
import { PLAYBOOK_SAMPLES, type PlaybookSampleKey } from './playbook-samples.ts'
import { playbookUse, usableIn } from './playbook-use.ts'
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

const NAME_TAKEN = '这个名字已经被占用了'

/** 保存成功后条目页上方的一句。规范和技能说明只影响之后新建的任务。 */
const savedText = (kind: string | undefined) =>
  kind === 'norm' || kind === 'skill'
    ? '已保存，已经生效（只影响之后新建的任务，已建任务不变）。'
    : '已保存，已经生效。'

export interface KnowledgePagesDeps {
  home: string
  ledger: Pick<LedgerStore, 'listSuggestions' | 'autoAppliedSuggestions' | 'dailyReport'> &
    UsedByLedger
  /** 自动生效的开关与进度（add-knowledge-evolution D9）；没给就不显示这一块。 */
  suggestions?: Pick<SuggestionService, 'autoApply' | 'setAutoApply'>
  registeredSecrets: RegisteredSecrets
  now: () => number
  /** Raindown 开始停止后为真：等待写锁前后都要看，停了就不写。 */
  stopping?: () => boolean
  /** 每天算日报的钟点 `HH:MM`（决策度量的判定日按下一次算日报预填）；没给按缺省 08:30。 */
  reportTime?: () => string
  /** 决策写了成效目标时，保存后说清目标什么时候开始检查；没接上成效时照平常的说法。 */
  outcomes?: Pick<OutcomePages, 'savedMeasure'>
  /** 做法页写明各项目能不能开始；工作流没接上时不写。 */
  flows?: Pick<FlowService, 'preview'>
  everyState?: FlowSchedule['everyState']
  /** 保存了岗位、开关或做法页以后等它一次。 */
  everySync?: FlowSchedule['sync']
}

type Failure = Extract<Result<unknown>, { ok: false }>['error']

/** 表单里用下拉框选的项。 */
const CHOICE_FIELDS = new Set(['resource_kind', 'status', 'type'])

/** 保存没成时的状态码：格式不对是 400（写入函数的 validation_failed 不在接口错误表里），其余按接口的同一张表。 */
const kbStatus = (error: Failure): number =>
  error.code === 'validation_failed' ? 400 : statusOf(error.code, error.kind)

const TIER_OF_SLUG = {
  norms: 'norm',
  internal: 'internal',
  skills: 'skill',
  research: 'research',
} as const

/** 校验问题的字段 → 表单项。 */
const FORM_FIELD_OF: Record<string, keyof KbFormValues> = {
  'metadata.workspace': 'workspace',
  'metadata.aliases': 'aliases',
}

/** 这几条说明只换字段名读不通，按表单上看到的重写。 */
const OWN_WORDS: { field: string; when: RegExp; say: string }[] = [
  {
    field: 'metadata.aliases',
    when: /不超过/,
    say: '常见问法总共最多 200 字，请删掉几条或写短一点。',
  },
  {
    field: 'deliverables',
    when: /由程序核/,
    say: '选了“由程序核”，请先勾它适用哪几类活。',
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

/** 规范的这几项写坏了：网页上怎么说。 */
const NORM_ITEM_SAYS: Record<string, string> = {
  check: '认不出是哪种核法',
  workspace: '认不出是哪个项目',
  deliverables: '认不出是哪几类活',
  effective_on: '不是一个日期',
  version: '要是从 1 开始的整数',
  owner: '只能写 user',
  enforced_by: '这是旧写法，已经不起作用，保存一次就去掉',
}
/** 打开修改页时表单已经替他填好的，不再标红。 */
const REFILLED = new Set(['version', 'effective_on', 'owner', 'enforced_by'])
/** 原来写的太长时只写前面一段。 */
const RAW_MAX = 200
const wasWritten = (raw: string) =>
  `原来写的是：${raw.length > RAW_MAX ? `${raw.slice(0, RAW_MAX)}…` : raw}`

/** 规范“怎么核”没选全：缺哪样说哪样。 */
const checkMissing = ({ check, check_fields }: KbFormValues): { key: string; say: string } =>
  check === ''
    ? { key: 'check', say: '请选一种核法。' }
    : check === 'fields'
      ? {
          key: 'check_fields',
          say:
            check_fields.length === 0
              ? '选了“由程序核”，请至少勾一项。'
              : '勾的项太多了，请少勾几项。',
        }
      : { key: 'check_role', say: '选了“由角色核”，请选择一个角色。' }

/** 出处只有外部调研时的说法（规格"整理成内部知识"）。 */
const NO_TRUSTED_SOURCE_TEXT =
  '出处里还要有一条不是外部调研的：比如网址、文件位置、另一条知识的地址（如 norms/no-secrets）、task:<任务编号>，或“用户确认（2026-12-01）”。外部调研可以留着作为额外的出处。'

/** 各类问题怎么改（网页说法：说表单上的叫法，不说文件和字段名）。 */
const PATROL_FIX: Record<PatrolKind, string> = {
  invalid:
    '这些知识格式不对，任务和查找都用不上。点进去看是哪里不对：规范能在网页上改，别的请到知识库文件夹里改对应的文件。',
  legacy:
    '这些是旧格式的文件，Raindown 不会读取。还用得上的，在网页上新建一条把内容搬过来；用不上的直接在知识库文件夹里删掉。',
  norm_too_long:
    '某个项目和某类活合起来要带的规范总字数超了，放不下。点进去精简这些规范的正文、合并几条，或缩小“适用的项目”“适用哪几类活”。',
  playbook_broken: '这些做法现在不能用来建任务。标题下面写着哪一处不对、怎么改，点进去改好。',
  broken_link:
    '这些知识里引用了已经不存在的知识，“怎么核”“适用哪几类活”里选的已经不在了，或者写着被取代，取代它的那一条却不在了、换了项目、又绕回了自己。标题下面是有问题的那一项。点进去改掉它，或者把缺的那一项补上。',
  no_source:
    '这些知识的出处只有外部调研。点进去补至少一条不是外部调研的出处（例如网址、文件位置，或“用户确认（2026-12-01）”）。',
  stale:
    '这些项目说明、计划或资源超过 90 天没核实了。点进去核对内容，确认无误后把“最近核实的日期”改成今天并保存。',
  orphan:
    '没有其他知识提到这些计划、资源或决策。点进去看看：还用得上的，从项目说明或相关知识里链接到它；确认用不上了，到知识库文件夹里删掉。',
  research_expired:
    '这些外部调研已过保质期，角色查找资料时已经看不到。确认用不上了，可以在终端运行 raindown kb research remove 删掉。',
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
  const { brain } = raindownPaths(deps.home)
  const knowledge = knowledgeSnapshots(brain)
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

  const principals = async () =>
    (await listPrincipals(deps.home)).entries.flatMap((e) => (e.ok ? [e.principal] : []))
  const roleNames = async () => new Map((await principals()).map((p) => [p.id, p.name] as const))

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

  // ---------- 列表里的一条、搜索 ----------

  /** 写一条要用的：项目和角色的名字、哪些技能是做法、各页第几版。 */
  interface RowContext {
    projects: ProjectNames
    names: ReadonlyMap<string, string>
    know: KnowledgeSnapshot
    versions: Awaited<ReturnType<typeof pageVersionsAt>>
  }
  const rowContext = async (snap: KbSnapshot, projects: ProjectNames): Promise<RowContext> => ({
    projects,
    names: await roleNames(),
    know: await knowledge.take(),
    versions: snap.ok && snap.commit !== null ? await pageVersionsAt(brain, snap.commit) : null,
  })

  const isDataset = (e: TrustedEntry) =>
    e.tier === 'internal' &&
    e.header.type === 'resource' &&
    'resource_kind' in e.header &&
    e.header.resource_kind === 'dataset'
  /** 内部知识是哪一种；资料库直接写资料库。 */
  const internalKind = (e: Extract<TrustedEntry, { tier: 'internal' }>): string =>
    isDataset(e)
      ? RESOURCE_KIND_TEXT.dataset
      : (INTERNAL_TYPE_TEXT[e.header.type as InternalTypeName] ?? e.header.type)

  /** 标题下面那一行里，项目后面的几项。 */
  const factsOf = (e: TrustedEntry, ctx: RowContext): string[] => {
    if (e.tier === 'norm')
      return [
        `第 ${e.header.version} 版`,
        `${e.header.effective_on} 起生效`,
        normCheckText(e.header.check, (id) => roleName(ctx.names, id)),
      ]
    if (e.tier === 'internal') return [internalKind(e)]
    const v = ctx.versions?.get(e.id)
    return v === undefined ? [] : [`第 ${v} 版`]
  }
  const stateOf = (e: TrustedEntry, know: KnowledgeSnapshot): KbState | null => {
    if (!isCurrent(e)) return 'superseded'
    if (e.tier === 'skill') return playbookOk(know, e.id) ? null : 'unusable'
    if (e.tier !== 'internal') return null
    if (isStale(e.header, today())) return 'stale'
    return e.header.type === 'decision' ? ((e.header as { status: KbState }).status ?? null) : null
  }
  /** 做法的描述已经当了标题。 */
  const summaryOf = (e: TrustedEntry, know: KnowledgeSnapshot): string =>
    e.tier !== 'skill' ? e.header.summary : isPlaybook(know, e.id) ? '' : e.header.description
  const rowOf = (e: TrustedEntry, ctx: RowContext): KbListRow => ({
    id: e.id,
    slug: SLUG_OF_TIER[e.tier],
    playbook: isPlaybook(ctx.know, e.id),
    title: entryTitle(e, ctx.know),
    summary: summaryOf(e, ctx.know),
    project: scopeText(e, ctx.projects),
    facts: factsOf(e, ctx),
    state: stateOf(e, ctx.know),
  })
  const researchRow = (r: ResearchItem, projects: ProjectNames): KbListRow => ({
    id: r.id,
    slug: 'research',
    playbook: false,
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
    ctx: RowContext,
  ): Promise<KbFound> => {
    const { found, similar } = await search(query, entries)
    return listed(
      found.map((e) => rowOf(e, ctx)),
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
    const ctx = await rowContext(snap, projects)
    const skills = snap.ok ? snap.entries.filter((e) => e.tier === 'skill') : []
    const playbooks = skills.filter((e) => isPlaybook(ctx.know, e.id)).length
    const model = hideAll({
      notice,
      auto: query === '' ? await autoOf(names, projects) : null,
      query,
      found:
        query === '' || !snap.ok
          ? null
          : {
              trusted: await searched(query, snap.entries, ctx),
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
            playbooks,
            skills: skills.length - playbooks,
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
    const [r, snap, projects, know] = await Promise.all([
      patrolHeadCommit(deps.home, { today: today() }),
      readKbSnapshot(deps.home, today()),
      projectNames(),
      knowledge.take(),
    ])
    const titles = new Map(
      snap.ok ? snap.entries.map((e) => [e.id, entryTitle(e, know)] as const) : [],
    )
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
                      : kind === 'playbook_broken' && snap.ok
                        ? playbookIssueText(
                            i.target,
                            headerLines(sourceOf(snap, `${i.id}/SKILL.md`)),
                          )
                        : i.target,
                href:
                  kind === 'legacy' ||
                  classifyEntryId(i.id) === null ||
                  (kind === 'invalid' && !brokenIn(snap, i.id))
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

  /** 每类活的叫法和必填项：交付约定，和能用来建任务的做法。同名的写交付约定的叫法。 */
  const workKinds = async (): Promise<{
    titles: Map<string, string>
    required: { value: string; label: string }[]
  }> => {
    const know = await knowledge.take()
    const listed = listDeliverables(deps.home, {
      registry: CHECKERS,
      registeredSecrets: deps.registeredSecrets,
    }).entries.flatMap((e) => (e.ok ? [{ name: e.name, title: e.title, spec: e.spec }] : []))
    const books = (know.state === 'ok' ? [...know.skills.values()] : []).flatMap(({ run }) =>
      run?.deliverable ? [{ title: run.deliverable.spec.title, ...run.deliverable }] : [],
    )
    const all = [...listed, ...books]
    const titles = deliverableLabels(
      all.filter((d, i) => all.findIndex((x) => x.name === d.name) === i),
    )
    const fields = new Map<string, { labels: Set<string>; kinds: Set<string> }>()
    for (const d of all) {
      const required = requiredFields(d.spec)
      for (const f of d.spec.fields) {
        if (!required.has(f.name)) continue
        const seen = fields.get(f.name) ?? { labels: new Set(), kinds: new Set() }
        seen.labels.add(f.label)
        seen.kinds.add(titles.get(d.name) ?? d.title)
        fields.set(f.name, seen)
      }
    }
    return {
      titles,
      required: [...fields].map(([value, { labels, kinds }]) => ({
        value,
        label: `${[...labels].join(' / ')}（${[...kinds].join('、')}）`,
      })),
    }
  }

  type FormBase = Omit<
    KbFormModel,
    | 'projects'
    | 'deliverables'
    | 'check_fields'
    | 'check_roles'
    | 'measure'
    | 'replacements'
    | 'sample'
    | 'seen'
    | 'preview'
    | 'impact'
  > &
    Partial<Pick<KbFormModel, 'sample' | 'preview' | 'impact' | 'seen'>> & {
      projects?: ProjectNames
    }
  /** 能选来取代这一条的：还在用的、不是它自己。 */
  const replacementsFor = async (self: string | null): Promise<KbReplacement[] | null> => {
    const snap = await readKbSnapshot(deps.home, today())
    if (!snap.ok) return null
    const know = await knowledge.take()
    const list = snap.entries.filter((e) => e.id !== self && isCurrent(e))
    const kind = (e: TrustedEntry) =>
      e.tier === 'internal' ? internalKind(e) : TIER_TEXT[SLUG_OF_TIER[e.tier]].name
    const label = (e: TrustedEntry) => `${entryTitle(e, know)}（${kind(e)}）`
    const labels = list.map(label)
    return list.map((e, i) => ({
      id: e.id,
      // 同名的写上标识才分得开。
      label: labels.filter((l) => l === labels[i]).length > 1 ? `${label(e)} ${e.id}` : label(e),
      workspace: entryWorkspace(e) ?? GLOBAL_REF,
    }))
  }
  const formModel = async (base: FormBase): Promise<KbFormModel> => {
    const { titles, required } = await workKinds()
    const valid = [...titles].map(([value, label]) => ({ value, label }))
    // 勾过、现在读不到的必填项也留着。
    for (const name of base.values.check_fields)
      if (!required.some((f) => f.value === name))
        required.push({ value: name, label: `${name}（目前读不到）` })
    // 交付约定被移走时也要保留勾选，否则下一次保存可能变成适用全部。
    for (const name of base.values.deliverables) {
      if (!valid.some((d) => d.value === name))
        valid.push({ value: name, label: `${name}（目前读不到）` })
    }
    const decision = base.tier === 'internal' && base.values.type === 'decision'
    return hideAll({
      sample: null,
      preview: null,
      impact: null,
      seen: '',
      ...base,
      projects: base.projects ?? (await projectNames()),
      deliverables: valid,
      check_fields: required,
      check_roles: (await principals()).map((p) => ({
        value: p.id,
        label: p.name,
        workspaces: p.workspaces,
      })),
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

  const viewContext = (
    snap: Extract<KbSnapshot, { ok: true }>,
    ctx: RowContext,
  ): PlaybookViewContext => {
    const find = (id: string) => snap.entries.find((x) => x.id === id)
    return {
      today: today(),
      roleOf: (role) => roleName(ctx.names, role),
      projectOf: ctx.projects.of.bind(ctx.projects),
      titleOf: (id) => {
        const found = find(id)
        return found ? entryTitle(found, ctx.know) : null
      },
      wordsOf: (id) => {
        const found = find(id)
        return found ? wordCount(found.body) : null
      },
    }
  }
  /** 改成 `text` 会影响哪里；读不出来的照没有显示，保存时会再核。 */
  const impactOf = async (id: string, text: string | null): Promise<PlaybookImpact | null> => {
    const r = await readPlaybookImpact(deps.home, id, text)
    return r.ok ? r.data : null
  }
  /** 没存成时表单下面写的影响。因为别的没存成的不算：写坏了的一页算出来是“没有了”；看过的那一份照旧带着，改好再存不用重看。 */
  const impactAfter = (error: Failure): Partial<Pick<KbFormModel, 'impact' | 'seen'>> =>
    error.code === 'impact_changed'
      ? { impact: (error.details as { impact: PlaybookImpact | null }).impact, seen: '' }
      : {}
  /** 还没保存的一页会怎么走；写坏了的写在正文下面。 */
  const draftOf = async (id: string, text: string) => {
    const snap = await readKbSnapshot(deps.home, today())
    if (!snap.ok) return 'unavailable' as const
    const ctx = await rowContext(snap, await projectNames())
    if (ctx.know.state !== 'ok') return 'unavailable' as const
    return playbookDraft(ctx.know, id, text, viewContext(snap, ctx))
  }
  /** 点了“先看一眼”：什么都不写，把流程、每一步和会影响哪里摆在同一张表单下面。 */
  const lookAhead = async (id: string, text: string) => {
    const ahead = await draftOf(id, text)
    const view = ahead === 'unavailable' ? null : ahead
    const bad = view === null || view.problems.length > 0
    return {
      preview: bad ? null : view,
      impact: bad ? null : await impactOf(id, text),
      ...(bad ? {} : { seen: '' }),
      problems: new Map(view !== null && bad ? [['body', view.problems.map(hide)]] : []),
      error: bad
        ? {
            code: 'validation_failed',
            message:
              ahead === 'unavailable'
                ? '现在读不到知识库，暂时看不了会怎么走。写好的内容都在，稍后再试。'
                : view === null
                  ? '正文里两行 ``` 之间的内容写坏了或没写全，暂时看不了会怎么走。写好的内容都在。'
                  : '正文里有写得不对的地方，改好才看得到会怎么走。写好的内容都在。',
            problems: [],
          }
        : null,
    }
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
    const kind = q.kind ?? ''
    if (values.type === 'resource' && kind === 'dataset') {
      values.resource_kind = kind
      values.body = DATASET_BODY
    }
    const asked = q.sample ?? ''
    const sample: PlaybookSampleKey | null =
      tier !== 'skill' || kind !== 'playbook'
        ? null
        : Object.hasOwn(PLAYBOOK_SAMPLES, asked)
          ? (asked as PlaybookSampleKey)
          : 'one'
    if (sample !== null) {
      const { name, description, body } = PLAYBOOK_SAMPLES[sample]
      Object.assign(values, { name, description, body })
    }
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
      kind_fixed: values.resource_kind === 'dataset',
      sample,
      carry,
    })
  })

  /** 写入失败 → 页面上的总说明与逐项问题。 */
  const failureOf = (
    error: Failure,
    kind: ReturnType<typeof measureSourceKind>,
    /** 没存成的那份文件，头部占几行。 */
    header: number,
    values: KbFormValues,
    /** 交上来的影响编号，没有是空的。 */
    seen: string,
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
        if (i.code === 'playbook') {
          add('body', playbookIssueText(i.message ?? '', header))
          continue
        }
        if (/^check\.(fields|reviewer)/.test(field) || /check 只有三种写法/.test(i.message ?? '')) {
          const { key, say } = checkMissing(values)
          add(key, say)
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
                : normWords(i.message ?? '')))
        add(known, known === '' && field ? `${FIELD_LABEL[field] ?? field}：${msg}` : msg)
      }
      return {
        error: { code: error.code, message: kbErrorText('save', error.code), problems: [] },
        problems,
      }
    }
    const message = kbErrorText(
      'save',
      error.code,
      error.code === 'impact_changed' ? impactReason(seen, details) : details?.reason,
    )
    if (error.code === 'invalid_path') add('name', message)
    return { error: { code: error.code, message, problems: [] }, problems }
  }

  /** 新选的角色进不了这条规范所属的项目：为什么存不了。`before` 是文件里现在写的，角色和项目都没动过的不核。 */
  const roleProblem = async (
    now: KbFormValues,
    before: KbFormValues | null,
  ): Promise<string | null> => {
    const { check, check_role: id, workspace } = now
    if (check !== 'reviewer' || id === '') return null
    if (before?.check_role === id && before.workspace === workspace) return null
    const role = (await principals()).find((p) => p.id === id)
    if (role === undefined) return '找不到这个角色了，请重新选。'
    return workspace === '' || role.workspaces.includes(workspace)
      ? null
      : `“${hide(role.name)}”进不了这条规范所属的项目，请换一个角色。`
  }
  const roleFailure = (say: string) => ({
    error: {
      code: 'validation_failed',
      message: kbErrorText('save', 'validation_failed'),
      problems: [],
    },
    problems: new Map([['check_role', [say]]]),
  })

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
  const save = async (
    id: string,
    content: (current: string | null) => string,
    check: (current: string | null, base: string | null) => Result<null> | null,
    /** 本人看到的是哪一版影响；那时没有哪里在用是空的。 */
    seen: string,
  ) => {
    if (stopped()) return busy()
    const saved = await withWriteLock(deps.home, async (lock) => {
      if (stopped()) return busy()
      const facts = await readKbFacts(deps.home, id, null)
      if (!facts.ok) return facts
      const problem = check(facts.data.current, facts.data.base)
      if (problem) return problem
      return writeKnowledge(
        deps.home,
        { id, content: content(facts.data.current), ...(seen === '' ? {} : { impact: seen }) },
        {
          actor: 'user',
          lock,
          now: new Date(deps.now()),
          registeredSecrets: deps.registeredSecrets,
        },
      )
    })
    if (saved.ok && id.startsWith('skills/')) await deps.everySync?.()
    return saved
  }

  const idOfNew = (tier: KbFormTier, name: string) =>
    tier === 'norm' ? `norms/${name}` : tier === 'internal' ? `internal/${name}` : `skills/${name}`

  /** 没保存、回到表单时带上的。 */
  type Again = Pick<KbFormModel, 'error' | 'problems'> &
    Partial<Pick<KbFormModel, 'preview' | 'impact' | 'seen'>>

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
    const again = (status: number, f: Again) =>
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
          preview: f.preview ?? null,
          impact: f.impact ?? null,
          seen: f.seen ?? formValue(form, 'impact') ?? '',
          choose_type: tier === 'internal' && values.type === '',
          kind_fixed: c.req.query('kind') === 'dataset',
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
    if (tier === 'skill' && form.has('_preview')) {
      // 名字和描述还没写好也能先看。
      const draft = kind === 'skill' ? name : 'new-page'
      const description = values.description.trim() || '新做法'
      const text = kbFileOf(tier, { ...values, name: draft, description }, null, null, false)
      const ahead = await lookAhead(`skills/${draft}`, text)
      const taken = await readKbFacts(deps.home, `skills/${draft}`, null)
      if (!taken.ok || taken.data.current === null) return again(200, ahead)
      // 和保存时说的一样；那一页的影响和这份新的无关。
      return again(200, {
        ...ahead,
        impact: null,
        error: ahead.error ?? {
          code: 'entry_exists',
          message: '已经有一条用这个名字的知识了，保存之前请换一个名字。',
          problems: [],
        },
        problems: new Map([...ahead.problems, ['name', [NAME_TAKEN]]]),
      })
    }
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
    const denied = tier === 'norm' ? await roleProblem(values, null) : null
    if (denied !== null) return again(400, roleFailure(denied))
    const sourceKind = measureSourceKind(await internalSources(deps.home), values.m_source)
    // 改成资料库、正文还空着：带着五个小标题回来填；又改回别的，没动过的小标题跟着去掉。
    if (values.resource_kind === 'dataset' && values.body.trim() === '') values.body = DATASET_BODY
    if (values.resource_kind !== 'dataset' && values.body === DATASET_BODY) values.body = ''
    const file = kbFileOf(tier, values, null, null, sourceKind === 'probe')
    const seen = formValue(form, 'impact') ?? ''
    const r = await save(
      id,
      () => file,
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
      seen,
    )
    if (r.ok) return c.redirect(`${kbEntryHref(id)}?saved=1`, 303)
    if (r.error.code === 'entry_exists') {
      return again(409, {
        error: { code: 'entry_exists', message: r.error.message, problems: [] },
        problems: new Map([['name', [NAME_TAKEN]]]),
      })
    }
    return again(kbStatus(r.error), {
      ...failureOf(r.error, sourceKind, headerLines(file), values, seen),
      ...impactAfter(r.error),
    })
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
    | {
        ok: true
        tier: KbFormTier
        values: KbFormValues
        base: string
        /** 当前的全文。 */
        text: string
        /** 规范里写坏了、要重填的几项。 */
        problems: Map<string, string[]>
        /** 项目写坏了：修改时也要能重选。 */
        workspace_open: boolean
      }
    /** 303：在网页上改不了，回条目页看哪里坏了。409：有一项要先到文件夹里改好，`fix` 说明怎么改。 */
    | { ok: false; status: number; fix?: PageError }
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
      return {
        ok: true,
        tier,
        values,
        base: facts.data.base,
        text: current,
        problems: new Map(),
        workspace_open: false,
      }
    }
    const read = trustedEntryOf(entryIdToPath(id) ?? id, new TextEncoder().encode(current))
    const broken = tier === 'norm' && !read.ok ? normTrouble(current, read.issues) : null
    const parsed = parseFrontmatter(current)
    if (broken?.editable === false) return { ok: false, status: 303 }
    if (!parsed.ok) return { ok: false, status: 404 }
    if (tier === 'norm' && nextNormVersion(parsed.data.data.version) === null)
      return { ok: false, status: 409, fix: inFolder.version(id) }
    if (tier === 'skill' && skillMetadata(parsed.data.data) === null)
      return { ok: false, status: 409, fix: inFolder.metadata(id) }
    const form = kbFormOf(tier, parsed.data.data, parsed.data.body, today())
    const workspace_open = form.workspace === WORKSPACE_BROKEN
    const problems = new Map(
      (broken?.items ?? [])
        .filter((i) => !REFILLED.has(i.key))
        .map((i) => [
          i.key,
          [i.key === 'check' ? '请选一种核法。' : `${i.say}。`, i.raw && wasWritten(i.raw)]
            .filter(Boolean)
            .map(hide),
        ]),
    )
    if (workspace_open && !problems.has('workspace'))
      problems.set('workspace', [`${NORM_ITEM_SAYS.workspace}。`])
    // 还没写度量的决策：度量各项先按缺省填好（指标空着就不写，保存时不会带上）。
    const values =
      form.type === 'decision' && form.m_metric === ''
        ? withMeasureDefaults(form, nextReport())
        : form
    return {
      ok: true,
      tier,
      values,
      base: facts.data.base,
      text: current,
      problems,
      workspace_open,
    }
  }
  /** 打开修改页时说一句：这条现在用不了。 */
  const brokenError = (tier: KbFormTier): PageError => ({
    code: 'norm_broken',
    message: `这条${tier === 'norm' ? '规范' : '知识'}现在用不了，任务不会带上它。请把下面标红的几项改好再保存。`,
    problems: [],
  })
  /** 网页上改不了、要到文件夹里改的几项。 */
  const inFolder = {
    version: (id: string): PageError => ({
      code: 'version_broken',
      message: `版本号写坏了，没法往上加。请到知识库文件夹里打开 ${entryIdToPath(id)}，把 version 改成从 1 开始的整数，改完提交，再回来改。`,
      problems: [],
    }),
    metadata: (id: string): PageError => ({
      code: 'metadata_broken',
      message: `附加信息写坏了，看不出这个技能属于哪个项目。请到知识库文件夹里打开 ${entryIdToPath(id)}，把 metadata 改成一行一项的写法，例如下面缩进一行写 workspace: ws/项目名，改完提交，再回来改。`,
      problems: [],
    }),
  }
  /** 修改页打不开：为什么，去哪里改。 */
  const notOpened = (
    c: Context,
    id: string,
    { status, fix }: { status: number; fix?: PageError },
  ): Response | Promise<Response> => {
    if (status === 303) return c.redirect(kbEntryHref(id), 303)
    if (status === 404) return notFound(c)
    return messagePage(
      c,
      status,
      '没有打开修改页',
      fix ?? { code: 'git_failed', message: '现在读不到知识库，请稍后刷新再试。', problems: [] },
    )
  }

  /** 一条写坏的规范：哪几项坏了、网页上改不改得了。 */
  interface NormTrouble {
    editable: boolean
    /** `key` 是表单项；整个文件的问题是空串。 */
    items: { key: string; say: string; raw: string }[]
  }
  const normTrouble = (text: string, issues: readonly KbIssue[]): NormTrouble => {
    const parsed = parseFrontmatter(text)
    if (!parsed.ok)
      return { editable: false, items: [{ key: '', say: headProblem(text), raw: '' }] }
    const header = parsed.data.data
    const raws = brokenNormItems(header)
    const unknown = Object.keys(header).filter((k) => !Object.hasOwn(normHeader.shape, k))
    return {
      editable: unknown.length === 0 && nextNormVersion(header.version) !== null,
      items: [
        ...unknown.map((k) => ({ key: '', say: `不认识“${k}”这一项，请删掉`, raw: '' })),
        ...[...raws].map(([key, raw]) => ({
          key,
          raw,
          say:
            raw === ''
              ? '没写'
              : (NORM_ITEM_SAYS[key] ??
                fieldWords(issues.find((i) => i.field.split('.')[0] === key)?.message ?? '认不出')),
        })),
        // 头部以外的：正文太长、文件太大。
        ...issues
          .filter((i) => i.code !== 'unknown_field' && !raws.has(i.field.split('.')[0] as string))
          .map((i) => ({ key: i.field, say: fieldWords(i.message), raw: '' })),
      ],
    }
  }
  /** 开头那段设置读不出来：哪一行。 */
  const headProblem = (text: string): string => {
    const r = parseFrontmatter(text)
    const line = r.ok ? null : /\bline (\d+)/.exec(r.error.message)?.[1]
    if (!r.ok && r.error.code === 'missing_frontmatter')
      return '文件最前面要有一段设置，夹在两行 --- 中间，现在没有'
    return `最前面两行 --- 中间的设置写错了，读不出来${line ? `，看第 ${Number(line) + 1} 行` : ''}`
  }

  const brokenIn = (snap: KbSnapshot, id: string): boolean =>
    snap.ok && [...snap.broken.norm, ...snap.broken.internal, ...snap.broken.skill].includes(id)
  /** 写坏了的一条：哪里坏了、去哪里改、原文。 */
  const brokenModel = (snap: Extract<KbSnapshot, { ok: true }>, id: string): KbBrokenModel => {
    const path = entryIdToPath(id) ?? id
    const text = sourceOf(snap, path)
    const read = trustedEntryOf(path, new TextEncoder().encode(text))
    const issues = read.ok ? [] : read.issues
    const parsed = parseFrontmatter(text)
    const title = parsed.ok ? parsed.data.data.title : null
    const norm = classifyEntryId(id)?.kind === 'norm' && text !== ''
    const { editable, items } = norm
      ? normTrouble(text, issues)
      : {
          editable: false,
          items:
            !parsed.ok && text !== ''
              ? [{ key: '', say: headProblem(text), raw: '' }]
              : issues.map((i) => ({ key: '', say: fieldWords(i.message), raw: '' })),
        }
    return {
      id,
      slug: id.startsWith('norms/') ? 'norms' : id.startsWith('skills/') ? 'skills' : 'internal',
      title:
        typeof title === 'string' && title.trim() !== '' ? title : (id.split('/').at(-1) ?? id),
      file: path,
      editable,
      problems:
        text === ''
          ? ['这个文件是空的、太大，或者不是正常的文字文件']
          : items.map(({ key, say, raw }) => {
              const label = FIELD_LABEL[key]
              return webWording(
                `${label && !say.startsWith(label) ? `${label}：` : ''}${say}。${raw && wasWritten(raw)}`,
              )
            }),
      text,
    }
  }

  /** 当前提交里这个文件的全文；没有是空的。 */
  const sourceOf = (snap: Extract<KbSnapshot, { ok: true }>, path: string): string => {
    const file = snap.tree?.tree.find((t) => t.path === path)
    return (file && snap.tree?.blobs.get(file.oid)?.toString('utf8')) ?? ''
  }

  /** 标题下面的几项。规范怎么核写在"详情"里，不再写一遍；别的知识写种类和第几版。 */
  const entryFacts = async (e: TrustedEntry, ctx: RowContext): Promise<string[]> =>
    e.tier === 'norm'
      ? factsOf(e, ctx).slice(0, 2)
      : [
          ...(e.tier === 'internal' ? factsOf(e, ctx) : []),
          ...(await versionFact(e.id, ctx.versions)),
        ]
  /** 第几版；技能里的文件和 bot 读到的一样，按整个技能算。 */
  const versionFact = async (id: string, versions: RowContext['versions']): Promise<string[]> => {
    const version = await currentPageVersion(brain, id, null)
    if (version !== null) return [`第 ${version} 版`]
    // 数得出第几版、现在却给不出：文件夹里这一页改过还没提交。
    return versions === null ? [] : ['有改动还没提交']
  }

  const replacedBy = (
    snap: Extract<KbSnapshot, { ok: true }>,
    e: TrustedEntry,
    know: KnowledgeSnapshot,
  ): KbEntryModel['superseded_by'] => {
    const id = supersededById(e)
    if (id === null) return null
    const target = snap.entries.find((x) => x.id === id)
    return {
      id,
      title: target ? entryTitle(target, know) : null,
      why: Object.values(snap.broken).flat().includes(id) ? 'broken' : 'gone',
      decision: e.tier === 'internal' && e.header.type === 'decision',
    }
  }

  /** 正文前面就要看到的：资料库多久更新、怎么读；决策期待什么、怎么算达到、哪天判定。 */
  const leadOf = (e: TrustedEntry, sources: readonly MeasureSourceOption[]): KbField[] => {
    if (isDataset(e)) {
      const h = e.header as Record<string, unknown>
      return [
        { label: '多久更新', value: String(h.updates) },
        { label: '怎么读', value: String(h.read_with) },
      ]
    }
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
    const words = aliasesOf(e)
    return words.length > 0 ? [{ label: '常见问法', value: [...new Set(words)] }] : []
  }
  type Work = Awaited<ReturnType<typeof workKinds>>
  const fieldsOf = (e: TrustedEntry, ctx: RowContext, work: Work): KbField[] => [
    ...aliasField(e),
    ...ownFieldsOf(e, ctx, work),
  ]
  const ownFieldsOf = (e: TrustedEntry, ctx: RowContext, work: Work): KbField[] => {
    const h = e.header as Record<string, unknown>
    if (e.tier === 'norm') {
      const { check } = e.header
      const how =
        typeof check === 'object'
          ? normCheckText(check, (id) => roleName(ctx.names, id))
          : NORM_CHECK_CHOICES.remind
      return [
        {
          label: '适用哪几类活',
          value: e.header.deliverables
            ? e.header.deliverables.map((d) => work.titles.get(d) ?? d)
            : '所有任务',
        },
        {
          label: '怎么核',
          value:
            typeof check === 'object' && 'fields' in check
              ? [
                  `${how}，这几项要填：`,
                  ...check.fields.map((f) => work.required.find((r) => r.value === f)?.label ?? f),
                ]
              : how,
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
    know: KnowledgeSnapshot,
  ): Record<string, string> => {
    const wanted = new Set(bodyLinks(body, entryIdToPath(id) ?? id).map((l) => l.target))
    return Object.fromEntries([
      ...snap.entries.filter((e) => wanted.has(e.id)).map((e) => [e.id, entryTitle(e, know)]),
      ...snap.attachments
        .filter((a) => wanted.has(a.id))
        .map((a) => [a.id, a.id.split('/').at(-1) ?? a.id]),
    ])
  }

  /** 要靠岗位开始的做法，在哪些项目能用；只能由本人建成普通任务的不写。 */
  const usesOf = async (ctx: RowContext, view: PlaybookView | null, id: string) => {
    if (view === null || view.problems.length > 0) return []
    const page = id.slice('skills/'.length)
    const refs = ctx.projects.refs.filter((ref) => ref !== GLOBAL_REF)
    const uses = await Promise.all(
      usableIn(ctx.know, page, refs).map((ref) => playbookUse(deps, ctx.know, ref, page)),
    )
    return uses
      .filter((u) => u !== null)
      .filter((u) => u.opens === 'run' || u.entry !== null)
      .map((u) => ({ ...u, missing: u.missing.map((m) => ({ ...m, text: webWording(m.text) })) }))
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
      'check',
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
      .filter(([k]) => !(isDataset(e) && (k === 'updates' || k === 'read_with')))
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
      if (!m.ok) return notOpened(c, id, m)
      return renderForm(c, {
        mode: 'edit',
        tier: m.tier,
        id,
        base: m.base,
        values: m.values,
        problems: m.problems,
        workspace_open: m.workspace_open,
        error: m.problems.size > 0 ? brokenError(m.tier) : null,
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
        facts: [
          ...(await versionFact(id, await pageVersionsAt(brain, snap.commit))),
          `保质期到 ${r.expires_on}`,
        ],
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
        playbook: null,
        uses: [],
        dataset: false,
        used: [],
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
      const know = await knowledge.take()
      const owner = snap.entries.find((x) => x.id === a.skill)
      model = hideAll({
        id,
        slug: 'skills',
        title: id.split('/').at(-1) ?? id,
        summary: '',
        project: null,
        facts: await versionFact(id, await pageVersionsAt(brain, snap.commit)),
        state: null,
        superseded_by: null,
        lead: [],
        fields: [],
        other: [],
        body: text,
        titles: linkedTitles(snap, id, text, know),
        skill: { id: a.skill, title: owner ? entryTitle(owner, know) : a.skill },
        files: [],
        research: null,
        playbook: null,
        uses: [],
        dataset: false,
        used: [],
        pending,
        auto: await autoLast(),
      })
    } else {
      const e = snap.entries.find((x) => x.id === id)
      if (!e)
        return brokenIn(snap, id)
          ? gate.page(c, <KbBrokenPage model={hideAll(brokenModel(snap, id))} />)
          : notFound(c)
      const projects = await projectNames()
      const ctx = await rowContext(snap, projects)
      const view = viewContext(snap, ctx)
      const playbook = playbookView(ctx.know, id, {
        ...view,
        header: headerLines(sourceOf(snap, `${id}/SKILL.md`)),
      })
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
        title: entryTitle(e, ctx.know),
        summary: summaryOf(e, ctx.know),
        project: scopeText(e, projects),
        facts: await entryFacts(e, ctx),
        state: stateOf(e, ctx.know),
        superseded_by: replacedBy(snap, e, ctx.know),
        lead: leadOf(e, await internalSources(deps.home)),
        fields: fieldsOf(e, ctx, await workKinds()),
        other: otherOf(e),
        body: e.body,
        titles: linkedTitles(snap, id, e.body, ctx.know),
        skill: null,
        files:
          e.tier === 'skill' ? snap.attachments.filter((a) => a.skill === id).map((a) => a.id) : [],
        research: null,
        playbook,
        uses: await usesOf(ctx, playbook, id),
        dataset: isDataset(e),
        used: tasksUsing(deps.ledger, id, deps.registeredSecrets),
        pending,
        auto: await autoLast(),
      })
    }
    return gate.page(
      c,
      <KbEntryPage
        model={model}
        projects={await projectNames()}
        saved={saved}
        showPages={c.req.query('pages') !== 'off'}
      />,
    )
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
    const fixed = (from: KbFormValues, open: boolean) => {
      // 项目写坏了的能重选；没带这一项的照旧按文件。
      if (!open || !form.has('workspace')) values.workspace = from.workspace
      if (tier === 'internal') values.type = from.type
    }
    const pre = await editModel(id)
    if (!pre.ok) return notOpened(c, id, pre)
    const open = pre.workspace_open
    fixed(pre.values, open)
    const base = formValue(form, '_base') ?? ''
    const same = pre.base === base
    // 打开之后又被改过的，照下面的冲突走。
    const refused = (status: number, f: Again) =>
      renderForm(
        c,
        {
          mode: 'edit',
          tier,
          id,
          base,
          values,
          problems: f.problems,
          workspace_open: open,
          error: f.error,
          preview: f.preview ?? null,
          impact: f.impact ?? null,
          seen: f.seen ?? formValue(form, 'impact') ?? '',
          choose_type: false,
          carry: '',
        },
        status,
      )
    if (same && values.workspace === WORKSPACE_BROKEN)
      return refused(400, {
        error: {
          code: 'validation_failed',
          message: kbErrorText('save', 'validation_failed'),
          problems: [],
        },
        problems: new Map([['workspace', [`${WORKSPACE_BROKEN_TEXT}。`]]]),
      })
    const fileOf = (current: string | null, probe: boolean) => {
      if (tier === 'file') return values.content
      const parsed = current === null ? null : parseFrontmatter(current)
      const header = parsed?.ok ? parsed.data.data : null
      if (header && parsed?.ok) fixed(kbFormOf(tier, header, parsed.data.body, today()), open)
      return kbFileOf(tier, values, header, current, probe)
    }
    if (tier === 'skill' && form.has('_preview'))
      return refused(200, await lookAhead(id, fileOf(pre.text, false)))
    const denied = tier === 'norm' && same ? await roleProblem(values, pre.values) : null
    if (denied !== null) return refused(400, roleFailure(denied))
    const sourceKind = measureSourceKind(await internalSources(deps.home), values.m_source)
    let fresh: string | null = null
    let written = ''
    const seen = formValue(form, 'impact') ?? ''
    const r = await save(
      id,
      (current) => {
        written = fileOf(current, sourceKind === 'probe')
        return written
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
      seen,
    )
    if (r.ok) return c.redirect(`${kbEntryHref(id)}?saved=1`, 303)
    if (r.error.code === 'not_found') return notFound(c)
    if (r.error.code === 'entry_changed' && fresh !== null) {
      // 打开编辑页之后这条又改过：不保存，换成最新内容让人重新改。
      const m = await editModel(id)
      if (!m.ok) return notOpened(c, id, m)
      return renderForm(
        c,
        {
          mode: 'edit',
          tier: m.tier,
          id,
          base: m.base,
          values: m.values,
          draft: kbFormFrom(form),
          problems: m.problems,
          workspace_open: m.workspace_open,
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
    return refused(kbStatus(r.error), {
      ...failureOf(r.error, sourceKind, headerLines(written), values, seen),
      ...impactAfter(r.error),
    })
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
    const ctx = await rowContext(snap, projects)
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
            rows: slug === 'research' ? research(false) : inScope.map((e) => rowOf(e, ctx)),
            more: 0,
            similar: false,
          }
        : slug === 'research'
          ? listed(research(false))
          : await searched(query, inScope, ctx)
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
