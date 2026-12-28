import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { ENDPOINTS, type EndpointDef, showTaskQuery } from '@raindown/core'
import { z } from 'zod'
import { CELL_REQUESTS } from './guard-cells.ts'
import {
  CALLERS,
  type CallerName,
  GUARD_DOC_WORDS,
  type GuardHub,
  hasGuardDoc,
  INBOX_EVENT,
  startGuardHub,
} from './guard-harness.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { sseReader } from './server-fixtures.ts'

/**
 * 读取事件的出口守卫（role-visibility "收件箱事件只给本人"）。
 *
 * 收件箱事件是写给使用者看的，非本人从哪个接口都读不到。判断只有一处：core 的 `toEventOut` / `toEventsOut`。
 * 1. 响应里可能带账本事件的接口从 `ENDPOINTS` 的响应模式里找出来，每个都要在 `EVENT_READS` 里写明
 *    怎么读到那条收件箱事件；没写就失败，报错写明怎么补。
 * 2. 再用真实中枢逐个读：本人读得到（正向对照），降级身份、普通绑定、角色都读不到。没走出口的接口在这里失败。
 * 3. 同样这几个接口再读一份带长文的结果单（add-flows D8）：本人有全文，别的身份只有多少字。
 * 没在响应模式里声明事件、却返回了事件的接口，由 `role-visibility-guard.test.ts` 逐格扫描响应。
 */

interface Target {
  /** 名下有收件箱条目的任务。 */
  task: string
  /** 那条 `inbox.item_created` 的序号。 */
  seq: number
}

/** 带事件的接口 → 读那条收件箱事件的全部写法。 */
const EVENT_READS: Readonly<Record<string, (t: Target) => string[]>> = {
  'tasks-show': (t) => [`/v1/tasks/${t.task}`, `/v1/tasks/${t.task}?section=events&limit=500`],
  'events-get': (t) => [`/v1/events/${t.seq}`],
  events: (t) => [
    '/v1/events?after=0',
    `/v1/events?after=${t.seq - 1}`,
    `/v1/events?after=0&task_id=${t.task}`,
    '/v1/events?after=0&workspace=ws/demo',
  ],
}

/** 响应模式里有收件箱事件的接口。 */
const carriesEvents = (def: Pick<EndpointDef, 'response'>): boolean =>
  JSON.stringify(z.toJSONSchema(def.response, { unrepresentable: 'any', io: 'output' })).includes(
    '"inbox.item_created"',
  )

function problems(endpoints: Readonly<Record<string, Pick<EndpointDef, 'response'>>>): string[] {
  const carrying = Object.keys(endpoints).filter((name) =>
    carriesEvents(endpoints[name] as Pick<EndpointDef, 'response'>),
  )
  return [
    ...carrying
      .filter((name) => !(name in EVENT_READS))
      .map(
        (name) =>
          `接口 ${name} 会返回账本事件：返回前用 toEventOut 或 toEventsOut 按读者过一遍，再在 EVENT_READS 里写上怎么读到收件箱事件`,
      ),
    ...Object.keys(EVENT_READS)
      .filter((name) => !carrying.includes(name))
      .map((name) => `EVENT_READS 里的 ${name} 已经不返回账本事件：删掉这一条`),
  ]
}

test('返回账本事件的接口都登记了读法；新增一个没登记的会失败并写明怎么补', () => {
  expect(problems(ENDPOINTS)).toEqual([])
  expect(problems({ ...ENDPOINTS, 'tasks-log': { response: ENDPOINTS.events.response } })).toEqual([
    '接口 tasks-log 会返回账本事件：返回前用 toEventOut 或 toEventsOut 按读者过一遍，再在 EVENT_READS 里写上怎么读到收件箱事件',
  ])
})

describe('收件箱事件只给本人（真实中枢）', () => {
  const roots: string[] = []
  let h: GuardHub
  let target: Target
  /** 收件箱事件之后，谁都读得到的最后一条：按任务筛选时是任务自己的，否则是后建任务的。事件流读到它为止。 */
  let last: { ofTask: number; ofAll: number }
  /** 交了长文的任务和那条交结果的事件；`last` 是它自己的最后一条。 */
  let doc: Target & { last: number }
  const eventsOf = async (id: string) =>
    (await h.user(`/v1/tasks/${id}`)).body.data.events as { type: string; seq: number }[]
  beforeAll(async () => {
    h = await startGuardHub(roots)
    // 提过问、已回答的任务：名下有收件箱条目的建立与关闭，之后还有任务自己的事件。
    const reply = await CELL_REQUESTS['tasks-reply'](h, 'user', { visible: '', visibleSeq: 0 })
    const id = reply.path.split('/')[3] as string
    const item = (await eventsOf(id)).find((e) => e.type === 'inbox.item_created')
    if (!item) throw new Error('任务名下没有收件箱事件')
    target = { task: id, seq: item.seq }
    const replied = await h.user(reply.path, reply.body)
    if (replied.status !== 200) throw new Error(replied.text)
    const own = (await eventsOf(id)).findLast((e) => !e.type.startsWith('inbox.'))
    const { id: written } = await h.submittedDoc()
    const its = (await eventsOf(written)).filter((e) => !e.type.startsWith('inbox.'))
    const sent = its.find((e) => e.type === 'task.submitted')
    doc = { task: written, seq: sent?.seq ?? 0, last: its.at(-1)?.seq ?? 0 }
    const created = (await eventsOf(await h.newDelivery()))[0]
    if (!own || own.seq < item.seq || !created) throw new Error('收件箱事件之后没有别的事件')
    last = { ofTask: own.seq, ofAll: created.seq }
  }, 60_000)
  afterAll(async () => {
    await h?.hub.stop()
    cleanRoots(roots)
  })

  const open = (path: string, caller: CallerName) => {
    const token = h.tokens[caller]
    return fetch(`${h.hub.url}${path}`, {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(caller === 'downgraded' ? { 'X-Raindown-Actor': 'claude' } : {}),
      },
    })
  }

  async function read(
    path: string,
    caller: CallerName,
    def: EndpointDef,
    ofTask = last.ofTask,
  ): Promise<string> {
    if (def.stream !== 'sse') return (await h.call(path, caller)).text
    const res = await open(path, caller)
    if (res.status !== 200) return await res.text()
    const reader = sseReader(res)
    const until = path.includes('task_id=') ? ofTask : last.ofAll
    let text = ''
    try {
      while (!text.includes(`id: ${until}\n`)) text += `${await reader.next()}\n\n`
    } finally {
      await reader.cancel()
    }
    return text
  }

  for (const name of Object.keys(EVENT_READS)) {
    test(`${name}：本人读得到，别的身份都读不到`, async () => {
      const def: EndpointDef = ENDPOINTS[name as keyof typeof ENDPOINTS]
      for (const path of (EVENT_READS[name] as (t: Target) => string[])(target)) {
        const got: Record<string, boolean> = {}
        for (const caller of CALLERS) {
          const text = await read(path, caller, def)
          got[caller] = INBOX_EVENT.test(text)
        }
        expect({ path, got }).toEqual({
          path,
          got: {
            user: true,
            downgraded: false,
            bound: false,
            role: false,
            key: false,
            none: false,
          },
        })
      }
    }, 30_000)

    test(`${name}：长文本人读得到全文，别的身份读得到这份结果的也只有多少字`, async () => {
      const def: EndpointDef = ENDPOINTS[name as keyof typeof ENDPOINTS]
      for (const path of (EVENT_READS[name] as (t: Target) => string[])(doc)) {
        const full: Record<string, boolean> = {}
        for (const caller of CALLERS) {
          const text = await read(path, caller, def, doc.last)
          full[caller] = hasGuardDoc(text)
          // 旧工具照旧读得到这份结果单，只是长文换成了字数；单条事件只给本人。
          if (['downgraded', 'bound'].includes(caller) && name !== 'events-get')
            expect([path, caller, text.includes(GUARD_DOC_WORDS)]).toEqual([path, caller, true])
        }
        expect({ path, full }).toEqual({
          path,
          full: {
            user: true,
            downgraded: false,
            bound: false,
            role: false,
            key: false,
            none: false,
          },
        })
      }
    }, 30_000)
  }

  test('先连上事件流再交：实时推来的长文，本人是全文，别的身份只有多少字', async () => {
    const live = await Promise.all(
      CALLERS.map(async (caller) => {
        const res = await open(`/v1/events?after=${doc.seq - 1}`, caller)
        if (res.status !== 200) return { caller, next: null }
        const reader = sseReader(res)
        const next = async (task: string) => {
          for (;;) {
            const text = await reader.next()
            if (text.includes(task) && text.includes('event: task.submitted')) return text
          }
        }
        // 收到了先前那一份，才算连上。
        await next(doc.task)
        return { caller, next, stop: () => reader.cancel() }
      }),
    )
    const { id: task } = await h.submittedDoc()
    const got: Record<string, string> = {}
    for (const { caller, next, stop } of live) {
      if (next === null) {
        got[caller] = '连不上'
        continue
      }
      const text = await next(task)
      await stop?.()
      got[caller] = hasGuardDoc(text) ? '全文' : text.includes(GUARD_DOC_WORDS) ? '多少字' : '没有'
    }
    expect(got).toEqual({
      user: '全文',
      downgraded: '多少字',
      bound: '多少字',
      role: '连不上',
      key: '连不上',
      none: '连不上',
    })
  }, 30_000)

  /** 分段从查询的模式里取：以后新加的一段也在这里核。 */
  test('任务详情的每一种分段：长文都只有本人读得到', async () => {
    const full: string[] = []
    for (const section of showTaskQuery.shape.section.unwrap().options)
      for (const caller of CALLERS) {
        const { text } = await h.call(`/v1/tasks/${doc.task}?section=${section}`, caller)
        if (hasGuardDoc(text)) full.push(`${section} ${caller}`)
      }
    expect(full).toEqual(['events user'])
  }, 30_000)
})
