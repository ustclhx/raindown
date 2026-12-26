import { expect } from 'bun:test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { type AutoApplyStatus, git, suggestionDigest } from '@raindown/core'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import type { EventInput, LedgerStore } from '../src/index.ts'
import type { KbApproveHubPoint } from '../src/suggestions/kb-diff.ts'
import { WS } from './delivery-fixtures.ts'
import {
  brainOf,
  CURATOR,
  commitBrain,
  doc,
  type KbEnv,
  type KbEnvOptions,
  kbEnv,
  put,
  readBrain,
} from './kb-diff-fixtures.ts'
import { must, platformAnswerOf, stepClock } from './ledger-helpers.ts'

/** 自动生效与退回共用的夹具（add-knowledge-evolution D5–D7）：`kb-auto-apply.test.ts`、`kb-revert.test.ts`。 */

const envs: KbEnv[] = []
export const closers: (() => void)[] = []
/** 每条测试之后收拾干净。 */
export function cleanup() {
  for (const c of closers.splice(0)) c()
  for (const e of envs.splice(0)) e.cleanup()
}

export const ID = 'internal/paging'
export const FILE = `${ID}.md`
export const NOTE = { title: '列表翻页会漏最后一条', summary: '多取一条' }
export const noteDoc = (body: string, over: Record<string, unknown> = {}) =>
  doc(internalHeaderOf('note', { workspace: WS, ...NOTE, ...over }), body)
export const sha = (t: string) => createHash('sha256').update(t).digest('hex')
export const DAY = 86_400_000
export const user = { actor: 'user' }

export async function setup(clock = stepClock(), service: KbEnvOptions['service'] = {}) {
  const e = await kbEnv({ clock, service })
  envs.push(e)
  put(e, FILE, noteDoc('甲\n'))
  await commitBrain(e)
  return e
}

/** 一张本人签收过的任务，能给补充作保。 */
export async function accepted(e: KbEnv) {
  const v = await e.verifying()
  const r = await e.post(`/v1/tasks/${v.task.id}/accept`, { submission_id: v.submissionId })
  if (r.status !== 200) throw new Error(JSON.stringify(r.body))
  return v.task.id
}

/** 一张在平台上签收过的任务：能作保，本人还能撤回。 */
export async function signedOnPlatform(e: KbEnv) {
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

export const sg = (n: number) => `sg-${n.toString(16).padStart(12, '0')}`
export const ev = (type: string, payload: unknown, workspace: string | null = WS): EventInput =>
  ({ type, payload, ...(workspace === null ? {} : { workspace }) }) as unknown as EventInput
export function sample(n: number, same = n): EventInput {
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
export const effect = (n: number, same = n) => ({
  id: sg(n),
  fingerprint: 'b'.repeat(64),
  effect: {
    kind: 'kb_diff',
    path: `internal/sample-${same}`,
    commit: 'c'.repeat(40),
    after_digest: sha(`第 ${same} 条\n`),
  },
})
export type Verdict = 'right' | 'wrong' | 'not_needed'
/** 提一条并当场裁决。 */
export function judged(
  store: LedgerStore,
  n: number,
  verdict: Verdict,
  o = { counted: true, same: n },
) {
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
export function rights(store: LedgerStore, from: number, count: number) {
  for (let n = from; n < from + count; n++) judged(store, n, 'right')
}
export const revert = (store: LedgerStore, n: number, kind: 'wrong' | 'not_needed') =>
  must(store.append(ev('suggestion.reverted', { id: sg(n), kind }), user))
/** 开着的时候自动生效一条。 */
export function applied(store: LedgerStore, n: number) {
  must(store.append(sample(n), { actor: 'role:curator' }))
  must(store.append(ev('suggestion.auto_approved', effect(n)), { actor: 'hub' }))
}

export const status = async (e: KbEnv): Promise<AutoApplyStatus> =>
  (await e.call('GET', '/v1/knowledge/auto-apply')).body.data.auto_apply
export const turn = (e: KbEnv, state: 'on' | 'off') =>
  e.call('POST', '/v1/knowledge/auto-apply', { state })
/** 判满 50 条后由本人开启。 */
export async function opened(clock = stepClock(), service: KbEnvOptions['service'] = {}) {
  const e = await setup(clock, service)
  const source = `task:${await accepted(e)}`
  rights(e.store, 1, 50)
  const r = await turn(e, 'on')
  if (r.status !== 200) throw new Error(JSON.stringify(r.body))
  return { e, source }
}

export const body = (kb_diff: object, over: object = {}) => ({
  kind: 'kb_diff',
  kb_diff,
  why: '记下来',
  ...over,
})
export const more = (source: string, text = '乙') =>
  body({ path: ID, append: { text, sources: [source] } })
export async function propose(e: KbEnv, req: object) {
  const r = await e.roleCall(CURATOR, 'POST', '/v1/suggestions', req)
  if (r.status !== 201) throw new Error(r.text)
  return r.body.data.suggestion as { id: string; state: string; auto?: true }
}
export const typesOf = (store: LedgerStore, id: string) =>
  store
    .eventsAfter(0, {}, 100_000)
    .filter((x) => x.type.startsWith('suggestion.') && (x.payload as { id: string }).id === id)
    .map((x) => [x.type, x.actor])
export const lastCommit = async (e: KbEnv) =>
  (await git(brainOf(e), ['log', '-1', '--format=%an%n%B'])).stdout.trim().split('\n')
export const reject = (e: KbEnv, id: string, over: object = {}) =>
  e.call('POST', `/v1/suggestions/${id}/reject`, over)
export const code = (r: { body: { error?: { code?: string } } }) => r.body.error?.code
export const autoLines = (e: KbEnv, id: string) =>
  readBrain(e, 'log.md')
    .split('\n')
    .filter((l) => l.includes(` approve 自动 ${id} `)).length

/** 关掉账本，在另一个进程里做 `act`（`kb-auto-crash.ts`），走到 `point` 被强杀。 */
export async function killedAt(e: KbEnv, point: KbApproveHubPoint, act: Record<string, string>) {
  e.store.close()
  return new Promise<string | null>((done) => {
    const child = spawn(process.execPath, [join(import.meta.dir, 'kb-auto-crash.ts')], {
      env: { ...process.env, HOME_DIR: e.home, LEDGER: e.ledgerPath, POINT: point, ...act },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    child.on('exit', (_code, sig) => done(sig))
  })
}
