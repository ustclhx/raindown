import {
  type AddRoleData,
  type AddRoleRequest,
  type AffectedGroup,
  type AffectedTasksView,
  applyWakeEdit,
  checkPrincipalRemovable,
  createPrincipal,
  type EditRoleData,
  type EditRoleRequest,
  editPrincipal,
  fail,
  type HubTokenView,
  type IssueRoleCredentialData,
  type IssueRoleCredentialRequest,
  type ListRolesData,
  listPrincipals,
  ok,
  type Principal,
  type PrincipalKind,
  type PrincipalProblem,
  READS_EXTERNAL_FIXED_MESSAGE,
  type RemoveRoleData,
  type Result,
  type RevokeRoleCredentialData,
  type RevokeTokenData,
  type RoleCredentialView,
  type RoleSummaryView,
  readPrincipal,
  redactSecrets,
  removePrincipalFile,
  type ShowRoleData,
  sameModel,
  type WakeConfig,
  type WakeEditInput,
  type WakeRecentRecord,
  wakeCleared,
} from '@raindown/core'
import { pick } from '../connect/store.ts'
import type { LedgerStore } from '../ledger/store.ts'
import type { HubTokenStore } from '../server/tokens.ts'
import { closeRoleTrials, type TrialLedger } from './trial.ts'

/**
 * 角色管理（add-role-claims D2、D3、D16）：建、改、删、列出角色，撤销角色凭据。都只给使用者本人，
 * 由路由挂 `userOnly`。角色文件与凭据的写入都排在登记表的同一条写入队列里（`tokens.exclusive`），
 * 两个请求同时到达也不会撞上 config 仓库的索引锁。
 *
 * 删除、撤销最后一份凭据、缩小项目范围都不放回或改派它手里的任务，只按组列出来交给使用者处理。
 * 删除角色时按取代规则结束它没结束的试单（D13）；正常任务不动。
 * 角色凭据只经 `issueCredential` 签发，明文只出现在那一次的返回里和凭据文件中。
 */

export interface PrincipalServiceDeps {
  home: string
  tokens: HubTokenStore
  ledger: Pick<LedgerStore, 'roleCredentialEvidence' | 'roleHeldTasks'> &
    Pick<TrialLedger, 'appendMany' | 'trialRun' | 'roleOpenTrialRuns'>
  /**
   * 这个角色最近的叫醒记录（add-bot-access D12，取自叫醒发送器的 `recent`，不含设置指纹）。
   * 只出现在本人看的 `show` 里；不提供时为空。
   */
  recentWakes?: (id: string) => WakeRecentRecord[]
  /** 它是哪几个项目的总入口（add-conversation D10）。 */
  entryOf: (id: string) => string[]
  /** 角色文件经官方入口写成之后（加、改、删）：自动化的定时规则立即重新核对（第 4 节）。 */
  onWritten?: () => void
  /** 角色文件删掉之后：绑到它的专用地址不能再用，没走完的登录一起清掉（add-bot-connect D1）。在写入队列里调用。 */
  onRemoved?: (id: string) => Promise<void>
}

/** 哪几个填不了：`now` 是别处已经登记的那个，没有就是写法不对，看 `message`。 */
export type ModelsRefused = Record<string, { now?: string; message: string }>

export interface PrincipalService {
  list(): Promise<Result<ListRolesData>>
  show(id: string): Promise<Result<ShowRoleData>>
  add(req: AddRoleRequest): Promise<Result<AddRoleData>>
  edit(id: string, req: EditRoleRequest): Promise<Result<EditRoleData>>
  /**
   * 给还没填过模型的几个角色填上（add-flows D12，选人时当场填）。先现读每个角色文件全部核一遍，有一个填不了就一个都
   * 不写，返回 `models_refused`（`ModelsRefused`）；已经登记成一样的算填好了。
   */
  fillModels(models: Readonly<Record<string, string>>): Promise<Result<null>>
  remove(id: string): Promise<Result<RemoveRoleData>>
  /**
   * 签发一份角色凭据（D3）：角色记录唯一的产生途径。在写入队列里先现读角色文件、按 D2 的依据核对类别
   * （第 1 步），再由登记表完成第 2–5 步。`human` 只出代交凭据，`automated` 只出角色凭据。
   */
  issueCredential(
    id: string,
    req: IssueRoleCredentialRequest,
    /** 填请求头接入签的（add-bot-connect D17）；接口和手动签发都不给，请求里也填不了。 */
    opts?: { trialFirst: true },
  ): Promise<Result<IssueRoleCredentialData>>
  /**
   * 此刻能不能给这个角色签发凭据（D2、D3 第 1 步）：现读角色文件，存在、合法，类别与能不能读外部内容和依据一致。
   * 手填的和登录签发的用同一个判断；在写入队列里调用。
   */
  issuable(id: string): Promise<Result<Principal>>
  revokeCredential(id: string): Promise<Result<RevokeRoleCredentialData>>
  /**
   * 撤销一条登记记录并给角色凭据算出受影响的任务（D3 的同一个撤销过程）：`hub token revoke` 与
   * `role credential revoke` 都调用它，入口只做出参映射。普通令牌的结果与以前相同。
   */
  revokeToken(id: string): Promise<Result<RevokeTokenData>>
  /** 给网页上只起了名字的 bot 定一个没用过的标识：现在没有这个角色，以前也没签发过。 */
  freshId(): Promise<string>
  /**
   * 这个标识已有依据固定下来的类别（D2）：登记表里的签发记录（含已撤销的），或账本里用角色凭据写入的事实。
   * 都没有时为 null，任何类别都允许。
   */
  kindEvidence(id: string): PrincipalKind | null
  /**
   * 这个标识已经固定下来的事实（D2；add-observations-and-triage D12），与 `kindEvidence` 同一个依据：
   * 按 D11 取首次签发记录（含已撤销的），没有才取账本的第一份凭据快照。旧记录缺字段按否。
   */
  evidence(id: string): { kind: PrincipalKind; reads_external: boolean } | null
  /**
   * 这个标识名下全部凭据（含已撤销的）最近一次调用中枢的时间里最晚的那个；只读登记表，
   * 不依赖角色文件还在（删除角色之后任务页的换手区仍要显示）。没有任何记录时为 null。
   */
  lastUsedAt(id: string): string | null
  /**
   * 只读：这个角色已经没有有效凭据时，它手里要使用者安排的普通任务（与撤销最后一份、删除时的分组相同）；
   * 还有有效凭据时为空。撤销重试成功、删除只成功一部分时，网页用它把任务列出来。
   * 普通的重复撤销仍按"这次才变为撤销的才算最后一份"返回空分组，不受影响。
   */
  affectedWithoutCredentials(id: string): AffectedTasksView
}

const KIND_TEXT: Record<PrincipalKind, string> = {
  human: '人带着的 agent',
  automated: '自动化',
}

const GROUP_ACTIONS: Record<AffectedGroup, AffectedTasksView[number]['actions']> = {
  running: ['takeover', 'reassign'],
  blocked: ['takeover', 'reassign'],
  verifying: ['takeover', 'reassign'],
  expired: ['takeover', 'reassign'],
  assigned: ['change_assignee'],
}
const GROUP_ORDER: readonly AffectedGroup[] = [
  'running',
  'blocked',
  'verifying',
  'expired',
  'assigned',
]

/** 请求里的叫醒选项（D16 的操作输入字段）；其余字段照旧交给角色文件的写入。 */
function splitWake<T extends WakeEditInput>(
  req: T,
): { wake: WakeEditInput; rest: Omit<T, keyof WakeEditInput> } {
  const {
    wake_url,
    wake_auth,
    wake_no_auth,
    wake_headers,
    wake_body,
    wake_command,
    wake_arg,
    wake_self,
    pickup_minutes,
    ...rest
  } = req
  return {
    wake: {
      wake_url,
      wake_auth,
      wake_no_auth,
      wake_headers,
      wake_body,
      wake_command,
      wake_arg,
      wake_self,
      pickup_minutes,
    },
    rest,
  }
}

/** 保存后的叫醒方式给本人看：自己来为 null。 */
const wakeOf = (wake: WakeConfig | undefined): WakeConfig | null =>
  wake === undefined ? null : structuredClone(wake)

export function createPrincipalService(deps: PrincipalServiceDeps): PrincipalService {
  const { home, tokens, ledger } = deps

  const evidence = (id: string): { kind: PrincipalKind; reads_external: boolean } | null => {
    return tokens.issuedEvidence(id) ?? ledger.roleCredentialEvidence(id)
  }
  const kindEvidence = (id: string): PrincipalKind | null => evidence(id)?.kind ?? null

  const credentialView = (t: HubTokenView): RoleCredentialView => ({
    id: t.id,
    kind: t.role?.kind ?? 'automated',
    delegate: t.role?.delegate ?? false,
    issued_at: t.issued_at,
    ...(t.note === undefined ? {} : { note: t.note }),
    last_used_at: t.last_used_at,
    revoked_at: t.revoked_at,
    // 登录签发的没有文件（add-bot-connect D7）。
    ...(tokens.active(t.id)?.trial_first ? { trial_first: true as const } : {}),
    file: t.revoked_at === null && !tokens.loginIssued(t.id) ? tokens.credentialPath(t.id) : null,
  })

  const lastUsedAt = (id: string): string | null => {
    const used = tokens
      .roleCredentials(id)
      .map((c) => c.last_used_at)
      .filter((t): t is string => t !== null)
    return used.length > 0 ? (used.sort().at(-1) as string) : null
  }

  const summary = (
    id: string,
    role: Principal | null,
    problems: PrincipalProblem[],
  ): RoleSummaryView => ({
    id,
    role,
    problems,
    active_credentials: tokens.roleCredentials(id).filter((c) => c.revoked_at === null).length,
    last_used_at: lastUsedAt(id),
  })

  /** 这个角色手里的普通任务按组列出；给了 `workspaces` 时只列这些项目里的。空组不出现。 */
  const affected = (id: string, workspaces?: readonly string[]): AffectedTasksView => {
    const groups = new Map<AffectedGroup, AffectedTasksView[number]['tasks']>()
    for (const { task, via, due_at } of ledger.roleHeldTasks(id)) {
      if (workspaces && !workspaces.includes(task.workspace)) continue
      const group: AffectedGroup | null =
        via === 'expired'
          ? 'expired'
          : via === 'assigned'
            ? 'assigned'
            : task.status === 'running' || task.status === 'blocked' || task.status === 'verifying'
              ? task.status
              : null
      if (!group) continue
      const list = groups.get(group) ?? []
      list.push({ id: task.id, goal: task.contract.goal, status: task.status, due_at })
      groups.set(group, list)
    }
    return GROUP_ORDER.flatMap((group) => {
      const list = groups.get(group)
      return list ? [{ group, actions: [...GROUP_ACTIONS[group]], tasks: list }] : []
    })
  }

  const notFound = (id: string): Result<never> =>
    fail('failure', 'role_not_found', `没有角色 ${redactSecrets(id)}`)

  const revokeToken = async (id: string): Promise<Result<RevokeTokenData>> => {
    const before = tokens.list().find((t) => t.id === id)
    // 撤掉的是最后一份有效凭据（这次才从有效变为撤销）时，列出它手里的任务。
    // 在撤销之前同步判断、中间不 await：同时撤两份时只有后一份算"最后一份"（tokens.revoke 同步改内存）。
    const last =
      before?.role !== undefined &&
      before.revoked_at === null &&
      tokens.roleCredentials(before.role.id).every((c) => c.id === id || c.revoked_at !== null)
    const revoked = await tokens.revoke(id)
    if (!revoked.ok || !before?.role) return revoked
    return ok({ ...revoked.data, affected: last ? affected(before.role.id) : [] })
  }

  /** 删除角色时没删掉的凭据文件，写进结果和失败说明。 */
  const leftNotice = (paths: readonly string[]) =>
    paths.length === 0
      ? ''
      : `。凭据已全部撤销，以下凭据文件没能删除，请手动删除它们：\n${paths.join('\n')}`

  /** 写成功之后通知一声（定时规则立即核对，不等 30 秒的清扫）。 */
  const notify = async <T>(r: Promise<Result<T>>): Promise<Result<T>> => {
    const done = await r
    if (done.ok) deps.onWritten?.()
    return done
  }

  const service: PrincipalService = {
    kindEvidence,
    evidence,
    async freshId() {
      for (;;) {
        const id = `bot-${pick('23456789abcdefghjkmnpqrstuvwxyz', 6)}`
        if (evidence(id) === null && (await readPrincipal(home, id)).state === 'absent') return id
      }
    },
    lastUsedAt,
    affectedWithoutCredentials: (id) =>
      tokens.roleCredentials(id).some((c) => c.revoked_at === null) ? [] : affected(id),

    async list() {
      // 目录不存在是还没有角色；目录异常或读不了要如实报错，不能当成没有角色。
      const unreadable = () =>
        fail(
          'failure',
          'read_failed',
          '角色目录 config/principals 没有读出来，请运行 raindown doctor 查看原因',
        )
      let listed: Awaited<ReturnType<typeof listPrincipals>>
      try {
        listed = await listPrincipals(home)
      } catch {
        return unreadable()
      }
      if (listed.dir.state === 'unsafe') return unreadable()
      const { entries } = listed
      return ok({
        roles: entries.map((e) =>
          e.ok
            ? summary(e.id, e.principal, [])
            : summary(e.id ?? e.file.slice(0, -'.yaml'.length), null, e.problems),
        ),
      })
    },

    async show(id) {
      const read = await readPrincipal(home, id)
      if (read.state === 'absent') return notFound(id)
      return ok({
        role:
          read.state === 'ok' ? summary(id, read.principal, []) : summary(id, null, read.problems),
        credentials: tokens.roleCredentials(id).map(credentialView),
        // 叫醒设置与最近记录只在这个本人专用的响应里（D7、D12）。
        wake: read.state === 'ok' ? wakeOf(read.principal.wake) : null,
        recent_wakes: deps.recentWakes?.(id) ?? [],
        entry_of: deps.entryOf(id),
      })
    },

    add(req) {
      const { wake: wakeInput, rest } = splitWake(req)
      const { id, ...input } = rest
      // 叫醒选项按 D7 的编辑语义组装（新建时没有旧值）；用法错误在写文件之前返回。
      const wake = applyWakeEdit(undefined, wakeInput)
      if (!wake.ok) return Promise.resolve(wake)
      return tokens.exclusive(async () => {
        const created = await createPrincipal(
          home,
          id,
          { ...input, ...(wake.data ? { wake: wake.data } : {}) },
          evidence,
        )
        return created.ok ? ok({ role: created.data, wake: wakeOf(created.data.wake) }) : created
      })
    },

    edit(id, req) {
      const { wake: wakeInput, rest } = splitWake(req)
      return tokens.exclusive(async () => {
        // 旧值取此刻合法的角色文件（只改时长要沿用原目标）；文件不合法时按没有叫醒方式处理。
        const current = await readPrincipal(home, id)
        const wake = applyWakeEdit(
          current.state === 'ok' ? current.principal.wake : undefined,
          wakeInput,
        )
        if (!wake.ok) {
          if (current.state === 'absent') return notFound(id)
          return wake
        }
        const edited = await editPrincipal(
          home,
          id,
          { ...rest, ...(wake.data === undefined ? {} : { wake: wake.data }) },
          evidence,
        )
        if (!edited.ok) return edited
        const { before, after } = edited.data
        const dropped = before
          ? before.workspaces.filter((ws) => !after.workspaces.includes(ws))
          : []
        // 换掉目标时一起清掉的请求头和正文要说出来，好让本人重填（add-bot-connect D15）。
        const cleared = wakeCleared(before?.wake, after.wake, wakeInput)
        return ok({
          role: after,
          wake: wakeOf(after.wake),
          ...(cleared === null ? {} : { wake_cleared: cleared }),
          affected: dropped.length > 0 ? affected(id, dropped) : [],
        })
      })
    },

    fillModels(models) {
      return tokens.exclusive(async () => {
        const refused: ModelsRefused = {}
        const todo: [string, string][] = []
        for (const [id, model] of Object.entries(models)) {
          const current = await readPrincipal(home, id)
          const now = current.state === 'ok' ? current.principal.model : undefined
          if (now !== undefined) {
            if (!sameModel(now, model))
              refused[id] = { now, message: `${id} 的模型已经登记成 ${now} 了` }
            continue
          }
          const checked = await editPrincipal(home, id, { model }, evidence, true)
          if (checked.ok) todo.push([id, model])
          else {
            const [first] =
              (checked.error.details as { problems?: { message: string }[] } | undefined)
                ?.problems ?? []
            refused[id] = { message: first?.message ?? checked.error.message }
          }
        }
        if (Object.keys(refused).length > 0)
          return fail('failure', 'models_refused', '有模型填不了，一个都没有写', refused)
        for (const [id, model] of todo) {
          const edited = await editPrincipal(home, id, { model }, evidence)
          if (!edited.ok) return edited
        }
        return ok(null)
      })
    },

    remove(id) {
      return tokens.exclusive(async (tx) => {
        if ((await readPrincipal(home, id)).state === 'absent') return notFound(id)
        // 能预先发现的冲突（角色文件有已暂存的改动、仓库检查不了）在撤销凭据之前就停下。
        const removable = await checkPrincipalRemovable(home, id)
        if (!removable.ok) return removable
        const records = tokens.roleCredentials(id)
        const active = records.filter((c) => c.revoked_at === null).map((c) => c.id)
        // D2 的删除次序：全部凭据先在内存里失效并整体落盘；落盘失败就停止，角色文件保留。
        // 已撤销的记录也一起过一遍，把上一次删除没清完的凭据文件清掉（文件不存在不算错）。
        const batch = await tx.revoke(
          records.map((c) => c.id),
          { stopIfUnsaved: true },
        )
        if (!batch.saved) {
          return fail(
            'failure',
            'hub_tokens_write_failed',
            `角色 ${id} 没有删除：它的凭据已在本次运行中失效，但没能写进登记表，中枢重启后可能恢复；角色文件还在，请重试删除`,
          )
        }
        const left = batch.outcomes.flatMap((o) =>
          o.credential_file && !o.credential_file.removed && o.credential_file.path !== null
            ? [o.credential_file.path]
            : [],
        )
        // D13：凭据撤销并落盘之后，在一笔账本事务里按取代规则结束它没结束的试单；成功才删角色文件。
        const closed = closeRoleTrials(ledger, id)
        if (!closed.ok) {
          return fail(
            closed.error.kind,
            closed.error.code,
            `角色 ${id} 没有删除：它的凭据已经全部撤销，但没能结束它还没做完的练习任务；角色文件还在，请重试删除${leftNotice(left)}`,
            { revoked: active, files_not_removed: left },
          )
        }
        const list = affected(id)
        const removed = await removePrincipalFile(home, id)
        if (!removed.ok) {
          return fail(
            removed.error.kind,
            removed.error.code,
            `${removed.error.message}${leftNotice(left)}`,
            { files_not_removed: left },
          )
        }
        await deps.onRemoved?.(id)
        return ok({ id, revoked: active, files_not_removed: left, affected: list })
      })
    },

    revokeToken,

    async issuable(id) {
      const read = await readPrincipal(home, id)
      if (read.state === 'absent') return notFound(id)
      if (read.state === 'invalid') {
        return fail(
          'failure',
          'invalid_role',
          `角色 ${id} 的文件有问题，凭据未签发；请先改好角色文件`,
          { problems: read.problems },
        )
      }
      const { kind, reads_external } = read.principal
      const fixed = evidence(id)
      if (fixed !== null && fixed.kind !== kind) {
        return fail(
          'failure',
          'role_kind_immutable',
          `角色 ${id} 以前按"${KIND_TEXT[fixed.kind]}"签发过凭据或用凭据写过记录，现在文件里是"${KIND_TEXT[kind]}"，凭据未签发；请把角色文件的类别改回去，或换一个新标识`,
        )
      }
      // 能不能读外部内容从第一次签发起固定（add-observations-and-triage D11）：手改后重签不行。
      if (fixed !== null && fixed.reads_external !== reads_external) {
        return fail(
          'failure',
          'invalid_role',
          `角色 ${id} 的文件里"能不能读外部内容"与第一次签发凭据时不一样，凭据未签发。${READS_EXTERNAL_FIXED_MESSAGE}`,
          { problems: [{ path: 'reads_external', message: READS_EXTERNAL_FIXED_MESSAGE }] },
        )
      }
      return ok(read.principal)
    },

    issueCredential(id, req, opts) {
      return tokens.exclusive(async (tx) => {
        // 第 1 步。
        const role = await service.issuable(id)
        if (!role.ok) return role
        const issued = await tx.issueRole({
          role: id,
          kind: role.data.kind,
          reads_external: role.data.reads_external,
          ...(req.note === undefined ? {} : { note: req.note }),
          ...(opts?.trialFirst ? { trial_first: true } : {}),
        })
        if (!issued.ok) return issued
        return ok({
          role: id,
          credential: credentialView(issued.data.token),
          secret: issued.data.secret,
        })
      })
    },

    async revokeCredential(credentialId) {
      const record = tokens.list().find((t) => t.id === credentialId && t.role)
      if (!record?.role) {
        return fail('failure', 'not_found', `没有这份角色凭据：${credentialId}`)
      }
      const login = tokens.loginIssued(credentialId)
      const revoked = await revokeToken(credentialId)
      if (!revoked.ok) return revoked
      return ok({
        credential: credentialView(revoked.data.token),
        role: record.role.id,
        credential_file: revoked.data.credential_file ?? {
          path: login ? null : tokens.credentialPath(credentialId),
          removed: true,
        },
        affected: revoked.data.affected ?? [],
      })
    },
  }
  return {
    ...service,
    add: (req) => notify(service.add(req)),
    edit: (id, req) => notify(service.edit(id, req)),
    fillModels: (models) => notify(service.fillModels(models)),
    remove: (id) => notify(service.remove(id)),
  }
}
