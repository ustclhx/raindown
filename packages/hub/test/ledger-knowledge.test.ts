import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type KbLane,
  knowledgeSignalIdOf,
  openDatabase,
  ownerOnlyEvent,
  scheduleGroup,
  suggestionCreatedPayload,
  suggestionDigest,
  suggestionFingerprint,
  toEventOut,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import { VALID_PAYLOADS } from '../../core/test/fixtures/observation-events.ts'
import { type EventInput, type LedgerStore, openLedger, PROJECTION_TABLES } from '../src/index.ts'
import {
  CURATOR,
  commitBrain,
  fingerprintKb,
  kbEnv,
  NORM,
  normDoc,
  proposedKb,
  put,
  restart,
} from './kb-diff-fixtures.ts'
import {
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  must,
  pinnedGeneral,
  stepClock,
  tempLedger,
  WS,
} from './ledger-helpers.ts'

/**
 * 知识演进的账本（add-knowledge-evolution 1.1，design D8；task-ledger"知识演进的事件"）：六种事件谁能写、
 * 前面要有什么，五处可选字段，投影多出来的五列，旧数据目录升级。这里直接写事件，不经过业务服务。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

const FIXTURE = join(import.meta.dir, 'fixtures', 'suggestions-v1')
const NEW_COLUMNS = ['lane', 'counted', 'verdict', 'reverted', 'restored']
/** 任务表里跟着托管任务一起去掉的列（remove-managed-dispatch）。 */
const GONE_COLUMNS = [
  'attempt',
  'cancel_requested',
  'result_json',
  'last_activity_at',
  'activity_json',
  'resume_json',
  'branch',
  'worktree',
  'repo_snapshot_json',
]
const BY = 'curator'
const role = { actor: `role:${BY}` }
const user = { actor: 'user' }
const hub = { actor: 'hub' }
const FP = 'b'.repeat(64)
const COMMIT = 'c'.repeat(40)
const DAY_MS = 86_400_000
const AUTO: KbLane = { auto: true }
const OWNER: KbLane = { auto: false, reasons: ['not_note'] }

const sg = (n: number) => `sg-${n.toString(16).padStart(12, '0')}`
const sha = (t: string) => createHash('sha256').update(t).digest('hex')
const ev = (type: string, payload: unknown, workspace: string | null = WS): EventInput =>
  ({ type, payload, ...(workspace === null ? {} : { workspace }) }) as unknown as EventInput

/** 一份知识差异；`lane` 不给就是旧格式的记录。 */
function proposed(n: number, lane?: KbLane): EventInput {
  const after = `第 ${n} 条正文\n`
  const path = `internal/note-${n}`
  const content = {
    workspace: WS,
    by: BY,
    kind: 'kb_diff' as const,
    kb_diff: { tier: 'internal' as const, path, base: null, after, after_digest: sha(after) },
    why: '写下来',
    touches: ['other' as const],
    target: path,
  }
  return ev('suggestion.created', {
    id: sg(n),
    ...content,
    ...(lane === undefined ? {} : { lane }),
    digest: suggestionDigest(content),
  })
}
const effect = (n: number, over: Record<string, unknown> = {}) => ({
  kind: 'kb_diff',
  path: `internal/note-${n}`,
  commit: COMMIT,
  after_digest: sha(`第 ${n} 条正文\n`),
  ...over,
})
const decided = (type: string, n: number, over = {}) =>
  ev(type, { id: sg(n), fingerprint: FP, effect: effect(n, over) })
const autoApproved = (n: number, over = {}) => decided('suggestion.auto_approved', n, over)
const approved = (n: number) => decided('suggestion.approved', n)
const rejected = (n: number) => ev('suggestion.rejected', { id: sg(n) })
const judged = (n: number, verdict: string, counted = true) =>
  ev('suggestion.judged', { id: sg(n), counted, verdict })
const reverted = (n: number, kind = 'wrong', note?: string) =>
  ev('suggestion.reverted', { id: sg(n), kind, ...(note === undefined ? {} : { note }) })
const restored = (n: number) =>
  ev('suggestion.restored', { id: sg(n), restored: true, commit: COMMIT })
const notRestored = (n: number) =>
  ev('suggestion.restored', { id: sg(n), restored: false, reason: '后来又改过，请到条目页改' })
const ON = ev('knowledge.auto_apply', { state: 'on', by: 'user' }, null)
const OFF = ev('knowledge.auto_apply', { state: 'off', by: 'user' }, null)
const STOP = ev(
  'knowledge.auto_apply',
  { state: 'off', by: 'hub', reason: '15 条里错了 2 条' },
  null,
)
const missed = (over: Record<string, unknown> = {}) =>
  ev('kb.missed', {
    reader: `role:${BY}`,
    workspace: WS,
    query: '发票抬头怎么改',
    day: '2026-12-27',
    ...over,
  })

async function ledger() {
  const clock = stepClock()
  const t = await tempLedger({ now: clock })
  cleanups.push(t.cleanup)
  return { ...t, clock }
}

/** 这次写入被拒：账本序号与全部投影都不变；返回错误码。 */
function refused(
  store: LedgerStore,
  events: EventInput[],
  o: { actor: string; actors?: string[] },
) {
  const seq = store.seq()
  const before = store.snapshot()
  const r = store.appendMany(events, o)
  expect(r.ok).toBe(false)
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
  return r.ok ? null : r.error.code
}

const rebuiltSame = (store: LedgerStore) => {
  const before = store.snapshot()
  must(store.rebuild())
  expect(store.snapshot()).toEqual(before)
}

const reportBase = VALID_PAYLOADS.find((f) => f.type === 'report.daily')?.payload
const report = (date: string, knowledge: unknown) =>
  ev(
    'report.daily',
    {
      ...reportBase,
      date,
      attention: false,
      attention_reasons: [],
      insufficient: false,
      sources: [],
      knowledge,
    },
    null,
  )
const COUNTS = {
  invalid: 0,
  legacy: 0,
  norm_too_long: 0,
  broken_link: 1,
  no_source: 0,
  stale: 0,
  orphan: 0,
  research_expired: 0,
}
const TRIAL = {
  state: 'trial',
  applied: { count: 0, suggestions: [] },
  reverted: 0,
  judged: 3,
  wrong: 1,
  missing: 47,
}

describe('旧数据目录升级', () => {
  /** 全部投影的行（按主键排），不含新加的和去掉的列。 */
  async function oldRows(path: string) {
    const db = await openDatabase(path)
    try {
      return Object.fromEntries(
        // 重发号、工作流运行、对话的表那一版还没有，夹具里也没有带重发号的上报和运行。
        PROJECTION_TABLES.filter(
          (t) => !['claim_reports', 'flow_runs', 'chat_turns'].includes(t),
        ).map((t) => [
          t,
          (db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all() as Record<string, unknown>[]).map(
            ({ basis_kind = null, flow_run = null, ...r }) => {
              // 来源两列（add-task-sharing-rules D1）：旧任务都没有来源。
              expect([basis_kind, flow_run]).toEqual([null, null])
              return Object.fromEntries(
                Object.entries(r).filter(
                  ([k]) => ![...NEW_COLUMNS, 'await_pickup_seq', ...GONE_COLUMNS].includes(k),
                ),
              )
            },
          ),
        ]),
      )
    } finally {
      db.close()
    }
  }
  /** 全部表、索引、触发器的定义。 */
  const definitions = async (path: string) => {
    const db = await openDatabase(path)
    try {
      return db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all()
    } finally {
      db.close()
    }
  }
  const ddlOf = async (path: string) => {
    const db = await openDatabase(path)
    try {
      return (
        db.prepare("SELECT sql FROM sqlite_master WHERE name = 'suggestions'").get() as {
          sql: string
        }
      ).sql
    } finally {
      db.close()
    }
  }
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'raindown-suggestions-v1-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'ledger.db')
    copyFileSync(join(FIXTURE, 'ledger.db'), path)
    return path
  }

  test('上一版写的账本：打开后旧列逐行相同、新列为空；再打开、重建都不变', async () => {
    const path = fixture()
    const before = await oldRows(path)
    expect(before.suggestions).toHaveLength(7)
    expect(await ddlOf(path)).not.toContain('lane')

    let store = await openLedger(path)
    const seq = store.seq()
    const rows = store.snapshot().suggestions as Record<string, unknown>[]
    expect(rows.map((r) => NEW_COLUMNS.map((c) => r[c]))).toEqual(
      Array(7).fill([null, null, null, null, null]),
    )
    rebuiltSame(store)
    store.close()
    expect(await ddlOf(path)).toContain('lane')
    expect(await oldRows(path)).toEqual(before)

    store = await openLedger(path)
    cleanups.push(() => store.close())
    // 只多了上面那次重建的记录，升级本身不写事件。
    expect(store.seq()).toBe(seq + 1)
    expect(store.latestKnowledgeReport('2026-12-20')?.knowledge.keys).toEqual(['0123456789ab'])
  })

  test('旧的待批建议：摘要与指纹和上一版算的一样；一律按要本人批，不能自动生效', async () => {
    const path = fixture()
    const store = await openLedger(path)
    cleanups.push(() => store.close())
    const old = JSON.parse(readFileSync(join(FIXTURE, 'pending.json'), 'utf8'))
    const s = store.getSuggestion(old.id)
    if (s?.payload.kind !== 'kb_diff') throw new Error('夹具里没有这条建议')
    const p = s.payload
    expect(suggestionDigest(p)).toBe(old.digest)
    const print = (digest: string) =>
      suggestionFingerprint({
        kind: 'kb_diff',
        id: p.id,
        digest,
        tier: p.kb_diff.tier,
        path: p.kb_diff.path,
        workspace: p.workspace,
        base: p.kb_diff.base,
        after_digest: p.kb_diff.after_digest,
        skill_root: null,
      })
    expect(print(suggestionDigest(p))).toBe(old.fingerprint)
    // 带不带 lane，摘要与指纹都一样。
    for (const lane of [AUTO, OWNER]) {
      expect(print(suggestionDigest({ ...p, lane }))).toBe(old.fingerprint)
    }
    must(store.append(ON, user))
    const e = ev('suggestion.auto_approved', {
      id: p.id,
      fingerprint: old.fingerprint,
      effect: { ...effect(1), path: p.kb_diff.path, after_digest: p.kb_diff.after_digest },
    })
    expect(refused(store, [e], hub)).toBe('invalid_event')
    must(store.append({ ...e, type: 'suggestion.approved' } as EventInput, user))
    expect(store.getSuggestion(p.id)?.state).toBe('approved')
  })

  test('没有 lane 与 by_edits 的旧建议：读出来再写回去逐字节不变，摘要还是入账时那个', async () => {
    const db = await openDatabase(fixture())
    cleanups.push(() => db.close())
    const rows = db
      .prepare("SELECT payload_json FROM events WHERE type = 'suggestion.created' ORDER BY seq")
      .all() as { payload_json: string }[]
    expect(rows).toHaveLength(7)
    for (const { payload_json } of rows) {
      const p = suggestionCreatedPayload.parse(JSON.parse(payload_json))
      expect(JSON.stringify(p)).toBe(payload_json)
      expect(suggestionDigest(p)).toBe(p.digest)
    }
  })

  test('升级前待批的差异，升级后用原来的指纹真的能批准', async () => {
    const e = await kbEnv()
    cleanups.push(() => e.cleanup())
    put(e, `${NORM}.md`, normDoc(1))
    await commitBrain(e)
    const id = await proposedKb(e, CURATOR, NORM, normDoc(2, '改过的正文\n'))
    const fingerprint = await fingerprintKb(e, id)
    e.store.close()
    // 把这张投影表换回上一版的定义。
    const old = await ddlOf(join(FIXTURE, 'ledger.db'))
    const db = await openDatabase(e.ledgerPath)
    const columns =
      'id, workspace, by_role, kind, state, payload_json, digest, created_seq, created_at'
    db.exec('ALTER TABLE suggestions RENAME TO tmp')
    db.exec(old)
    db.exec(`INSERT INTO suggestions (${columns}) SELECT ${columns} FROM tmp`)
    db.exec('DROP TABLE tmp')
    db.close()
    const { store, service } = await restart(e, cleanups)
    expect(await ddlOf(e.ledgerPath)).toContain('lane')
    const r = await service.approve(id, { fingerprint })
    expect(r.ok ? 'ok' : r.error.code).toBe('ok')
    expect(store.getSuggestion(id)).toMatchObject({ state: 'approved', decided_by: 'user' })
  })

  test('重放中断：表、索引与数据都不变，账本打不开；中断消除后重开就升级好', async () => {
    const path = fixture()
    const sql = async (text: string) => {
      const db = await openDatabase(path)
      db.exec(text)
      db.close()
    }
    await sql(
      "CREATE TRIGGER stop_replay BEFORE INSERT ON daily_reports BEGIN SELECT RAISE(ABORT, '中断'); END",
    )
    const before = [await definitions(path), await oldRows(path)]
    await expect(openLedger(path)).rejects.toThrow('账本升级失败')
    expect([await definitions(path), await oldRows(path)]).toEqual(before)

    await sql('DROP TRIGGER stop_replay')
    const store = await openLedger(path)
    must(store.append(missed(), hub))
    expect(refused(store, [missed()], hub)).toBe('duplicate_event')
    store.close()
    expect(await oldRows(path)).toEqual(before[1] as Awaited<ReturnType<typeof oldRows>>)
    // 升级好的库与新建的库定义相同。
    const fresh = join(path, '..', 'fresh.db')
    ;(await openLedger(fresh)).close()
    const names = async (p: string) =>
      ((await definitions(p)) as { type: string; name: string }[]).map((d) => `${d.type} ${d.name}`)
    expect(await names(path)).toEqual(await names(fresh))
  })
})

describe('混合账本', () => {
  test('旧建议、自动生效、带判断的裁决、退回与开关：投影各列正确，删掉投影重建逐行相同', async () => {
    const { store } = await ledger()
    for (const e of [
      proposed(1),
      proposed(2, OWNER),
      ...[3, 4, 5, 6, 7].map((n) => proposed(n, AUTO)),
    ]) {
      must(store.append(e, role))
    }
    must(store.append(approved(2), user))
    must(store.appendMany([approved(3), judged(3, 'right')], user))
    must(store.appendMany([rejected(4), judged(4, 'not_needed', false)], user))
    must(store.append(ON, user))
    must(store.append(autoApproved(5), hub))
    must(store.append(autoApproved(6), hub))
    must(store.append(reverted(5, 'wrong', '数字写错了'), user))
    must(store.append(restored(5), hub))
    must(
      store.appendMany([reverted(3, 'not_needed'), notRestored(3)], {
        ...user,
        actors: ['user', 'hub'],
      }),
    )
    must(store.append(OFF, user))
    must(store.append(missed(), hub))

    const view = (n: number) => {
      const s = store.getSuggestion(sg(n))
      return s && [s.state, s.decided_by, s.lane, s.counted, s.verdict]
    }
    expect([1, 2, 3, 4, 5, 6, 7].map(view)).toEqual([
      ['pending', null, null, null, null],
      ['approved', 'user', 'owner', null, null],
      ['approved', 'user', 'auto', true, 'right'],
      ['rejected', 'user', 'auto', false, 'not_needed'],
      ['approved', 'hub', 'auto', null, null],
      ['approved', 'hub', 'auto', null, null],
      ['pending', null, 'auto', null, null],
    ])
    const at = expect.any(String)
    expect(store.getSuggestion(sg(5))).toMatchObject({
      fingerprint: FP,
      effect: effect(5),
      reverted: { kind: 'wrong', note: '数字写错了', at },
      restored: { restored: true, commit: COMMIT, at },
    })
    expect(store.getSuggestion(sg(3))).toMatchObject({
      reverted: { kind: 'not_needed', at },
      restored: { restored: false, reason: '后来又改过，请到条目页改', at },
    })
    expect(store.getSuggestion(sg(6))).toMatchObject({ reverted: null, restored: null })
    rebuiltSame(store)
  })
})

describe('不合规的事件：整批回滚，账本序号不变', () => {
  test('写入者不对', async () => {
    const { store } = await ledger()
    for (const n of [1, 2]) must(store.append(proposed(n, AUTO), role))
    must(store.append(ON, user))
    must(store.append(autoApproved(2), hub))
    for (const [event, wrong] of [
      [autoApproved(1), 'role:curator'],
      [autoApproved(1), 'user'],
      [missed(), 'role:curator'],
      [reverted(2), 'hub'],
      [reverted(2), 'role:curator'],
      [OFF, 'hub'],
      [OFF, 'role:curator'],
      [STOP, 'user'],
    ] as const) {
      expect([event.type, wrong, refused(store, [event], { actor: wrong })]).toEqual([
        event.type,
        wrong,
        'actor_mismatch',
      ])
    }
    const pair = [approved(1), judged(1, 'right')]
    expect(refused(store, pair, { ...user, actors: ['user', 'hub'] })).toBe('actor_mismatch')
    must(store.append(reverted(2), user))
    expect(refused(store, [restored(2)], user)).toBe('actor_mismatch')
  })

  test('自动生效：开关没开、没标或标了要本人批、已经处理过、路径或内容对不上、别的项目', async () => {
    const { store } = await ledger()
    must(store.append(proposed(1, AUTO), role))
    must(store.append(proposed(2, OWNER), role))
    must(store.append(proposed(3), role))
    expect(refused(store, [autoApproved(1)], hub)).toBe('invalid_event')
    must(store.append(ON, user))
    must(store.append(OFF, user))
    expect(refused(store, [autoApproved(1)], hub)).toBe('invalid_event')
    must(store.append(ON, user))
    for (const bad of [
      autoApproved(2),
      autoApproved(3),
      autoApproved(9),
      autoApproved(1, { path: 'internal/other' }),
      autoApproved(1, { after_digest: 'd'.repeat(64) }),
      { ...autoApproved(1), workspace: 'ws/other' } as EventInput,
    ]) {
      expect(refused(store, [bad], hub)).toBe('invalid_event')
    }
    must(store.append(autoApproved(1), hub))
    expect(refused(store, [autoApproved(1)], hub)).toBe('invalid_event')
    expect(refused(store, [approved(1)], user)).toBe('invalid_event')
  })

  test('判断：单独写、没紧跟、对不上裁决、没标可以自动生效、自动生效的、记两次', async () => {
    const { store } = await ledger()
    for (const n of [1, 2, 3, 4]) must(store.append(proposed(n, AUTO), role))
    must(store.append(proposed(5, OWNER), role))
    must(store.append(proposed(6), role))
    // 裁决可以自动生效的修改，不带判断、判断没紧跟都不行；要本人批的与旧记录照旧。
    for (const bad of [
      [approved(1)],
      [rejected(1)],
      [approved(1), approved(5), judged(1, 'right')],
    ])
      expect(refused(store, bad, user)).toBe('invalid_event')
    must(store.append(approved(5), user))
    must(store.append(rejected(6), user))
    must(store.append(proposed(7, OWNER), role))
    must(store.append(proposed(8), role))
    must(store.appendMany([approved(1), judged(1, 'right')], user))
    for (const bad of [
      [judged(1, 'right')],
      [judged(2, 'right')],
      [approved(2), approved(3), judged(2, 'right')],
      [approved(2), judged(2, 'wrong')],
      [rejected(2), judged(2, 'right')],
      [approved(2), judged(3, 'right')],
      [approved(7), judged(7, 'right')],
      [approved(8), judged(8, 'right')],
      [rejected(2), judged(2, 'wrong'), judged(2, 'wrong')],
    ]) {
      expect(refused(store, bad, user)).toBe('invalid_event')
    }
    must(store.append(ON, user))
    const auto = [autoApproved(4), judged(4, 'right')]
    expect(refused(store, auto, { ...user, actors: ['hub', 'user'] })).toBe('invalid_event')
    must(store.appendMany([rejected(2), judged(2, 'wrong')], user))
  })

  test('退回与恢复：没生效的、退两次、没退就恢复、恢复两次、任务建议', async () => {
    const { store } = await ledger()
    must(store.append(proposed(1, AUTO), role))
    must(store.append(proposed(2), role))
    must(store.append(rejected(2), user))
    const task = { workspace: WS, by: BY, kind: 'task', task: { goal: '复核' }, why: '有问题' }
    must(
      store.append(
        ev('suggestion.created', { id: sg(3), ...task, touches: ['config'], digest: FP }),
        role,
      ),
    )
    for (const n of [1, 2, 3, 9]) expect(refused(store, [reverted(n)], user)).toBe('invalid_event')
    must(store.appendMany([approved(1), judged(1, 'right')], user))
    expect(refused(store, [restored(1)], hub)).toBe('invalid_event')
    must(store.append(reverted(1), user))
    expect(refused(store, [reverted(1, 'not_needed')], user)).toBe('invalid_event')
    must(store.append(notRestored(1), hub))
    expect(refused(store, [restored(1)], hub)).toBe('invalid_event')
  })

  test('开关：开着不能再开，没开着不能停；中枢不能开', async () => {
    const { store } = await ledger()
    expect(refused(store, [OFF], user)).toBe('invalid_event')
    must(store.append(ON, user))
    expect(refused(store, [ON], user)).toBe('invalid_event')
    must(store.append(OFF, user))
    const byHub = ev('knowledge.auto_apply', { state: 'on', by: 'hub' }, null)
    expect(refused(store, [byHub], hub)).toBe('invalid_event')
  })

  test('本人开关可以附原因：先脱敏再截断，重放后不变；中枢停用必须写原因', async () => {
    const { store } = await ledger()
    const by = (state: string, reason: string) =>
      ev('knowledge.auto_apply', { state, by: 'user', reason }, null)
    const token = `ghp_${'a1B2'.repeat(9)}`
    must(store.append(by('on', '判满了，先开着'), user))
    must(store.append(by('off', `暂时停用 ${token}`), user))
    must(store.append(ON, user))
    must(store.append(by('off', `${'停'.repeat(490)} ${token}`), user))
    const reasons = store
      .eventsAfter(0)
      .flatMap((e) => (e.type === 'knowledge.auto_apply' ? [e.payload.reason] : []))
    expect(reasons.slice(0, 3)).toEqual(['判满了，先开着', expect.any(String), undefined])
    expect(reasons[1]).toMatch(/^暂时停用 \[REDACTED/)
    expect(reasons[3]).toHaveLength(500)
    expect(JSON.stringify(reasons)).not.toContain('a1B2')
    rebuiltSame(store)
    must(store.append(ON, user))
    const silent = ev('knowledge.auto_apply', { state: 'off', by: 'hub' }, null)
    expect(refused(store, [silent], hub)).toBe('invalid_event')
    expect(refused(store, [by('off', '')], user)).toBe('invalid_event')
  })
})

describe('中枢停用要有越线的事实', () => {
  /** 开启后自动生效 `count` 条，从第 `from` 条起编号。 */
  function applied(store: LedgerStore, from: number, count: number) {
    for (let n = from; n < from + count; n++) {
      must(store.append(proposed(n, AUTO), role))
      must(store.append(autoApproved(n), hub))
    }
  }
  const both = { ...user, actors: ['user', 'hub'] }

  test('只错 1 条、刚好一成都不够；同批里退回第 2 条越线时可以停用', async () => {
    const { store } = await ledger()
    must(store.append(ON, user))
    applied(store, 1, 5)
    // 1/5 超过一成，但只有 1 条。
    expect(refused(store, [reverted(1), STOP], both)).toBe('invalid_event')
    applied(store, 6, 10)
    must(store.append(reverted(1), user))
    // 以"不需要"退回的不算错。
    expect(refused(store, [reverted(2, 'not_needed'), STOP], both)).toBe('invalid_event')
    must(store.appendMany([reverted(2), STOP], both))
    rebuiltSame(store)
    // 停用后要本人重新开启，才能再自动生效。
    must(store.append(proposed(99, AUTO), role))
    expect(refused(store, [autoApproved(99)], hub)).toBe('invalid_event')
    // 上次开启之前的不算进这一轮。
    must(store.append(ON, user))
    expect(refused(store, [STOP], hub)).toBe('invalid_event')
  })

  test('对的滑出 30 天后也会越线', async () => {
    const { store, clock } = await ledger()
    must(store.append(ON, user))
    applied(store, 1, 10)
    clock.advance(20 * DAY_MS)
    applied(store, 11, 15)
    must(store.append(reverted(11), user))
    must(store.append(reverted(12), user))
    // 25 条里错 2 条。
    expect(refused(store, [STOP], hub)).toBe('invalid_event')
    clock.advance(15 * DAY_MS)
    must(store.append(STOP, hub))
  })

  test('二十条里错两条正好一成，不停用', async () => {
    const { store } = await ledger()
    must(store.append(ON, user))
    applied(store, 1, 20)
    must(store.append(reverted(1), user))
    expect(refused(store, [reverted(2), STOP], both)).toBe('invalid_event')
  })
})

describe('搜不到', () => {
  test('同一读者同一查询一天一次；换读者、换查询、换一天是新的一条', async () => {
    const { store } = await ledger()
    must(store.append(missed(), hub))
    expect(refused(store, [missed()], hub)).toBe('duplicate_event')
    must(store.append(missed({ reader: 'role:helper' }), hub))
    must(store.append(missed({ query: '发票抬头在哪' }), hub))
    must(store.append(missed({ day: '2026-12-28' }), hub))
    rebuiltSame(store)
  })

  test('读者只有角色；项目要对得上', async () => {
    const { store } = await ledger()
    expect(refused(store, [missed({ reader: 'task:t_1' })], hub)).toBe('invalid_event')
    expect(refused(store, [missed({ workspace: 'ws/other' })], hub)).toBe('invalid_event')
  })

  test('先去掉密钥再截到 200 字，截断处不留半截密钥', async () => {
    const { store } = await ledger()
    const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
    const [e] = must(store.appendMany([missed({ query: `${'查'.repeat(185)} ${token}` })], hub))
    if (e?.type !== 'kb.missed') throw new Error('没有记下')
    const { query } = e.payload
    expect([...query].length).toBeLessThanOrEqual(200)
    expect(query.includes(token.slice(0, 8))).toBe(false)
    expect(query.startsWith('查'.repeat(185))).toBe(true)
  })
})

describe('已有事件的可选字段', () => {
  const submitted = (id: string, knowledge: unknown) => {
    const d = deliveryDrafts(id)
    return [
      { ...d['task.submitted'], payload: { ...d['task.submitted'].payload, knowledge } },
      d['task.checked'],
    ] as EventInput[]
  }
  const by = { ...user, actors: ['user', 'hub'] }

  test('结果单的 knowledge：入账、说明去密钥、重建不变；只有本人读原始事件时看得到', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_1')
    must(store.append(deliveryDrafts('t_1')['task.claimed'], user))
    for (const bad of [
      {},
      { used: [] },
      { used: ['internal/a', 'internal/a'] },
      { used: ['../etc'] },
      { problems: [{ kind: 'wrong', note: '写错了' }] },
      { problems: [{ kind: 'missing', id: 'internal/a', note: '缺' }] },
      { problems: [{ kind: 'missing', note: '缺'.repeat(301) + ' ' }], extra: 1 },
    ]) {
      expect(refused(store, submitted('t_1', bad), by)).toBe('invalid_event')
    }
    const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')
    const knowledge = {
      used: ['internal/a', 'norms/b'],
      problems: [
        { kind: 'wrong', id: 'internal/a', note: `别用 ${token}` },
        { kind: 'missing', note: '缺退款流程' },
      ],
    }
    const [e] = must(store.appendMany(submitted('t_1', knowledge), by))
    if (e?.type !== 'task.submitted') throw new Error('没有结果单')
    expect(e.payload.knowledge?.used).toEqual(knowledge.used)
    expect(e.payload.knowledge?.problems?.[0]?.note.includes(token)).toBe(false)
    const shown = (kind: 'user' | 'other') => Object.keys(toEventOut(e, { kind })?.payload ?? {})
    expect([shown('user').includes('knowledge'), shown('user').includes('summary')]).toEqual([
      true,
      true,
    ])
    expect([shown('other').includes('knowledge'), shown('other').includes('summary')]).toEqual([
      false,
      true,
    ])
    rebuiltSame(store)
  })

  test('自动建单带的线索：定时规则开的可以带，最多 10 条、每条最多 5 个标识，不重复；分诊任务不能带', async () => {
    const { store } = await ledger()
    const ids = Array.from({ length: 51 }, (_, n) => knowledgeSignalIdOf('returned', [n]))
    const opened = (id: string, signals: string[], open = 'task') => [
      ev('task.created', {
        contract: deliveryContractOf({ assignee: BY }),
        deliverable: pinnedGeneral,
        knowledge: UNAVAILABLE_KNOWLEDGE,
        readonly: true,
        automation: {
          role: BY,
          rule: 'tidy',
          open,
          group:
            open === 'task' ? scheduleGroup(BY, 'tidy', WS) : `triage:${BY}:tidy:0123456789abcdef`,
          cond: '0123456789abcdef',
          signals,
        },
      }),
      ev('automation.fired', {
        role: BY,
        rule: 'tidy',
        day: '2026-12-27',
        trigger: 'schedule',
        target: { workspace: WS },
        planned_at: '2026-12-27T01:00:00.000Z',
        outcome: 'opened',
        task: id,
      }),
    ]
    const at = (id: string, [created, fired]: EventInput[]) =>
      [{ ...created, task_id: id }, fired] as EventInput[]
    for (const bad of [[], ids, [ids[0], ids[0]], ['returned:3']] as string[][]) {
      expect(refused(store, at('t_1', opened('t_1', bad)), hub)).toBe('invalid_event')
    }
    const triage = store.appendMany(at('t_1', opened('t_1', ids.slice(0, 1), 'triage')), hub)
    expect(triage.ok ? '' : triage.error.message).toContain('只有定时规则开的任务能带知识线索')
    must(store.appendMany(at('t_1', opened('t_1', ids.slice(0, 50))), hub))
    rebuiltSame(store)
  })

  test('日报的 auto：可以和巡检计数一起，也可以在巡检失败时单独写；比新问题时跳过没有计数的那份', async () => {
    const { store } = await ledger()
    const patrol = { counts: COUNTS, keys: ['0123456789ab'], truncated: false, new: [] }
    must(store.append(report('2026-12-20', { ...patrol, auto: TRIAL }), hub))
    must(store.append(report('2026-12-21', { auto: TRIAL }), hub))
    expect(store.latestKnowledgeReport('2026-12-22')?.knowledge.keys).toEqual(['0123456789ab'])
    for (const auto of [
      { ...TRIAL, applied: { count: 2, suggestions: [sg(1)] } },
      { ...TRIAL, state: 'on' },
      { ...TRIAL, stopped: { applied: 1, wrong: 2 } },
    ]) {
      expect(refused(store, [report('2026-12-22', { auto })], hub)).toBe('invalid_event')
    }
    const { judged: _j, wrong: _w, missing: _m, ...base } = TRIAL
    const on = { ...base, state: 'on', recent: { applied: 15, wrong: 1 } }
    must(store.append(report('2026-12-22', { ...patrol, auto: on }), hub))
    rebuiltSame(store)
  })
})

test('六种事件与带自动生效的日报，原始事件只给本人', () => {
  for (const e of [missed(), autoApproved(1), judged(1, 'right'), reverted(1), restored(1), ON]) {
    expect([e.type, ownerOnlyEvent(e as { type: string; payload: unknown })]).toEqual([
      e.type,
      true,
    ])
  }
  const daily = (knowledge: unknown) =>
    ownerOnlyEvent(report('2026-12-20', knowledge) as { type: string; payload: unknown })
  expect([daily({ auto: TRIAL }), daily({ counts: COUNTS })]).toEqual([true, false])
})

test('重建时也按严格结构与此前事实核对：账本里混进一条没有前提的自动生效，保留原投影', async () => {
  const { store, path } = await ledger()
  must(store.append(proposed(1, AUTO), role))
  const db = await openDatabase(path)
  db.prepare(
    'INSERT INTO events (ts, type, workspace, actor, payload_json) VALUES (?, ?, ?, ?, ?)',
  ).run(
    '2026-12-21T00:00:00.000Z',
    'suggestion.auto_approved',
    WS,
    'hub',
    JSON.stringify(autoApproved(1).payload),
  )
  db.close()
  const before = store.snapshot()
  const r = store.rebuild()
  expect(r.ok ? null : r.error.code).toBe('ledger_inconsistent')
  expect(store.snapshot()).toEqual(before)
})
