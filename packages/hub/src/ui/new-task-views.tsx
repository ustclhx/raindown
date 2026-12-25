import { SKILLS_PER_TASK_MAX } from '@raindown/core'
import type { FC } from 'react'
import { deliverableLabels } from './deliverable-label.ts'
import { Shell } from './page.tsx'
import type { ProjectNames } from './project-names.ts'
import { textareaValue } from './render.ts'
import { READONLY_HELP, SIGN_OFF_HELP } from './suggestion-views.tsx'
import { ErrorBanner, type PageError, TopBar } from './task-shared.tsx'

/** 新建任务页（`/ui/tasks/new`）。 */

export interface NewTaskModel {
  projects: ProjectNames
  /** 合法的约定：名字、标题与版本；里面有没有人工确认（有就总要你看）。 */
  deliverables: { name: string; title: string; version: string; human_confirm: boolean }[]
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
 * 项目与约定的下拉框：原来的选择不在可选项里时，放一个选中、禁用的占位项，
 * 浏览器不会默认改选第一项，必须重新选择；禁用的项不会被提交，服务端按缺字段拒绝。
 */
const Choice: FC<{
  id: string
  name: string
  what: string
  options: { value: string; label: string }[]
  selected: string
  /** 选过的那一项不在列表里时怎么称呼它；缺省写它的值。 */
  selectedLabel?: string
  submitted: boolean
}> = ({ id, name, what, options, selected, selectedLabel, submitted }) => {
  const known = options.some((o) => o.value === selected)
  return (
    <>
      <select id={id} name={name} defaultValue={known ? selected : ''} required>
        {known ? null : (
          <option value="" disabled>
            {submitted ? '请重新选择' : '请选择'}
            {what}
          </option>
        )}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {!known && submitted && selected ? (
        <p className="field-problems" role="alert" data-unavailable={name}>
          原来选的{what}「{selectedLabel ?? selected}」现在不可用，请重新选择
        </p>
      ) : null}
    </>
  )
}

/**
 * 指给谁（可不选）：按项目分组列出能进那个项目的角色，登记了叫醒方式的标"已设为收通知"。
 * 选了不在所选项目里的角色时，由建任务服务拒绝并说明原因。脚本在场时只显示所选项目的那一组。
 */
const AssigneeChoice: FC<{ model: NewTaskModel }> = ({ model }) => {
  const chosen = model.values.assignee
  const listed = model.assignees.some((g) => g.roles.some((r) => r.id === chosen))
  return (
    <>
      <label htmlFor="nt-assignee">指给谁（可不选）</label>
      <select id="nt-assignee" name="assignee" defaultValue={chosen} data-assignee>
        <option value="">不指定：由符合条件的角色领取，不通知谁</option>
        {chosen !== '' && !listed ? (
          <option value={chosen}>角色 {chosen}（现在不可用）</option>
        ) : null}
        {model.assignees.map((g) => (
          <optgroup
            key={g.workspace}
            label={`项目“${model.projects.of(g.workspace)}”里的角色`}
            data-workspace={g.workspace}
          >
            {g.roles.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name && r.name !== r.id ? `${r.name}（${r.id}）` : r.id}
                {r.notified ? ' · 已设为收通知' : ''}
                {r.external ? ' · 能读外部内容，只接只读任务' : ''}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <p className="help">
        指给一个角色后，只有它和你本人能领。标“已设为收通知”的，建好后 Raindown
        会尝试通知它；其余的（自己来）要它自己来查。
      </p>
    </>
  )
}

/** 新建任务选技能（add-reviewed-knowledge D10）：最多 3 个，建任务时固定当时的版本。 */
const SkillChoice: FC<{ model: NewTaskModel }> = ({ model }) => (
  <fieldset className="skill-choice" data-field="skills">
    <legend>要用的技能（可不选，最多 {SKILLS_PER_TASK_MAX} 个）</legend>
    {model.skills === null ? (
      <p className="help" data-skills-unavailable>
        现在读不到知识库，列不出技能。可以先不选技能建任务。
      </p>
    ) : model.skills.length === 0 ? (
      <p className="help">知识库里还没有技能。</p>
    ) : (
      <>
        {model.skills.map((sk) => (
          <label key={sk.name} className="check">
            <input
              type="checkbox"
              name="skills"
              value={sk.name}
              defaultChecked={model.values.skills.includes(sk.name)}
            />
            {sk.name}
            {sk.version ? `（版本 ${sk.version}）` : ''}
            {sk.description ? <span className="help"> · {sk.description}</span> : null}
          </label>
        ))}
        <p className="help">
          选中的技能会随任务交给角色参考，Raindown
          不会自动执行；建任务时会按当时的版本固定，之后改技能不影响这张任务。
        </p>
      </>
    )}
  </fieldset>
)

export const NewTaskPage: FC<{ model: NewTaskModel }> = ({ model }) => {
  const v = model.values
  const deliverableTitles = deliverableLabels(model.deliverables)
  const confirmed = model.deliverables.flatMap((d) =>
    d.human_confirm ? [deliverableTitles.get(d.name) ?? d.title] : [],
  )
  return (
    <Shell title="新建任务 · Raindown">
      <body>
        <TopBar current="new" />
        <main className="task-page">
          <ErrorBanner error={model.error} />
          <form
            method="post"
            action="/ui/tasks"
            encType="multipart/form-data"
            className="task-form"
            data-form="create"
          >
            <input type="hidden" name="_key" value={model.key} />
            <label htmlFor="nt-workspace">项目（必填）</label>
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
            <label htmlFor="nt-goal">目标（必填）</label>
            <textarea
              id="nt-goal"
              name="goal"
              rows={4}
              maxLength={4000}
              required
              placeholder="写清楚要做成什么"
              defaultValue={textareaValue(v.goal)}
            />
            <label htmlFor="nt-deliverable">交付约定（必填）</label>
            <Choice
              id="nt-deliverable"
              name="deliverable"
              what="交付约定"
              options={model.deliverables.map((d) => ({
                value: d.name,
                label: deliverableTitles.get(d.name) ?? d.title,
              }))}
              selected={v.deliverable}
              submitted={model.submitted === true}
            />
            <AssigneeChoice model={model} />
            <label className="check" htmlFor="nt-readonly" data-field="readonly">
              <input
                type="checkbox"
                id="nt-readonly"
                name="readonly"
                value="yes"
                defaultChecked={v.readonly}
              />
              只读
            </label>
            <p className="help">{READONLY_HELP}</p>
            <label className="check" htmlFor="nt-sign-off" data-field="sign_off">
              <input
                type="checkbox"
                id="nt-sign-off"
                name="sign_off"
                value="yes"
                defaultChecked={v.sign_off}
              />
              我要亲自看
            </label>
            <p className="help" data-sign-off-help>
              {SIGN_OFF_HELP}
              {confirmed.length > 0
                ? `${confirmed.map((c) => `“${c}”`).join('、')}里有人工确认，不勾也会等你签收。`
                : null}
            </p>
            <SkillChoice model={model} />
            <label htmlFor="nt-context">参考资料（一行一条，可不填）</label>
            <textarea
              id="nt-context"
              name="context"
              rows={3}
              placeholder="例如网页地址、文件路径或笔记编号"
              defaultValue={textareaValue(v.context)}
            />
            <label htmlFor="nt-parent">上级任务（可不填）</label>
            <input id="nt-parent" name="parent" defaultValue={v.parent} placeholder="填任务编号" />
            <button type="submit" className="btn primary">
              创建任务
            </button>
          </form>
        </main>
        {/* 同源外部脚本：按所选项目过滤"指给谁"。前半段的收件箱刷新在这一页找不到看板，直接退出。 */}
        <script src="/ui/static/app.js" defer />
      </body>
    </Shell>
  )
}
