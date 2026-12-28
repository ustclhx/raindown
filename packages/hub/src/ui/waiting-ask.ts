import {
  agreedOnPlatform,
  PICKUP_OVERDUE_STAGE_NOTE,
  type PlatformSignOffStatus,
  type TaskStage,
} from '@raindown/core'

/** 等你的一条要你做什么：`reason` 写在右边，`go` 是按钮上的字。 */
export interface WaitingAsk {
  reason: string
  go: string
}

/** 算这句话要用到的几项；看板的卡片（`BoardCard`）直接能传。 */
export interface WaitingFacts {
  stage: TaskStage | null
  /** 阶段的补充说明（core 的 taskStageNote）：没人来领、没来取时有。 */
  note: string | null
  /** 卡住的原因；没卡住为 null。 */
  blocked_reason: string | null
  sign_off: PlatformSignOffStatus | null
  /** 只是平台上在问你，Raindown 里没有要处理的。 */
  asked_on_platform?: boolean
}

/** 等你的任务要你做什么。看板和项目页共用，按钮去任务页的 `#actions`（只是平台上在问的去任务页开头）。 */
export function waitingAsk(card: WaitingFacts): WaitingAsk {
  if (card.asked_on_platform) return { reason: '平台上在问你', go: '去看' }
  switch (card.stage) {
    case 'waiting-human-review':
      // 已经在平台上同意、只等核对的，不再叫人去看结果。
      return card.sign_off !== null &&
        agreedOnPlatform(card.sign_off) &&
        card.sign_off.state !== 'evidence_failed'
        ? { reason: '你已同意，正在核对', go: '去看' }
        : { reason: '看结果', go: '去看' }
    case 'waiting-human-answer':
      if (card.blocked_reason === 'approval') return { reason: '等你点头', go: '去看' }
      return card.blocked_reason === 'question'
        ? { reason: '在问你', go: '去回答' }
        : { reason: '卡住了', go: '去处理' }
    case 'waiting-human-reassign':
      if (card.note === null) return { reason: '领取到期了', go: '去安排' }
      return {
        reason: card.note === PICKUP_OVERDUE_STAGE_NOTE ? '没人来领' : card.note,
        go: '去安排',
      }
    default:
      return { reason: '卡住了', go: '去处理' }
  }
}

/** 工作流停下来、轮到你看（add-flows D11）；bot 在问的照任务的说法。 */
export const RUN_ASK = {
  paused: { reason: '等你定', go: '去处理' },
  your_turn: { reason: '轮到你看', go: '去看' },
} as const satisfies Record<string, WaitingAsk>

/** 对话里说的话 15 分钟没人来取（add-conversation D14）。 */
export const CHAT_ASK: WaitingAsk = { reason: '没人来取', go: '去看' }

/** 待批的建议。 */
export const SUGGESTION_ASK: WaitingAsk = { reason: '等你批准', go: '去看' }
