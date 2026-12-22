import { DECISION_DIR } from '../ledger/events.ts'
import { renderEntry } from './api.ts'

/**
 * 主管提案接受时写的决策条目（add-reviewed-knowledge design D14；task-proposal "接受时记录决策"）：
 * 内部知识 `internal/decisions/<日期>-<提案标识>.md`，`type: decision`、`status: approved`，以 user 身份写入。
 * 新格式没有回看日期：旧的衡量指标与回看日期写进正文，回看扫描因此不会再对它产生 `decision.review_due`。
 */

/** 决策条目路径的上限（相对 brain/，含扩展名）。 */
export const DECISION_PATH_MAX = 64
/** 提案标识在文件名里最多保留几位：`internal/decisions/` + 日期 + `-` + 标识 + `.md` 不超过 64。 */
const TAG_MAX = DECISION_PATH_MAX - DECISION_DIR.length - 'YYYY-MM-DD-'.length - '.md'.length

/**
 * 决策条目的路径（相对 brain/）：`internal/decisions/<日期>-<提案标识>.md`。不带标题，保证不超过 64 字符；
 * 提案标识去掉 `tp-`、只留小写字母与数字（中枢生成的是 12 位十六进制）。
 */
export function decisionPathFor(date: string, proposalId: string): string {
  const tag =
    proposalId
      .replace(/^tp-/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .slice(0, TAG_MAX) || 'x'
  return `${DECISION_DIR}${date}-${tag}.md`
}

export interface DecisionDraft {
  title: string
  expected_outcome: string
  metric: string
  review_date: string
  workspace: string
  /** 接受当天（YYYY-MM-DD）。 */
  decided_on: string
  /** 据此建的任务 id（写入 sources）。 */
  task_id: string
  /** 任务目标与提案理由（写入正文）。 */
  goal: string
  reason?: string
}

const oneLine = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** 决策条目的完整内容（新格式，`status: approved`）。 */
export function renderDecision(d: DecisionDraft): string {
  const body = [
    '',
    '## 预期效果',
    '',
    d.expected_outcome,
    '',
    '## 衡量指标',
    '',
    d.metric,
    '',
    '## 原定回看日期',
    '',
    d.review_date,
    '',
    '## 任务',
    '',
    `任务 ${d.task_id}：`,
    '',
    d.goal,
    ...(d.reason ? ['', '## 理由', '', d.reason] : []),
    '',
  ].join('\n')
  return renderEntry(
    {
      type: 'decision',
      title: d.title,
      summary: oneLine(d.expected_outcome, 200),
      workspace: d.workspace,
      sources: [`task:${d.task_id}`],
      verified_on: null,
      status: 'approved',
      expected_outcome: d.expected_outcome,
      decided_on: d.decided_on,
    },
    body,
  )
}
