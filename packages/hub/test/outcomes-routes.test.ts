import { afterEach, describe, expect, test } from 'bun:test'
import { type OutcomeFixed, ratioWords } from '@raindown/core'
import { judgeOutcome } from '../../core/src/outcomes/judge.ts'
import { FAIL_RATE, fixedOf, tallied } from '../../core/test/fixtures/outcome-events.ts'
import { createHubApp } from '../src/app.ts'
import type { LedgerStore } from '../src/ledger/store.ts'
import type { SourceNames } from '../src/outcomes/present.ts'
import { createOutcomeRoutes } from '../src/outcomes/routes.ts'
import { tempLedger } from './ledger-helpers.ts'
import { seedOutcome } from './outcome-seed.ts'

/**
 * 看成效的两个接口（add-decision-outcomes 第 6 节 6.3；`decision-outcomes`"查看成效"）：
 * 列表、详情、筛选、不存在的编号，以及返回里没有内部信息。谁能调用由 `role-visibility-guard` 逐格核对。
 */

const USER = 'user-fixture'
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

async function ledger() {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  return l.store
}

const appFor = (store: LedgerStore, names: SourceNames = () => null) =>
  createHubApp({
    token: USER,
    mount: [{ path: '/', app: createOutcomeRoutes(store, { names: async () => names }) }],
  })

async function get(store: LedgerStore, path: string, names?: SourceNames) {
  const res = await appFor(store, names).request(path, {
    headers: { Authorization: `Bearer ${USER}` },
  })
  return { status: res.status, text: await res.text() }
}
const json = (text: string) => JSON.parse(text)

// 运行时拼出来的标记值：提交号（40 位十六进制）。
const COMMIT_MARK = ['beef', 'cafe'].join('').repeat(5)

const missed = (record = 'oc-0123456789ab'): OutcomeFixed => ({
  ...fixedOf({ record }),
  commit: COMMIT_MARK,
})
function seedMissed(store: LedgerStore, record = 'oc-0123456789ab') {
  seedOutcome(store, {
    fixed: missed(record),
    tallies: [tallied({ record, date: '2026-12-22', counted: 100, bad: 3 })],
    judged: { record, verdict: 'missed', judged_on: '2026-12-23' },
  })
}

describe('看成效', () => {
  test('命令行看结论：未达标那一句、合计与观察期每一天；没有提交号、序号、摘要、判据', async () => {
    const store = await ledger()
    seedMissed(store)
    const r = await get(store, '/v1/outcomes/oc-0123456789ab')
    expect(r.status).toBe(200)
    const d = json(r.text).data
    expect(d.summary).toBe('未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%。')
    expect(d).toMatchObject({
      id: 'oc-0123456789ab',
      state: 'judged',
      verdict: 'missed',
      late: false,
      counted: 100,
      bad: 3,
      unknown: 0,
      ratio: `${ratioWords(300)}%`,
      judge_on: '2026-12-23',
      fixed_on: '2026-12-21',
      days: [
        { date: '2026-12-22', recorded: true, complete: true, counted: 100, bad: 3, note: null },
      ],
    })
    expect(d.observe).toBe('观察 12 月 22 日这一天，至少 100 次。')
    // 返回的键只有规定的这些。
    expect(Object.keys(d).sort()).toEqual(
      [
        'id',
        'workspace',
        'decision',
        'title',
        'state',
        'measure',
        'judge_on',
        'first_day',
        'last_day',
        'verdict',
        'judged_on',
        'late',
        'summary',
        'fixed_on',
        'observe',
        'counted',
        'bad',
        'unknown',
        'ratio',
        'days',
        'tasks',
      ].sort(),
    )
    for (const secret of [COMMIT_MARK, 'c'.repeat(64), '"commit"', '"seq"', 'criteria']) {
      expect(r.text).not.toContain(secret)
    }
  })

  test('证据不足：缺的那一天写明缺什么，没记下的天也列出', async () => {
    const store = await ledger()
    const record = 'oc-0123456789ab'
    const fixed = fixedOf({
      record,
      judge_on: '2026-12-25',
      measure: { ...FAIL_RATE, observe_days: 3 },
    })
    const tallies = [
      tallied({ record, date: '2026-12-22' }),
      tallied({
        record,
        date: '2026-12-23',
        complete: false,
        reasons: ['gap'],
        gaps: [{ from: '2026-12-23T06:00:00.000Z', to: '2026-12-23T08:00:00.000Z' }],
      }),
    ]
    seedOutcome(store, {
      fixed,
      tallies,
      judged: { record, ...judgeOutcome(fixed, tallies, '2026-12-25') },
    })
    const d = json((await get(store, `/v1/outcomes/${record}`)).text).data
    expect(d.verdict).toBe('insufficient')
    expect(
      d.days.map((x: { date: string; recorded: boolean; complete: boolean }) => [
        x.date,
        x.recorded,
        x.complete,
      ]),
    ).toEqual([
      ['2026-12-22', true, true],
      ['2026-12-23', true, false],
      ['2026-12-24', false, false],
    ])
    expect(d.days[1].note).toContain('没有有效数据')
    // 已判的度量里没记下的那天直说没统计到。
    expect(d.days[2].note).toContain('没统计到')
    expect(d.summary.startsWith('证据不足：')).toBe(true)
  })

  test('在测的：只有进度，没记下的天不下结论', async () => {
    const store = await ledger()
    seedOutcome(store, { fixed: missed() })
    const d = json((await get(store, '/v1/outcomes/oc-0123456789ab')).text).data
    expect(d).toMatchObject({ state: 'pending', summary: '已记下 0/1 天', late: false })
    expect(d).not.toHaveProperty('verdict')
    expect(d.days).toEqual([
      {
        date: '2026-12-22',
        recorded: false,
        complete: false,
        counted: 0,
        bad: 0,
        unknown: 0,
        note: null,
      },
    ])
  })

  test('列表：新定下的在前，可按状态和项目筛；筛不到是空数组', async () => {
    const store = await ledger()
    seedMissed(store, 'oc-000000000001')
    seedOutcome(store, {
      fixed: {
        ...fixedOf({ record: 'oc-000000000002', judge_on: '2026-12-30' }),
        decision: 'internal/decisions/other',
      },
    })
    const idsOf = async (q: string) =>
      json((await get(store, `/v1/outcomes${q}`)).text).data.outcomes.map(
        (o: { id: string }) => o.id,
      )
    expect(await idsOf('')).toEqual(['oc-000000000002', 'oc-000000000001'])
    expect(await idsOf('?state=pending')).toEqual(['oc-000000000002'])
    expect(await idsOf('?state=judged')).toEqual(['oc-000000000001'])
    expect(await idsOf('?workspace=ws/demo')).toEqual(['oc-000000000002', 'oc-000000000001'])
    expect(await idsOf('?workspace=ws/none')).toEqual([])
    const first = json((await get(store, '/v1/outcomes?state=judged')).text).data.outcomes[0]
    expect(first.summary).toBe('未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%。')
    expect(first.measure).toContain('首页加缓存')
    expect(Object.keys(first)).not.toContain('commit')
  })

  test('度量那句写数据源的显示名；数据源已删时用标识，和中文之间留空格', async () => {
    const store = await ledger()
    seedMissed(store)
    const named = json(
      (
        await get(store, '/v1/outcomes/oc-0123456789ab', (id) =>
          id === 'demo-site' ? '演示官网' : null,
        )
      ).text,
    ).data
    expect(named.measure).toContain('演示官网的失败比例不超过 2%')
    expect(named.measure).not.toContain('demo-site')
    const listed = json((await get(store, '/v1/outcomes', () => '演示官网')).text).data.outcomes[0]
    expect(listed.measure).toContain('演示官网的失败比例')
    const gone = json((await get(store, '/v1/outcomes/oc-0123456789ab')).text).data
    expect(gone.measure).toContain('demo-site 的失败比例')
  })

  test('没有任何成效是空列表；筛选条件写错 400，不存在或写法不对的编号 404', async () => {
    const store = await ledger()
    expect(json((await get(store, '/v1/outcomes')).text).data).toEqual({ outcomes: [] })
    expect((await get(store, '/v1/outcomes?state=done')).status).toBe(400)
    expect((await get(store, '/v1/outcomes?workspace=demo')).status).toBe(400)
    // 阳性对照：存在的编号 200。
    seedMissed(store)
    expect((await get(store, '/v1/outcomes/oc-0123456789ab')).status).toBe(200)
    for (const id of ['oc-ffffffffffff', 'bogus', 'oc-0123456789ab%2F..']) {
      const r = await get(store, `/v1/outcomes/${id}`)
      expect([id, r.status, json(r.text).error.code]).toEqual([id, 404, 'not_found'])
    }
  })
})
