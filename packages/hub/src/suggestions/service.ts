import { randomBytes } from 'node:crypto'
import {
  ASSIGNEE_FIX,
  type Caller,
  canSeeTask,
  clipText,
  containsSpecSecret,
  DEFAULT_DELIVERABLE_NAME,
  deriveProvenance,
  type ExitReader,
  externalExit,
  fail,
  hideSecrets,
  INBOX_BODY_MAX,
  INBOX_TITLE_MAX,
  type InboxConfig,
  invalidArgumentsFailure,
  loadDeliverable,
  ok,
  type PinnedDeliverable,
  type Principal,
  quotedCapability,
  type RegisteredSecrets,
  type Result,
  resolveInboxLevel,
  roleActor,
  SUGGESTION_PENDING_MAX,
  type SuggestionCreated,
  type SuggestionTouch,
  sanitizeExternal,
  suggestionCreatedPayload,
  suggestionDigest,
  suggestionFingerprint,
  type suggestionsApproveData,
  suggestionsApproveRequest,
  type suggestionsCreateData,
  suggestionsCreateRequest,
  type suggestionsListData,
  suggestionsListRequest,
  type suggestionsRejectData,
  suggestionsRejectRequest,
  type suggestionsShowData,
  suggestionsShowRequest,
  USER_ACTOR,
} from '@raindown/core'
import type { z } from 'zod'
import type { DeliveryService } from '../delivery/service.ts'
import type { EventInput, LedgerStore, SuggestionRecord } from '../ledger/store.ts'
import { USER_CALLER } from '../principals/caller.ts'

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
  /** 收件箱级别配置（建议缺省 Decide）。 */
  levels: () => Pick<InboxConfig, 'levels'>
  newId?: () => string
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
  reject(id: string, body: unknown): Result<SuggestionsRejectData>
}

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

/** 指纹（D13）：这一组合最终要建的任务的全部内容；执行人取此刻的角色文件。 */
export function fingerprintOf(
  s: Pick<SuggestionRecord, 'id' | 'workspace' | 'payload'>,
  assignee: Principal | null,
  pinned: Pick<PinnedDeliverable, 'name' | 'version'>,
  readonly: boolean,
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
  function contentView(reader: SuggestionReader, s: SuggestionRecord): SuggestionCreated {
    const r = exitReader(reader)
    const mark = s.payload.provenance
    const exit = (text: string) => externalExit(r, { text, provenance: mark, object: s.id })
    return {
      ...s.payload,
      task: { ...s.payload.task, goal: exit(s.payload.task.goal) },
      why: exit(s.payload.why),
      ...(s.payload.target === undefined ? {} : { target: exit(s.payload.target) }),
    }
  }

  function summary(reader: SuggestionReader, s: SuggestionRecord) {
    return {
      id: s.id,
      workspace: s.workspace,
      by: s.by,
      kind: 'task' as const,
      title: externalExit(exitReader(reader), {
        text: oneLine(s.payload.task.goal, 120),
        provenance: s.payload.provenance,
        object: s.id,
      }),
      state: s.state,
      created_at: s.created_at,
      external: s.payload.provenance !== undefined,
    }
  }

  /** 候选组合（只给本人）：执行人此刻的角色文件、约定副本、只读，算出展示内容与指纹。 */
  async function candidateOf(
    s: SuggestionRecord,
    choice: {
      assignee?: string | undefined
      deliverable?: string | undefined
      readonly?: boolean | undefined
    },
  ): Promise<
    Result<{
      choice: string
      assignee: Principal | null
      pinned: PinnedDeliverable
      readonly: boolean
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
    const name = choice.deliverable ?? s.payload.task.deliverable ?? DEFAULT_DELIVERABLE_NAME
    const pinned = loadDeliverable(home, name, { registeredSecrets })
    if (!pinned.ok) return pinned
    const readonly = choice.readonly ?? false
    return ok({
      choice: picked,
      assignee,
      pinned: pinned.data,
      readonly,
      fingerprint: fingerprintOf(s, assignee, pinned.data, readonly),
    })
  }

  /** 关条目：条目还开着才写（本人可能已经在收件箱里忽略了它）。 */
  function closeItem(id: string, reason: 'approved' | 'rejected' | 'superseded'): EventInput[] {
    const item = ledger.getInboxItem(suggestionItemId(id))
    if (item?.state !== 'open') return []
    return [
      {
        type: 'inbox.item_closed',
        payload: {
          item_id: suggestionItemId(id),
          reason,
          ...(reason === 'superseded' ? {} : { cause_actor: USER_ACTOR }),
        },
      },
    ]
  }

  return {
    async create(caller, body, recheck) {
      const parsed = suggestionsCreateRequest.safeParse(body)
      if (!parsed.success) {
        return invalid('建议', parsed.error, body, Object.keys(suggestionsCreateRequest.shape))
      }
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
        const pinned = loadDeliverable(home, req.task.deliverable, { registeredSecrets })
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
      if (req.replaces !== undefined) {
        const old = ledger.getSuggestion(req.replaces)
        if (!old || !roleSees(me, old) || old.workspace !== req.workspace) return hidden()
        if (old.state !== 'pending') return closed()
        replacing = true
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
        return invalid('建议', payload.error, body, Object.keys(suggestionsCreateRequest.shape))
      }
      const s = payload.data
      const actor = roleActor(me.id)
      const body_ = [
        `${me.name && me.name !== me.id ? `角色 ${me.name}（${me.id}）` : `角色 ${me.id} `}提的`,
        `理由：${why}`,
        `涉及：${req.touches.map((t) => TOUCH_TEXT[t]).join('、')}${target === undefined ? '' : `（${target}）`}`,
        ...(req.from_task === undefined ? [] : [`来自任务 ${req.from_task}`]),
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
        {
          type: 'inbox.item_created',
          workspace: req.workspace,
          payload: {
            item_id: suggestionItemId(id),
            level: resolveInboxLevel(deps.levels(), {
              source: 'suggestion',
              workspace: req.workspace,
            }),
            source: 'suggestion',
            source_ref: id,
            title: clipText(`建议：${oneLine(goal, 150)}`, INBOX_TITLE_MAX),
            body: clipText(body_, INBOX_BODY_MAX),
            actions: [],
            ...(provenance ? { provenance } : {}),
          },
        },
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
      const base = {
        suggestion: summary(reader, s),
        content: contentView(reader, s),
        ...(s.effect ? { effect: s.effect } : {}),
      }
      if (reader.kind === 'role') return ok({ ...base, by_in_scope: true })
      // 本人：提议人此刻还在不在这个项目；待批的给出这一组合的指纹。
      const by = await deps.principals(s.by)
      const byInScope = by.ok && by.data.workspaces.includes(s.workspace)
      if (s.state !== 'pending') return ok({ ...base, by_in_scope: byInScope })
      const explicit =
        parsed.data.assignee !== undefined ||
        parsed.data.deliverable !== undefined ||
        parsed.data.readonly !== undefined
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
          goal: s.payload.task.goal,
          fingerprint: c.fingerprint,
        },
      })
    },

    async approve(id, body) {
      const parsed = suggestionsApproveRequest.safeParse(body)
      if (!parsed.success) {
        return invalid('批准请求', parsed.error, body, Object.keys(suggestionsApproveRequest.shape))
      }
      const req = parsed.data
      const s = ledger.getSuggestion(id)
      if (!s) return hidden()
      if (s.state !== 'pending') return closed()
      // 先按本人选的组合重算：组合或文件变了先报 suggestion_changed，再走指派检查。
      const cand = await candidateOf(s, req)
      if (!cand.ok) return cand
      if (cand.data.fingerprint !== req.fingerprint) return changed()
      const assigneeId = assigneeOfChoice(cand.data.choice)
      const readonly = cand.data.readonly
      const created = await deps.delivery.createTask(
        {
          goal: s.payload.task.goal,
          workspace: s.workspace,
          deliverable: cand.data.pinned.name,
          context: [
            `suggestion:${s.id}`,
            ...(s.payload.from_task === undefined ? [] : [`task:${s.payload.from_task}`]),
          ],
          ...(assigneeId === null ? {} : { assignee: assigneeId }),
          ...(readonly ? { readonly: true } : {}),
        },
        {
          caller: USER_CALLER,
          suggestion: {
            mark: { id: s.id, fingerprint: req.fingerprint },
            // 写入前的同步段：用建任务实际读到的执行人与约定副本再算一次，建议还待批。
            verify: (assigned, pinned) => {
              const now = ledger.getSuggestion(s.id)
              if (now?.state !== 'pending') return closed()
              return fingerprintOf(now, assigned, pinned, readonly) === req.fingerprint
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
      return ok({ id: s.id, effect: { kind: 'task', task: created.data.task.id, readonly } })
    },

    reject(id, body) {
      const parsed = suggestionsRejectRequest.safeParse(body)
      if (!parsed.success) {
        return invalid('驳回请求', parsed.error, body, Object.keys(suggestionsRejectRequest.shape))
      }
      const s = ledger.getSuggestion(id)
      if (!s) return hidden()
      if (s.state !== 'pending') return closed()
      const close = closeItem(id, 'rejected')
      const written = ledger.appendMany(
        [
          {
            type: 'suggestion.rejected',
            workspace: s.workspace,
            payload: {
              id,
              ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
            },
          },
          ...close,
        ],
        { actor: USER_ACTOR, actors: [USER_ACTOR, ...close.map(() => 'hub')] },
      )
      if (!written.ok) return written
      return ok({ id, state: 'rejected' as const })
    },
  }
}
