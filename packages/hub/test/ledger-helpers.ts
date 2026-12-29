import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type CheckResult,
  deliverableVersion,
  deliveryContract,
  type PlatformAnswer,
  type TaskKnowledge,
  withDeliverableDefaults,
} from '@raindown/core'
import {
  type EventInput,
  type LedgerStore,
  type OpenLedgerOptions,
  openLedger,
} from '../src/index.ts'

export const WS = 'ws/demo'

/** 可控时钟：每次读取前进 step 毫秒。 */
export function stepClock(start = Date.parse('2026-10-24T00:00:00.000Z'), step = 1000) {
  let t = start
  const now = () => {
    t += step
    return t
  }
  return Object.assign(now, {
    peek: () => t,
    advance: (ms: number) => {
      t += ms
    },
  })
}

export async function tempLedger(opts: OpenLedgerOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-ledger-'))
  const path = join(dir, 'ledger.db')
  const store = await openLedger(path, { now: stepClock(), ...opts })
  return {
    dir,
    path,
    store,
    cleanup: () => {
      try {
        store.close()
      } catch {
        // 已关闭
      }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const sys = { actor: 'hub' }

/** 读得到知识库、没有适用的规范：读不到的交齐了也不自动完成。 */
export const NO_NORMS: TaskKnowledge = {
  state: 'ok',
  commit: 'a'.repeat(40),
  norms: [],
  norms_omitted: 0,
  skills: [],
}

/** 断言成功并返回数据。 */
export function must<T>(r: { ok: true; data: T } | { ok: false; error: { message: string } }): T {
  if (!r.ok) throw new Error(`期望成功：${r.error.message}`)
  return r.data
}

// ---------- 交付任务（add-delivery-tasks） ----------

/** 通用交付约定（与默认约定同样的字段与检查）补齐缺省值后的全文。 */
export const generalSpec = withDeliverableDefaults({
  title: '通用交付',
  fields: [
    { name: 'output', label: '产出在哪', type: 'text', max_length: 2000 },
    { name: 'evidence', label: '证据线索', type: 'evidence', max_items: 5 },
  ],
  checks: [
    { checker: 'required_fields', params: { fields: ['output'] } },
    { checker: 'human_confirm', params: { prompt: '对照任务目标，看一眼产出是否符合' } },
  ],
  observation: null,
})

/** 建任务时固定进 `task.created` 的约定副本。 */
export const pinnedGeneral = {
  name: 'general',
  version: deliverableVersion(generalSpec),
  spec: generalSpec,
}

/** 只查必填字段的约定副本：没要求亲自看的任务交齐就自动完成（add-auto-accept D1）。 */
const plainSpec = { ...generalSpec, checks: generalSpec.checks.slice(0, 1) }
export const pinnedPlain = {
  name: 'general',
  version: deliverableVersion(plainSpec),
  spec: plainSpec,
}

/** 交付合同（`task.created` 载荷用）。 */
export const deliveryContractOf = (over: Record<string, unknown> = {}) =>
  deliveryContract.parse({
    kind: 'delivery',
    goal: '整理对比',
    workspace: WS,
    owner: 'user',
    deliverable: 'general',
    ...over,
  })

/** 第 n 个领取编号、提交编号（`c-` / `s-` 加 16 位十六进制）。 */
export const claimIdOf = (n: number) => `c-${n.toString(16).padStart(16, '0')}`
export const submissionIdOf = (n: number) => `s-${n.toString(16).padStart(16, '0')}`

/** 与通用约定逐条对应、合法的检查结果。 */
export const generalChecks: CheckResult[] = [
  { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
  {
    index: 1,
    checker: 'human_confirm',
    phase: 'review',
    outcome: 'needs_human',
    prompt: '对照任务目标，看一眼产出是否符合',
  },
]

/** 交付任务各类事件的合法草稿（结构上合法；状态与身份是否允许由账本判断）。 */
export function deliveryDrafts(
  id: string,
  o: { ws?: string; claim?: string; submission?: string; key?: string; reply?: string } = {},
) {
  const ws = o.ws ?? WS
  const base = { task_id: id, workspace: ws }
  const claim_id = o.claim ?? claimIdOf(1)
  const submission_id = o.submission ?? submissionIdOf(1)
  const reply_id = o.reply ?? `r-${id}-1`
  return {
    'task.created': {
      ...base,
      type: 'task.created',
      payload: {
        contract: deliveryContractOf({ workspace: ws }),
        deliverable: pinnedGeneral,
        knowledge: NO_NORMS,
      },
    },
    'task.claimed': {
      ...base,
      type: 'task.claimed',
      payload: { claim_id, claimant: 'user', credential: { kind: 'user' }, due_at: null },
    },
    'task.submitted': {
      ...base,
      type: 'task.submitted',
      payload: {
        submission_id,
        claim_id,
        submit_key: `d:${(o.key ?? 'cd').repeat(32).slice(0, 64)}`,
        credential: { kind: 'user' },
        on_behalf_of: null,
        digest: 'cd'.repeat(32),
        summary: '对比表整理好了',
        fields: [
          { name: 'output', type: 'text', text: 'docs/compare.md' },
          {
            name: 'evidence',
            type: 'evidence',
            refs: [{ kind: 'path', ref: 'docs/compare.md' }],
          },
        ],
        deliverable_version: pinnedGeneral.version,
      },
    },
    'task.checked': {
      ...base,
      type: 'task.checked',
      payload: { submission_id, results: generalChecks },
    },
    'task.accepted': {
      ...base,
      type: 'task.accepted',
      payload: { submission_id, self_confirmed: true },
    },
    'task.returned': {
      ...base,
      type: 'task.returned',
      payload: { submission_id, reason: '少了对比结论' },
    },
    'task.blocked:question': {
      ...base,
      type: 'task.blocked',
      payload: {
        reason: 'question',
        message: '要对比哪几家',
        basis: 'reported',
        question: {
          text: '要对比哪几家',
          options: [
            { label: '三家', description: '只比头部三家' },
            { label: '五家', description: '再加两家新进入的' },
          ],
          recommended: '三家',
        },
      },
    },
    'task.blocked:other': {
      ...base,
      type: 'task.blocked',
      payload: {
        reason: 'other',
        message: '缺少数据',
        basis: 'reported',
        missing: '去年的销量表',
        tried: '找过共享盘',
      },
    },
    'task.replied': {
      ...base,
      type: 'task.replied',
      payload: { reply_id, kind: 'text', text: '三家就行' },
    },
    'task.unblocked': { ...base, type: 'task.unblocked', payload: { reply_id } },
    'task.failed': { ...base, type: 'task.failed', payload: { message: '做不下去了' } },
    'task.cancelled': { ...base, type: 'task.cancelled', payload: { reason: '不需要了' } },
    'task.requeued': { ...base, type: 'task.requeued', payload: { reason: 'manual' } },
  } satisfies Record<string, EventInput>
}

/** 每个账本里已经用掉的领取编号个数：同一账本里连着领几张时编号不撞。 */
const claimsUsed = new WeakMap<LedgerStore, number>()

/** 本人领下一张待领的任务，返回它各类事件的草稿（没给编号时按账本依次取）。 */
export function startTask(
  store: LedgerStore,
  id: string,
  o: Parameters<typeof deliveryDrafts>[1] = {},
) {
  const n = (claimsUsed.get(store) ?? 0) + 1
  claimsUsed.set(store, n)
  const d = deliveryDrafts(id, { claim: claimIdOf(n), submission: submissionIdOf(n), ...o })
  must(store.append(d['task.claimed'], { actor: 'user' }))
  return d
}

/** 直接写一个排队中的交付任务（交付建任务入口在第 4 节）。 */
export function createDelivery(store: LedgerStore, id: string, ws = WS) {
  return must(store.append(deliveryDrafts(id, { ws })['task.created'], { actor: 'user' }))
}

/** 平台签收的依据（add-platform-signoff D6）：缺省在这一版交上来之后 100 毫秒问、200 毫秒答。 */
export function platformAnswerOf(
  store: LedgerStore,
  taskId: string,
  over: Partial<PlatformAnswer> = {},
): PlatformAnswer {
  const at = Date.parse(store.taskSubmissions(taskId).at(-1)?.submitted_at ?? '')
  return {
    bot: 'demo-bot',
    platform: '示例平台',
    item: 'demo-item-1',
    ask: 'demo-ask-1',
    answer: 'demo-answer-1',
    asked_at: new Date(at + 100).toISOString(),
    answered_at: new Date(at + 200).toISOString(),
    ...over,
  }
}

/** 点头卡片的地址：测试里只看它带没带对编号。 */
export const testApprovalUrl = (task: string, approval: string) =>
  `http://127.0.0.1:1/ui/tasks/${task}#${approval}`
