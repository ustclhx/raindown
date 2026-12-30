import { createHash, randomBytes } from 'node:crypto'
import {
  ASSIGNEE_FIX,
  type AutoApplyStatus,
  applyKbDiff,
  type autoApplySetData,
  autoApplySetRequest,
  type Caller,
  canSeeTask,
  clipText,
  containsSpecSecret,
  DEFAULT_DELIVERABLE_NAME,
  deriveProvenance,
  type ExitReader,
  externalExit,
  fail,
  type GitOptions,
  hideSecrets,
  INBOX_BODY_MAX,
  INBOX_TITLE_MAX,
  invalidArgumentsFailure,
  isBuiltinDeliverable,
  kbDiffApproveRequest,
  kbDiffSuggestionCreateRequest,
  kbReaderOf,
  ok,
  type PinnedDeliverable,
  type Principal,
  quotedCapability,
  REJECT_VERDICT_TEXT,
  REJECT_VERDICTS,
  type RegisteredSecrets,
  type RejectVerdict,
  type Result,
  readLaneKnowledge,
  readRevertImpact,
  researchRefVisible,
  retiredSuggestionText,
  roleActor,
  SUGGESTION_PENDING_MAX,
  type SuggestionCreated,
  type SuggestionTouch,
  sanitizeExternal,
  suggestionCreatedPayload,
  suggestionDigest,
  suggestionFingerprint,
  type suggestionsApproveData,
  type suggestionsCreateData,
  suggestionsCreateRequest,
  type suggestionsListData,
  suggestionsListRequest,
  type suggestionsRejectData,
  suggestionsRejectRequest,
  type suggestionsRevertData,
  suggestionsRevertRequest,
  type suggestionsShowData,
  suggestionsShowRequest,
  taskSuggestionApproveRequest,
  taskSuggestionCreateRequest,
  USER_ACTOR,
  type WriteLock,
  withWriteLock,
  writtenDeliverable,
} from '@raindown/core'
import type { z } from 'zod'
import type { DeliveryService } from '../delivery/service.ts'
import { inboxItemCreated } from '../inbox/item.ts'
import type { EventInput, LedgerStore, SuggestionRecord } from '../ledger/store.ts'
import { USER_CALLER } from '../principals/caller.ts'
import { createAutoApply } from './auto.ts'
import {
  asInputProblem,
  checkKbProposalFor,
  closableProblem,
  editedTextFor,
  type KbApproveHubPoint,
  type KbDiffSuggestion,
  maybeAuto,
  recordOf,
  reviewOf,
  roleContentOf,
  roleCoversWorkspace,
  touchesOf,
  trustedRefsHiddenFrom,
  viaLeft,
} from './kb-diff.ts'
import { laneOf } from './lane.ts'
import { createRevert, revertViewOf } from './revert.ts'

/**
 * 建议（add-observations-and-triage D13，第 6 节）：角色提，本人批或驳回。
 *
 * - 提：只给开了 `task_propose` 的角色。项目在范围里；出自的任务、取代的建议同项目、不是试单、此刻看得见
 *   （否则与不存在逐字相同）；执行人存在且能进项目；约定存在；内容里没有疑似密钥；每角色每项目最多 20 条待批，
 *   取代按净增量算。建议、取代、收件箱条目 `sug.<编号>` 同批写入。
 * - 列、看：按此刻的范围再核；角色只看自己提的、项目仍在范围里的。自由文字都经出口函数。指纹只给本人。
 * - 批：只给本人。按这次实际读到的执行人角色文件与约定副本重算指纹，与本人看到的不同就 `suggestion_changed`；
 *   建任务走交付服务（同一个指派检查、叫醒规则），批准、关条目与任务同批写入。批准摘掉外部标记。
 */

type SuggestionsCreateData = z.infer<typeof suggestionsCreateData>
type SuggestionsListData = z.infer<typeof suggestionsListData>
type SuggestionsShowData = z.infer<typeof suggestionsShowData>
type SuggestionsApproveData = z.infer<typeof suggestionsApproveData>
type SuggestionsRejectData = z.infer<typeof suggestionsRejectData>
type SuggestionsRevertData = z.infer<typeof suggestionsRevertData>

/** 看不到与不存在共用的说明：固定一句，不带编号，两种情况返回体逐字相同。 */
export const SUGGESTION_HIDDEN_TEXT = '没有这条建议，或者你看不到它'
/** 出自的任务看不到、不存在、不同项目或是试单时的说明（同样不带编号）。 */
export const FROM_TASK_HIDDEN_TEXT = '没有出自的这张任务，或者你看不到它'

/** 涉及什么的中文说法（收件箱正文、命令行输出）。 */
export const TOUCH_TEXT: Readonly<Record<SuggestionTouch, string>> = {
  code: '代码',
  config: '配置',
  spec: '规范',
  skill: '技能',
  other: '其他',
}

/** 建议在收件箱里的条目编号。 */
export const suggestionItemId = (id: string) => `sug.${id}`

/** 列、看建议的读者：本人或角色；其他身份在路由里就被拒绝。 */
export type SuggestionReader = { kind: 'user' } | { kind: 'role'; principal: Principal }

export interface SuggestionServiceDeps {
  ledger: LedgerStore
  home: string
  delivery: DeliveryService
  /** 读角色文件（执行人、提议人）；中枢注入与交付服务同一个读取函数。 */
  principals: (id: string) => Promise<Result<Principal>>
  registeredSecrets: RegisteredSecrets
  newId?: () => string
  /** 中枢开始停止后为真：等待之后、写入之前看它，返回可重试的 `hub_busy`。 */
  stopping?: () => boolean
  /** 知识差异：传给 git 与密钥扫描的选项（测试用）。 */
  git?: GitOptions
  gitleaksBin?: string
  /** 写锁等待上限（毫秒），缺省 10 秒。 */
  lockTimeoutMs?: number
  now?: () => Date
  /** 测试替身：批准知识差异时在这些点抛错，模拟停机（不是请求开关）。 */
  interrupt?: (point: KbApproveHubPoint) => void | Promise<void>
  /** 自动写入试完、这条建议仍在等本人批：现在可以推送了。 */
  onReleased?: () => void
}

export interface SuggestionService {
  /** `recheck` 在全部异步读取之后调用一次：按原凭据重新认定角色（之后到写入没有等待）。 */
  create(
    caller: Extract<Caller, { kind: 'role' }>,
    body: unknown,
    recheck: () => Promise<Result<Caller>>,
  ): Promise<Result<SuggestionsCreateData>>
  list(reader: SuggestionReader, query: unknown): Result<SuggestionsListData>
  show(reader: SuggestionReader, id: string, query: unknown): Promise<Result<SuggestionsShowData>>
  approve(id: string, body: unknown): Promise<Result<SuggestionsApproveData>>
  reject(id: string, body: unknown): Promise<Result<SuggestionsRejectData>>
  /** 退回一份已生效的知识差异，或接着恢复（add-knowledge-evolution D7）。 */
  revert(id: string, body: unknown): Promise<Result<SuggestionsRevertData>>
  /** 自动生效的开关与试判（add-knowledge-evolution D5）。 */
  autoApply(): AutoApplyStatus
  setAutoApply(body: unknown): Promise<Result<z.infer<typeof autoApplySetData>>>
  /** 启动时补记停机前已经写进知识库、还没记账的自动写入与退回（D6、D7）。 */
  settle(): Promise<Result<unknown>>
  /** 这个收件箱条目对应的建议正在试写或待补记：先不推送，也不进日报。 */
  held(itemId: string): boolean
}

/** 请求体可填的键（两种建议的并集），格式错误时只回显这些键名。 */
const CREATE_KEYS = [
  ...new Set([
    ...Object.keys(taskSuggestionCreateRequest.shape),
    ...Object.keys(kbDiffSuggestionCreateRequest.shape),
  ]),
]
const APPROVE_KEYS = [
  ...new Set([
    ...Object.keys(taskSuggestionApproveRequest.shape),
    ...Object.keys(kbDiffApproveRequest.shape),
  ]),
]

const hidden = (): Result<never> => fail('failure', 'not_found', SUGGESTION_HIDDEN_TEXT)
const closed = (): Result<never> =>
  fail(
    'failure',
    'suggestion_closed',
    '这条建议已经处理过了（批准、驳回或被新建议取代），这次没有生效',
  )
const changed = (): Result<never> =>
  fail(
    'failure',
    'suggestion_changed',
    '这条建议涉及的内容变了，请重新看一遍再批（重新取一次详情，用新的指纹批准）',
  )
const noCapability = (): Result<never> =>
  fail('failure', 'forbidden', `只有开了${quotedCapability('task_propose')}能力的角色能提建议`)
const noKbCapability = (): Result<never> =>
  fail('failure', 'forbidden', `只有开了${quotedCapability('kb_propose')}能力的角色能提知识修改`)
const busy = (): Result<never> => fail('retryable', 'hub_busy', '中枢正在停止，请稍后重试')

/** 角色此刻能不能提建议、能不能进这个项目。 */
function proposerProblem(p: Principal, workspace: string): Result<never> | null {
  if (!p.can.includes('task_propose')) return noCapability()
  if (!p.workspaces.includes(workspace)) {
    return fail('failure', 'unknown_workspace', `项目 ${workspace} 不在你的范围里`, {
      field: 'workspace',
      workspace,
    })
  }
  return null
}

/** 角色看得见这条建议：自己提的、项目此刻仍在范围里。 */
const roleSees = (p: Principal, s: SuggestionRecord) =>
  s.by === p.id && p.workspaces.includes(s.workspace)

/** 出口读者：本人；角色看自己提的建议时对这条建议有读权。 */
const exitReader = (reader: SuggestionReader): ExitReader =>
  reader.kind === 'user'
    ? { kind: 'user' }
    : {
        kind: 'role',
        id: reader.principal.id,
        reads_external: reader.principal.reads_external,
        can_read_object: true,
      }

/** 一行化并截断（标题用）。 */
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** 批准时选的执行人：`none` 不指派，`role:none` 是名叫 none 的角色，其余是角色标识（1A 交接）。 */
export function assigneeOfChoice(choice: string): string | null {
  if (choice === 'none') return null
  return choice.startsWith('role:') ? choice.slice('role:'.length) : choice
}

/** 建议里写的执行人对应的缺省选择（与 `assigneeOfChoice` 同一解释）。 */
export function choiceOfAssignee(assignee: string | undefined): string {
  if (assignee === undefined) return 'none'
  return assignee === 'none' ? 'role:none' : assignee
}

/** 任务建议的记录（`kind: task`）。 */
export type TaskSuggestionRecord = SuggestionRecord & {
  payload: Extract<SuggestionCreated, { kind: 'task' }>
}
/** 知识差异的记录（`kind: kb_diff`）。 */
export type KbDiffSuggestionRecord = SuggestionRecord & { payload: KbDiffSuggestion }

/** 由中枢自动生效的：状态同为已批准，但没有经过本人（add-knowledge-evolution D6）。 */
export const isAuto = (s: Pick<SuggestionRecord, 'state' | 'decided_by'>): boolean =>
  s.state === 'approved' && s.decided_by === 'hub'

export const isTaskSuggestion = (s: SuggestionRecord): s is TaskSuggestionRecord =>
  s.payload.kind === 'task'
export const isKbDiffSuggestion = (s: SuggestionRecord): s is KbDiffSuggestionRecord =>
  s.payload.kind === 'kb_diff'

/** 指纹（D13）：这一组合最终要建的任务的全部内容；执行人取此刻的角色文件。 */
export function fingerprintOf(
  s: Pick<TaskSuggestionRecord, 'id' | 'workspace' | 'payload'>,
  assignee: Principal | null,
  pinned: Pick<PinnedDeliverable, 'name' | 'version'>,
  readonly: boolean,
  ownerSignOff: boolean,
): string {
  return suggestionFingerprint({
    kind: 'task',
    id: s.id,
    digest: s.payload.digest,
    goal: s.payload.task.goal,
    workspace: s.workspace,
    deliverable: { name: pinned.name, version: pinned.version },
    assignee:
      assignee === null
        ? 'none'
        : {
            id: assignee.id,
            kind: assignee.kind,
            workspaces: assignee.workspaces,
            can: assignee.can,
            reads_external: assignee.reads_external,
          },
    readonly,
    owner_sign_off: ownerSignOff,
  })
}

const roleNotAuthorized = (roleId: string, workspace: string): Result<never> =>
  fail(
    'failure',
    'role_not_authorized',
    `不能指给角色 ${roleId}：${ASSIGNEE_FIX.role_not_authorized}（项目 ${workspace}）`,
    { field: 'assignee', role: roleId },
  )

export function createSuggestionService(deps: SuggestionServiceDeps): SuggestionService {
  const { ledger, home, registeredSecrets } = deps
  const newId = deps.newId ?? (() => `sg-${randomBytes(6).toString('hex')}`)
  const invalid = (
    what: string,
    error: { issues: readonly unknown[] },
    data: unknown,
    keys: string[],
  ) =>
    invalidArgumentsFailure(what, error.issues as never, data, {
      hide: (text) => hideSecrets(text, registeredSecrets),
      allowed: keys,
    })

  /** 自由文字经出口：目标、理由、涉及哪里。编号、执行人、约定名等标识原样。 */
  async function contentView(reader: SuggestionReader, s: SuggestionRecord) {
    const r = exitReader(reader)
    const mark = s.payload.provenance
    const exit = (text: string) => externalExit(r, { text, provenance: mark, object: s.id })
    const p = s.payload
    if (p.kind === 'kb_diff') {
      // 知识差异：提议的角色按它此刻的可见范围看，不带基线与摘要（D5"看"）。
      if (reader.kind === 'role') {
        const hiddenAfter = await trustedRefsHiddenFrom(kbDeps, reader.principal, p)
        return roleContentOf(reader.principal, p, r, hiddenAfter)
      }
      return { ...p, why: exit(p.why), kb_diff: { ...p.kb_diff, after: exit(p.kb_diff.after) } }
    }
    return {
      ...p,
      task: { ...p.task, goal: exit(p.task.goal) },
      why: exit(p.why),
      ...(p.target === undefined ? {} : { target: exit(p.target) }),
    }
  }

  /** 标题：任务建议是目标的摘要，知识差异是"知识修改：<路径>"。 */
  const titleOf = (p: SuggestionCreated) =>
    p.kind === 'kb_diff' ? `知识修改：${p.kb_diff.path}` : oneLine(p.task.goal, 120)

  function summary(reader: SuggestionReader, s: SuggestionRecord) {
    return {
      id: s.id,
      workspace: s.workspace,
      by: s.by,
      kind: s.payload.kind,
      title:
        s.payload.kind === 'kb_diff'
          ? titleOf(s.payload)
          : externalExit(exitReader(reader), {
              text: titleOf(s.payload),
              provenance: s.payload.provenance,
              object: s.id,
            }),
      state: s.state,
      created_at: s.created_at,
      external: s.payload.provenance !== undefined,
      ...(isAuto(s) ? { auto: true as const } : {}),
      ...(s.reverted === null ? {} : { reverted: true as const }),
    }
  }

  /** 候选组合（只给本人）：执行人此刻的角色文件、约定副本、只读，算出展示内容与指纹。 */
  async function candidateOf(
    s: TaskSuggestionRecord,
    choice: {
      assignee?: string | undefined
      deliverable?: string | undefined
      readonly?: boolean | undefined
      owner_sign_off?: boolean | undefined
    },
  ): Promise<
    Result<{
      choice: string
      assignee: Principal | null
      pinned: PinnedDeliverable
      readonly: boolean
      owner_sign_off: boolean
      fingerprint: string
    }>
  > {
    const picked = choice.assignee ?? choiceOfAssignee(s.payload.task.assignee)
    const assigneeId = assigneeOfChoice(picked)
    let assignee: Principal | null = null
    if (assigneeId !== null) {
      const loaded = await deps.principals(assigneeId)
      if (!loaded.ok || !loaded.data.workspaces.includes(s.workspace)) {
        return roleNotAuthorized(assigneeId, s.workspace)
      }
      assignee = loaded.data
    }
    const name = [s.payload.task.deliverable, choice.deliverable].find(
      (n) => n !== undefined && !isBuiltinDeliverable(n),
    )
    const pinned = writtenDeliverable(name, DEFAULT_DELIVERABLE_NAME)
    if (!pinned.ok)
      return fail(pinned.error.kind, pinned.error.code, retiredSuggestionText(name as string))
    const readonly = choice.readonly ?? false
    // 提议里要求亲自看的不能在批准时去掉，本人可以再加上（add-auto-accept D3）。
    const ownerSignOff = s.payload.task.owner_sign_off === true || choice.owner_sign_off === true
    return ok({
      choice: picked,
      assignee,
      pinned: pinned.data,
      readonly,
      owner_sign_off: ownerSignOff,
      fingerprint: fingerprintOf(s, assignee, pinned.data, readonly, ownerSignOff),
    })
  }

  /** 关条目：条目还开着才写（本人可能已经在收件箱里忽略了它）。 */
  function closeItem(
    id: string,
    reason: 'approved' | 'rejected' | 'superseded',
    cause = USER_ACTOR,
  ): EventInput[] {
    const item = ledger.getInboxItem(suggestionItemId(id))
    if (item?.state !== 'open') return []
    return [
      {
        type: 'inbox.item_closed',
        payload: {
          item_id: suggestionItemId(id),
          reason,
          ...(reason === 'superseded' ? {} : { cause_actor: cause }),
        },
      },
    ]
  }

  /** 中枢开始停止后不再写。 */
  const stopped = () => deps.stopping?.() === true

  /** 统一写锁（与 core 的统一写入、本人直接写、资源转移同一把，D5）。 */
  const locked = <T>(fn: (lock: WriteLock) => Promise<Result<T>>): Promise<Result<T>> =>
    withWriteLock(
      home,
      fn,
      deps.lockTimeoutMs === undefined ? {} : { timeoutMs: deps.lockTimeoutMs },
    )

  const kbDeps = {
    home,
    now: () => (deps.now ?? (() => new Date()))(),
    ...(deps.git ? { git: deps.git } : {}),
    ...(deps.gitleaksBin === undefined ? {} : { gitleaksBin: deps.gitleaksBin }),
    registeredSecrets,
  }

  const kbRecord = (s: KbDiffSuggestionRecord) => recordOf(s.payload, maybeAuto(ledger, s))

  const auto = createAutoApply({
    ledger,
    kb: kbDeps,
    principals: deps.principals,
    stopped,
    interrupt: deps.interrupt,
    onReleased: deps.onReleased,
    closeItem: (id) => closeItem(id, 'approved', 'hub'),
  })

  const revertNow = createRevert({ ledger, kb: kbDeps, stopped, interrupt: deps.interrupt })

  /** 裁决、取代、退回、开关都先把已经提交、没记账的补记完；补不上就停下（add-knowledge-evolution D6）。 */
  const lockedSettled = <T>(fn: (lock: WriteLock) => Promise<Result<T>>): Promise<Result<T>> =>
    locked(async (lock) => {
      if (stopped()) return busy()
      const before = await auto.settle()
      if (!before.ok) return before
      if (stopped()) return busy()
      return fn(lock)
    })

  /**
   * 提一份知识差异（add-reviewed-knowledge D5"提"）：要 `kb_propose`；目标、项目、全文、密钥、引用、来源名额都在
   * 异步段核完；按原凭据重新认定角色后，同步段再核能力、项目与引用的可见性，然后写建议、取代与收件箱条目。
   * 取代一份知识差异要持统一写锁，先按批准标记确认旧的那份没有已完成的提交。
   */
  async function createKbDiff(
    caller: Extract<Caller, { kind: 'role' }>,
    req: z.infer<typeof kbDiffSuggestionCreateRequest>,
    body: unknown,
    recheck: () => Promise<Result<Caller>>,
  ): Promise<Result<SuggestionsCreateData>> {
    if (!caller.principal.can.includes('kb_propose')) return noKbCapability()
    // 提议、显示、写入用同一份清洗后的文字（去掉不可见字符、规范化）。
    const { path, edits, append } = req.kb_diff
    const change = edits ? { edits } : append ? { append } : undefined
    let text = req.kb_diff.after ?? ''
    let from: string | undefined
    if (change !== undefined) {
      const edited = await editedTextFor(kbDeps, caller.principal, path, change)
      if (!edited.ok) return edited
      text = edited.data.after
      from = edited.data.commit
    }
    const after = sanitizeExternal(text)
    const why = sanitizeExternal(req.why)
    const secretFields = (
      [
        [`kb_diff.${edits ? 'edits' : append ? 'append' : 'after'}`, after],
        ['why', why],
      ] as const
    ).filter(([, v]) => containsSpecSecret(v, registeredSecrets))
    if (secretFields.length > 0) {
      return fail(
        'failure',
        'secret_detected',
        `知识修改里疑似含有密钥：${secretFields.map(([f]) => f).join('、')}。请删掉密钥再提，不要把密钥写进知识库`,
      )
    }
    let fromTask: { id: string; external: boolean } | undefined
    const findFromTask = (me: Principal) => {
      if (req.from_task === undefined) return null
      const found = ledger.roleTaskLookup(req.from_task)
      if (
        !found ||
        !canSeeTask(me, found.task) ||
        found.task.trial_run !== null ||
        found.task.trial_part !== null
      ) {
        return fail('failure', 'not_found', FROM_TASK_HIDDEN_TEXT)
      }
      fromTask = {
        id: req.from_task,
        external: ledger.taskObservation(req.from_task)?.external != null,
      }
      return null
    }
    const early = findFromTask(caller.principal)
    if (early) return early
    const checked = await checkKbProposalFor(
      kbDeps,
      caller.principal,
      path,
      after,
      fromTask?.external === true,
      from,
    )
    if (!checked.ok) return checked
    const facts = checked.data
    const knowledge = await readLaneKnowledge(
      home,
      { id: path, after, commit: facts.commit },
      kbDeps.git ? { git: kbDeps.git } : {},
    )
    if (!knowledge.ok) return knowledge
    const write = async (): Promise<Result<SuggestionsCreateData>> => {
      if (stopped()) return busy()
      // 取代：旧的那份已经写进知识库（找到批准标记）时不能取代（D5）。
      if (req.replaces !== undefined) {
        const old = ledger.getSuggestion(req.replaces)
        if (old && isKbDiffSuggestion(old) && old.state === 'pending') {
          const problem = await closableProblem(kbDeps, kbRecord(old))
          if (problem) return !problem.ok && problem.error.code === 'conflict' ? closed() : problem
        }
      }
      // 最后一次等待：按原凭据重新认定角色；之后到写入都是同步代码。
      const fresh = await recheck()
      if (!fresh.ok) return fresh
      if (fresh.data.kind !== 'role' || fresh.data.principal.id !== caller.principal.id) {
        return fail('failure', 'unauthorized', '未授权')
      }
      if (stopped()) return busy()
      const me = fresh.data.principal
      if (!me.can.includes('kb_propose')) return noKbCapability()
      if (!roleCoversWorkspace(me, facts.workspace)) {
        return fail('failure', 'unknown_workspace', '没有这个项目，或者它不在你的范围里')
      }
      const kb = kbReaderOf(fresh.data)
      if (facts.research.some((rid) => !researchRefVisible(kb, rid))) {
        return fail('failure', 'validation_failed', 'sources 里引用的条目不存在，或者你看不到它')
      }
      const again = findFromTask(me)
      if (again) return again
      const left = viaLeft(me, fromTask?.external === true)
      if (facts.research.length > left) {
        return fail(
          'failure',
          'validation_failed',
          `这份修改最多还能引用 ${left} 条外部调研（来源标记最多 8 项）`,
        )
      }
      let replacing = false
      if (req.replaces !== undefined) {
        const old = ledger.getSuggestion(req.replaces)
        if (!old || !roleSees(me, old) || old.workspace !== facts.workspace) return hidden()
        if (old.payload.kind !== 'kb_diff') {
          return fail(
            'usage',
            'invalid_arguments',
            '只能用知识修改取代知识修改，不能取代另一种建议',
            [{ field: 'replaces', code: 'invalid_field', message: '只能取代同一种建议' }],
          )
        }
        if (old.state !== 'pending') return closed()
        replacing = true
      }
      if (
        !replacing &&
        ledger.countPendingSuggestions(facts.workspace, me.id) >= SUGGESTION_PENDING_MAX
      ) {
        return fail(
          'failure',
          'too_many_suggestions',
          `你在这个项目里已有 ${SUGGESTION_PENDING_MAX} 条建议等使用者处理，先等它们处理完，或用 replaces 取代其中一条`,
        )
      }
      const provenance = deriveProvenance({
        target: 'kb_diff',
        by: { id: me.id, reads_external: me.reads_external },
        ...(fromTask ? { from_task: fromTask } : {}),
        research: facts.research,
      })
      let id = newId()
      for (let i = 0; ledger.getSuggestion(id) !== null; i++) {
        if (i >= 5) return fail('failure', 'internal_error', '无法生成不重复的建议编号')
        id = newId()
      }
      created = id
      const content = {
        workspace: facts.workspace,
        by: me.id,
        kind: 'kb_diff' as const,
        kb_diff: {
          tier: facts.tier,
          path: facts.path,
          base: facts.base,
          after,
          after_digest: createHash('sha256').update(after, 'utf8').digest('hex'),
        },
        ...(change === undefined ? {} : { by_edits: true as const }),
        why,
        touches: touchesOf(facts.tier),
        target: facts.path,
        ...(req.from_task === undefined ? {} : { from_task: req.from_task }),
        ...(req.replaces === undefined ? {} : { replaces: req.replaces }),
      }
      const payload = suggestionCreatedPayload.safeParse({
        id,
        ...content,
        // 能不能自动生效（add-knowledge-evolution D4）：按重新认定的角色判，不进内容摘要。
        lane: laneOf(
          ledger,
          me,
          {
            id: path,
            after,
            workspace: facts.workspace,
            from_task: req.from_task,
            external: provenance !== undefined,
          },
          knowledge.data,
          kbDeps.now(),
        ),
        ...(provenance ? { provenance } : {}),
        digest: suggestionDigest(content),
      })
      if (!payload.success) return invalid('建议', payload.error, body, CREATE_KEYS)
      const actor = roleActor(me.id)
      const title = `知识修改：${facts.path}`
      const itemBody = [
        `${me.id} 提的知识修改`,
        `理由：${why}`,
        ...(facts.research.length > 0
          ? [`引用了 ${facts.research.length} 条外部调研（未核实）`]
          : []),
        ...(req.from_task === undefined ? [] : [`出自任务 ${req.from_task}`]),
      ].join('\n')
      const events: EventInput[] = [
        { type: 'suggestion.created', workspace: facts.workspace, payload: payload.data },
        ...(req.replaces === undefined
          ? []
          : [
              {
                type: 'suggestion.superseded' as const,
                workspace: facts.workspace,
                payload: { id: req.replaces, by: id },
              },
            ]),
        inboxItemCreated(ledger, {
          workspace: facts.workspace,
          payload: {
            item_id: suggestionItemId(id),
            source: 'suggestion',
            source_ref: id,
            title: clipText(title, INBOX_TITLE_MAX),
            body: clipText(itemBody, INBOX_BODY_MAX),
            actions: [],
            ...(provenance ? { provenance } : {}),
          },
        }),
        ...(req.replaces === undefined ? [] : closeItem(req.replaces, 'superseded')),
      ]
      const actors = events.map((e) =>
        e.type === 'suggestion.created' || e.type === 'suggestion.superseded' ? actor : 'hub',
      )
      if (
        payload.data.kind === 'kb_diff' &&
        payload.data.lane?.auto &&
        auto.status().state === 'on'
      )
        auto.begin(id)
      const written = ledger.appendMany(events, { actor, actors })
      if (!written.ok) return written
      return view(me)
    }
    let created = ''
    const view = (me: Principal): Result<SuggestionsCreateData> => {
      const record = ledger.getSuggestion(created)
      if (!record) return fail('failure', 'internal_error', '建议写入后不可见')
      return ok({
        suggestion: summary({ kind: 'role', principal: me }, record),
        ...(req.replaces === undefined ? {} : { superseded: req.replaces }),
      })
    }
    try {
      const done = await (req.replaces === undefined ? write() : lockedSettled(write))
      if (!done.ok || !auto.trying(created)) return done
      // 已经入账、在"等你"里了；开启自动生效时紧接着试写一次，写不成就留给本人（add-knowledge-evolution D6）。
      try {
        await locked(async (lock) => {
          await auto.attempt(created, recheck, lock)
          return ok(null)
        })
      } catch {
        // 建议已经提出；没写成的原因在详情里现算。
      }
      return view(caller.principal)
    } finally {
      if (auto.trying(created)) {
        auto.end(created)
        if (ledger.getSuggestion(created)?.state === 'pending') deps.onReleased?.()
      }
    }
  }

  /** 驳回：同步段里再核一次还待批，只写账本并关条目。 */
  function rejectNow(
    id: string,
    reason: string | undefined,
    judged?: { verdict: RejectVerdict; counted: boolean },
  ): Result<SuggestionsRejectData> {
    const s = ledger.getSuggestion(id)
    if (!s) return hidden()
    if (s.state !== 'pending') return closed()
    const close = closeItem(id, 'rejected')
    const judgement: EventInput[] = judged
      ? [{ type: 'suggestion.judged', workspace: s.workspace, payload: { id, ...judged } }]
      : []
    const written = ledger.appendMany(
      [
        {
          type: 'suggestion.rejected',
          workspace: s.workspace,
          payload: { id, ...(reason === undefined ? {} : { reason }) },
        },
        ...judgement,
        ...close,
      ],
      {
        actor: USER_ACTOR,
        actors: [USER_ACTOR, ...judgement.map(() => USER_ACTOR), ...close.map(() => 'hub')],
      },
    )
    if (!written.ok) return written
    return ok({ id, state: 'rejected' as const })
  }

  /** 已入账的本人批准：同一个指纹返回原来的效果（记账后、返回前断开，再点一次，D5）。自动生效的不算批准。 */
  function recorded(s: SuggestionRecord, fingerprint: string): Result<SuggestionsApproveData> {
    if (
      s.state === 'approved' &&
      s.decided_by === USER_ACTOR &&
      s.fingerprint === fingerprint &&
      s.effect?.kind === 'kb_diff'
    )
      return ok({ id: s.id, effect: s.effect })
    return closed()
  }

  /** 还能退回、或还没恢复完的，退回会影响哪里。 */
  const revertImpactOf = async (s: SuggestionRecord) =>
    s.state === 'approved' &&
    s.effect?.kind === 'kb_diff' &&
    s.restored === null &&
    isKbDiffSuggestion(s)
      ? readRevertImpact(home, kbRecord(s), s.effect.commit, deps.git ? { git: deps.git } : {})
      : ok(null)

  /**
   * 批准一份知识差异（D5"批"）：请求只带指纹和看到的影响，不收正文。持统一写锁：core 依次做第 1–5 步（先找批准标记、三处一致、
   * 基线、重算指纹与预算、写并提交），提交成功后在同一把锁里写 `suggestion.approved` 并关条目（第 6 步）。
   */
  async function approveKbDiffSuggestion(
    s0: KbDiffSuggestionRecord,
    body: unknown,
  ): Promise<Result<SuggestionsApproveData>> {
    const parsed = kbDiffApproveRequest.safeParse(body)
    if (!parsed.success) return invalid('批准请求', parsed.error, body, ['fingerprint', 'impact'])
    const { fingerprint, impact } = parsed.data
    if (s0.state !== 'pending') return recorded(s0, fingerprint)
    if (stopped()) return busy()
    return lockedSettled(async (lock): Promise<Result<SuggestionsApproveData>> => {
      const s = ledger.getSuggestion(s0.id)
      if (!s || !isKbDiffSuggestion(s)) return hidden()
      if (s.state !== 'pending') return recorded(s, fingerprint)
      // 算不算试判的样本，落笔之前重判一次；写完再判，基线已经变了（add-knowledge-evolution D5）。不算也照样批准。
      const countable = s.lane === 'auto' ? await auto.countable(s) : null
      let counted = false
      const done = await applyKbDiff(
        home,
        kbRecord(s),
        { act: 'approve', fingerprint, impact },
        {
          lock,
          confirm: async (commit) => {
            counted = (await countable?.(commit)) === true
            return ok(null)
          },
          now: kbDeps.now(),
          registeredSecrets,
          ...(deps.git ? { git: deps.git } : {}),
          ...(deps.gitleaksBin === undefined ? {} : { gitleaksBin: deps.gitleaksBin }),
          ...(deps.interrupt ? { interrupt: deps.interrupt } : {}),
        },
      )
      if (!done.ok) return done
      await deps.interrupt?.('recording')
      // 等待之后：中枢在停就不记账（下次批准按批准标记补记）；建议的状态再核一次。
      if (stopped()) return busy()
      const now = ledger.getSuggestion(s.id)
      if (!now || !isKbDiffSuggestion(now)) return hidden()
      if (now.state !== 'pending') return recorded(now, fingerprint)
      const effect = {
        kind: 'kb_diff' as const,
        path: now.payload.kb_diff.path,
        commit: done.data.commit,
        after_digest: now.payload.kb_diff.after_digest,
      }
      const close = closeItem(now.id, 'approved')
      const judgement: EventInput[] =
        now.lane === 'auto'
          ? [
              {
                type: 'suggestion.judged',
                workspace: now.workspace,
                payload: {
                  id: now.id,
                  verdict: 'right',
                  // 停机后靠标记补记的不算样本。
                  counted: counted && !done.data.recovered,
                },
              },
            ]
          : []
      const written = ledger.appendMany(
        [
          {
            type: 'suggestion.approved',
            workspace: now.workspace,
            payload: {
              id: now.id,
              fingerprint,
              effect,
              // 本人看过全文后批准：写进知识库的文件不带标记，批准事件记下"已摘"。
              ...(now.payload.provenance ? { provenance_cleared: true } : {}),
            },
          },
          ...judgement,
          ...close,
        ],
        {
          actor: USER_ACTOR,
          actors: [USER_ACTOR, ...judgement.map(() => USER_ACTOR), ...close.map(() => 'hub')],
        },
      )
      if (!written.ok) return written
      await deps.interrupt?.('recorded')
      return ok({ id: now.id, effect })
    })
  }

  return {
    async create(caller, body, recheck) {
      const parsed = suggestionsCreateRequest.safeParse(body)
      if (!parsed.success) {
        return invalid('建议', parsed.error, body, CREATE_KEYS)
      }
      if (parsed.data.kind === 'kb_diff')
        return asInputProblem(await createKbDiff(caller, parsed.data, body, recheck))
      const req = parsed.data
      // 展示与入账用同一份净化后的文字（去掉不可见字符、规范化）。
      // 交付合同会去掉目标首尾空白，先处理再展示、计算摘要与指纹。
      const goal = sanitizeExternal(req.task.goal).trim()
      const why = sanitizeExternal(req.why)
      const target = req.target === undefined ? undefined : sanitizeExternal(req.target)
      // 疑似密钥整条拒绝，只报字段名，不回显内容。
      const secretFields = (
        [
          ['task.goal', goal],
          ['why', why],
          ['target', target],
        ] as const
      ).filter(([, v]) => v !== undefined && containsSpecSecret(v, registeredSecrets))
      if (secretFields.length > 0) {
        return fail(
          'usage',
          'secret_suspected',
          `建议里疑似含有密钥：${secretFields.map(([f]) => f).join('、')}。请删掉密钥再提，不要把密钥写进建议`,
          secretFields.map(([field]) => ({ field, code: 'secret_suspected' })),
        )
      }
      const first = proposerProblem(caller.principal, req.workspace)
      if (first) return first
      // 执行人存在且能进这个项目；约定存在（同步读取）。
      if (req.task.assignee !== undefined) {
        const loaded = await deps.principals(req.task.assignee)
        if (!loaded.ok || !loaded.data.workspaces.includes(req.workspace)) {
          return fail(
            'failure',
            'unknown_role',
            `执行人 ${req.task.assignee} 不存在或不能进项目 ${req.workspace}：换一个执行人，或者不写执行人`,
            { field: 'task.assignee' },
          )
        }
      }
      if (req.task.deliverable !== undefined) {
        const pinned = writtenDeliverable(req.task.deliverable, DEFAULT_DELIVERABLE_NAME)
        if (!pinned.ok) return pinned
      }
      // 最后一次等待：按原凭据重新认定角色；之后到写入都是同步代码。
      const fresh = await recheck()
      if (!fresh.ok) return fresh
      if (fresh.data.kind !== 'role' || fresh.data.principal.id !== caller.principal.id) {
        return fail('failure', 'unauthorized', '未授权')
      }
      const me = fresh.data.principal
      const scope = proposerProblem(me, req.workspace)
      if (scope) return scope
      let fromTask: { id: string; external: boolean } | undefined
      if (req.from_task !== undefined) {
        const found = ledger.roleTaskLookup(req.from_task)
        if (
          !found ||
          !canSeeTask(me, found.task) ||
          found.task.workspace !== req.workspace ||
          found.task.trial_run !== null ||
          found.task.trial_part !== null
        ) {
          return fail('failure', 'not_found', FROM_TASK_HIDDEN_TEXT)
        }
        fromTask = {
          id: req.from_task,
          external: ledger.taskObservation(req.from_task)?.external != null,
        }
      }
      let replacing = false
      // 取代时沿用旧建议"要亲自看"的要求：角色只能更严，不能靠重提一条去掉（add-auto-accept D2）。
      let ownerSignOff = req.task.owner_sign_off
      if (req.replaces !== undefined) {
        const old = ledger.getSuggestion(req.replaces)
        if (!old || !roleSees(me, old) || old.workspace !== req.workspace) return hidden()
        if (old.state !== 'pending') return closed()
        replacing = true
        if (old.payload.kind === 'task' && old.payload.task.owner_sign_off === true) {
          ownerSignOff = true
        }
      }
      // 每角色每项目最多 20 条待批；取代按净增量（旧的同时关掉）。
      if (
        !replacing &&
        ledger.countPendingSuggestions(req.workspace, me.id) >= SUGGESTION_PENDING_MAX
      ) {
        return fail(
          'failure',
          'too_many_suggestions',
          `你在这个项目里已有 ${SUGGESTION_PENDING_MAX} 条建议等使用者处理，先等它们处理完，或用 replaces 取代其中一条`,
        )
      }
      const provenance = deriveProvenance({
        target: 'suggestion',
        by: { id: me.id, reads_external: me.reads_external },
        ...(fromTask ? { from_task: fromTask } : {}),
      })
      let id = newId()
      for (let i = 0; ledger.getSuggestion(id) !== null; i++) {
        if (i >= 5) return fail('failure', 'internal_error', '无法生成不重复的建议编号')
        id = newId()
      }
      const content = {
        workspace: req.workspace,
        by: me.id,
        kind: 'task' as const,
        task: {
          goal,
          ...(req.task.deliverable === undefined ? {} : { deliverable: req.task.deliverable }),
          ...(req.task.assignee === undefined ? {} : { assignee: req.task.assignee }),
          ...(ownerSignOff === undefined ? {} : { owner_sign_off: ownerSignOff }),
        },
        why,
        touches: req.touches,
        ...(target === undefined ? {} : { target }),
        ...(req.from_task === undefined ? {} : { from_task: req.from_task }),
        ...(req.replaces === undefined ? {} : { replaces: req.replaces }),
      }
      const payload = suggestionCreatedPayload.safeParse({
        id,
        ...content,
        ...(provenance ? { provenance } : {}),
        digest: suggestionDigest(content),
      })
      // 净化后变空或超长：按请求不合法处理。
      if (!payload.success) {
        return invalid('建议', payload.error, body, CREATE_KEYS)
      }
      const s = payload.data
      const actor = roleActor(me.id)
      const body_ = [
        `${me.id} 提的建议`,
        `理由：${why}`,
        `涉及：${req.touches.map((t) => TOUCH_TEXT[t]).join('、')}${target === undefined ? '' : `（${target}）`}`,
        ...(req.from_task === undefined ? [] : [`出自任务 ${req.from_task}`]),
      ].join('\n')
      const events: EventInput[] = [
        { type: 'suggestion.created', workspace: req.workspace, payload: s },
        ...(req.replaces === undefined
          ? []
          : [
              {
                type: 'suggestion.superseded' as const,
                workspace: req.workspace,
                payload: { id: req.replaces, by: id },
              },
            ]),
        inboxItemCreated(ledger, {
          workspace: req.workspace,
          payload: {
            item_id: suggestionItemId(id),
            source: 'suggestion',
            source_ref: id,
            title: clipText(`建议：${oneLine(goal, 150)}`, INBOX_TITLE_MAX),
            body: clipText(body_, INBOX_BODY_MAX),
            actions: [],
            ...(provenance ? { provenance } : {}),
          },
        }),
        ...(req.replaces === undefined ? [] : closeItem(req.replaces, 'superseded')),
      ]
      const actors = events.map((e) =>
        e.type === 'suggestion.created' || e.type === 'suggestion.superseded' ? actor : 'hub',
      )
      const written = ledger.appendMany(events, { actor, actors })
      if (!written.ok) return written
      const record = ledger.getSuggestion(id)
      if (!record) return fail('failure', 'internal_error', '建议写入后不可见')
      const reader: SuggestionReader = { kind: 'role', principal: me }
      return ok({
        suggestion: summary(reader, record),
        ...(req.replaces === undefined ? {} : { superseded: req.replaces }),
      })
    },

    list(reader, query) {
      const parsed = suggestionsListRequest.safeParse(query)
      if (!parsed.success) {
        return invalid('查询参数', parsed.error, query, Object.keys(suggestionsListRequest.shape))
      }
      const filter = parsed.data
      const rows =
        reader.kind === 'user'
          ? ledger.listSuggestions(filter)
          : ledger
              .listSuggestions({ ...filter, by: reader.principal.id })
              .filter((s) => roleSees(reader.principal, s))
      return ok({ suggestions: rows.map((s) => summary(reader, s)) })
    },

    async show(reader, id, query) {
      const s = ledger.getSuggestion(id)
      // 先判可见，再看查询参数：看不到与不存在一个出口。
      if (!s || (reader.kind === 'role' && !roleSees(reader.principal, s))) return hidden()
      const parsed = suggestionsShowRequest.safeParse(query)
      if (!parsed.success) {
        return invalid('查询参数', parsed.error, query, Object.keys(suggestionsShowRequest.shape))
      }
      // 知识差异的效果（提交号）只给本人（D5"看"）。
      const effectShown = s.effect && (reader.kind === 'user' || s.effect.kind === 'task')
      const revert = revertViewOf(s, reader.kind === 'user')
      const base = {
        suggestion: summary(reader, s),
        content: await contentView(reader, s),
        ...(effectShown && s.effect ? { effect: s.effect } : {}),
        ...(revert === null ? {} : { revert }),
      }
      if (reader.kind === 'role') return ok({ ...base, by_in_scope: true })
      // 本人：提议人此刻还在不在这个项目；待批的给出这一组合的指纹。
      const by = await deps.principals(s.by)
      const byInScope = by.ok && by.data.workspaces.includes(s.workspace)
      if (s.state !== 'pending') {
        const impact = await revertImpactOf(s)
        if (!impact.ok) return impact
        return ok({
          ...base,
          by_in_scope: byInScope,
          ...(impact.data === null ? {} : { revert_impact: impact.data }),
        })
      }
      if (isKbDiffSuggestion(s)) {
        // 知识差异只有一种"组合"：显示的那份；不收换执行人、约定、只读的查询参数。
        if (Object.keys(parsed.data).length > 0) {
          return fail('usage', 'invalid_arguments', '知识修改没有可换的执行人、交付约定或只读', [])
        }
        const review = await reviewOf(kbDeps, s.payload, kbRecord(s))
        // 历史对不上、已经写进去的，状态本身就说清了，不再给没自动生效的原因。
        const why =
          review.state === 'ready' || review.state === 'base_changed'
            ? await auto.blockOf(id)
            : null
        // 等待期间可能已被批准、驳回或取代：按此刻的状态重来一遍。
        if (stopped()) return busy()
        const now = ledger.getSuggestion(id)
        if (now?.state !== 'pending') return this.show(reader, id, query)
        return ok({
          ...base,
          by_in_scope: byInScope,
          kb_review: { ...review, ...(why === null ? {} : { auto: why }) },
        })
      }
      if (!isTaskSuggestion(s)) return hidden()
      const explicit =
        parsed.data.assignee !== undefined ||
        parsed.data.deliverable !== undefined ||
        parsed.data.readonly !== undefined ||
        parsed.data.owner_sign_off !== undefined
      const cand = await candidateOf(s, parsed.data)
      if (!cand.ok) {
        // 本人点名的组合不成立时报原因；缺省组合不成立时照常显示建议，不给指纹（换一个执行人或约定再取）。
        return explicit ? cand : ok({ ...base, by_in_scope: byInScope })
      }
      const c = cand.data
      return ok({
        ...base,
        by_in_scope: byInScope,
        candidate: {
          assignee: c.choice,
          assignee_kind: c.assignee?.kind ?? null,
          deliverable: { name: c.pinned.name, version: c.pinned.version },
          readonly: c.readonly,
          owner_sign_off: c.owner_sign_off,
          goal: s.payload.task.goal,
          fingerprint: c.fingerprint,
        },
      })
    },

    async approve(id, body) {
      const s0 = ledger.getSuggestion(id)
      if (!s0) return hidden()
      if (isKbDiffSuggestion(s0)) return asInputProblem(await approveKbDiffSuggestion(s0, body))
      // 任务建议：没写执行人、只读的按不指派、可改动（与命令行的缺省一致）。
      const parsedTask = taskSuggestionApproveRequest.safeParse(
        body !== null && typeof body === 'object' && !Array.isArray(body)
          ? { assignee: 'none', readonly: false, ...body }
          : body,
      )
      if (!parsedTask.success) {
        return invalid('批准请求', parsedTask.error, body, APPROVE_KEYS)
      }
      const req = parsedTask.data
      if (!isTaskSuggestion(s0)) return hidden()
      const s = s0
      if (s.state !== 'pending') return closed()
      // 先按本人选的组合重算：组合或文件变了先报 suggestion_changed，再走指派检查。
      const cand = await candidateOf(s, req)
      if (!cand.ok) return cand
      if (cand.data.fingerprint !== req.fingerprint) return changed()
      const assigneeId = assigneeOfChoice(cand.data.choice)
      const readonly = cand.data.readonly
      const ownerSignOff = cand.data.owner_sign_off
      const created = await deps.delivery.createTask(
        {
          goal: s.payload.task.goal,
          workspace: s.workspace,
          context: [
            `suggestion:${s.id}`,
            ...(s.payload.from_task === undefined ? [] : [`task:${s.payload.from_task}`]),
          ],
          ...(assigneeId === null ? {} : { assignee: assigneeId }),
          ...(readonly ? { readonly: true } : {}),
          owner_sign_off: ownerSignOff,
        },
        {
          caller: USER_CALLER,
          suggestion: {
            mark: { id: s.id, fingerprint: req.fingerprint },
            // 写入前的同步段：用建任务实际读到的执行人与约定副本再算一次，建议还待批。
            verify: (assigned, pinned) => {
              const now = ledger.getSuggestion(s.id)
              if (now?.state !== 'pending' || !isTaskSuggestion(now)) return closed()
              return fingerprintOf(now, assigned, pinned, readonly, ownerSignOff) ===
                req.fingerprint
                ? ok(null)
                : changed()
            },
            after: (taskId) => {
              const close = closeItem(s.id, 'approved')
              return {
                events: [
                  {
                    type: 'suggestion.approved',
                    workspace: s.workspace,
                    payload: {
                      id: s.id,
                      fingerprint: req.fingerprint,
                      effect: { kind: 'task', task: taskId, readonly },
                      // 本人看过全文后批准：建出的任务不带标记，批准事件记下"已摘"。
                      ...(s.payload.provenance ? { provenance_cleared: true } : {}),
                    },
                  },
                  ...close,
                ],
                actors: [USER_ACTOR, ...close.map(() => 'hub')],
              }
            },
          },
        },
      )
      if (!created.ok) return created
      if (!('task' in created.data))
        return fail('failure', 'internal_error', '批准建议开出来的不是任务')
      return ok({ id: s.id, effect: { kind: 'task', task: created.data.task.id, readonly } })
    },

    async reject(id, body) {
      const parsed = suggestionsRejectRequest.safeParse(body)
      if (!parsed.success) {
        return invalid('驳回请求', parsed.error, body, Object.keys(suggestionsRejectRequest.shape))
      }
      const s = ledger.getSuggestion(id)
      if (!s) return hidden()
      if (s.state !== 'pending') return closed()
      const { reason, verdict } = parsed.data
      if (s.lane === 'auto' ? verdict === undefined : verdict !== undefined) {
        return fail(
          'usage',
          'invalid_arguments',
          s.lane === 'auto'
            ? `驳回这份修改要选一个原因：${REJECT_VERDICTS.map((v) => `${v}（${REJECT_VERDICT_TEXT[v]}）`).join('、')}`
            : '只有按规则可以自动生效的知识修改，驳回时才要选原因；这一条不用选',
          [{ field: 'verdict', code: 'invalid_field', message: '驳回的原因不合要求' }],
        )
      }
      if (isKbDiffSuggestion(s)) {
        // 知识差异：持统一写锁，先按批准标记确认它没有已完成的提交（D5），驳回只写账本。
        return lockedSettled(async () => {
          // 等锁期间可能已被批准、取代：先按此刻的状态判。
          if (ledger.getSuggestion(id)?.state !== 'pending') return closed()
          const problem = await closableProblem(kbDeps, kbRecord(s))
          if (problem) return problem
          const counted = verdict === 'wrong' && (await (await auto.countable(s))())
          if (stopped()) return busy()
          return rejectNow(id, reason, verdict === undefined ? undefined : { verdict, counted })
        })
      }
      return rejectNow(id, reason)
    },

    async revert(id, body) {
      const parsed = suggestionsRevertRequest.safeParse(body)
      if (!parsed.success) {
        return invalid('退回请求', parsed.error, body, ['kind', 'note', 'resume'])
      }
      if (!ledger.getSuggestion(id)) return hidden()
      return lockedSettled((lock) => revertNow(id, parsed.data, lock))
    },

    autoApply: () => auto.status(),
    async setAutoApply(body) {
      const parsed = autoApplySetRequest.safeParse(body)
      if (!parsed.success) return invalid('开关请求', parsed.error, body, ['state'])
      return lockedSettled(async () => auto.set(parsed.data.state))
    },
    settle: () => lockedSettled(async () => ok(null)),
    held: (itemId) =>
      itemId.startsWith(suggestionItemId('')) &&
      auto.held(itemId.slice(suggestionItemId('').length)),
  }
}
