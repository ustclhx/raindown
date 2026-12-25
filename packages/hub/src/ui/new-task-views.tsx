import { SKILLS_PER_TASK_MAX } from '@raindown/core'
import {
  Button,
  Checkbox,
  Disclosure,
  Field,
  Input,
  PageBody,
  PageHeader,
  Select,
  sectionCrumb,
  Textarea,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { deliverableLabels } from './deliverable-label.ts'
import type { ProjectNames } from './project-names.ts'
import { textareaValue } from './render.ts'
import { SitePage } from './shell.tsx'
import { READONLY_HELP, SIGN_OFF_HELP } from './suggestion-views.tsx'
import { mutedNote, RolesUnread, roleOptionLabel } from './task-parts.tsx'
import { ErrorBanner, type PageError } from './task-shared.tsx'

/** 新建任务页（`/ui/tasks/new`）。 */

export interface NewTaskModel {
  projects: ProjectNames
  /** 合法的约定：名字、标题与版本；里面有没有人工确认（有就总要你看）。 */
  deliverables: { name: string; title: string; version: string; human_confirm: boolean }[]
  /** 列不出来的约定：写错的文件名；整个文件夹读不了时 `all`。 */
  deliverables_unread: { files: string[]; all: boolean }
  values: {
    workspace: string
    goal: string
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
  /** 知识库当前提交里可选的技能；读不到知识库为 null。 */
  skills: { name: string; version: string | null; description: string }[] | null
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

type Choices = { value: string; label: string }[]

/**
 * 项目和约定的下拉：原来选的不在可选项里时不默认改选第一项，必须重新选；空着提交由服务端按缺字段拒绝。
 */
const Choice: FC<{
  id: string
  name: string
  what: string
  options: Choices
  selected: string
  /** 选过的那一项不在列表里时怎么称呼它；缺省写它的值。 */
  selectedLabel?: string
  submitted: boolean
  help?: ReactNode
}> = ({ id, name, what, options, selected, selectedLabel, submitted, help }) => {
  const known = options.some((o) => o.value === selected)
  return (
    <Field
      id={id}
      label={`${what}（必填）`}
      required
      help={help}
      error={
        !known && submitted && selected ? (
          <span data-unavailable={name}>
            原来选的{what}「{selectedLabel ?? selected}」现在不可用，请重新选择
          </span>
        ) : undefined
      }
    >
      <Select
        name={name}
        options={options}
        defaultValue={known ? selected : ''}
        placeholder={`${submitted ? '请重新选择' : '请选择'}${what}`}
      />
    </Field>
  )
}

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

/** 哪些约定没列出来、怎么恢复；都正常时没有。 */
const deliverablesUnread = (model: NewTaskModel): ReactNode => {
  const { files, all } = model.deliverables_unread
  const none = model.deliverables.length === 0
  if (!all && files.length === 0 && !none) return null
  return (
    <span className="text-waiting-text" data-deliverables-unread={none ? 'all' : 'some'}>
      {none ? '现在没有能用的交付约定，建不了任务。' : ''}
      {files.length > 0
        ? `${files.join('、')} 写错了，没有列在这里。请改好 Raindown 数据文件夹里 config/deliverables 下的这${files.length > 1 ? '几个' : '个'}文件，再刷新。`
        : all
          ? '请看看 Raindown 数据文件夹里的 config/deliverables 能不能打开，好了再刷新。'
          : '在终端运行 raindown init 会补上自带的几份，再刷新。'}
    </span>
  )
}

/** 选技能（add-reviewed-knowledge D10）：最多 3 个，建任务时固定当时的版本。 */
const SkillChoice: FC<{ model: NewTaskModel }> = ({ model }) => (
  <fieldset className="flex min-w-0 flex-col gap-2 touch:gap-0" data-field="skills">
    <legend className="mb-1.5 text-body font-medium">要用的技能</legend>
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
            label={sk.version ? `${sk.name}（版本 ${sk.version}）` : sk.name}
            help={sk.description || undefined}
          />
        ))}
        <p className={mutedNote}>
          最多选 {SKILLS_PER_TASK_MAX} 个，给做的人参考。之后改了技能，这张任务仍用现在的版本。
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
  const titles = deliverableLabels(model.deliverables)
  const confirmed = model.deliverables.flatMap((d) =>
    d.human_confirm ? [`“${titles.get(d.name) ?? d.title}”`] : [],
  )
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
            what="项目"
            options={model.projects.refs.map((ws) => ({
              value: ws,
              label: model.projects.of(ws),
            }))}
            selected={v.workspace}
            selectedLabel={model.projects.of(v.workspace)}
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
          <Choice
            id="nt-deliverable"
            name="deliverable"
            what="交付约定"
            options={model.deliverables.map((d) => ({
              value: d.name,
              label: titles.get(d.name) ?? d.title,
            }))}
            selected={v.deliverable}
            submitted={model.submitted === true}
            help={deliverablesUnread(model)}
          />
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
                  {SIGN_OFF_HELP}
                  {confirmed.length > 0
                    ? `${confirmed.join('、')}里有人工确认，不勾也会等你签收。`
                    : null}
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
            创建任务
          </Button>
        </form>
      </PageBody>
    </SitePage>
  )
}
