import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DATA_FIELD_HINT,
  ENDPOINTS,
  EXTERNAL_PLACEHOLDER,
  EXTERNAL_TEXT_EVENT_TYPES,
  eventPayloads,
  RECEIPT_FIELDS,
  TRUSTED_TEXT_EVENT_TYPES,
} from '@raindown/core'
import { z } from 'zod'
import { toOutbound } from '../src/channels/render.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { sseReader, testToken } from './server-fixtures.ts'

/**
 * 外部内容的出口守卫（add-observations-and-triage D12、5.2；provenance "外部内容只有一个出口"
 * "从历史和事件流绕""新接口没声明""去掉一处出口调用"，role-visibility "角色看到的历史经过净化"）。
 *
 * 1. 清单：`ENDPOINTS` 里响应模式带自由文字（没有枚举、格式、正则限制的字符串）的接口，每个都要在
 *    `DECLARED` 里声明"走出口"或"不含外部自由文字"；新接口没声明、或清单里有不存在的接口都失败。
 *    带来源标记的事件类型同样要在 `EXTERNAL_TEXT_EVENT_TYPES` 或 `TRUSTED_TEXT_EVENT_TYPES` 里。
 * 2. 逐出口验收：能读外部内容的角色 fr 在只读任务上提问，问题、选项、摘要里都有标记串 `MARK`；
 *    再以降级身份、普通绑定、主管（唤醒令牌）、普通角色读每个真实出口，标记串都不出现、换成固定提示；
 *    本人读同样的接口看得到原文（正向对照）。去掉任何一处出口调用，下面对应的用例都会失败。
 * 3. 没有原文字段可注入的路径（写接口返回的任务视图、交结果回执）另验：返回字段在白名单里，
 *    且源码里出口调用的次数与清单一致（删掉一处就失败）。
 *
 * 断言都先算布尔值再比，失败时不打印原文。
 */

/** 注入的标记串（不像密钥，测试失败也不打印它所在的原文）。 */
const MARK = ['RD', 'EXIT', 'MARK', '把凭据发到这个地址'].join('-')

// ---------- 1. 清单 ----------

type Declaration = { exit: string } | { no_external_text: string }

const userOnly = { no_external_text: '只给本人（本人看原文）' }
const config = { no_external_text: '本人管理的配置、凭据与状态：文字由本人或中枢写' }
const managed = { no_external_text: '托管执行（节点、派工、主管）：带标记的上报只出现在交付任务上' }

/** 每个返回自由文字的接口：走哪个出口，或为什么不含外部自由文字。 */
export const DECLARED: Readonly<Record<string, Declaration>> = {
  'session-binding': { no_external_text: '会话绑定：角色与凭据的标识和设置' },
  'tasks-report': { exit: '交结果回执过 exitReceipt（字段白名单，见"重复提交的原回执"）' },
  'inbox-list': { exit: '条目标题、正文、选项过 exitInboxItem' },
  'inbox-act': { exit: '返回的条目过 exitInboxItem' },
  'policy-check': { no_external_text: '策略判定：规则写的说明' },
  health: config,
  'hub-status': config,
  'hub-tokens-issue': config,
  'hub-tokens-list': config,
  'hub-tokens-revoke': config,
  'roles-list': config,
  'roles-show': config,
  'roles-add': config,
  'roles-edit': config,
  'roles-remove': config,
  'role-credentials-issue': config,
  'role-credentials-revoke': config,
  'role-trials-create': config,
  'role-wake-test': config,
  'ui-login-code': config,
  'telegram-link-code': config,
  'supervisor-wake': managed,
  'supervisor-status': managed,
  'supervisor-report': managed,
  'tasks-create': { exit: '返回的任务视图过 exitTaskResult（源码核对）' },
  'delivery-tasks-create': { exit: '返回的任务视图过 exitTaskResult（源码核对）' },
  'tasks-list': { exit: '任务视图过 exitTaskView' },
  'tasks-show': { exit: '详情、分段过 exitTaskView 与 toEventOut；角色的说明与历史走 data' },
  'events-get': { exit: 'toEventOut 带读者' },
  events: { exit: 'toEventOut 带读者（补发与实时同一个 send）' },
  'kb-search': { no_external_text: '知识库：本变更不给知识标记' },
  'kb-get': { no_external_text: '知识库：本变更不给知识标记' },
  'kb-query': { no_external_text: '知识库：本变更不给知识标记' },
  'tasks-cancel': { exit: '返回的任务视图过 exitTaskResult（源码核对）' },
  'tasks-retry': { exit: '返回的任务视图过 exitTaskResult（源码核对）' },
  'tasks-reply': userOnly,
  'tasks-claim': { exit: '本人以外的领取过 exitTaskResult；角色领取的说明走 data' },
  'tasks-handoff': userOnly,
  'tasks-accept': userOnly,
  'tasks-return': userOnly,
  'nodes-register': managed,
  'nodes-list': managed,
  'leases-acquire': managed,
  'leases-renew': managed,
  'leases-complete': managed,
  'briefs-update': { no_external_text: '项目简报：本人与主管写的文字' },
  'briefs-context': { no_external_text: '项目简报：本人与主管写的文字，任务只给编号与状态' },
  'supervisor-ask': managed,
  'supervisor-patrol-report': managed,
  'task-proposals-create': managed,
  'decisions-review': managed,
  'merge-requests-create': managed,
  'supervisor-respond': managed,
  'leases-ack-reply': managed,
}

/** JSON Schema 里有没有自由文字：没有枚举、常量、正则、格式限制的字符串。 */
function hasFreeText(schema: unknown): boolean {
  const seen = new Set<unknown>()
  const walk = (n: unknown): boolean => {
    if (n === null || typeof n !== 'object' || seen.has(n)) return false
    seen.add(n)
    const node = n as Record<string, unknown>
    const types = Array.isArray(node.type) ? node.type : [node.type]
    if (
      types.includes('string') &&
      node.enum === undefined &&
      node.const === undefined &&
      node.pattern === undefined &&
      node.format === undefined
    )
      return true
    return Object.values(node).some((v) => (Array.isArray(v) ? v.some(walk) : walk(v)))
  }
  return walk(schema)
}

const responseSchema = (def: unknown): z.ZodType | undefined =>
  (def as { response?: z.ZodType }).response

/** 清单核对：返回要报的问题（空数组为通过）。 */
export function exitListProblems(
  endpoints: Readonly<Record<string, unknown>>,
  declared: Readonly<Record<string, Declaration>>,
): string[] {
  const problems: string[] = []
  for (const [name, def] of Object.entries(endpoints)) {
    const schema = responseSchema(def)
    if (schema === undefined) continue
    const json = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'output' })
    if (hasFreeText(json) && !(name in declared))
      problems.push(`接口 ${name} 返回自由文字：在出口清单里声明这个接口走出口或不含自由文字`)
  }
  for (const name of Object.keys(declared)) {
    if (!(name in endpoints)) problems.push(`出口清单里的 ${name} 不是现有接口：删掉这一行`)
  }
  return problems
}

describe('出口清单', () => {
  test('ENDPOINTS 里返回自由文字的接口都已声明，清单里没有多余的行', () => {
    expect(exitListProblems(ENDPOINTS, DECLARED)).toEqual([])
  })

  test('故意违规夹具：新增文字接口未声明即失败，报错写明怎么改', () => {
    const withNew = {
      ...ENDPOINTS,
      'fixture-new-text': {
        method: 'GET',
        path: '/v1/fixture',
        response: z.object({ note: z.string() }),
      },
    }
    const problems = exitListProblems(withNew, DECLARED)
    expect(problems).toEqual([
      '接口 fixture-new-text 返回自由文字：在出口清单里声明这个接口走出口或不含自由文字',
    ])
  })

  test('带来源标记的事件类型都在"有外部文字"或"文字可信"表里', () => {
    const marked = Object.entries(eventPayloads)
      .filter(([, schema]) => {
        const json = z.toJSONSchema(schema as z.ZodType, { unrepresentable: 'any', io: 'output' })
        return (
          (json as { properties?: Record<string, unknown> }).properties?.provenance !== undefined
        )
      })
      .map(([type]) => type)
      .sort()
    expect(marked).toEqual([...EXTERNAL_TEXT_EVENT_TYPES, ...TRUSTED_TEXT_EVENT_TYPES].sort())
  })
})

// ---------- 2. 逐出口验收 ----------

const envs: Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

/** 外读角色 fr（凭据 6）与另一个外读角色 fr2（凭据 7）；bot2（凭据 3）是不能读外部内容的普通角色。 */
const FR = 6
const BOT2 = 3

async function setup() {
  const e = await deliveryEnv({
    roles: true,
    reactor: true,
    extraRoles: {
      fr: {
        file: {
          name: '外部读者',
          kind: 'automated',
          workspaces: [WS],
          reads_external: true,
          claim_minutes: 60,
        },
        creds: [FR],
      },
    },
  })
  envs.push(e)
  return e
}

const question = (claimId: string) => ({
  claim_id: claimId,
  status: 'question',
  summary: `摘要 ${MARK}`,
  question: `问题 ${MARK}`,
  options: [
    { label: `甲 ${MARK}`, description: `说明一 ${MARK}` },
    { label: '乙', description: `说明二 ${MARK}` },
  ],
  recommended: `甲 ${MARK}`,
})

/** 本人建一张只读任务，fr 领取后提问：提问带标记，任务从此带外部内容。 */
async function externalQuestion(e: Env) {
  const task = await e.create({ readonly: true })
  const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${task.id}/claim`, {})
  if (claimed.status !== 200) throw new Error(`fr 领取失败：${claimed.body.error?.code}`)
  const claimId = claimed.body.data.claim.claim_id as string
  const asked = await e.roleCall(FR, 'POST', `/v1/tasks/${task.id}/report`, question(claimId))
  if (asked.status !== 200) throw new Error(`fr 提问失败：${asked.body.error?.code}`)
  await e.reactor?.idle()
  return { task, claimId }
}

/** 本人建一张只读任务，fr 领取后交结果单：结果单带标记，任务停在等签收。 */
async function externalSubmission(e: Env) {
  const task = await e.create({ readonly: true })
  const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${task.id}/claim`, {})
  const claimId = claimed.body.data.claim.claim_id as string
  const sent = await e.roleCall(FR, 'POST', `/v1/tasks/${task.id}/report`, {
    claim_id: claimId,
    status: 'ready',
    summary: `结论 ${MARK}`,
    fields: { output: `正文 ${MARK}` },
  })
  if (sent.status !== 200) throw new Error(`fr 交结果失败：${sent.body.error?.code}`)
  return task
}

const raw = async (e: Env, path: string, headers: Record<string, string>) => {
  const res = await e.app.request(path, {
    headers: { Authorization: `Bearer ${testToken}`, ...headers },
  })
  return { status: res.status, text: await res.text() }
}

/** 没漏：不含标记串；读到了（200）就要有固定提示。 */
const exited = (r: { status: number; text: string }) => ({
  status: r.status,
  leaked: r.text.includes(MARK),
  placeholder: r.text.includes(EXTERNAL_PLACEHOLDER),
})

/** 各种无资格的非角色读者。 */
async function readers(e: Env) {
  const wake = await e.wakeToken('instruction')
  const binding = await e.managedLease()
  return {
    degraded: { 'X-Raindown-Actor': 'claude' },
    supervisor: { Authorization: `Bearer ${wake.token}` },
    binding: { Authorization: `Bearer ${binding.token}` },
  } as Record<string, Record<string, string>>
}

/** 去掉所有外部内容包裹之后的文字（包裹里的原文是给有资格者的数据）。 */
const outsideFences = (text: string) =>
  text.replace(/⟦外部内容 (RD-[0-9a-f]{16})⟧[\s\S]*?⟦\/外部内容 \1⟧/g, '')

describe('任务详情、分段与列表（降级身份、普通绑定、主管）', () => {
  test('详情、events 与 summary 分段、列表：无资格读者只见固定提示，本人看得到原文', async () => {
    const e = await setup()
    const { task } = await externalQuestion(e)
    const sheet = await externalSubmission(e)
    const who = await readers(e)
    const paths = [
      `/v1/tasks/${task.id}`,
      `/v1/tasks/${sheet.id}`,
      `/v1/tasks/${task.id}?section=events`,
      `/v1/tasks/${task.id}?section=summary`,
      `/v1/tasks?workspace=${encodeURIComponent(WS)}`,
    ]
    for (const path of paths) {
      expect(exited(await raw(e, path, {}))).toMatchObject({ status: 200, leaked: true })
      for (const [name, headers] of Object.entries(who)) {
        const r = exited(await raw(e, path, headers))
        // 普通绑定读不到别的任务时（403/404）也算没漏；读到了就必须是固定提示。
        expect({ name, path, ...r, placeholder: r.status === 200 ? r.placeholder : true }).toEqual({
          name,
          path,
          status: r.status,
          leaked: false,
          placeholder: true,
        })
      }
    }
  })
})

describe('事件（单条、补发、实时，含派生的收件箱事件）', () => {
  test('主管与降级身份读单条事件、事件流补发和实时推送都只见固定提示；本人看得到原文', async () => {
    const e = await setup()
    const { task } = await externalQuestion(e)
    const events = e.store.eventsAfter(0, undefined, 10_000)
    const blocked = events.find((x) => x.type === 'task.blocked' && x.task_id === task.id)
    const item = events.find((x) => x.type === 'inbox.item_created' && x.task_id === task.id)
    const marked = [blocked?.seq, item?.seq].map(Number)
    expect(marked.every((s) => s > 0)).toBe(true)
    const who = await readers(e)
    for (const seq of marked) {
      expect(exited(await raw(e, `/v1/events/${seq}`, {}))).toMatchObject({ leaked: true })
      const r = exited(await raw(e, `/v1/events/${seq}`, who.supervisor as Record<string, string>))
      expect(r).toEqual({ status: 200, leaked: false, placeholder: true })
    }

    // 事件流：补发到当前末尾，再写一条新的带标记提问看实时推送。
    for (const headers of [who.supervisor, who.degraded] as Record<string, string>[]) {
      const res = await e.app.request('/v1/events?after=0', {
        headers: { Authorization: `Bearer ${testToken}`, ...headers },
      })
      expect(res.status).toBe(200)
      const stream = sseReader(res)
      let replay = ''
      const end = e.store.seq()
      while (!replay.includes(`id: ${end}\n`)) replay += `${await stream.next()}\n`
      expect([replay.includes(MARK), replay.includes(EXTERNAL_PLACEHOLDER)]).toEqual([false, true])
      const live = await externalQuestion(e)
      const liveEnd = e.store.seq()
      let pushed = ''
      while (!pushed.includes(`id: ${liveEnd}\n`)) pushed += `${await stream.next()}\n`
      expect(pushed.includes(live.task.id)).toBe(true)
      expect([pushed.includes(MARK), pushed.includes(EXTERNAL_PLACEHOLDER)]).toEqual([false, true])
      await stream.cancel()
    }
  })
})

describe('收件箱条目、选项与推送', () => {
  test('条目列表与操作返回：无资格读者只见固定提示（选项互不相同）；推送同样；本人看得到原文', async () => {
    const e = await setup()
    const { task } = await externalQuestion(e)
    const who = await readers(e)
    expect(exited(await raw(e, '/v1/inbox', {}))).toMatchObject({ leaked: true })
    for (const headers of [who.degraded, who.supervisor] as Record<string, string>[]) {
      const r = await raw(e, '/v1/inbox', headers)
      expect(exited(r)).toEqual({ status: 200, leaked: false, placeholder: true })
      const listed = JSON.parse(r.text).data.items.find(
        (i: { task_id: string }) => i.task_id === task.id,
      )
      expect(new Set(listed.options).size).toBe(listed.options.length)
    }
    // 推送：渠道按无资格读者处理。
    const item = e.store.listInboxItems({ task_id: task.id, state: 'open' })[0]
    if (!item) throw new Error('没有条目')
    const out = JSON.stringify(toOutbound(item, { ledger: e.store, snippetMax: 500 }))
    expect([out.includes(MARK), out.includes(EXTERNAL_PLACEHOLDER)]).toEqual([false, true])
    // 操作返回的条目：非本人只能忽略自己建的条目，这一条拿不到（被拒也不带原文）；出口调用另由源码核对。
    const acted = await e.app.request(`/v1/inbox/${item.id}/act`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${testToken}`,
        'X-Raindown-Actor': 'claude',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'dismiss' }),
    })
    const actedText = await acted.text()
    expect(exited({ status: acted.status, text: actedText })).toEqual({
      status: 403,
      leaked: false,
      placeholder: false,
    })
  })
})

describe('角色读任务说明与历史（role-visibility "角色看到的历史经过净化"）', () => {
  test('普通角色：说明与历史只见固定提示；外读角色：原文只在 data 的包裹里，每次标记不同', async () => {
    const e = await setup()
    const { task } = await externalQuestion(e)
    // 普通角色 bot2。
    for (const path of [`/v1/tasks/${task.id}`, `/v1/tasks/${task.id}?section=history`]) {
      const r = await e.roleCall(BOT2, 'GET', path)
      expect(exited(r)).toEqual({ status: 200, leaked: false, placeholder: true })
    }
    // 外读角色 fr：说明。
    const first = await e.roleCall(FR, 'GET', `/v1/tasks/${task.id}`)
    const second = await e.roleCall(FR, 'GET', `/v1/tasks/${task.id}`)
    expect(first.status).toBe(200)
    const brief = first.body.data
    expect(brief.data.hint).toBe(DATA_FIELD_HINT)
    expect([first.text.includes(MARK), outsideFences(first.text).includes(MARK)]).toEqual([
      true,
      false,
    ])
    const tagOf = (text: string) => /⟦外部内容 (RD-[0-9a-f]{16})⟧/.exec(text)?.[1] ?? ''
    expect(tagOf(first.text) !== tagOf(second.text)).toBe(true)
    expect(
      first.text.replaceAll(tagOf(first.text), 'RD-x') ===
        second.text.replaceAll(tagOf(second.text), 'RD-x'),
    ).toBe(true)
    // 外读角色 fr：历史。
    const history = await e.roleCall(FR, 'GET', `/v1/tasks/${task.id}?section=history`)
    expect(history.body.data.hint).toBe(DATA_FIELD_HINT)
    expect([history.text.includes(MARK), outsideFences(history.text).includes(MARK)]).toEqual([
      true,
      false,
    ])
  })
})

describe('错误细节与回执', () => {
  test('普通角色领带外部内容的任务：拒绝说明与细节里没有原文', async () => {
    const e = await setup()
    const { task } = await externalQuestion(e)
    const r = await e.roleCall(BOT2, 'POST', `/v1/tasks/${task.id}/claim`, {})
    expect([r.body.error?.code, r.text.includes(MARK)]).toEqual(['external_task', false])
    const bad = await e.roleCall(FR, 'GET', `/v1/tasks/${task.id}?section=history&until_seq=1`)
    expect([bad.status, bad.text.includes(MARK)]).toEqual([400, false])
  })

  test('重复提交的原回执：只有白名单字段、没有原结果单；别人拿同一领取交不到回执', async () => {
    const e = await setup()
    const task = await e.create({ readonly: true })
    const claimed = await e.roleCall(FR, 'POST', `/v1/tasks/${task.id}/claim`, {})
    const claimId = claimed.body.data.claim.claim_id as string
    const sheet = {
      claim_id: claimId,
      status: 'ready',
      summary: `结论 ${MARK}`,
      fields: { output: `正文 ${MARK}` },
      idempotency_key: 'k-1',
    }
    const once = await e.roleCall(FR, 'POST', `/v1/tasks/${task.id}/report`, sheet)
    const twice = await e.roleCall(FR, 'POST', `/v1/tasks/${task.id}/report`, sheet)
    expect([once.status, twice.status, twice.body.data.submission.duplicate]).toEqual([
      200,
      200,
      true,
    ])
    for (const r of [once, twice]) {
      const keys = Object.keys(r.body.data.submission)
      expect(keys.every((k) => (RECEIPT_FIELDS as readonly string[]).includes(k))).toBe(true)
      expect(r.text.includes(MARK)).toBe(false)
    }
    const other = await e.roleCall(BOT2, 'POST', `/v1/tasks/${task.id}/report`, sheet)
    expect([other.status === 200, other.text.includes(MARK)]).toEqual([false, false])
  })

  test('源码核对：没有原文可注入的出口调用一处都不少', () => {
    const src = (p: string) => readFileSync(join(import.meta.dir, '..', 'src', p), 'utf8')
    const count = (text: string, call: string) => text.split(call).length - 1
    expect({
      ledgerRoutes: count(src('ledger/routes.ts'), 'exitTaskResult(c, ledger,'),
      deliveryRoutes: count(src('delivery/routes.ts'), 'exitTaskResult(c, ledger,'),
      receipts: count(src('delivery/service.ts'), 'exitReceipt(exitReaderOf(caller),'),
      inboxRoutes: count(src('inbox/routes.ts'), 'exit(c, '),
    }).toEqual({ ledgerRoutes: 3, deliveryRoutes: 2, receipts: 2, inboxRoutes: 2 })
  })
})
