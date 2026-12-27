/** 回跳地址的规矩（add-bot-connect D5）：登记时、收到申请时用同一份。 */

const LOOPBACK_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?((?:[/?].*)?)$/
/** 回跳时由我们加上的参数，地址里原来就有的话，客户端分不清哪个是真的。 */
const OURS = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri']

export function redirectAllowed(raw: string): boolean {
  // 只收可见的 ASCII：空白和换行会被解析时悄悄去掉，显示的和真去的就不是一个地方了。
  if (raw.length > 2048 || !/^https?:\/\/[\x21-\x7e]+$/.test(raw) || /[\\#<>"]/.test(raw)) {
    return false
  }
  if (!URL.canParse(raw)) return false
  const url = new URL(raw)
  // `//` 后面要紧跟主机：多写的斜杠解析时会被忽略，后面照样能藏用户名和密码。
  if (!/^https?:\/\/[^/?@]+(?:[/?]|$)/.test(raw)) return false
  if (url.protocol === 'http:' && !LOOPBACK_RE.test(raw)) return false
  return !OURS.some((name) => url.searchParams.has(name))
}

/** 与登记的逐字相同；只有本机的 http 地址不比端口（RFC 8252 §7.3）。 */
export function redirectRegistered(raw: string, registered: readonly string[]): boolean {
  const bare = (uri: string) => {
    const m = LOOPBACK_RE.exec(uri)
    return m ? `${m[1]} ${m[2]}` : null
  }
  const mine = bare(raw)
  return registered.some((r) => r === raw || (mine !== null && bare(r) === mine))
}

export function returnTo(raw: string): { host: string; local: boolean } {
  const url = new URL(raw)
  return {
    host: url.host,
    local: ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
  }
}

/** 原串后面接参数，不经解析重写：换令牌时要和原串逐字比。 */
export const redirectWith = (raw: string, params: Record<string, string>): string =>
  `${raw}${raw.includes('?') ? (/[?&]$/.test(raw) ? '' : '&') : '?'}${new URLSearchParams(params)}`
