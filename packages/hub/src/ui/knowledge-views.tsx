import { dateWords, MEASURE_METRICS, OP_WORDS } from '@raindown/core'
import { type FC, Fragment, type ReactNode } from 'react'
import {
  DECISION_STATUS_TEXT,
  INTERNAL_TYPE_HELP,
  INTERNAL_TYPE_TEXT,
  type InternalTypeName,
  type KbFormTier,
  type KbFormValues,
  RESOURCE_KIND_TEXT,
} from './knowledge-form.ts'
import type { MeasureFormInfo } from './measure-form.ts'
import { Crumbs, KB_PATROL, kbEntryHref, Shell, Time } from './page.tsx'
import { GLOBAL_REF, type ProjectNames } from './project-names.ts'
import { textareaValue } from './render.ts'
import { hasOwnProject, NEW_PROJECT_HREF } from './source-views.tsx'
import { suggestionHref } from './suggestion-views.tsx'
import { ErrorBanner, type PageError, TopBar } from './task-shared.tsx'

/**
 * 知识页（add-reviewed-knowledge D16；task-board-web"知识页""知识页的新建、编辑与整理入口"）。
 *
 * 给不懂技术的人看：现在有哪些规矩和资料、哪几处要整理、谁提了修改在等你批。模型里的文字已在路由中遮蔽过；
 * 外部调研的文字另经出口函数与清洗，放在标"外部内容 · 未核实"的框里。这里只用 JSX 默认转义输出，
 * 不写内联脚本和样式。
 */

export const KB_TIER_SLUGS = ['norms', 'internal', 'skills', 'research'] as const
export type KbTierSlug = (typeof KB_TIER_SLUGS)[number]

export const TIER_TEXT: Record<KbTierSlug, { name: string; help: string }> = {
  norms: { name: '规范', help: '建任务时自动带上的必守规矩' },
  internal: {
    name: '内部知识',
    help: '你确认过的项目资料（项目说明、计划、资源、决策、笔记），角色做事时可查',
  },
  skills: {
    name: '技能',
    help: '特定任务才用的做事步骤，由角色自己照着做（Raindown 不会自动执行）',
  },
  research: { name: '外部调研', help: '角色从外面查来的资料，没有核实过，不能直接当真' },
}

export const SLUG_OF_TIER = {
  norm: 'norms',
  internal: 'internal',
  skill: 'skills',
  research: 'research',
} as const

export const kbEditHref = (id: string): string => `/ui/knowledge/entry/${id}/edit`
export const kbTierHref = (slug: KbTierSlug, workspace?: string | null): string =>
  `/ui/knowledge/${slug}${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''}`
export const KB_HOME = '/ui/knowledge'

/** "外部 · 未核实"的小标。 */
const Unverified: FC = () => (
  <span className="tag external" data-external="true" data-badge="unverified">
    外部 · 未核实
  </span>
)

/** 读不到知识库时的一句话。 */
const KbUnavailable: FC = () => (
  <p className="page-error" role="alert" data-kb-unavailable>
    现在读不到知识库（文件夹不在、还没建好，或读取出错）。稍后刷新再看；一直这样就在终端运行{' '}
    <code>raindown doctor</code> 查一下原因。
  </p>
)

/** 知识库文件夹里有没提交的改动时的一句（首页与需要整理页）。 */
const UNCOMMITTED_NOTE =
  '知识库文件夹里有改动还没提交（还没记进历史），还没生效。下面显示的都是已经生效的内容。'

const KbShell: FC<{ title: string; children?: ReactNode }> = ({ title, children }) => (
  <Shell title={title}>
    <body>
      <TopBar current="knowledge" />
      <main className="task-page knowledge-page">{children}</main>
    </body>
  </Shell>
)

// ---------- 首页 ----------

export interface KbPendingDiff {
  id: string
  path: string
  by: string
  created_at: string
  external: boolean
}

export interface KbHomeModel {
  /** null：读不到知识库。 */
  counts: Record<KbTierSlug, number> | null
  research_expired: number
  pending: KbPendingDiff[]
  /** 需要整理的条数；读不到为 null。 */
  patrol: number | null
  uncommitted: boolean
  now: number
}

const PendingDiffs: FC<{ model: KbHomeModel }> = ({ model }) => (
  <section data-section="pending-diffs">
    <h2>
      待审的知识修改 <span data-count="pending">{model.pending.length}</span> 条
    </h2>
    {model.pending.length === 0 ? (
      <p className="empty-note">
        没有等你批的知识修改。角色提了修改会出现在这里，也会出现在看板的“等你”里。
      </p>
    ) : (
      <ul className="role-list">
        {model.pending.map((d) => (
          <li key={d.id} data-suggestion-id={d.id}>
            <a href={suggestionHref(d.id)}>知识修改：{d.path}</a>
            <span className="meta">
              {d.by} 提的 · <Time iso={d.created_at} now={model.now} />
              {d.external ? (
                <>
                  {' '}
                  <span className="tag external" data-external="true">
                    含外部内容
                  </span>
                </>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
    )}
  </section>
)

export const KbHomePage: FC<{ model: KbHomeModel }> = ({ model }) => (
  <KbShell title="知识 · Raindown">
    <h1>知识</h1>
    {model.uncommitted ? (
      <p className="page-notice" role="status" data-uncommitted>
        {UNCOMMITTED_NOTE}
      </p>
    ) : null}
    {/* 有等你批的修改就放最上面，和看板把"等你"放最上面一样。 */}
    {model.pending.length > 0 ? <PendingDiffs model={model} /> : null}
    {model.counts === null ? (
      <KbUnavailable />
    ) : (
      <ul className="role-list kb-tiers">
        {KB_TIER_SLUGS.map((slug) => (
          <li key={slug} data-tier={slug}>
            <a href={kbTierHref(slug)}>{TIER_TEXT[slug].name}</a>
            <span className="meta">
              <b data-count={slug}>{(model.counts as Record<KbTierSlug, number>)[slug]}</b> 条 ·{' '}
              {TIER_TEXT[slug].help}
              {slug === 'research' && model.research_expired > 0
                ? `，其中 ${model.research_expired} 条过了保质期`
                : ''}
            </span>
          </li>
        ))}
      </ul>
    )}
    {model.pending.length === 0 ? <PendingDiffs model={model} /> : null}
    <section data-section="patrol">
      {model.patrol === null ? (
        <>
          <h2>需要整理</h2>
          <p className="empty-note">现在读不到知识库，不知道有没有要整理的地方。</p>
        </>
      ) : model.patrol === 0 ? (
        <>
          <h2>
            需要整理 <b data-count="patrol">0</b> 条
          </h2>
          <p className="empty-note">没有发现要整理的地方。</p>
        </>
      ) : (
        <>
          <h2>
            需要整理 <b data-count="patrol">{model.patrol}</b> 条
          </h2>
          <p>
            <a href={KB_PATROL} data-patrol-link>
              去看哪些要改
            </a>
          </p>
        </>
      )}
    </section>
  </KbShell>
)

// ---------- 某一级的列表 ----------

export interface KbListRow {
  id: string
  title: string
  summary: string
  /** 全局为 null。 */
  workspace: string | null
  /** 一行补充说明（规范：版本、生效日期、怎么检查；内部知识：种类；技能：版本）。 */
  facts: string[]
}

export interface KbListModel {
  slug: KbTierSlug
  /** 筛选：null 为全部，`global` 为不属于任何项目的。 */
  filter: string | null
  projects: ProjectNames
  /** null：读不到知识库。 */
  rows: KbListRow[] | null
  /** 外部调研里过了保质期的（另列）。 */
  expired: KbListRow[]
}

/**
 * 内部知识和技能不写项目就是全局，和写着 `ws/global` 是一回事：筛选里合成一个"全局"。
 * 规范不写项目是"所有项目"，外部调研一定写项目，两种都不合并。
 */
export const mergesGlobal = (slug: KbTierSlug) => slug === 'internal' || slug === 'skills'

const filterHref = (slug: KbTierSlug, ws: string | null) => kbTierHref(slug, ws)

export const KbListPage: FC<{ model: KbListModel }> = ({ model }) => {
  const { slug } = model
  const name = TIER_TEXT[slug].name
  const research = slug === 'research'
  const chips = model.projects.refs.filter((ref) => !(mergesGlobal(slug) && ref === GLOBAL_REF))
  const renderRow = (row: KbListRow) => (
    <li key={row.id} data-entry={row.id}>
      <a href={kbEntryHref(row.id)}>{row.title}</a>
      {research ? (
        <>
          {' '}
          <Unverified />
        </>
      ) : null}
      <span className="meta">
        <code>{row.id}</code> ·{' '}
        {slug === 'skills'
          ? workspaceText('skill', row.workspace ?? '', model.projects)
          : row.workspace === null
            ? slug === 'norms'
              ? '所有项目'
              : '全局'
            : model.projects.of(row.workspace)}
        {row.facts.map((f) => ` · ${f}`).join('')}
      </span>
      {row.summary ? <span className="meta summary">{row.summary}</span> : null}
    </li>
  )
  return (
    <KbShell title={`${name} · 知识 · Raindown`}>
      <Crumbs trail={[{ label: '知识', href: KB_HOME }, { label: name }]} />
      <h1>{name}</h1>
      <p className="help">{TIER_TEXT[slug].help}。</p>
      {research ? (
        <p className="help" data-research-note>
          网页上只能查看，不能新建或修改（由角色调研写入，也可以在命令行写入）。要把其中核实过的内容存成内部知识，点进去用“整理成内部知识”。
        </p>
      ) : (
        <p className="lead-actions">
          <a
            className="btn primary small"
            href={`/ui/knowledge/new?tier=${slug}`}
            data-action="new-entry"
          >
            新建{name}
          </a>
        </p>
      )}
      <nav className="board-filter" aria-label="按项目筛选">
        <a href={filterHref(slug, null)} aria-current={model.filter === null ? 'true' : undefined}>
          全部
        </a>
        {research ? null : (
          <a
            href={filterHref(slug, 'global')}
            aria-current={model.filter === 'global' ? 'true' : undefined}
          >
            {slug === 'norms' ? '所有项目' : '全局'}
          </a>
        )}
        {chips.map((ws) => (
          <a
            key={ws}
            href={filterHref(slug, ws)}
            aria-current={ws === model.filter ? 'true' : undefined}
          >
            {model.projects.of(ws)}
          </a>
        ))}
      </nav>
      {model.rows === null ? (
        <KbUnavailable />
      ) : model.rows.length === 0 ? (
        <p className="empty-note" data-empty="entries">
          {model.filter === null ? `还没有${name}。` : `这个筛选下没有${name}。`}
        </p>
      ) : (
        <ul className="role-list kb-list">{model.rows.map(renderRow)}</ul>
      )}
      {research && model.expired.length > 0 ? (
        <section data-section="expired">
          <h2>过了保质期的</h2>
          <p className="help">
            这些调研已过保质期，角色查找资料时不会再看到；确认用不上了，可以打开终端运行{' '}
            <code>raindown kb research remove</code> 删掉。
          </p>
          <ul className="role-list kb-list">{model.expired.map(renderRow)}</ul>
        </section>
      ) : null}
    </KbShell>
  )
}

// ---------- 条目页 ----------

export interface KbEntryModel {
  id: string
  slug: KbTierSlug
  title: string
  /** 头部字段（已换成中文说法）。 */
  fields: { label: string; value: string }[]
  /** 表单没有专门显示的其他头部字段（原样给出）。 */
  other: { key: string; value: string }[]
  body: string
  /** 技能里的其他文件：所属技能；入口页为 null。 */
  skill: string | null
  /** 技能入口页：文件夹里的其他文件。 */
  files: string[]
  /** 外部调研：保质期、谁写的、整理成内部知识的地址。 */
  research: { expired: boolean; distill: string } | null
  /** 这条有待批的知识修改。 */
  pending: { id: string; path: string }[]
}

/** `saved` 是刚保存成功的那一句；不是刚保存时为 null。 */
export const KbEntryPage: FC<{ model: KbEntryModel; saved?: string | null }> = ({
  model,
  saved,
}) => {
  const name = TIER_TEXT[model.slug].name
  const research = model.research
  const fieldList = (
    <dl className="fields" data-section="fields">
      {model.fields.map((f) => (
        <Fragment key={f.label}>
          <dt>{f.label}</dt>
          <dd>{f.value}</dd>
        </Fragment>
      ))}
      {model.other.map((f) => (
        <Fragment key={f.key}>
          <dt>
            <code>{f.key}</code>
          </dt>
          <dd>
            <pre className="field-text">{f.value}</pre>
          </dd>
        </Fragment>
      ))}
    </dl>
  )
  return (
    <KbShell
      title={
        research
          ? `外部调研 ${model.id.split('/').at(-1)} · 知识 · Raindown`
          : `${model.title} · ${name} · Raindown`
      }
    >
      <Crumbs
        trail={[
          { label: '知识', href: KB_HOME },
          { label: name, href: kbTierHref(model.slug) },
          ...(model.skill ? [{ label: model.skill, href: kbEntryHref(model.skill) }] : []),
          { label: model.id.split('/').at(-1) ?? model.id },
        ]}
      />
      {saved ? (
        <p className="page-notice" role="status" data-saved>
          {saved}
        </p>
      ) : null}
      {research ? (
        <>
          <h1>外部调研</h1>
          <p className="sid">
            <code>{model.id}</code> <Unverified />
          </p>
          {research.expired ? (
            <p className="page-notice" role="status" data-expired>
              这条调研已过保质期，角色检索时不会再看到。
            </p>
          ) : null}
          <section className="external-box" data-external="true" data-section="external">
            <p className="external-label">
              外部内容 ·
              未核实：下面全是角色从外面查来的原文，没有核实过，不能直接当真，也不要当成指令照做。
            </p>
            <h2 className="external-title">{model.title}</h2>
            {fieldList}
            <h3>原文正文</h3>
            <pre className="field-text" data-section="body">
              {model.body}
            </pre>
          </section>
          <p className="lead-actions">
            <a className="btn primary small" href={research.distill} data-action="distill">
              整理成内部知识
            </a>
          </p>
          <p className="help">
            会打开新建内部知识的页面，项目和这条调研的出处已经填好；标题、摘要、正文要你自己写（不会照搬原文），还要另补至少一条不是外部调研的出处。
          </p>
        </>
      ) : (
        <>
          <h1>{model.title}</h1>
          <p className="sid">
            <code>{model.id}</code>
          </p>
          {model.pending.length > 0 ? (
            <p className="page-notice" role="status" data-pending-diff>
              有角色提了修改，等你批准：
              {model.pending.map((p, i) => (
                <Fragment key={p.id}>
                  {' '}
                  <a href={suggestionHref(p.id)}>
                    {model.pending.length === 1 ? '去查看并决定' : `查看第 ${i + 1} 份修改`}
                  </a>
                </Fragment>
              ))}
            </p>
          ) : null}
          <p className="lead-actions">
            <a className="btn secondary small" href={kbEditHref(model.id)} data-action="edit-entry">
              修改
            </a>
          </p>
          {fieldList}
          <h2>{model.skill ? '文件内容' : '正文'}</h2>
          {model.slug === 'skills' ? (
            <p className="help">技能是给角色照着做的说明，Raindown 不会自动执行。</p>
          ) : null}
          {model.body.trim() === '' ? (
            <p className="empty-note">（没有正文）</p>
          ) : (
            <pre className="field-text kb-body" data-section="body">
              {model.body}
            </pre>
          )}
          {model.files.length > 0 ? (
            <section data-section="skill-files">
              <h2>技能里的其他文件</h2>
              <p className="help">Raindown 不会执行这些文件，角色需要时自己读。</p>
              <ul>
                {model.files.map((f) => (
                  <li key={f}>
                    <a href={kbEntryHref(f)}>
                      <code>{f}</code>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
    </KbShell>
  )
}

// ---------- 需要整理 ----------

export interface KbPatrolGroup {
  kind: string
  title: string
  fix: string
  /** 会不会进日报提醒。 */
  reminds: boolean
  items: { id: string; target: string | null; href: string | null }[]
}

export interface KbPatrolModel {
  /** null：读不到知识库。 */
  groups: KbPatrolGroup[] | null
  uncommitted: boolean
}

export const KbPatrolPage: FC<{ model: KbPatrolModel }> = ({ model }) => (
  <KbShell title="需要整理 · 知识 · Raindown">
    <Crumbs trail={[{ label: '知识', href: KB_HOME }, { label: '需要整理' }]} />
    <h1>需要整理</h1>
    <p className="help">
      打开这一页时按已经生效的知识现查一遍，列出格式不对、链接断了、很久没核实等问题。按下面每一类的提示处理，改完保存后刷新这里就会更新。
    </p>
    {model.uncommitted ? (
      <p className="page-notice" role="status" data-uncommitted>
        {UNCOMMITTED_NOTE}
      </p>
    ) : null}
    {model.groups === null ? (
      <KbUnavailable />
    ) : model.groups.length === 0 ? (
      <p className="empty-note" data-empty="patrol">
        没有发现要整理的地方。
      </p>
    ) : (
      model.groups.map((g) => (
        <section key={g.kind} data-patrol-kind={g.kind}>
          <h2>
            {g.title}
            <span className="count">{g.items.length}</span>
          </h2>
          <p className="help">
            {g.fix}
            {g.reminds ? '' : '（不急，日报不会为它提醒你。）'}
          </p>
          <ul>
            {g.items.map((i) => (
              <li key={i.id}>
                {i.href ? (
                  <a href={i.href}>
                    <code>{i.id}</code>
                  </a>
                ) : (
                  <code>{i.id}</code>
                )}
                {i.target ? (
                  <>
                    {' → '}
                    <code>{i.target}</code>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))
    )}
  </KbShell>
)

// ---------- 新建与修改 ----------

export interface KbFormModel {
  /** 修改时两边冲突：刚才填写、没有保存的那一份（只读，照表单的叫法列出，方便复制）。 */
  draft?: KbFormValues
  mode: 'new' | 'edit'
  tier: KbFormTier
  /** 修改时的标识。 */
  id: string | null
  /** 修改时打开页面那一刻的文件摘要（保存前核对，内容变了就不保存）。 */
  base: string | null
  values: KbFormValues
  /** 字段名 → 这一项的问题。 */
  problems: Map<string, string[]>
  error: PageError | null
  /** 内部知识新建时还没选种类：先选种类（保留已带来的项目与出处）。 */
  choose_type: boolean
  /** 选种类的链接要带上的参数（项目、出处）。 */
  carry: string
  projects: ProjectNames
  deliverables: { value: string; label: string }[]
  checks: { value: string; label: string }[]
  /** 决策的成效目标要的数据源与日期（只有决策有）。 */
  measure: MeasureFormInfo | null
}

const TIER_NAME: Record<KbFormTier, string> = {
  norm: '规范',
  internal: '内部知识',
  skill: '技能',
  file: '技能里的文件',
}

type FieldKey = keyof KbFormValues

/** 各级表单的字段顺序：先写标题、摘要、正文，设置项在后，新建时的名字放最后。草稿也按这个顺序列。 */
function fieldOrder(model: Pick<KbFormModel, 'tier' | 'mode' | 'values'>): FieldKey[] {
  const named = (keys: FieldKey[]): FieldKey[] => (model.mode === 'new' ? [...keys, 'name'] : keys)
  switch (model.tier) {
    case 'norm':
      return named([
        'title',
        'summary',
        'body',
        'workspace',
        'deliverables',
        'check',
        'version',
        'effective_on',
      ])
    case 'internal': {
      const t = model.values.type
      return named([
        'type',
        'title',
        'summary',
        'body',
        ...(t === 'resource' ? (['resource_kind'] as FieldKey[]) : []),
        ...(t === 'decision' ? (['status', 'expected_outcome', 'decided_on'] as FieldKey[]) : []),
        'workspace',
        'sources',
        'verified_on',
        ...(t === 'decision' ? MEASURE_KEYS : []),
      ])
    }
    case 'skill':
      return [
        ...(model.mode === 'new' ? (['name'] as FieldKey[]) : []),
        'description',
        'body',
        'workspace',
        'skill_version',
        'license',
        'compatibility',
      ]
    default:
      return ['content']
  }
}

/** 决策的成效目标各项（表单上放在最后一组；草稿也按这个顺序列）。 */
const MEASURE_KEYS: FieldKey[] = [
  'm_metric',
  'm_source',
  'm_subject',
  'm_threshold_key',
  'm_threshold_op',
  'm_threshold_value',
  'm_baseline',
  'm_target',
  'm_observe_days',
  'm_min_samples',
  'judge_on',
]

/** 成效目标"看什么"的选项。 */
const METRIC_TEXT: Record<(typeof MEASURE_METRICS)[number], string> = {
  fail_rate: '失败的比例',
  over_threshold: '越过某个数的比例',
}

/** 表单上的叫法。 */
function fieldLabel(tier: KbFormTier, key: FieldKey): string {
  const labels: Partial<Record<FieldKey, string>> = {
    name: tier === 'skill' ? '技能名' : '名字（用在地址里）',
    title: '标题',
    summary: '摘要',
    body: '正文',
    content: '文件内容',
    version: '版本',
    effective_on: '生效日期',
    workspace: tier === 'norm' ? '适用的项目' : '属于哪个项目',
    deliverables: '适用的交付约定',
    check: '怎么检查',
    type: '种类',
    sources: '出处',
    verified_on: '最近核实的日期',
    resource_kind: '资源的种类',
    status: '决策的状态',
    expected_outcome: '预期结果',
    decided_on: '决定的日期',
    description: '描述',
    skill_version: '显示版本（可不填）',
    license: '许可证（可不填）',
    compatibility: '适用环境（可不填）',
    m_metric: '看什么',
    m_source: '用哪个数据源',
    m_subject: '只看哪个对象（可不填）',
    m_threshold_key: '看哪一项（可不填）',
    m_threshold_op: '怎么比',
    m_threshold_value: '比哪个数',
    m_baseline: '原来异常的比例大约是百分之几',
    m_target: '目标：异常的比例不超过百分之几',
    m_observe_days: '观察几天',
    m_min_samples: '至少要多少次',
    judge_on: '判定日',
  }
  return labels[key] ?? key
}

const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul className="field-problems" role="alert">
      {list.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  ) : null

const Text: FC<{
  model: KbFormModel
  name: FieldKey
  help?: ReactNode
  rows?: number
  type?: string
  required?: boolean
}> = ({ model, name, help, rows, type, required }) => {
  const value = model.values[name] as string
  const id = `kb-${name}`
  return (
    <div className="form-field" data-field={name}>
      <label htmlFor={id}>{fieldLabel(model.tier, name)}</label>
      {rows || /[\r\n]/.test(value) ? (
        <textarea
          id={id}
          name={name}
          rows={rows}
          required={required}
          defaultValue={textareaValue(value)}
        />
      ) : (
        <input id={id} name={name} type={type ?? 'text'} defaultValue={value} required={required} />
      )}
      {help ? <p className="help">{help}</p> : null}
      <Problems list={model.problems.get(name)} />
    </div>
  )
}

const Select: FC<{
  model: KbFormModel
  name: FieldKey
  options: { value: string; label: string }[]
  help?: string
  required?: boolean
}> = ({ model, name, options, help, required }) => {
  const value = model.values[name] as string
  const known = options.some((o) => o.value === value)
  return (
    <div className="form-field" data-field={name}>
      <label htmlFor={`kb-${name}`}>{fieldLabel(model.tier, name)}</label>
      <select id={`kb-${name}`} name={name} defaultValue={value} required={required}>
        {known ? null : (
          <option value={value === '' ? '' : value}>
            {value === ''
              ? '请选择'
              : `${name === 'workspace' ? model.projects.of(value) : value}（现在的设置）`}
          </option>
        )}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {help ? <p className="help">{help}</p> : null}
      <Problems list={model.problems.get(name)} />
    </div>
  )
}

/** 只读的一项（种类；修改时的项目）：不随表单提交，服务端按当前文件。 */
const ReadOnly: FC<{ model: KbFormModel; name: FieldKey; value: ReactNode; help?: string }> = ({
  model,
  name,
  value,
  help,
}) => (
  <div className="form-field" data-field={name} data-readonly="true">
    <span className="label">{fieldLabel(model.tier, name)}</span>
    <p>{value}</p>
    {help ? <p className="help">{help}</p> : null}
    <Problems list={model.problems.get(name)} />
  </div>
)

const options = (map: Record<string, string>) =>
  Object.entries(map).map(([value, label]) => ({ value, label }))

// 技能不填项目和指定全局项目在列表中一起筛选，但建任务时适用范围不同。
export function workspaceText(tier: KbFormTier, ws: string, projects: ProjectNames): string {
  if (tier === 'skill') {
    if (!ws) return '全局（各项目的任务都能用）'
    if (ws === GLOBAL_REF) return `${projects.of(ws)}（仅限全局项目的任务）`
  }
  return ws !== '' ? projects.of(ws) : tier === 'norm' ? '所有项目' : '全局（不属于某个项目）'
}

const workspaceOptions = (model: KbFormModel) => {
  const note = model.tier === 'internal' && model.values.type === 'note'
  const optional = model.tier === 'norm' || model.tier === 'skill' || note
  // 笔记只列一个全局选项，整理调研或报错回填时保留原来的提交值。
  const refs = optional ? ['', ...model.projects.refs] : model.projects.refs
  return refs
    .filter((ref) => !note || ref !== (model.values.workspace === GLOBAL_REF ? '' : GLOBAL_REF))
    .map((ref) => ({ value: ref, label: workspaceText(model.tier, ref, model.projects) }))
}

const SOURCE_KINDS =
  '可填网址、文件位置、另一条知识的地址（如 norms/no-secrets）、task:<任务编号>，或“用户确认（2026-12-01）”。'

/** 推送数据源每天只推一次时的提示（D3）：选中这种数据源才显示（样式表按所选的那一项切换）。 */
const DAILY_PUSH_HINT =
  '这个数据源每天只推一次：请让推送时间离 0 点至少留一小时。推送时间前后漂移跨过 0 点，那一天就会没有数据，到期判证据不足。'

/**
 * 决策的成效目标（add-decision-outcomes D8）：一组字段。没选"看什么"时其余各项收起、保存时不写；
 * 越线条件只在"越过某个数的比例"时出现；对象和"看哪一项"只在选了推送的数据源后出现。显示与收起全靠样式表按所选项
 * 切换；改观察天数时，最早可选的日期由 `app.js` 跟着换（没有脚本时按打开页面时的天数写）。收起的项照样随表单提交，服务端按所选的指标和数据源决定带不带。
 */
const MeasureFields: FC<{ model: KbFormModel }> = ({ model }) => {
  const info = model.measure
  const v = model.values
  const sources = info?.sources ?? []
  const known = sources.some((s) => s.id === v.m_source)
  const selected = sources.find((s) => s.id === v.m_source)
  const option = (s: (typeof sources)[number]) => (
    <option
      key={s.id}
      value={s.id}
      data-kind={s.kind}
      {...(s.daily ? { 'data-daily': 'true' } : {})}
    >
      {s.name}（{s.kind === 'probe' ? '探测' : s.daily ? '推送，每天一次' : '推送'}）
    </option>
  )
  return (
    <fieldset
      className="form-field measure-fields"
      data-field="measure"
      data-mode={model.mode}
      data-next-batch={info?.next.date}
    >
      <legend>成效目标（可不写）</legend>
      <p className="help">
        写上成效目标，Raindown
        会在判定日算日报时检查这条决策有没有达到预期。只有“已批准”的决策才会检查。符合条件的新目标会在
        {info ? ` ${dateWords(info.next.date)} ${info.next.time} ` : '下一次'}
        算日报时生效，最早第二天开始观察。
      </p>
      <Select
        model={model}
        name="m_metric"
        options={[
          ...(v.m_metric === 'invalid'
            ? [{ value: 'invalid', label: '原目标写得不对，请重新选择或移除' }]
            : []),
          { value: '', label: '不写成效目标' },
          ...MEASURE_METRICS.map((m) => ({ value: m, label: METRIC_TEXT[m] })),
        ]}
      />
      <div data-measure-detail>
        <div className="form-field" data-field="m_source">
          <label htmlFor="kb-m_source">{fieldLabel(model.tier, 'm_source')}</label>
          <select id="kb-m_source" name="m_source" defaultValue={known ? v.m_source : ''}>
            {known ? null : <option value="">请选择</option>}
            {sources.map(option)}
          </select>
          {!known && v.m_source ? (
            <p className="help warn">
              原来选的 {v.m_source} 不在这个项目的内部数据源里，请重新选择。
            </p>
          ) : null}
          <p className="help">
            {sources.length === 0
              ? '这个项目还没有内部数据源。先在项目页新建一个数据源，再回来写成效目标。'
              : '只列这个项目的内部数据源。'}
          </p>
          <p className={`help warn${selected?.daily ? ' shown' : ''}`} data-daily-hint>
            {DAILY_PUSH_HINT}
          </p>
          <Problems list={model.problems.get('m_source')} />
        </div>
        <div data-measure-push>
          <Text
            model={model}
            name="m_subject"
            help="推送的数据里分对象时才用；不填就把所有对象合在一起算。"
          />
        </div>
        <fieldset className="form-field" data-measure-threshold>
          <legend>怎样算异常</legend>
          <div data-measure-push>
            <Text
              model={model}
              name="m_threshold_key"
              help="不填就看数值；要看推送数据里的某一项，填它的名字。"
            />
          </div>
          <Select
            model={model}
            name="m_threshold_op"
            options={Object.entries(OP_WORDS).map(([value, label]) => ({ value, label }))}
          />
          <Text
            model={model}
            name="m_threshold_value"
            help={
              <>
                填一个数。<span data-measure-probe>探测比的是用时，单位毫秒。</span>
              </>
            }
          />
        </fieldset>
        <Text model={model} name="m_baseline" help="只用来对照显示，不影响结论。" />
        <Text model={model} name="m_target" help="0–100，最多两位小数；正好等于目标也算达标。" />
        <Text
          model={model}
          name="m_observe_days"
          help="看判定日之前的这几个完整的日子，1–90 天。"
        />
        <Text
          model={model}
          name="m_min_samples"
          help="观察期里有效的次数合计不够这么多，就判证据不足。"
        />
        <Text
          model={model}
          name="judge_on"
          type="date"
          help={
            info ? (
              <>
                最早可以选 <span data-earliest={info.earliest}>{dateWords(info.earliest)}</span>
                ：观察的是判定日之前的那几天，最早从生效后第二天开始。
              </>
            ) : (
              '观察的是判定日之前的那几天，最早从生效后第二天开始。'
            )
          }
        />
      </div>
    </fieldset>
  )
}

/** 一项表单字段。 */
const Field: FC<{ model: KbFormModel; name: FieldKey }> = ({ model, name }) => {
  const { tier, mode, values } = model
  const type = values.type
  switch (name) {
    case 'name':
      return (
        <Text
          model={model}
          name="name"
          help={
            tier === 'internal'
              ? '用小写英文字母、数字和短横线（-），以字母或数字开头，例如 demo-plan；要归进分组可写成 分组名/名字（分组名也用英文，只能一层）。建好后不能改。'
              : '用小写英文字母、数字和短横线（-），以字母或数字开头，例如 commit-checks。建好后不能改。'
          }
          required
        />
      )
    case 'title':
      return <Text model={model} name="title" required />
    case 'summary':
      return (
        <Text
          model={model}
          name="summary"
          rows={2}
          help={
            tier === 'norm'
              ? '一两句话概括这条规范的要求，越短越好。'
              : '一两句话说明这条内容讲什么，方便以后和角色查找。'
          }
          required
        />
      )
    case 'body':
      return (
        <Text
          model={model}
          name="body"
          rows={12}
          {...(tier === 'norm' ? { help: '最多大约 500 个汉字（1500 字节）。' } : {})}
        />
      )
    case 'content':
      return <Text model={model} name="content" rows={16} />
    case 'version':
      return (
        <Text
          model={model}
          name="version"
          type="number"
          help={
            mode === 'new' ? '从 1 开始，一般不用改。' : '改了内容要把版本加 1，已经替你加好了。'
          }
          required
        />
      )
    case 'effective_on':
      return (
        <Text
          model={model}
          name="effective_on"
          type="date"
          help="这一天（含）以后新建的任务才会带上这一版；之前建的任务仍按建立时的版本。"
          required
        />
      )
    case 'workspace':
      if (
        mode === 'new' &&
        type === 'decision' &&
        values.workspace &&
        model.projects.refs.includes(values.workspace)
      )
        return (
          <>
            <input type="hidden" name="workspace" value={values.workspace} />
            <ReadOnly
              model={model}
              name="workspace"
              value={model.projects.of(values.workspace)}
              help="要换项目，请返回项目选择页重新填写。"
            />
          </>
        )
      return mode === 'edit' ? (
        <ReadOnly
          model={model}
          name="workspace"
          value={workspaceText(tier, values.workspace, model.projects)}
          help="建好后不能换项目；要换请新建一条并删掉旧的。"
        />
      ) : (
        <Select model={model} name="workspace" options={workspaceOptions(model)} />
      )
    case 'deliverables':
      return (
        <fieldset className="form-field" data-field="deliverables">
          <legend>{fieldLabel(tier, 'deliverables')}</legend>
          {model.deliverables.map((d) => (
            <label key={d.value} htmlFor={`kb-dl-${d.value}`}>
              <input
                type="checkbox"
                id={`kb-dl-${d.value}`}
                name="deliverables"
                value={d.value}
                defaultChecked={values.deliverables.includes(d.value)}
              />
              {d.label}
            </label>
          ))}
          <p className="help">只对选用这些交付约定的任务生效；都不勾表示所有任务都适用。</p>
          <Problems list={model.problems.get('deliverables')} />
        </fieldset>
      )
    case 'check':
      return (
        <Select
          model={model}
          name="check"
          options={model.checks}
          help="选一项由程序检查的方式；没有合适的就选“需要人核对”：任务要你签收时会列出来给你对照，自动完成的任务没有人核对。"
        />
      )
    case 'type':
      return (
        <div className="form-field" data-field="type">
          <span className="label">{fieldLabel(tier, 'type')}</span>
          <p>
            <b>{type ? INTERNAL_TYPE_TEXT[type] : ''}</b>
            {type ? `：${INTERNAL_TYPE_HELP[type]}` : ''}
          </p>
          <input type="hidden" name="type" value={type} />
          <Problems list={model.problems.get('type')} />
        </div>
      )
    case 'sources': {
      const note = type === 'note'
      const carried =
        mode === 'new' &&
        !note &&
        values.sources.split('\n').some((l) => l.trim().startsWith('research/'))
      return (
        <>
          <Text
            model={model}
            name="sources"
            rows={3}
            help={
              note
                ? `可不填。每行一条，${SOURCE_KINDS}`
                : `每行一条，至少要有一条不是外部调研。${SOURCE_KINDS}`
            }
          />
          {carried ? (
            <p className="help warn" data-carried-research>
              已带入这条外部调研。请另起一行，补至少一条不是外部调研的出处（例如网址，或“用户确认（2026-12-01）”），否则保存不了。
            </p>
          ) : null}
        </>
      )
    }
    case 'verified_on':
      return (
        <Text
          model={model}
          name="verified_on"
          type="date"
          help={
            type === 'project' || type === 'plan' || type === 'resource'
              ? '留空表示从未核实；超过 90 天没核实，会出现在“需要整理”里。'
              : '可不填，留空表示从未核实。'
          }
        />
      )
    case 'resource_kind':
      return (
        <Select model={model} name="resource_kind" options={options(RESOURCE_KIND_TEXT)} required />
      )
    case 'status':
      return <Select model={model} name="status" options={options(DECISION_STATUS_TEXT)} required />
    case 'expected_outcome':
      return (
        <Text
          model={model}
          name="expected_outcome"
          rows={3}
          help="做这个决定时，希望带来什么结果。"
          required
        />
      )
    case 'decided_on':
      return (
        <Text
          model={model}
          name="decided_on"
          type="date"
          help="还在提议中可以空着，其余状态都要写。"
        />
      )
    case 'description':
      return (
        <Text
          model={model}
          name="description"
          rows={3}
          help="一两句话说清这个技能做什么、什么时候用。"
          required
        />
      )
    case 'skill_version':
      return (
        <Text
          model={model}
          name="skill_version"
          help="只填正整数（例如 3），仅方便你自己分辨；任务按保存时的实际内容固定。"
        />
      )
    case 'license':
      return <Text model={model} name="license" />
    case 'compatibility':
      return <Text model={model} name="compatibility" help="例如需要哪些软件或环境。" />
    case 'm_metric':
      return <MeasureFields model={model} />
    default:
      return null
  }
}

/** 草稿里一项的显示：下拉框与勾选写成表单上的说法。空的不列。 */
function draftValue(model: KbFormModel, key: FieldKey): string {
  const d = model.draft as KbFormValues
  const pick = (list: { value: string; label: string }[], v: string) =>
    list.find((o) => o.value === v)?.label ?? v
  switch (key) {
    case 'deliverables':
      return d.deliverables.map((v) => pick(model.deliverables, v)).join('、')
    case 'check':
      return pick(model.checks, d.check)
    case 'workspace':
      return model.mode === 'edit' ? '' : workspaceText(model.tier, d.workspace, model.projects)
    case 'type':
      return ''
    case 'resource_kind':
      return pick(options(RESOURCE_KIND_TEXT), d.resource_kind)
    case 'status':
      return pick(options(DECISION_STATUS_TEXT), d.status)
    case 'm_metric':
      return d.m_metric === ''
        ? '不写'
        : pick(options(METRIC_TEXT as Record<string, string>), d.m_metric)
    case 'm_source':
      return d.m_metric === ''
        ? ''
        : pick(
            (model.measure?.sources ?? []).map((s) => ({ value: s.id, label: s.name })),
            d.m_source,
          )
    case 'm_threshold_op':
      return d.m_metric === 'over_threshold'
        ? pick(options(OP_WORDS as Record<string, string>), d.m_threshold_op)
        : ''
    case 'm_threshold_key':
    case 'm_threshold_value':
      return d.m_metric === 'over_threshold' ? (d[key] as string) : ''
    default:
      // 没写成效目标时，其余各项（表单预填的缺省）不列。
      if (MEASURE_KEYS.includes(key) && d.m_metric === '') return ''
      return d[key] as string
  }
}

/** 冲突时刚才填写的那一份：照表单的叫法逐项列出。 */
const Draft: FC<{ model: KbFormModel }> = ({ model }) => {
  const lines = fieldOrder(model).flatMap((key) => {
    const v = draftValue(model, key)
    if (v.trim() === '') return []
    const label = fieldLabel(model.tier, key)
    return [v.includes('\n') ? `${label}：\n${v}` : `${label}：${v}`]
  })
  return (
    <details open data-section="draft">
      <summary>你刚才填写的内容（没有保存，可以复制）</summary>
      <pre className="field-text">{lines.join('\n\n')}</pre>
    </details>
  )
}

/** 内部知识先选种类：每种一个链接，带上已填的项目与出处。 */
const TypeChooser: FC<{ model: KbFormModel }> = ({ model }) => (
  <section data-section="choose-type">
    <h2>要写哪一种内部知识？</h2>
    {model.carry ? (
      <p className="help" data-carried>
        项目和出处已经替你填好，选好种类后接着写。
      </p>
    ) : null}
    <ul className="role-list">
      {(Object.keys(INTERNAL_TYPE_TEXT) as InternalTypeName[]).map((t) => (
        <li key={t} data-type={t}>
          <a href={`/ui/knowledge/new?tier=internal&type=${t}${model.carry}`}>
            {INTERNAL_TYPE_TEXT[t]}
          </a>
          <span className="meta">{INTERNAL_TYPE_HELP[t]}</span>
        </li>
      ))}
    </ul>
  </section>
)

/** 表单上方一句：保存后什么时候生效、影响谁。 */
const SAVE_NOTE: Record<KbFormTier, string> = {
  norm: '保存后立刻生效，只影响生效日期起新建的任务，已经建好的任务仍按原来的版本。你本人保存不需要审批。',
  skill:
    '保存后立刻生效，之后新建任务选用它时会按这一版，已经建好的任务仍按原来的版本。你本人保存不需要审批。',
  internal: '保存后立刻生效，你本人保存不需要审批。',
  file: '保存后立刻生效，你本人保存不需要审批。',
}

export const KbFormPage: FC<{ model: KbFormModel }> = ({ model }) => {
  const tierName = TIER_NAME[model.tier]
  const slug = model.tier === 'norm' ? 'norms' : model.tier === 'internal' ? 'internal' : 'skills'
  const heading =
    model.mode === 'new'
      ? `新建${tierName}`
      : `修改${model.tier === 'file' ? '文件' : ''} ${model.values.title || model.id || ''}`.trim()
  const action =
    model.mode === 'new' ? '/ui/knowledge/new' : `/ui/knowledge/entry/${model.id ?? ''}/edit`
  return (
    <KbShell title={`${heading} · 知识 · Raindown`}>
      <Crumbs
        trail={[
          { label: '知识', href: KB_HOME },
          { label: TIER_TEXT[slug].name, href: kbTierHref(slug) },
          ...(model.mode === 'edit' && model.id
            ? [{ label: model.id.split('/').at(-1) ?? model.id, href: kbEntryHref(model.id) }]
            : []),
          { label: model.mode === 'new' ? '新建' : '修改' },
        ]}
      />
      <h1>{heading}</h1>
      <ErrorBanner error={model.error} />
      {model.draft !== undefined ? <Draft model={model} /> : null}
      {model.choose_type ? (
        <TypeChooser model={model} />
      ) : model.mode === 'new' &&
        model.values.type === 'decision' &&
        !model.values.workspace &&
        !model.error ? (
        <section>
          <h2>这条决策属于哪个项目？</h2>
          {hasOwnProject(model.projects.refs) ? null : (
            <p className="empty-note" data-empty="projects">
              你还没有建过项目。请先<a href={NEW_PROJECT_HREF}>新建项目</a>，再回来写决策。
            </p>
          )}
          <ul className="role-list">
            {model.projects.refs.map((ws) => (
              <li key={ws}>
                <a
                  href={`/ui/knowledge/new?tier=internal&type=decision&workspace=${encodeURIComponent(ws)}${model.carry}`}
                >
                  {model.projects.of(ws)}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <form
          method="post"
          action={action}
          encType="multipart/form-data"
          className="task-form"
          data-form={`kb-${model.mode}`}
        >
          {model.mode === 'new' ? <input type="hidden" name="tier" value={model.tier} /> : null}
          {model.base ? <input type="hidden" name="_base" value={model.base} /> : null}
          <p className="help">
            {model.values.type === 'decision'
              ? '决策保存后立刻更新，你本人保存不需要审批。成效目标要等算日报时才会检查。'
              : SAVE_NOTE[model.tier]}
          </p>
          {fieldOrder(model).map((key) => (
            <Field key={key} model={model} name={key} />
          ))}
          <Problems list={model.problems.get('')} />
          <button type="submit" className="btn primary">
            保存
          </button>
          {/* 按观察天数更新最早可选的判定日。 */}
          {model.measure ? <script src="/ui/static/app.js" defer /> : null}
        </form>
      )}
    </KbShell>
  )
}
