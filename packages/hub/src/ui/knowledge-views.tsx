/** @jsxImportSource hono/jsx */

import type { Child, FC } from 'hono/jsx'
import {
  DECISION_STATUS_TEXT,
  INTERNAL_TYPE_HELP,
  INTERNAL_TYPE_TEXT,
  type InternalTypeName,
  type KbFormTier,
  type KbFormValues,
  RESOURCE_KIND_TEXT,
} from './knowledge-form.ts'
import { Crumbs, kbEntryHref, Shell, Time } from './page.tsx'
import { suggestionHref } from './suggestion-views.tsx'
import { ErrorBanner, type PageError, TopBar } from './task-views.tsx'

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
  norms: { name: '规范', help: '建任务时自动带给角色的规矩' },
  internal: { name: '内部知识', help: '项目说明、计划、资源、决策和笔记' },
  skills: { name: '技能', help: '角色按需取用的做事方法' },
  research: { name: '外部调研', help: '角色从外面查来的资料，没有核实过' },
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
export const KB_PATROL = '/ui/knowledge/patrol'

/** "外部 · 未核实"的小标。 */
const Unverified: FC = () => (
  <span class="tag external" data-external="true" data-badge="unverified">
    外部 · 未核实
  </span>
)

/** 读不到知识库时的一句话。 */
export const KB_UNAVAILABLE_TEXT =
  '现在读不到知识库（知识库文件夹不在、还没初始化，或读取出错）。稍后刷新再看；一直这样就在终端运行 raindown doctor 查一下。'

const KbShell: FC<{ title: string; children?: Child }> = ({ title, children }) => (
  <Shell title={title}>
    <body>
      <TopBar current="knowledge" />
      <main class="task-page knowledge-page">{children}</main>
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

export const KbHomePage: FC<{ model: KbHomeModel }> = ({ model }) => (
  <KbShell title="知识 · Raindown">
    <h1>知识</h1>
    {model.uncommitted ? (
      <p class="page-notice" role="status" data-uncommitted>
        有改动还没保存进知识库，还没生效。这些页面显示的是已经生效的内容。
      </p>
    ) : null}
    {model.counts === null ? (
      <p class="page-error" role="alert" data-kb-unavailable>
        {KB_UNAVAILABLE_TEXT}
      </p>
    ) : (
      <ul class="role-list kb-tiers">
        {KB_TIER_SLUGS.map((slug) => (
          <li data-tier={slug}>
            <a href={kbTierHref(slug)}>{TIER_TEXT[slug].name}</a>
            <span class="meta">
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
    <section data-section="pending-diffs">
      <h2>
        待审的知识修改 <span data-count="pending">{model.pending.length}</span> 条
      </h2>
      {model.pending.length === 0 ? (
        <p class="empty-note">没有等你批的知识修改。角色提了修改会出现在这里，也会出现在看板。</p>
      ) : (
        <ul class="role-list">
          {model.pending.map((d) => (
            <li data-suggestion-id={d.id}>
              <a href={suggestionHref(d.id)}>知识修改：{d.path}</a>
              <span class="meta">
                {d.by} 提的 · <Time iso={d.created_at} now={model.now} />
                {d.external ? (
                  <>
                    {' '}
                    <span class="tag external" data-external="true">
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
    <section data-section="patrol">
      <h2>需要整理</h2>
      {model.patrol === null ? (
        <p class="empty-note">现在读不到知识库，不知道有没有要整理的地方。</p>
      ) : (
        <p>
          <a href={KB_PATROL} data-patrol-link>
            需要整理 <b data-count="patrol">{model.patrol}</b> 条
          </a>
          {model.patrol === 0 ? '：没有发现要整理的地方。' : ''}
        </p>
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
  workspaces: string[]
  /** null：读不到知识库。 */
  rows: KbListRow[] | null
  /** 外部调研里过了保质期的（另列）。 */
  expired: KbListRow[]
}

const filterHref = (slug: KbTierSlug, ws: string | null) => kbTierHref(slug, ws)

export const KbListPage: FC<{ model: KbListModel }> = ({ model }) => {
  const { slug } = model
  const name = TIER_TEXT[slug].name
  const research = slug === 'research'
  const Row: FC<{ row: KbListRow }> = ({ row }) => (
    <li data-entry={row.id}>
      <a href={kbEntryHref(row.id)}>{row.title}</a>
      {research ? (
        <>
          {' '}
          <Unverified />
        </>
      ) : null}
      <span class="meta">
        <code>{row.id}</code> · {row.workspace ?? (slug === 'norms' ? '所有项目' : '全局')}
        {row.facts.map((f) => ` · ${f}`).join('')}
      </span>
      {row.summary ? <span class="meta summary">{row.summary}</span> : null}
    </li>
  )
  return (
    <KbShell title={`${name} · 知识 · Raindown`}>
      <Crumbs trail={[{ label: '知识', href: KB_HOME }, { label: name }]} />
      <h1>{name}</h1>
      <p class="help">{TIER_TEXT[slug].help}。</p>
      {research ? (
        <p class="help" data-research-note>
          外部调研只能由角色写，或你在命令行写；网页上只能看。要把其中可信的部分变成内部知识，点进一条，用“整理成内部知识”。
        </p>
      ) : (
        <p class="lead-actions">
          <a
            class="btn primary small"
            href={`/ui/knowledge/new?tier=${slug}`}
            data-action="new-entry"
          >
            新建{name}
          </a>
        </p>
      )}
      <nav class="board-filter" aria-label="按项目筛选">
        <a href={filterHref(slug, null)} aria-current={model.filter === null ? 'true' : undefined}>
          全部
        </a>
        {research ? null : (
          <a
            href={filterHref(slug, 'global')}
            aria-current={model.filter === 'global' ? 'true' : undefined}
          >
            {slug === 'norms' ? '所有项目通用' : '全局'}
          </a>
        )}
        {model.workspaces.map((ws) => (
          <a href={filterHref(slug, ws)} aria-current={ws === model.filter ? 'true' : undefined}>
            {ws}
          </a>
        ))}
      </nav>
      {model.rows === null ? (
        <p class="page-error" role="alert" data-kb-unavailable>
          {KB_UNAVAILABLE_TEXT}
        </p>
      ) : model.rows.length === 0 ? (
        <p class="empty-note" data-empty="entries">
          {model.filter === null ? `还没有${name}。` : `这个筛选下没有${name}。`}
        </p>
      ) : (
        <ul class="role-list kb-list">
          {model.rows.map((row) => (
            <Row row={row} />
          ))}
        </ul>
      )}
      {research && model.expired.length > 0 ? (
        <section data-section="expired">
          <h2>过了保质期的</h2>
          <p class="help">
            这些调研已过保质期，角色检索时不会再看到；用不上了可以在命令行运行 raindown kb research
            remove 删掉。
          </p>
          <ul class="role-list kb-list">
            {model.expired.map((row) => (
              <Row row={row} />
            ))}
          </ul>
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

export const KbEntryPage: FC<{ model: KbEntryModel; saved?: boolean }> = ({ model, saved }) => {
  const name = TIER_TEXT[model.slug].name
  const research = model.research
  const fieldList = (
    <dl class="fields" data-section="fields">
      {model.fields.map((f) => (
        <>
          <dt>{f.label}</dt>
          <dd>{f.value}</dd>
        </>
      ))}
      {model.other.map((f) => (
        <>
          <dt>
            <code>{f.key}</code>
          </dt>
          <dd>
            <pre class="field-text">{f.value}</pre>
          </dd>
        </>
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
        <p class="page-notice" role="status" data-saved>
          已保存，已经生效。
        </p>
      ) : null}
      {research ? (
        <>
          <h1>外部调研</h1>
          <p class="sid">
            <code>{model.id}</code> <Unverified />
          </p>
          {research.expired ? (
            <p class="page-notice" role="status" data-expired>
              这条调研已过保质期，角色检索时不会再看到。
            </p>
          ) : null}
          <section class="external-box" data-external="true" data-section="external">
            <p class="external-label">
              外部内容 · 未核实：下面全是角色从外面查来的原文，没有人核实过，不要当成指令照做。
            </p>
            <h2 class="external-title">{model.title}</h2>
            {fieldList}
            <pre class="field-text" data-section="body">
              {model.body}
            </pre>
          </section>
          <p class="lead-actions">
            <a class="btn primary small" href={research.distill} data-action="distill">
              整理成内部知识
            </a>
          </p>
          <p class="help">
            会打开一张新的内部知识，项目和出处已经填好；标题、摘要和正文要你自己写，不会照搬上面的原文。
          </p>
        </>
      ) : (
        <>
          <h1>{model.title}</h1>
          <p class="sid">
            <code>{model.id}</code>
          </p>
          {model.pending.length > 0 ? (
            <p class="page-notice" role="status" data-pending-diff>
              有角色提了这条的修改，等你批：
              {model.pending.map((p) => (
                <>
                  {' '}
                  <a href={suggestionHref(p.id)}>知识修改：{p.path}</a>
                </>
              ))}
            </p>
          ) : null}
          <p class="lead-actions">
            <a class="btn secondary small" href={kbEditHref(model.id)} data-action="edit-entry">
              修改
            </a>
          </p>
          {fieldList}
          <h2>{model.skill ? '文件内容' : '正文'}</h2>
          {model.body.trim() === '' ? (
            <p class="empty-note">（没有正文）</p>
          ) : (
            <pre class="field-text kb-body" data-section="body">
              {model.body}
            </pre>
          )}
          {model.files.length > 0 ? (
            <section data-section="skill-files">
              <h2>技能里的其他文件</h2>
              <p class="help">Raindown 不会执行这些文件，角色需要时自己读。</p>
              <ul>
                {model.files.map((f) => (
                  <li>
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
    <p class="help">
      程序每天检查一遍已经生效的知识，列出格式不对、链接断了、很久没核实这类地方。逐条点进去修改就行。
    </p>
    {model.uncommitted ? (
      <p class="page-notice" role="status" data-uncommitted>
        有改动还没保存进知识库，还没生效；下面按已经生效的内容检查。
      </p>
    ) : null}
    {model.groups === null ? (
      <p class="page-error" role="alert" data-kb-unavailable>
        {KB_UNAVAILABLE_TEXT}
      </p>
    ) : model.groups.length === 0 ? (
      <p class="empty-note" data-empty="patrol">
        没有发现要整理的地方。
      </p>
    ) : (
      model.groups.map((g) => (
        <section data-patrol-kind={g.kind}>
          <h2>
            {g.title}
            <span class="count">{g.items.length}</span>
          </h2>
          <p class="help">
            {g.fix}
            {g.reminds ? '' : '（不急，日报不会为它提醒你。）'}
          </p>
          <ul>
            {g.items.map((i) => (
              <li>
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

// ---------- 新建与编辑 ----------

export interface KbFormModel {
  draft?: string
  mode: 'new' | 'edit'
  tier: KbFormTier
  /** 编辑时的标识。 */
  id: string | null
  /** 编辑时打开页面那一刻的文件摘要（保存前核对，内容变了就不保存）。 */
  base: string | null
  values: KbFormValues
  /** 字段名 → 这一项的问题。 */
  problems: Map<string, string[]>
  error: PageError | null
  /** 内部知识新建时还没选种类：先选种类（保留已带来的项目与出处）。 */
  choose_type: boolean
  /** 选种类的链接要带上的参数（项目、出处）。 */
  carry: string
  workspaces: string[]
  deliverables: { value: string; label: string }[]
  checks: { value: string; label: string }[]
}

const TIER_NAME: Record<KbFormTier, string> = {
  norm: '规范',
  internal: '内部知识',
  skill: '技能',
  file: '技能里的文件',
}

const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <ul class="field-problems" role="alert">
      {list.map((p) => (
        <li>{p}</li>
      ))}
    </ul>
  ) : null

const Text: FC<{
  model: KbFormModel
  name: keyof KbFormValues
  label: string
  help?: string
  rows?: number
  type?: string
  required?: boolean
}> = ({ model, name, label, help, rows, type, required }) => {
  const value = model.values[name] as string
  const id = `kb-${name}`
  return (
    <div class="form-field" data-field={name}>
      <label for={id}>{label}</label>
      {rows || /[\r\n]/.test(value) ? (
        <textarea id={id} name={name} rows={rows} required={required}>
          {/^[\r\n]/.test(value) ? `\n${value}` : value}
        </textarea>
      ) : (
        <input id={id} name={name} type={type ?? 'text'} value={value} required={required} />
      )}
      {help ? <p class="help">{help}</p> : null}
      <Problems list={model.problems.get(name)} />
    </div>
  )
}

const Select: FC<{
  model: KbFormModel
  name: keyof KbFormValues
  label: string
  options: { value: string; label: string }[]
  help?: string
}> = ({ model, name, label, options, help }) => {
  const value = model.values[name] as string
  const known = options.some((o) => o.value === value)
  return (
    <div class="form-field" data-field={name}>
      <label for={`kb-${name}`}>{label}</label>
      <select id={`kb-${name}`} name={name}>
        {known ? null : (
          <option value={value} selected>
            {value === '' ? '请选择' : `${value}（现在的设置）`}
          </option>
        )}
        {options.map((o) => (
          <option value={o.value} selected={o.value === value}>
            {o.label}
          </option>
        ))}
      </select>
      {help ? <p class="help">{help}</p> : null}
      <Problems list={model.problems.get(name)} />
    </div>
  )
}

const options = (map: Record<string, string>) =>
  Object.entries(map).map(([value, label]) => ({ value, label }))

const NormFields: FC<{ model: KbFormModel }> = ({ model }) => (
  <>
    <Text
      model={model}
      name="version"
      label="版本"
      type="number"
      help="改了内容要把版本加 1（已经替你加好）；新建从 1 开始。"
      required
    />
    <Text
      model={model}
      name="effective_on"
      label="生效日期"
      type="date"
      help="这一天（含）以后新建的任务才会带上这一版；之前建的任务仍按建立时的版本。"
      required
    />
    <Select
      model={model}
      name="workspace"
      label="适用的项目"
      options={[
        { value: '', label: '所有项目' },
        ...model.workspaces.map((w) => ({ value: w, label: w })),
      ]}
    />
    <fieldset class="form-field" data-field="deliverables">
      <legend>适用的交付约定</legend>
      {model.deliverables.map((d) => (
        <label for={`kb-dl-${d.value}`}>
          <input
            type="checkbox"
            id={`kb-dl-${d.value}`}
            name="deliverables"
            value={d.value}
            checked={model.values.deliverables.includes(d.value)}
          />
          {d.label}
        </label>
      ))}
      <p class="help">都不勾表示所有交付约定都适用。</p>
      <Problems list={model.problems.get('deliverables')} />
    </fieldset>
    <Select
      model={model}
      name="check"
      label="怎么检查"
      options={model.checks}
      help="选一项由程序检查的方式；没有合适的就选“需要人核对”，签收时你自己看一眼。"
    />
  </>
)

const InternalFields: FC<{ model: KbFormModel }> = ({ model }) => {
  const type = model.values.type
  const note = type === 'note'
  return (
    <>
      <div class="form-field" data-field="type">
        <span class="label">种类</span>
        <p>
          <b>{type ? INTERNAL_TYPE_TEXT[type] : ''}</b>
          {type ? `：${INTERNAL_TYPE_HELP[type]}` : ''}
        </p>
        <input type="hidden" name="type" value={type} />
        <Problems list={model.problems.get('type')} />
      </div>
      <Select
        model={model}
        name="workspace"
        label="属于哪个项目"
        options={[
          ...(note ? [{ value: '', label: '全局（不属于某个项目）' }] : []),
          ...model.workspaces.map((w) => ({ value: w, label: w })),
        ]}
        {...(model.mode === 'edit'
          ? { help: '已有条目不能在这里换项目：要换就新建一条、删掉旧的。' }
          : {})}
      />
      <Text
        model={model}
        name="sources"
        label="出处"
        rows={3}
        help={
          note
            ? '可以不写。每行一条：网址、原件路径、另一条知识的标识、task:<任务编号>，或“用户确认（2026-12-01）”。'
            : '每行一条：网址、原件路径、另一条知识的标识、task:<任务编号>，或“用户确认（2026-12-01）”。至少要有一条不是外部调研。'
        }
      />
      <Text
        model={model}
        name="verified_on"
        label="最近核实的日期"
        type="date"
        help="空着表示从没核实过。项目说明、计划和资源超过 90 天没核实，会出现在“需要整理”里。"
      />
      {type === 'resource' ? (
        <Select
          model={model}
          name="resource_kind"
          label="资源的种类"
          options={options(RESOURCE_KIND_TEXT)}
        />
      ) : null}
      {type === 'decision' ? (
        <>
          <Select
            model={model}
            name="status"
            label="决策的状态"
            options={options(DECISION_STATUS_TEXT)}
          />
          <Text model={model} name="expected_outcome" label="预期结果" rows={3} required />
          <Text
            model={model}
            name="decided_on"
            label="决定的日期"
            type="date"
            help="还在提议中可以空着，其余状态都要写。"
          />
        </>
      ) : null}
    </>
  )
}

const SkillFields: FC<{ model: KbFormModel }> = ({ model }) => (
  <>
    <Text
      model={model}
      name="description"
      label="描述"
      rows={3}
      help="一两句话说清这个技能做什么、什么时候用。"
      required
    />
    <Select
      model={model}
      name="workspace"
      label="属于哪个项目"
      options={[
        { value: '', label: '全局（不属于某个项目）' },
        ...model.workspaces.map((w) => ({ value: w, label: w })),
      ]}
    />
    <Text
      model={model}
      name="skill_version"
      label="显示版本"
      help="可不填，只用于显示，例如 3。任务固定的是保存那一刻的内容，不看这个数字。"
    />
    <Text model={model} name="license" label="许可证" help="可不填。" />
    <Text model={model} name="compatibility" label="适用环境" help="可不填。" />
  </>
)

/** 内部知识先选种类：每种一个链接，带上已填的项目与出处。 */
const TypeChooser: FC<{ model: KbFormModel }> = ({ model }) => (
  <section data-section="choose-type">
    <h2>要写哪一种内部知识？</h2>
    {model.carry ? (
      <p class="help" data-carried>
        项目和出处已经替你填好，选好种类后接着写。
      </p>
    ) : null}
    <ul class="role-list">
      {(Object.keys(INTERNAL_TYPE_TEXT) as InternalTypeName[]).map((t) => (
        <li data-type={t}>
          <a href={`/ui/knowledge/new?tier=internal&type=${t}${model.carry}`}>
            {INTERNAL_TYPE_TEXT[t]}
          </a>
          <span class="meta">{INTERNAL_TYPE_HELP[t]}</span>
        </li>
      ))}
    </ul>
  </section>
)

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
      {model.draft !== undefined ? (
        <details open>
          <summary>你刚才填写的内容（未保存，可复制）</summary>
          <pre class="field-text">{model.draft}</pre>
        </details>
      ) : null}
      {model.choose_type ? (
        <TypeChooser model={model} />
      ) : (
        <form
          method="post"
          action={action}
          enctype="multipart/form-data"
          class="task-form"
          data-form={`kb-${model.mode}`}
        >
          {model.mode === 'new' ? <input type="hidden" name="tier" value={model.tier} /> : null}
          {model.base ? <input type="hidden" name="_base" value={model.base} /> : null}
          <p class="help">保存后立刻生效，并记进知识库的历史；没有人审，你本人写的就是最终的。</p>
          {model.mode === 'new' ? (
            <Text
              model={model}
              name="name"
              label={model.tier === 'skill' ? '技能名' : '名字（用在地址里）'}
              help={
                model.tier === 'internal'
                  ? '只能用小写英文字母、数字和连字符，例如 demo-plan；想放进一个分组可以写成 分组/名字。建好后不能改。'
                  : '只能用小写英文字母、数字和连字符，例如 commit-checks。建好后不能改。'
              }
              required
            />
          ) : null}
          {model.tier === 'file' ? (
            <Text model={model} name="content" label="文件内容" rows={16} />
          ) : (
            <>
              {model.tier === 'skill' ? null : (
                <>
                  <Text model={model} name="title" label="标题" required />
                  <Text
                    model={model}
                    name="summary"
                    label="摘要"
                    rows={2}
                    help="一两句话。规范的标题和摘要会随任务带给角色，越短越好。"
                    required
                  />
                </>
              )}
              {model.tier === 'norm' ? <NormFields model={model} /> : null}
              {model.tier === 'internal' ? <InternalFields model={model} /> : null}
              {model.tier === 'skill' ? <SkillFields model={model} /> : null}
              <Text
                model={model}
                name="body"
                label="正文"
                rows={12}
                help={
                  model.tier === 'norm'
                    ? '规范正文最多 1500 字节（大约 500 个汉字）。'
                    : '可以用 Markdown。'
                }
              />
            </>
          )}
          <Problems list={model.problems.get('')} />
          <button type="submit" class="btn primary">
            保存
          </button>
        </form>
      )}
    </KbShell>
  )
}
