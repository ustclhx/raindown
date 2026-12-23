import { botProgressData, ENDPOINTS, ok } from '@raindown/core'
import { Hono } from 'hono'
import { endpointGuard, respond } from '../ledger/routes.ts'
import type { HubBotProgress } from './service.ts'

/** 平台进度的接口（add-platform-progress D7）：只给使用者本人，其他身份在 `endpointGuard` 就被拒。 */
export function createProgressRoutes(progress: Pick<HubBotProgress, 'view'>): Hono {
  const app = new Hono()
  app.get(ENDPOINTS['bot-progress'].path, endpointGuard('bot-progress'), async (c) =>
    respond(c, ok(await progress.view()), botProgressData),
  )
  return app
}
