import { SKILLS_PER_TASK_MAX } from '@raindown/core'
import {
  Button,
  Checkbox,
  Chosen,
  Disclosure,
  Field,
  Input,
  PageBody,
  PageHeader,
  Select,
  type SelectGroup,
  type SelectOption,
  sectionCrumb,
  Textarea,
  TextLink,
} from '@raindown/ui'
import { type FC, Fragment, type ReactNode } from 'react'
import { deliverableLabels } from './deliverable-label.ts'
import { type PlaybookChoice, programLine, reviewerLine, SIGN_OFF_LINE } from './knowledge-pages.ts'
import { kbEntryHref } from './page.tsx'
import type { ProjectNames } from './project-names.ts'
import { textareaValue } from './render.ts'
import { SitePage } from './shell.tsx'
import { READONLY_HELP, signOffHelp } from './suggestion-views.tsx'
import { mutedNote, RolesUnread, roleOptionLabel } from './task-parts.tsx'
import { ErrorBanner, type PageError } from './task-shared.tsx'

/** 新建任务页（`/ui/tasks/new`）。 */

export interface NewTaskModel {
  projects: ProjectNames
  /** 能用来建任务的做法页；读不到知识库时是空的。 */
  playbooks: PlaybookChoice[]
  /** 写坏了、没列出来的做法页。 */
  playbooks_broken: { id: string; title: string }[]
  /** 角色的名字，写"交了以后谁核"用。 */
  role_names: ReadonlyMap<string, string>
  /** 合法的约定：名字、标题与版本；要不要你签收（要的话，不勾也等你）。 */
  deliverables: { name: string; title: string; version: string; human_confirm: boolean }[]
  /** 列不出来的约定：写错的文件名；整个文件夹读不了时 `all`。 */
  deliverables_unread: { files: string[]; all: boolean }
  values: {
    workspace: string
    goal: string
    /** 按什么做：交付约定的名字，或者 `playbook:<做法>`。 */
    deliverable: string
    context: string
    parent: string
    /** 指给谁：角色标识；不指定为空。 */
    assignee: string
    /** 只读任务（D14）。 */
    readonly: boolean
    /** 我要亲自看（add-auto-accept D2）。 */
    sign_off: boolean
    /** 选的技能名（add-reviewed-knowledge D10）。 */
    skills: string[]
  }
  /** 知识库当前提交里可选的技能，做法不算；读不到知识库为 null。 */
  skills: { name: string; version: string | number | null; description: string }[] | null
  /** 有角色读不出来，候选不全。 */
  roles_unread: boolean
  /**
   * "指给谁"的候选：按项目列出能进这个项目的角色，登记了叫醒方式的标“已设为收通知”，能读外部内容的标出来
   * （它只能接只读任务）。
   */
  assignees: {
    workspace: string
    roles: { id: string; name: string; notified: boolean; external: boolean }[]
  }[]
  /** 每次渲染新生成的幂等键：重复提交同一张表单只建一张任务。 */
  key: string
  error?: PageError | null
  /** 是提交被拒后的重渲染：原来选的项目或约定不在列表里时提示它现在不可用。 */
  submitted?: boolean
}

/**
 * 项目和按什么做的下拉：原来选的不在可选项里时不默认改选第一项，必须重新选；空着提交由服务端按缺字段拒绝。
 */
const Choice: FC<{
  id: string
  name: string
  label: string
  /** 没选时占位的那一句，接在"请"或"请重新"后面。 */
  ask: string
  /** 选过的那一项不在列表里时怎么称呼它。 */
  gone: string
  options: (SelectOption | SelectGroup)[]
  selected: string
  /** 选项跟着项目变时，在这个项目里选得了才算还在。 */
  dependsOn?: { name: string; value: string }
  submitted: boolean
  help?: ReactNode
}> = ({ id, name, label, ask, gone, options, selected, dependsOn, submitted, help }) => {
  const known = options.some((o) =>
    'options' in o
      ? (o.when === undefined || o.when === dependsOn?.value) &&
        o.options.some((x) => x.value === selected)
      : o.value === selected,
  )
  return (
    <Field
      id={id}
      label={`${label}（必填）`}
      required
      help={help}
      error={
        !known && submitted && selected ? (
          <span data-unavailable={name}>原来选的{gone}现在不可用，请重新选择</span>
        ) : undefined
      }
    >
      <Select
        name={name}
        options={options}
        defaultValue={known ? selected : ''}
        placeholder={`请${submitted ? '重新' : ''}${ask}`}
        dependsOn={dependsOn?.name}
      />
    </Field>
  )
}

/** "按什么做"里做法的值：和交付约定的名字分得开。 */
const PLAYBOOK_VALUE = 'playbook:'
export const playbookValue = (name: string): string => `${PLAYBOOK_VALUE}${name}`
/** 选的是哪一页做法；选的是交付约定为 null。 */
export const playbookIn = (value: string): string | null =>
  value.startsWith(PLAYBOOK_VALUE) ? value.slice(PLAYBOOK_VALUE.length) : null

/** 做法和交付约定的叫法：短描述、标题；相同的才带上名字。 */
const wayLabels = (model: NewTaskModel) =>
  deliverableLabels([
    ...model.playbooks.map((p) => ({ name: playbookValue(p.name), title: p.description })),
    ...model.deliverables,
  ])

/** 按什么做：先列所选项目能用的做法，再列交付约定。 */
const WayChoice: FC<{ model: NewTaskModel; labels: ReadonlyMap<string, string> }> = ({
  model,
  labels,
}) => {
  const { deliverable: chosen, workspace } = model.values
  const label = (value: string) => labels.get(value) ?? value
  const book = playbookIn(chosen)
  return (
    <Choice
      id="nt-deliverable"
      name="deliverable"
      label="按什么做"
      ask="选一页做法或交付约定"
      gone={book === null ? `交付约定「${chosen}」` : `做法「${labels.get(chosen) ?? book}」`}
      options={[
        ...model.projects.refs.flatMap((ws) => {
          const books = model.playbooks.filter((p) => p.workspaces.includes(ws))
          return books.length === 0
            ? []
            : [
                {
                  label: `项目“${model.projects.of(ws)}”能用的做法`,
                  when: ws,
                  options: books.map((p) => ({
                    value: playbookValue(p.name),
                    label: label(playbookValue(p.name)),
                  })),
                },
              ]
        }),
        {
          label: '交付约定：只写明交什么',
          options: model.deliverables.map((d) => ({ value: d.name, label: label(d.name) })),
        },
      ].filter((g) => g.options.length > 0)}
      selected={chosen}
      dependsOn={{ name: 'workspace', value: workspace }}
      submitted={model.submitted === true}
      help={waysUnread(model)}
    />
  )
}

/** 选中的做法：交哪几项、必读哪几页、交了以后谁核、要不要你看。 */
const PlaybookNote: FC<{ model: NewTaskModel; book: PlaybookChoice; label: string }> = ({
  model,
  book,
  label,
}) => (
  <Chosen of="deliverable" value={playbookValue(book.name)} now={model.values.deliverable}>
    <div
      className="flex flex-col gap-1 text-body wrap-anywhere"
      data-playbook-note={book.name}
      role="status"
    >
      <p>
        <TextLink href={kbEntryHref(`skills/${book.name}`)} external>
          {label}
        </TextLink>
      </p>
      <p>要交：{book.gives.map((g) => `${g.label}${g.required ? '（必填）' : ''}`).join('、')}</p>
      {book.reads.length > 0 ? <p>必读：{book.reads.map((r) => r.title).join('、')}</p> : null}
      <p>
        {programLine({
          reads: book.reads.length > 0,
          required: book.gives.some((g) => g.required),
        })}
      </p>
      {book.reviewers.map(({ role, only }) => {
        const who = model.role_names.get(role) || role
        return only === null ? (
          <p key={role}>{reviewerLine(who, null)}</p>
        ) : (
          <Chosen key={`${role} ${only}`} of="workspace" value={only} now={model.values.workspace}>
            <p>{reviewerLine(who, model.projects.of(only))}</p>
          </Chosen>
        )
      })}
      <p>
        {book.human_confirm
          ? SIGN_OFF_LINE
          : '不勾下面的“我要亲自看”，都没问题就自动完成，有问题再找你。'}
      </p>
      {book.acts === null ? null : <p>{book.acts}</p>}
    </div>
  </Chosen>
)

/**
 * 指给谁（可不选）：选项按项目分组，选了项目就只列能进它的角色；没有脚本时各组都列着，
 * 选了进不了所选项目的角色时，由建任务服务拒绝并说明原因。
 */
const AssigneeChoice: FC<{ model: NewTaskModel }> = ({ model }) => {
  const chosen = model.values.assignee
  const listed = model.assignees.some((g) => g.roles.some((r) => r.id === chosen))
  return (
    <Field
      id="nt-assignee"
      label="指给谁"
      error={
        // 不放进选项里：它不属于哪个项目，换了项目也清不掉。
        chosen !== '' && !listed ? (
          <span data-unavailable="assignee">原来选的角色「{chosen}」现在不可用，请重新选择</span>
        ) : undefined
      }
      help={
        <>
          指定后只有它和你能领。标着“已设为收通知”的，建好后 Raindown
          会通知它；其余的要等它自己来查。
          {model.roles_unread ? <RolesUnread /> : null}
        </>
      }
    >
      <Select
        name="assignee"
        defaultValue={listed ? chosen : ''}
        dependsOn="workspace"
        options={[
          { value: '', label: '不指定：符合条件的角色和你本人都能领，不通知任何角色' },
          ...model.assignees.map((g) => ({
            label: `项目“${model.projects.of(g.workspace)}”里的角色`,
            when: g.workspace,
            options: g.roles.map((r) => ({
              value: r.id,
              ...(r.external ? { mark: 'external' as const } : {}),
              label: [
                roleOptionLabel(r, g.roles),
                ...(r.notified ? ['已设为收通知'] : []),
                ...(r.external ? ['能读外部内容，只接只读任务'] : []),
              ].join(' · '),
            })),
          })),
        ]}
      />
    </Field>
  )
}

/** 哪些做法和约定没列出来、怎么恢复；都正常时没有。 */
const waysUnread = (model: NewTaskModel): ReactNode => {
  const { files, all } = model.deliverables_unread
  const broken = model.playbooks_broken
  const unlisted = model.deliverables.length === 0
  const none = unlisted && model.playbooks.length === 0
  if (!all && files.length === 0 && broken.length === 0 && !unlisted) return null
  return (
    <span className="text-waiting-text" data-ways-unread={none ? 'all' : 'some'}>
      {none ? '现在没有能用的做法和交付约定，建不了任务。' : ''}
      {broken.length > 0 ? (
        <>
          以下做法写得有问题，没有列在这里：
          {broken.map(({ id, title }, i) => (
            <Fragment key={id}>
              {i > 0 ? '、' : ''}
              <TextLink href={kbEntryHref(id)}>{title}</TextLink>
            </Fragment>
          ))}
          。打开能看到哪里不对、怎么改。
        </>
      ) : null}
      {files.length > 0
        ? `${files.join('、')} 暂时读不出来，没有列在这里。请在电脑的终端里运行 raindown doctor，会写明怎么改，改好再刷新。`
        : all
          ? '放交付约定的文件夹读不出来。请在电脑的终端里运行 raindown doctor 查看原因，修好再刷新。'
          : unlisted
            ? '在终端运行 raindown init 会补上自带的几份交付约定，再刷新。'
            : ''}
    </span>
  )
}

/** 选技能（add-reviewed-knowledge D10）：最多 3 个，建任务时固定当时的版本。 */
const SkillChoice: FC<{ model: NewTaskModel }> = ({ model }) => (
  <fieldset className="flex min-w-0 flex-col gap-2 touch:gap-0" data-field="skills">
    <legend className="mb-1.5 text-body font-medium">另外要参考的技能</legend>
    {model.skills === null ? (
      <p className={mutedNote} data-skills-unavailable>
        现在读不到知识库，列不出技能。可以先不选，照样能建任务。
      </p>
    ) : (
      <>
        {model.skills.map((sk) => (
          <Checkbox
            key={sk.name}
            name="skills"
            value={sk.name}
            defaultChecked={model.values.skills.includes(sk.name)}
            label={sk.version === null ? sk.name : `${sk.name}（第 ${sk.version} 版）`}
            help={sk.description || undefined}
          />
        ))}
        <p className={mutedNote}>
          最多选 {SKILLS_PER_TASK_MAX} 个。之后改了技能，这张任务仍用现在的版本。
        </p>
      </>
    )}
  </fieldset>
)

/** "更多设置"里填过东西，或所选角色必须勾"只读"：一开始就展开。里面的内容被拒时一定填过。 */
const moreOpen = ({ values: v, assignees }: NewTaskModel): boolean =>
  v.readonly ||
  v.skills.length > 0 ||
  v.context.trim() !== '' ||
  v.parent !== '' ||
  assignees.some((g) => g.roles.some((r) => r.id === v.assignee && r.external))

export const NewTaskPage: FC<{ model: NewTaskModel }> = ({ model }) => {
  const v = model.values
  const labels = wayLabels(model)
  const confirmed = [
    ...model.playbooks.map((p) => ({ ...p, name: playbookValue(p.name) })),
    ...model.deliverables,
  ].flatMap((d) => (d.human_confirm ? [`“${labels.get(d.name)}”`] : []))
  return (
    <SitePage current="board" title="新建任务" crumbs={[sectionCrumb('board')]}>
      <PageBody width="form">
        <PageHeader title="新建任务" />
        <ErrorBanner error={model.error} />
        <form
          method="post"
          action="/ui/tasks"
          encType="multipart/form-data"
          className="flex flex-col gap-6"
          data-form="create"
        >
          <input type="hidden" name="_key" value={model.key} />
          <Choice
            id="nt-workspace"
            name="workspace"
            label="项目"
            ask="选择项目"
            gone={`项目「${model.projects.of(v.workspace)}」`}
            options={model.projects.refs.map((ws) => ({
              value: ws,
              label: model.projects.of(ws),
            }))}
            selected={v.workspace}
            submitted={model.submitted === true}
          />
          <Field id="nt-goal" label="目标（必填）" limit={4000} required>
            <Textarea
              name="goal"
              rows={4}
              placeholder="写清楚要做成什么"
              defaultValue={textareaValue(v.goal)}
            />
          </Field>
          <div className="flex flex-col gap-3">
            <WayChoice model={model} labels={labels} />
            {model.playbooks.map((book) => (
              <PlaybookNote
                key={book.name}
                model={model}
                book={book}
                label={labels.get(playbookValue(book.name)) ?? book.description}
              />
            ))}
          </div>
          <AssigneeChoice model={model} />
          <div data-field="sign_off">
            <Checkbox
              id="nt-sign-off"
              name="sign_off"
              value="yes"
              defaultChecked={v.sign_off}
              label="我要亲自看"
              help={
                <span data-sign-off-help>
                  {signOffHelp(
                    confirmed.length > 0
                      ? `${confirmed.join('、')}本来就要你签收，不勾也一样。`
                      : '',
                  )}
                </span>
              }
            />
          </div>
          <Disclosure summary="更多设置" open={moreOpen(model)} openWith="external" id="nt-more">
            <div className="flex flex-col gap-6">
              <div data-field="readonly">
                <Checkbox
                  id="nt-readonly"
                  name="readonly"
                  value="yes"
                  defaultChecked={v.readonly}
                  label="只读"
                  help={READONLY_HELP}
                />
              </div>
              {model.skills?.length === 0 ? null : <SkillChoice model={model} />}
              <Field
                id="nt-context"
                label="参考资料"
                help="一行一条：网页地址、文件路径或笔记编号。"
              >
                <Textarea name="context" rows={3} defaultValue={textareaValue(v.context)} />
              </Field>
              <Field id="nt-parent" label="上级任务">
                <Input name="parent" defaultValue={v.parent} placeholder="填任务编号" />
              </Field>
            </div>
          </Disclosure>
          <Button variant="primary" className="self-start">
            新建任务
          </Button>
        </form>
      </PageBody>
    </SitePage>
  )
}
