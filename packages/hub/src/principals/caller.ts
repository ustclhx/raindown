import { type Caller, USER_ACTOR } from '@raindown/core'
import type { AuthInfo } from '../server/auth.ts'

/**
 * 交付服务看到的调用者（add-role-claims D5）。HTTP 路由传 `c.get('auth')` 与 `c.get('actor')`；
 * 已认证的本人网页会话直接构造 `{ kind: 'user' }`。路由继续持有原绑定，按绑定限项目、限任务的地方不改。
 *
 * 同时看认证种类和实际身份：使用者令牌声明 `claude` 之后 `auth` 仍是 `{ kind: 'user' }`，只看 `auth`
 * 分不出降级。只有使用者令牌且实际身份为 `user` 才是本人；角色凭据给出认证出的角色与凭据；
 * 其他（降级的身份、绑定令牌、唤醒、派工、节点）一律是 `other`。
 */
export function callerFrom(auth: AuthInfo, actor: string): Caller {
  if (auth.kind === 'user' && actor === USER_ACTOR) return { kind: 'user' }
  if (auth.kind === 'role') {
    return { kind: 'role', principal: auth.principal, credential: { ...auth.credential } }
  }
  return { kind: 'other', actor }
}
