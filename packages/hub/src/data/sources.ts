import { readdirSync } from 'node:fs'
import {
  checkSourceRemovable,
  createSource,
  type DataSource,
  editSource,
  fail,
  type HubTokenView,
  inspectSourcesDir,
  listSources,
  ok,
  type PermitRole,
  type Principal,
  type Result,
  readSource,
  readsExternalMatches,
  redactSecrets,
  removeSourceFile,
  type SourceDetailData,
  type SourceFile,
  type SourceKeyIssueData,
  type SourceKeyRevokeData,
  type SourceState,
  type SourcesListData,
  type SourcesRemoveData,
  type SourceWriteChecks,
  type StatusSample,
  snapshotOf,
  sourceFilePath,
  sourceListVisible,
  sourceQueryAccess,
  sourceStatus,
  sourceUsers,
  unusableWorkspaceText,
  workspaceRefs,
} from '@raindown/core'
import { type SampleAccess, sampleAccessFrom } from '../ledger/observation-brief.ts'
import type { HubTokenStore } from '../server/tokens.ts'
import { probeFacts } from './facts.ts'
import type { ObservationsStore } from './observations.ts'

/**
 * 数据源管理（add-observations-and-triage D2、D4、D7）：列出、查看、新建、修改、删除数据源，签发、撤销接入密钥。
 *
 * - 列出按范围放行：本人看全部；角色只看它能读或能写的（`sourceListVisible`），只能写不能查的看不到状态。
 * - 其余只给本人（路由挂 `userOnly`）。数据源文件的写入、接入密钥的签发与撤销都排在登记表的同一条写入队列里
 *   （`tokens.exclusive`），与角色文件的增删改串行：写入名单的检查读到的角色文件不会在中途被改。
 * - 接入密钥只经 `issueKey` 签发（唯一入口），明文只出现在那一次的返回里和 0600 的凭据文件中。
 * - 删除：先在同一个队列里撤销这个标识下全部有效的接入密钥并落盘，成功后才删文件；已存的数据按保留期清掉。
 *
 * 写入成功（`add`、`edit`、`remove` 返回成功）就是"官方写入完成"的时刻，第 3 节在这之后做配置核对。
 */

export interface SourceServiceDeps {
  home: string
  tokens: HubTokenStore
  store: () => ObservationsStore
  /** 角色能不能读外部内容（中枢的证据函数，D11）。 */
  readsExternal: (roleId: string) => boolean | null
  now: () => number
  /**
   * 官方写入完成（`add`、`edit`、`remove` 成功）之后调用：第 3 节在这里做配置核对，让 `probe:` 规则立即与文件一致。
   * 在写入队列里、返回之前同步调用。
   */
  onWritten?: () => void
}

/** 列数据源的调用者：本人或某个角色（其他身份在路由里已被拒绝）。 */
export type SourceReader = { kind: 'user' } | { kind: 'role'; principal: Principal }

export interface SourceService {
  /**
   * 数据源目录现在读不读得到。读不到时（不是目录、是链接、没有权限）`list` 给出空的、`show` 说没有，
   * 网页先问这一句，不把没读到写成没有。目录还没建算读得到。
   */
  readable(): boolean
  list(reader: SourceReader, workspace?: string): Promise<Result<SourcesListData>>
  show(id: string): Promise<Result<SourceDetailData>>
  add(id: string, raw: unknown): Promise<Result<SourceDetailData>>
  edit(id: string, raw: unknown): Promise<Result<SourceDetailData>>
  remove(id: string): Promise<Result<SourcesRemoveData>>
  issueKey(id: string, note: string | undefined): Promise<Result<SourceKeyIssueData>>
  revokeKey(keyId: string): Promise<Result<SourceKeyRevokeData>>
}

/**
 * 判定用的角色事实：现读的角色文件。"能读外部内容"只在与第一次签发时的证据一致（或还没签发过）时按文件算，
 * 不一致一律按不能读（认证本来就会拒绝这样的角色；这里不让手改文件单独打开外读，D11）。
 */
export const permitRoleOf = (
  principal: Principal,
  readsExternal: (roleId: string) => boolean | null,
): PermitRole => ({
  id: principal.id,
  kind: principal.kind,
  workspaces: principal.workspaces,
  can: principal.can,
  reads_external:
    principal.reads_external &&
    readsExternalMatches(principal.reads_external, readsExternal(principal.id)),
})

/** 数据源转回文件内容（查看与写入返回用）：探测类不带写入名单。 */
export function sourceFileOf(s: DataSource): SourceFile {
  return {
    name: s.name,
    workspace: s.workspace,
    origin: s.origin,
    retention_days: s.retention_days,
    max_samples: s.max_samples,
    ...(s.probe === undefined ? { writers: [...s.writers] } : {}),
    ...(s.expect_every_minutes === undefined
      ? {}
      : { expect_every_minutes: s.expect_every_minutes }),
    ...(s.probe === undefined ? {} : { probe: structuredClone(s.probe) }),
  }
}

/** 监测状态（D7）：只算有效期内、身份快照与当前文件一致的采样。 */
export function statusOf(store: ObservationsStore, s: DataSource, nowMs: number): SourceState {
  const samples: StatusSample[] = store.statusRows(snapshotOf(s)).map((r) => {
    const probe = probeFacts(r.probe)
    return {
      row: r.row,
      received_at: r.received_at,
      expires_at: r.expires_at,
      workspace: r.workspace,
      origin: r.origin,
      subject_key: r.subject_key,
      status: probe?.outcome ?? r.status,
      code: probe?.code ?? null,
    }
  })
  return sourceStatus(samples, s, nowMs)
}

/**
 * 任务说明"观察"一节读采样用的入口（D12、D14）：每次现读数据源文件；查询权与数据查询同一条规则
 * （`sourceQueryAccess`，P5–P7），能不能读外部内容按 `permitRoleOf` 认证据。
 */
export function hubSampleAccess(
  deps: Pick<SourceServiceDeps, 'home' | 'store' | 'readsExternal'>,
): SampleAccess {
  return sampleAccessFrom({
    store: deps.store,
    load: async (id) => {
      const read = await readSource(deps.home, id)
      return read.state === 'ok' ? read.source : null
    },
    canQuery: (principal, source) =>
      sourceQueryAccess(permitRoleOf(principal, deps.readsExternal), source) === 'ok',
  })
}

/** 状态给接口用：时间换成 ISO。 */
function stateView(state: SourceState) {
  const iso = (ms: number) => new Date(ms).toISOString()
  switch (state.state) {
    case 'no_data':
      return state
    case 'interrupted':
      return {
        state: state.state,
        since: iso(state.since),
        ...(state.reason ? { reason: state.reason } : {}),
        last_received_at: iso(state.last_received_at),
      }
    case 'failing':
      return {
        state: state.state,
        failing_subjects: state.failing_subjects,
        last_received_at: iso(state.last_received_at),
      }
    case 'ok':
      return { state: state.state, last_received_at: iso(state.last_received_at) }
  }
}

const keyView = (t: HubTokenView) => ({
  id: t.id,
  issued_at: t.issued_at,
  ...(t.note === undefined ? {} : { note: t.note }),
  last_used_at: t.last_used_at,
  revoked_at: t.revoked_at,
})

export function createSourceService(deps: SourceServiceDeps): SourceService {
  const { home, tokens } = deps
  const checks: SourceWriteChecks = { readsExternal: deps.readsExternal }

  const detail = async (
    id: string,
    source: DataSource | null,
    problems: { path: string; message: string }[] = [],
  ) => ({
    id,
    file: sourceFilePath(id),
    source: source ? sourceFileOf(source) : null,
    problems,
    status: source ? stateView(statusOf(deps.store(), source, deps.now())) : null,
    keys: tokens.sourceKeys(id).map(keyView),
    used_by: await sourceUsers(home, id),
  })

  return {
    readable() {
      try {
        const dir = inspectSourcesDir(home)
        if (dir.state === 'ok') readdirSync(dir.path)
        return dir.state !== 'unsafe'
      } catch {
        return false
      }
    },

    async list(reader, workspace) {
      if (reader.kind === 'user' && workspace !== undefined) {
        if (!(await workspaceRefs(home)).includes(workspace)) {
          return fail('failure', 'unknown_workspace', unusableWorkspaceText(home, [workspace]))
        }
      }
      const { entries } = await listSources(home)
      const store = deps.store()
      const now = deps.now()
      const role =
        reader.kind === 'role' ? permitRoleOf(reader.principal, deps.readsExternal) : null
      const sources: SourcesListData['sources'] = []
      for (const e of entries) {
        if (!e.ok) {
          // 文件不合法：只给本人看问题；角色无从判断它能不能看，不列出。
          if (role || e.id === null || workspace !== undefined) continue
          sources.push({
            id: e.id,
            name: null,
            workspace: null,
            origin: null,
            kind: null,
            status: null,
            problems: e.problems,
          })
          continue
        }
        const s = e.source
        if (workspace !== undefined && s.workspace !== workspace) continue
        if (role && !sourceListVisible(role, s)) continue
        // 列出不代表能读采样：只能写不能查的角色看不到状态。
        const readable = !role || sourceQueryAccess(role, s) === 'ok'
        sources.push({
          id: s.id,
          name: s.name,
          workspace: s.workspace,
          origin: s.origin,
          kind: s.probe ? 'probe' : 'push',
          status: readable ? stateView(statusOf(store, s, now)) : null,
          problems: [],
        })
      }
      return ok({ sources })
    },

    async show(id) {
      const read = await readSource(home, id)
      if (read.state === 'absent') {
        return fail('failure', 'not_found', `没有数据源 ${redactSecrets(id)}`)
      }
      if (read.state === 'invalid') return ok(await detail(id, null, read.problems))
      return ok(await detail(id, read.source))
    },

    add: (id, raw) =>
      tokens.exclusive(async () => {
        const created = await createSource(home, id, raw, checks)
        if (!created.ok) return created
        deps.onWritten?.()
        return ok(await detail(id, created.data))
      }),

    edit: (id, raw) =>
      tokens.exclusive(async () => {
        const edited = await editSource(home, id, raw, checks)
        if (!edited.ok) return edited
        deps.onWritten?.()
        return ok(await detail(id, edited.data))
      }),

    remove: (id) =>
      tokens.exclusive(async (tx) => {
        const removable = await checkSourceRemovable(home, id)
        if (!removable.ok) return removable
        // 删除的次序（D2）：先撤销这个标识下全部有效的接入密钥并落盘，成功后才删文件。
        const keys = tokens.sourceKeys(id)
        const active = keys.filter((k) => k.revoked_at === null).map((k) => k.id)
        // 上次写登记表失败也会留下内存撤销标记，重试删除时仍须确保全部记录落盘。
        if (keys.length > 0) {
          const batch = await tx.revoke(
            keys.map((k) => k.id),
            { stopIfUnsaved: true },
          )
          if (!batch.saved) {
            return fail(
              'failure',
              'hub_tokens_write_failed',
              '接入密钥已在本次运行中失效，但没能写进登记表，数据源没有删除；请重试删除',
            )
          }
        }
        const removed = await removeSourceFile(home, id)
        if (!removed.ok && keys.length && removed.error.code !== 'source_remove_failed') {
          return fail(
            removed.error.kind,
            removed.error.code,
            `接入密钥已全部撤销，但删除数据源未完成。${removed.error.message}`,
            removed.error.details,
          )
        }
        if (!removed.ok) return removed
        deps.onWritten?.()
        return ok({ id, revoked_keys: active })
      }),

    issueKey: (id, note) =>
      tokens.exclusive(async (tx) => {
        const read = await readSource(home, id)
        if (read.state === 'absent') {
          return fail('failure', 'not_found', `没有数据源 ${redactSecrets(id)}`)
        }
        if (read.state === 'invalid') {
          return fail(
            'failure',
            'invalid_data_source',
            `数据源文件 ${sourceFilePath(id)} 有问题，修好之前不能签发接入密钥`,
            { problems: read.problems },
          )
        }
        if (read.source.probe) {
          return fail(
            'failure',
            'invalid_data_source',
            `数据源 ${id} 由中枢按固定地址探测，不接受外部写入，不能签发接入密钥`,
          )
        }
        const issued = await tx.issueKey({
          source: snapshotOf(read.source),
          ...(note === undefined ? {} : { note }),
        })
        if (!issued.ok) return issued
        return ok({
          source: id,
          key: keyView(issued.data.token),
          secret: issued.data.secret,
          credential_file: issued.data.file,
        })
      }),

    async revokeKey(keyId) {
      const record = tokens.list().find((t) => t.id === keyId && t.source !== undefined)
      if (!record) return fail('failure', 'not_found', `没有这把接入密钥：${keyId}`)
      // 先在内存里失效（之后带它的请求立即 401），再落盘、删明文文件。
      const revoked = await tokens.revoke(keyId)
      if (!revoked.ok) return revoked
      return ok({ key: keyView(revoked.data.token) })
    },
  }
}
