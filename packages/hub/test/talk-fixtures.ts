import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Did, fail, type ImportantThing, loadPrincipal, ok } from '@raindown/core'
import {
  type ApprovalUpkeep,
  createApprovalService,
  createApprovalUpkeep,
} from '../src/delivery/approval.ts'
import type { DeliveryHooks } from '../src/delivery/hooks.ts'
import { createNoteService, talkHooks, talkOf } from '../src/delivery/notes.ts'
import { createPrincipalService } from '../src/index.ts'
import { approvalsOf, unreadNotes } from '../src/ledger/approvals.ts'
import { talkRoom, talkTask } from '../src/ledger/brief-room.ts'
import { readPages, specPage } from './brain-pages.ts'
import {
  deliveryEnv,
  type Env,
  type ResponseJson,
  type RoleFixture,
  WS,
} from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { credId } from './roles-fixtures.ts'
import { uiEnv } from './ui-fixtures.ts'

/**
 * 点头和补话接到真实中枢上的环境（add-conversation 第 5 块）：角色走凭据接口，使用者走网页表单，断开走
 * 撤凭据的真实服务。这里自己装好 `talkHooks`。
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

/** 一份要等中枢查完官网才完成的约定，叫 `probed`。 */
export function probed(home: string, url: string) {
  const config = join(home, 'config')
  mkdirSync(join(config, 'sources'), { recursive: true })
  writeFileSync(
    join(config, 'sources', 'site.yaml'),
    `name: 测试站点\nworkspace: ${WS}\norigin: internal\nprobe:\n  url: ${url}\n  every_minutes: 5\n`,
  )
  specPage(
    { home, workspace: WS },
    'probed',
    'title: 修好官网\nfields:\n  - { name: output, label: 产出, type: text }\nchecks:\n  - { checker: required_fields, params: { fields: [output] } }\n  - { checker: hub_probe, params: { source: site } }\n',
  )
}

/** 一份会发布、不带人工确认的约定，叫 `release`。 */
export function releasing(home: string) {
  specPage(
    { home, workspace: WS },
    'release',
    'title: 发布新版\nfields:\n  - { name: output, label: 产出, type: text }\nchecks:\n  - { checker: required_fields, params: { fields: [output] } }\nacts: [publish]\n',
  )
}

export type TalkEnv = Awaited<ReturnType<typeof talkEnv>>

export async function talkEnv(
  o: Pick<NonNullable<Parameters<typeof deliveryEnv>[0]>, 'probe' | 'service'> & {
    plain?: true
    /** `aa` 的凭据编号，默认 11、12。 */
    creds?: number[]
    /**
     * 故意弄坏一处，看随机测试发现不发现：漏关的不补；没带补话编号也收；带了没给过的编号也收；
     * 申请点头时拿全部没确认的补话试排。
     */
    broken?: 'close' | 'missing' | 'made_up' | 'ask_all'
  } = {},
) {
  let e: Env
  let upkeep: ApprovalUpkeep | undefined
  /** 任务说明正要排的时候发生的事，只来一次：领取已经写下，回复还没给出去。 */
  const during: { run: (() => void) | null } = { run: null }
  const hooks: DeliveryHooks = {
    beforeTasks: () => null,
    refuse: () => null,
    briefExtra: (...a) => {
      const { run } = during
      during.run = null
      run?.()
      return talkHooks(e.store, (id) => upkeep?.missed(id) ?? []).briefExtra(...a)
    },
    prepareSettle: async () => null,
  }
  e = await deliveryEnv({
    roles: true,
    reactor: true,
    clock: stepClock(),
    ...(o.probe ? { probe: o.probe } : {}),
    ...(o.plain ? {} : { hooks }),
    service: {
      approvals: { close: (id) => upkeep?.close(id) ?? ok(null) },
      ...o.service,
    },
    extraRoles: {
      aa: { file: role('甲'), creds: o.creds ?? [AA, AA2] },
      bb: { file: role('乙'), creds: [BB] },
    },
  })
  const connect = () => {
    if (e.tokens) upkeep = createApprovalUpkeep({ tokens: e.tokens, ledger: e.store })
    if (upkeep && o.broken === 'close')
      upkeep = { missed: () => [], close: () => ok(null), sweep: () => {} }
    return upkeep as ApprovalUpkeep
  }
  connect()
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
      },
      chats: {
        chat: e.chat as NonNullable<Env['chat']>,
        entry: e.entry,
        backupDays: () => 14,
        approvals: createApprovalService({
          ledger: e.store,
          principals: (id) => loadPrincipal(e.home, id),
          upkeep: { close: (id) => (upkeep as ApprovalUpkeep).close(id) },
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
  const report = async (id: string, body: Record<string, unknown>, cred = AA) =>
    refusesAsk(id, body, cred) ??
    (await e.roleCall(cred, 'POST', `/v1/tasks/${id}/report`, accepts(id, body, cred)))
  /** 弄坏的中枢申请点头时把没确认的补话全算上，放不下就不收。 */
  function refusesAsk(id: string, body: Record<string, unknown>, cred: number) {
    if (body.status !== 'approval' || o.broken !== 'ask_all') return null
    const events = e.store.taskEvents(id)
    const texts = unreadNotes(events, actorOf(cred)).map((n) => n.payload.text)
    if (talkRoom(talkTask(events), approvalsOf(events), texts) >= 0) return null
    const error = { code: 'approval_limit', message: '任务说明里放不下这一件了' }
    const refused: ResponseJson = { ok: false, error }
    return { status: 409, body: refused, text: JSON.stringify(refused), headers: new Headers() }
  }
  const actorOf = (cred: number) => (cred === BB ? 'role:bb' : 'role:aa')
  /** 弄坏的中枢把不该收的编号当成最后一条收下。 */
  function accepts(id: string, body: Record<string, unknown>, cred: number) {
    if (body.status !== 'ready' || (o.broken !== 'missing' && o.broken !== 'made_up')) return body
    const events = e.store.taskEvents(id)
    const real = events.some((x) => x.type === 'task.noted' && x.payload.note_id === body.seen_note)
    const wrong = o.broken === 'missing' ? body.seen_note === undefined : body.seen_note && !real
    const last = unreadNotes(events, actorOf(cred)).at(-1)
    return wrong && last ? { ...body, seen_note: last.payload.note_id } : body
  }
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
  ) => {
    readPages(e.store, id)
    return report(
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
  }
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
  /** 从真实的服务撤掉 `aa` 的一份凭据。 */
  async function revoke(cred: number) {
    const service = createPrincipalService({
      entryOf: () => [],
      home: e.home,
      tokens: e.tokens as never,
      ledger: e.store,
    })
    const r = await service.revokeCredential(credId(cred))
    if (!r.ok) throw new Error(r.error.message)
  }
  /** 从现在起，关点头那一条写不进账本；返回恢复的办法。 */
  function closingFails() {
    const real = e.store.appendMany
    e.store.appendMany = (drafts, o) =>
      drafts.some((d) => d.type === 'task.approval_closed')
        ? fail('failure', 'internal_error', '磁盘满了')
        : real(drafts, o)
    return () => {
      e.store.appendMany = real
    }
  }
  /** 中枢重启：投影重放，启动时那一次清扫跑一遍。 */
  function restart() {
    rebuilt()
    connect().sweep()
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
    revoke,
    closingFails,
    during,
    restart,
    /** 30 秒一次的清扫。 */
    sweep: () => upkeep?.sweep(),
    task,
    talk,
    rebuilt,
    status: (id: string) => task(id).status,
    cleanup: () => w.cleanup(),
  }
}
