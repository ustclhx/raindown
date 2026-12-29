import {
  AUTO_APPLY_TRIAL_SAMPLES,
  type AutoApplyStatus,
  autoRecentText,
  autoTrialText,
  dateWords,
  type TrustedEntry,
} from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Badge,
  Button,
  ButtonLink,
  cn,
  Disclosure,
  EmptyState,
  Input,
  ItemRow,
  ItemRows,
  KeyValue,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  Select,
  StatusBadge,
  sectionCrumb,
  TaskRow,
  TaskRows,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { type BodyLinks, CodeBlock, KnowledgeBody } from './knowledge-body.tsx'
import { DECISION_STATUS_TEXT, type KbFormTier } from './knowledge-form.ts'
import {
  GROUP_TEXT,
  KB_GROUPS,
  type KbGroup,
  type PlaybookView,
  type UsedBy,
} from './knowledge-pages.ts'
import { entryWorkspace } from './knowledge-read.ts'
import { AbsoluteTime, KB_PATROL, kbEntryHref, Time } from './page.tsx'
import { GLOBAL_REF, type ProjectNames } from './project-names.ts'
import { SitePage, type SitePageProps } from './shell.tsx'
import { suggestionHref } from './suggestion-views.tsx'
import { type PageError, taskHref } from './task-shared.tsx'
import { webWording } from './wording.tsx'

/**
 * 知识页（add-reviewed-knowledge D16；task-board-web"知识页""知识页的新建、编辑与整理入口"）；新建和修改在
 * `knowledge-form-views.tsx`。
 *
 * 给不懂技术的人看：谁提了修改在等你批准、现在有哪些规矩和资料、哪几处要整理。模型里的文字已在路由中遮蔽过；
 * 外部调研的文字另经出口函数与清洗，原文放在标"外部内容"的框里。这里只用 JSX 默认转义输出。
 */

export const KB_TIER_SLUGS = ['norms', 'internal', 'skills', 'research'] as const
export type KbTierSlug = (typeof KB_TIER_SLUGS)[number]

export const TIER_TEXT: Record<KbTierSlug, { name: string; help: string }> = {
  norms: { name: '规范', help: '必守的规矩' },
  internal: { name: '内部知识', help: '项目说明、计划、资源、决策、笔记和资料库' },
  skills: { name: '技能', help: '某一类活怎么做' },
  research: { name: '外部调研', help: '角色从外部查来的资料' },
}

/** 首页列的几行：做法和供参考的技能是同一级，分开数。 */
export const KB_SHELVES = [
  { key: 'norms', group: 'must', slug: 'norms', ...TIER_TEXT.norms },
  {
    key: 'playbooks',
    group: 'must',
    slug: 'skills',
    name: '做法',
    help: '一件活怎么做、交什么、怎么核',
  },
  { key: 'internal', group: 'reference', slug: 'internal', ...TIER_TEXT.internal },
  {
    key: 'skills',
    group: 'reference',
    slug: 'skills',
    name: '供参考的技能',
    help: '某一类活的步骤和经验',
  },
  { key: 'research', group: 'unverified', slug: 'research', ...TIER_TEXT.research },
] as const satisfies readonly {
  key: string
  group: KbGroup
  slug: KbTierSlug
  name: string
  help: string
}[]
type Shelf = (typeof KB_SHELVES)[number]
export type KbShelfKey = Shelf['key']
const shelfOf = (key: KbShelfKey): Shelf => KB_SHELVES.find((s) => s.key === key) as Shelf
const shelfHref = (s: Shelf): string =>
  s.slug === 'skills' ? `${kbTierHref(s.slug)}#${s.key}` : kbTierHref(s.slug)

export const SLUG_OF_TIER = {
  norm: 'norms',
  internal: 'internal',
  skill: 'skills',
  research: 'research',
} as const

/** 直接进这一种技能的新建表单。 */
export const newSkillHref = (kind: 'playbook' | 'plain'): string =>
  `/ui/knowledge/new?tier=skills&kind=${kind}`
export const kbEditHref = (id: string): string => `/ui/knowledge/entry/${id}/edit`
export const kbTierHref = (slug: KbTierSlug): string => `/ui/knowledge/${slug}`
export const KB_HOME = '/ui/knowledge'

/** 知识各页的外壳：导航标在"知识"。 */
export const KbShell: FC<Omit<SitePageProps, 'current'>> = (page) => (
  <SitePage current="knowledge" {...page} />
)

export const Unverified: FC = () => (
  <span data-external="true" data-badge="unverified">
    <Badge>外部 · 未核实</Badge>
  </span>
)

/** 读不到知识库。`retry` 是这一页自己的地址。 */
const KbUnavailable: FC<{ retry: string }> = ({ retry }) => (
  <EmptyState
    kind="error"
    title="现在读不到知识库"
    action={<ButtonLink href={retry}>再试一次</ButtonLink>}
    data-kb-unavailable
  >
    文件夹可能被移走了，或者还没建好。再试还是不行，就在终端运行{' '}
    <code className="font-mono">raindown doctor</code> 查原因。
  </EmptyState>
)

/** 知识库文件夹里有没提交的改动（首页与需要整理页）。 */
const Uncommitted: FC = () => (
  <div data-uncommitted="">
    <Alert variant="waiting" title="知识库文件夹里有改动还没提交">
      提交以后才生效，下面是现在生效的内容。
    </Alert>
  </div>
)

/** 谁提的：名字以英文或数字收尾时空一格。 */
export const proposedBy = (name: string) => `${name}${/[!-~]$/.test(name) ? ' ' : ''}提的`

/** 一行里标题下面的说明，最多两行。 */
export const RowText: FC<{ children: ReactNode }> = ({ children }) => (
  <span className="line-clamp-2 text-muted-foreground">{children}</span>
)

/** 标题后面的数量，和 `Section` 的一样，是 0 就不写；`of` 给测试认是哪个数。 */
const Counted: FC<{ title: string; of: string; n: number }> = ({ title, of, n }) => (
  <>
    {title}
    {n > 0 ? (
      <>
        {' '}
        <span data-count={of} className="text-note font-normal text-muted-foreground tabular-nums">
          {n}
        </span>
      </>
    ) : null}
  </>
)

/** 适用哪些项目，知识各页同一种写法。技能写明"全局"的只给全局项目的任务用，和不写项目不是一回事。 */
export function workspaceText(tier: KbFormTier, ws: string, projects: ProjectNames): string {
  if (tier === 'skill' && ws === GLOBAL_REF) return `${projects.of(ws)}（仅限全局项目的任务）`
  return ws === '' || (tier === 'internal' && ws === GLOBAL_REF) ? '所有项目' : projects.of(ws)
}

/** 一条知识适用哪些项目。 */
export const scopeText = (e: TrustedEntry, projects: ProjectNames) =>
  workspaceText(e.tier, entryWorkspace(e) ?? '', projects)

// ---------- 列表里的一条 ----------

export interface KbListRow {
  id: string
  slug: KbTierSlug
  /** 技能里写了“怎么跑”的。 */
  playbook: boolean
  title: string
  summary: string
  /** 适用或所属的项目，已写成显示的说法。 */
  project: string
  /** 一行补充说明（规范：版本、生效日期、怎么核；内部知识：种类；技能：版本）。 */
  facts: string[]
  state: KbState | null
}

/** 这条知识要留意的：被取代了、该核实了、做法写坏了，或决策的状态。 */
export type KbState = 'superseded' | 'stale' | 'approved' | 'proposed' | 'rejected' | 'unusable'

const KbStatus: FC<{ state: KbState }> = ({ state }) =>
  state === 'proposed' || state === 'rejected' ? (
    <Badge>{DECISION_STATUS_TEXT[state]}</Badge>
  ) : (
    <StatusBadge status={state} />
  )

/** 搜到的：按相关度排，只列前面的。 */
export interface KbFound {
  rows: KbListRow[]
  /** 没列出来的条数。 */
  more: number
  /** 没有一条对得上搜的词，列出来的都只是意思相近。 */
  similar: boolean
}

/** 一条知识恰好在一行里：只看它是哪一级、有没有“怎么跑”。 */
export const shelfOfRow = (row: Pick<KbListRow, 'slug' | 'playbook'>): Shelf =>
  shelfOf(row.slug === 'skills' ? (row.playbook ? 'playbooks' : 'skills') : row.slug)

/** `tier` 为真时写出属于哪一组、是哪一种（各级混在一起的搜索结果）。 */
const EntryRow: FC<{ row: KbListRow; tier?: boolean }> = ({ row, tier }) => (
  <ItemRow
    data-entry={row.id}
    href={kbEntryHref(row.id)}
    title={row.title}
    status={
      row.slug === 'research' ? <Unverified /> : row.state ? <KbStatus state={row.state} /> : null
    }
    meta={
      <MetaLine
        project={row.project}
        more={[
          ...(tier ? [GROUP_TEXT[shelfOfRow(row).group].name, shelfOfRow(row).name] : []),
          ...row.facts,
        ]}
      />
    }
  >
    {row.summary ? <RowText>{row.summary}</RowText> : null}
  </ItemRow>
)

/** 搜索框和筛选：普通表单，条件都在地址里。 */
const SearchForm: FC<{ action: string; label: string; query: string; children?: ReactNode }> = ({
  action,
  label,
  query,
  children,
}) => (
  <search>
    <form
      method="get"
      action={action}
      className={cn('flex gap-2', children && 'flex-wrap sm:flex-nowrap')}
      data-form="find"
    >
      <Input
        type="search"
        name="q"
        aria-label={label}
        placeholder={label}
        defaultValue={query}
        maxLength={100}
        className={cn(!children && 'flex-1', children && 'sm:w-auto sm:flex-1')}
      />
      {children}
      <Button>{children ? '筛选' : '搜索'}</Button>
    </form>
  </search>
)

/** 有几条格式不对、没有算进来：放在列表和搜索结果上面。 */
const LeftOut: FC<{ name: string; n: number }> = ({ name, n }) =>
  n > 0 ? (
    <div data-left-out={n}>
      <Alert
        variant="waiting"
        title={`${n} 条${name}格式不对，没有算进来`}
        action={
          <ButtonLink size="sm" href={KB_PATROL}>
            去看哪些要改
          </ButtonLink>
        }
      />
    </div>
  ) : null

const FoundRows: FC<{ found: KbFound; tier?: boolean }> = ({ found, tier = false }) => (
  <>
    {found.similar ? (
      <p className="text-muted-foreground" data-similar="">
        没有哪条写着你搜的词。下面这些只是意思相近，点进去看看是不是你要的。
      </p>
    ) : null}
    <ItemRows>
      {found.rows.map((row) => (
        <EntryRow key={row.id} row={row} tier={tier} />
      ))}
    </ItemRows>
    {found.more > 0 ? (
      <p className="text-note text-muted-foreground" data-more={found.more}>
        只显示最相关的 {found.rows.length} 条，还有 {found.more} 条未列出。换个更具体的说法再搜。
      </p>
    ) : null}
  </>
)

const NoResults: FC<{ title: string; clear: string }> = ({ title, clear }) => (
  <EmptyState
    kind="no-results"
    title={title}
    action={<ButtonLink href={clear}>清除筛选</ButtonLink>}
  />
)

// ---------- 首页 ----------

export interface KbPendingDiff {
  id: string
  /** 改的是哪一条：已有的写标题，新建的写路径。 */
  title: string
  by: string
  created_at: string
  external: boolean
}

/** 首页"自动生效"一块（add-knowledge-evolution D9）。 */
export interface KbAutoModel {
  status: AutoApplyStatus
  /** 最近自动生效的几条，新的在前。 */
  recent: { id: string; title: string; by: string; at: string; reverted: boolean }[]
}

export interface KbHomeModel {
  /** 没接建议服务时为 null。 */
  auto: KbAutoModel | null
  /** 刚才开启或关闭没成。 */
  notice: PageError | null
  /** null：读不到知识库。 */
  counts: Record<KbShelfKey, number> | null
  research_expired: number
  /** 各级里格式不对、没有算进条数和搜索结果的。 */
  broken: Record<KbTierSlug, number>
  pending: KbPendingDiff[]
  /** 需要整理的条数；读不到为 null。 */
  patrol: number | null
  uncommitted: boolean
  now: number
  query: string
  /** 搜到的；外部调研没核实过，单独一块。没有在搜时为 null。 */
  found: { trusted: KbFound; research: KbFound } | null
}

const PendingDiffs: FC<{ model: KbHomeModel }> = ({ model }) =>
  model.pending.length === 0 ? (
    <p className="text-muted-foreground" data-section="pending-diffs" data-count="0">
      没有等你批准的知识修改。
    </p>
  ) : (
    <Section
      title="待审的知识修改"
      count={model.pending.length}
      data-section="pending-diffs"
      data-count={model.pending.length}
    >
      <TaskRows kind="waiting">
        {model.pending.map((d) => (
          <TaskRow
            key={d.id}
            data-suggestion-id={d.id}
            href={suggestionHref(d.id)}
            title={d.title}
            meta={
              <MetaLine who={proposedBy(d.by)} time={<Time iso={d.created_at} now={model.now} />} />
            }
            look={{ kind: 'waiting', reason: '等你批准', go: '去看' }}
          >
            {d.external ? (
              <span data-external="true">
                <Badge>含外部内容</Badge>
              </span>
            ) : null}
          </TaskRow>
        ))}
      </TaskRows>
    </Section>
  )

const Groups: FC<{ model: KbHomeModel; counts: Record<KbShelfKey, number> }> = ({
  model,
  counts,
}) =>
  KB_GROUPS.map((group) => {
    const shelves = KB_SHELVES.filter((s) => s.group === group)
    const total = shelves.reduce((n, s) => n + counts[s.key], 0)
    return (
      <Section
        key={group}
        title={GROUP_TEXT[group].name}
        count={total}
        data-group={group}
        data-count={total}
      >
        <p className="text-muted-foreground">{GROUP_TEXT[group].help}</p>
        <ItemRows>
          {shelves.map((s) => (
            <ItemRow
              key={s.key}
              data-shelf={s.key}
              href={shelfHref(s)}
              title={<Counted title={s.name} of={s.key} n={counts[s.key]} />}
            >
              <RowText>
                {s.help}
                {s.key === 'research' && model.research_expired > 0
                  ? `；${model.research_expired} 条过了保质期`
                  : ''}
                {s.key !== 'playbooks' && model.broken[s.slug] > 0
                  ? `；另有 ${model.broken[s.slug]} 条格式不对，没有算进来`
                  : ''}
              </RowText>
            </ItemRow>
          ))}
        </ItemRows>
      </Section>
    )
  })

const Patrol: FC<{ n: number | null }> = ({ n }) => (
  <ItemRows>
    {n === null ? (
      <ItemRow data-section="patrol" title="需要整理">
        <RowText>这次没查成，刷新再看。</RowText>
      </ItemRow>
    ) : (
      <ItemRow
        data-section="patrol"
        {...(n > 0 ? { href: KB_PATROL } : {})}
        title={<Counted title="需要整理" of="patrol" n={n} />}
      >
        <RowText>{n > 0 ? '格式不对、链接断了或很久没核实的知识' : '没有发现要整理的'}</RowText>
      </ItemRow>
    )}
  </ItemRows>
)

/** 开关提交到哪。 */
export const KB_AUTO_APPLY = '/ui/knowledge/auto-apply'

/** 自动生效：现在怎样、能不能开、最近写进去了哪些。 */
const AutoApply: FC<{ auto: KbAutoModel; now: number }> = ({
  auto: { status: s, recent },
  now,
}) => (
  <Section title="自动生效" id="auto" data-section="auto-apply" data-state={s.state}>
    <p>
      {s.state === 'on' ? '已开启。' : '还没开启。开启后，'}
      只有新笔记、在笔记或普通资源末尾补的一段，才可能不用你批就写进知识库，还要出处靠得住、通过其他检查。规范、技能、决策、账号和资料库始终要你批。
    </p>
    {s.state === 'on' ? (
      <p data-auto-recent="">{autoRecentText(s.recent)}。错得多了会自动停用，改回由你批。</p>
    ) : (
      <p data-auto-trial="">
        {s.missing > 0 ? `现在先由你批，攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条看准不准：` : ''}
        {autoTrialText(s)}。
      </p>
    )}
    {s.state === 'trial' && s.last_off ? (
      <p className="text-muted-foreground" data-auto-off={s.last_off.by}>
        <AbsoluteTime iso={s.last_off.at} />{' '}
        {s.last_off.by === 'hub'
          ? `自动停用了：当时${webWording(s.last_off.reason ?? '')}。条数从那时重新攒。`
          : '你关掉了自动生效，条数从那时重新攒。'}
      </p>
    ) : null}
    {s.state === 'on' ? (
      <AlertDialog
        trigger="关闭自动生效"
        title="关闭自动生效？"
        description={`之后的知识修改都等你批，已经写进去的不变。想再开启，要重新攒够 ${AUTO_APPLY_TRIAL_SAMPLES} 条。`}
        action={KB_AUTO_APPLY}
        fields={{ state: 'off' }}
        confirm="关闭自动生效"
      />
    ) : s.ready ? (
      <form method="post" action={KB_AUTO_APPLY} data-form="auto-on">
        <input type="hidden" name="state" value="on" />
        <Button variant="primary">开启自动生效</Button>
      </form>
    ) : null}
    {recent.length > 0 ? (
      <>
        <p className="text-muted-foreground">
          最近自动生效的修改，没有经过你确认。点进去看改了什么，不对就退回。
        </p>
        <ItemRows>
          {recent.map((r) => (
            <ItemRow
              key={r.id}
              data-auto-applied={r.id}
              href={suggestionHref(r.id)}
              title={r.title}
              status={r.reverted ? <StatusBadge status="reverted" /> : null}
              meta={<MetaLine who={proposedBy(r.by)} time={<Time iso={r.at} now={now} />} />}
            />
          ))}
        </ItemRows>
      </>
    ) : null}
  </Section>
)

export const KbHomePage: FC<{ model: KbHomeModel }> = ({ model }) => (
  <KbShell title="知识">
    <PageBody>
      {model.notice ? (
        <div data-error-code={model.notice.code} data-notice="">
          <Alert variant="danger" title={model.notice.message} />
        </div>
      ) : null}
      <SearchForm action={KB_HOME} label="搜索全部知识" query={model.query} />
      {model.uncommitted ? <Uncommitted /> : null}
      {model.counts === null ? (
        <>
          <PendingDiffs model={model} />
          <KbUnavailable retry={KB_HOME} />
          {model.auto ? <AutoApply auto={model.auto} now={model.now} /> : null}
        </>
      ) : model.found === null ? (
        <>
          <PendingDiffs model={model} />
          <Patrol n={model.patrol} />
          <Groups model={model} counts={model.counts} />
          {model.auto ? <AutoApply auto={model.auto} now={model.now} /> : null}
        </>
      ) : (
        <>
          <LeftOut name="知识" n={KB_TIER_SLUGS.reduce((n, slug) => n + model.broken[slug], 0)} />
          {model.found.trusted.rows.length === 0 ? (
            <NoResults
              title={`${model.found.research.rows.length > 0 ? '已确认的知识里' : ''}没有找到“${model.query}”`}
              clear={KB_HOME}
            />
          ) : (
            <Section
              title="搜索结果"
              count={model.found.trusted.rows.length + model.found.trusted.more}
              data-section="found"
            >
              <FoundRows found={model.found.trusted} tier />
            </Section>
          )}
          {model.found.research.rows.length > 0 ? (
            <Section
              title="外部调研"
              count={model.found.research.rows.length + model.found.research.more}
              data-section="found-research"
            >
              <FoundRows found={model.found.research} />
            </Section>
          ) : null}
        </>
      )}
    </PageBody>
  </KbShell>
)

// ---------- 某一级的列表 ----------

export interface KbListModel {
  slug: KbTierSlug
  query: string
  /** 筛选：null 为全部，`global` 为不属于任何项目的。 */
  filter: string | null
  projects: ProjectNames
  /** null：读不到知识库。 */
  rows: KbListRow[] | null
  /** 搜索时没列出来的条数。 */
  more: number
  /** 搜到的都只是意思相近。 */
  similar: boolean
  /** 外部调研里过了保质期的（另列）。 */
  expired: KbListRow[]
  /** 这一级里格式不对、列不出来的条数。 */
  broken: number
}

/**
 * 内部知识和技能不写项目的，和写着 `ws/global` 的，筛选里合成一项。
 * 规范不写项目是"所有项目"，外部调研一定写项目，两种都不合并。
 */
export const mergesGlobal = (slug: KbTierSlug) => slug === 'internal' || slug === 'skills'

/** 按项目筛选的各项。地址里写的项目已经不在时也列出来，免得选中的变成别的。 */
function filterOptions({ slug, projects, filter }: KbListModel) {
  const refs = projects.refs.filter((ref) => !(mergesGlobal(slug) && ref === GLOBAL_REF))
  const options = [
    { value: '', label: '全部项目' },
    ...(slug === 'research'
      ? []
      : [{ value: 'global', label: slug === 'skills' ? '所有项目或全局' : '适用所有项目的' }]),
    ...refs.map((ref) => ({ value: ref, label: projects.of(ref) })),
  ]
  return filter === null || options.some((o) => o.value === filter)
    ? options
    : [...options, { value: filter, label: projects.of(filter) }]
}

/** 一级的列表，先写属于哪一组。技能分成做法和供参考的两块，一条也没有也列出来；搜索时按相关度排，每条自己写是哪一组。 */
const ListedRows: FC<{ model: KbListModel; rows: KbListRow[] }> = ({ model, rows }) => {
  const found = { rows, more: model.more, similar: model.similar }
  if (model.slug !== 'skills') return <FoundRows found={found} />
  if (model.query !== '') return <FoundRows found={found} tier />
  return (['playbooks', 'skills'] as const).map((key) => {
    const shelf = shelfOf(key)
    const own = rows.filter((r) => r.playbook === (key === 'playbooks'))
    return (
      <Section
        key={key}
        id={key}
        title={shelf.name}
        {...(own.length > 0 ? { count: own.length } : {})}
        data-shelf={key}
        action={
          <ButtonLink
            size="sm"
            href={newSkillHref(key === 'playbooks' ? 'playbook' : 'plain')}
            data-action={`new-${key}`}
          >
            新建{shelf.name}
          </ButtonLink>
        }
      >
        <GroupLine shelf={shelf} />
        {own.length > 0 ? (
          <FoundRows found={{ rows: own, more: 0, similar: false }} />
        ) : (
          <p className="text-muted-foreground" data-empty-shelf={key}>
            {model.filter === null ? '还没有' : '没有符合条件的'}
            {shelf.name}
          </p>
        )}
      </Section>
    )
  })
}

const GroupLine: FC<{ shelf: Shelf }> = ({ shelf }) => (
  <p className="text-muted-foreground" data-group={shelf.group}>
    {GROUP_TEXT[shelf.group].name}：{GROUP_TEXT[shelf.group].help}
  </p>
)

export const KbListPage: FC<{ model: KbListModel }> = ({ model }) => {
  const { slug, rows, expired } = model
  const { name } = TIER_TEXT[slug]
  const filtered = model.filter !== null || model.query !== ''
  const nothing = rows?.length === 0 && expired.length === 0 && !filtered
  // 技能分两块，各带自己的新建；一条也没有时也照样列。
  const bare = nothing && slug !== 'skills'
  return (
    <KbShell
      title={name}
      tabTitle={`${name} · 知识`}
      crumbs={[sectionCrumb('knowledge')]}
      actions={
        slug === 'research' || slug === 'skills' ? null : (
          <ButtonLink
            variant="primary"
            href={`/ui/knowledge/new?tier=${slug}`}
            data-action="new-entry"
          >
            新建{name}
          </ButtonLink>
        )
      }
    >
      <PageBody>
        <PageHeader title={name} />
        {rows?.length && slug !== 'skills' ? <GroupLine shelf={shelfOf(slug)} /> : null}
        {rows === null ? (
          <KbUnavailable retry={kbTierHref(slug)} />
        ) : bare && model.broken > 0 ? (
          <EmptyState
            kind="error"
            title={`${model.broken} 条${name}格式不对，没有算进来`}
            action={<ButtonLink href={KB_PATROL}>去看哪些要改</ButtonLink>}
          />
        ) : bare ? (
          <EmptyState kind="empty" title={`还没有${name}`}>
            {slug === 'research'
              ? '角色查完资料后会写在这里。'
              : `${TIER_TEXT[slug].help}。点“新建${name}”写第一条。`}
          </EmptyState>
        ) : (
          <>
            {nothing ? null : (
              <SearchForm action={kbTierHref(slug)} label={`搜索${name}`} query={model.query}>
                <Select
                  name="workspace"
                  aria-label="按项目筛选"
                  options={filterOptions(model)}
                  defaultValue={model.filter ?? ''}
                  className="min-w-0 flex-1 sm:w-sidebar sm:flex-none"
                />
              </SearchForm>
            )}
            <LeftOut name={name} n={model.broken} />
            {rows.length > 0 || (slug === 'skills' && model.query === '') ? (
              <ListedRows model={model} rows={rows} />
            ) : expired.length === 0 ? (
              <NoResults title={`没有符合条件的${name}`} clear={kbTierHref(slug)} />
            ) : null}
            {expired.length > 0 ? (
              <Section title="过了保质期" count={expired.length} data-section="expired">
                <p className="text-muted-foreground">
                  角色查资料时已经看不到这些。用不上了，在终端运行{' '}
                  <code className="font-mono wrap-anywhere">raindown kb research remove</code>{' '}
                  删掉。
                </p>
                <ItemRows>
                  {expired.map((row) => (
                    <EntryRow key={row.id} row={row} />
                  ))}
                </ItemRows>
              </Section>
            ) : null}
          </>
        )}
      </PageBody>
    </KbShell>
  )
}

// ---------- 条目页 ----------

export interface KbField {
  label: string
  /** 几条时一行一条。 */
  value: string | string[]
}

export interface KbEntryModel {
  id: string
  slug: KbTierSlug
  title: string
  summary: string
  /** 标题下面一行：项目，和种类、版本这类。 */
  project: string | null
  facts: string[]
  state: KbState | null
  /** 写了被哪一条取代：`title` 为 null 时那一条打不开。 */
  superseded_by: {
    id: string
    title: string | null
    why: 'gone' | 'broken'
    decision: boolean
  } | null
  /** 正文前面就要看到的（决策的预期结果、成效目标、判定日）。 */
  lead: KbField[]
  /** 收在"详情"里的头部字段（已换成中文说法）。 */
  fields: KbField[]
  /** 表单没有专门显示的其他头部字段（原样给出）。 */
  other: { key: string; value: string }[]
  body: string
  /** 正文里引用到、现在还在的知识：标识 → 标题。 */
  titles: BodyLinks['titles']
  /** 技能里的其他文件：所属技能和它的名字；入口页为 null。 */
  skill: { id: string; title: string } | null
  /** 技能入口页：文件夹里的其他文件。 */
  files: string[]
  /** 外部调研：保质期、整理成内部知识的地址。 */
  research: { expired: boolean; distill: string } | null
  /** 做法页：交什么、必读什么、怎么核、现在能不能用来建任务；别的知识为 null。 */
  playbook: PlaybookView | null
  /** 资料库页：查询没有验证过要写明。 */
  dataset: boolean
  /** 最近用过它的任务；技能里的附件和外部调研不会被任务固定，是空的。 */
  used: UsedBy[]
  /** 这条有待批的知识修改。 */
  pending: { id: string }[]
  /** 现在这一版是自动写进来的：哪条建议，是不是整条新写的；本人写过、批过之后为 null。 */
  auto: { suggestion: string; created: boolean } | null
}

const fieldValue = (value: string | string[]): ReactNode =>
  typeof value === 'string' ? (
    value
  ) : (
    <ul className="flex flex-col gap-1">
      {value.map((v) => (
        <li key={v}>{v}</li>
      ))}
    </ul>
  )
const fieldItems = (fields: KbField[]) =>
  fields.map((f) => ({ label: f.label, value: fieldValue(f.value) }))

const Details: FC<{ model: KbEntryModel }> = ({ model }) => (
  <Section title="详情" data-section="fields">
    <KeyValue
      items={[
        ...fieldItems(model.fields),
        { label: '标识', value: <code className="font-mono text-note">{model.id}</code> },
      ]}
    />
    {model.other.length > 0 ? (
      <Disclosure summary="文件里的其他设置">
        <KeyValue
          items={model.other.map((f) => ({
            label: f.key,
            value: <code className="font-mono text-note whitespace-pre-wrap">{f.value}</code>,
          }))}
        />
      </Disclosure>
    ) : null}
  </Section>
)

const Pending: FC<{ list: KbEntryModel['pending'] }> = ({ list }) =>
  list.map((p, i) => (
    <div key={p.id} data-pending-diff="">
      <Alert
        variant="waiting"
        title={list.length === 1 ? '有一份修改等你批准' : `第 ${i + 1} 份修改等你批准`}
        action={
          <ButtonLink size="sm" href={suggestionHref(p.id)}>
            去看
          </ButtonLink>
        }
      />
    </div>
  ))

/** 现在不能按这页做法建任务：哪里不对、怎么改。 */
const Unusable: FC<{ problems: string[] }> = ({ problems }) => (
  <div data-playbook-unusable="">
    <Alert variant="danger" title="现在不能按这页建任务">
      <ul className="flex flex-col gap-1">
        {problems.map((p) => (
          <li key={p} className="wrap-anywhere">
            {p}
          </li>
        ))}
      </ul>
      <p>点“修改”改好后保存，就能用了。已经在做的任务不受影响。</p>
    </Alert>
  </div>
)

/** 做法页：用平常的话写交什么、必读哪几页、怎么核、适用哪几条规范。 */
const Playbook: FC<{ book: PlaybookView }> = ({ book }) => (
  <>
    {book.gives.length > 0 ? (
      <Section title="要交什么" data-section="gives">
        <KeyValue
          items={book.gives.map((g) => ({
            label: g.label,
            value: `${g.how}${g.required ? '，必填' : '，可不填'}`,
          }))}
        />
      </Section>
    ) : null}
    {book.reads.length > 0 ? (
      <Section title="必读" count={book.reads.length} data-section="reads">
        <ItemRows>
          {book.reads.map((r) => (
            <ItemRow
              key={r.id}
              {...(r.title === null ? {} : { href: kbEntryHref(r.id) })}
              title={r.title ?? <span className="font-mono">{r.id}</span>}
            />
          ))}
        </ItemRows>
      </Section>
    ) : null}
    {book.checks.length > 0 ? (
      <Section title="怎么核" data-section="playbook-checks">
        {book.checks.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </Section>
    ) : null}
    {book.norms.length > 0 ? (
      <Section title="要守的规范" count={book.norms.length} data-section="playbook-norms">
        <ItemRows>
          {book.norms.map((n) => {
            const more = [
              ...(n.from === null ? [] : [`${dateWords(n.from)}起要守`]),
              ...(n.only === null ? [] : [`只在项目“${n.only}”里`]),
            ]
            return (
              <ItemRow
                key={n.id}
                href={kbEntryHref(n.id)}
                title={n.title}
                meta={more.length === 0 ? null : <MetaLine more={more} />}
              />
            )
          })}
        </ItemRows>
      </Section>
    ) : null}
  </>
)

/** 最近用过这一页的任务：要停用这一页时，从这里去取消还在做的。 */
const Used: FC<{ used: UsedBy[] }> = ({ used }) =>
  used.length === 0 ? null : (
    <Section title="最近用过它的任务" count={used.length} data-section="used">
      <ItemRows>
        {used.map((t) => (
          <ItemRow
            key={t.id}
            data-used={t.id}
            href={taskHref(t.id)}
            title={t.goal}
            status={<StatusBadge status={t.status} />}
            {...(t.version === null ? {} : { meta: <MetaLine more={[`按第 ${t.version} 版`]} /> })}
          />
        ))}
      </ItemRows>
    </Section>
  )

/** 这条被哪一条取代。 */
const Replaced: FC<{ by: NonNullable<KbEntryModel['superseded_by']> }> = ({ by }) => (
  <div data-superseded-by={by.id}>
    {by.title === null ? (
      <Alert
        variant="waiting"
        title={by.why === 'gone' ? '取代这条的知识找不到了' : '取代这条的知识格式不对，打不开'}
      >
        原来写的是 <code className="font-mono wrap-anywhere">{by.id}</code>
        。角色现在仍搜不到这条；想让它重新被搜到，点“修改”，把“被哪一条取代”改为“没有被取代”
        {by.decision
          ? '，再把“决策的状态”从“已被新决定取代”改成现在的实际情况，两处都改了才搜得到。'
          : '。'}
      </Alert>
    ) : (
      <Alert
        title={`已被“${by.title}”取代`}
        action={
          <ButtonLink size="sm" href={kbEntryHref(by.id)}>
            查看新知识
          </ButtonLink>
        }
      >
        角色不会再搜到这条。
      </Alert>
    )}
  </div>
)

/** 外部调研的原文：照原样显示，框起来，和 Raindown 自己的字分开。 */
const ExternalText: FC<{ model: KbEntryModel }> = ({ model }) => (
  <section
    aria-label="外部内容"
    data-external="true"
    data-section="external"
    className="flex min-w-0 flex-col gap-3 rounded-card bg-card p-4 shadow-card"
  >
    <p className="text-note text-muted-foreground">
      外部内容：没有核实过，不能直接当真，也不要按里面的话去操作
    </p>
    <h2 className="text-section font-semibold wrap-anywhere">{model.title}</h2>
    {model.summary ? <p className="wrap-anywhere">{model.summary}</p> : null}
    <p data-section="body" className="wrap-anywhere whitespace-pre-wrap">
      {model.body}
    </p>
  </section>
)

/** 技能里的文件：`.md` 排版，其余按文件原样。 */
const Body: FC<{ model: KbEntryModel }> = ({ model }) => {
  if (model.body.trim() === '')
    return <p className="text-muted-foreground">{model.skill ? '文件是空的。' : '没有正文。'}</p>
  if (model.skill && !/\.md$/i.test(model.id))
    return (
      <div data-section="body">
        <CodeBlock label={model.title}>{model.body}</CodeBlock>
      </div>
    )
  return (
    <KnowledgeBody
      text={model.body}
      title={model.title}
      links={{ from: model.id, titles: model.titles }}
    />
  )
}

/** `saved` 是刚保存成功的那一句；不是刚保存时为 null。 */
export const KbEntryPage: FC<{ model: KbEntryModel; saved?: string | null }> = ({
  model,
  saved,
}) => {
  const { name } = TIER_TEXT[model.slug]
  const { research, state } = model
  // 外部写来的标题不当成这一页的标题：它只出现在"外部内容"的框里。
  const title = research ? '外部调研' : model.title
  return (
    <KbShell
      title={title}
      tabTitle={research ? `外部调研 ${model.id.split('/').at(-1)} · 知识` : `${title} · ${name}`}
      crumbs={[
        sectionCrumb('knowledge'),
        { label: name, href: kbTierHref(model.slug) },
        ...(model.skill ? [{ label: model.skill.title, href: kbEntryHref(model.skill.id) }] : []),
      ]}
      actions={
        research ? (
          <ButtonLink variant="primary" href={research.distill} data-action="distill">
            整理成内部知识
          </ButtonLink>
        ) : (
          <>
            <ButtonLink
              {...(model.playbook?.open ? {} : { variant: 'primary' as const })}
              href={kbEditHref(model.id)}
              data-action="edit-entry"
            >
              修改
            </ButtonLink>
            {model.playbook?.open ? (
              <ButtonLink variant="primary" href={model.playbook.open} data-action="open-task">
                按这页新建任务
              </ButtonLink>
            ) : null}
          </>
        )
      }
    >
      <PageBody>
        {saved ? (
          <div data-saved="" role="status">
            <Alert variant="done" title={saved} />
          </div>
        ) : null}
        {model.playbook && model.playbook.problems.length > 0 ? (
          <Unusable problems={model.playbook.problems} />
        ) : null}
        <Pending list={model.pending} />
        {model.auto ? (
          <div data-auto-applied={model.auto.suggestion}>
            <Alert
              title={
                model.auto.created
                  ? '这条是自动生效的，没有经过你确认'
                  : '最近一次补充是自动生效的，没有经过你确认'
              }
              action={
                <ButtonLink size="sm" href={suggestionHref(model.auto.suggestion)}>
                  看改了什么
                </ButtonLink>
              }
            />
          </div>
        ) : null}
        {research?.expired ? (
          <div data-expired="">
            <Alert title="过了保质期，角色查资料时已经看不到它" />
          </div>
        ) : null}
        {model.superseded_by ? <Replaced by={model.superseded_by} /> : null}
        <PageHeader
          title={title}
          status={research ? <Unverified /> : state ? <KbStatus state={state} /> : null}
          meta={<MetaLine project={model.project} more={model.facts} />}
        />
        {research ? (
          <ExternalText model={model} />
        ) : (
          <>
            {model.summary ? (
              <p className="text-section wrap-anywhere text-muted-foreground">{model.summary}</p>
            ) : null}
            {model.lead.length > 0 ? <KeyValue items={fieldItems(model.lead)} /> : null}
            {model.playbook ? <Playbook book={model.playbook} /> : null}
            {model.dataset ? <Alert title="查询由你自己的工具执行，Raindown 没有验证过" /> : null}
            <Body model={model} />
          </>
        )}
        {model.files.length > 0 ? (
          <Section title="其他文件" count={model.files.length} data-section="skill-files">
            <ItemRows>
              {model.files.map((f) => (
                <ItemRow
                  key={f}
                  href={kbEntryHref(f)}
                  title={<span className="font-mono">{f.slice(model.id.length + 1)}</span>}
                />
              ))}
            </ItemRows>
          </Section>
        ) : null}
        <Used used={model.used} />
        <Details model={model} />
      </PageBody>
    </KbShell>
  )
}

// ---------- 写坏了的一条 ----------

export interface KbBrokenModel {
  id: string
  slug: KbTierSlug
  title: string
  /** 知识库文件夹里是哪个文件。 */
  file: string
  /** 网页上改得了。 */
  editable: boolean
  problems: string[]
  text: string
}

export const KbBrokenPage: FC<{ model: KbBrokenModel }> = ({ model }) => {
  const { name } = TIER_TEXT[model.slug]
  const what = model.slug === 'norms' ? '规范' : '知识'
  return (
    <KbShell
      title={model.title}
      tabTitle={`${model.title} · ${name}`}
      crumbs={[sectionCrumb('knowledge'), { label: name, href: kbTierHref(model.slug) }]}
      actions={
        model.editable ? (
          <ButtonLink variant="primary" href={kbEditHref(model.id)} data-action="edit-entry">
            修改
          </ButtonLink>
        ) : null
      }
    >
      <PageBody>
        <section data-broken="">
          <Alert variant="danger" title={`这条${what}现在用不了，任务不会带上它，也搜不到它`}>
            <ul className="flex flex-col gap-1">
              {model.problems.map((p) => (
                <li key={p} className="wrap-anywhere">
                  {p}
                </li>
              ))}
            </ul>
            {model.editable ? (
              <p>点“修改”改好后保存，就能用了。</p>
            ) : (
              <p className="wrap-anywhere">
                网页上改不了，请到知识库文件夹里改 <code className="font-mono">{model.file}</code>
                ，改完提交。
              </p>
            )}
          </Alert>
        </section>
        <PageHeader title={model.title} />
        {model.text === '' ? null : (
          <Section title="原文" data-section="body">
            <CodeBlock label={model.file}>{model.text}</CodeBlock>
          </Section>
        )}
      </PageBody>
    </KbShell>
  )
}

// ---------- 需要整理 ----------

export interface KbPatrolGroup {
  kind: string
  title: string
  fix: string
  /** `title` 为 null 时写标识（外部调研不读标题；格式不对的读不出）。 */
  items: { id: string; title: string | null; target: string | null; href: string | null }[]
}

export interface KbPatrolModel {
  /** null：读不到知识库。 */
  groups: KbPatrolGroup[] | null
  uncommitted: boolean
}

export const KbPatrolPage: FC<{ model: KbPatrolModel }> = ({ model }) => (
  <KbShell title="需要整理" tabTitle="需要整理 · 知识" crumbs={[sectionCrumb('knowledge')]}>
    <PageBody>
      <PageHeader title="需要整理" />
      {model.uncommitted ? <Uncommitted /> : null}
      {model.groups === null ? (
        <KbUnavailable retry={KB_PATROL} />
      ) : model.groups.length === 0 ? (
        <EmptyState kind="empty" title="没有发现要整理的">
          格式不对、链接断了或很久没核实的知识会列在这里。
        </EmptyState>
      ) : (
        model.groups.map((g) => (
          <Section key={g.kind} title={g.title} count={g.items.length} data-patrol-kind={g.kind}>
            <p className="wrap-anywhere text-muted-foreground">{g.fix}</p>
            <ItemRows>
              {g.items.map((i) => (
                <ItemRow
                  key={`${i.id} ${i.target ?? ''}`}
                  {...(i.href ? { href: i.href } : {})}
                  title={i.title ?? <span className="font-mono">{i.id}</span>}
                >
                  {i.target ? <RowText>{i.target}</RowText> : null}
                </ItemRow>
              ))}
            </ItemRows>
          </Section>
        ))
      )}
    </PageBody>
  </KbShell>
)
