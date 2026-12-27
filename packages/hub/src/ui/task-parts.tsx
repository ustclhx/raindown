import {
  type DeliverableSpec,
  type SubmissionView,
  submissionStateText,
  type TaskView,
  taskAssignee,
  USER_ACTOR,
} from '@raindown/core'
import { cn, TextLink } from '@raindown/ui'
import type { FC, ReactNode } from 'react'
import { rulesOf } from '../delivery/run-page.ts'
import type { TaskRun } from './flow-words.ts'
import { AbsoluteTime } from './page.tsx'
import type { RoleNames } from './task-shared.tsx'
import type { TaskPageModel } from './task-views.tsx'

/** 任务页几个文件共用的小块。 */

/** 有角色读不出来：列出的不全，写明原因，不说成"还没有"。 */
export const RolesUnread: FC = () => (
  <span className="text-waiting-text" data-roles-unread>
    有角色现在读不出来，没有列在这里。到
    <TextLink href="/ui/roles">bot 和角色</TextLink>
    页看是哪一个、怎么修。
  </span>
)

export const mutedNote = cn('text-note wrap-anywhere text-muted-foreground')

/** 显示名：本人写"你本人"，角色只写名字；角色文件不在了没有名字，写标识。 */
export const nameOf = (actor: string, names: RoleNames): string => {
  if (actor === USER_ACTOR) return '你本人'
  if (actor === 'hub') return 'Raindown'
  if (!actor.startsWith('role:')) return actor
  const id = actor.slice('role:'.length)
  return names.get(id) || id
}

/**
 * 实际经手的人：正领着的；没人领着的看最后一次是谁领的（重新等人领的不算）；没人领过的看指给谁。换过手的，
 * 指派仍是原来那个，所以不能只看指派。看板、对话、任务页都从这里算；一个都没有是 null。
 */
export const holderOf = (
  task: TaskView,
  lastClaimant: () => string | null | undefined,
): string | null => {
  const assignee = taskAssignee(task)
  return (
    task.claim?.claimant ??
    (task.status === 'queued' ? null : lastClaimant()) ??
    (assignee === null ? null : `role:${assignee}`)
  )
}

/** 下拉里的角色：只写名字；有两个同名的才带上标识。 */
export const roleOptionLabel = (
  role: { id: string; name: string },
  all: readonly { id: string; name: string }[],
): string => {
  const name = role.name || role.id
  const twice = all.some((r) => r.id !== role.id && (r.name || r.id) === name)
  return twice && name !== role.id ? `${name}（${role.id}）` : name
}

export const roleHref = (id: string) => `/ui/roles/${encodeURIComponent(id)}`

export const isTrialTask = ({ contract }: TaskPageModel['task']) => contract.trial !== undefined

/** 交了就自动结束的：试单，或自动开的审查（按建单标记，见 `reviewTaskInfo`）。 */
export const selfClosing = (model: TaskPageModel) =>
  isTrialTask(model.task) || model.review_task !== null

/** 因领取到期而卡住（D10）：不接受回答，只能换手或取消。 */
export const expiredBlock = (model: TaskPageModel) => model.blocked?.reason === 'claim_expired'

/** 约定副本里由必填检查要求的字段名。 */
export function requiredFieldNames(spec: DeliverableSpec): Set<string> {
  const names = new Set<string>()
  for (const check of spec.checks) {
    if (check.checker !== 'required_fields') continue
    const fields = (check.params as { fields?: unknown }).fields
    if (Array.isArray(fields)) for (const f of fields) if (typeof f === 'string') names.add(f)
  }
  return names
}

/** 工作流里的一步：领取、重试、换人、停掉、退回都在那次运行的页面上做（add-task-sharing-rules D2），这页不给按钮。 */
export const onRunPage = (task: TaskView) => rulesOf(task).managed_by === 'run'

/** 归运行页管的任务，原来放按钮的地方写这一句。 */
export const RunPageNote: FC<{ run: TaskRun | null; when?: string }> = ({
  run,
  when = '要换人、退回或停掉',
}) => (
  <p data-run-page className="text-muted-foreground">
    这是工作流里的一步，{when}，请到
    <RunLink run={run} />。
  </p>
)

/** 那次运行的页面；工作流没接上时只有字。 */
export const RunLink: FC<{ run: TaskRun | null }> = ({ run }) =>
  run ? <TextLink href={run.href}>那次运行的页面</TextLink> : '那次运行的页面'

/** 标题下面：属于哪个工作流的哪一步。 */
export const RunOf: FC<{ run: TaskRun | null }> = ({ run }) =>
  run?.about ? (
    <p data-task-run className="wrap-anywhere">
      工作流<TextLink href={run.href}>{run.about.name}</TextLink>里的一步：{run.about.step}
    </p>
  ) : null

/** 只在等检查结果的那份不写"待验收"；作废的写明为什么。 */
export const submissionState = (model: TaskPageModel, sub: SubmissionView): string =>
  sub.state === 'void'
    ? model.voided_by_handoff.includes(sub.submission_id)
      ? '已作废（换手）'
      : '已作废（任务取消）'
    : submissionStateText(sub.state, { status: model.task.status, stage: model.stage })

/** 签收、退回后面补一句：哪个时候、在哪个平台上作的决定。 */
export const OnPlatform: FC<{ platform: string; at: string }> = ({ platform, at }) => (
  <span data-on-platform>
    （<AbsoluteTime iso={at} /> 在 {platform} 上）
  </span>
)

/** 框旁的错误，给 `Field`、`RadioGroup` 的 `error`；没有问题时不算出错。 */
export const fieldError = (list: readonly string[] | undefined): ReactNode =>
  list && list.length > 0 ? <span data-problems="">{list.join('；')}</span> : undefined
