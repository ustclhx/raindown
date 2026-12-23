import { type BlockedReason, parseRoleActor, type TaskAttemptEndReason } from '@raindown/core'

/**
 * 提醒与任务页共用的说法：账本里的状态、原因、工具标识都是给程序用的英文值，写进标题和正文前
 * 一律先在这里换成中文。`test/reminder-words-guard.test.ts` 守着：生成提醒的文件里不许把这些字段直接拼进文字。
 */

/** 任务为什么停下来（标题、标签、经过共用）。 */
export const BLOCKED_LABEL: Readonly<Record<BlockedReason, string>> = {
  awaiting_approval: '等待授权',
  question: '提问',
  no_progress: '没有进展',
  crashed: '工具崩溃',
  workdir_missing: '工作文件夹不见了',
  node_lost: '电脑掉线',
  other: '卡住',
  claim_expired: '领取到期',
}

/** 一次执行是怎么结束的；没有记录的不猜。 */
export const ATTEMPT_END_LABEL: Readonly<Record<TaskAttemptEndReason | 'unknown', string>> = {
  done: '做完了',
  failed: '没做成',
  cancelled: '被取消',
  blocked: '停下来等处理',
  lease_expired: '电脑掉线',
  node_lost: '电脑掉线',
  retry: '被重试中断',
  unknown: '没有留下记录',
}

/** 跑任务的工具名；不认识的照旧显示标识。 */
const TOOL_NAME: Readonly<Record<string, string>> = {
  'codex-orca': 'Codex',
  'codex-exec': 'Codex',
  'claude-sdk': 'Claude',
  fake: '演示用的假工具',
}
export const toolName = (executor: string): string => TOOL_NAME[executor] ?? executor

/** 是谁做的：本人写"你"，角色写名字，其余照旧显示身份。 */
export function actorName(actor: string, roleName: (id: string) => string | null): string {
  if (actor === 'user') return '你'
  const role = parseRoleActor(actor)
  return role === null ? actor : `角色「${roleName(role) ?? role}」`
}

const pad2 = (n: number) => String(n).padStart(2, '0')
/** 中枢所在时区的"年-月-日 时:分"，给人看的时间。 */
export function localMinute(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}
