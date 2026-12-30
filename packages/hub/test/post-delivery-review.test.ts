import { afterEach, describe, expect, test } from 'bun:test'
import { builtinDeliverable, openDatabase, raindownPaths } from '@raindown/core'
import { stringify } from 'yaml'
import type { ReviewTrigger } from '../src/automation/review.ts'
import { askedSeq } from './asked-seq.ts'
import { specPage } from './brain-pages.ts'
import { cliShow, signOffWordingProblems } from './no-sign-off-wording.ts'
import { cleanRoots, roleSecret, writePrincipal } from './roles-fixtures.ts'
import { tidyHtml } from './tidy-html.ts'
import { boardItem, unescapeHtml } from './ui-fixtures.ts'
import {
  type Json,
  startReceiver,
  startWakeHub,
  type WakeHub,
  type WakeReceiver,
  type WakeRoleSpec,
  WS,
} from './wake-hub-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 交付后自动审查（add-observations-and-triage 第 7 节；post-delivery-review 全部场景，delivery-tasks
 * "审查任务不停在等你签收""审查自动结束后网络重交"）。全部经真实中枢：真实接口建单、领取、交结果，
 * 审查由提交后的延后订阅触发；测试注入延后函数来摆出"判定还没执行就停机""两个回调倒序"。
 *
 * 断言只比较状态码、错误码、事件类型、计数和编号；页面先算成布尔值再比较。
 */

const roots: string[] = []
const hubs: WakeHub[] = []
const receivers: WakeReceiver[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop()
  for (const r of receivers.splice(0)) r.stop()
  cleanRoots(roots)
})

/** 一组"说明 → 是否成立"，失败时只看到哪几条不成立。 */
const checks = (list: Record<string, boolean>) =>
  expect(
    Object.entries(list)
      .filter(([, v]) => !v)
      .map(([k]) => k),
  ).toEqual([])

const AA = 1
const REVIEWER = 2
const R2 = 3
const BB = 4

const reviewRule = (over: Record<string, unknown> = {}) => ({
  id: 'audit',
  when: { on: 'delivered' },
  if: { check: 'deliverable_is', names: ['general'] },
  // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
  then: { open: 'review', goal: '看一下 {task} 交的结果单' },
  ...over,
})

/** 像手改文件一样给角色写上规则（下一次判定即生效）。 */
function setRules(h: WakeHub, spec: WakeRoleSpec, rules: unknown[]) {
  writePrincipal(h.home, spec.id, {
    name: `角色 ${spec.id}`,
    kind: 'automated',
    workspaces: [WS],
    can: spec.can ?? [],
    ...(spec.wake ? { wake: spec.wake } : {}),
    ...(spec.reads_external ? { reads_external: true } : {}),
    ...(rules.length > 0 ? { automation: rules } : {}),
  })
}

interface Env {
  h: WakeHub
  /** 延后的审查判定：`hold` 为真时排着不执行。 */
  held: (() => void)[]
  setHold(on: boolean): void
  /** 等已排上的判定执行完。 */
  idle(): Promise<void>
  create(o?: Record<string, unknown>): Promise<string>
  claim(id: string, n: number): Promise<{ status: number; body: Json }>
  report(
    id: string,
    n: number,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: Json }>
  /** 领取并交一份 general 结果单，返回结果单编号。 */
  deliver(id: string, n: number, summary?: string): Promise<string>
  events(): Promise<Awaited<ReturnType<WakeHub['events']>>>
  /** 某张任务的审查任务（按建单先后）。 */
  reviewsOf(task: string): Promise<{ id: string; payload: Json }[]>
  user(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }>
}

const SPECS: Record<string, WakeRoleSpec> = {
  aa: { id: 'aa', n: AA },
  reviewer: { id: 'reviewer', n: REVIEWER },
  r2: { id: 'r2', n: R2 },
  bb: { id: 'bb', n: BB },
}

async function start(roles: WakeRoleSpec[] = Object.values(SPECS)): Promise<Env> {
  const held: (() => void)[] = []
  let hold = false
  let trigger: ReviewTrigger | undefined
  const h = await startWakeHub(roots, roles, {
    review: {
      defer: (fn) => {
        if (hold) held.push(fn)
        else setTimeout(fn, 0)
      },
      onReady: (s) => {
        trigger = s.trigger
      },
    },
  })
  hubs.push(h)
  const env: Env = {
    h,
    held,
    setHold: (on) => {
      hold = on
    },
    idle: async () => {
      await Bun.sleep(0)
      await trigger?.idle()
    },
    async create(o = {}) {
      const r = await h.call('POST', '/v1/delivery-tasks', h.userToken, {
        goal: '整理周报',
        workspace: WS,
        owner_sign_off: true,
        ...o,
      })
      if (r.status !== 200 && r.status !== 201) throw new Error(`建任务 ${r.status}`)
      return r.body.data.task.id as string
    },
    claim: (id, n) => h.call('POST', `/v1/tasks/${id}/claim`, roleSecret(n), {}),
    report: (id, n, body) => h.call('POST', `/v1/tasks/${id}/report`, roleSecret(n), body),
    async deliver(id, n, summary = '整理好了') {
      const c = await env.claim(id, n)
      if (c.status !== 200) throw new Error(`领取 ${c.status} ${c.body?.error?.code}`)
      const r = await env.report(id, n, {
        claim_id: c.body.data.claim.claim_id,
        status: 'ready',
        summary,
        fields: { output: '见共享文档第三节' },
      })
      if (r.status !== 200) throw new Error(`交结果 ${r.status} ${r.body?.error?.code}`)
      return r.body.data.submission.submission_id as string
    },
    events: () => h.events(),
    async reviewsOf(task) {
      return (await h.events())
        .filter((e) => e.type === 'task.created' && e.payload.review_of?.task === task)
        .map((e) => ({ id: e.task_id as string, payload: e.payload }))
    },
    user: (method, path, body) => h.call(method, path, h.userToken, body),
  }
  setRules(h, SPECS.reviewer as WakeRoleSpec, [reviewRule()])
  return env
}

/** 审查任务的结果单（init 写的 review 约定：结论与意见）。 */
const reviewSheet = (claim: string, over: Record<string, unknown> = {}) => ({
  claim_id: claim,
  status: 'ready',
  summary: '看过了',
  fields: { conclusion: '没发现问题', comments: '看了第三节' },
  ...over,
})

const taskOf = async (env: Env, id: string) =>
  (await env.user('GET', `/v1/tasks/${id}`)).body.data.task as Json

describe('什么样的交付会触发审查', () => {
  test('角色交了结果单：开出一张指给 reviewer 的只读审查任务，上下文指向原任务，带审查对象', async () => {
    const env = await start()
    const t = await env.create()
    const before = (await env.events()).filter((e) => e.type === 'task.created').length
    const s = await env.deliver(t, AA)
    await env.idle()
    const events = await env.events()
    const created = events.filter((e) => e.type === 'task.created').slice(before)
    expect(created.length).toBe(1)
    const r = created[0] as (typeof created)[0]
    checks({
      写入者是中枢: r.actor === 'hub',
      指给规则主人: r.payload.contract.assignee === 'reviewer',
      只读: r.payload.readonly === true,
      审查标记: r.payload.automation?.open === 'review' && r.payload.automation?.rule === 'audit',
      审查对象: r.payload.review_of?.task === t && r.payload.review_of?.submission_id === s,
      上下文指向原任务: r.payload.contract.context?.[0] === `task:${t}`,
      写明审查对象: r.payload.contract.context?.[1] === `审查对象：任务 ${t} 的这份结果单 ${s}`,
      约定是审查: r.payload.deliverable?.name === 'review',
      目标填好占位: r.payload.contract.goal === `看一下 ${t} 交的结果单`,
      不带外部标记: r.payload.provenance === undefined,
    })
    const fired = events.filter((e) => e.type === 'automation.fired')
    expect(
      fired.map((e) => [
        e.payload.trigger,
        e.payload.outcome,
        e.payload.task,
        e.payload.target.task,
        e.payload.target.submission_id,
      ]),
    ).toEqual([['delivered', 'opened', r.task_id, t, s]])
    // reviewer 领了之后，任务说明里看得到审查对象。
    const c = await env.claim(r.task_id as string, REVIEWER)
    expect(c.status).toBe(200)
    const brief = JSON.stringify(c.body.data.brief)
    expect(brief.includes(`审查对象：任务 ${t} 的这份结果单`)).toBe(true)
  })

  test('本人交的、规则主人交的都不开审查；正向对照：aa 交的开一张', async () => {
    const env = await start()
    // 本人领取并交结果单。
    const mine = await env.create()
    const c = await env.user('POST', `/v1/tasks/${mine}/claim`, {})
    expect(c.status).toBe(200)
    const r = await env.user('POST', `/v1/tasks/${mine}/report`, {
      claim_id: c.body.data.claim.claim_id,
      status: 'ready',
      summary: '我自己做完了',
      fields: { output: '见第三节' },
    })
    expect(r.status).toBe(200)
    // 规则主人自己领取并交结果单。
    const own = await env.create()
    await env.deliver(own, REVIEWER)
    await env.idle()
    expect((await env.reviewsOf(mine)).length).toBe(0)
    expect((await env.reviewsOf(own)).length).toBe(0)
    expect((await env.events()).filter((e) => e.type === 'automation.fired').length).toBe(0)
    // 正向对照：同样的规则，aa 交的开一张。
    const t = await env.create()
    await env.deliver(t, AA)
    await env.idle()
    expect((await env.reviewsOf(t)).length).toBe(1)
  })

  test('停机时没来得及审：不补开；之后 aa 重交照常开审查', async () => {
    const env = await start()
    const t = await env.create()
    env.setHold(true)
    const s1 = await env.deliver(t, AA)
    expect(env.held.length).toBe(1)
    await env.h.hub.stop()
    env.setHold(false)
    await env.h.restart()
    // 停机前排上的那次即使之后被调起，也不再执行（订阅已停）。
    expect(
      (await (await browser(env.h))(`/ui/tasks/${t}`)).text.includes('这份结果单没有审查记录'),
    ).toBe(true)
    // 没有规则管这种约定时，不为它多出一节（上面是正向对照）。
    const reviewer = SPECS.reviewer as WakeRoleSpec
    setRules(env.h, reviewer, [reviewRule({ if: { check: 'deliverable_is', names: ['another'] } })])
    expect((await (await browser(env.h))(`/ui/tasks/${t}`)).text.includes('没有审查记录')).toBe(
      false,
    )
    setRules(env.h, reviewer, [reviewRule()])
    for (const fn of env.held.splice(0)) fn()
    await env.idle()
    expect((await env.reviewsOf(t)).length).toBe(0)
    expect((await env.events()).some((e) => e.type === 'automation.fired')).toBe(false)
    // 退回后 aa 重交：照常开审查，审的是新的那份。
    const back = await env.user('POST', `/v1/tasks/${t}/return`, {
      submission_id: s1,
      reason: '再补一段',
    })
    expect(back.status).toBe(200)
    const claim = (await taskOf(env, t)).claim.claim_id as string
    const again = await env.report(t, AA, {
      claim_id: claim,
      status: 'ready',
      summary: '补好了',
      fields: { output: '见第四节' },
    })
    expect(again.status).toBe(200)
    await env.idle()
    const reviews = await env.reviewsOf(t)
    expect(reviews.map((r) => r.payload.review_of.submission_id)).toEqual([
      again.body.data.submission.submission_id,
    ])
  }, 30_000)
})

/** aa 交一份结果单、等判定开出审查任务；返回原任务、结果单与审查任务。 */
async function reviewed(env: Env, o: Record<string, unknown> = {}) {
  const t = await env.create(o)
  const s = await env.deliver(t, AA)
  await env.idle()
  const reviews = await env.reviewsOf(t)
  const r = reviews.find((x) => x.payload.automation.role === 'reviewer')
  if (!r) throw new Error('没有开出审查任务')
  return { t, s, r: r.id }
}

/** 和自带的审查约定要求一样的一页做法。 */
const reviewPage = (env: Env) =>
  specPage(
    { home: env.h.home, workspace: WS },
    'review',
    stringify(builtinDeliverable('review').spec),
  )

describe('审查任务交了就结束', () => {
  test('交了就结束：同一批写结果单、检查、自动结束；done、没有签收；收件箱不变；网络重交返回原回执、账本不变', async () => {
    const env = await start()
    const { t, r } = await reviewed(env)
    const c = await env.claim(r, REVIEWER)
    expect(c.status).toBe(200)
    const claim = c.body.data.claim.claim_id as string
    const inboxBefore = (await env.events()).filter((e) => e.type === 'inbox.item_created').length
    const sent = await env.report(r, REVIEWER, reviewSheet(claim, { idempotency_key: 'net-1' }))
    expect(sent.status).toBe(200)
    expect(sent.body.data.submission.duplicate).toBe(false)
    const events = await env.events()
    const mine = events.filter((e) => e.task_id === r)
    const tail = mine.slice(-3)
    checks({
      同一批三条: tail.map((e) => e.type).join() === 'task.submitted,task.checked,task.auto_closed',
      连号: tail.every((e, i) => i === 0 || e.seq === (tail[i - 1]?.seq ?? 0) + 1),
      中枢写自动结束: tail[2]?.actor === 'hub' && tail[2]?.payload.reason === 'review_submitted',
      没有签收: !mine.some((e) => e.type === 'task.accepted'),
    })
    const task = await taskOf(env, r)
    expect(task.status).toBe('done')
    const shown = (await env.user('GET', `/v1/tasks/${r}`)).body.data
    const sub = shown.delivery.submissions.at(-1)
    const lastClaim = shown.delivery.claims.at(-1)
    checks({
      结果单自动结束: sub.state === 'auto_closed',
      没有签收人: sub.decision === null,
      领取自动结束: lastClaim.end_reason === 'auto_closed',
    })
    // 看板"等你"和收件箱都不多：没有新条目。
    await Bun.sleep(50)
    expect((await env.events()).filter((e) => e.type === 'inbox.item_created').length).toBe(
      inboxBefore,
    )
    // 原任务不受影响：仍在等你签收。
    expect((await taskOf(env, t)).status).toBe('verifying')
    // 网络重交：同一个幂等键、同一份内容，返回原回执，账本不新增事件。
    const seq = (await env.events()).length
    const again = await env.report(r, REVIEWER, reviewSheet(claim, { idempotency_key: 'net-1' }))
    expect([again.status, again.body.data.submission.duplicate]).toEqual([200, true])
    expect(again.body.data.submission.submission_id).toBe(sent.body.data.submission.submission_id)
    expect((await env.events()).length).toBe(seq)
  })

  test('审查任务提问：进入卡住、收件箱有等你回答的条目；回答后交结果单自动结束，条目关闭', async () => {
    const env = await start()
    const { r } = await reviewed(env)
    const c = await env.claim(r, REVIEWER)
    const claim = c.body.data.claim.claim_id as string
    const q = await env.report(r, REVIEWER, {
      claim_id: claim,
      status: 'question',
      summary: '要看哪一节？',
      question: '要看哪一节？',
      options: [
        { label: '第三节', description: '只看改动' },
        { label: '全部', description: '从头看' },
      ],
      recommended: '第三节',
    })
    expect(q.status).toBe(200)
    expect((await taskOf(env, r)).status).toBe('blocked')
    await Bun.sleep(100)
    const opened = (await env.events()).filter(
      (e) => e.type === 'inbox.item_created' && e.task_id === r,
    )
    expect(opened.length).toBe(1)
    const item = opened[0]?.payload.item_id as string
    const reply = await env.user('POST', `/v1/tasks/${r}/reply`, {
      block_seq: askedSeq((await env.events()).filter((e) => e.task_id === r)),
      text: '第三节',
    })
    expect(reply.status).toBe(200)
    expect((await taskOf(env, r)).status).toBe('running')
    const sent = await env.report(r, REVIEWER, reviewSheet(claim))
    expect(sent.status).toBe(200)
    expect((await taskOf(env, r)).status).toBe('done')
    await Bun.sleep(100)
    const closed = (await env.events()).filter(
      (e) => e.type === 'inbox.item_closed' && e.payload.item_id === item,
    )
    expect(closed.length).toBe(1)
  })

  test('分诊任务、产出也叫 review 的普通任务都不自动结束：停在等你签收', async () => {
    const env = await start()
    // 只是产出也叫 review 的普通任务（不是自动化开的）。
    reviewPage(env)
    const plain = await env.create({ playbook: 'review', assignee: 'aa' })
    const c = await env.claim(plain, AA)
    await env.h.call('POST', '/v1/kb/get', roleSecret(AA), { id: 'skills/review', task: plain })
    const sent = await env.report(plain, AA, reviewSheet(c.body.data.claim.claim_id))
    expect(sent.status).toBe(200)
    expect((await taskOf(env, plain)).status).toBe('verifying')
    // 分诊任务：真实收数据口开出，triage-bot 交了字段齐全的结果单。
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { raindownPaths } = await import('@raindown/core')
    mkdirSync(join(raindownPaths(env.h.home).config, 'sources'), { recursive: true })
    writeFileSync(
      join(raindownPaths(env.h.home).config, 'sources', 'site.yaml'),
      stringify({ name: 'site', workspace: WS, origin: 'internal', writers: [] }),
    )
    setRules(env.h, SPECS.r2 as WakeRoleSpec, [
      {
        id: 'site-down',
        when: { on: 'data', source: 'site' },
        if: { check: 'consecutive_failures', n: 1 },
        // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
        then: { open: 'triage', goal: '看一下 {source}' },
      },
    ])
    // reviewer 的审查规则名单也含 triage：分诊任务的结果单照样不开审查（一跳）。
    setRules(env.h, SPECS.reviewer as WakeRoleSpec, [
      reviewRule({ if: { check: 'deliverable_is', names: ['general', 'triage', 'review'] } }),
    ])
    const put = await env.user('POST', '/v1/data/site', { samples: [{ status: 'fail' }] })
    expect(put.status).toBe(200)
    const triage = (await env.events()).find(
      (e) => e.type === 'task.created' && e.payload.automation?.open === 'triage',
    )?.task_id as string
    expect(typeof triage).toBe('string')
    const tc = await env.claim(triage, R2)
    expect(tc.status).toBe(200)
    const ts = await env.report(triage, R2, {
      claim_id: tc.body.data.claim.claim_id,
      status: 'ready',
      summary: '查过了',
      fields: {
        what_happened: '连不上',
        impact: '首页打不开',
        likely_cause: '证书过期',
        suggested_fix: '换证书',
      },
    })
    expect(ts.status).toBe(200)
    await env.idle()
    expect((await taskOf(env, triage)).status).toBe('verifying')
    expect((await env.reviewsOf(triage)).length).toBe(0)
  })
})

describe('审查意见不是验收，也不是合并的批准', () => {
  test('审查说可以：原任务的事件序列在审查自动结束前后逐条相同，没有签收、退回或批准；正向对照：本人签收后出现 task.accepted', async () => {
    const env = await start()
    const { t, s, r } = await reviewed(env)
    const ofT = async () =>
      JSON.stringify(
        (await env.events()).filter((e) => e.task_id === t).map((e) => [e.seq, e.type]),
      )
    const decisions = async () =>
      (await env.events()).filter(
        (e) =>
          e.type === 'merge_request.approved' ||
          e.type === 'task.accepted' ||
          e.type === 'task.returned',
      ).length
    const before = await ofT()
    expect(before.includes('task.submitted')).toBe(true)
    const c = await env.claim(r, REVIEWER)
    const sent = await env.report(r, REVIEWER, reviewSheet(c.body.data.claim.claim_id))
    expect(sent.status).toBe(200)
    await env.idle()
    await Bun.sleep(100)
    expect((await taskOf(env, r)).status).toBe('done')
    expect(await ofT()).toBe(before)
    expect(await decisions()).toBe(0)
    expect((await taskOf(env, t)).status).toBe('verifying')
    // 正向对照：本人签收原任务。
    const ok = await env.user('POST', `/v1/tasks/${t}/accept`, { submission_id: s })
    expect(ok.status).toBe(200)
    expect(
      (await env.events()).filter((e) => e.type === 'task.accepted' && e.task_id === t).length,
    ).toBe(1)
  })

  test('不等审查就签收：审查还没人领时签收成功，审查任务仍待领', async () => {
    const env = await start()
    const { t, s, r } = await reviewed(env)
    const ok = await env.user('POST', `/v1/tasks/${t}/accept`, { submission_id: s })
    expect(ok.status).toBe(200)
    expect((await taskOf(env, t)).status).toBe('done')
    expect((await taskOf(env, r)).status).toBe('queued')
  })
})

describe('一张审查只审一份结果单', () => {
  test('审查任务不会再触发审查：r2 的名单含 review、general，reviewer 交了审查结果单后不开任何新任务', async () => {
    const env = await start()
    setRules(env.h, SPECS.r2 as WakeRoleSpec, [
      reviewRule({ id: 'second', if: { check: 'deliverable_is', names: ['review', 'general'] } }),
    ])
    const { t, r } = await reviewed(env)
    // 正向对照：r2 的规则是活的——aa 交的那份它也开了一张。
    const all = await env.reviewsOf(t)
    expect(all.map((x) => x.payload.automation.role).sort()).toEqual(['r2', 'reviewer'])
    const created = async () => (await env.events()).filter((e) => e.type === 'task.created').length
    const before = await created()
    const c = await env.claim(r, REVIEWER)
    const sent = await env.report(r, REVIEWER, reviewSheet(c.body.data.claim.claim_id))
    expect(sent.status).toBe(200)
    await env.idle()
    expect(await created()).toBe(before)
    expect((await env.reviewsOf(r)).length).toBe(0)
  })

  test('退回后重交：同一个事务里旧审查被取代（领取、结果单、提醒一并结束），订阅再开新审查；旧持有人再交 409 claim_inactive，账本不变', async () => {
    const rx = startReceiver()
    receivers.push(rx)
    const env = await start()
    const reviewerSpec = { ...SPECS.reviewer, wake: { url: rx.url('reviewer') } } as WakeRoleSpec
    setRules(env.h, reviewerSpec, [reviewRule()])
    const { t, s, r } = await reviewed(env)
    const c = await env.claim(r, REVIEWER)
    const claim = c.body.data.claim.claim_id as string
    // 提问：让审查任务上有一条开着的提醒（收件箱条目）。
    expect(
      (
        await env.report(r, REVIEWER, {
          claim_id: claim,
          status: 'blocked',
          summary: '先等一下',
          missing: '原任务的附件',
          tried: '翻了任务说明',
        })
      ).status,
    ).toBe(200)
    await Bun.sleep(100)
    const item = (await env.events()).find(
      (e) => e.type === 'inbox.item_created' && e.task_id === r,
    )?.payload.item_id as string
    expect(typeof item).toBe('string')
    // 暂停订阅：重交之后，延后的审查判定还没执行时就直接读。
    env.setHold(true)
    expect(
      (await env.user('POST', `/v1/tasks/${t}/return`, { submission_id: s, reason: '补一段' }))
        .status,
    ).toBe(200)
    const tClaim = (await taskOf(env, t)).claim.claim_id as string
    // 只阻止关闭提醒。如果是另一个事务，重交就会错误地成功。
    const db = await openDatabase(raindownPaths(env.h.home).ledgerDb)
    try {
      db.exec(`CREATE TRIGGER fail_close BEFORE INSERT ON events WHEN NEW.type='inbox.item_closed'
        BEGIN SELECT RAISE(ABORT, 'fail_close'); END`)
      const failed = await env.report(t, AA, {
        claim_id: tClaim,
        status: 'ready',
        summary: '补好了',
        fields: { output: '见第四节' },
      })
      expect(failed.status).toBeGreaterThanOrEqual(400)
      expect((await taskOf(env, r)).status).toBe('blocked')
      expect((await taskOf(env, t)).status).toBe('running')
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_close')
      db.close()
    }
    const again = await env.report(t, AA, {
      claim_id: tClaim,
      status: 'ready',
      summary: '补好了',
      fields: { output: '见第四节' },
    })
    expect(again.status).toBe(200)
    const s2 = again.body.data.submission.submission_id as string
    const events = await env.events()
    const submitted = events.find(
      (e) => e.type === 'task.submitted' && e.payload.submission_id === s2,
    )
    const closed = events.filter((e) => e.type === 'task.auto_closed')
    const shown = (await env.user('GET', `/v1/tasks/${r}`)).body.data
    checks({
      旧审查已取消: shown.task.status === 'cancelled',
      只取代一张: closed.length === 1,
      取代紧跟新结果单与检查:
        closed[0]?.seq === (submitted?.seq ?? 0) + 2 &&
        closed[0]?.payload.reason === 'superseded' &&
        closed[0]?.payload.by_task === t &&
        closed[0]?.payload.by_submission === s2,
      领取以取代结束: shown.delivery.claims.at(-1).end_reason === 'superseded',
      没有待验收的结果单: shown.delivery.submissions.every((x: Json) => x.state !== 'pending'),
      新审查还没开: (await env.reviewsOf(t)).length === 1,
    })
    // 订阅放行：开出新的审查任务，审的是新的那份。
    env.setHold(false)
    for (const fn of env.held.splice(0)) fn()
    await env.idle()
    const reviews = await env.reviewsOf(t)
    expect(reviews.map((x) => x.payload.review_of.submission_id)).toEqual([s, s2])
    // 提醒一并关闭。
    await Bun.sleep(100)
    const itemClosed = (await env.events()).find(
      (e) => e.type === 'inbox.item_closed' && e.payload.item_id === item,
    )
    expect(itemClosed?.payload.reason).toBe('superseded')
    // 旧持有人再交：409 claim_inactive（superseded），账本不变。
    const seq = (await env.events()).length
    const late = await env.report(r, REVIEWER, reviewSheet(claim))
    expect([late.status, late.body.error.code, late.body.error.details?.reason]).toEqual([
      409,
      'claim_inactive',
      'superseded',
    ])
    expect((await env.events()).length).toBe(seq)
  })

  test('两个提交回调倒序执行：只开最新那份的审查', async () => {
    const env = await start()
    env.setHold(true)
    const t = await env.create()
    const s1 = await env.deliver(t, AA)
    expect(
      (await env.user('POST', `/v1/tasks/${t}/return`, { submission_id: s1, reason: '补' })).status,
    ).toBe(200)
    const claim = (await taskOf(env, t)).claim.claim_id as string
    const again = await env.report(t, AA, {
      claim_id: claim,
      status: 'ready',
      summary: '补好了',
      fields: { output: '见第四节' },
    })
    const s2 = again.body.data.submission.submission_id as string
    expect(env.held.length).toBe(2)
    env.setHold(false)
    for (const fn of env.held.splice(0).reverse()) fn()
    await env.idle()
    const reviews = await env.reviewsOf(t)
    expect(reviews.map((x) => x.payload.review_of.submission_id)).toEqual([s2])
    const fired = (await env.events()).filter((e) => e.type === 'automation.fired')
    expect(fired.map((e) => e.payload.target.submission_id)).toEqual([s2])
  })

  test('规则删了也会取代：删掉 reviewer 的规则后 aa 重交，旧审查在同一个事务里取消，不开新审查；被取代的不再等人来领', async () => {
    const rx = startReceiver()
    receivers.push(rx)
    const env = await start()
    const reviewerSpec = {
      ...SPECS.reviewer,
      wake: { url: rx.url('reviewer'), pickup_minutes: 5 },
    } as WakeRoleSpec
    setRules(env.h, reviewerSpec, [reviewRule()])
    const { t, s, r } = await reviewed(env)
    // 对照：另一张原任务的审查一直没人领。
    const other = await reviewed(env)
    setRules(env.h, reviewerSpec, [])
    expect(
      (await env.user('POST', `/v1/tasks/${t}/return`, { submission_id: s, reason: '补' })).status,
    ).toBe(200)
    const claim = (await taskOf(env, t)).claim.claim_id as string
    const again = await env.report(t, AA, {
      claim_id: claim,
      status: 'ready',
      summary: '补好了',
      fields: { output: '见第四节' },
    })
    expect(again.status).toBe(200)
    expect((await taskOf(env, r)).status).toBe('cancelled')
    await env.idle()
    expect((await env.reviewsOf(t)).length).toBe(1)
    // 过了等人来领的时间：被取代的不再提醒，对照的那张照常记"没人来领"。
    await env.h.clock.advance(10 * 60_000)
    const overdue = (await env.events())
      .filter((e) => e.type === 'task.pickup_overdue')
      .map((e) => e.task_id)
    expect(overdue).toEqual([other.r])
  }, 30_000)

  test('失败的旧审查不能再试：新结果单出现后点重试返回 invalid_transition，仍是失败；正向对照：之前能重试', async () => {
    const env = await start()
    const { t, s, r } = await reviewed(env)
    const fail = async () => {
      const c = await env.claim(r, REVIEWER)
      expect(c.status).toBe(200)
      const f = await env.report(r, REVIEWER, {
        claim_id: c.body.data.claim.claim_id,
        status: 'failed',
        summary: '看不了',
        reason: '打不开',
      })
      expect(f.status).toBe(200)
    }
    await fail()
    // 正向对照：原任务还没重交时，失败的审查能重试。
    expect((await env.user('POST', `/v1/tasks/${r}/retry`, { reason: '再看看' })).status).toBe(200)
    await fail()
    expect((await taskOf(env, r)).status).toBe('failed')
    expect(
      (await env.user('POST', `/v1/tasks/${t}/return`, { submission_id: s, reason: '补' })).status,
    ).toBe(200)
    const claim = (await taskOf(env, t)).claim.claim_id as string
    expect(
      (
        await env.report(t, AA, {
          claim_id: claim,
          status: 'ready',
          summary: '补好了',
          fields: { output: '见第四节' },
        })
      ).status,
    ).toBe(200)
    // 已失败的不被取代（终态），也不能再试。
    expect((await taskOf(env, r)).status).toBe('failed')
    const seq = (await env.events()).length
    const retry = await env.user('POST', `/v1/tasks/${r}/retry`, { reason: '再看看' })
    expect([retry.status, retry.body.error.code]).toEqual([409, 'invalid_transition'])
    expect((await taskOf(env, r)).status).toBe('failed')
    await env.idle()
    // 账本里没有这次重试（新开的审查另算）。
    expect(
      (await env.events()).slice(seq).some((e) => e.type === 'task.requeued' && e.task_id === r),
    ).toBe(false)
  })

  test('交单人来审自己：aa 领、本人改派给 aa、放回后 aa 再领都是 403 review_conflict，账本不变；正向对照：reviewer 领成功', async () => {
    const env = await start()
    const { r } = await reviewed(env)
    const seq = (await env.events()).length
    const self = await env.claim(r, AA)
    expect([self.status, self.body.error.code]).toEqual([403, 'review_conflict'])
    const reassign = await env.user('POST', `/v1/tasks/${r}/handoff`, {
      mode: 'reassign',
      to: 'aa',
      seen_claim_id: null,
    })
    expect([reassign.status, reassign.body.error.code]).toEqual([403, 'review_conflict'])
    expect((await env.events()).length).toBe(seq)
    // reviewer 领了再放回待领：aa 仍领不了。
    const c = await env.claim(r, REVIEWER)
    expect(c.status).toBe(200)
    const release = await env.user('POST', `/v1/tasks/${r}/handoff`, {
      mode: 'release',
      seen_claim_id: c.body.data.claim.claim_id,
      stop_confirmed: true,
    })
    expect(release.status).toBe(200)
    const after = (await env.events()).length
    const again = await env.claim(r, AA)
    expect([again.status, again.body.error.code]).toEqual([403, 'review_conflict'])
    expect((await env.events()).length).toBe(after)
  })
})

describe('谁来审', () => {
  test('原任务带外部内容：不能读外部内容的 reviewer 不开任务，记配置有问题、收件箱一条；能读外部内容的 rx 开出带标记的审查', async () => {
    const env = await start([
      ...Object.values(SPECS),
      { id: 'fr', n: 5, reads_external: true },
      { id: 'rx', n: 6, reads_external: true },
    ])
    setRules(env.h, { id: 'rx', n: 6, reads_external: true }, [reviewRule({ id: 'ext' })])
    // fr 能读外部内容：它交的结果单带来源标记。
    const t = await env.create({ assignee: 'fr', readonly: true })
    const s = await env.deliver(t, 5)
    await env.idle()
    const events = await env.events()
    const fired = events.filter((e) => e.type === 'automation.fired')
    expect(
      fired
        .map((e) => [e.payload.role, e.payload.outcome, e.payload.detail_code ?? null])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['reviewer', 'misconfigured', 'external_reader_required'],
      ['rx', 'opened', null],
    ])
    const reviews = await env.reviewsOf(t)
    expect(reviews.map((r) => r.payload.automation.role)).toEqual(['rx'])
    checks({
      审查任务带标记: reviews[0]?.payload.provenance?.external === true,
      审查的是这份: reviews[0]?.payload.review_of.submission_id === s,
    })
    const items = events.filter(
      (e) =>
        e.type === 'inbox.item_created' &&
        e.payload.source === 'automation' &&
        String(e.payload.source_ref).startsWith('reviewer/'),
    )
    expect(items.length).toBe(1)
    expect(String(items[0]?.payload.title).includes('配置有问题')).toBe(true)
    expect(String(items[0]?.payload.body).includes('任务含外部内容')).toBe(true)
    const r = reviews[0]?.id as string
    const c = await env.claim(r, 6)
    expect((await env.report(r, 6, reviewSheet(c.body.data.claim.claim_id))).status).toBe(200)
    await env.idle()
    const opinion = (await env.events()).find((e) => e.type === 'task.submitted' && e.task_id === r)
    const page = await (await browser(env.h))(`/ui/tasks/${t}`)
    checks({
      意见带标记: opinion?.payload.provenance?.external === true,
      意见折叠:
        /<div data-external="true"><details(?![^>]* open)[^>]*>(?:(?!<\/details>)[\s\S])*看了第三节/.test(
          page.html,
        ),
      只在折叠里: page.html.split('看了第三节').length === 2,
      写明原因: page.text.includes('任务含外部内容'),
    })
  })
})

/** 网页会话：真实登录码换 cookie。 */
async function browser(h: WakeHub) {
  const code = await h.call('POST', '/v1/ui/login-code', h.userToken, {})
  if (code.status !== 201) throw new Error(`登录码 ${code.status}`)
  const login = await fetch(`${h.hub.url}${code.body.data.login_path}`, { redirect: 'manual' })
  const value = /raindown_ui_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1]
  if (!value) throw new Error('没有会话 cookie')
  return async (path: string) => {
    const res = await fetch(`${h.hub.url}${path}`, {
      headers: { Cookie: `raindown_ui_session=${value}` },
    })
    const html = tidyHtml(await res.text())
    // 页面说法守卫：可见文字不出现内部词。
    expect(webWordingProblems(html).map((p) => p.word)).toEqual([])
    return { status: res.status, html, text: visibleText(unescapeHtml(html)) }
  }
}

describe('原任务页与审查任务页', () => {
  test('原任务页：审查还没交时签收区写"审查还没交，你可以现在签收"；审查交了写"由谁给出，不是签收"；审查任务页写自动结束不需要签收', async () => {
    const env = await start()
    const { t, r } = await reviewed(env)
    const get = await browser(env.h)
    const before = await get(`/ui/tasks/${t}`)
    checks({
      打开: before.status === 200,
      有审查一节: before.text.includes('审查'),
      已开待交: before.text.includes('由 角色 reviewer 来审'),
      签收区: before.text.includes('审查还没交，你可以现在签收'),
      原任务照常要签收:
        before.text.includes('要你签收') && before.html.includes('data-form="sign-off"'),
      不是签收: before.text.includes('不是签收'),
    })
    // 自动开的审查：交前交后，网页、命令行和给角色的说明都写交了就自动结束，不要人确认。
    const noSignOff = async () => {
      const page = (await get(`/ui/tasks/${r}`)).text
      const shown = cliShow((await env.user('GET', `/v1/tasks/${r}`)).body.data)
      for (const text of [page, shown]) {
        expect(text).toContain('交了就自动结束，无需签收')
        expect(signOffWordingProblems(text)).toEqual([])
      }
    }
    await noSignOff()
    const c = await env.claim(r, REVIEWER)
    expect(c.body.data.brief.record.signed_by).toBe('交了就自动结束，无需签收')
    expect(signOffWordingProblems(JSON.stringify(c.body.data.brief))).toEqual([])
    const sent = await env.report(r, REVIEWER, reviewSheet(c.body.data.claim.claim_id))
    expect(sent.status).toBe(200)
    // 回执里不等人，也不列"要人看"的检查。
    expect(sent.body.data.submission).toMatchObject({ state: 'auto_closed', waiting: null })
    expect(JSON.stringify(sent.body)).not.toContain('needs_human')
    await noSignOff()
    // 手动建一张要求相同的普通任务：仍要使用者看。
    reviewPage(env)
    const manual = await env.create({ playbook: 'review', owner_sign_off: false })
    const manualShown = cliShow((await env.user('GET', `/v1/tasks/${manual}`)).body.data)
    expect(manualShown).toContain('要你签收（交付约定里有人工确认）')
    expect((await get(`/ui/tasks/${manual}`)).text).toContain('要你签收（这类活都要你签收）')
    const after = await get(`/ui/tasks/${t}`)
    checks({
      已完成: after.html.includes('data-review="done"'),
      谁给的意见: after.text.includes('角色 reviewer 的审查意见'),
      写明不是签收: after.text.includes('审查意见只供参考，不是签收'),
      意见原样显示: after.html.includes('没发现问题') && after.html.includes('看了第三节'),
      签收区不再写还没交: !after.text.includes('审查还没交，你可以现在签收'),
    })
    const page = await get(`/ui/tasks/${r}`)
    checks({
      审查任务页: page.text.includes('审查已交，任务自动结束，无需签收'),
      写明审查对象: new RegExp(`审的是<a [^>]*href="/ui/tasks/${t}"[^>]*>这张任务</a>`).test(
        page.html,
      ),
      签收一行也写无需签收: page.text.includes('无需签收') && !page.text.includes('还没有签收'),
      不列要本人确认: !page.text.includes('要本人'),
    })
  })

  test('到了上限：重交不开新审查，原任务页写"这次重交没有建审查任务：今天的审查额度用完了"；从没有过审查记录的任务不显示审查一节', async () => {
    const env = await start()
    setRules(env.h, SPECS.reviewer as WakeRoleSpec, [reviewRule({ per_day: 1 })])
    const { t, s, r } = await reviewed(env)
    expect(
      (await env.user('POST', `/v1/tasks/${t}/return`, { submission_id: s, reason: '补' })).status,
    ).toBe(200)
    const claim = (await taskOf(env, t)).claim.claim_id as string
    const again = await env.report(t, AA, {
      claim_id: claim,
      status: 'ready',
      summary: '补好了',
      fields: { output: '见第四节' },
    })
    expect(again.status).toBe(200)
    await env.idle()
    expect((await taskOf(env, r)).status).toBe('cancelled')
    expect((await env.reviewsOf(t)).length).toBe(1)
    const events = await env.events()
    const fired = events.filter((e) => e.type === 'automation.fired')
    expect(fired.map((e) => e.payload.outcome)).toEqual(['opened', 'skipped_limit'])
    const item = events.filter(
      (e) => e.type === 'inbox.item_created' && e.payload.source === 'automation',
    )
    expect(item.length).toBe(1)
    expect(String(item[0]?.payload.title).includes('到上限')).toBe(true)
    const get = await browser(env.h)
    const page = await get(`/ui/tasks/${t}`)
    checks({
      写明上限: page.text.includes('这次重交没有建审查任务：今天的审查额度用完了'),
      被取代: page.text.includes('已被新的结果单取代'),
    })
    // 本人交的任务从没有审查记录：不显示审查一节。
    const mine = await env.create()
    const c = await env.user('POST', `/v1/tasks/${mine}/claim`, {})
    await env.user('POST', `/v1/tasks/${mine}/report`, {
      claim_id: c.body.data.claim.claim_id,
      status: 'ready',
      summary: '我做完了',
      fields: { output: '见第三节' },
    })
    await env.idle()
    const plain = await get(`/ui/tasks/${mine}`)
    expect(plain.text.includes('审查还没交')).toBe(false)
    expect(plain.text.includes('没有审查记录')).toBe(false)
  })

  test('停机漏掉的那份写"这份结果单没有审查记录"，不猜原因', async () => {
    const env = await start()
    const { t, s } = await reviewed(env)
    expect(
      (await env.user('POST', `/v1/tasks/${t}/return`, { submission_id: s, reason: '补' })).status,
    ).toBe(200)
    env.setHold(true)
    const claim = (await taskOf(env, t)).claim.claim_id as string
    expect(
      (
        await env.report(t, AA, {
          claim_id: claim,
          status: 'ready',
          summary: '补好了',
          fields: { output: '见第四节' },
        })
      ).status,
    ).toBe(200)
    await env.h.hub.stop()
    env.setHold(false)
    env.held.splice(0)
    await env.h.restart()
    const get = await browser(env.h)
    const page = await get(`/ui/tasks/${t}`)
    checks({
      第一份有记录: page.text.includes('已被新的结果单取代'),
      第二份没有记录: page.text.includes('这份结果单没有审查记录'),
    })
  }, 30_000)
})

test('审查改派后按实际交单人署名，原任务签收后不再提示可以现在签收', async () => {
  const env = await start()
  const { t, s, r } = await reviewed(env)
  const get = await browser(env.h)
  expect(
    (
      await env.user('POST', `/v1/tasks/${r}/handoff`, {
        mode: 'reassign',
        to: 'bb',
        seen_claim_id: null,
      })
    ).status,
  ).toBe(200)
  const c = await env.claim(r, BB)
  expect(c.status).toBe(200)
  expect((await env.user('POST', `/v1/tasks/${t}/accept`, { submission_id: s })).status).toBe(200)
  const waiting = await get(`/ui/tasks/${t}`)
  expect((await env.report(r, BB, reviewSheet(c.body.data.claim.claim_id))).status).toBe(200)
  const after = await get(`/ui/tasks/${t}`)
  checks({
    实际持有人: waiting.text.includes('由 角色 bb 来审'),
    已签收: waiting.text.includes('审查还没交') && !waiting.text.includes('你可以现在签收'),
    署名: after.text.includes('角色 bb 的审查意见') && after.text.includes('不是签收'),
  })
})

test('自动开出的审查任务（9B）：任务页标只读、写明由谁的哪条规则开出，看板卡片标只读；规则主人的角色页写三句话与今天开了几张', async () => {
  const env = await start()
  const { t, r } = await reviewed(env)
  const get = await browser(env.h)
  const page = await get(`/ui/tasks/${r}`)
  const original = await get(`/ui/tasks/${t}`)
  const board = await get('/ui/board')
  const cardOf = (id: string) => boardItem(board.html, `data-task-id="${id}"`)
  const role = await get('/ui/roles/reviewer')
  const rule = (() => {
    const at = role.html.indexOf('data-rule="audit"')
    return at < 0
      ? ''
      : visibleText(unescapeHtml(role.html.slice(at, role.html.indexOf('</li>', at))))
  })()
  checks({
    页面都打开了: [page, original, board, role].every((p) => p.status === 200),
    只读小标:
      page.html.includes('data-badge="readonly"') &&
      page.text.includes('只能通过 Raindown 查看、记录和交结果单'),
    规则开出: page.text.includes('由角色 reviewer的自动化规则 audit 自动开出'),
    原任务不标只读: !original.html.includes('data-badge="readonly"'),
    原任务不写自动开出: !original.html.includes('data-automation-origin'),
    看板卡片标只读: cardOf(r).includes('data-badge="readonly"'),
    看板原任务不标: cardOf(t) !== '' && !cardOf(t).includes('data-badge="readonly"'),
    自动化区: role.html.includes('data-section="automation"'),
    什么时候: rule.includes('有人交了结果单时'),
    满足什么: rule.includes('交付约定是 ') && !rule.includes('之一') && !rule.includes('general'),
    做什么: rule.includes('建一张只读的审查任务'),
    今天开了一张: role.html.includes('data-rule-today="1"') && /1 \/ \d+ 张/.test(rule),
    固定限额: role.text.includes('同一件事没处理完不会重复建'),
    配置没问题: !role.html.includes('data-rule-problems'),
    网页用语: [page, original, board, role].every((p) => webWordingProblems(p.html).length === 0),
  })
})
