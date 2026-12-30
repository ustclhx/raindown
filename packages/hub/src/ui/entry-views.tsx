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
  RadioGroup,
  Section,
  Select,
  sectionCrumb,
} from '@raindown/ui'
import type { FC } from 'react'
import type { EntrySetting } from '../chat/types.ts'
import { deliverableLabels } from './deliverable-label.ts'
import { GENERAL, playbookIn, playbookValue } from './new-task-views.tsx'
import { projectHref } from './project-names.ts'
import { SitePage } from './shell.tsx'
import { roleOptionLabel } from './task-parts.tsx'

/** 项目页上"总入口"一节（add-conversation D6、D15）：设谁、能派给谁、照哪页做法派、暂停，今天派了几张。 */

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
  /** 名单里已经不在这个项目的；不为空就要使用者重新看一遍名单。 */
  gone: { id: string; name: string }[]
  /** 这一页是照哪一版设置出的，保存和取消都带回去；变了就不照做。 */
  version: string
  /** 这次没有照做的原因；填的已经换成最新的设置。 */
  problem: string | null
  /** 已经保存，另有要写明的：没能记进历史。 */
  note: string | null
  /** 派得出去的做法页：只有开普通任务的。读不到知识库时是空的。 */
  playbooks: { name: string; title: string }[]
  /** 没保存成时填着的和原因。 */
  draft: EntryDraft | null
}
/** 全部在用的，或只派给选中的几个：一个都没选时，两种意思不一样，所以分开交。 */
export type EntryScope = 'all' | 'some'
export interface EntryDraft {
  role: string
  /** 派给全部，还是只派给选中的；还没选是空的。 */
  scope: EntryScope | ''
  send_to: string[]
  /** 和新建任务页的“按什么做”一样的值。 */
  playbook: string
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

/** 名单里有人离开了项目：写明是谁，请使用者看过名单再保存。 */
const Gone: FC<{ gone: EntryModel['gone'] }> = ({ gone }) =>
  gone.length === 0 ? null : (
    <p className="wrap-anywhere text-waiting-text" data-gone>
      名单里的 {gone.map((r) => r.name).join('、')}{' '}
      已经不在这个项目里，不会再派给它。请重新选好再保存。
    </p>
  )

const EntryForm: FC<{ model: EntryModel }> = ({ model }) => {
  const { setting, draft, roles, leftover } = model
  const v = draft ?? {
    role: setting?.role ?? '',
    scope: setting?.can_send_to ? 'some' : 'all',
    send_to: setting?.can_send_to ?? [],
    playbook: setting?.playbook ? playbookValue(setting.playbook) : GENERAL,
    paused: setting?.paused ?? false,
  }
  const titles = deliverableLabels(model.playbooks)
  const action = `${projectHref(model.ref)}/entry`
  /** 原来选的已经没有了：空着，要他重新选，不替他换成别的。 */
  const noRole = v.role !== '' && !roles.some((r) => r.id === v.role)
  const chosen = playbookIn(v.playbook)
  const gone = v.playbook !== GENERAL && !model.playbooks.some((d) => d.name === chosen)
  return (
    <form
      method="post"
      action={action}
      encType="multipart/form-data"
      className="flex flex-col gap-4"
      data-form="entry"
    >
      <input type="hidden" name="version" value={model.version} />
      <Field
        id="entry-role"
        label="谁当总入口"
        help="你在对话里说的话默认先给它，由它回答或派给别的 bot。"
        error={
          [draft?.message, noRole ? '原来选的已经不在这个项目里，请重新选。' : null]
            .filter(Boolean)
            .join('') || undefined
        }
      >
        <Select
          name="role"
          placeholder="请选一个 bot"
          defaultValue={noRole ? '' : v.role}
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
      <RadioGroup
        name="scope"
        legend="能派给谁"
        defaultValue={v.scope}
        options={[
          { value: 'all', label: '这个项目里在用的 bot 都能派' },
          { value: 'some', label: '只派给选中的', mark: 'some-bots' },
        ]}
      />
      <Gone gone={model.gone} />
      <fieldset className="flex min-w-0 flex-col gap-2 pl-6 without-some-bots:hidden touch:gap-0">
        <legend className="sr-only">只派给哪几个</legend>
        {roles.map((r) => (
          <Checkbox
            key={r.id}
            name="send_to"
            value={r.id}
            label={`${roleOptionLabel(r, roles)}${r.id === v.role ? '（总入口自己不用选）' : ''}`}
            defaultChecked={v.send_to.includes(r.id)}
          />
        ))}
      </fieldset>
      <Field
        id="entry-playbook"
        label="派出去的任务按什么做"
        help="分几步做、或能自己开始的做法，在项目页的“做法”里点“让总入口能用”。"
        error={gone && v.playbook !== '' ? '原来选的做法现在用不了，请重新选。' : undefined}
      >
        <Select
          name="playbook"
          defaultValue={gone ? '' : v.playbook}
          {...(gone ? { placeholder: '请选一页做法' } : {})}
          options={[
            ...model.playbooks.map((d) => ({
              value: playbookValue(d.name),
              label: titles.get(d.name) ?? d.title,
            })),
            { value: GENERAL, label: '通用' },
          ]}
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
  const titles = deliverableLabels(model.playbooks)
  const { gone, problem } = model
  const names = new Map([
    ...gone.map((r) => [r.id, `${r.name}（已经不在这个项目里）`] as const),
    ...roles.map((r) => [r.id, roleOptionLabel(r, roles)] as const),
  ])
  return (
    <Section title="总入口" id="entry" data-section="entry">
      {problem === null ? null : (
        <div data-entry-changed>
          <Alert variant="danger" title={problem} />
        </div>
      )}
      {model.note === null ? null : (
        <div data-entry-note>
          <Alert variant="waiting" title="已经生效">
            {model.note}
          </Alert>
        </div>
      )}
      {setting === null ? (
        <p className="text-muted-foreground">
          还没有设。设了以后，你在对话里只管说，由它回答或派给合适的 bot。
        </p>
      ) : (
        <>
          {setting.problem ? (
            <Alert
              variant="waiting"
              title={
                // 只挡派活，它仍是总入口。
                setting.problem.code === 'playbook_unusable' ? '现在派不了任务' : '现在不能用'
              }
            >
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
                    : setting.can_send_to.map((r) => names.get(r) ?? r).join('、') || '一个都没有',
              },
              {
                label: '按什么做',
                value:
                  setting.playbook === null
                    ? '通用'
                    : (titles.get(setting.playbook) ?? setting.playbook),
              },
              {
                label: '今天派了',
                value: `从对话里 ${setting.today.chat} 张，你在别处交代的 ${setting.today.relayed} 张`,
              },
            ]}
          />
        </>
      )}
      <Disclosure
        summary={setting === null ? '设一个' : '修改'}
        open={draft !== null || problem !== null || gone.length > 0}
      >
        <div className="flex max-w-form flex-col gap-6">
          <EntryForm model={model} />
          {setting === null ? null : (
            <AlertDialog
              trigger="取消总入口"
              title="这个项目不再设总入口？"
              description="以后要自己选发给谁。已经派出去的任务照常做。"
              confirm="取消总入口"
              action={`${projectHref(model.ref)}/entry/remove`}
              fields={{ version: model.version }}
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
