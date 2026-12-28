import { type HubBrowser, hubBrowser, said } from './hub-browser.ts'
import { roleSecret } from './roles-fixtures.ts'
import {
  type Json,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeRoleSpec,
  WS,
} from './wake-hub-fixtures.ts'

/**
 * 真的中枢上走对话（add-conversation 第 7 块）：使用者在网页上登录、交表单，bot 带自己的凭据领取和上报，通知由本机
 * 接收端真的收到，时间由假时钟推。`chat-hub.test.ts` 和 `scripts/conversation-e2e.test.ts` 共用。
 */

/** 每个角色的凭据编号。 */
const CREDS = { 'demo-bot': 1, aa: 2, bb: 3 } as const
export type Bot = keyof typeof CREDS

export async function chatHub(roots: string[], o: Parameters<typeof startWakeHub>[2] = {}) {
  const rx = startReceiver()
  const roles: WakeRoleSpec[] = (Object.entries(CREDS) as [Bot, number][]).map(([id, n]) => ({
    id,
    n,
    can: id === 'demo-bot' ? ['task_create'] : [],
    wake: { url: rx.url(id), pickup_minutes: 15 },
  }))
  let h: WakeHub
  try {
    h = await startWakeHub(roots, roles, o)
  } catch (e) {
    rx.stop()
    throw e
  }
  let web: HubBrowser = await hubBrowser(h.hub.url, h.userToken)
  let keys = 0
  const bot = (who: Bot, path: string, body: object) =>
    h.call('POST', path, roleSecret(CREDS[who]), body)
  const ok = (r: { status: number; body: Json }) => {
    if (r.status >= 300) throw new Error(JSON.stringify(r.body))
    return r.body.data
  }
  const report = (who: Bot, at: { id: string; claim_id: string }, body: object) =>
    bot(who, `/v1/tasks/${at.id}/report`, {
      claim_id: at.claim_id,
      idempotency_key: `r-${++keys}`,
      ...body,
    })
  return {
    h,
    rx,
    get web() {
      return web
    },
    bot,
    ok,
    report,
    /** 领下一件；任务和对话都摊平成 `id`、`claim_id`。 */
    async next(who: Bot): Promise<Json> {
      const d = ok(await bot(who, '/v1/tasks/claim-next', {}))
      return d.kind === 'task' ? { ...d, id: d.brief.id, claim_id: d.claim.claim_id } : d
    },
    /** 指定一张任务来领。 */
    async take(who: Bot, id: string) {
      const d = ok(await bot(who, `/v1/tasks/${id}/claim`, {}))
      return { ...d, id, claim_id: d.claim.claim_id }
    },
    /** 从 `page` 上交一张表单，要成功。 */
    async press(page: string, path: string, fields: Parameters<HubBrowser['post']>[1] = {}) {
      await web.get(page)
      const r = await web.post(path, fields)
      if (r.status !== 303) throw new Error(`没有做成：${r.status} ${said(r.html)}`)
      return r
    },
    show: async (id: string) => ok(await h.call('GET', `/v1/tasks/${id}`, h.userToken)),
    created: async () =>
      (await h.events()).filter((e) => e.type === 'task.created').map((e) => e.task_id as string),
    async restart() {
      await h.restart()
      web = await hubBrowser(h.hub.url, h.userToken)
    },
    async stop() {
      await h.stop()
      rx.stop()
    },
  }
}
export type ChatHub = Awaited<ReturnType<typeof chatHub>>
export { WS }
