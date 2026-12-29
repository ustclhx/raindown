import type { ReactNode } from 'react'
import { cn } from '../cn.ts'
import { Badge } from '../components/badge.tsx'

/**
 * 全部状态的名称、图标、颜色，只在这里定义（redesign-web-ui D5）。页面写 `<StatusBadge status="doing" />`，
 * 不自己写名称和颜色；要新状态，在 `STATUS` 加一行。
 */

const INNER = cn('fill-none stroke-card')
const GLYPHS = {
  /** 实心圆里一个叹号：要人处理或出了问题。 */
  alert: (
    <>
      <circle cx="8" cy="8" r="6.5" fill="currentColor" stroke="none" />
      <path d="M8 4.8v3.6M8 11h.01" className={INNER} />
    </>
  ),
  check: (
    <>
      <circle cx="8" cy="8" r="6.5" fill="currentColor" stroke="none" />
      <path d="M5.2 8.2l2 2 3.6-4" className={INNER} />
    </>
  ),
  cross: (
    <>
      <circle cx="8" cy="8" r="6.5" fill="currentColor" stroke="none" />
      <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" className={INNER} />
    </>
  ),
  half: (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 2.2a5.8 5.8 0 0 1 0 11.6z" fill="currentColor" />
    </>
  ),
  dashed: <circle cx="8" cy="8" r="5.8" strokeDasharray="2.4 2.2" />,
  stopped: (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M5.4 8h5.2" />
    </>
  ),
} as const

/** 颜色：等你、进行中、完成、出错；其余不上色。 */
const TONES = {
  waiting: cn('text-waiting'),
  active: cn('text-active'),
  done: cn('text-done'),
  danger: cn('text-destructive'),
  neutral: cn('text-icon'),
} as const

interface StatusLook {
  label: string
  glyph: keyof typeof GLYPHS
  tone: keyof typeof TONES
}

const STATUS = {
  // 任务，和看板的四组
  waiting: { label: '等你', glyph: 'alert', tone: 'waiting' },
  doing: { label: '进行中', glyph: 'half', tone: 'active' },
  todo: { label: '待领', glyph: 'dashed', tone: 'neutral' },
  done: { label: '完成', glyph: 'check', tone: 'done' },
  stuck: { label: '卡住', glyph: 'alert', tone: 'danger' },
  failed: { label: '失败', glyph: 'cross', tone: 'danger' },
  cancelled: { label: '已取消', glyph: 'stopped', tone: 'neutral' },
  // 平台上还没动的事
  not_started: { label: '还没开始', glyph: 'dashed', tone: 'neutral' },
  // 工作流：整次停下来问你、被你停掉；一个位置交了、还没轮到、不做了
  paused: { label: '停下了', glyph: 'alert', tone: 'waiting' },
  halted: { label: '已停掉', glyph: 'stopped', tone: 'neutral' },
  handed_in: { label: '已交', glyph: 'check', tone: 'done' },
  not_yet: { label: '还没轮到', glyph: 'dashed', tone: 'neutral' },
  skipped: { label: '跳过了', glyph: 'stopped', tone: 'neutral' },
  absent: { label: '没有这一份', glyph: 'stopped', tone: 'neutral' },
  // 做法在一个项目里：岗位配齐了没有（写坏了的是 `unusable`）；自己开始的上一次怎样；走完的结果怎样
  ready: { label: '能开始', glyph: 'check', tone: 'done' },
  not_ready: { label: '还不能开始', glyph: 'alert', tone: 'waiting' },
  as_expected: { label: '符合预期', glyph: 'check', tone: 'done' },
  differs: { label: '和预期不同', glyph: 'alert', tone: 'waiting' },
  finished: { label: '走完', glyph: 'stopped', tone: 'neutral' },
  no_result: { label: '没有结果', glyph: 'alert', tone: 'waiting' },
  not_opened: { label: '上次没开成', glyph: 'alert', tone: 'waiting' },
  unconfirmed: { label: '无法确认', glyph: 'alert', tone: 'waiting' },
  // 建议和知识修改；待批的是 `waiting`
  approved: { label: '已批准', glyph: 'check', tone: 'done' },
  auto_applied: { label: '已自动生效', glyph: 'check', tone: 'done' },
  reverted: { label: '已退回', glyph: 'stopped', tone: 'neutral' },
  rejected: { label: '已驳回', glyph: 'stopped', tone: 'neutral' },
  superseded: { label: '已被取代', glyph: 'stopped', tone: 'neutral' },
  // 知识：没核实过，或很久没核实
  stale: { label: '该核实了', glyph: 'alert', tone: 'waiting' },
  // 检查和试单里的一项；还没轮到的是 `pending`
  passed: { label: '通过', glyph: 'check', tone: 'done' },
  not_passed: { label: '没通过', glyph: 'cross', tone: 'danger' },
  unchecked: { label: '没测成', glyph: 'alert', tone: 'waiting' },
  pending: { label: '还没做到', glyph: 'dashed', tone: 'neutral' },
  only_reminds: { label: '只提醒', glyph: 'stopped', tone: 'neutral' },
  // 数据源
  healthy: { label: '正常', glyph: 'check', tone: 'done' },
  failing: { label: '失败中', glyph: 'cross', tone: 'danger' },
  interrupted: { label: '监测中断', glyph: 'alert', tone: 'waiting' },
  no_data: { label: '暂无数据', glyph: 'dashed', tone: 'neutral' },
  // 决策成效
  observing: { label: '观察中', glyph: 'half', tone: 'active' },
  met: { label: '达标', glyph: 'check', tone: 'done' },
  missed: { label: '未达标', glyph: 'cross', tone: 'danger' },
  insufficient: { label: '证据不足', glyph: 'alert', tone: 'waiting' },
  // 凭据和接入密钥
  valid: { label: '有效', glyph: 'check', tone: 'done' },
  unusable: { label: '暂时不能用', glyph: 'alert', tone: 'danger' },
  revoked: { label: '已撤销', glyph: 'stopped', tone: 'neutral' },
  // bot 的存档
  saved: { label: '已存好', glyph: 'check', tone: 'done' },
  partly_saved: { label: '有文件没存', glyph: 'alert', tone: 'waiting' },
  save_failed: { label: '存档没成功', glyph: 'cross', tone: 'danger' },
  not_saved: { label: '还没存过', glyph: 'dashed', tone: 'neutral' },
} as const satisfies Record<string, StatusLook>

export type Status = keyof typeof STATUS
export const STATUSES = Object.keys(STATUS) as Status[]

/** 状态的名称，用在句子里或浏览器标题上。 */
export const statusLabel = (status: Status): string => STATUS[status].label

export interface StatusIconProps {
  status: Status
  /** 旁边没有文字时写 `true`，读屏会念状态的名称。 */
  alone?: boolean
  className?: string
}

/** 只有图标的状态：放在标题前面，旁边已经写着是哪一组。 */
export function StatusIcon({ status, alone, className }: StatusIconProps) {
  const { glyph: shape, tone, label } = STATUS[status]
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: 单独用时有 aria-label，其余由旁边的文字说明
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('size-4 shrink-0', TONES[tone], className)}
      {...(alone ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    >
      {GLYPHS[shape]}
    </svg>
  )
}

export interface StatusBadgeProps {
  status: Status
  /** 名称后面补一句，如"等你 · 看结果"里的"看结果"。 */
  detail?: ReactNode
  className?: string
}

/** 状态角标：图标加名称。 */
export function StatusBadge({ status, detail, className }: StatusBadgeProps) {
  const { tone, label } = STATUS[status]
  return (
    <Badge variant={tone} {...(className ? { className } : {})}>
      <StatusIcon status={status} />
      <span data-status={status}>
        {label}
        {detail ? <> · {detail}</> : null}
      </span>
    </Badge>
  )
}

/** 字的颜色，和图标的分开取。 */
const TEXT_TONES = {
  waiting: cn('text-waiting-text'),
  active: cn('text-active-text'),
  done: cn('text-done-text'),
  danger: cn('text-destructive'),
  neutral: cn('text-muted-foreground'),
} as const

/** 没有边框的状态：图标加名称，放在流程图的卡片里。`detail` 接在名称后面，如"已批准，成了第 5 版"。 */
export function StatusText({ status, detail }: Pick<StatusBadgeProps, 'status' | 'detail'>) {
  const { tone, label } = STATUS[status]
  return (
    <span className={cn('flex min-w-0 items-center gap-1 text-note', TEXT_TONES[tone])}>
      <StatusIcon status={status} className="size-3" />
      <span data-status={status} className="min-w-0 wrap-anywhere">
        {label}
        {detail ? <>，{detail}</> : null}
      </span>
    </span>
  )
}
