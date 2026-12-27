import { quotedCapability } from '@raindown/core'
import {
  Alert,
  AlertDialog,
  Button,
  Checkbox,
  Disclosure,
  Field,
  KeyValue,
  PageBody,
  PageHeader,
  Section,
  Select,
  sectionCrumb,
} from '@raindown/ui'
import type { FC } from 'react'
import type { EntrySetting } from '../chat/types.ts'
import { deliverableLabels } from './deliverable-label.ts'
import { projectHref } from './project-names.ts'
import { SitePage } from './shell.tsx'
import { roleOptionLabel } from './task-parts.tsx'

/** 项目页上"总入口"一节（add-conversation D6、D15）：设谁、能派给谁、用哪份约定、暂停，今天派了几张。 */

export interface EntryCandidate {
  id: string
  name: string
  /** 开了建任务能力。 */
  can_create: boolean
  reads_external: boolean
}

export interface EntryModel {
  ref: string
  /** 项目名称。 */
  project: string
  setting: EntrySetting | null
  /** 项目文件里原来写着的别的东西；没有为 null。 */
  leftover: string | null
  /** 能进这个项目的 bot。 */
  roles: EntryCandidate[]
  deliverables: { name: string; title: string }[]
  /** 没保存成时填着的和原因。 */
  draft: EntryDraft | null
}
export interface EntryDraft {
  role: string
  send_to: string[]
  deliverable: string
  paused: boolean
  message: string
}

/** 当不了总入口的原因；能当是 null。 */
const unfit = (r: EntryCandidate): string | null =>
  r.reads_external
    ? '能读外部内容，不能当'
    : r.can_create
      ? null
      : `还没有开${quotedCapability('task_create')}`

const EntryForm: FC<{ model: EntryModel }> = ({ model }) => {
  const { setting, draft, roles, leftover } = model
  const v = draft ?? {
    role: setting?.role ?? '',
    send_to: setting?.can_send_to ?? [],
    deliverable: setting?.deliverable ?? 'general',
    paused: setting?.paused ?? false,
  }
  const titles = deliverableLabels(model.deliverables)
  const action = `${projectHref(model.ref)}/entry`
  return (
    <form
      method="post"
      action={action}
      encType="multipart/form-data"
      className="flex flex-col gap-4"
      data-form="entry"
    >
      <Field
        id="entry-role"
        label="谁当总入口"
        help="你在对话里说的话默认先给它，由它回答或派给别的 bot。"
        error={draft?.message}
      >
        <Select
          name="role"
          placeholder="请选一个 bot"
          defaultValue={v.role}
          options={roles.map((r) => {
            const why = unfit(r)
            return {
              value: r.id,
              label: `${roleOptionLabel(r, roles)}${why === null ? '' : `（${why}）`}`,
              disabled: why !== null && r.id !== v.role,
            }
          })}
        />
      </Field>
      <fieldset className="flex min-w-0 flex-col gap-2 touch:gap-0">
        <legend className="mb-1.5 font-medium">能派给谁</legend>
        <p className="text-note text-muted-foreground">
          一个都不选，就是这个项目里在用的 bot 都能派。
        </p>
        {roles.map((r) => (
          <Checkbox
            key={r.id}
            name="send_to"
            value={r.id}
            label={roleOptionLabel(r, roles)}
            defaultChecked={v.send_to.includes(r.id)}
          />
        ))}
      </fieldset>
      <Field id="entry-deliverable" label="派出去的任务用哪份交付约定">
        <Select
          name="deliverable"
          defaultValue={v.deliverable}
          options={model.deliverables.map((d) => ({
            value: d.name,
            label: titles.get(d.name) ?? d.title,
          }))}
        />
      </Field>
      <Checkbox
        name="paused"
        value="yes"
        label="先暂停"
        help="暂停时它不能派任务，对话也不再默认发给它；已经派出去的照常做。"
        defaultChecked={v.paused}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary">保存</Button>
        {leftover === null ? null : (
          <p className="min-w-0 flex-1 wrap-anywhere text-waiting-text" data-leftover>
            保存后会换掉项目文件里原来写的“{leftover}”。
          </p>
        )}
      </div>
    </form>
  )
}

export const EntrySection: FC<{ model: EntryModel }> = ({ model }) => {
  const { setting, roles, draft } = model
  const titles = deliverableLabels(model.deliverables)
  const names = new Map(roles.map((r) => [r.id, roleOptionLabel(r, roles)]))
  return (
    <Section title="总入口" id="entry" data-section="entry">
      {setting === null ? (
        <p className="text-muted-foreground">
          还没有设。设了以后，你在对话里只管说，由它回答或派给合适的 bot。
        </p>
      ) : (
        <>
          {setting.problem ? (
            <Alert variant="waiting" title="现在不能用">
              {setting.problem.message}
            </Alert>
          ) : null}
          <KeyValue
            items={[
              { label: '谁', value: `${setting.name}${setting.paused ? '（已暂停）' : ''}` },
              {
                label: '能派给',
                value:
                  setting.can_send_to === null
                    ? '这个项目里在用的 bot'
                    : setting.can_send_to.map((r) => names.get(r) ?? r).join('、'),
              },
              { label: '交付约定', value: titles.get(setting.deliverable) ?? setting.deliverable },
              {
                label: '今天派了',
                value: `从对话里 ${setting.today.chat} 张，你在别处交代的 ${setting.today.relayed} 张`,
              },
            ]}
          />
        </>
      )}
      <Disclosure summary={setting === null ? '设一个' : '修改'} open={draft !== null}>
        <div className="flex max-w-form flex-col gap-6">
          <EntryForm model={model} />
          {setting === null ? null : (
            <AlertDialog
              trigger="取消总入口"
              title="这个项目不再设总入口？"
              description="以后要自己选发给谁。已经派出去的任务照常做。"
              confirm="取消总入口"
              action={`${projectHref(model.ref)}/entry/remove`}
            />
          )}
        </div>
      </Disclosure>
    </Section>
  )
}

/** 没保存成时单独出的一页：填的都在。 */
export const EntryPage: FC<{ model: EntryModel }> = ({ model }) => (
  <SitePage
    current="projects"
    title="总入口"
    crumbs={[sectionCrumb('projects'), { label: model.project, href: projectHref(model.ref) }]}
    project={model.ref}
  >
    <PageBody>
      <PageHeader title={`${model.project} 的总入口`} />
      <EntrySection model={model} />
    </PageBody>
  </SitePage>
)
