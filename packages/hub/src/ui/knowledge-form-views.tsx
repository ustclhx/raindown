import { dateWords, MEASURE_METRICS, OP_WORDS } from '@raindown/core'
import {
  Alert,
  Button,
  ButtonLink,
  Checkbox,
  Disclosure,
  EmptyState,
  Field,
  Input,
  type InputProps,
  ItemRow,
  ItemRows,
  type Mark,
  PageBody,
  PageHeader,
  Section,
  Select,
  type SelectOption,
  sectionCrumb,
  Textarea,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import {
  DECISION_STATUS_TEXT,
  INTERNAL_TYPE_HELP,
  INTERNAL_TYPE_TEXT,
  type InternalTypeName,
  type KbFormTier,
  type KbFormValues,
  RESOURCE_KIND_TEXT,
} from './knowledge-form.ts'
import { KbShell, kbTierHref, RowText, TIER_TEXT, workspaceText } from './knowledge-views.tsx'
import type { MeasureFormInfo } from './measure-form.ts'
import { kbEntryHref } from './page.tsx'
import { GLOBAL_REF, type ProjectNames } from './project-names.ts'
import { textareaValue } from './render.ts'
import { hasOwnProject, NEW_PROJECT_HREF } from './source-views.tsx'
import type { PageError } from './task-shared.tsx'

/** 知识的新建和修改页（add-reviewed-knowledge D16，add-decision-outcomes D8）。 */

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
  /** 能选来取代这一条的知识；只有内部知识有，读不到知识库为 null。 */
  replacements: KbReplacement[] | null
}

export interface KbReplacement {
  id: string
  label: string
  /** 属于哪个项目：只能选同一个项目的。 */
  workspace: string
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
        'aliases',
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
        'aliases',
        ...(t === 'resource' ? (['resource_kind'] as FieldKey[]) : []),
        ...(t === 'decision' ? (['status', 'expected_outcome', 'decided_on'] as FieldKey[]) : []),
        'workspace',
        'sources',
        'verified_on',
        'superseded_by',
        ...(t === 'decision' ? MEASURE_KEYS : []),
      ])
    }
    case 'skill':
      return [
        ...(model.mode === 'new' ? (['name'] as FieldKey[]) : []),
        'description',
        'body',
        'aliases',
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
    aliases: '常见问法（可不填）',
    version: '版本',
    effective_on: '生效日期',
    workspace: tier === 'norm' ? '适用的项目' : '属于哪个项目',
    deliverables: '适用的交付约定',
    check: '怎么检查',
    type: '种类',
    sources: '出处',
    verified_on: '最近核实的日期',
    superseded_by: '被哪一条取代',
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

/** 一项的几条问题，每条一行。 */
const problemsOf = (model: KbFormModel, name: string): ReactNode => {
  const list = model.problems.get(name)
  return list && list.length > 0
    ? list.map((p) => (
        <span key={p} className="block">
          {p}
        </span>
      ))
    : null
}

const Text: FC<{
  model: KbFormModel
  name: FieldKey
  help?: ReactNode
  rows?: number
  type?: InputProps['type']
  required?: boolean
  mono?: boolean
  className?: string
}> = ({
  model,
  name,
  help,
  rows,
  type = 'text',
  required = false,
  mono = false,
  className = '',
}) => {
  const value = model.values[name] as string
  return (
    <div data-field={name} className={className}>
      <Field
        id={`kb-${name}`}
        label={fieldLabel(model.tier, name)}
        help={help}
        error={problemsOf(model, name)}
        required={required}
      >
        {rows || /[\r\n]/.test(value) ? (
          <Textarea name={name} rows={rows ?? 3} mono={mono} defaultValue={textareaValue(value)} />
        ) : (
          <Input name={name} type={type} mono={mono} defaultValue={value} />
        )}
      </Field>
    </div>
  )
}

const Choice: FC<{
  model: KbFormModel
  name: FieldKey
  options: SelectOption[]
  help?: ReactNode
  required?: boolean
}> = ({ model, name, options, help, required = false }) => {
  const value = model.values[name] as string
  const known = options.some((o) => o.value === value)
  const current = {
    value,
    label: `${name === 'workspace' ? model.projects.of(value) : value}（现在的设置）`,
  }
  return (
    <div data-field={name}>
      <Field
        id={`kb-${name}`}
        label={fieldLabel(model.tier, name)}
        help={help}
        error={problemsOf(model, name)}
        required={required}
      >
        <Select
          name={name}
          options={known || value === '' ? options : [current, ...options]}
          defaultValue={value}
          {...(known || value !== '' ? {} : { placeholder: '请选择' })}
        />
      </Field>
    </div>
  )
}

/** 只读的一项（种类；修改时的项目）：不随表单提交，服务端按当前文件。 */
const ReadOnly: FC<{ model: KbFormModel; name: FieldKey; value: ReactNode; help?: string }> = ({
  model,
  name,
  value,
  help,
}) => {
  const problems = problemsOf(model, name)
  return (
    <div data-field={name} data-readonly="true" className="flex flex-col gap-1.5">
      <p className="font-medium">{fieldLabel(model.tier, name)}</p>
      <p className="wrap-anywhere">{value}</p>
      {problems ? (
        <p role="alert" className="text-note text-destructive">
          {problems}
        </p>
      ) : null}
      {help ? <p className="text-note text-muted-foreground">{help}</p> : null}
    </div>
  )
}

const options = (map: Record<string, string>) =>
  Object.entries(map).map(([value, label]) => ({ value, label }))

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

/** 推送数据源每天只推一次时的提示（D3）：选中这种数据源才显示。 */
const DAILY_PUSH_HINT =
  '这个数据源每天只推一次：请让推送时间离 0 点至少留一小时。推送时间前后漂移跨过 0 点，那一天就会没有数据，到期判证据不足。'

/** 看什么 → 要跟着显示哪些项。 */
const METRIC_MARKS: Record<string, readonly Mark[]> = {
  invalid: ['measure'],
  fail_rate: ['measure'],
  over_threshold: ['measure', 'threshold'],
}

/**
 * 决策的成效目标（add-decision-outcomes D8）：一组字段。没选"看什么"时其余各项收起、保存时不写；
 * 越线条件只在"越过某个数的比例"时出现；对象和"看哪一项"只在选了推送的数据源后出现。改观察天数时，最早可选的
 * 日期由 `app.js` 跟着换（没有脚本时按打开页面时的天数写）。收起的项照样随表单提交，服务端按所选的指标和数据源
 * 决定带不带；它们不写 `required`，否则收起时浏览器拦下提交又指不出是哪一项。
 */
const MeasureFields: FC<{ model: KbFormModel }> = ({ model }) => {
  const info = model.measure
  const v = model.values
  const sources = info?.sources ?? []
  const known = sources.some((s) => s.id === v.m_source)
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-4 rounded-card bg-card p-4 shadow-card"
      data-field="measure"
      data-mode={model.mode}
      data-next-batch={info?.next.date}
    >
      <legend className="sr-only">成效目标（可不写）</legend>
      <div className="flex flex-col gap-1">
        <p className="text-section font-semibold" aria-hidden="true">
          成效目标（可不写）
        </p>
        <p className="text-note text-muted-foreground">
          到了判定日，Raindown 会检查这条决策有没有达到预期。只检查“已批准”的决策，
          {info ? `${dateWords(info.next.date)} ${info.next.time} ` : '下一次'}
          算日报时生效，最早第二天开始观察。
        </p>
      </div>
      <Choice
        model={model}
        name="m_metric"
        options={[
          ...(v.m_metric === 'invalid'
            ? [{ value: 'invalid', label: '原目标写得不对，请重新选择或移除' }]
            : []),
          { value: '', label: '不写成效目标' },
          ...MEASURE_METRICS.map((m) => ({ value: m, label: METRIC_TEXT[m] })),
        ].map((o) => ({ ...o, mark: METRIC_MARKS[o.value] }))}
      />
      <div className="flex flex-col gap-4 without-measure:hidden" data-measure-detail="">
        <div data-field="m_source" className="flex flex-col gap-1.5">
          <Field
            id="kb-m_source"
            label={fieldLabel(model.tier, 'm_source')}
            help={
              info?.sources === null
                ? '现在读不到数据源，请稍后刷新再选。'
                : sources.length === 0
                  ? '这个项目还没有内部数据源。先在项目页新建一个，再回来写成效目标。'
                  : '只列这个项目的内部数据源。'
            }
            error={
              problemsOf(model, 'm_source') ??
              (!known && v.m_source && info?.sources !== null
                ? `原来选的 ${v.m_source} 不在这个项目的内部数据源里，请重新选择。`
                : null)
            }
          >
            <Select
              name="m_source"
              options={sources.map((s) => ({
                value: s.id,
                label: `${s.name}（${s.kind === 'probe' ? '探测' : s.daily ? '推送，每天一次' : '推送'}）`,
                mark: s.kind === 'probe' ? 'probe' : s.daily ? ['push', 'daily'] : 'push',
              }))}
              defaultValue={known ? v.m_source : ''}
              {...(known ? {} : { placeholder: '请选择' })}
            />
          </Field>
          <p className="text-note text-waiting-text without-daily:hidden" data-daily-hint="">
            {DAILY_PUSH_HINT}
          </p>
        </div>
        <Text
          model={model}
          name="m_subject"
          help="推送的数据分对象时才用；不填就把所有对象合在一起算。"
          className="without-push:hidden"
        />
        <fieldset
          className="flex min-w-0 flex-col gap-4 without-threshold:hidden"
          data-measure-threshold=""
        >
          <legend className="mb-2 font-medium">怎样算异常</legend>
          <Text
            model={model}
            name="m_threshold_key"
            help="不填就看数值；要看推送数据里的某一项，填它的名字。"
            className="without-push:hidden"
          />
          <Choice
            model={model}
            name="m_threshold_op"
            options={options(OP_WORDS as Record<string, string>)}
          />
          <Text
            model={model}
            name="m_threshold_value"
            help={
              <>
                填一个数。
                <span className="without-probe:hidden">探测比的是用时，单位毫秒。</span>
              </>
            }
          />
        </fieldset>
        <Text model={model} name="m_baseline" help="只用来对照，不影响结论。" />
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
                。观察的是判定日之前的那几天，从生效后第二天算起。
              </>
            ) : (
              '观察的是判定日之前的那几天，从生效后第二天算起。'
            )
          }
        />
      </div>
    </fieldset>
  )
}

/** 这份表单里的项目已经定了、不能再选：修改时，和先选好项目的决策。 */
const fixedWorkspace = (model: KbFormModel) =>
  model.mode === 'edit' ||
  (model.values.type === 'decision' && model.projects.refs.includes(model.values.workspace))

/** 被哪一条取代：只列同一个项目的；项目还能改时跟着项目换。一条能选的也没有就不出现。 */
const SupersededBy: FC<{ model: KbFormModel }> = ({ model }) => {
  const { superseded_by: now, type } = model.values
  const problems = problemsOf(model, 'superseded_by')
  const list = model.replacements ?? []
  const of = (ws: string) =>
    list
      .filter((r) => r.workspace === (ws || GLOBAL_REF))
      .map((r) => ({ value: r.id, label: r.label }))
  const fixed = fixedWorkspace(model)
  const groups = fixed
    ? []
    : workspaceOptions(model)
        .map((o) => ({ label: o.label, when: o.value, options: of(o.value) }))
        .filter((g) => g.options.length > 0)
  const flat = fixed ? of(model.values.workspace) : []
  if (flat.length === 0 && groups.length === 0 && now === '' && problems === null) return null
  const known =
    now === '' || [...flat, ...groups.flatMap((g) => g.options)].some((o) => o.value === now)
  return (
    <Disclosure summary="这条已被新知识取代？" open={now !== '' || problems !== null}>
      <div data-field="superseded_by">
        <Field
          id="kb-superseded_by"
          label={fieldLabel(model.tier, 'superseded_by')}
          help={
            <>
              选好后，角色不会再搜到这条；列表里仍保留，标着“已被取代”。只能选同一个项目的知识。
              {type === 'decision' ? '同时要把“决策的状态”改为“已被新决定取代”。' : ''}
            </>
          }
          error={problems}
        >
          <Select
            name="superseded_by"
            defaultValue={now}
            {...(fixed ? {} : { dependsOn: 'workspace' })}
            options={[
              { value: '', label: '没有被取代' },
              ...(known ? [] : [{ value: now, label: `${now}（现在的设置）` }]),
              ...flat,
              ...groups,
            ]}
          />
        </Field>
      </div>
    </Disclosure>
  )
}

/** 一项表单字段。 */
const FormItem: FC<{ model: KbFormModel; name: FieldKey }> = ({ model, name }) => {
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
    case 'aliases':
      return (
        <Text
          model={model}
          name="aliases"
          rows={3}
          help={`别人会怎么问、怎么叫，写了更容易搜到。每行一条，${tier === 'skill' ? '总共最多 200 字' : '最多 12 条，每条最多 60 字'}。`}
        />
      )
    case 'superseded_by':
      return <SupersededBy model={model} />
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
        <Choice model={model} name="workspace" options={workspaceOptions(model)} />
      )
    case 'deliverables':
      return (
        <fieldset className="flex min-w-0 flex-col gap-2" data-field="deliverables">
          <legend className="mb-2 font-medium">{fieldLabel(tier, 'deliverables')}</legend>
          {model.deliverables.map((d) => (
            <Checkbox
              key={d.value}
              id={`kb-dl-${d.value}`}
              name="deliverables"
              value={d.value}
              label={d.label}
              defaultChecked={values.deliverables.includes(d.value)}
            />
          ))}
          {model.problems.has('deliverables') ? (
            <p role="alert" className="text-note text-destructive">
              {problemsOf(model, 'deliverables')}
            </p>
          ) : null}
          <p className="text-note text-muted-foreground">
            只对选用这些交付约定的任务生效；都不勾表示所有任务都适用。
          </p>
        </fieldset>
      )
    case 'check':
      return (
        <Choice
          model={model}
          name="check"
          options={model.checks}
          help="选一项由程序检查的方式；没有合适的就选“需要人核对”：任务要你签收时会列出来给你对照，自动完成的任务没有人核对。"
        />
      )
    case 'type':
      return (
        <>
          <input type="hidden" name="type" value={type} />
          <ReadOnly
            model={model}
            name="type"
            value={type ? `${INTERNAL_TYPE_TEXT[type]}：${INTERNAL_TYPE_HELP[type]}` : ''}
          />
        </>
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
            <p className="text-note text-waiting-text" data-carried-research="">
              已带入这条外部调研。请另起一行，补至少一条不是外部调研的出处，否则保存不了。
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
        <Choice model={model} name="resource_kind" options={options(RESOURCE_KIND_TEXT)} required />
      )
    case 'status':
      return <Choice model={model} name="status" options={options(DECISION_STATUS_TEXT)} required />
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
    case 'superseded_by':
      return pick(
        (model.replacements ?? []).map((r) => ({ value: r.id, label: r.label })),
        d.superseded_by,
      )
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
    <div data-section="draft">
      <Disclosure open summary="你刚才填写的内容（没有保存，可以复制）">
        <pre className="rounded-card bg-card p-4 font-sans wrap-anywhere whitespace-pre-wrap shadow-card">
          {lines.join('\n\n')}
        </pre>
      </Disclosure>
    </div>
  )
}

/** 内部知识先选种类：每种一个链接，带上已填的项目与出处。 */
const TypeChooser: FC<{ model: KbFormModel }> = ({ model }) => (
  <Section title="要写哪一种？" data-section="choose-type">
    {model.carry ? (
      <p className="text-muted-foreground" data-carried="">
        项目和出处已经替你填好。
      </p>
    ) : null}
    <ItemRows>
      {(Object.keys(INTERNAL_TYPE_TEXT) as InternalTypeName[]).map((t) => (
        <ItemRow
          key={t}
          data-type={t}
          href={`/ui/knowledge/new?tier=internal&type=${t}${model.carry}`}
          title={INTERNAL_TYPE_TEXT[t]}
        >
          <RowText>{INTERNAL_TYPE_HELP[t]}</RowText>
        </ItemRow>
      ))}
    </ItemRows>
  </Section>
)

/** 决策先选项目：成效目标只能用这个项目的数据源。 */
const ProjectChooser: FC<{ model: KbFormModel }> = ({ model }) => {
  const own = hasOwnProject(model.projects.refs)
  // 自带的"全局"总在里面：一个也没有就是没读到。
  if (model.projects.refs.length === 0)
    return (
      <EmptyState kind="error" title="现在读不到项目">
        请稍后刷新再选。
      </EmptyState>
    )
  return (
    <Section title="这条决策属于哪个项目？" data-section="choose-project">
      {own ? null : (
        <EmptyState
          kind="empty"
          title="你还没有建过项目"
          action={<ButtonLink href={NEW_PROJECT_HREF}>新建项目</ButtonLink>}
          data-empty="projects"
        >
          决策一般写在项目里，建好项目再回来写。
        </EmptyState>
      )}
      <ItemRows>
        {model.projects.refs.map((ws) => (
          <ItemRow
            key={ws}
            href={`/ui/knowledge/new?tier=internal&type=decision&workspace=${encodeURIComponent(ws)}${model.carry}`}
            title={model.projects.of(ws)}
          />
        ))}
      </ItemRows>
    </Section>
  )
}

/** 保存后什么时候生效、影响谁。 */
const SAVE_NOTE: Record<KbFormTier, string> = {
  norm: '保存后立刻生效，只影响生效日期起新建的任务，已经建好的任务仍按原来的版本。',
  skill: '保存后立刻生效，已经建好的任务仍按原来的版本。',
  internal: '保存后立刻生效。',
  file: '保存后立刻生效。',
}

export const KbFormPage: FC<{ model: KbFormModel }> = ({ model }) => {
  const slug = model.tier === 'norm' ? 'norms' : model.tier === 'internal' ? 'internal' : 'skills'
  const isNew = model.mode === 'new'
  const type = model.values.type
  const what =
    isNew && type && !model.choose_type ? INTERNAL_TYPE_TEXT[type] : TIER_NAME[model.tier]
  const name = model.values.title || model.values.name || model.id?.split('/').at(-1) || ''
  const heading = isNew ? `新建${what}` : `修改“${name}”`
  const chooseProject = isNew && type === 'decision' && !model.values.workspace && !model.error
  const rest = problemsOf(model, '')
  return (
    <KbShell
      title={isNew ? '新建' : '修改'}
      tabTitle={`${heading} · 知识`}
      crumbs={[
        sectionCrumb('knowledge'),
        { label: TIER_TEXT[slug].name, href: kbTierHref(slug) },
        ...(!isNew && model.id ? [{ label: name, href: kbEntryHref(model.id) }] : []),
      ]}
    >
      <PageBody width="form">
        <PageHeader title={heading} />
        {model.error ? (
          <div data-error-code={model.error.code}>
            <Alert variant="danger" title={model.error.message}>
              {rest}
            </Alert>
          </div>
        ) : null}
        {model.draft !== undefined ? <Draft model={model} /> : null}
        {model.choose_type ? (
          <TypeChooser model={model} />
        ) : chooseProject ? (
          <ProjectChooser model={model} />
        ) : (
          <form
            method="post"
            action={isNew ? '/ui/knowledge/new' : `/ui/knowledge/entry/${model.id ?? ''}/edit`}
            encType="multipart/form-data"
            className="flex flex-col gap-4"
            data-form={`kb-${model.mode}`}
          >
            {isNew ? <input type="hidden" name="tier" value={model.tier} /> : null}
            {model.base ? <input type="hidden" name="_base" value={model.base} /> : null}
            {fieldOrder(model).map((key) => (
              <FormItem key={key} model={model} name={key} />
            ))}
            <div className="flex flex-wrap items-center gap-3 pt-2">
              <Button variant="primary">保存</Button>
              <p className="min-w-0 flex-1 text-note text-muted-foreground">
                {type === 'decision'
                  ? '保存后立刻更新；成效目标等算日报时才检查。'
                  : SAVE_NOTE[model.tier]}
              </p>
            </div>
          </form>
        )}
      </PageBody>
    </KbShell>
  )
}
