import {
  autoProgressText,
  type EvidenceKind,
  type PlatformSignOffStatus,
  type SubmissionView,
  TASK_STAGE_LABELS,
  TASK_STATUS_LABEL,
  type TaskStage,
  type TaskView,
  USER_ACTOR,
} from '@raindown/core'
import {
  Alert,
  ButtonLink,
  Disclosure,
  EmptyState,
  PageBody,
  type SiteSection,
  sectionCrumb,
} from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { AbsoluteTime } from './page.tsx'
import { SitePage } from './shell.tsx'

/**
 * 看板、任务页和其他页面共用的小块（add-delivery-tasks 第 7B 节，D14）：人名、状态、出错提示、折叠的外部内容。
 *
 * 只用 React 的默认转义输出动态文字；传进来的文字已在路由中用登记值名单和 `redactSecrets` 遮蔽过。
 */

export const STATUS_LABEL = TASK_STATUS_LABEL

/** 看板与任务页上的状态：自动完成与本人签收分开写；不用你看、只在等检查结果的不写"等验收"。 */
export const stateText = (t: {
  status: TaskView['status']
  stage: TaskStage | null
  auto_accepted: boolean
}): string => autoProgressText(t) ?? (t.stage ? TASK_STAGE_LABELS[t.stage] : STATUS_LABEL[t.status])
export const KIND_LABEL = { delivery: '交付任务', managed: '托管任务' } as const

export const taskHref = (id: string) => `/ui/tasks/${encodeURIComponent(id)}`

/** 页面出错时的提示：错误码、说明与逐条问题。 */
export interface PageError {
  code: string
  message: string
  problems: string[]
}

export const ErrorBanner: FC<{ error: PageError | null | undefined }> = ({ error }) =>
  error ? (
    <div data-error-code={error.code}>
      <Alert variant="danger" title={error.message}>
        <PageProblems list={error.problems} />
      </Alert>
    </div>
  ) : null

const PageProblems: FC<{ list: string[] }> = ({ list }) =>
  list.length > 0 ? (
    <ul>
      {list.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  ) : null

/** 角色标识 → 显示名；角色文件不在了的没有这一项，显示标识。 */
export type RoleNames = ReadonlyMap<string, string>

/**
 * 页面上显示的人（add-role-claims 9A 的人读规矩，与命令行一致）：本人写"你本人"，角色写"角色 <名字>"
 * （角色文件不在了写标识），其他身份原样。
 */
export const personLabel = (actor: string, names?: RoleNames): string => {
  if (actor === USER_ACTOR) return '你本人'
  // 中枢自己写的记录（自动开出的任务等）：网页上写产品名。
  if (actor === 'hub') return 'Raindown'
  if (actor.startsWith('role:')) {
    const id = actor.slice('role:'.length)
    const name = names?.get(id)
    return name && name !== id ? `角色 ${name}（${id}）` : `角色 ${id}`
  }
  return actor
}

/** 这份结果单是谁、用哪份凭据交的（D12）：本人，或"角色 X，凭据 <编号>，代你交 / 角色自己交"。 */
export const submitterLabel = (
  s: Pick<SubmissionView, 'submitted_by' | 'credential' | 'on_behalf_of'>,
  names?: RoleNames,
): string =>
  s.credential.kind === 'user'
    ? '你本人'
    : `${personLabel(s.submitted_by, names)}，凭据 ${s.credential.id}，${s.on_behalf_of === 'user' ? '代你交' : '角色自己交'}`

/** 本人确认只认中枢给的 `self_confirmed`；助手代交的写明，免得被读成"自己交自己签"。 */
export const confirmationLabel = (self: boolean | undefined, delegated: boolean) =>
  self ? (delegated ? '（本人确认，由助手代交）' : '（本人确认）') : ''

/** 证据线索的种类，只改显示，表单里的写法不变。 */
export const EVIDENCE_KIND_LABEL: Record<EvidenceKind, string> = {
  url: '网页地址',
  path: '文件路径',
  commit: '提交记录',
}

/** 最后读到几点；从没读到过时照实写。 */
export const LastRead: FC<{ status: PlatformSignOffStatus }> = ({ status: s }) =>
  s.last_read_at === null ? (
    <>还没从 {s.platform} 读到过</>
  ) : (
    <>
      最后一次读到是 <AbsoluteTime iso={s.last_read_at} />
    </>
  )

/** 表单里填错的地方，写在那一项旁边；`Field`、`RadioGroup` 自己能写时用它们的 `error`。 */
export const Problems: FC<{ list: string[] | undefined }> = ({ list }) =>
  list && list.length > 0 ? (
    <div role="alert" data-problems="" className="text-note wrap-anywhere text-destructive">
      {list.map((p) => (
        <p key={p}>{p}</p>
      ))}
    </div>
  ) : null

/** 角色写来、可能来自外部的文字（D12）：折叠起来并标明，点开才看。不带外部内容时原样显示。 */
export const external = (on: boolean, body: ReactNode): ReactNode =>
  on ? (
    <div data-external="true">
      <Disclosure summary="来自外部的内容，点开查看">
        <div className="flex flex-col gap-3 wrap-anywhere">{body}</div>
      </Disclosure>
    </div>
  ) : (
    body
  )

/** 出错页必须说清数据有没有受影响，两种选一种。 */
export type DataEffect =
  /** 确定什么都没写：打开页面，或写之前就被拒了。 */
  | 'unchanged'
  /** 提交时中途出错，写没写进去说不准。 */
  | 'unknown'

const EFFECT_TEXT: Record<DataEffect, string> = {
  unchanged: '数据没有改动。',
  unknown: '不能确定刚才的操作有没有生效。请先回去看看最新的状态，没有生效再做一次。',
}

/** 没有页面内容可显示时的提示页（例如任务不存在、请求来源不被允许）。 */
export const MessagePage: FC<{
  current: SiteSection
  title: string
  error: PageError
  data: DataEffect
}> = ({ current, title, error, data }) => {
  const back = sectionCrumb(current)
  return (
    <SitePage current={current} title={title}>
      <PageBody width="full">
        <EmptyState
          kind="error"
          title={error.message}
          data-error-code={error.code}
          action={
            <ButtonLink href={back.href}>
              回到{/^[a-z]/i.test(back.label) ? ' ' : ''}
              {back.label}
            </ButtonLink>
          }
        >
          <PageProblems list={[...error.problems, EFFECT_TEXT[data]]} />
        </EmptyState>
      </PageBody>
    </SitePage>
  )
}
