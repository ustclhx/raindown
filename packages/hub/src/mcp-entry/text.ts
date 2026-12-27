/**
 * 网络入口上认证层错误的固定说明（add-bot-access D4"入口与认证错误为固定文字"）。
 *
 * 认证只有一套裁决（`server/auth.ts`），有些说明按身份拼出来（"这份角色凭据的身份是 …，不能声明为 …"）；
 * 从入口出去时按错误码换成这里的固定文字，码和状态不变，别的接口不受影响。读完请求体后的角色复核也用这张表。
 * `server/auth.ts` 里出现的每个码都要在这里有一句（`test/mcp-entry-auth-text.test.ts` 守着），
 * 表里没有的码（例如以后新加的）回兜底的固定文字，测试同时失败提醒补上。
 */
export const ENTRY_AUTH_TEXT: Readonly<Record<string, string>> = {
  unauthorized: '未授权',
  invalid_arguments: '身份请求头不合法',
  actor_mismatch: '声明的身份与凭据不一致',
  reserved_actor: '不能声明保留身份',
  role_unavailable: '这个角色已被删除或配置有误，请使用者在角色页检查',
  role_mismatch: '这份凭据不属于这个会话的角色',
  client_outdated: '连的是旧程序，请重开这个会话再做一次',
  forbidden: '这份凭据不能使用网络入口',
  scope_denied: '这个身份不能使用网络入口',
  user_only: '只有使用者本人可以这样做',
  not_found: '没有这个接口',
  internal_error: '中枢内部出错',
}

/** 表里没有的码回这一句。 */
export const ENTRY_AUTH_FALLBACK = '请求被拒绝'

export const entryAuthText = (code: string): string =>
  Object.hasOwn(ENTRY_AUTH_TEXT, code) ? (ENTRY_AUTH_TEXT[code] as string) : ENTRY_AUTH_FALLBACK
