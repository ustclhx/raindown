import { afterEach, describe, expect, test } from 'bun:test'
import { REPORT_OUTCOMES_HEADING } from '@raindown/core'
import { briefContext } from '../src/briefs/index.ts'
import {
  at,
  dec,
  failRate,
  OTHER_WS,
  type OutcomeEnv,
  outcomeEnv,
  WS,
} from './outcomes-fixtures.ts'
import { boundSecret } from './roles-fixtures.ts'
import { sseReader, testToken } from './server-fixtures.ts'

/**
 * 决策成效只给本人（add-decision-outcomes D8，与 D9 一致）：两个项目各一份成效，逐个身份核对收件箱列表、
 * 操作、单条事件、事件流补发与实时推送、简报中枢数据；本人是正向对照。
 */

const BOUND = 9
const envs: OutcomeEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

/** 两个项目：各一份未达标（`oc.`）、各一条没能生效（`ocx.`）；坏掉的数据源让日报要看一眼（`rpt.`）。 */
async function world() {
  const e = await outcomeEnv({ roles: true, boundToken: BOUND })
  envs.push(e)
  e.pushSource('s1', 10, {}, WS)
  e.pushSource('s2', 10, {}, OTHER_WS)
  for (const [id, ws, source] of [
    ['a', WS, 's1'],
    ['b', OTHER_WS, 's2'],
    ['x', WS, 'nowhere'],
    ['y', OTHER_WS, 'nowhere'],
  ] as const) {
    e.writeDecision(`internal/decisions/${id}`, {
      workspace: ws,
      judge_on: dec(23),
      measure: failRate({ source }),
    })
  }
  await e.commit()
  expect(await e.fire(21)).toBe(true)
  e.push('s1', at(21, 23), at(23, 0, 30), 10 * 60_000, () => true, WS)
  e.push('s2', at(21, 23), at(23, 0, 30), 10 * 60_000, () => true, OTHER_WS)
  e.breakSource()
  return e
}

const wakeHeaders = async (e: OutcomeEnv) => ({
  Authorization: `Bearer ${(await e.wakeToken('instruction')).token}`,
})
async function readers(e: OutcomeEnv): Promise<Record<string, Record<string, string>>> {
  return {
    degraded: { Authorization: `Bearer ${testToken}`, 'X-Raindown-Actor': 'claude' },
    bound: { Authorization: `Bearer ${boundSecret(BOUND)}` },
    wake: await wakeHeaders(e),
  }
}
const OWNER = { Authorization: `Bearer ${testToken}` }

async function get(e: OutcomeEnv, path: string, headers: Record<string, string>) {
  const res = await e.app.request(path, { headers })
  return { status: res.status, text: await res.text() }
}
async function act(e: OutcomeEnv, id: string, headers: Record<string, string>) {
  const res = await e.app.request(`/v1/inbox/${encodeURIComponent(id)}/act`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'dismiss' }),
  })
  return { status: res.status, text: await res.text() }
}

/** 文字里有没有成效的痕迹：成效条目编号、成效事件、日报的成效一段、详情链接。 */
const leaks = (text: string) =>
  [
    /"oc\.oc-/,
    /"ocx\./,
    /"outcome\./,
    /"source":"outcome"/,
    /成效/,
    /没能生效/,
    /\/ui\/outcomes\//,
  ].filter((r) => r.test(text))

/** 读事件流直到出现 `until`（一个普通任务的编号），返回读到的全部消息。 */
async function readUntil(res: Response, until: string) {
  expect(res.status).toBe(200)
  const reader = sseReader(res)
  const seen: string[] = []
  try {
    for (;;) {
      const m = await reader.next()
      seen.push(m)
      if (m.includes(until)) return seen.join('\n\n')
    }
  } finally {
    await reader.cancel()
  }
}

describe('成效只给本人', () => {
  test('两个项目的成效条目与日报成效一段：降级身份、普通绑定、主管唤醒都看不到，本人都看得到', async () => {
    const e = await world()
    const ws = await readers(e)
    // 实时：判定之前先订阅。
    const after = e.store.latestEvent()?.seq ?? 0
    const live = Object.fromEntries(
      await Promise.all(
        [...Object.entries(ws), ['owner', OWNER] as const].map(
          async ([k, h]) =>
            [k, await e.app.request(`/v1/events?after=${after}`, { headers: h })] as const,
        ),
      ),
    )
    expect(await e.fire(23)).toBe(true)
    const sentinel = (await e.create({ goal: '普通任务' })).id

    const items = e.store.listInboxItems({ limit: -1 })
    const ownerOnly = items.filter((i) => i.id.startsWith('oc.') || i.id.startsWith('ocx.'))
    // 两个项目各一条 oc.、一条 ocx.。
    expect(ownerOnly.map((i) => [i.id.split('.')[0], i.workspace]).sort()).toEqual([
      ['oc', WS],
      ['oc', OTHER_WS],
      ['ocx', WS],
      ['ocx', OTHER_WS],
    ])
    const rpt = items.find((i) => i.id === `rpt.${dec(22)}`)
    expect(rpt?.body).toContain(REPORT_OUTCOMES_HEADING)

    const ownerOnlySeqs = e.store
      .eventsAfter(0, undefined, 100_000)
      .filter(
        (x) =>
          x.type.startsWith('outcome.') ||
          (x.type === 'report.daily' &&
            ((x.payload as { outcomes?: unknown[] }).outcomes?.length ?? 0) > 0) ||
          (x.type === 'inbox.item_created' &&
            /^(oc|ocx|rpt)\./.test((x.payload as { item_id: string }).item_id)),
      )
    // 2 定下、2 计数、2 判定、带成效的日报 1 份、2 条 oc.、2 条 ocx.、带成效一段的 rpt. 1 条。
    expect(ownerOnlySeqs.map((x) => x.type).sort()).toEqual([
      ...Array(5).fill('inbox.item_created'),
      ...Array(2).fill('outcome.fixed'),
      ...Array(2).fill('outcome.judged'),
      ...Array(2).fill('outcome.tallied'),
      'report.daily',
    ])
    const missing = await get(e, '/v1/events/99999999', OWNER)

    for (const [who, h] of Object.entries(ws)) {
      // 列表：没有成效条目；日报条目去掉成效一段。
      const listed = await get(e, '/v1/inbox?state=open', h)
      expect([who, listed.status, leaks(listed.text)]).toEqual([who, 200, []])
      if (who !== 'wake') expect(listed.text).toContain(`rpt.${dec(22)}`)
      // 操作：和不存在的条目一样。
      const none = await act(e, 'oc.oc-000000000000', h)
      for (const i of ownerOnly) {
        const r = await act(e, i.id, h)
        expect([who, r.status, r.text]).toEqual([
          who,
          none.status,
          none.text.replace('oc.oc-000000000000', i.id),
        ])
      }
      // 单条事件：和不存在一样（降级身份本来就读不了单条事件，一律 403）。
      const absent = await get(e, '/v1/events/99999999', h)
      for (const { seq } of ownerOnlySeqs) {
        const r = await get(e, `/v1/events/${seq}`, h)
        expect([who, seq, r.status, r.text]).toEqual([who, seq, absent.status, absent.text])
      }
      // 补发：读到普通任务为止，没有成效的痕迹。
      const replay = await readUntil(
        await e.app.request('/v1/events?after=0', { headers: h }),
        sentinel,
      )
      expect([who, 'replay', leaks(replay)]).toEqual([who, 'replay', []])
      // 实时推送。
      const pushed = await readUntil(live[who] as Response, sentinel)
      expect([who, 'live', leaks(pushed)]).toEqual([who, 'live', []])
    }
    // 简报中枢数据：别的读者没有成效条目。
    for (const w of [WS, OTHER_WS]) {
      const other = JSON.stringify(briefContext(e.store, w, { kind: 'other' }))
      expect(leaks(other)).toEqual([])
      const mine = briefContext(e.store, w, { kind: 'user' }).inbox.map((i) => i.title)
      expect(mine.sort()).toEqual(
        [
          `成效未达标：决策 internal/decisions/${w === WS ? 'a' : 'b'}`,
          `成效目标没能生效：决策 internal/decisions/${w === WS ? 'x' : 'y'}`,
        ].sort(),
      )
    }

    // 正向对照：本人。
    const mine = await get(e, '/v1/inbox?state=open', OWNER)
    for (const i of ownerOnly) expect(mine.text).toContain(`"${i.id}"`)
    expect(mine.text).toContain(REPORT_OUTCOMES_HEADING)
    for (const { seq } of ownerOnlySeqs) {
      expect((await get(e, `/v1/events/${seq}`, OWNER)).status).toBe(200)
    }
    expect(missing.status).toBe(404)
    const replay = await readUntil(
      await e.app.request('/v1/events?after=0', { headers: OWNER }),
      sentinel,
    )
    expect(replay).toContain('"outcome.judged"')
    expect(replay).toContain('"ocx.')
    const pushed = await readUntil(live.owner as Response, sentinel)
    expect(pushed).toContain('"outcome.judged"')
    expect(pushed).toContain(REPORT_OUTCOMES_HEADING)
    for (const i of ownerOnly) {
      const r = await act(e, i.id, OWNER)
      expect([i.id, r.status]).toEqual([i.id, 200])
    }
  })
})
