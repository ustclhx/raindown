import {
  canClaimTask,
  canSeeTask,
  MAX_ACTIVE_DEFAULT,
  type Principal,
  permits,
  type TaskView,
  taskAssignee,
  visibilityOfTask,
} from '@raindown/core'
import type { LedgerStore, RoundEvent } from '../ledger/store.ts'
import type { DeliveryHooks } from './hooks.ts'
import { permitRoleOf, permitTaskFrom } from './service.ts'

/**
 * 名额和待办次序（add-bot-connect D13、D16）：领下一件、叫醒、没来领没来取三处只在这里算。
 *
 * 每次都现读角色文件和账本。给角色看的（`waiting`、`held`）先按它此刻看得见的筛，再计数；要截取的由调用方
 * 拿到结果之后截。占名额的张数（`slots`）不筛：看不见的任务照样占着。
 * 看不看得见、能不能领用的就是带编号领取的那几个函数（`canSeeTask`、`canClaimTask`、`permits`）。
 * 全部同步，调用方可以在同一段同步代码里判定并写入。
 */

/**
 * 在等的一轮。次序就是列出的先后，同一种里按进入这个状态的先后：
 * - `trial` 试单主任务；
 * - `answered` 本人回答了提问；
 * - `returned` 本人退回了结果（含退回自动完成、重新指给它的，那种已回到待领，`claim_id` 为空）；
 * - `handed` 本人转给它；
 * - `assigned` 指给它、还待领；
 * - `open` 没指给谁、它有权领。
 */
export const WAITING_KINDS = [
  'trial',
  'answered',
  'returned',
  'handed',
  'assigned',
  'open',
] as const

export interface WaitingItem {
  task_id: string
  kind: (typeof WAITING_KINDS)[number]
  /** 这一轮的那条事件：最近一次入队，或带 `await_pickup` 的那条。 */
  round_seq: number
  /** 那条事件的时间。 */
  since: string
  /** 等它来取时的有效领取；待领的为空。 */
  claim_id: string | null
  /** 试单绑定的凭据；只有它能领。没绑定和不是试单的为空。 */
  credential_id: string | null
  /**
   * 这一轮等它来取，或入队时带了给它的叫醒计划。不能单独拿来决定要不要补叫：指给它时还没有通知、后来才登记的
   * 也是 false，和角色自己建的单分不开。要配合 `taskRound` 看那条事件是谁写的，并排除已经提醒过的。
   */
  planned: boolean
}

/** 角色手上在做、它此刻看得见的一张。 */
export interface HeldItem {
  task_id: string
  claimed_at: string
  /** 试单不占名额。 */
  trial: boolean
  /** 试单绑定的凭据：只有它能接手，别的连接不该看到这一张。没绑定和不是试单的为空。 */
  credential_id: string | null
}

export interface DeliveryQueue {
  /**
   * 占着几个名额、最多几个。`used` 含角色此刻看不见的任务，只用来判断有没有空位，不写给角色看；
   * 角色文件读不出时 `max` 为 null。
   */
  slots(role: string): { used: number; max: number | null }
  /** 在等这个角色的全部任务，按该给它的次序；角色文件读不出时为空。 */
  waiting(role: string): WaitingItem[]
  /**
   * 它正在做、此刻看得见的全部任务（不含等它来取的），按领走的先后，只给展示用。算不算在做与 `slots` 是同一条
   * 判断，只多筛一步可见性，所以张数可能比 `slots().used` 少；角色文件读不出时为空。
   */
  held(role: string): HeldItem[]
}

export interface DeliveryQueueOptions {
  ledger: Pick<
    LedgerStore,
    'listTasks' | 'taskRound' | 'taskObservation' | 'reviewOf' | 'latestTaskEvent'
  >
  /** 数据目录：固定的页读不读得到要看它们现在所属的项目。 */
  home: string
  /** 同步现读角色文件；没有或不合法时为 null。 */
  principal(id: string): Principal | null
  /** 接入点此刻不让领的当作没有这张（add-task-sharing-rules D8）。 */
  refuse?: DeliveryHooks['refuse']
}

function kindOf(role: string, task: TaskView, round: RoundEvent): WaitingItem['kind'] {
  if (task.contract.trial !== undefined) return 'trial'
  switch (round.type) {
    case 'task.unblocked':
      return 'answered'
    case 'task.returned':
      return 'returned'
    case 'task.handed_off':
      if (round.payload.mode === 'reassign') return 'handed'
      break
    case 'task.requeued':
      if (round.payload.reason === 'owner_return' && taskAssignee(task) === role) return 'returned'
  }
  return taskAssignee(task) === role ? 'assigned' : 'open'
}

/** 这一轮等它来取，或入队时带了给它的叫醒计划。 */
export function isPlanned(role: string, round: RoundEvent): boolean {
  const p = round.payload
  if ('await_pickup' in p && p.await_pickup !== undefined) return true
  return 'wake_plan' in p && p.wake_plan?.role === role
}

export function createDeliveryQueue(o: DeliveryQueueOptions): DeliveryQueue {
  const { ledger } = o

  /** 正在做的：进行中、由它持有、不在等它来取。试单也算在做，只是不占名额。 */
  const working = (role: string) =>
    ledger
      .listTasks({ status: 'running', mine: role, limit: -1 })
      .flatMap((task) =>
        task.claim === null || ledger.taskRound(task.id) !== null
          ? []
          : [{ task, claim: task.claim, trial: task.contract.trial !== undefined }],
      )

  return {
    slots(role) {
      const principal = o.principal(role)
      return {
        used: working(role).filter((w) => !w.trial).length,
        max: principal === null ? null : (principal.max_active ?? MAX_ACTIVE_DEFAULT),
      }
    },

    held(role) {
      const principal = o.principal(role)
      if (principal === null) return []
      return working(role)
        .filter((w) => canSeeTask(principal, visibilityOfTask(w.task)))
        .map(({ task, claim, trial }) => ({
          task_id: task.id,
          claimed_at: claim.claimed_at,
          trial,
          credential_id: task.contract.trial?.credential_id ?? null,
        }))
        .sort((a, b) => Date.parse(a.claimed_at) - Date.parse(b.claimed_at))
    },

    waiting(role) {
      const principal = o.principal(role)
      if (principal === null) return []
      const holder = { kind: 'role', role: permitRoleOf(principal) } as const
      const open = (['queued', 'running'] as const).flatMap((status) =>
        ledger.listTasks({ status, mine: role, limit: -1 }),
      )
      const items = open.flatMap((task): WaitingItem[] => {
        const round = ledger.taskRound(task.id)
        if (round === null) return []
        const claims = { active: task.claim, latest: task.claim }
        // 待领的没有截止时间，等它来取的暂停计时：判定时刻不影响结论，用这一轮的时间。
        const decision = canClaimTask(principal, visibilityOfTask(task), claims, round.ts)
        if (!decision.ok || permits(holder, permitTaskFrom(ledger, o.home, task)) !== null)
          return []
        if (o.refuse !== undefined && o.refuse(task, principal, 'claim', undefined) !== null)
          return []
        return [
          {
            task_id: task.id,
            kind: kindOf(role, task, round),
            round_seq: round.seq,
            since: round.ts,
            claim_id: task.claim?.claim_id ?? null,
            credential_id: task.contract.trial?.credential_id ?? null,
            planned: isPlanned(role, round),
          },
        ]
      })
      return items.sort(
        (a, b) =>
          WAITING_KINDS.indexOf(a.kind) - WAITING_KINDS.indexOf(b.kind) ||
          a.round_seq - b.round_seq,
      )
    },
  }
}
