import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  getEntry,
  initRaindownHome,
  KB_OUTCOMES_JUDGED_MAX,
  kbGetOutput,
  kbGetResearch,
  measureDigest,
  type OutcomeFixed,
  ok,
  type Principal,
  RESEARCH_DATA_HINT,
  roleOutcomeSentence,
} from '@raindown/core'
import { FAIL_RATE, fixedOf, tallied } from '../../core/test/fixtures/outcome-events.ts'
import { internalHeaderOf, tempHome, writeKbFile } from '../../core/test/helpers.ts'
import { createHubApp } from '../src/app.ts'
import { createKbRoutes } from '../src/kb/index.ts'
import type { LedgerStore } from '../src/ledger/store.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import { tempLedger } from './ledger-helpers.ts'
import { seedOutcome } from './outcome-seed.ts'
import { roleSecret } from './roles-fixtures.ts'

/**
 * 读决策时带上成效（add-decision-outcomes 第 6 节 6.4；`knowledge-access`"读决策时带上成效"、
 * `role-visibility`"角色读到的成效"）。成效直接写进账本，不等日报那一步（第 5 节）。
 * 提交号、判据摘要、数据源名、旧标题都用运行时拼出来的标记值查。
 */

const DECISION = 'internal/decisions/faster-home'
const NOTE = 'internal/notes/cache-note'
const TOKEN = roleSecret(2)
const TASK = 'fls_outcomes-task'

// 运行时拼出来的标记值：提交号（40 位十六进制）、旧标题。
const COMMIT_MARK = ['feed', 'face'].join('').repeat(5)
const OLD_TITLE = ['旧标题', 'x7a3'].join('')
/** 定下时的数据源名：配置名不进角色看到的返回。 */
const SOURCE_MARK = FAIL_RATE.source

let home: string
const cleanups: (() => void)[] = []

/** 定下 → 记一天（坏 3/100）→ 判未达标。 */
const missedFixed = (record = 'oc-0123456789ab', o: Partial<OutcomeFixed> = {}): OutcomeFixed => ({
  ...fixedOf({ record, title: OLD_TITLE }),
  commit: COMMIT_MARK,
  ...o,
})
function seedMissed(store: LedgerStore, record = 'oc-0123456789ab') {
  seedOutcome(store, {
    fixed: missedFixed(record),
    tallies: [tallied({ record, date: '2026-12-22', counted: 100, bad: 3 })],
    judged: { record, verdict: 'missed', judged_on: '2026-12-23' },
  })
}

async function ledger() {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  return l.store
}

let workspaces = ['ws/demo', 'ws/global']
const principal = (): Principal => ({
  id: 'bot',
  name: '自动评审',
  kind: 'automated',
  owner: 'user',
  workspaces,
  can: [],
  reads_external: false,
  claim_minutes: 120,
})
const roleIdentity = {
  id: 'tok_000000000002',
  actor: 'role:bot',
  role: { id: 'bot', kind: 'automated' as const, delegate: false },
}

/** 一个中枢应用：读同一份知识库，成效取自这个账本。 */
function appFor(store: LedgerStore) {
  return createHubApp({
    token: 'user-fixture',
    tokens: {
      authenticate: (t: string) => (t === TOKEN ? roleIdentity : null),
      active: (id: string) => (id === roleIdentity.id ? roleIdentity : null),
    } as unknown as HubTokenStore,
    principals: async () => ok(principal()),
    taskTokens: {
      authenticate: (t: string) =>
        t === TASK
          ? { actor: 'dev', task_id: 't1', workspace: 'ws/demo', lease_id: 'l1', attempt: 1 }
          : null,
    },
    mount: [{ path: '/', app: createKbRoutes({ home, ledger: store }) }],
  })
}

async function call(app: ReturnType<typeof appFor>, path: string, body: unknown, token = TOKEN) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, text: await res.text() }
}
const getDecision = (app: ReturnType<typeof appFor>, token = TOKEN, id = DECISION) =>
  call(app, '/v1/kb/get', { id }, token)
const dataOf = (text: string) => JSON.parse(text).data as Record<string, unknown>

beforeAll(async () => {
  home = tempHome('raindown-outcomes-kb-')
  const r = await initRaindownHome(home)
  if (!r.ok) throw new Error(r.error.message)
  writeKbFile(
    home,
    'internal/decisions/faster-home.md',
    internalHeaderOf('decision', {
      title: '首页加缓存',
      workspace: 'ws/demo',
      decided_on: '2026-12-20',
      judge_on: '2026-12-23',
      measure: FAIL_RATE,
    }),
  )
  writeKbFile(
    home,
    'internal/decisions/no-measure.md',
    internalHeaderOf('decision', { title: '没写度量的决策', workspace: 'ws/demo' }),
  )
  writeKbFile(home, 'internal/notes/cache-note.md', {
    type: 'note',
    title: '缓存笔记',
    summary: '普通笔记',
    workspace: 'ws/demo',
  })
})
afterAll(() => {
  for (const c of cleanups.splice(0)) c()
  rmSync(dirname(home), { recursive: true, force: true })
})

describe('换了工具的会话读决策', () => {
  test('角色与派工会话都看到成效：结论、判定日、那一句人话；没有提交号、序号、摘要和旧标题', async () => {
    workspaces = ['ws/demo', 'ws/global']
    const store = await ledger()
    seedMissed(store)
    const app = appFor(store)
    const fixed = missedFixed()
    const sentence = roleOutcomeSentence(
      fixed,
      [tallied({ record: fixed.record, date: '2026-12-22', counted: 100, bad: 3 })],
      { record: fixed.record, verdict: 'missed', judged_on: '2026-12-23' },
    )
    // 阳性对照：模板本身就是规格里的那句话。
    expect(sentence).toBe('未达标：坏的比例 3.0%（100 次里 3 次），目标不超过 2%。')
    for (const token of [TOKEN, TASK]) {
      const r = await getDecision(app, token)
      expect(r.status).toBe(200)
      const outcomes = dataOf(r.text).outcomes as Record<string, unknown>[]
      expect(outcomes).toEqual([
        {
          id: 'oc-0123456789ab',
          state: 'judged',
          verdict: 'missed',
          judge_on: '2026-12-23',
          late: false,
          sentence,
        },
      ])
      const shown = JSON.stringify(outcomes)
      for (const secret of [
        COMMIT_MARK,
        OLD_TITLE,
        SOURCE_MARK,
        measureDigest(FAIL_RATE, '2026-12-23'),
        'c'.repeat(64),
      ]) {
        expect(shown).not.toContain(secret)
      }
      // 原来的条目内容原样还在。
      expect(dataOf(r.text).id).toBe(DECISION)
    }
  })

  test('在测的一份排在前面，已判的只带最近 3 份（按判定先后）', async () => {
    const store = await ledger()
    // 五份已判（同一决策、不同判定日、中途截断即可）；最后一份定下后还在测。
    for (let i = 1; i <= KB_OUTCOMES_JUDGED_MAX + 2; i++) {
      const record = `oc-00000000000${i}`
      const judge_on = `2026-12-${String(22 + i).padStart(2, '0')}`
      seedOutcome(store, {
        fixed: missedFixed(record, {
          ...fixedOf({ record, judge_on }),
          commit: COMMIT_MARK,
          title: OLD_TITLE,
        }),
        judged: {
          record,
          verdict: 'insufficient',
          cut: 'measure_changed',
          judged_on: '2026-12-21',
        },
      })
    }
    seedOutcome(store, {
      fixed: {
        ...fixedOf({ record: 'oc-000000000099', judge_on: '2026-12-31' }),
        commit: COMMIT_MARK,
      },
    })
    const r = await getDecision(appFor(store))
    const outcomes = dataOf(r.text).outcomes as { id: string; state: string; cut?: string }[]
    expect(outcomes.map((o) => [o.id, o.state])).toEqual([
      ['oc-000000000099', 'pending'],
      ['oc-000000000005', 'judged'],
      ['oc-000000000004', 'judged'],
      ['oc-000000000003', 'judged'],
    ])
    expect(outcomes[1]?.cut).toBe('measure_changed')
    expect(outcomes[0]).not.toHaveProperty('verdict')
  })

  test('没有成效记录的决策不带 outcomes，与不接账本时的读取逐字节相同', async () => {
    const store = await ledger()
    seedMissed(store)
    const withLedger = await getDecision(appFor(store), TOKEN, 'internal/decisions/no-measure')
    expect(withLedger.status).toBe(200)
    expect(dataOf(withLedger.text)).not.toHaveProperty('outcomes')
    const empty = await getDecision(appFor(await ledger()))
    // 同一条决策，账本里没有它的成效：没有这个字段。
    expect(dataOf(empty.text)).not.toHaveProperty('outcomes')
    const local = await getEntry(home, DECISION, {
      kind: 'role',
      principal: {
        id: 'bot',
        workspaces: ['ws/demo', 'ws/global'],
        reads_external: false,
        can: [],
      },
    })
    expect(dataOf(empty.text)).toEqual(local.ok ? JSON.parse(JSON.stringify(local.data)) : null)
  })
})

describe('谁能看', () => {
  test('读不到这条决策的角色：与不存在逐字节相同；项目里有没有成效都一样', async () => {
    const withOutcome = await ledger()
    seedMissed(withOutcome)
    const without = await ledger()
    // 正向对照：范围里有项目的角色在有成效的库里读到了 outcomes，没有成效的库里没有。
    workspaces = ['ws/demo', 'ws/global']
    expect(dataOf((await getDecision(appFor(withOutcome))).text)).toHaveProperty('outcomes')
    expect(dataOf((await getDecision(appFor(without))).text)).not.toHaveProperty('outcomes')

    workspaces = ['ws/other']
    const a = await getDecision(appFor(withOutcome))
    const b = await getDecision(appFor(without))
    const missing = await getDecision(appFor(without), TOKEN, 'internal/decisions/never-written')
    expect(a.status).toBe(404)
    expect(a).toEqual(b)
    expect(a.text.replace(DECISION, 'X')).toBe(
      missing.text.replace('internal/decisions/never-written', 'X'),
    )
    expect(a.text).not.toContain('oc-')
    workspaces = ['ws/demo', 'ws/global']
  })

  test('同一请求、两份库：除 outcomes 外逐字节相同，outcomes 只含规定的字段', async () => {
    workspaces = ['ws/demo', 'ws/global']
    const withOutcome = await ledger()
    seedMissed(withOutcome)
    const without = await ledger()
    const a = await getDecision(appFor(withOutcome))
    const b = await getDecision(appFor(without))
    const { outcomes, ...rest } = dataOf(a.text)
    expect(Array.isArray(outcomes)).toBe(true)
    expect(JSON.stringify(rest)).toBe(JSON.stringify(dataOf(b.text)))
    expect(Object.keys((outcomes as object[])[0] as object).sort()).toEqual(
      ['id', 'judge_on', 'late', 'sentence', 'state', 'verdict'].sort(),
    )
  })

  test('同一路径换了项目：新项目的条目不带旧项目的成效', async () => {
    const store = await ledger()
    seedMissed(store)
    workspaces = ['ws/demo', 'ws/other', 'ws/global']
    // 先在原项目读到（阳性对照）。
    expect(dataOf((await getDecision(appFor(store))).text)).toHaveProperty('outcomes')
    writeKbFile(
      home,
      'internal/decisions/faster-home.md',
      internalHeaderOf('decision', {
        title: '首页加缓存',
        workspace: 'ws/other',
        decided_on: '2026-12-20',
        judge_on: '2026-12-23',
        measure: FAIL_RATE,
      }),
    )
    try {
      const moved = await getDecision(appFor(store))
      expect(moved.status).toBe(200)
      expect(dataOf(moved.text).fields).toMatchObject({ workspace: 'ws/other' })
      expect(dataOf(moved.text)).not.toHaveProperty('outcomes')
      expect(moved.text).not.toContain('oc-0123456789ab')
    } finally {
      writeKbFile(
        home,
        'internal/decisions/faster-home.md',
        internalHeaderOf('decision', {
          title: '首页加缓存',
          workspace: 'ws/demo',
          decided_on: '2026-12-20',
          judge_on: '2026-12-23',
          measure: FAIL_RATE,
        }),
      )
      workspaces = ['ws/demo', 'ws/global']
    }
  })
})

describe('只加在可信的决策上', () => {
  test('不是决策的条目、外部调研、检索与字段查询都不带成效', async () => {
    workspaces = ['ws/demo', 'ws/global']
    const store = await ledger()
    seedMissed(store)
    // 一份指向普通笔记标识的成效（只有账本里有它）：笔记不是决策，读出来没有 outcomes。
    seedOutcome(store, {
      fixed: { ...fixedOf({ record: 'oc-00000000aaaa' }), decision: NOTE, commit: COMMIT_MARK },
    })
    const app = appFor(store)
    const note = await getDecision(app, TOKEN, NOTE)
    expect(note.status).toBe(200)
    expect(dataOf(note.text)).not.toHaveProperty('outcomes')
    // 外部调研：没资格的角色得到与不存在相同的 404，也不带成效。
    const research = await getDecision(app, TOKEN, 'research/demo/r-0123456789ab')
    expect(research.text).not.toContain('outcomes')
    // 检索与字段查询：阳性对照是这条决策能被找到。
    for (const [path, body] of [
      ['/v1/kb/search', { query: '首页加缓存' }],
      ['/v1/kb/query', { filters: ['type=decision'] }],
    ] as const) {
      const r = await call(app, path, body, path === '/v1/kb/query' ? TASK : TOKEN)
      expect(r.status).toBe(200)
      expect(r.text).toContain(DECISION)
      expect(r.text).not.toContain('outcomes')
      expect(r.text).not.toContain('oc-0123456789ab')
    }
  })

  test('外部调研的返回模式不接受 outcomes（结构上加不进去）；可信条目的模式接受', () => {
    const research = {
      id: 'research/demo/r-0123456789ab',
      tier: 'research' as const,
      unverified: true as const,
      expired: false,
      hint: RESEARCH_DATA_HINT,
      data: [],
    }
    expect(kbGetResearch.safeParse(research).success).toBe(true)
    expect(kbGetResearch.safeParse({ ...research, outcomes: [] }).success).toBe(false)
    const trusted = {
      id: DECISION,
      tier: 'internal' as const,
      title: 't',
      summary: 's',
      body: '',
      fields: {},
    }
    expect(kbGetOutput.safeParse({ ...trusted, outcomes: [] }).success).toBe(true)
  })
})
