import {
  FLOW_ASK_MAX,
  FLOW_NAME_MAX,
  type FlowDefinition,
  type FlowStep,
  type FlowTemplate,
  type FlowWorkStep,
  flowPersonName,
  flowSeats,
  isOwnerStep,
  PRINCIPAL_MODEL_MAX,
} from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Button,
  ButtonLink,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  cn,
  Disclosure,
  EmptyState,
  Field,
  Input,
  ItemRow,
  ItemRows,
  MetaLine,
  PageBody,
  PageHeader,
  Section,
  Select,
  StatusBadge,
  sectionCrumb,
  Textarea,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { inOrder } from '../flows/order.ts'
import type { FlowPeople, FlowPerson, FlowSummary, FlowView, RunSummary } from '../flows/types.ts'
import { CONNECT_HREF } from './connect-parts.tsx'
import {
  canAdd,
  canDrop,
  DO,
  DROPPED,
  type Droppable,
  droppable,
  FIELDS,
  type FlowForm,
  type FlowFormProblems,
  lacking,
  modelField,
  othersOf,
  placeRuleField,
  readAddable,
  reviewable,
  SEEN_DEF,
  type SeatKind,
  seatField,
  shownFields,
  shownPlaces,
  stepRuleField,
  stepsOfPlace,
  workSteps,
} from './flow-form.ts'
import { fieldText, flowHref, flowNewHref, headline, RUN_BADGE, runHref } from './flow-words.ts'
import { Time } from './page.tsx'
import { projectHref } from './project-names.ts'
import { textareaValue } from './render.ts'
import { SitePage } from './shell.tsx'
import { errorOf, Quiet } from './source-parts.tsx'
import { mutedNote, roleOptionLabel } from './task-parts.tsx'
import { ErrorBanner, type PageError } from './task-shared.tsx'

/** 项目页的工作流一节、选模板、选人、一个工作流的页面（add-flows D12）。能不能存、能不能开跑都由服务说。 */

export interface ProjectRef {
  ref: string
  name: string
}

const crumbs = (project: ProjectRef, flow?: { href: string; label: string }) => [
  sectionCrumb('projects'),
  { href: projectHref(project.ref), label: project.name },
  ...(flow ? [flow] : []),
]

// ---------- 项目页的一节 ----------

export interface ProjectFlowsModel {
  /** 没读到是 null。 */
  flows: FlowSummary[] | null
  runs: RunSummary[]
}

export const RunRows: FC<{ runs: RunSummary[]; now: number; flowName?: boolean }> = ({
  runs,
  now,
  flowName = true,
}) => (
  <ItemRows>
    {runs.map((r) => (
      <ItemRow
        key={r.run_id}
        data-run={r.run_id}
        href={runHref(r.run_id)}
        title={headline(r.ask)}
        status={<StatusBadge status={RUN_BADGE[r.status]} />}
        meta={
          <MetaLine
            who={flowName ? r.name : null}
            time={<Time iso={r.started_at} now={now} />}
            more={[r.at === null ? null : `做到“${r.at}”`]}
          />
        }
      />
    ))}
  </ItemRows>
)

export const ProjectFlows: FC<{ project: string; model: ProjectFlowsModel; now: number }> = ({
  project,
  model: { flows, runs },
  now,
}) => (
  <>
    <Section
      title="工作流"
      data-section="flows"
      action={
        flows === null ? null : (
          <ButtonLink href={flowNewHref(project)} size="sm" data-action="new-flow">
            加一个工作流
          </ButtonLink>
        )
      }
    >
      {flows === null ? (
        <Quiet data-empty="flows-unread">现在读不到工作流，过一会儿刷新再看。</Quiet>
      ) : flows.length === 0 ? (
        <Quiet data-empty="flows">几个 bot 一起做一件事，先选一个模板。</Quiet>
      ) : (
        <ItemRows>
          {flows.map((f) => (
            <ItemRow
              key={f.id}
              data-flow={f.id}
              href={flowHref(project, f.id)}
              title={f.name}
              {...(f.broken
                ? { problem: '坏了，打不开' }
                : f.problems > 0
                  ? { problem: `有 ${f.problems} 处要先改好，才能开跑` }
                  : {})}
              {...(f.broken
                ? {}
                : { meta: <MetaLine more={[f.use_when, `一次有 ${f.seats} 份活`]} /> })}
            />
          ))}
        </ItemRows>
      )}
    </Section>
    {runs.length === 0 ? null : (
      <Section title="工作流最近几次运行" data-section="runs">
        <RunRows runs={runs} now={now} />
      </Section>
    )}
  </>
)

// ---------- 选模板 ----------

export const ChooseTemplatePage: FC<{ project: ProjectRef; templates: FlowTemplate[] }> = ({
  project,
  templates,
}) => (
  <SitePage current="projects" title="加一个工作流" crumbs={crumbs(project)} project={project.ref}>
    <PageBody width="form">
      <PageHeader title="选一个做法" />
      <ul className="flex flex-col gap-4">
        {templates.map((t) => (
          <li key={t.id} data-template={t.id}>
            <Card>
              <CardHeader
                title={t.name}
                description={t.use_when}
                action={
                  <ButtonLink
                    href={`${flowNewHref(project.ref)}?template=${encodeURIComponent(t.id)}`}
                    variant="primary"
                    size="sm"
                  >
                    用这个
                  </ButtonLink>
                }
              />
              <CardContent>
                <ol className="flex list-decimal flex-col gap-1 pl-6">
                  {t.definition.steps.map((s) => (
                    <li key={s.id}>
                      {isOwnerStep(s) ? '你来看，点“可以”才算做完' : stepLine(t, s)}
                    </li>
                  ))}
                </ol>
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    </PageBody>
  </SitePage>
)

const stepLine = (t: FlowTemplate, s: FlowWorkStep): string => {
  const need = t.places[s.by]?.need ?? 1
  return need > 1 ? `${need} 个 bot 各自${s.goal}` : `1 个 bot ${s.goal}`
}

// ---------- 选人 ----------

export interface FlowFormModel
  extends Pick<FlowForm, 'def' | 'base' | 'spare' | 'added' | 'dropped' | 'gaps'> {
  people: FlowPeople
  problems: FlowFormProblems
  /** 位置给人看的叫法；没有的写它要做的事。 */
  labels: Record<string, string>
  /** 当场填的模型，没存进去的原样留着；为什么没存进去。 */
  models: { typed: Map<string, string>; errors: Map<string, string> }
}

const placeLabel = (model: FlowFormModel, place: string): string =>
  (Object.hasOwn(model.labels, place) ? model.labels[place] : undefined) ??
  stepsOfPlace(model.def, place)
    .map((s) => s.goal)
    .join('；')

/** 选人的下拉：括号里是使用者填的模型；不能选的变灰，原因写在表单下面。 */
const personOptions = (people: FlowPeople, now: string) => {
  const listed = people.people.map((p) => ({
    value: p.id,
    label: `${roleOptionLabel(p, people.people)}（${p.blocked === null ? (p.model ?? '没填模型') : '不能选'}）`,
    // 现在就是它的留着能提交，不然交上来会变成没选。
    disabled: p.blocked !== null && p.id !== now,
  }))
  return now === '' || listed.some((o) => o.value === now)
    ? listed
    : [{ value: now, label: `${now}（不在了）`, disabled: false }, ...listed]
}

const Seat: FC<{ model: FlowFormModel; kind: SeatKind; place: string; n: number; now: string }> = ({
  model,
  kind,
  place,
  n,
  now,
}) => {
  const { def, people, problems, models } = model
  const field = seatField(kind, place, n)
  const many = kind === 'who' && (def.places[place]?.who.length ?? 0) > 1
  const label = kind === 'backup' ? '报失败时换成' : many ? `第 ${n} 个` : '谁来做'
  const asked = [...problems.askModel].filter(([, at]) => at === field).map(([id]) => id)
  return (
    <div className="flex min-w-0 flex-col gap-3" data-seat={field}>
      <div className="flex min-w-0 items-start gap-2">
        <Field
          id={`f-${field.replaceAll('.', '-')}`}
          label={
            <>
              {label}
              <span className="sr-only">：{placeLabel(model, place)}</span>
            </>
          }
          error={errorOf(problems.seats.get(field))}
        >
          <Select
            name={field}
            options={personOptions(people, now)}
            defaultValue={now}
            placeholder={kind === 'backup' ? '不要候补' : '选一个 bot'}
          />
        </Field>
        {many && canDrop(def, place) ? (
          <Button name="do" value={DO.drop(place, n)} variant="ghost" className="mt-6">
            去掉
          </Button>
        ) : null}
      </div>
      {asked.map((id) => (
        <AskModel
          key={id}
          person={{ id, name: flowPersonName(people.people, id) }}
          used={people.models}
          typed={models.typed.get(id)}
          error={models.errors.get(id)}
        />
      ))}
    </div>
  )
}

const AskModel: FC<{
  person: Pick<FlowPerson, 'id' | 'name'>
  used: string[]
  typed: string | undefined
  error: string | undefined
}> = ({ person, used, typed, error }) => (
  <div data-ask-model={person.id}>
    <Field
      id={`f-model-${person.id}`}
      label={`${person.name} 用的是什么模型？`}
      limit={PRINCIPAL_MODEL_MAX}
      help={
        used.length > 0
          ? `同一个模型，名字要写得一样才认得出来。已经用过的写法：${used.join('、')}。`
          : '写你平时怎么叫它就行。同一个模型，名字要写得一样才认得出来。'
      }
      error={error ?? (typed === undefined ? '勾了要用不同的模型，先填上它用的是哪个' : undefined)}
    >
      <Input name={modelField(person.id)} defaultValue={typed} autoComplete="off" />
    </Field>
  </div>
)

/** 要求模型不同的开关：同一个位置的几个人之间，或者核的和做的之间。 */
const Rules: FC<{ def: FlowDefinition; place: string }> = ({ def, place }) => {
  const at = def.places[place]
  return (
    <>
      {at && at.who.length > 1 ? (
        <Checkbox
          name={placeRuleField(place)}
          value="yes"
          label="这几个要用不同的模型"
          defaultChecked={at.different_models === true}
        />
      ) : null}
      {stepsOfPlace(def, place).map((s) => {
        const others = othersOf(def, s)
        return others.length === 0 ? null : (
          <Checkbox
            key={s.id}
            name={stepRuleField(s.id)}
            value="yes"
            label={`要和做“${others.map((x) => x.goal).join('”“')}”的用不同的模型`}
            defaultChecked={s.other_model !== undefined}
          />
        )
      })}
    </>
  )
}

/** 按钮和它的说明：说明一律放在按钮下面，手机和电脑一样。 */
export const Noted: FC<{ note: ReactNode; children: ReactNode }> = ({ note, children }) => (
  <div className="flex min-w-0 flex-col items-start gap-1">
    {children}
    {note === null ? null : <span className={cn(mutedNote, 'min-w-0')}>{note}</span>}
  </div>
)

const dropLabel = (step: FlowStep, all: Droppable[]): string => {
  if (isOwnerStep(step)) return '去掉“我来看”'
  return all.filter((d) => !isOwnerStep(d.step)).length > 1 ? `去掉“${step.goal}”` : '去掉复核'
}

const seatsShort = (n: number) => `还缺 ${n} 个能选的 bot`

/** 选人表单里面的内容；外面的 `form` 和保存按钮由各页放。 */
const FlowFields: FC<{ model: FlowFormModel }> = ({ model }) => {
  const { def, base, spare, people, problems, added, dropped, gaps } = model
  const short = lacking(def, people)
  const blocked = people.people.filter((p) => p.blocked !== null)
  const review = reviewable(def)
  const read = readAddable(def)
  const drops = droppable(def, added)
  return (
    <>
      {/* 在输入框里按回车算"保存"，不算后面那些按钮。 */}
      <Button name="do" value={DO.save} className="hidden">
        保存
      </Button>
      <input type="hidden" name={SEEN_DEF} value={JSON.stringify(base)} />
      <input
        type="hidden"
        name={FIELDS}
        value={shownFields(model, problems.askModel.keys()).join()}
      />
      {dropped.map((id) => (
        <input key={id} type="hidden" name={DROPPED} value={id} />
      ))}
      {added.review ? <input type="hidden" name="with-review" value="yes" /> : null}
      {added.read ? <input type="hidden" name="with-read" value="yes" /> : null}
      {problems.rest.length > 0 ? (
        <Alert variant="danger" title="还有要改的地方">
          {problems.rest.map((p) => (
            <p key={p}>{p}</p>
          ))}
        </Alert>
      ) : null}
      {short.size > 0 ? (
        <div data-short="">
          <Alert
            variant="waiting"
            title="能选的 bot 不够，现在存不了"
            action={
              <ButtonLink href={CONNECT_HREF} size="sm">
                接入 bot
              </ButtonLink>
            }
          >
            {[...short].map(([place, n]) => (
              <p key={place}>
                “{placeLabel(model, place)}”{seatsShort(n)}。
              </p>
            ))}
            <p>接好以后让它能进这个项目，再回来选。</p>
          </Alert>
        </div>
      ) : null}
      {shownPlaces(def).map((place) => {
        const { who, backup = [] } = def.places[place] ?? { who: [] }
        const goals = stepsOfPlace(def, place)
          .map((s) => s.goal)
          .join('；')
        const label = placeLabel(model, place)
        const missing = short.get(place)
        const gap = gaps.get(place)
        return (
          <Card key={place}>
            <CardHeader title={label} {...(goals === label ? {} : { description: goals })} />
            <CardContent className="flex flex-col gap-4">
              {missing === undefined ? null : (
                <p className="text-waiting-text">{seatsShort(missing)}</p>
              )}
              {gap === undefined ? null : (
                <p className="text-waiting-text">
                  你和别处都去掉过人，合起来还差 {gap} 个，请在空着的格子里选。
                </p>
              )}
              {who.map((now, i) => (
                <Seat key={i} model={model} kind="who" place={place} n={i + 1} now={now} />
              ))}
              {Array.from({ length: spare.get(place) ?? 0 }, (_, i) => (
                <Seat
                  key={i}
                  model={model}
                  kind="backup"
                  place={place}
                  n={i + 1}
                  now={backup[i] ?? ''}
                />
              ))}
              {canAdd(def, place) ? (
                <Button name="do" value={DO.add(place)} size="sm" className="w-fit">
                  再加一个
                </Button>
              ) : null}
              <Rules def={def} place={place} />
            </CardContent>
          </Card>
        )
      })}
      <div className="flex flex-col gap-1 text-muted-foreground">
        <p>
          <span data-seats="" className="font-medium text-foreground">
            一次有 {flowSeats(def)} 份活
          </span>
          {def.steps.some(isOwnerStep) ? '，最后给你看，你点“可以”才算做完。' : '。'}
        </p>
        <p>名字后面括号里的模型是你自己填的，Raindown 没有核实。</p>
        {blocked.map((p) => (
          <p key={p.id}>不能选：{p.blocked}。</p>
        ))}
      </div>
      {[
        { at: review, value: DO.addReview, label: '加一步复核' },
        { at: read, value: DO.addRead, label: '加一步“我来看”' },
      ].map(({ at, value, label }) =>
        at === null ? null : (
          <Noted key={value} note={at.ok ? null : at.why}>
            <Button name="do" value={value} size="sm" disabled={!at.ok}>
              {label}
            </Button>
          </Noted>
        ),
      )}
      {drops.map(({ step, why }) => (
        <Noted key={step.id} note={why}>
          <Button name="do" value={DO.dropStep(step.id)} size="sm" disabled={why !== null}>
            {dropLabel(step, drops)}
          </Button>
        </Noted>
      ))}
    </>
  )
}

/** 现在存不了的原因，按钮旁边写着；能存是 null。 */
const cannotSave = (model: FlowFormModel) => lacking(model.def, model.people).size > 0

export interface NewFlowModel {
  project: ProjectRef
  template: Pick<FlowTemplate, 'id' | 'use_when' | 'note'>
  form: FlowFormModel
  error: PageError | null
  /** 这张表单刚才已经存成的那个工作流，和现在填的不一样；没有是 null。 */
  existing: string | null
}

const FORM_ID = 'flow-form'

export const NewFlowPage: FC<{ model: NewFlowModel }> = ({
  model: { project, template, form, error, existing },
}) => (
  <SitePage
    current="projects"
    title="选人"
    tabTitle={`选人 · ${form.def.name}`}
    crumbs={crumbs(project, { href: flowNewHref(project.ref), label: '选一个做法' })}
    project={project.ref}
    actions={
      <Button
        variant="primary"
        form={FORM_ID}
        name="do"
        value={DO.save}
        disabled={cannotSave(form)}
      >
        保存
      </Button>
    }
  >
    <PageBody width="form">
      <PageHeader title="每件事交给谁" meta={<MetaLine more={[template.use_when]} />} />
      <ErrorBanner error={error} />
      {existing === null ? null : (
        <Already
          code="flow_changed"
          title="没有保存：刚才已经存成了一个工作流"
          href={existing}
          go="看存好的那个"
        >
          现在选的和存好的不一样，那个没有动。要改它，去它那一页改；要再建一个，就再点一次“保存”。
        </Already>
      )}
      <form
        id={FORM_ID}
        method="post"
        action={`${flowNewHref(project.ref)}?template=${encodeURIComponent(template.id)}`}
        encType="multipart/form-data"
        data-form="flow-new"
        className="flex flex-col gap-4"
      >
        <input type="hidden" name="id" value={form.def.id} />
        <FlowFields model={form} />
        <Field id="f-name" label="给它起个名字" limit={FLOW_NAME_MAX}>
          <Input name="name" defaultValue={form.def.name} />
        </Field>
      </form>
      <NoteBox note={template.note} />
    </PageBody>
  </SitePage>
)

/** 同一张表单上一次已经做成了，这次的内容不一样：写明，给链接，再点一次才算新的。 */
const Already: FC<{
  code: string
  title: string
  href: string
  go: string
  children: ReactNode
}> = ({ code, title, href, go, children }) => (
  <div data-error-code={code} data-already="">
    <Alert
      variant="waiting"
      title={title}
      action={
        <ButtonLink href={href} size="sm">
          {go}
        </ButtonLink>
      }
    >
      {children}
    </Alert>
  </div>
)

/** Raindown 管不到什么：选人时和开跑前都写。 */
const NoteBox: FC<{ note: string }> = ({ note }) => <Alert title="用之前留意">{note}</Alert>

// ---------- 一个工作流 ----------

export interface StartValues {
  ask: string
  key: string
  /** 写在输入框下面的错误。 */
  error?: string | undefined
  /** 同一张表单上一次开的那次运行，要求和这次写的不一样。 */
  earlier?: string | undefined
}

export interface FlowPageModel {
  project: ProjectRef
  flow: FlowView & { definition: FlowDefinition }
  note: string
  start: StartValues
  form: FlowFormModel
  /** 改人的那一块一开始就展开：正在改，或者有要先处理的。 */
  editing: boolean
  runs: RunSummary[]
  saved: boolean
  error: PageError | null
  now: number
}

/** 这一步是谁、有什么要求，一行一条。 */
const StepRow: FC<{ def: FlowDefinition; step: FlowWorkStep; people: FlowPeople }> = ({
  def,
  step,
  people,
}) => {
  const place = Object.hasOwn(def.places, step.by) ? def.places[step.by] : undefined
  const nameOf = (id: string) => {
    const p = people.people.find((x) => x.id === id)
    return p ? roleOptionLabel(p, people.people) : `${id}（不在了）`
  }
  const others = workSteps(def)
    .filter((s) => step.not_by?.includes(s.id))
    .map((s) => `“${s.goal}”`)
    .join('')
  const rules = [
    step.separate ? '几份之间互相看不到' : null,
    place?.different_models ? '要用不同的模型' : null,
    others
      ? `不能和做${others}的是同一个 bot${step.other_model ? '，也不能是同一个模型' : ''}`
      : null,
    step.back ? `说要改就退回重做，最多 ${step.back.max} 次，再不过就停下来问你` : null,
  ].filter((x) => x !== null)
  return (
    <>
      <span className="font-medium">{step.goal}</span>
      <span className="block">{(place?.who ?? []).map(nameOf).join('、')}</span>
      {place?.backup ? (
        <span className="block">报失败时换成：{place.backup.map(nameOf).join('、')}</span>
      ) : null}
      {rules.length > 0 ? <span className={`block ${mutedNote}`}>{rules.join('；')}</span> : null}
    </>
  )
}

const FlowSteps: FC<{ def: FlowDefinition; people: FlowPeople }> = ({ def, people }) => (
  <ol className="flex list-decimal flex-col gap-3 pl-6 text-body wrap-anywhere">
    {inOrder(def.steps).map((s) => (
      <li key={s.id} data-step={s.id}>
        {isOwnerStep(s) ? (
          <>
            <span className="font-medium">你来看{fieldText(s.shows.split('.')[1] ?? '')}</span>
            <span className={`block ${mutedNote}`}>
              点“可以”{def.steps.some((x) => x.after?.includes(s.id)) ? '才往下走' : '才算做完'}
              ；不满意就写一句哪里要改，退回重做
            </span>
          </>
        ) : (
          <StepRow def={def} step={s} people={people} />
        )}
      </li>
    ))}
  </ol>
)

const START_ID = 'flow-start'

export const FlowPage: FC<{ model: FlowPageModel }> = ({
  model: { project, flow, note, start, form, editing, runs, saved, error, now },
}) => {
  const def = flow.definition
  const href = flowHref(project.ref, flow.id)
  const n = flow.problems.length
  // 有要先改的，改的地方排在开跑前面：先处理它才能开跑。
  const edit = (
    <Disclosure summary="改这个工作流" open={editing} id="edit">
      <form
        id={FORM_ID}
        method="post"
        action={href}
        encType="multipart/form-data"
        data-form="flow-edit"
        className="flex flex-col gap-4 pt-2"
      >
        <input type="hidden" name="version" value={flow.version} />
        <FlowFields model={form} />
        <p className={mutedNote}>改完只影响以后的运行，正在跑的照原来的做完。</p>
        <Button name="do" value={DO.save} className="w-fit" disabled={cannotSave(form)}>
          保存改动
        </Button>
      </form>
    </Disclosure>
  )
  return (
    <SitePage
      current="projects"
      title={flow.name}
      tabTitle={`${flow.name} · 工作流`}
      crumbs={crumbs(project)}
      project={project.ref}
      actions={
        <Button variant="primary" form={START_ID} disabled={n > 0}>
          开跑
        </Button>
      }
    >
      <PageBody width="form">
        <PageHeader title={flow.name} meta={<MetaLine more={[flow.use_when]} />} />
        <ErrorBanner error={error} />
        {start.earlier === undefined ? null : (
          <Already
            code="idempotency_conflict"
            title="这次没有开跑：上一次已经开跑了"
            href={start.earlier}
            go="看上一次"
          >
            你后来改过的要求还在下面。要照它再跑一次，就再点一次“开跑”。
          </Already>
        )}
        {saved ? (
          <div role="status">
            <Alert variant="done" title="存好了，写好要它们做什么就能开跑" />
          </div>
        ) : null}
        {n > 0 ? (
          <div data-flow-problems={n}>
            <Alert variant="waiting" title={`有 ${n} 处要先改好，才能开跑`}>
              要改的地方在下面标出来了，改完点“保存改动”。
            </Alert>
          </div>
        ) : null}
        {n > 0 ? edit : null}
        <form
          id={START_ID}
          method="post"
          action={`${href}/start`}
          encType="multipart/form-data"
          data-form="flow-start"
          className="flex flex-col gap-3"
        >
          <input type="hidden" name="version" value={flow.version} />
          <input type="hidden" name="_key" value={start.key} />
          <Field
            id="s-ask"
            label="这次要它们做什么"
            limit={FLOW_ASK_MAX}
            help={`写清楚要什么、有什么限制。每个 bot 都会看到这段话。一次有 ${flow.seats} 份活，${def.limits.hours} 小时还没做完会停下来问你。`}
            error={start.error}
          >
            <Textarea name="ask" rows={4} defaultValue={textareaValue(start.ask)} />
          </Field>
        </form>
        <NoteBox note={note} />
        {runs.length === 0 ? null : (
          <Section title="最近几次运行" data-section="runs">
            <RunRows runs={runs} now={now} flowName={false} />
          </Section>
        )}
        <Section title="怎么做" data-section="steps">
          <FlowSteps def={def} people={form.people} />
        </Section>
        {n > 0 ? null : edit}
        <RemoveFlow project={project} flow={flow} />
      </PageBody>
    </SitePage>
  )
}

const RemoveFlow: FC<{ project: ProjectRef; flow: Pick<FlowView, 'id' | 'name' | 'version'> }> = ({
  project,
  flow,
}) => (
  <AlertDialog
    trigger="删掉这个工作流"
    triggerVariant="ghost"
    title={`删掉“${flow.name}”？`}
    description="以后不能再用它开跑，删掉不能恢复。正在跑的照原来的做完，以前的运行还看得到。"
    action={`${flowHref(project.ref, flow.id)}/remove`}
    fields={{ version: flow.version }}
    confirm="删掉这个工作流"
  />
)

/** 文件写坏了：写哪里坏、文件在哪，只能删。 */
export const BrokenFlowPage: FC<{
  project: ProjectRef
  flow: FlowView
  error: PageError | null
  /** 正要开跑时写的话。 */
  ask: string
}> = ({ project, flow, error, ask }) => (
  <SitePage
    current="projects"
    title={flow.name}
    tabTitle={`${flow.name} · 工作流`}
    crumbs={crumbs(project)}
    project={project.ref}
  >
    <PageBody width="form">
      <PageHeader title={flow.name} />
      <div data-flow-broken="" data-error-code={error?.code}>
        <Alert variant="danger" title={error?.message ?? '这个工作流的文件写坏了，现在不能用'}>
          {flow.problems.map((p) => (
            <p key={`${p.at} ${p.message}`}>{p.message}</p>
          ))}
          <p>
            文件在 Raindown 数据文件夹里：
            <code className="font-mono text-note wrap-anywhere text-foreground">{flow.file}</code>
          </p>
          <p>请让改过它的人改回来。不要了就删掉，再从模板加一个。</p>
        </Alert>
      </div>
      {ask.trim() === '' ? null : (
        <>
          <KeptText title="你刚才写的话还在这里">{ask}</KeptText>
          <Noted note="把上面的话复制过去，换一个工作流再开。">
            <ButtonLink href={projectHref(project.ref)}>看这个项目有哪些工作流</ButtonLink>
          </Noted>
        </>
      )}
      <RemoveFlow project={project} flow={flow} />
    </PageBody>
  </SitePage>
)

/** 工作流不在了。写好的话还在，可以拿去别的工作流里用。 */
export const FlowGonePage: FC<{ project: ProjectRef; ask?: string | undefined }> = ({
  project,
  ask,
}) => (
  <SitePage current="projects" title="工作流" crumbs={crumbs(project)} project={project.ref}>
    <PageBody width="form">
      <PageHeader title="找不到这个工作流" />
      <EmptyState
        kind="error"
        title="这个工作流不在了，可能已经删掉"
        data-error-code="flow_not_found"
        action={<ButtonLink href={projectHref(project.ref)}>看这个项目有哪些工作流</ButtonLink>}
      />
      {ask ? <KeptText title="你刚才写的话还在这里">{ask}</KeptText> : null}
    </PageBody>
  </SitePage>
)

/** 没用上的字，原样给回去。 */
export const KeptText: FC<{ title: string; children: ReactNode }> = ({ title, children }) => (
  <div data-kept="">
    <Alert title={title}>
      <p className="whitespace-pre-wrap text-foreground">{children}</p>
    </Alert>
  </div>
)
