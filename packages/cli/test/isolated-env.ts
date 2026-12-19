import { afterEach, beforeEach } from 'bun:test'

/**
 * 测试期间清空、结束后逐项还原的环境变量：会把请求改发到别处或换掉身份的派工环境
 * （身份、中枢地址、各种令牌），新旧两套前缀（RAINDOWN、FLOW）都清。
 * 在测试文件顶层调用一次；`home: true` 时连数据目录变量一起清（测试自己再设临时目录）。
 */
export function useIsolatedEnv(opts: { home?: boolean } = {}): void {
  const names = ['RAINDOWN', 'FLOW'].flatMap((prefix) =>
    [
      ...(opts.home ? ['HOME'] : []),
      'ACTOR',
      'HUB_URL',
      'LEASE_TOKEN_FILE',
      'HUB_TOKEN_FILE',
      'HUB_TOKEN',
    ].map((name) => `${prefix}_${name}`),
  )
  let saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    saved = Object.fromEntries(names.map((name) => [name, process.env[name]]))
    for (const name of names) delete process.env[name]
  })
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
}
