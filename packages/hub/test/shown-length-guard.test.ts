import { afterAll, describe, expect, test } from 'bun:test'
import {
  type BriefHistoryPage,
  briefApproval,
  briefHistoryPage,
  briefHistoryPageSchema,
  briefNotes,
  EVENT_SCOPES,
  EVENT_TYPES,
  type EventType,
  eventPayloads,
  isRoleVisibleEventType,
  type LedgerEvent,
  layoutTaskBrief,
  loadPrincipal,
  ROLE_VISIBLE_EVENT_TYPES,
  redactSecrets,
  roleEventViewSchema,
  roleEventViews,
  type TaskEventOut,
  type TaskView,
  taskBriefSchema,
  taskEventOut,
} from '@raindown/core'
import { z } from 'zod'
import { talkBrief } from '../src/delivery/notes.ts'
import { redactDeep } from '../src/secrets/redactor.ts'
import { WS } from './delivery-fixtures.ts'
import { BB, type TalkEnv, talkEnv } from './talk-fixtures.ts'

/**
 * 给人看的文字先遮蔽再给，遮蔽会把字变长：输出的格式套了写入的长度上限，写满的一条就读不出来（500）。
 * 这里照每种事件的写入模式自动填满每一处文字，末尾放一段遮蔽后变长的，再读一遍。以后加的字段自动算在内。
 */

const FIX =
  '遮蔽后变长就读不出来了：先遮蔽后校验的输出，模式要用 packages/core/src/schema/shown.ts 的 shownSchema 包一层，不要直接用写入的那份'

/** 按键名认出来的疑似密码，遮蔽后变长。运行时拼，免得被当成真的。 */
const TAIL = ['password', 'aaaaaaaa'].join('=')
const MASKED = '[REDACTED:assignment]'
/** 写入时没有上限的，填这么多；比最长的上限（回复 16384 字）多。 */
const UNLIMITED = 20_000

// ---------- 照模式填满 ----------

/** 有固定写法的文字，拿第一个合格的。 */
const FORMATTED = [
  't-guard',
  's-0000000000000001',
  'a-0000000000000001',
  'n-0000000000000001',
  'h-0000000000000001',
  'q-0000000000000001',
  'c-0000000000000001',
  'r-0000000000000001',
  'r-1',
  '0000000000000001',
  '000000000001',
  'tr-000000000001',
  'tok_000000000001',
  'sg-000000000001',
  'oc-000000000001',
  'it.1',
  'patrol:0000000000000001',
  'step.field',
  'value',
  'ok',
  '2026-12-30T09:00',
  '0'.repeat(40),
  '0'.repeat(64),
  `k:${'0'.repeat(64)}`,
  '2026-01-01T00:00:00.000Z',
  '2026-01-01',
  'user',
  'role:aa',
  'aa',
  WS,
  'internal/a',
  'internal/patterns/a',
  'norms/a',
  'skills/a',
  'https://example.com/a',
]

type Def = Record<string, unknown> & {
  type: string
  check?: string
  checks?: { _zod: { def: { check: string; maximum?: number; minimum?: number } } }[]
}
const defOf = (s: z.core.$ZodType) => s._zod.def as unknown as Def

/** 写满的一段：连同结尾正好 `max` 个字，每次都不一样。 */
let made = 0
function longest(max: number): string {
  const tail = ` ${TAIL}`
  const mark = `${++made}`
  return mark + '字'.repeat(max - tail.length - mark.length) + tail
}

/** 自由文字填到它收得下的最长，自己试出来，不靠它声明；没有上限的填 `UNLIMITED`。 */
function textOf(s: z.core.$ZodType, at: string): string {
  const fits = (n: number) => z.safeParse(s, longest(n)).success
  let low = 32
  if (fits(low)) {
    let high = UNLIMITED + 1
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2)
      if (fits(mid)) low = mid
      else high = mid
    }
    return longest(low)
  }
  const known = FORMATTED.find((v) => z.safeParse(s, v).success)
  if (known === undefined) throw new Error(`${at} 有固定写法，FORMATTED 里没有合格的样子，请加一个`)
  return known
}

/** 一个模式的几份样子：选哪一种的每种一份，可有可无的全都写上。 */
function samples(s: z.core.$ZodType, at: string): unknown[] {
  const def = defOf(s)
  const inner = (x: unknown, name = '') => samples(x as z.core.$ZodType, `${at}${name}`)
  switch (def.type) {
    case 'string':
      return [textOf(s, at)]
    case 'object': {
      const fields = Object.entries(def.shape as object).map(
        ([key, x]) => [key, inner(x, `.${key}`)] as const,
      )
      const n = Math.max(1, ...fields.map(([, list]) => list.length))
      return Array.from({ length: n }, (_, i) =>
        Object.fromEntries(fields.map(([key, list]) => [key, list[i % list.length]])),
      )
    }
    case 'array': {
      if (def.checks?.some((c) => c._zod.def.check === 'max_length' && c._zod.def.maximum === 0))
        return [[]]
      const min = def.checks?.find((c) => c._zod.def.check === 'min_length')?._zod.def.minimum ?? 1
      const list = inner(def.element, '[]')
      for (let i = list.length; i < min; i++) list.push(...inner(def.element, '[]'))
      return [list]
    }
    case 'tuple':
      return [(def.items as unknown[]).map((x) => inner(x, '[]')[0])]
    case 'union':
      return (def.options as unknown[]).flatMap((x) => inner(x))
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'nonoptional':
    case 'catch':
      return inner(def.innerType)
    case 'pipe':
      return inner(def.out)
    case 'record':
      return [{ [String(inner(def.keyType, '{}')[0])]: inner(def.valueType, '{}')[0] }]
    case 'unknown':
    case 'any':
      return [longest(UNLIMITED)]
    case 'literal':
      return [...(def.values as unknown[])]
    case 'enum':
      return Object.values(def.entries as object).slice(0, 1)
    case 'boolean':
      return [true]
    case 'null':
      return [null]
    case 'never':
      return [undefined]
    case 'number': {
      const n = [1, 0, 5, 60, 200, 1000].find((v) => z.safeParse(s, v).success)
      if (n === undefined) throw new Error(`${at} 的数填不出来`)
      return [n]
    }
    default:
      throw new Error(`${at}：检查还不认识 ${def.type} 这种模式，请在 samples 里加上`)
  }
}

// biome-ignore lint/suspicious/noExplicitAny: 照模式填出来的，要改哪几栏只有测试知道
type Filled = Record<string, any>
/** 几处要互相对得上的，填完再改。 */
const TIDY: Partial<Record<EventType, (p: Filled) => void>> = {
  'task.created': (p) => {
    p.deliverable.spec.fields.forEach((f: { name: string }, i: number) => {
      f.name = `f${i}`
    })
  },
  'task.submitted': (p) => {
    // 证据里的网址另有上限。
    for (const f of p.fields)
      for (const r of f.refs ?? []) if (r.kind === 'url') r.ref = `https://example.com/?${TAIL}`
  },
  'task.blocked': (p) => {
    p.question.recommended = p.question.options[0].label
  },
}

function eventsOf(type: EventType): LedgerEvent[] {
  return samples(eventPayloads[type], type).map((payload, i) => {
    TIDY[type]?.(payload as Filled)
    // 别的事件几栏之间的核对不必凑齐：读的时候不核，填满文字就够。
    const parsed = isRoleVisibleEventType(type)
      ? eventPayloads[type].safeParse(payload)
      : { success: true as const, data: payload }
    if (!parsed.success)
      throw new Error(`${type} 第 ${i + 1} 份样子写不进账本，请改 samples 或 TIDY：${parsed.error}`)
    return {
      seq: 2 + i,
      ts: '2026-01-01T00:00:00.000Z',
      type,
      ...(EVENT_SCOPES[type] === 'none' ? {} : { workspace: WS }),
      ...(EVENT_SCOPES[type] === 'task' ? { task_id: 't-guard' } : {}),
      actor: 'role:aa',
      payload: parsed.data,
    } as unknown as LedgerEvent
  })
}
const contractOf = (e: LedgerEvent) =>
  e.type === 'task.created' ? (e.payload.contract as TaskView['contract']) : undefined

let s: TalkEnv | undefined
let task: TaskView | undefined
afterAll(() => s?.cleanup())

const masked = (e: LedgerEvent) =>
  ({ ...e, payload: redactDeep(e.payload, redactSecrets) }) as unknown as TaskEventOut
describe('遮蔽后变长也读得出来', () => {
  test('填满的样子里真有遮蔽后超过写入上限的', () => {
    // 正向对照：同样这些事件，用写入的模式去读是读不出来的。
    const over = ROLE_VISIBLE_EVENT_TYPES.filter((type) =>
      eventsOf(type).some((e) => !eventPayloads[type].safeParse(masked(e).payload).success),
    )
    for (const type of [
      'task.created',
      'task.submitted',
      'task.accepted',
      'task.returned',
      'task.blocked',
      'task.replied',
      'task.unblocked',
      'task.requeued',
      'task.handed_off',
      'task.noted',
    ] as const)
      expect(over).toContain(type)
  })

  test.each(EVENT_TYPES)('单条读、分页读：%s', (type) => {
    for (const e of eventsOf(type)) {
      const r = taskEventOut.safeParse(masked(e))
      if (!r.success) throw new Error(`${type}：${FIX}\n${r.error}`)
    }
  })

  test.each(ROLE_VISIBLE_EVENT_TYPES)('角色读历史和任务说明：%s', async (type) => {
    s ??= await talkEnv()
    task ??= s.task((await s.running()).id)
    const created = s.e.store.taskEvents(task.id)[0] as LedgerEvent
    const role = await loadPrincipal(s.e.home, 'bb')
    if (!role.ok) throw new Error(role.error.message)
    for (const [i, one] of eventsOf(type).entries()) {
      const e = { ...one, task_id: task.id } as LedgerEvent
      const events = type === 'task.created' ? [e] : [created, e]
      const shown = events.map(masked)
      // 太长的一条在历史里切成片给，片里不核格式：先整条核一遍。
      for (const view of roleEventViews(shown)) {
        const r = roleEventViewSchema.safeParse(view)
        if (!r.success) throw new Error(`${type} 第 ${i + 1} 份，历史：${FIX}\n${r.error}`)
      }
      let cursor: { until_seq: number; next: { seq: number; part: number } } | null = null
      let text = ''
      do {
        const page: BriefHistoryPage = s.e.must(briefHistoryPage(shown, cursor))
        const r = briefHistoryPageSchema.safeParse(page)
        if (!r.success) throw new Error(`${type} 第 ${i + 1} 份，历史：${FIX}\n${r.error}`)
        text += JSON.stringify(page.items)
        cursor = page.next === null ? null : { until_seq: page.until_seq, next: page.next }
      } while (cursor !== null)
      expect(text).not.toContain(TAIL)

      const extra = (room: number) =>
        talkBrief({ claim_id: 'c-0000000000000001', claimant: 'role:bb' }, events, room)
      const view = { ...task, contract: contractOf(e) ?? task.contract, stage: null }
      const brief = s.e.must(layoutTaskBrief(view, shown, role.data, { extra }))
      const r = taskBriefSchema.safeParse(brief)
      if (!r.success) throw new Error(`${type} 第 ${i + 1} 份，任务说明：${FIX}\n${r.error}`)
      if (type === 'task.blocked') expect(JSON.stringify(brief.approval)).toContain(MASKED)
      if (brief.approval !== undefined) briefApproval.parse(brief.approval)
      if (brief.notes !== undefined) briefNotes.parse(brief.notes)
    }
  })
})

describe('真实路由：写到上限的话遮蔽后变长', () => {
  const upTo = (max: number, by = 'a') => `${by.repeat(max - TAIL.length - 1)} ${TAIL}`

  test('换人后领取、重读、历史、读事件都读得出来，点头一段合格，对象不截', async () => {
    const t = await talkEnv()
    try {
      const { id, claim } = await t.running({ context: [upTo(512)] })
      const target = upTo(100)
      const again = await t.agree(
        id,
        claim,
        { action: 'publish', target, detail: upTo(500) },
        'agreed',
        upTo(2000, '字'),
      )
      // 申请的那个看到的是原样。
      expect(again.brief.approval.items[0].target).toBe(target)
      await t.handoff(id, 'reassign', 'bb')

      const taken = await t.claim(id, BB)
      const show = await t.e.roleCall(BB, 'GET', `/v1/tasks/${id}`)
      const history = await t.e.roleCall(BB, 'GET', `/v1/tasks/${id}?section=history`)
      const contract = await t.e.roleCall(BB, 'GET', `/v1/tasks/${id}?section=contract`)
      const events = await t.e.call('GET', `/v1/tasks/${id}?section=events&offset=0&limit=50`)
      expect([show, history, contract, events].map((r) => r.status)).toEqual([200, 200, 200, 200])
      for (const brief of [taken.brief, show.body.data]) {
        const { items } = briefApproval.parse(brief.approval)
        expect(items[0]?.target).toBe(redactSecrets(target))
        expect(items[0]?.target.length).toBeGreaterThan(100)
        expect(new TextEncoder().encode(JSON.stringify(brief)).length).toBeLessThanOrEqual(8192)
      }
      expect(history.text).toContain(MASKED)
      expect(history.text).not.toContain(TAIL)
    } finally {
      t.cleanup()
    }
  })

  test('约定里两个选项遮蔽后一样，历史照样读得出来', () => {
    const option = (c: string) => ['password', c.repeat(8)].join('=')
    const e = eventsOf('task.created')[0] as LedgerEvent
    const { deliverable } = e.payload as { deliverable: { spec: { fields: Filled[] } } }
    const choice = deliverable.spec.fields.find((f) => f.type === 'choice') as Filled
    choice.options = [option('a'), option('b')]
    expect(eventPayloads['task.created'].safeParse(e.payload).success).toBe(true)
    for (const view of roleEventViews([masked(e)])) roleEventViewSchema.parse(view)
    taskEventOut.parse(masked(e))
  })
})
