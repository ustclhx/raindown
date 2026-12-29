import {
  type BriefExtra,
  type Caller,
  type ClaimView,
  type NormalizedField,
  ok,
  type Principal,
  type ProtocolErrorCode,
  type Result,
  type TaskView,
} from '@raindown/core'
import type { EventInput } from '../ledger/store.ts'

/**
 * 领取、能不能经手、说明、结算四处给对话和工作流留的口子（add-task-sharing-rules D8）。
 * 各由一路实现，在 `server/run.ts` 里用 `joinDeliveryHooks` 装上；一个都没装时四处都当没有。
 */

export type RoleCaller = Extract<Caller, { kind: 'role' }>

/** 指派、领取、上报。排队和通知选单时按 `claim` 问。 */
export type HookAct = 'assign' | 'claim' | 'report'

/** 不行的错误码和给人看的原因。 */
export interface HookRefusal {
  code: ProtocolErrorCode
  message: string
}

export interface DeliveryHooks {
  /**
   * 不带编号领取时，在试单之后、普通任务之前问一次。同步：只读账本、写领取。返回 null 就照常给任务。
   * 领到的内容由各自的路由异步备好、再核一次权限后返回；`claim_id` 是这一次领取的编号，一路带到返回，
   * 中间被另一份会话接手了就认得出来。`at` 是请求到达的时刻，由路由最早那一处截取，只用来判断到没到期。
   */
  beforeTasks(caller: RoleCaller, at: number): Result<{ turn_id: string; claim_id: string }> | null
  /**
   * 这个角色此刻能不能对这张任务做这件事，和 `permits` 在同一处问；能就返回 null。
   * 新领还是接着做由 `task.claim` 看：别处转给它、还没来取过的，领取上没有凭据。
   * 排队时被挡住的当作此刻没有这张。`at` 是请求到达的时刻，只用来判断领取到没到期；不是请求来的写 undefined，
   * 就是此刻。不能省：转手时漏传，类型检查就报错。
   */
  refuse(task: TaskView, role: Principal, act: HookAct, at: number | undefined): HookRefusal | null
  /**
   * 角色来领之前先异步核好的：带编号的是那一张，领下一件的 `task` 是 null。核出来不能领就返回原因；领不领得到仍由
   * 后面的同步段定。
   */
  prepareClaim?(role: Principal, task: TaskView | null): Promise<Result<unknown>>
  /**
   * 领到任务和之后重读说明时，往里加的一段；没有就返回 null，一个字符也不多。同步，只读账本和已存的正文。
   * `room` 是目标、上下文和约定都放好以后，整包还剩多少字节：返回的对象按紧凑 JSON 算，先缩能缩的
   * （摘要、字段内容），缩到不超过它。必填的（使用者的话、各份编号、缺谁和原因）缩完仍放不下时照样全给，
   * 说明那边再缩目标和约定，给它腾地方。
   */
  briefExtra(task: TaskView, claim: ClaimView, room: number): BriefExtra | null
  /** 交结果或报失败之前先异步读好角色文件；返回的函数在同步段里算同一批还要写什么。没有要写的返回 null。 */
  prepareSettle(task: TaskView): Promise<SettleFn | null>
}

/**
 * 自己从账本读此刻的事实，加上这次还没写下的结果，算出跟在它后面的事件；都以 `hub` 的身份写。
 * 调用之后紧接着写入，中间没有等待。返回失败时这次上报整批不写，原因交给 bot。
 */
export type SettleFn = (outcome: SettleOutcome, at: number) => Result<EventInput[]>

/** 这次上报的结果；`external` 是它带不带外部标记。 */
export type SettleOutcome =
  | {
      kind: 'done'
      submission: {
        submission_id: string
        summary: string
        fields: NormalizedField[]
        /** 登记的和它自报的模型；没有就不写。 */
        model?: { registered?: string; reported?: string }
        external: boolean
      }
    }
  | { kind: 'failed'; reason: string; external: boolean }

const firstOf = <T, R>(items: readonly T[], ask: (item: T) => R | null): R | null => {
  for (const item of items) {
    const got = ask(item)
    if (got !== null) return got
  }
  return null
}

/** 几路要等对话建好才装得上，先用的几处现取；问的话原样转过去。 */
export const lateRefuse =
  (hooks: () => DeliveryHooks | undefined): DeliveryHooks['refuse'] =>
  (...asked) =>
    hooks()?.refuse(...asked) ?? null

/** 几路装在一起：逐个问，第一个有结果的算。不给参数就是空的接入点。 */
export function joinDeliveryHooks(...parts: readonly DeliveryHooks[]): DeliveryHooks {
  return {
    beforeTasks: (caller, at) => firstOf(parts, (p) => p.beforeTasks(caller, at)),
    refuse: (task, role, act, at) => firstOf(parts, (p) => p.refuse(task, role, act, at)),
    async prepareClaim(role, task) {
      for (const p of parts) {
        const made = await p.prepareClaim?.(role, task)
        if (made?.ok === false) return made
      }
      return ok(null)
    },
    briefExtra: (task, claim, room) => firstOf(parts, (p) => p.briefExtra(task, claim, room)),
    async prepareSettle(task) {
      for (const p of parts) {
        const settle = await p.prepareSettle(task)
        if (settle !== null) return settle
      }
      return null
    },
  }
}
