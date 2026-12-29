import {
  type Caller,
  type ClaimTaskData,
  canSeeTask,
  chatClaimData,
  chatClaimRequest,
  claimTaskData,
  createTaskData,
  decideTaskData,
  ENDPOINTS,
  fail,
  handoffTaskData,
  isTurnId,
  ok,
  type RoleClaimData,
  roleClaimData,
  roleCreateTaskData,
  taskEvidenceRecheckData,
  taskEvidenceRecheckRequest,
  taskNotFound,
} from '@raindown/core'
import { type Context, Hono } from 'hono'
import type { ChatService } from '../chat/types.ts'
import type { CatalogueReader } from '../ledger/catalogue-brief.ts'
import type { SampleAccess } from '../ledger/observation-brief.ts'
import { endpointGuard, exitTaskResult, jsonBody, respond } from '../ledger/routes.ts'
import type { LedgerStore } from '../ledger/store.ts'
import { roleBriefOf } from '../ledger/tasks.ts'
import { callerFrom, confirmRoleRead, currentCaller, sameReadScope } from '../principals/caller.ts'
import type { EvidenceService } from './evidence.ts'
import type { DeliveryHooks } from './hooks.ts'
import { type DeliveryService, roleCreatedTask } from './service.ts'

/**
 * 交付任务的路由（add-delivery-tasks D13；add-role-claims D5、D9、D11）：建任务、领取、签收、退回、换手。
 * 交结果单、提问、卡住与失败走共用的上报路由（`worker-report/routes.ts`）。
 * 认证由主应用负责；`ENDPOINTS` 上带 `userOnly` 的接口在读取请求体之前统一按身份拒绝。
 *
 * 角色的请求：读请求体之前先判可见（看不到与不存在同一个出口，D6）；这只是挡在门口，写入许可由交付服务
 * 读完请求体之后按可信的 `Caller` 和最新账本再裁决一次。
 */

/** 说明放不下，是因为另加的那一段（`layoutTaskBrief`）。 */
const extraTooLarge = (details: unknown): boolean =>
  typeof details === 'object' && details !== null && 'extra' in details

/** 未经主应用认证（单独挂载的测试）时记为非本人。 */
const callerOf = (c: Context) => {
  const auth = c.get('auth')
  const actor = c.get('actor') ?? 'unknown'
  return auth ? callerFrom(auth, actor) : { kind: 'other' as const, actor }
}

export function createDeliveryRoutes(
  delivery: DeliveryService,
  ledger: Pick<
    LedgerStore,
    | 'roleTaskLookup'
    | 'taskEvents'
    | 'taskObservations'
    | 'taskObservation'
    | 'taskObservationCount'
    | 'pendingSubmission'
    | 'submissionSettlement'
    | 'getTask'
    | 'roleExperienceRows'
  >,
  /**
   * `evidence`：取证（第 3 节）；`samples`：任务说明"观察"一节读采样与判查询权（D14），不给时采样只有编号，
   * 与任务服务用同一个；`catalogue`：任务说明"知识目录"一节的条目，也与任务服务用同一个。
   */
  o: {
    /** 数据目录，与任务服务用同一个。 */
    home: string
    evidence?: Pick<EvidenceService, 'recheck'>
    samples?: SampleAccess
    catalogue?: CatalogueReader
    /** 说明里另加的一段（add-task-sharing-rules D8），也与任务服务用同一个。 */
    briefExtra?: DeliveryHooks['briefExtra']
    /** 对话（add-conversation D2）：领到一轮时组包，带轮次编号的领取交给它。必须写明：null 是没有对话。 */
    chat: Pick<ChatService, 'pack' | 'claim'> | null
  },
): Hono {
  const app = new Hono()

  app.post(
    ENDPOINTS['delivery-tasks-create'].path,
    endpointGuard('delivery-tasks-create'),
    async (c) => {
      const auth = c.get('auth')
      // 角色要开了建任务的能力（D6、D9），在读请求体之前判定；读完之后服务按 Caller 再核一次。
      if (auth?.kind === 'role' && !auth.principal.can.includes('task_create')) {
        return respond(
          c,
          fail('failure', 'forbidden', '这个角色没有开建任务的能力'),
          createTaskData,
        )
      }
      const body = await jsonBody(c, false)
      if (!body.ok)
        return respond(c, body, auth?.kind === 'role' ? roleCreateTaskData : createTaskData)
      // 读完请求体之后重新认一次角色：能力、项目按此刻的角色文件。
      const fresh = await currentCaller(c)
      if (!fresh.ok) {
        return respond(c, fresh, auth?.kind === 'role' ? roleCreateTaskData : createTaskData)
      }
      const caller = fresh.data
      const r = await delivery.createTask(body.data, {
        caller,
        ...(caller.kind === 'role' ? { recheck: () => confirmRoleRead(c, caller.principal) } : {}),
      })
      const status = r.ok && r.data.created ? 201 : 200
      // 角色看到的任务不含授权依据，幂等键是它给的原键（D6、D9）。
      if (caller.kind === 'role') {
        if (!r.ok) return respond(c, r, roleCreateTaskData, status)
        // 替使用者交代给别的角色的，后来怎样了不归它看；是不是同一个请求，服务已经比过。
        if (!('task' in r.data)) return respond(c, ok(r.data), roleCreateTaskData, status)
        const { task, created } = r.data
        return respond(
          c,
          ok({ task: roleCreatedTask(task, caller.principal.id), created }),
          roleCreateTaskData,
          status,
        )
      }
      if (!r.ok || !('task' in r.data)) return respond(c, r, createTaskData, status)
      return respond(c, exitTaskResult(c, ledger, ok(r.data)), createTaskData, status)
    },
  )

  /**
   * 角色领到了一张：按最新快照生成任务说明（add-role-claims D8），带编号、不带编号同一种返回。
   * 说明生成失败时领取照样有效：如实告诉调用方是哪一张、怎么读，不当成没领到。
   */
  async function claimedReply(
    c: Context,
    caller: Extract<Caller, { kind: 'role' }>,
    { task, claim }: ClaimTaskData,
  ) {
    let shownTo: string | undefined
    let brief = await roleBriefOf(ledger, caller.principal, task, {
      ...o,
      onExtra: (claimId) => {
        shownTo = claimId
      },
    })
    // 生成说明要现读文件，读完按此刻的身份再核一次（说明没生成出来也核）：凭据没了、任务不再看得到或做得了，
    // 直接返回那个错误，不带任务、领取编号和数量。之后到返回没有等待。
    const fresh = await currentCaller(c)
    if (!fresh.ok) return respond(c, fresh, roleClaimData)
    const kept = delivery.mayKeep(fresh.data, task.id, shownTo)
    if (!kept.ok) return respond(c, kept, roleClaimData)
    const now = kept.data
    // 任务还归它，只是读的范围变了：按旧权限取到的说明不给出。
    if (now.kind !== 'role' || !sameReadScope(now.principal, caller.principal)) {
      brief = fail('failure', 'role_unavailable', '读取期间角色权限变了，请重新读取')
    }
    const base = {
      kind: 'task' as const,
      claim: {
        claim_id: claim.claim_id,
        claimant: claim.claimant,
        mine: true,
        due_at: claim.due_at,
      },
      remaining: delivery.remaining(now),
    }
    let data: RoleClaimData
    if (brief.ok) {
      const { claim: _inOuterClaim, ...rest } = brief.data
      data = { ...base, brief: rest }
    } else {
      data = {
        ...base,
        brief: null,
        task_id: task.id,
        brief_error: `领取已生效（领取编号 ${claim.claim_id}），但任务说明没生成出来（${brief.error.code}）。不要重新领取；${
          extraTooLarge(brief.error.details)
            ? '使用者的话或各份的情况太长，放不下，在合同里也读不到。请停手，告诉使用者这张任务写得太长'
            : '请用 task_show 加 section=contract 读目标与约定'
        }`,
      }
    }
    return respond(c, ok(data), roleClaimData)
  }

  // 领下一件（add-bot-connect D13）：只给角色。选哪一张、名额够不够都在交付服务里定。
  app.post(ENDPOINTS['tasks-claim-next'].path, endpointGuard('tasks-claim-next'), async (c) => {
    if (c.get('auth')?.kind !== 'role') {
      return respond(c, fail('failure', 'forbidden', '领下一件只给角色凭据'), roleClaimData)
    }
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, roleClaimData)
    const ready = await delivery.prepareClaim(callerOf(c))
    if (!ready.ok) return respond(c, ready, roleClaimData)
    // 读完请求体之后重新认一次角色：项目、名额按此刻的角色文件，凭据此刻仍要有效。
    const fresh = await currentCaller(c)
    if (!fresh.ok) return respond(c, fresh, roleClaimData)
    const caller = fresh.data
    const r = delivery.claimNext(body.data, { caller, at: c.get('arrivedAt') })
    if (!r.ok) return respond(c, r, roleClaimData)
    if (r.data.kind === 'none') return respond(c, ok(r.data), roleClaimData)
    if (r.data.kind === 'turn' && caller.kind === 'role' && o.chat !== null) {
      const { kind: _kind, ...turn } = r.data
      const asked = chatClaimRequest.safeParse(body.data ?? {}).data
      // 组包里等过的，它自己在返回前再核一次；之后到返回没有等待。
      return respond(c, await o.chat.pack(caller, { ...turn, ...asked }), chatClaimData)
    }
    if (r.data.kind === 'turn' || caller.kind !== 'role') {
      // 接入点给出了一轮，却没装对话：如实报错，不当成领到了任务。
      return respond(c, fail('failure', 'internal_error', '对话还不能从这里领'), roleClaimData)
    }
    return claimedReply(c, caller, r.data)
  })

  /** 带轮次编号再领是接手（add-conversation D2）。编号对不对、是不是它的，都由对话那边同一句说。 */
  async function claimTurn(c: Context, chat: Pick<ChatService, 'claim'>, id: string) {
    const body = await jsonBody(c, true)
    if (!body.ok) return respond(c, body, chatClaimData)
    const parsed = chatClaimRequest.safeParse(body.data ?? {})
    if (!parsed.success)
      return respond(c, fail('usage', 'invalid_arguments', '领取一轮对话只收 seen'), chatClaimData)
    // 读完请求体之后重新认一次角色。
    const fresh = await currentCaller(c)
    if (!fresh.ok) return respond(c, fresh, chatClaimData)
    if (fresh.data.kind !== 'role') return respond(c, taskNotFound(id), chatClaimData)
    return respond(
      c,
      await chat.claim(fresh.data, { turn_id: id, at: c.get('arrivedAt'), ...parsed.data }),
      chatClaimData,
    )
  }

  app.post(ENDPOINTS['tasks-claim'].path, endpointGuard('tasks-claim'), async (c) => {
    const auth = c.get('auth')
    const id = c.req.param('id')
    // 轮次编号在查任务之前分走，不然先得到"没有任务"。
    if (auth?.kind === 'role' && o.chat !== null && isTurnId(id)) return claimTurn(c, o.chat, id)
    // 角色：认身份后先一次取出判定信息、判可见，再解析请求体；看不到与不存在走同一个出口（D6）。
    if (auth?.kind === 'role') {
      const found = ledger.roleTaskLookup(id)
      if (!found || !canSeeTask(auth.principal, found.task)) {
        return respond(c, taskNotFound(id), roleClaimData)
      }
    }
    const body = await jsonBody(c, true)
    if (auth?.kind !== 'role') {
      if (!body.ok) return respond(c, body, claimTaskData)
      return respond(
        c,
        exitTaskResult(c, ledger, delivery.claimTask(id, body.data, { caller: callerOf(c) })),
        claimTaskData,
      )
    }
    if (!body.ok) return respond(c, body, roleClaimData)
    const ready = await delivery.prepareClaim(callerOf(c), id)
    if (!ready.ok) return respond(c, ready, roleClaimData)
    // 读完请求体之后重新认一次角色：项目、领取时长按此刻的角色文件，凭据此刻仍要有效。
    const fresh = await currentCaller(c)
    if (!fresh.ok) return respond(c, fresh, roleClaimData)
    const caller = fresh.data
    if (caller.kind !== 'role') return respond(c, taskNotFound(id), roleClaimData)
    const r = delivery.claimTask(id, body.data, { caller, at: c.get('arrivedAt') })
    if (!r.ok) return respond(c, r, roleClaimData)
    return claimedReply(c, caller, r.data)
  })

  app.post(ENDPOINTS['tasks-accept'].path, endpointGuard('tasks-accept'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, decideTaskData)
    return respond(
      c,
      delivery.acceptTask(c.req.param('id'), body.data, { caller: callerOf(c) }),
      decideTaskData,
    )
  })

  // 中枢取证"再查一次"（add-observations-and-triage D22）：本人专用；按 D22 先写开始再发请求。
  const evidence = o.evidence
  if (evidence) {
    app.post(
      ENDPOINTS['task-evidence-recheck'].path,
      endpointGuard('task-evidence-recheck'),
      async (c) => {
        const body = await jsonBody(c, true)
        if (!body.ok) return respond(c, body, taskEvidenceRecheckData)
        const parsed = taskEvidenceRecheckRequest.safeParse(body.data ?? {})
        if (!parsed.success) {
          return respond(
            c,
            fail('usage', 'invalid_arguments', '再查一次不需要请求内容'),
            taskEvidenceRecheckData,
          )
        }
        return respond(
          c,
          await evidence.recheck(c.req.param('id'), callerOf(c)),
          taskEvidenceRecheckData,
        )
      },
    )
  }

  app.post(ENDPOINTS['tasks-return'].path, endpointGuard('tasks-return'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, decideTaskData)
    return respond(
      c,
      await delivery.returnTask(c.req.param('id'), body.data, { caller: callerOf(c) }),
      decideTaskData,
    )
  })

  // 换手只给本人（D11）：在读取请求体之前按身份拒绝，不产生任何事件。
  app.post(ENDPOINTS['tasks-handoff'].path, endpointGuard('tasks-handoff'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, handoffTaskData)
    return respond(
      c,
      await delivery.handoff(c.req.param('id'), body.data, { caller: callerOf(c) }),
      handoffTaskData,
    )
  })

  return app
}
