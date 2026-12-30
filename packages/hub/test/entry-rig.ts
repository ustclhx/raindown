import { ENDPOINTS, type EntryPack } from '@raindown/core'
import type { EntryInput, EntryService } from '../src/chat/types.ts'
import { CHAT_FAKE, saveEntry } from './chat-fake.ts'
import { createChatReal, credsOf, FILES } from './chat-real.ts'
import { must } from './ledger-helpers.ts'
import { writePrincipal } from './roles-fixtures.ts'

/** 真的总入口、真的账本和接口（add-conversation 第 4 节）：`demo-bot` 是项目的总入口，能派给别的几个。 */

export const HERE: string = CHAT_FAKE.workspaces.entry
export const OTHER: string = CHAT_FAKE.workspaces.plain
export const DAY = 24 * 60 * 60_000

export async function entryRig(
  o: {
    wrap?: (e: EntryService) => EntryService
    reactor?: boolean
    afterKnowledge?: () => Promise<void>
  } = {},
) {
  const s = await createChatReal({
    entry: o.wrap ?? true,
    ...(o.reactor === undefined ? {} : { reactor: o.reactor }),
    ...(o.afterKnowledge === undefined ? {} : { afterKnowledge: o.afterKnowledge }),
  })
  const { env, chat } = s
  const { store } = env
  let serial = 0
  const key = () => `key-${++serial}`

  const save = (more: Partial<EntryInput> = {}, workspace = HERE) =>
    saveEntry(s.entry, workspace, {
      role: 'demo-bot',
      can_send_to: null,
      playbook: null,
      paused: false,
      ...more,
    })
  /** 改一个角色的文件。 */
  const role = (id: keyof typeof FILES, more: Record<string, unknown>) =>
    writePrincipal(env.home, id, { ...FILES[id], ...more } as (typeof FILES)[typeof id])

  const say = async (text: string, chat_id?: string, to = 'demo-bot', workspace = HERE) =>
    must(
      await chat.send({
        workspace,
        to,
        text,
        key: key(),
        ...(chat_id === undefined ? {} : { chat_id }),
      }),
    )
  const call = (who: string, path: string, body: unknown = {}, nth: 0 | 1 = 0) =>
    env.roleCall(credsOf(who)[nth], 'POST', path, body)
  const next = async (who = 'demo-bot', nth: 0 | 1 = 0): Promise<EntryPack> => {
    const r = await call(who, '/v1/tasks/claim-next', {}, nth)
    if (r.status !== 200) throw new Error(r.text)
    return r.body.data
  }
  const report = (
    pack: { id: string; claim_id: string },
    body: object,
    who = 'demo-bot',
    nth: 0 | 1 = 0,
  ) => call(who, `/v1/tasks/${pack.id}/report`, { claim_id: pack.claim_id, ...body }, nth)
  const route = (pack: { id: string; claim_id: string }, actions: object[], more: object = {}) =>
    report(pack, { status: 'route', summary: '安排好了', actions, ...more })
  /** 说几句，总入口领走。 */
  const taken = async (...texts: string[]) => {
    let chat_id: string | undefined
    for (const text of texts) chat_id = (await say(text, chat_id)).chat_id
    return { chat_id: chat_id as string, pack: await next() }
  }
  /** 派一张出去，再说一句、领走：手上这一包里有那张任务。 */
  const withTask = async (then = '还有', to = 'aa') => {
    const { chat_id, pack } = await taken('核对退款')
    const r = await route(pack, [send([1], to)])
    if (r.status !== 200) throw new Error(r.text)
    const task = must(chat.view(chat_id)).cards.at(-1)?.task.id as string
    const { n } = await say(then, chat_id)
    return { chat_id, task, n, pack: await next() }
  }
  const relay = (more: Record<string, unknown> = {}, who = 'demo-bot', nth: 0 | 1 = 0) =>
    call(
      who,
      ENDPOINTS['delivery-tasks-create'].path,
      { workspace: HERE, goal: '补日报', assignee: 'aa', idempotency_key: key(), ...more },
      nth,
    )
  const view = (chat_id: string) => must(chat.view(chat_id))
  const count = () => store.countTasks({})
  /** 做这件事，账本里一条都没多；返回它的结果。 */
  const nothing = async <T>(run: () => Promise<T>): Promise<T> => {
    const before = store.seq()
    const r = await run()
    if (store.seq() !== before) throw new Error(`账本多了 ${store.seq() - before} 条`)
    return r
  }
  must(await save())
  return {
    ...s,
    store,
    key,
    save,
    role,
    say,
    call,
    next,
    report,
    route,
    taken,
    withTask,
    relay,
    view,
    count,
    nothing,
  }
}

export const send = (msgs: number[], to = 'aa', more: object = {}) => ({
  op: 'dispatch',
  msgs,
  to,
  title: '做事',
  ...more,
})
/** 依据同几句的几张，标题各不一样。 */
export const sends = (n: number, msgs: number[], to: readonly string[] = ['aa']) =>
  Array.from({ length: n }, (_, i) => send(msgs, to[i % to.length], { title: `做事 ${i + 1}` }))
export const codeIn = (r: { body: { error?: { code: string } } }) => r.body.error?.code
/** 整批没做时，每个问题是第几个决定。 */
export const whichIn = (r: {
  body: { error?: { details?: { problems?: { action: number | null }[] } } }
}) => r.body.error?.details?.problems?.map((p) => p.action)
