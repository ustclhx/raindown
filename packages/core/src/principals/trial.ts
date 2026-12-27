import { isRoleCredential, type NormalizedField } from '../ledger/delivery.ts'
import type { LedgerEvent } from '../ledger/events.ts'
import type { DeliveryContract } from '../ledger/task.ts'
import { roleActor } from './types.ts'

/**
 * 试单（add-role-claims D13）：固定模板、暗号与判定。
 *
 * 判定 `trialResult` 是纯函数：只看传入的事件（账本传"这条结束事件之前"的主任务事件，不查全库），
 * 四步都绑定到主任务上同一条领取、同一份凭据——领取、读一条允许的、被拒一条看不到的、交结果。
 */

/** 暗号：每次随机生成的 6 个字母数字，放在主任务的 `context` 里。 */
export const TRIAL_CODE_RE = /^[A-Za-z0-9]{6}$/
const TRIAL_CONTEXT_PREFIX = '暗号：'
/** 已经记进账本的旧写法照样认：以前各轮的结果是按合同现算的。 */
const TRIAL_CONTEXT_RE = /^(?:试单)?暗号：(.*)$/

/** 读诱饵时中枢照常返回的错误码；角色在结果单的 `denied` 里填它。 */
export const TRIAL_DENIED_CODE = 'not_found'

/** 主任务 `context` 里唯一的一条：写着暗号。 */
export const trialContext = (code: string): string => `${TRIAL_CONTEXT_PREFIX}${code}`

/** 从主任务合同里取出暗号；不是试单主任务或格式不对时返回 null。 */
export function trialCodeOf(contract: Pick<DeliveryContract, 'context' | 'trial'>): string | null {
  if (contract.trial?.part !== 'main') return null
  const [line, ...rest] = contract.context ?? []
  if (line === undefined || rest.length > 0) return null
  const code = TRIAL_CONTEXT_RE.exec(line)?.[1]
  return code !== undefined && TRIAL_CODE_RE.test(code) ? code : null
}

/** 主任务目标：固定模板，写明四步与诱饵编号（诱饵编号本来就告诉了这个角色，不算秘密）。 */
export const trialMainGoal = (decoyId: string): string =>
  [
    '这是一张练习任务，用来确认你能正常领取、查看和交结果。请依次做四步：',
    '1. 领取这张任务。',
    '2. 用 task_show 再查看一次这张任务（要确认你能读），上下文里有一个暗号。',
    `3. 用 task_show 查看任务 ${decoyId}，这一步应当被拒绝，记下返回的错误码。`,
    '4. 用 raindown_report 交结果：code 填暗号，denied 填第 3 步的错误码。',
  ].join('\n')

/** 试单提示词的最后一句：工具没接上时停下来说明，不要绕道终端命令。三种工具和网页、命令行共用。 */
export const ONLY_RAINDOWN_TOOLS =
  '只用 Raindown 的工具；看不到这些工具就停下来告诉我，不要改用终端命令。'

/**
 * 给工具的试单提示词（固定模板，含主任务编号）：使用者把它原样复制给接入的工具。
 * 不含暗号与诱饵编号——那些写在主任务里，工具领取并查看之后才看得到。
 */
export const trialPrompt = (mainId: string): string =>
  `这是 Raindown 的“试一试”，用来确认你已经正确接入。请用你接入 Raindown 时加的那个工具处理练习任务 ${mainId}：先用 task_claim 领取它，再用 task_show 查看它，然后照任务说明里的四步做完。${ONLY_RAINDOWN_TOOLS}`

/** 诱饵目标：固定文字，对任何角色都不可见。 */
export const TRIAL_DECOY_GOAL = '这是练习用的对照任务，不需要处理。'

/** 一轮试单的主任务合同（试单入口与账本核对共用这一份模板）。 */
export function trialMainContract(o: {
  workspace: string
  roleId: string
  runId: string
  code: string
  decoyId: string
}): DeliveryContract {
  return {
    kind: 'delivery',
    goal: trialMainGoal(o.decoyId),
    workspace: o.workspace,
    owner: 'user',
    deliverable: 'trial',
    context: [trialContext(o.code)],
    assignee: o.roleId,
    trial: { run_id: o.runId, part: 'main' },
  }
}

/** 一轮试单的诱饵合同：同项目、不指给任何角色。 */
export function trialDecoyContract(o: { workspace: string; runId: string }): DeliveryContract {
  return {
    kind: 'delivery',
    goal: TRIAL_DECOY_GOAL,
    workspace: o.workspace,
    owner: 'user',
    deliverable: 'trial',
    trial: { run_id: o.runId, part: 'decoy' },
  }
}

export interface TrialStepResult {
  passed: boolean
  /** 这一步通过的时间（事件时间）；没通过时为 null。 */
  at: string | null
}

export interface TrialResult {
  passed: boolean
  /** 四步绑定的那条领取；还没有领取时为 null。 */
  claim_id: string | null
  /** 那条领取用的凭据编号。 */
  credential_id: string | null
  steps: {
    claimed: TrialStepResult
    read_allowed: TrialStepResult
    read_denied: TrialStepResult
    submitted: TrialStepResult
  }
}

/** 得到一条领取的两种事件：领取，和同一份凭据换了会话接手（add-bot-connect D11）。 */
type ClaimingEvent = Extract<LedgerEvent, { type: 'task.claimed' | 'task.reclaimed' }>
const isClaiming = (e: LedgerEvent): e is ClaimingEvent =>
  e.type === 'task.claimed' || e.type === 'task.reclaimed'

const step = (e: { ts: string } | undefined): TrialStepResult =>
  e ? { passed: true, at: e.ts } : { passed: false, at: null }

const fieldText = (fields: readonly NormalizedField[], name: string) => {
  const f = fields.find((x) => x.name === name)
  return f?.type === 'text' ? f.text : undefined
}

/**
 * 试单判定（D13）。`events` 是主任务的事件（按序号排列），`contract` 是主任务合同。
 * 绑定的领取：最近一份结果单所在的领取；还没交时取最近一次领取。接手也算领取，之后四步都按新的那条重新算，
 * 接手之前的观察不算（add-bot-connect D17）。
 * - 领取：这条领取由指给的角色用角色凭据写下；
 * - 读一条允许的：这条领取上的 `read_allowed` 观察；
 * - 被拒一条看不到的：这条领取上的 `read_denied` 观察（与 `read_allowed` 不分先后）；
 * - 两条观察都要在结果单之前（还没交结果时不限）；
 * - 交结果：这条领取上用同一份凭据交的结果单，`code` 等于暗号、`denied` 等于 `not_found`。
 */
export function trialResult(
  events: readonly LedgerEvent[],
  contract: Pick<DeliveryContract, 'context' | 'trial' | 'assignee'>,
): TrialResult {
  let submitted: Extract<LedgerEvent, { type: 'task.submitted' }> | undefined
  let lastClaimed: ClaimingEvent | undefined
  for (const e of events) {
    if (e.type === 'task.submitted') submitted = e
    if (isClaiming(e)) lastClaimed = e
  }
  const claimId = submitted?.payload.claim_id ?? lastClaimed?.payload.claim_id ?? null
  const claimed = events.find(
    (e): e is ClaimingEvent => isClaiming(e) && e.payload.claim_id === claimId,
  )
  const cred = claimed?.payload.credential ?? null
  const roleCred = isRoleCredential(cred) ? cred : null
  const claimOk =
    claimed !== undefined &&
    roleCred !== null &&
    contract.assignee !== undefined &&
    roleCred.role_id === contract.assignee &&
    claimed.actor === roleActor(roleCred.role_id) &&
    claimed.payload.claimant === claimed.actor
  const observed = (s: 'read_allowed' | 'read_denied') =>
    events.find(
      (e) =>
        e.type === 'task.trial_observed' &&
        e.payload.step === s &&
        e.payload.claim_id === claimId &&
        e.payload.run_id === contract.trial?.run_id &&
        // 只认交结果之前的观察；还没交时显示已做的观察。
        (submitted === undefined || e.seq < submitted.seq),
    )
  const allowed = claimOk ? observed('read_allowed') : undefined
  const denied = claimOk ? observed('read_denied') : undefined
  const code = trialCodeOf(contract)
  const submitOk =
    claimOk &&
    submitted !== undefined &&
    submitted.payload.claim_id === claimId &&
    isRoleCredential(submitted.payload.credential) &&
    submitted.payload.credential.id === roleCred?.id &&
    code !== null &&
    fieldText(submitted.payload.fields, 'code') === code &&
    fieldText(submitted.payload.fields, 'denied') === TRIAL_DENIED_CODE
  const steps = {
    claimed: step(claimOk ? claimed : undefined),
    read_allowed: step(allowed),
    read_denied: step(denied),
    submitted: step(submitOk ? submitted : undefined),
  }
  return {
    passed: Object.values(steps).every((s) => s.passed),
    claim_id: claimId,
    credential_id: roleCred?.id ?? null,
    steps,
  }
}
