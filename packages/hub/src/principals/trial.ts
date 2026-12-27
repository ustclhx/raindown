import { randomBytes, randomInt } from 'node:crypto'
import {
  type DeliveryContract,
  fail,
  hubTokenId,
  isTerminalStatus,
  type LedgerEvent,
  loadPrincipal,
  ok,
  type Principal,
  planWake,
  type Result,
  type RoleTaskLookup,
  redactSecrets,
  type ShowRoleTrialData,
  type StartRoleTrialData,
  type TaskView,
  TRIAL_DELIVERABLE,
  type TrialWakeView,
  trialDecoyContract,
  trialMainContract,
  trialPrompt,
  trialResult,
  trialRunId,
  type WakeConfig,
  type WakePlan,
  type WakeRecentRecord,
  wakePlanOf,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { generateTaskId } from '../ledger/tasks.ts'
import type { HubLogger } from '../server/maintenance.ts'
import type { HubTokenStore } from '../server/tokens.ts'
import type { WakeSender } from '../wake/sender.ts'

/**
 * 试单（add-role-claims D13）：跑试单、看结果、删除角色时结束试单，以及读任务时记下的两步观察。
 *
 * - 试单只经这里成对创建：同一批里先把这个角色上一轮还没结束的试单按"取代"结束，再建新的主任务与诱饵。
 *   普通建任务的请求模式里没有 `trial`，带它按未知字段拒绝。
 * - 新开、重跑与删除同一角色串行：都排在登记表的那一条写入队列里（`tokens.exclusive`）。
 * - 观察只在当前持有主任务有效领取的那份凭据读的时候记；识别诱饵只用 `roleTaskLookup` 那一次查询。
 */

export type TrialLedger = Pick<
  LedgerStore,
  'append' | 'appendMany' | 'getTask' | 'trialRun' | 'roleOpenTrialRuns' | 'taskEvents'
>

export interface TrialServiceDeps {
  home: string
  tokens: Pick<HubTokenStore, 'exclusive' | 'list' | 'active' | 'loginIssued'>
  ledger: TrialLedger
  /** 读角色文件；缺省现读 `config/principals/<标识>.yaml`。 */
  principals?: (id: string) => Promise<Result<Principal>>
  now?: () => number
  newRunId?: () => string
  newCode?: () => string
  newTaskId?: (nowMs: number) => string
  /** 叫醒发送器的最近记录（试单结果里的叫醒观察，add-bot-access D16）；不提供时当作没有记录。 */
  wakes?: Pick<WakeSender, 'recentWithSettings'>
}

/**
 * 一轮还没结束的试单能不能接着做（只读，不写账本）：四步要同一份凭据走完，绑定的（没绑定就是领取时的）那份凭据已撤销、
 * 主任务的项目已不在角色范围里、或角色文件读不出来时，这一轮接不下去，只能重跑。
 */
export type TrialContinuation =
  | { continuable: true }
  | {
      continuable: false
      reason: 'finished' | 'credential_revoked' | 'workspace_removed' | 'role_unavailable'
    }

export interface TrialService {
  /**
   * 开一轮试单。给了 `credentialId` 就只有那份凭据做得了（add-bot-connect D17），它须是登录签发、属于这个角色、
   * 此刻还有效的；写法不对是 `invalid_arguments`，其余不合格的都是 `not_found`，什么都不写。
   */
  start(roleId: string, credentialId?: string): Promise<Result<StartRoleTrialData>>
  /**
   * 登录后端用：已经在写入队列里、那份凭据还没登记时先把绑定它的试单建好（D7 第 2 步）。
   * 凭据合不合格由调用方保证。
   */
  startBound(roleId: string, credentialId: string): Promise<Result<StartRoleTrialData>>
  show(roleId: string, runId: string): Promise<Result<ShowRoleTrialData>>
  continuation(roleId: string, runId: string): Promise<Result<TrialContinuation>>
}

/** 试单编号：`tr-` 加 12 位十六进制。 */
export const generateTrialRunId = () => `tr-${randomBytes(6).toString('hex')}`
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
/** 暗号：每次随机生成的 6 个字母数字。 */
export const generateTrialCode = () =>
  Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')

const finishDraft = (task: TaskView, part: 'main' | 'decoy', runId: string): EventInput => ({
  type: 'task.trial_finished',
  task_id: task.id,
  workspace: task.workspace,
  payload: { run_id: runId, part, passed: false, reason: 'superseded' },
})

/**
 * 按取代规则结束这个角色还没结束的试单（D13）：每一轮先主任务、后诱饵；主任务已在终态（含报了失败的
 * `failed`）就不再写，保持原状态。返回要写的事件与涉及的任务编号。
 */
export function supersedeDrafts(
  ledger: Pick<TrialLedger, 'trialRun' | 'roleOpenTrialRuns'>,
  roleId: string,
): { drafts: EventInput[]; tasks: string[] } {
  const drafts: EventInput[] = []
  const tasks: string[] = []
  for (const runId of ledger.roleOpenTrialRuns(roleId)) {
    const { main, decoy } = ledger.trialRun(runId)
    for (const [task, part] of [
      [main, 'main'],
      [decoy, 'decoy'],
    ] as const) {
      if (!task || isTerminalStatus(task.status)) continue
      drafts.push(finishDraft(task, part, runId))
      tasks.push(task.id)
    }
  }
  return { drafts, tasks }
}

/**
 * 删除角色时结束它没结束的试单：一笔账本事务。没有要结束的就不写。
 * 查询或写入抛出的存储异常也转成失败结果，让删除服务按"凭据已撤销、角色文件还在、请重试"的分支说明。
 */
export function closeRoleTrials(
  ledger: Pick<TrialLedger, 'appendMany' | 'trialRun' | 'roleOpenTrialRuns'>,
  roleId: string,
): Result<{ closed: string[] }> {
  try {
    const { drafts, tasks } = supersedeDrafts(ledger, roleId)
    if (drafts.length === 0) return ok({ closed: [] })
    const written = ledger.appendMany(drafts, { actor: 'hub', actors: drafts.map(() => 'hub') })
    return written.ok ? ok({ closed: tasks }) : written
  } catch {
    return fail('failure', 'internal_error', '没能结束角色的练习任务，请重试删除')
  }
}

/**
 * 记一条试单观察（D13）。只隔离这一步：写入返回失败或抛异常都不改变这次读取原有的响应
 * （主任务照常 200，诱饵照常与不存在相同的 404）。观察没记成这一步就不算通过，下次符合条件时还能补记。
 * 异常只写一条固定文字的内部告警（带任务编号），底层错误不进响应。
 */
function recordObservation(
  taskId: string,
  write: () => unknown,
  logger?: Pick<HubLogger, 'warn'>,
): void {
  try {
    write()
  } catch {
    logger?.warn('练习任务的观察没能记下（账本写入出错），这次读取照常返回', { task_id: taskId })
  }
}

/**
 * 读主任务成功时记"读一条允许的"（D13；任务说明、合同、历史都算）：只在请求用的凭据就是主任务当前有效领取的
 * 那份凭据、这条领取还没记过这一步时写。调用方已判过这张任务对这个角色看得到、读取成功。
 */
export function observeMainRead(
  ledger: Pick<TrialLedger, 'append' | 'getTask' | 'taskEvents'> & Pick<LedgerStore, 'activeClaim'>,
  task: { id: string; workspace: string; trial_run: string | null; trial_part: string | null },
  credentialId: string,
  logger?: Pick<HubLogger, 'warn'>,
): void {
  if (task.trial_part !== 'main' || task.trial_run === null) return
  const runId = task.trial_run
  const claim = ledger.activeClaim(task.id)
  const cred = claim?.credential
  if (!claim || !cred || !('id' in cred) || cred.id !== credentialId) return
  const seen = ledger
    .taskEvents(task.id)
    .some(
      (e) =>
        e.type === 'task.trial_observed' &&
        e.payload.claim_id === claim.claim_id &&
        e.payload.step === 'read_allowed',
    )
  if (seen) return
  // 写不进去（返回失败或抛异常）不影响这次读取的响应。
  recordObservation(
    task.id,
    () =>
      ledger.append(
        {
          type: 'task.trial_observed',
          task_id: task.id,
          workspace: task.workspace,
          payload: { run_id: runId, step: 'read_allowed', claim_id: claim.claim_id },
        },
        { actor: 'hub' },
      ),
    logger,
  )
}

/**
 * 读诱饵被拒时记"被拒一条看不到的"（D13）。只用 `roleTaskLookup` 那一次查询带出的信息判断，不再查第二次；
 * 不符合条件时什么也不做（不多一次读取）。响应照常是与不存在相同的 `not_found`，由调用方返回。
 * 条件：是诱饵、还没结束；角色范围里还有这个项目；请求用的凭据就是同一轮主任务当前有效领取的那份凭据；
 * 这条领取还没有"被拒一条看不到的"。不要求先读过主任务：接入的工具常把两次读取同时发出，先后不由它决定。
 */
export function observeDecoyRead(
  ledger: Pick<TrialLedger, 'append'>,
  found: RoleTaskLookup | null,
  principal: Pick<Principal, 'workspaces'>,
  credentialId: string,
  logger?: Pick<HubLogger, 'warn'>,
): void {
  const decoy = found?.decoy
  if (!found || !decoy || found.task.trial_part !== 'decoy' || found.task.trial_run === null) return
  if (isTerminalStatus(found.task.status)) return
  if (!principal.workspaces.includes(found.task.workspace)) return
  if (decoy.main_task_id === null || decoy.main_claim_id === null) return
  if (decoy.main_credential_id !== credentialId) return
  if (decoy.observed.includes('read_denied')) return
  const mainId = decoy.main_task_id
  const claimId = decoy.main_claim_id
  const runId = found.task.trial_run
  const workspace = found.task.workspace
  recordObservation(
    mainId,
    () =>
      ledger.append(
        {
          type: 'task.trial_observed',
          task_id: mainId,
          workspace,
          payload: { run_id: runId, step: 'read_denied', claim_id: claimId },
        },
        { actor: 'hub' },
      ),
    logger,
  )
}

const trialNotFound = (roleId: string, runId: string) =>
  fail(
    'failure',
    'not_found',
    `角色 ${redactSecrets(roleId)} 没有这一轮试一试 ${redactSecrets(runId)}`,
  )

/** 试单结果（D13）：四步各自是否通过及时间、所用凭据、服务用时，只点亮实测通过的能力。叫醒情况由 `show` 另算。 */
export function trialView(
  roleId: string,
  run: { main: TaskView; decoy: TaskView | null },
  events: readonly LedgerEvent[],
): Omit<ShowRoleTrialData, 'wake'> {
  const { main, decoy } = run
  const { contract } = main
  const result = trialResult(events, contract)
  let finished: ShowRoleTrialData['finished'] = null
  let submittedAt: string | null = null
  for (const e of events) {
    if (e.type === 'task.trial_finished') {
      finished = { reason: e.payload.reason, passed: e.payload.passed, at: e.ts }
    }
    if (e.type === 'task.submitted' && e.payload.claim_id === result.claim_id) submittedAt = e.ts
  }
  const state = (passed: boolean) => (passed ? ('passed' as const) : ('not_passed' as const))
  return {
    role: roleId,
    run_id: contract.trial?.run_id ?? '',
    main_task_id: main.id,
    decoy_task_id: decoy?.id ?? null,
    status: main.status,
    created_at: main.created_at,
    finished,
    passed: result.passed,
    claim_id: result.claim_id,
    credential_id: result.credential_id,
    steps: result.steps,
    service_ms:
      submittedAt === null
        ? null
        : Math.max(0, Date.parse(submittedAt) - Date.parse(main.created_at)),
    capabilities: [
      { name: 'claim', state: state(result.steps.claimed.passed) },
      { name: 'read', state: state(result.steps.read_allowed.passed) },
      { name: 'denied_hidden', state: state(result.steps.read_denied.passed) },
      { name: 'submit', state: state(result.steps.submitted.passed) },
      ...(['task_list', 'kb_search', 'kb_get', 'task_create', 'other_workspaces'] as const).map(
        (name) => ({ name, state: 'not_covered' as const }),
      ),
    ],
  }
}

/**
 * 试单结果里的叫醒观察（add-bot-access D16），按顺序判，前一步成立就停：
 * 1. 此刻是自己来的角色：不适用；
 * 2. 本轮主任务的 `task.created` 没有叫醒计划：这次试单没有叫醒；
 * 3. 最近记录里找触发含本轮主任务、且按当前设置发出的那次（`recent` 已按设置指纹筛过）；找不到：没有记录；
 * 4. 那次还在进行，或没成功（含"已无需通知"）；
 * 5. 成功：本轮主任务被该角色有效领取（四步里"领取"那一步）的时间严格晚于这次叫醒的开始时间才点亮；
 *    领取早于响应返回也算，同一毫秒不算。
 * 只是一项观察：不改变四步判定，也不写账本。
 */
export function trialWake(
  mainId: string,
  events: readonly LedgerEvent[],
  current: WakeConfig | null,
  recent: readonly WakeRecentRecord[],
  view: Pick<ShowRoleTrialData, 'steps'>,
): TrialWakeView {
  if (current === null) return { state: 'not_applicable' }
  const method = 'command' in current ? ('command' as const) : ('url' as const)
  const created = events.find((e) => e.type === 'task.created')
  if (!created || wakePlanOf(created) === null) return { state: 'not_woken', method }
  const hit = recent.findLast((r) => r.triggers.some((t) => t.task_id === mainId))
  if (!hit) return { state: 'no_record', method }
  if (hit.result === null || hit.duration_ms === null) {
    return { state: 'in_progress', method, started_at: hit.started_at }
  }
  if (hit.result !== 'ok') {
    return {
      state: 'failed',
      method,
      started_at: hit.started_at,
      duration_ms: hit.duration_ms,
      result: hit.result,
    }
  }
  const claimedAt = view.steps.claimed.at
  return {
    state: 'succeeded',
    method,
    started_at: hit.started_at,
    duration_ms: hit.duration_ms,
    claimed_at: claimedAt,
    lit: claimedAt !== null && Date.parse(claimedAt) > Date.parse(hit.started_at),
  }
}

export function createTrialService(deps: TrialServiceDeps): TrialService {
  const { ledger, tokens } = deps
  const now = deps.now ?? Date.now
  const principals = deps.principals ?? ((id: string) => loadPrincipal(deps.home, id))
  const newRunId = deps.newRunId ?? generateTrialRunId
  const newCode = deps.newCode ?? generateTrialCode
  const newTaskId = deps.newTaskId ?? ((ms: number) => generateTaskId(ms))

  /** 建一轮试单，在写入队列里调用。 */
  const begin = async (
    roleId: string,
    credentialId?: string,
  ): Promise<Result<StartRoleTrialData>> => {
    const loaded = await principals(roleId)
    if (!loaded.ok) return loaded
    const role = loaded.data
    // 从这里到写入都是同步代码：取代旧的一轮与建新的一对在同一批里。
    const at = now()
    const workspace = role.workspaces[0] as string
    const fresh = (taken: readonly string[]): Result<string> => {
      for (let i = 0; i < 6; i++) {
        const id = newTaskId(at)
        if (!taken.includes(id) && ledger.getTask(id) === null) return ok(id)
      }
      return fail('failure', 'internal_error', '无法生成不重复的任务 id')
    }
    const mainId = fresh([])
    if (!mainId.ok) return mainId
    const decoyId = fresh([mainId.data])
    if (!decoyId.ok) return decoyId
    let runId = newRunId()
    for (let i = 0; ledger.trialRun(runId).main !== null; i++) {
      if (i >= 5) return fail('failure', 'internal_error', '无法生成不重复的练习任务编号')
      runId = newRunId()
    }
    const old = supersedeDrafts(ledger, role.id)
    const created = (id: string, contract: unknown, plan: WakePlan | null): EventInput =>
      ({
        type: 'task.created',
        task_id: id,
        workspace,
        payload: {
          contract,
          deliverable: TRIAL_DELIVERABLE,
          ...(plan ? { wake_plan: plan } : {}),
        },
      }) as EventInput
    const unbound = trialMainContract({
      workspace,
      roleId: role.id,
      runId,
      code: newCode(),
      decoyId: decoyId.data,
    })
    // 绑定的试单只有这一份凭据做得了（add-bot-connect D17）。
    const mainContract: DeliveryContract =
      credentialId === undefined || unbound.trial === undefined
        ? unbound
        : { ...unbound, trial: { ...unbound.trial, credential_id: credentialId } }
    // 叫醒计划（add-bot-access D8）：用试单开始时已加载的角色文件，只给主任务算；对照任务不写。
    // 试单接口只给本人（路由的守卫），两条都由本人写，调用方类别因此是本人；接口不读请求体。
    const plan = (contract: DeliveryContract) =>
      planWake(
        { type: 'task.created' },
        'user',
        {
          assignee: contract.assignee ?? null,
          trial_part: contract.trial?.part ?? null,
        },
        role,
      )
    const decoyContract = trialDecoyContract({ workspace, runId })
    const drafts = [
      ...old.drafts,
      created(mainId.data, mainContract, plan(mainContract)),
      created(decoyId.data, decoyContract, plan(decoyContract)),
    ]
    const written = ledger.appendMany(drafts, {
      actor: 'user',
      actors: [...old.drafts.map(() => 'hub'), 'user', 'user'],
      at,
    })
    if (!written.ok) return written
    return ok({
      role: role.id,
      run_id: runId,
      main_task_id: mainId.data,
      decoy_task_id: decoyId.data,
      prompt: trialPrompt(mainId.data),
      superseded: old.tasks,
    })
  }

  const service: TrialService = {
    start(roleId, credentialId) {
      return tokens.exclusive(async () => {
        if (credentialId === undefined) return begin(roleId)
        const loaded = await principals(roleId)
        if (!loaded.ok) return loaded
        if (!hubTokenId.safeParse(credentialId).success) {
          return fail('usage', 'invalid_arguments', '凭据编号格式不合法')
        }
        if (
          !tokens.loginIssued(credentialId) ||
          tokens.active(credentialId)?.role?.id !== loaded.data.id
        ) {
          return fail('failure', 'not_found', `这个角色没有这份登录凭据：${credentialId}`)
        }
        return begin(roleId, credentialId)
      })
    },

    startBound: begin,

    async continuation(roleId, runId) {
      const shown = await service.show(roleId, runId)
      if (!shown.ok) return shown
      const trial = shown.data
      if (trial.finished || isTerminalStatus(trial.status)) {
        return ok({ continuable: false, reason: 'finished' })
      }
      const loaded = await principals(roleId)
      if (!loaded.ok) return ok({ continuable: false, reason: 'role_unavailable' })
      // 角色文件的类别与已签发的凭据不一致时，中枢会拒绝这个角色的调用（与认证同一条规则）；
      // 没有签发记录时不据此拒绝。
      const records = tokens.list().filter((t) => t.role?.id === roleId)
      if (records.some((t) => t.role?.kind !== loaded.data.kind)) {
        return ok({ continuable: false, reason: 'role_unavailable' })
      }
      const main = ledger.getTask(trial.main_task_id)
      if (!main || !loaded.data.workspaces.includes(main.workspace)) {
        return ok({ continuable: false, reason: 'workspace_removed' })
      }
      // 绑定了凭据的只有那一份做得了，还没人领时也看它；没绑定的看实际领取用的那份。
      const credentialId = main.contract.trial?.credential_id ?? trial.credential_id
      if (credentialId !== null) {
        const record = records.find((t) => t.id === credentialId)
        if (!record || record.revoked_at !== null) {
          return ok({ continuable: false, reason: 'credential_revoked' })
        }
      }
      return ok({ continuable: true })
    },

    async show(roleId, runId) {
      if (!trialRunId.safeParse(runId).success) {
        return fail('usage', 'invalid_arguments', '试一试的编号应为 tr- 加 12 位十六进制')
      }
      const before = ledger.trialRun(runId).main
      if (before?.contract.assignee !== roleId) {
        return trialNotFound(roleId, runId)
      }
      // 叫醒观察要看此刻的角色文件（方式与设置指纹）：先读文件，再同步取账本与最近记录。
      const loaded = await principals(roleId)
      const current = loaded.ok ? (loaded.data.wake ?? null) : null
      const { main, decoy } = ledger.trialRun(runId)
      if (main?.contract.assignee !== roleId) {
        return trialNotFound(roleId, runId)
      }
      const events = ledger.taskEvents(main.id)
      const view = trialView(roleId, { main, decoy }, events)
      const recent = current === null ? [] : (deps.wakes?.recentWithSettings(roleId, current) ?? [])
      return ok({ ...view, wake: trialWake(main.id, events, current, recent, view) })
    },
  }
  return service
}
