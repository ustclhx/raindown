import {
  EVIDENCE_INTERRUPTED,
  LOCAL_REASON_TEXT,
  type LocalReasonCode,
} from '../sources/samples.ts'
import type { EvidenceStatus } from './observation-events.ts'

/**
 * 中枢取证状态给人看的说法（add-observations-and-triage D22；task-board-web"任务页与看板的观察标记"）。
 * 网页、命令行、出错说明共用，说法只在这里写一次。
 */

/** 对外的状态：正在查、通过、没通过、没测成。 */
export type EvidenceState = 'running' | 'pass' | 'fail' | 'unknown'

export const evidenceStateOf = (s: EvidenceStatus): EvidenceState =>
  s.outcome === 'pending' ? 'running' : s.outcome

/** 状态本身的说法（不带第几次）。 */
export function evidenceOutcomeText(s: Pick<EvidenceStatus, 'outcome' | 'code'>): string {
  switch (s.outcome) {
    case 'pending':
      return '正在查'
    case 'pass':
      return '通过'
    case 'fail':
      return '没通过'
    case 'unknown':
      if (s.code === EVIDENCE_INTERRUPTED) return '没测成（Raindown 检查中途停了）'
      if (s.code === 'source_changed') return '没测成（数据源的设置和建任务时不一样了）'
      if (s.code !== null && Object.hasOwn(LOCAL_REASON_TEXT, s.code)) {
        return `没测成（${LOCAL_REASON_TEXT[s.code as LocalReasonCode]}）`
      }
      return '没测成'
  }
}

/** "没通过（第 1 次）"。 */
export const evidenceStatusText = (s: EvidenceStatus): string =>
  `${evidenceOutcomeText(s)}（第 ${s.attempt} 次）`

/** 签收确认里记下的状态（pending、fail、unknown）的说法：命令行签收记录写"签收时中枢取证：没通过（已确认）"，网页写"签收时自动检查：没通过（已确认）"。 */
export const EVIDENCE_ACK_TEXT: Readonly<Record<'pending' | 'fail' | 'unknown', string>> = {
  pending: '正在查',
  fail: '没通过',
  unknown: '没测成',
}
