import { afterEach, expect, test } from 'bun:test'
import { raindownPaths, taskShowOp } from '@raindown/core'
import { type EventInput, openLedger } from '../src/index.ts'
import {
  answerDrafts,
  askDraft,
  awaitOf,
  claimedTask,
  reclaimDraft,
  write,
} from './connect-ledger-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
import { cardHtml } from './ui-fixtures.ts'
import { startReceiver, startWakeHub, type WakeHub } from './wake-hub-fixtures.ts'
import { minutes, T0 } from './wake-ledger-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 等它来取、没来取在真实中枢上的样子（add-bot-connect D16；task-stage"等它来取时的阶段"、role-wake"重启不丢"、
 * hub-daemon）：任务页、看板、收件箱、命令行。`await_pickup` 在中枢停着时直接写进账本。
 */

const roots: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})

/** 中枢停着时写一批，再启动。 */
async function offline(h: WakeHub, fn: (store: Awaited<ReturnType<typeof openLedger>>) => void) {
  await h.hub.stop()
  const store = await openLedger(raindownPaths(h.home).ledgerDb, { now: () => h.clock.now() })
  fn(store)
  store.close()
  await h.restart()
}

async function pages(h: WakeHub) {
  const code = await h.call('POST', '/v1/ui/login-code', h.userToken, {})
  const login = await fetch(`${h.hub.url}${code.body.data.login_path}`, { redirect: 'manual' })
  const Cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const get = async (path: string) => {
    const html = tidyHtml(
      await (await fetch(`${h.hub.url}${path}`, { headers: { Cookie } })).text(),
    )
    expect(webWordingProblems(html)).toEqual([])
    return html
  }
  const shown = await h.cli.request('tasks-show', undefined, { id: 't-1' })
  if (!shown.ok) throw new Error(shown.error.code)
  return {
    task: visibleText(await get('/ui/tasks/t-1')),
    card: visibleText(cardHtml(await get('/ui/board'), 't-1')),
    inbox: visibleText(await get('/ui/inbox')),
    cli: taskShowOp.human?.(shown.data as never) as string,
  }
}

test('回答之后：重启后叫一次；依次显示"等它来取""回答后没见它来取"、来取后回到工作中；收件箱来了又关', async () => {
  const rx = startReceiver()
  cleanups.push(() => rx.stop())
  const h = await startWakeHub(roots, [
    { id: 'aa', n: 1, max_active: 1, wake: { url: rx.url('aa'), pickup_minutes: 15 } },
  ])
  cleanups.push(() => h.stop())
  await offline(h, (store) => {
    claimedTask(store, 't-1', 1)
    write(store, 0, askDraft('t-1'))
    write(store, 0, answerDrafts('t-1', { await_pickup: awaitOf('aa', 15) }) as EventInput[])
  })
  await rx.nth('aa', 1)

  const waiting = await pages(h)
  expect(waiting.task).toContain('等它来取')
  expect(waiting.card).toContain('等它来取')
  expect(waiting.cli).toContain('阶段：工作中（等它来取）\n')
  expect(waiting.inbox).not.toContain('没见它来取')

  await h.clock.advance(minutes(15) + 30_000)
  const late = await pages(h)
  expect(late.task).toContain('回答后没见它来取')
  expect(late.task).toContain('它要是已经在做，不用管')
  expect(late.card).toContain('回答后没见它来取')
  expect(late.cli).toContain('阶段：等你安排（回答后没见它来取）\n')
  expect(late.inbox).toContain('回答后没见它来取：整理对比')
  expect(late.inbox).toContain('没来取')
  expect(late.inbox).not.toContain('来源：')

  await offline(h, (store) => write(store, 20, reclaimDraft('t-1', 1, 2, 80)))
  h.clock.time = T0 + minutes(20)
  const back = await pages(h)
  expect(back.cli).toContain('阶段：工作中\n')
  expect(back.task).not.toContain('来取')
  expect(back.inbox).not.toContain('没见它来取')
  // 三次启动、一次提醒，通知始终只有回答那一次。
  expect(rx.count('aa')).toBe(1)
})
