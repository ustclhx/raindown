import { loadPrincipal, type WakeConfig } from '@raindown/core'
import { createWakeSender, type WakeSender, type WakeSenderOptions } from '../src/wake/sender.ts'

/**
 * 测试里给中枢接上"试一次叫醒"的发送入口（add-bot-access 3B-1）：真实发送器，发送时现读角色文件，
 * 密钥从传入的表里取。生产的发送器由 `run.ts` 创建并传入（3B-2）；这里不订阅账本、不接定时，
 * 只有本人点"试一次"才会发送。
 */
export function testWakeSender(
  home: string,
  o: { secrets?: Record<string, string> } & Partial<WakeSenderOptions> = {},
): WakeSender {
  const { secrets = {}, ...rest } = o
  return createWakeSender({
    readWake: async (role): Promise<WakeConfig | null> => {
      const p = await loadPrincipal(home, role)
      return p.ok ? (p.data.wake ?? null) : null
    },
    due: (_role, offered) => [...offered],
    secret: (path) => secrets[path],
    ...rest,
  })
}
