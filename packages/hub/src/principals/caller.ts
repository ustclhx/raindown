import { isDeepStrictEqual } from 'node:util'
import {
  type Caller,
  type ExitReader,
  fail,
  ok,
  type Principal,
  type Result,
  type RoleCredentialSnapshot,
  roleActor,
  USER_ACTOR,
} from '@raindown/core'
import type { Context } from 'hono'
import type { AuthInfo } from '../server/auth.ts'

/**
 * 交付服务看到的调用者（add-role-claims D5）。HTTP 路由传 `c.get('auth')` 与 `c.get('actor')`；
 * 已认证的本人网页会话直接用 `USER_CALLER`。路由继续持有原绑定，按绑定限项目、限任务的地方不改。
 *
 * 同时看认证种类和实际身份：使用者令牌声明 `claude` 之后 `auth` 仍是 `{ kind: 'user' }`，只看 `auth`
 * 分不出降级。只有使用者令牌且实际身份为 `user` 才是本人；角色凭据给出认证出的角色与凭据；
 * 其他（降级的身份、绑定令牌、派工、节点）一律是 `other`。
 */
export function callerFrom(auth: AuthInfo, actor: string): Caller {
  if (auth.kind === 'user' && actor === USER_ACTOR) return { kind: 'user' }
  if (auth.kind === 'role') {
    return { kind: 'role', principal: auth.principal, credential: { ...auth.credential } }
  }
  return { kind: 'other', actor }
}

/**
 * 写请求读完请求体之后的调用者（add-role-claims D5）。请求体由对方决定什么时候发完，
 * 认证时读到的角色可能已经过期：角色凭据按认证认定的凭据编号重新查登记表、读角色文件，
 * 拿当前的项目、能力、领取时长生成 `Caller`；凭据已撤销 401，角色文件失效 `role_unavailable`。
 * 不接受请求体里的身份，凭据失效时也不换成同一角色的别张凭据。其他身份照 `callerFrom`。
 * 之后到写入只剩中枢自己的内部读取，不受对方控制。
 */
export async function currentCaller(c: Context): Promise<Result<Caller>> {
  const auth = c.get('auth')
  const actor = c.get('actor') ?? 'unknown'
  if (!auth) return ok({ kind: 'other', actor })
  if (auth.kind !== 'role') return ok(callerFrom(auth, actor))
  const recheck = c.get('roleRecheck')
  if (!recheck) return fail('failure', 'unauthorized', '未授权')
  const fresh = await recheck()
  return fresh.ok ? ok(callerFrom(fresh.data, actor)) : fresh
}

/**
 * 出口函数（add-observations-and-triage D12）看到的读者：本人；角色带"能不能读外部内容"，
 * `canReadObject` 由调用处按对象判（任务已判为可见时为真，采样按此刻的查询权）；其余一律 `other`。
 */
export function exitReaderOf(caller: Caller, canReadObject = true): ExitReader {
  switch (caller.kind) {
    case 'user':
      return { kind: 'user' }
    case 'role':
      return {
        kind: 'role',
        id: caller.principal.id,
        reads_external: caller.principal.reads_external,
        can_read_object: canReadObject,
      }
    case 'other':
      return { kind: 'other' }
  }
}

/** HTTP 请求的出口读者：没经过认证（单独挂载的测试）按 `other`。 */
export function exitReaderFrom(c: Context): ExitReader {
  const auth = c.get('auth')
  return auth ? exitReaderOf(callerFrom(auth, c.get('actor') ?? 'unknown')) : { kind: 'other' }
}

/** 读得到什么由这几项定：两次读到的角色一样，按哪一次读都相同。 */
export const sameReadScope = (a: Principal, b: Principal): boolean =>
  a.reads_external === b.reads_external &&
  isDeepStrictEqual(a.workspaces, b.workspaces) &&
  isDeepStrictEqual(a.can, b.can)

/**
 * 读采样、列数据源期间，角色权限可能变化。返回之前按原凭据复核；
 * 已经按旧权限生成的内容不能再发出，请调用者重读。没变时给出此刻读到的角色。
 */
export async function confirmRoleRead(
  c: Context,
  before: Principal,
  message = '读取期间角色权限变了，请重新读取',
): Promise<Result<Principal>> {
  const fresh = await currentCaller(c)
  if (!fresh.ok) return fresh
  if (fresh.data.kind !== 'role') return fail('failure', 'unauthorized', '未授权')
  return sameReadScope(fresh.data.principal, before)
    ? ok(fresh.data.principal)
    : fail('failure', 'role_unavailable', message)
}

/** 派工会话的读取，返回之前核一次凭证还有没有效。它的项目定死在凭证上，有效就不用重读。 */
export const confirmTaskRead = (c: Context): Result<null> =>
  c.get('taskRecheck')?.() ? ok(null) : fail('failure', 'unauthorized', '未授权')

/** 本人（使用者令牌未降级，或已认证的网页会话）。 */
export const USER_CALLER: Caller = Object.freeze({ kind: 'user' }) as Caller

/** 写进账本信封的身份：本人 `user`、角色 `role:<标识>`、其他取实际身份。 */
export function callerActor(caller: Caller): string {
  switch (caller.kind) {
    case 'user':
      return USER_ACTOR
    case 'role':
      return roleActor(caller.principal.id)
    case 'other':
      return caller.actor
  }
}

/**
 * 角色凭据快照（D9、D12）：编号与类别、代交标记取自认证出的凭据，`role_id` 取认证出的角色。
 * 只由 `Caller` 生成，请求里不能提供。
 */
export function credentialSnapshot(
  caller: Extract<Caller, { kind: 'role' }>,
): RoleCredentialSnapshot {
  return {
    id: caller.credential.id,
    role_id: caller.principal.id,
    kind: caller.credential.kind,
    delegate: caller.credential.delegate,
    // 能读外部内容的角色写下的领取与结果单记下这一点（add-observations-and-triage D11），
    // 签发记录丢了时它也是固定下来的证据。
    ...(caller.principal.reads_external ? { reads_external: true } : {}),
  }
}
