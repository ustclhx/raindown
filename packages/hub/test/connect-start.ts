import type { ConnectBackend } from '../src/connect/index.ts'
import type { RunHubOptions } from '../src/index.ts'
import { behindProxy, hubClient } from './connect-rig.ts'
import { type EntryHub, startEntryHub } from './mcp-entry-fixtures.ts'

/** 启动一个真的中枢，并拿到它的登录后端：使用者那一头的点击由测试直接调（add-bot-connect）。 */
export type ConnectStart = [connect?: RunHubOptions['connect'], hub?: Partial<RunHubOptions>]
export async function startConnectHub(
  roots: string[],
  hubs: EntryHub[],
  ...[connect = {}, hub = {}]: ConnectStart
) {
  let backend: ConnectBackend | undefined
  const h = await startEntryHub(roots, {
    hub: {
      ...hub,
      connect: {
        resolve: behindProxy,
        ...connect,
        onReady: (b) => {
          backend = b
        },
      },
    },
  })
  hubs.push(h)
  if (!backend) throw new Error('没有登录后端')
  return { h, backend, client: hubClient(h.hub.url, backend) }
}
