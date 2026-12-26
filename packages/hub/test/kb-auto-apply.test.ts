import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AutoApplyStatus,
  type Caller,
  describeAutoApply,
  git,
  kbMark,
  kbProposeOp,
  kbReaderOf,
  loadPrincipal,
  ok,
  raindownPaths,
  searchIndex,
  suggestionDigest,
  suggestionShowOp,
  withWriteLock,
} from '@raindown/core'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { startInbox } from '../src/inbox/index.ts'
import { type EventInput, type LedgerStore, runHub } from '../src/index.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import type { KbApproveHubPoint } from '../src/suggestions/kb-diff.ts'
import { suggestionItemId } from '../src/suggestions/service.ts'
import { MemoryChannel, specOf } from './channel-fixtures.ts'
import { WS } from './delivery-fixtures.ts'
import {
  approveKb,
  approveLines,
  brainOf,
  brainState,
  CURATOR,
  commitBrain,
  commits,
  doc,
  fingerprintKb,
  HELPER,
  head,
  type KbEnv,
  type KbEnvOptions,
  kbEnv,
  ledgerState,
  put,
  readBrain,
  restart,
  review,
} from './kb-diff-fixtures.ts'
import { must, platformAnswerOf, stepClock } from './ledger-helpers.ts'

/**
 * 自动写入、停机恢复、试判与开关（add-knowledge-evolution D5、D6；knowledge-evolution"先试判再开启"
 * "自动生效不冒充本人批准""出错多了自动停"）。
 *
 * 停机都是真的：另起一个进程跑同一个建议服务，走到那一点以 SIGKILL 结束，再在这里重新打开账本。
 * 试判的 50 条直接写进账本（不逐条真提真批），开关、裁决和自动写入都走真实接口。
 */

// 每条都要跑好几次 git 和密钥扫描，机器忙时五秒不够。
setDefaultTimeout(30_000)

const envs: KbEnv[] = []
const closers: (() => void)[] = []
afterEach(() => {
  for (const c of closers.splice(0)) c()
  for (const e of envs.splice(0)) e.cleanup()
})

const ID = 'internal/paging'
const FILE = `${ID}.md`
const NOTE = { title: '列表翻页会漏最后一条', summary: '多取一条' }
const noteDoc = (body: string, over: Record<string, unknown> = {}) =>
  doc(internalHeaderOf('note', { workspace: WS, ...NOTE, ...over }), body)
const sha = (t: string) => createHash('sha256').update(t).digest('hex')
const DAY = 86_400_000
const user = { actor: 'user' }

async function setup(clock = stepClock(), service: KbEnvOptions['service'] = {}) {
  const e = await kbEnv({ clock, service })
  envs.push(e)
  put(e, FILE, noteDoc('甲\n'))
  await commitBrain(e)
  return e
}

/** 一张本人签收过的任务，能给补充作保。 */
async function accepted(e: KbEnv) {
  const v = await e.verifying()
  const r = await e.post(`/v1/tasks/${v.task.id}/accept`, { submission_id: v.submissionId })
  if (r.status !== 200) throw new Error(JSON.stringify(r.body))
  return v.task.id
}

/** 一张在平台上签收过的任务：能作保，本人还能撤回。 */
async function signedOnPlatform(e: KbEnv) {
  const task = await e.create({ assignee: 'bot' })
  const claimed = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})
  await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/report`, {
    claim_id: claimed.body.data.claim.claim_id,
    status: 'ready',
    summary: '写好了',
    fields: { output: '见共享文档' },
  })
  const q = e.delivery.signOffQuestions()[0]
  if (!q) throw new Error('没有要签收的')
  const accept = { kind: 'accept' } as const
  must(e.delivery.applyPlatformSignOff(q, accept, platformAnswerOf(e.store, task.id)))
  const takeBack = async () => {
    const r = await e.post(`/v1/tasks/${task.id}/return`, {
      submission_id: q.submission_id,
      reason: '数字不对',
    })
    expect(r.status).toBe(200)
  }
  return { source: `task:${task.id}`, takeBack }
}

// ---------- 直接写账本的试判样本 ----------

const sg = (n: number) => `sg-${n.toString(16).padStart(12, '0')}`
const ev = (type: string, payload: unknown, workspace: string | null = WS): EventInput =>
  ({ type, payload, ...(workspace === null ? {} : { workspace }) }) as unknown as EventInput
function sample(n: number, same = n): EventInput {
  const after = `第 ${same} 条\n`
  const path = `internal/sample-${same}`
  const content = {
    workspace: WS,
    by: 'curator',
    kind: 'kb_diff' as const,
    kb_diff: { tier: 'internal' as const, path, base: null, after, after_digest: sha(after) },
    why: '写下来',
    touches: ['other' as const],
    target: path,
  }
  return ev('suggestion.created', {
    id: sg(n),
    ...content,
    lane: { auto: true },
    digest: suggestionDigest(content),
  })
}
const effect = (n: number, same = n) => ({
  id: sg(n),
  fingerprint: 'b'.repeat(64),
  effect: {
    kind: 'kb_diff',
    path: `internal/sample-${same}`,
    commit: 'c'.repeat(40),
    after_digest: sha(`第 ${same} 条\n`),
  },
})
type Verdict = 'right' | 'wrong' | 'not_needed'
/** 提一条并当场裁决。 */
function judged(store: LedgerStore, n: number, verdict: Verdict, o = { counted: true, same: n }) {
  must(store.append(sample(n, o.same), { actor: 'role:curator' }))
  must(
    store.appendMany(
      [
        verdict === 'right'
          ? ev('suggestion.approved', effect(n, o.same))
          : ev('suggestion.rejected', { id: sg(n) }),
        ev('suggestion.judged', {
          id: sg(n),
          verdict,
          counted: verdict === 'not_needed' ? false : o.counted,
        }),
      ],
      user,
    ),
  )
}
function rights(store: LedgerStore, from: number, count: number) {
  for (let n = from; n < from + count; n++) judged(store, n, 'right')
}
const revert = (store: LedgerStore, n: number, kind: 'wrong' | 'not_needed') =>
  must(store.append(ev('suggestion.reverted', { id: sg(n), kind }), user))
/** 开着的时候自动生效一条。 */
function applied(store: LedgerStore, n: number) {
  must(store.append(sample(n), { actor: 'role:curator' }))
  must(store.append(ev('suggestion.auto_approved', effect(n)), { actor: 'hub' }))
}

const status = async (e: KbEnv): Promise<AutoApplyStatus> =>
  (await e.call('GET', '/v1/knowledge/auto-apply')).body.data.auto_apply
const turn = (e: KbEnv, state: 'on' | 'off') =>
  e.call('POST', '/v1/knowledge/auto-apply', { state })
/** 判满 50 条后由本人开启。 */
async function opened(clock = stepClock(), service: KbEnvOptions['service'] = {}) {
  const e = await setup(clock, service)
  const source = `task:${await accepted(e)}`
  rights(e.store, 1, 50)
  const r = await turn(e, 'on')
  if (r.status !== 200) throw new Error(JSON.stringify(r.body))
  return { e, source }
}

const body = (kb_diff: object, over: object = {}) => ({
  kind: 'kb_diff',
  kb_diff,
  why: '记下来',
  ...over,
})
const more = (source: string, text = '乙') =>
  body({ path: ID, append: { text, sources: [source] } })
async function propose(e: KbEnv, req: object) {
  const r = await e.roleCall(CURATOR, 'POST', '/v1/suggestions', req)
  if (r.status !== 201) throw new Error(r.text)
  return r.body.data.suggestion as { id: string; state: string; auto?: true }
}
const typesOf = (store: LedgerStore, id: string) =>
  store
    .eventsAfter(0, {}, 100_000)
    .filter((x) => x.type.startsWith('suggestion.') && (x.payload as { id: string }).id === id)
    .map((x) => [x.type, x.actor])
const lastCommit = async (e: KbEnv) =>
  (await git(brainOf(e), ['log', '-1', '--format=%an%n%B'])).stdout.trim().split('\n')
const reject = (e: KbEnv, id: string, over: object = {}) =>
  e.call('POST', `/v1/suggestions/${id}/reject`, over)
const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code
const autoLines = (e: KbEnv, id: string) =>
  readBrain(e, 'log.md')
    .split('\n')
    .filter((l) => l.includes(` approve 自动 ${id} `)).length

const rebuiltSame = async (e: KbEnv) => {
  const before = await status(e)
  must(e.store.rebuild())
  expect(await status(e)).toEqual({ ...before, recent: before.recent })
}

describe('先试判再开启', () => {
  test('没判满：49 条时被拒并写还差 1 条；第 50 条真实批准后开启成功；再开、再关各只有一条事件', async () => {
    const e = await setup()
    const source = `task:${await accepted(e)}`
    rights(e.store, 1, 49)
    const early = await turn(e, 'on')
    expect([early.status, code(early)]).toEqual([409, 'conflict'])
    expect(early.body.error?.message).toContain('已判 49 条，还差 1 条')
    expect(await status(e)).toMatchObject({ state: 'trial', judged: 49, missing: 1, ready: false })
    // 试判期间：照旧等本人批，说清还在试判。
    const s = await propose(e, more(source))
    expect(s).toMatchObject({ state: 'pending' })
    expect(await review(e, s.id)).toMatchObject({ state: 'ready', auto: 'trial' })
    const shown = await e.client().request('suggestions-show', {}, { id: s.id })
    if (!shown.ok) throw new Error(shown.error.code)
    const said = suggestionShowOp.human?.(shown.data as never) ?? ''
    expect([said.includes('现在还在试判'), said.includes('--verdict <wrong|not_needed>')]).toEqual([
      true,
      true,
    ])
    expect((await approveKb(e, s.id, { fingerprint: await fingerprintKb(e, s.id) })).status).toBe(
      200,
    )
    expect(typesOf(e.store, s.id)).toEqual([
      ['suggestion.created', 'role:curator'],
      ['suggestion.approved', 'user'],
      ['suggestion.judged', 'user'],
    ])
    expect(await status(e)).toMatchObject({ judged: 50, wrong: 0, missing: 0, ready: true })
    const on = await turn(e, 'on')
    expect([on.status, on.body.data.changed, on.body.data.auto_apply.state]).toEqual([
      200,
      true,
      'on',
    ])
    const seq = e.store.seq()
    expect((await turn(e, 'on')).body.data.changed).toBe(false)
    expect(e.store.seq()).toBe(seq)
    expect((await turn(e, 'off')).body.data.changed).toBe(true)
    expect((await turn(e, 'off')).body.data.changed).toBe(false)
    expect(e.store.seq()).toBe(seq + 1)
    // 停用之后从头判起。
    expect(await status(e)).toMatchObject({
      state: 'trial',
      judged: 0,
      missing: 50,
      last_off: { by: 'user' },
    })
    expect(code(await turn(e, 'on'))).toBe('conflict')
    await rebuiltSame(e)
  })

  test('错了两条不能开启；之后按最近 50 条算，错的只剩 1 条时可以开启', async () => {
    const e = await setup()
    judged(e.store, 1, 'wrong')
    judged(e.store, 2, 'wrong')
    rights(e.store, 3, 48)
    expect(await status(e)).toMatchObject({ judged: 50, wrong: 2, ready: false })
    const r = await turn(e, 'on')
    expect(r.body.error?.message).toContain('判错 2 条，最多只能错 1 条')
    judged(e.store, 51, 'right')
    expect(await status(e)).toMatchObject({ judged: 50, wrong: 1, ready: true })
    await rebuiltSame(e)
    expect((await turn(e, 'on')).status).toBe(200)
  })

  test('批过才发现有误：退回算错；以不需要退回不变；驳回选不需要、不算样本的都不计', async () => {
    const e = await setup()
    judged(e.store, 1, 'wrong')
    rights(e.store, 2, 49)
    revert(e.store, 5, 'not_needed')
    judged(e.store, 60, 'not_needed')
    judged(e.store, 61, 'right', { counted: false, same: 61 })
    expect(await status(e)).toMatchObject({ judged: 50, wrong: 1, ready: true })
    revert(e.store, 6, 'wrong')
    expect(await status(e)).toMatchObject({ judged: 50, wrong: 2, ready: false })
    expect((await turn(e, 'on')).status).toBe(409)
    await rebuiltSame(e)
  })

  test('路径、基线、内容都相同的只算一次，取最后一次裁决', async () => {
    const e = await setup()
    judged(e.store, 1, 'wrong')
    judged(e.store, 2, 'right', { counted: true, same: 1 })
    judged(e.store, 3, 'right')
    expect(await status(e)).toMatchObject({ judged: 2, wrong: 0, missing: 48 })
  })

  test('裁决前出处失效：批准成功，不计入样本；重建账本后不变', async () => {
    const e = await setup(stepClock(), { platformSignOff: () => true })
    const signed = await signedOnPlatform(e)
    const s = await propose(e, more(signed.source))
    expect(e.store.getSuggestion(s.id)?.lane).toBe('auto')
    await signed.takeBack()
    const r = await approveKb(e, s.id, { fingerprint: await fingerprintKb(e, s.id) })
    expect(r.status).toBe(200)
    expect(e.store.getSuggestion(s.id)).toMatchObject({ counted: false, verdict: 'right' })
    expect((await status(e)).judged).toBe(0)
    await rebuiltSame(e)
  })

  test('驳回：可以自动生效的必须选原因；内容有误算错，不需要不计；别的建议带了原因也不收', async () => {
    const e = await setup()
    const source = `task:${await accepted(e)}`
    const s = await propose(e, more(source))
    const seq = e.store.seq()
    const none = await reject(e, s.id, { reason: '不对' })
    expect([none.status, code(none)]).toEqual([400, 'invalid_arguments'])
    expect(none.body.error?.message).toContain('wrong（内容有误）、not_needed（不需要）')
    expect(code(await reject(e, s.id, { verdict: 'right' }))).toBe('invalid_arguments')
    expect(e.store.seq()).toBe(seq)
    expect((await reject(e, s.id, { verdict: 'wrong', reason: '数字写错了' })).status).toBe(200)
    expect(e.store.getSuggestion(s.id)).toMatchObject({ verdict: 'wrong', counted: true })
    const rejected = e.store.eventsAfter(seq).find((x) => x.type === 'suggestion.rejected')
    expect(rejected?.payload).toEqual({ id: s.id, reason: '数字写错了' } as never)
    const t = await propose(e, more(source, '丙'))
    expect((await reject(e, t.id, { verdict: 'not_needed' })).status).toBe(200)
    expect(await status(e)).toMatchObject({ judged: 1, wrong: 1 })
    // 改正文的要本人批：驳回时不用选，选了也不收。
    const o = await propose(e, body({ path: ID, edits: [{ find: '甲\n', replace: '丁\n' }] }))
    expect(code(await reject(e, o.id, { verdict: 'wrong' }))).toBe('invalid_arguments')
    expect((await reject(e, o.id)).status).toBe(200)
    expect(e.store.getSuggestion(o.id)?.verdict).toBeNull()
  })

  test('角色、降级身份去看或开关：403，状态不变', async () => {
    const e = await setup()
    rights(e.store, 1, 50)
    const seq = e.store.seq()
    for (const n of [CURATOR, HELPER]) {
      const r = await e.roleCall(n, 'POST', '/v1/knowledge/auto-apply', { state: 'on' })
      expect([r.status, r.body.error?.code]).toEqual([403, 'forbidden'])
      const look = await e.roleCall(n, 'GET', '/v1/knowledge/auto-apply')
      expect(look.body.error?.code).toBe('forbidden')
    }
    const down = await e.post('/v1/knowledge/auto-apply', { state: 'on' }, 'claude')
    expect([down.status, code(down)]).toEqual([403, 'user_only'])
    expect([e.store.seq(), (await status(e)).state]).toEqual([seq, 'trial'])
  })
})

describe('自动写入', () => {
  test('一次提交，账本依次是提出、自动生效；作者、日志、标记都写自动，没有推送，检索得到；不能再批、驳', async () => {
    const { e, source } = await opened()
    const pushes: string[] = []
    const off = e.store.subscribe((x) => {
      if (x.type === 'inbox.pushed') pushes.push(x.type)
    })
    const before = await commits(e)
    const s = await propose(e, more(source))
    expect(s).toMatchObject({ state: 'approved', auto: true })
    expect(kbProposeOp.human?.({ suggestion: s } as never)).toContain(
      '已自动生效，没有经过使用者确认',
    )
    expect(typesOf(e.store, s.id)).toEqual([
      ['suggestion.created', 'role:curator'],
      ['suggestion.auto_approved', 'hub'],
    ])
    const now = await brainState(e)
    expect([now.commits - before, now.staged, now.dirty]).toEqual([1, [], []])
    const rec = e.store.getSuggestion(s.id)
    const lines = await lastCommit(e)
    expect([lines[0], lines[1], lines.at(-1)]).toEqual([
      'Raindown (自动)',
      `auto: ${s.id} ${ID}`,
      kbMark({ act: 'auto', id: s.id, ref: rec?.fingerprint ?? '' }),
    ])
    expect([autoLines(e, s.id), approveLines(e, s.id)]).toEqual([1, 0])
    expect(rec).toMatchObject({ decided_by: 'hub', counted: null, verdict: null })
    expect(rec?.effect).toMatchObject({ kind: 'kb_diff', commit: await head(e) })
    expect(ledgerState(e.store, s.id)).toEqual({ state: 'approved', approved: 0, inbox: 'closed' })
    expect(readBrain(e, FILE)).toContain('甲\n\n乙\n')
    const me = await loadPrincipal(e.home, 'curator')
    if (!me.ok) throw new Error('没有角色')
    const reader = kbReaderOf({ kind: 'role', principal: me.data } as Caller)
    const found = await searchIndex(e.home, { query: '乙' }, reader)
    expect(found.ok && found.data.results.map((r) => r.id)).toEqual([ID])
    expect(pushes).toEqual([])
    off()
    const seq = e.store.seq()
    const again = await approveKb(e, s.id, { fingerprint: rec?.fingerprint ?? '' })
    expect([code(again), code(await reject(e, s.id, { verdict: 'wrong' }))]).toEqual([
      'suggestion_closed',
      'suggestion_closed',
    ])
    expect(e.store.seq()).toBe(seq)
    expect(await status(e)).toMatchObject({ recent: { applied: 1, wrong: 0 }, judged: 50 })
    expect(describeAutoApply(await status(e))).toContain(
      '最近 30 天自动生效 1 条，其中 0 条内容有误',
    )
  })

  test('要本人批的照旧等本人；没开启时也不写', async () => {
    const { e, source } = await opened()
    const before = await commits(e)
    const s = await propose(e, body({ path: ID, edits: [{ find: '甲\n', replace: '丁\n' }] }))
    expect([s.state, (await review(e, s.id)) as object]).toEqual([
      'pending',
      expect.not.objectContaining({ auto: expect.anything() }),
    ])
    await turn(e, 'off')
    expect((await propose(e, more(source))).state).toBe('pending')
    expect(await commits(e)).toBe(before)
  })

  test('开启之前提的不补写，说清原因', async () => {
    const e = await setup()
    const s = await propose(e, more(`task:${await accepted(e)}`))
    rights(e.store, 1, 50)
    await turn(e, 'on')
    expect(e.store.getSuggestion(s.id)?.state).toBe('pending')
    expect(await review(e, s.id)).toMatchObject({ state: 'ready', auto: 'before_on' })
  })

  test('有没提交的改动：正在改同一个文件、恰好和提议相同、index.md、log.md、只在暂存区，都原样保留、留给本人', async () => {
    const { e, source } = await opened()
    const orig = readBrain(e, FILE)
    const base = await head(e)
    // 先看一眼提议的全文，再把它原样放进工作区。
    await turn(e, 'off')
    const probe = await propose(e, more(source, '探'))
    const offered = e.store.getSuggestion(probe.id)?.payload
    const want = offered?.kind === 'kb_diff' ? offered.kb_diff.after : ''
    expect(want).toContain('探')
    expect((await reject(e, probe.id, { verdict: 'not_needed' })).status).toBe(200)
    rights(e.store, 100, 50)
    await turn(e, 'on')
    const cases: [string, string, string, boolean][] = [
      ['改了同一个文件', FILE, `${orig}我正在写\n`, false],
      ['恰好和提议相同', FILE, want, false],
      ['改了索引', 'index.md', `${readBrain(e, 'index.md')}手改\n`, false],
      ['改了日志', 'log.md', `${readBrain(e, 'log.md')}手改\n`, false],
      ['改动已暂存', FILE, `${orig}暂存的\n`, true],
    ]
    for (const [name, path, text, staged] of cases) {
      const old = readBrain(e, path)
      put(e, path, text)
      if (staged) await git(brainOf(e), ['add', '--', path])
      const s = await propose(e, more(source, '探'))
      const state = await brainState(e)
      expect([name, s.state, readBrain(e, path) === text, state.dirty, state.staged]).toEqual([
        name,
        'pending',
        true,
        [path],
        staged ? [path] : [],
      ])
      expect([name, await head(e)]).toEqual([name, base])
      expect(await review(e, s.id)).toMatchObject({ auto: 'uncommitted_changes' })
      expect(ledgerState(e.store, s.id).inbox).toBe('open')
      await git(brainOf(e), ['reset', '-q'])
      put(e, path, old)
      // 改动撤掉以后也不会再试。
      expect(e.store.getSuggestion(s.id)?.state).toBe('pending')
      expect(await review(e, s.id)).toMatchObject({ auto: 'not_finished' })
      await reject(e, s.id, { verdict: 'not_needed' })
    }
  })

  test('两份建议抢同一个文件：先写的生效，后一份基线变了，留给本人', async () => {
    const { e, source } = await opened()
    const another = `task:${await accepted(e)}`
    const third = `task:${await accepted(e)}`
    const before = await commits(e)
    const [a, b] = await Promise.all([
      propose(e, more(source, '乙')),
      propose(e, more(another, '丙')),
    ])
    const states = [a, b].map((s) => e.store.getSuggestion(s.id)?.state).sort()
    const n = (await commits(e)) - before
    // 两份都在写入前读了同一份原文时只有一份能写；错开时两份都接在最新内容上。
    if (states[1] === 'approved') expect(n).toBe(2)
    else {
      expect([states, n]).toEqual([['approved', 'pending'], 1])
      const late = [a, b].find((s) => e.store.getSuggestion(s.id)?.state === 'pending')
      expect(await review(e, late?.id ?? '')).toMatchObject({
        state: 'base_changed',
        auto: 'base_changed',
      })
    }
    // 明确造出"提出后又被改过"：等锁的时候别的提交先进去。
    let first = true
    e.crash.checked = () => {
      const pendingNow = e.store.listSuggestions({ state: 'pending', lane: 'auto' })
      if (first && pendingNow.some((s) => s.payload.why === '晚到')) {
        first = false
        put(e, FILE, `${readBrain(e, FILE)}本人写的\n`)
        Bun.spawnSync(
          [
            'git',
            '-c',
            'user.name=t',
            '-c',
            'user.email=t@example.invalid',
            'commit',
            '-qam',
            '本人改',
          ],
          { cwd: brainOf(e) },
        )
      }
    }
    const s = await propose(
      e,
      body({ path: ID, append: { text: '戊', sources: [third] } }, { why: '晚到' }),
    )
    delete e.crash.checked
    expect([first, s.state, (await review(e, s.id)).state]).toEqual([
      false,
      'pending',
      'base_changed',
    ])
    expect(readBrain(e, FILE).endsWith('本人写的\n')).toBe(true)
  })

  test('等着写的时候失去权限、出处失效：不写，原因分开说', async () => {
    const { e, source } = await opened()
    const { principals } = { principals: await loadPrincipal(e.home, 'curator') }
    if (!principals.ok) throw new Error('没有角色')
    const full = { kind: 'role', principal: principals.data } as Extract<Caller, { kind: 'role' }>
    const less = {
      kind: 'role',
      principal: { ...principals.data, can: [] },
    } as unknown as Caller
    let n = 0
    const { service, store } = await restart(e, closers)
    const r = await service.create(full, more(source), async () => ok(++n === 1 ? full : less))
    if (!r.ok) throw new Error(r.error.message)
    expect([n, store.getSuggestion(r.data.suggestion.id)?.state]).toEqual([2, 'pending'])
  })

  test('等锁的时候开关关了：不写，留给本人', async () => {
    const { e, source } = await opened()
    const before = await commits(e)
    let entered: Promise<{ state: string }> | undefined
    must(
      await withWriteLock(e.home, async () => {
        entered = propose(e, more(source))
        const waiting = () => e.store.listSuggestions({ state: 'pending', lane: 'auto' }).length
        while (waiting() === 0) await Bun.sleep(10)
        must(e.store.append(ev('knowledge.auto_apply', { state: 'off', by: 'user' }, null), user))
        return ok(null)
      }),
    )
    expect([(await entered)?.state, await commits(e)]).toEqual(['pending', before])
    expect((await brainState(e)).dirty).toEqual([])
  })

  test('等锁的时候关了又重新开启：上一轮提的不写，留给本人', async () => {
    const { e, source } = await opened()
    const before = await commits(e)
    let entered: ReturnType<typeof propose> | undefined
    must(
      await withWriteLock(e.home, async () => {
        entered = propose(e, more(source))
        const waiting = () => e.store.listSuggestions({ state: 'pending', lane: 'auto' }).length
        while (waiting() === 0) await Bun.sleep(10)
        const flip = (state: 'on' | 'off') =>
          must(e.store.append(ev('knowledge.auto_apply', { state, by: 'user' }, null), user))
        flip('off')
        rights(e.store, 100, 50)
        flip('on')
        return ok(null)
      }),
    )
    const s = await entered
    expect([s?.state, await commits(e)]).toEqual(['pending', before])
    expect(await review(e, s?.id ?? '')).toMatchObject({ state: 'ready', auto: 'before_on' })
  })

  test('检查都过了、还没落笔时撤回唯一的签收，或收回角色的权限：不写，留给本人；本人批准照写，不算样本', async () => {
    for (const act of ['出处', '权限'] as const) {
      const { e } = await opened(stepClock(), { platformSignOff: () => true })
      const signed = await signedOnPlatform(e)
      const role = join(e.home, 'config', 'principals', 'curator.yaml')
      const before = await commits(e)
      let done = false
      e.crash.on = async (p) => {
        if (p !== 'checked' || done) return
        done = true
        if (act === '出处') await signed.takeBack()
        else writeFileSync(role, readFileSync(role, 'utf8').replace('kb_propose', 'data_query'))
      }
      const s = await propose(e, more(signed.source))
      expect([act, done, s.state, await commits(e)]).toEqual([act, true, 'pending', before])
      expect((await brainState(e)).dirty).toEqual([])
      expect((await review(e, s.id)) as object).toMatchObject({
        auto: act === '出处' ? 'rules_failed' : 'proposer_invalid',
      })
    }
    const e = await setup(stepClock(), { platformSignOff: () => true })
    const signed = await signedOnPlatform(e)
    const s = await propose(e, more(signed.source))
    e.crash.on = async (p) => (p === 'checked' ? signed.takeBack() : undefined)
    const r = await approveKb(e, s.id, { fingerprint: await fingerprintKb(e, s.id) })
    expect(r.status).toBe(200)
    expect(e.store.getSuggestion(s.id)).toMatchObject({ counted: false, verdict: 'right' })
  })

  test('写的时候关开关：两种先后都行，不会关了之后还写', async () => {
    const { e, source } = await opened()
    const [s, off] = await Promise.all([propose(e, more(source)), turn(e, 'off')])
    expect(off.status).toBe(200)
    const events = e.store.eventsAfter(0, {}, 100_000)
    const offSeq = events.filter((x) => x.type === 'knowledge.auto_apply').at(-1)?.seq ?? 0
    const autoSeq = events.find((x) => x.type === 'suggestion.auto_approved')?.seq
    const state = e.store.getSuggestion(s.id)?.state
    if (autoSeq === undefined) expect(state).toBe('pending')
    else expect([state, autoSeq < offSeq]).toEqual(['approved', true])
    expect((await brainState(e)).dirty).toEqual([])
    expect((await propose(e, more(source, '丁'))).state).toBe('pending')
  })
})

describe('本人的保证只看本人写的和批的', () => {
  /** 另一条笔记引用 `ID` 作出处：能不能自动生效，全看 `ID` 当前这一版是不是本人的。 */
  const relies = async (e: KbEnv, name: string) => {
    const s = await propose(
      e,
      body({
        path: `internal/${name}`,
        after: noteDoc('另一条\n', { title: `另一条 ${name}`, sources: [ID] }),
      }),
    )
    return e.store.getSuggestion(s.id)?.payload as { lane?: { auto: boolean; reasons?: string[] } }
  }

  test('批准过的能作保；又被自动补充就不能；退回那次提交之后也不能', async () => {
    const e = await setup()
    const source = `task:${await accepted(e)}`
    expect((await relies(e, 'a')).lane?.reasons).toEqual(['no_reliable_source'])
    const first = await propose(e, more(source))
    await approveKb(e, first.id, { fingerprint: await fingerprintKb(e, first.id) })
    expect((await relies(e, 'b')).lane).toEqual({ auto: true })
    const approvedText = readBrain(e, FILE)
    rights(e.store, 1, 50)
    await turn(e, 'on')
    const auto = await propose(e, more(`task:${await accepted(e)}`, '自动补的'))
    expect(auto.auto).toBe(true)
    expect((await relies(e, 'c')).lane).toEqual({ auto: false, reasons: ['no_reliable_source'] })
    // 退回的提交：内容回到本人批过的样子，但这一次是退回写的。
    const commit = await head(e)
    put(e, FILE, approvedText)
    await commitBrain(
      e,
      `revert(user): ${auto.id} ${ID}\n\n${kbMark({ act: 'revert', id: auto.id, ref: commit })}`,
    )
    expect((await relies(e, 'd')).lane).toEqual({ auto: false, reasons: ['no_reliable_source'] })
  })
})

describe('停机', () => {
  /** 在另一个进程里提 `req`，走到 `point` 被强杀；然后在这里重新打开账本。 */
  async function crashed(point: KbApproveHubPoint, text = '乙') {
    const { e, source } = await opened()
    const before = await commits(e)
    e.store.close()
    const signal = await new Promise<string | null>((done) => {
      const child = spawn(process.execPath, [join(import.meta.dir, 'kb-auto-crash.ts')], {
        env: {
          ...process.env,
          HOME_DIR: e.home,
          LEDGER: e.ledgerPath,
          ROLE: 'curator',
          POINT: point,
          BODY: JSON.stringify(more(source, text)),
        },
        stdio: ['ignore', 'ignore', 'inherit'],
      })
      child.on('exit', (_code, sig) => done(sig))
    })
    expect(signal).toBe('SIGKILL')
    const { store, service } = await restart(e, closers)
    const s = store.listSuggestions().find((x) => x.payload.why === '记下来')
    if (!s) throw new Error('没有入账')
    const shown = async () => {
      const r = await service.show({ kind: 'user' }, s.id, {})
      if (!r.ok) throw new Error(r.error.message)
      return r.data.kb_review
    }
    return { e, source, before, store, service, id: s.id, shown }
  }

  for (const [point, dirty] of [
    ['checked', []],
    ['target', [FILE]],
    ['index', [FILE, 'index.md']],
    ['log', [FILE, 'index.md', 'log.md']],
    ['staged', [FILE, 'index.md', 'log.md']],
  ] as const) {
    test(`提交前停在 ${point}：文件原样留着，仍在等你；本人批准后接着完成，只有一次提交`, async () => {
      const { e, before, store, service, id, shown } = await crashed(point)
      // 补记之前先压着不推送；补记过一遍就放开。
      expect(service.held(suggestionItemId(id))).toBe(true)
      const halfway = await brainState(e)
      expect(halfway).toEqual({
        commits: before,
        staged: point === 'staged' ? [...dirty].sort() : [],
        dirty: [...dirty].sort(),
      })
      must(await service.settle())
      expect(service.held(suggestionItemId(id))).toBe(false)
      expect(await brainState(e)).toEqual(halfway)
      expect(ledgerState(store, id)).toEqual({ state: 'pending', approved: 0, inbox: 'open' })
      const r = await shown()
      expect([r?.state, r?.auto]).toEqual([
        'ready',
        point === 'checked' ? 'not_finished' : 'uncommitted_changes',
      ])
      must(await service.approve(id, { fingerprint: r?.fingerprint }))
      expect(await brainState(e)).toEqual({ commits: before + 1, staged: [], dirty: [] })
      expect([approveLines(e, id), autoLines(e, id)]).toEqual([1, 0])
      expect((await lastCommit(e))[0]).toBe('Raindown (user)')
      expect(store.getSuggestion(id)).toMatchObject({ decided_by: 'user', verdict: 'right' })
    })
  }

  for (const point of ['committed', 'readback', 'recording', 'recorded'] as const) {
    test(`提交后停在 ${point}：补记为自动生效，没有第二次提交，不记成本人批准`, async () => {
      const { e, before, store, service, id, shown } = await crashed(point)
      if (point !== 'recorded') {
        expect(service.held(suggestionItemId(id))).toBe(true)
        expect(await shown()).toMatchObject({ state: 'auto_pending' })
        expect((await shown())?.fingerprint).toBeUndefined()
      }
      must(await service.settle())
      expect(service.held(suggestionItemId(id))).toBe(false)
      expect(typesOf(store, id)).toEqual([
        ['suggestion.created', 'role:curator'],
        ['suggestion.auto_approved', 'hub'],
      ])
      expect(await brainState(e)).toEqual({ commits: before + 1, staged: [], dirty: [] })
      expect(ledgerState(store, id)).toEqual({ state: 'approved', approved: 0, inbox: 'closed' })
      expect(store.getSuggestion(id)?.effect).toMatchObject({ commit: await head(e) })
      expect([approveLines(e, id), autoLines(e, id)]).toEqual([0, 1])
    })
  }

  test('已提交还没记账时关开关、批准、驳回、取代：都先补记为自动生效', async () => {
    const acts = ['off', 'approve', 'reject', 'replace'] as const
    await Promise.all(
      acts.map(async (act) => {
        const { e, source, store, service, id } = await crashed('committed')
        const fp = 'a'.repeat(64)
        const p = await loadPrincipal(e.home, 'curator')
        if (!p.ok) throw new Error('没有角色')
        const caller = { kind: 'role', principal: p.data } as Extract<Caller, { kind: 'role' }>
        const r = await {
          off: () => service.setAutoApply({ state: 'off' }),
          approve: () => service.approve(id, { fingerprint: fp }),
          reject: () => service.reject(id, { verdict: 'wrong' }),
          replace: () =>
            service.create(caller, { ...more(source, '换'), replaces: id }, async () => ok(caller)),
        }[act]()
        expect([act, r.ok ? 'ok' : r.error.code]).toEqual([
          act,
          act === 'off' ? 'ok' : 'suggestion_closed',
        ])
        expect([act, store.getSuggestion(id)?.decided_by]).toEqual([act, 'hub'])
        const types = store.eventsAfter(0, {}, 100_000).map((x) => x.type)
        expect(types).not.toContain('suggestion.rejected')
        if (act === 'off')
          expect(types.indexOf('suggestion.auto_approved')).toBeLessThan(
            types.lastIndexOf('knowledge.auto_apply'),
          )
      }),
    )
  })

  test('真正的中枢启动：监听起来时已经补记好', async () => {
    const { e, store, id } = await crashed('committed')
    store.close()
    copyFileSync(e.ledgerPath, raindownPaths(e.home).ledgerDb)
    const hub = await runHub({ home: e.home, port: 0, logger: { info() {}, warn() {} } })
    if (!hub.ok) throw new Error(hub.error.message)
    try {
      const token = readFileSync(raindownPaths(e.home).hubToken, 'utf8').trim()
      const r = await fetch(`${hub.data.url}/v1/suggestions/${id}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      const shown = (await r.json()) as { data: { suggestion: object } }
      expect(shown.data.suggestion).toMatchObject({ state: 'approved', auto: true })
    } finally {
      await hub.data.stop()
    }
  })

  /** 把当前这次提交改写成别的样子；`log` 改日志里那一行的操作者。 */
  async function amend(
    e: KbEnv,
    o: { message?: (m: string) => string; author?: string; log?: string },
  ) {
    const dir = brainOf(e)
    const [author = ''] = await lastCommit(e)
    const message = (await git(dir, ['log', '-1', '--format=%B'])).stdout.trim()
    if (o.log) {
      put(
        e,
        'log.md',
        readBrain(e, 'log.md').replace(/ approve 自动 (?=[^\n]*\n$)/, ` approve ${o.log} `),
      )
      await git(dir, ['add', 'log.md'])
    }
    const name = o.author ?? author
    const id = ['-c', `user.name=${name}`, '-c', 'user.email=test@example.invalid']
    const r = await git(dir, [
      ...id,
      'commit',
      '-q',
      '--amend',
      `--author=${name} <test@example.invalid>`,
      '-m',
      o.message?.(message) ?? message,
    ])
    if (r.code !== 0) throw new Error('改写失败')
  }

  test('标记、作者、标题、日志有一处和别处矛盾：这一条不能批、驳，不记成谁写的；别的照样自动写入', async () => {
    const approve = (m: string) => m.replace('Raindown-Auto', 'Raindown-Approval')
    const title = (m: string) => m.replace(/^auto: /, 'approve(user): ')
    const cases: Record<string, Parameters<typeof amend>[1]> = {
      只换标记: { message: approve },
      只换作者: { author: 'Raindown (user)' },
      只换标题: { message: title },
      只换日志: { log: 'user' },
      只剩日志是自动: { author: 'Raindown (user)', message: (m) => title(approve(m)) },
      指纹不对: { message: (m) => m.replace(/[0-9a-f]{64}$/, '0'.repeat(64)) },
    }
    await Promise.all(
      Object.entries(cases).map(async ([name, change]) => {
        const { e, store, service, id, shown } = await crashed('committed')
        await amend(e, change)
        must(await service.settle())
        const now = await shown()
        expect([name, now?.state, now?.fingerprint]).toEqual([name, 'history_mismatch', undefined])
        const p = await loadPrincipal(e.home, 'curator')
        if (!p.ok) throw new Error('没有角色')
        const caller = { kind: 'role', principal: p.data } as Extract<Caller, { kind: 'role' }>
        const fp = kbMark({ act: 'auto', id, ref: 'a'.repeat(64) }).slice(-64)
        const tries = [
          await service.approve(id, { fingerprint: fp }),
          await service.reject(id, { verdict: 'wrong' }),
        ]
        expect(tries.map((r) => (r.ok ? null : r.error.details))).toEqual(
          tries.map(() => ({ reason: 'history_mismatch' })),
        )
        expect(store.getSuggestion(id)?.state).toBe('pending')
        // 只冻结这一条。
        const source = `task:${store.listTasks({}).find((t) => t.status === 'done')?.id}`
        const other = must(
          await service.create(
            caller,
            body({
              path: 'internal/another',
              after: noteDoc('另一条\n', { title: '另一条', sources: [source] }),
            }),
            async () => ok(caller),
          ),
        )
        expect([name, other.suggestion.state, other.suggestion.auto]).toEqual([
          name,
          'approved',
          true,
        ])
      }),
    )
  })

  test('开启之前提的，历史里却有它的自动标记：不可能是自动写的，不补记', async () => {
    const e = await setup()
    const s = await propose(e, more(`task:${await accepted(e)}`))
    const fingerprint = await fingerprintKb(e, s.id)
    rights(e.store, 1, 50)
    expect((await turn(e, 'on')).status).toBe(200)
    const diff = e.store.getSuggestion(s.id)?.payload
    if (diff?.kind !== 'kb_diff') throw new Error('不是知识修改')
    put(e, FILE, diff.kb_diff.after)
    put(e, 'log.md', `${readBrain(e, 'log.md')}2026-12-27 approve 自动 ${s.id} ${ID}\n`)
    await commitBrain(
      e,
      `auto: ${s.id} ${ID}\n\n${kbMark({ act: 'auto', id: s.id, ref: fingerprint })}`,
    )
    await amend(e, { author: 'Raindown (自动)' })
    expect(await review(e, s.id)).toMatchObject({ state: 'history_mismatch' })
    expect((await turn(e, 'off')).status).toBe(200)
    expect(e.store.getSuggestion(s.id)?.state).toBe('pending')
  })

  test('历史只有最近一部分：当作读不到，开关和裁决都停下；补全之后再补记', async () => {
    const { e, service, store, id, shown } = await crashed('committed')
    const file = join(brainOf(e), '.git', 'shallow')
    const written = await head(e)
    put(e, 'internal/other.md', noteDoc('别的\n', { title: '别的' }))
    await commitBrain(e)
    // 边界在后来那次提交上（看不到自动写的那次），和恰好在自动写的那次上（看不到它的父提交）。
    for (const at of [await head(e), written]) {
      writeFileSync(file, `${at}\n`)
      const seq = store.seq()
      const failed = [
        await service.settle(),
        await service.setAutoApply({ state: 'off' }),
        await service.reject(id, { verdict: 'wrong' }),
        await service.approve(id, { fingerprint: 'a'.repeat(64) }),
      ]
      expect(failed.map((r) => (r.ok ? 'ok' : r.error.details))).toEqual(
        failed.map(() => ({ reason: 'shallow' })),
      )
      expect([store.seq(), (await shown())?.state]).toEqual([seq, 'unavailable'])
      expect(service.held(suggestionItemId(id))).toBe(true)
      rmSync(file)
    }
    must(await service.settle())
    expect(store.getSuggestion(id)?.decided_by).toBe('hub')
  })

  test('历史只有最近一部分、待批的都是开启前提的：开和关同样停下，试判进度不清零；补全之后照常', async () => {
    const e = await setup()
    await propose(e, more(`task:${await accepted(e)}`))
    rights(e.store, 1, 50)
    const file = join(brainOf(e), '.git', 'shallow')
    const cut = async () => writeFileSync(file, `${await head(e)}\n`)
    for (const [state, was] of [
      ['on', { state: 'trial', judged: 50 }],
      ['off', { state: 'on', judged: 50 }],
    ] as const) {
      await cut()
      const seq = e.store.seq()
      const r = await turn(e, state)
      expect([state, r.status, r.body.error?.details]).toEqual([state, 503, { reason: 'shallow' }])
      expect(e.store.seq()).toBe(seq)
      expect(await status(e)).toMatchObject(was)
      rmSync(file)
      expect((await turn(e, state)).status).toBe(200)
    }
  })

  test('停机期间本人改了同一个文件：内容原样保留，批准被拒并说明有没提交的改动', async () => {
    const { e, before, store, service, id, shown } = await crashed('target')
    const mine = `${readBrain(e, FILE)}本人接着写的\n`
    put(e, FILE, mine)
    must(await service.settle())
    const r = await service.approve(id, { fingerprint: (await shown())?.fingerprint })
    expect([r.ok ? null : r.error.code, r.ok ? null : r.error.details]).toEqual([
      'conflict',
      { reason: 'uncommitted_changes' },
    ])
    expect([readBrain(e, FILE), await commits(e)]).toEqual([mine, before])
    expect(store.getSuggestion(id)?.state).toBe('pending')
  })

  test('读不到历史：不当作没写过，开关和裁决都停下，条目继续压着；读得到之后补上', async () => {
    const { e, service, store, id } = await crashed('committed')
    const objects = join(brainOf(e), '.git', 'objects')
    renameSync(objects, `${objects}.away`)
    const seq = store.seq()
    const failed = [
      await service.settle(),
      await service.setAutoApply({ state: 'off' }),
      await service.reject(id, { verdict: 'wrong' }),
    ]
    expect(failed.map((r) => (r.ok ? 'ok' : r.error.kind))).toEqual(failed.map(() => 'retryable'))
    expect([store.seq(), service.held(suggestionItemId(id))]).toEqual([seq, true])
    renameSync(`${objects}.away`, objects)
    must(await service.settle())
    expect(store.getSuggestion(id)?.decided_by).toBe('hub')
  })
})

describe('出错多了自动停', () => {
  test('早先生效的滑出 30 天：25 条错 2 条没停，剩 15 条错 2 条时下一份不写，自动停用并写明', async () => {
    const clock = stepClock()
    const { e, source } = await opened(clock)
    for (let n = 200; n < 210; n++) applied(e.store, n)
    clock.advance(20 * DAY)
    for (let n = 210; n < 225; n++) applied(e.store, n)
    revert(e.store, 210, 'wrong')
    revert(e.store, 211, 'wrong')
    // 25 条里错 2 条不到一成，还能写。
    const before = await commits(e)
    clock.advance(11 * DAY)
    expect((await status(e)).state).toBe('on')
    const s = await propose(e, more(source))
    expect([s.state, await commits(e)]).toEqual(['pending', before])
    const now = await status(e)
    expect(now).toMatchObject({
      state: 'trial',
      judged: 0,
      last_off: { by: 'hub', reason: '最近 30 天自动生效 15 条，其中 2 条内容有误' },
    })
    expect(describeAutoApply(now)).toContain('Raindown 自动停的')
    expect(await review(e, s.id)).toMatchObject({ auto: 'trial' })
    await rebuiltSame(e)
  })

  test('检查期间最早那条滑出 30 天：20 条错 2 条变成 19 条错 2 条，落笔之前算出来，不写并停用', async () => {
    const clock = stepClock()
    const { e, source } = await opened(clock)
    applied(e.store, 200)
    clock.advance(20 * DAY)
    for (let n = 201; n < 220; n++) applied(e.store, n)
    revert(e.store, 210, 'wrong')
    revert(e.store, 211, 'wrong')
    clock.advance(10 * DAY - DAY / 24)
    const before = await commits(e)
    const seen: unknown[] = []
    e.crash.on = async (p) => {
      if (p !== 'checked' || seen.length > 0) return
      seen.push((await status(e)).recent)
      clock.advance(DAY / 12)
      seen.push((await status(e)).recent)
    }
    const s = await propose(e, more(source))
    expect(seen).toMatchObject([
      { applied: 20, wrong: 2 },
      { applied: 19, wrong: 2 },
    ])
    expect([s.state, await commits(e), (await brainState(e)).dirty]).toEqual([
      'pending',
      before,
      [],
    ])
    expect(await status(e)).toMatchObject({
      state: 'trial',
      last_off: { by: 'hub', reason: '最近 30 天自动生效 19 条，其中 2 条内容有误' },
    })
  })

  test('25 条错 2 条没越线：照样自动写入', async () => {
    const { e, source } = await opened()
    for (let n = 200; n < 225; n++) applied(e.store, n)
    revert(e.store, 210, 'wrong')
    revert(e.store, 211, 'wrong')
    expect((await propose(e, more(source))).auto).toBe(true)
  })
})

describe('推送与日报先跳过正在试写的', () => {
  test('试写期间不推送、不进日报；写不成放开之后才推送一次', async () => {
    const channel = new MemoryChannel()
    const { e, source } = await opened()
    let held = true
    // 三天后的中午：条目早就到了该推送的时候。
    const clock = {
      now: () => new Date(2026, 9, 27, 12).getTime(),
      setTimeout: () => () => {},
    }
    const inbox = await startInbox({
      ledger: e.store,
      home: e.home,
      clock: clock as never,
      watch: false,
      held: () => held,
      channels: [specOf(channel)],
    })
    closers.push(() => void inbox.stop())
    put(e, FILE, `${readBrain(e, FILE)}我正在写\n`)
    const s = await propose(e, more(source))
    expect(s.state).toBe('pending')
    await inbox.pusher.tick()
    const pushed = () =>
      channel
        .sentIds()
        .flat()
        .filter((id) => id === suggestionItemId(s.id)).length
    expect(pushed()).toBe(0)
    const report = (isHeld: boolean) =>
      createDailyReports({ ledger: e.store, clock: clock as never, held: () => isHeld }).today()
    expect([
      (await report(true)).waiting.suggestions,
      (await report(false)).waiting.suggestions,
    ]).toEqual([0, 1])
    held = false
    await inbox.pusher.tick()
    expect(pushed()).toBe(1)
    expect(e.store.getInboxItem(suggestionItemId(s.id))?.pushed_at).not.toBeNull()
  })
})
