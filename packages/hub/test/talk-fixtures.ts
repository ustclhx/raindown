import { type Did, type ImportantThing, loadPrincipal } from '@raindown/core'
import { closeApprovalsOnRevoke, createApprovalService } from '../src/delivery/approval.ts'
import type { DeliveryHooks } from '../src/delivery/hooks.ts'
import { createNoteService, talkHooks, talkOf } from '../src/delivery/notes.ts'
import { deliveryEnv, type Env, type RoleFixture, WS } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { uiEnv } from './ui-fixtures.ts'

/**
 * 点头和补话接到真实中枢上的环境（add-conversation 第 5 块）：角色走凭据接口，使用者走网页表单，断开走
 * 撤凭据的真实服务。对外的格式由第 7 块打开，这里自己装好 `approvalUrl` 和 `talkHooks`。
 */

export const PUBLISH: ImportantThing = {
  action: 'publish',
  target: 'demo-app',
  detail: '构建 a82f',
}
export const PAY: ImportantThing = { action: 'pay', target: '广告账户', detail: '100 元' }
const role = (name: string): RoleFixture['file'] => ({
  name,
  kind: 'automated',
  workspaces: [WS],
  claim_minutes: 60,
  max_active: 20,
})
/** 凭据编号：`aa` 有两份（11、12），`bb` 一份（13）。 */
export const AA = 11
export const AA2 = 12
export const BB = 13

export type TalkEnv = Awaited<ReturnType<typeof talkEnv>>

export async function talkEnv(
  o: Pick<NonNullable<Parameters<typeof deliveryEnv>[0]>, 'probe' | 'service'> & {
    plain?: true
  } = {},
) {
  let e: Env
  const hooks: DeliveryHooks = {
    beforeTasks: () => null,
    refuse: () => null,
    briefExtra: (...a) => talkHooks(e.store).briefExtra(...a),
    prepareSettle: async () => null,
  }
  e = await deliveryEnv({
    roles: true,
    reactor: true,
    clock: stepClock(),
    ...(o.probe ? { probe: o.probe } : {}),
    ...(o.plain ? {} : { hooks }),
    service: {
      ...(o.plain
        ? {}
        : { approvalUrl: (t: string, a: string) => `http://127.0.0.1:1/ui/tasks/${t}#${a}` }),
      ...o.service,
    },
    extraRoles: {
      aa: { file: role('甲'), creds: [AA, AA2] },
      bb: { file: role('乙'), creds: [BB] },
    },
  })
  if (e.tokens) closeApprovalsOnRevoke(e.tokens, e.store)
  const now = e.clock
  const notes = createNoteService({ ledger: e.store, now })
  const w = await uiEnv({
    base: e,
    ui: () => ({
      delivery: {
        delivery: e.delivery,
        registeredSecrets: e.registeredSecrets,
        rejections: e.rejections,
        ...(e.evidence ? { evidence: e.evidence } : {}),
        approvals: createApprovalService({
          ledger: e.store,
          principals: (id) => loadPrincipal(e.home, id),
          now,
        }),
        notes,
      },
    }),
  })
  let keys = 0
  const fresh = () => `key-${++keys}`

  /** 领取；返回领取编号和任务说明。 */
  async function claim(id: string, cred = AA) {
    const r = await e.roleCall(cred, 'POST', `/v1/tasks/${id}/claim`, {})
    if (!r.body.ok) throw new Error(r.text)
    return { claim: r.body.data.claim.claim_id as string, brief: r.body.data.brief, text: r.text }
  }
  /** 上报；返回原样的响应。 */
  const report = (id: string, body: Record<string, unknown>, cred = AA) =>
    e.roleCall(cred, 'POST', `/v1/tasks/${id}/report`, body)
  const ask = (id: string, claim_id: string, thing = PUBLISH, key = fresh(), cred = AA) =>
    report(
      id,
      { claim_id, status: 'approval', summary: '要你点头', did: [thing], idempotency_key: key },
      cred,
    )
  const submit = (
    id: string,
    claim_id: string,
    extra: { did?: Did[]; [k: string]: unknown } = {},
    cred = AA,
  ) =>
    report(
      id,
      {
        claim_id,
        status: 'ready',
        summary: '整理好了',
        fields: { output: '见共享文档第三节' },
        idempotency_key: fresh(),
        ...extra,
      },
      cred,
    )
  /** 使用者在网页上点。 */
  const decide = (id: string, approval: string, decision = 'agreed', note?: string) =>
    w.post(
      `/ui/tasks/${id}/approval`,
      {
        _approval: approval,
        _decision: decision,
        ...(note === undefined ? {} : { _note: note }),
      },
      { handmade: true },
    )
  const note = (id: string, text: string, key = fresh()) =>
    w.post(`/ui/tasks/${id}/notes`, { _text: text, _key: key }, { handmade: true })
  /** 新任务，指给 `aa`，已经领了。 */
  async function running(over: Record<string, unknown> = {}) {
    const task = await e.create({ owner_sign_off: false, assignee: 'aa', ...over })
    return { id: task.id, ...(await claim(task.id)) }
  }
  /** 问一件、使用者点、重新领；返回点头编号和新的领取编号。 */
  async function agree(
    id: string,
    claim_id: string,
    thing = PUBLISH,
    decision = 'agreed',
    text?: string,
  ) {
    const r = await ask(id, claim_id, thing)
    if (!r.body.ok) throw new Error(r.text)
    const approval_id = r.body.data.approval_id as string
    const d = await decide(id, approval_id, decision, text)
    if (d.status !== 303) throw new Error(d.html)
    return { approval_id, ...(await claim(id)) }
  }
  /** 使用者转手、接管、放回。 */
  async function handoff(id: string, mode: 'takeover' | 'reassign' | 'release', to?: string) {
    const last = e.store.taskClaims(id).at(-1)
    const pending =
      e.store.getTask(id)?.status === 'verifying' ? e.store.taskSubmissions(id).at(-1) : undefined
    const r = await e.post(`/v1/tasks/${id}/handoff`, {
      mode,
      ...(to === undefined ? {} : { to }),
      seen_claim_id: last?.claim_id ?? null,
      ...(pending === undefined ? {} : { seen_submission_id: pending.submission_id }),
      ...(last?.claimant.startsWith('role:') ? { stop_confirmed: true } : {}),
    })
    if (!r.body.ok) throw new Error(JSON.stringify(r.body))
  }
  const task = (id: string) => {
    const t = e.store.getTask(id)
    if (t === null) throw new Error('没有这张任务')
    return t
  }
  const talk = (id: string) => talkOf(task(id), e.store.taskEvents(id))
  /** 删投影重放，结论要和重放之前一样。 */
  function rebuilt() {
    const before = JSON.stringify(e.store.snapshot())
    e.must(e.store.rebuild())
    if (JSON.stringify(e.store.snapshot()) !== before) throw new Error('重放之后和原来不一样')
  }
  return {
    e,
    w,
    notes,
    fresh,
    claim,
    report,
    ask,
    submit,
    decide,
    note,
    running,
    agree,
    handoff,
    task,
    talk,
    rebuilt,
    status: (id: string) => task(id).status,
    cleanup: () => w.cleanup(),
  }
}
