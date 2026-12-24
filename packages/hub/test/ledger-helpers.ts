import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type CheckResult,
  type CreateTaskRequest,
  deliverableVersion,
  deliveryContract,
  isManagedTask,
  type ManagedTaskView,
  managedContract,
  ok,
  type PlatformAnswer,
  type TaskView,
  UNAVAILABLE_KNOWLEDGE,
  withDeliverableDefaults,
} from '@raindown/core'
import {
  type EventInput,
  type LedgerStore,
  type OpenLedgerOptions,
  openLedger,
  type RoleLookup,
} from '../src/index.ts'

export const WS = 'ws/demo'

/** 与角色权限无关的测试用：任何角色都存在，且任何身份都可以创建。 */
export const anyRole: RoleLookup = async (name) => ok({ name, creatable_by: ['*'] })
/** 不像密钥的 SHA-256 占位值。 */
export const SHA = 'ab'.repeat(32)

/** 托管建任务请求（不带种类）。 */
export function contractInput(over: Partial<CreateTaskRequest> = {}): CreateTaskRequest {
  return { goal: '写一个测试', workspace: WS, role: 'developer', executor: 'fake', ...over }
}

/** 入账的托管合同（`task.created` 载荷用，带 `kind: 'managed'`）。 */
export const contract = (over: Partial<CreateTaskRequest> = {}) =>
  managedContract.parse({ kind: 'managed', ...contractInput(over) })

export const result = (node = 'n1') => ({ summary: '完成', executor: 'fake', node_id: node })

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

/** 某任务各类事件的合法草稿（结构上合法；状态是否允许由账本判断）。 */
export function drafts(
  id: string,
  o: { attempt?: number; leaseId?: string; node?: string; ws?: string } = {},
) {
  const ws = o.ws ?? WS
  const node = o.node ?? 'n1'
  const attempt = o.attempt ?? 1
  const leaseId = o.leaseId ?? `l-${id}-${attempt}`
  const base = { task_id: id, workspace: ws }
  return {
    'task.created': {
      ...base,
      type: 'task.created',
      payload: { contract: contract({ workspace: ws }) },
    },
    'task.started': {
      ...base,
      type: 'task.started',
      payload: { node_id: node, lease_id: leaseId, attempt },
    },
    'lease.granted': {
      ...base,
      type: 'lease.granted',
      payload: {
        lease_id: leaseId,
        node_id: node,
        token_sha256: SHA,
        ttl_s: 60,
        expires_at: '2026-10-24T01:00:00.000Z',
      },
    },
    'task.verifying': { ...base, type: 'task.verifying', payload: { node_id: node } },
    'task.done': { ...base, type: 'task.done', payload: { result: result(node) } },
    'task.failed': { ...base, type: 'task.failed', payload: { message: '放弃' } },
    'task.blocked': {
      ...base,
      type: 'task.blocked',
      payload: { reason: 'question', message: '需要确认', tail: ['最后一行'] },
    },
    'task.unblocked': { ...base, type: 'task.unblocked', payload: { note: '已答复' } },
    'task.requeued:manual': { ...base, type: 'task.requeued', payload: { reason: 'manual' } },
    'task.requeued:lease_expired': {
      ...base,
      type: 'task.requeued',
      payload: { reason: 'lease_expired' },
    },
    'task.cancel_requested': { ...base, type: 'task.cancel_requested', payload: {} },
    'task.cancelled': { ...base, type: 'task.cancelled', payload: { reason: '不需要了' } },
    'task.lease_expired': {
      ...base,
      type: 'task.lease_expired',
      payload: {
        lease_id: leaseId,
        node_id: node,
        expired_at: '2026-10-24T01:00:00.000Z',
        attempt,
      },
    },
  } satisfies Record<string, EventInput>
}
export type DraftKey = keyof ReturnType<typeof drafts>

export const sys = { actor: 'hub' }

/** 断言成功并返回数据。 */
export function must<T>(r: { ok: true; data: T } | { ok: false; error: { message: string } }): T {
  if (!r.ok) throw new Error(`期望成功：${r.error.message}`)
  return r.data
}

/** 建一个任务并开始执行（started + lease.granted 同事务）。 */
export function startTask(store: LedgerStore, id: string, attempt = 1) {
  const d = drafts(id, { attempt })
  must(store.appendMany([d['task.started'], d['lease.granted']], sys))
  return d
}

/** 测试里读托管专有字段前收窄：不是托管任务就直接失败。 */
export function asManaged(task: TaskView): ManagedTaskView {
  if (!isManagedTask(task)) throw new Error(`任务 ${task.id} 不是托管任务`)
  return task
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
        knowledge: UNAVAILABLE_KNOWLEDGE,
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
