import { afterEach, describe, expect, test } from 'bun:test'
import { renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  git,
  KB_NOT_FOUND_NOTE,
  KB_SIMILAR_NOTE,
  KNOWLEDGE_SIGNALS_MAX,
  kbReaderOfRole,
  knowledgeSnapshots,
  localDate,
  type Principal,
  raindownPaths,
} from '@raindown/core'
import { fixedOf, tallied } from '../../core/test/fixtures/outcome-events.ts'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { createAutomation } from '../src/automation/index.ts'
import { sweepExpiredClaims } from '../src/delivery/expiry.ts'
import { missedOf } from '../src/kb/missed.ts'
import { knowledgeSignals, readSignalView, SIGNAL_TEXT_MAX_BYTES } from '../src/kb/signals.ts'
import { createTrialService } from '../src/principals/trial.ts'
import { chatBasis, taskFrom } from './basis-fixtures.ts'
import { deliveryEnv, type Env, OTHER_WS, REGISTERED, WS } from './delivery-fixtures.ts'
import {
  approveKb,
  brainOf,
  commitBrain,
  doc,
  fingerprintKb,
  proposedKb,
  put,
  readBrain,
} from './kb-diff-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { seedOutcome } from './outcome-seed.ts'
import { writePrincipal } from './roles-fixtures.ts'

/** 知识线索与 `knowledge_signals`（add-knowledge-evolution D2；第 1.3、1.4 节）：从真实的检索、交付、退回算起。 */

const DAY = 86_400_000
/** 本地时间 2026-12-21 10:00：按本地日期判，结果不随时区变。 */
const T0 = new Date(2026, 11, 21, 10).getTime()
const GLOBAL = 'ws/global'

const RULE = {
  id: 'tidy',
  when: { on: 'schedule', daily_at: '09:00', workspace: WS },
  if: { check: 'knowledge_signals' },
  // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
  then: { open: 'task', goal: '照线索整理知识，说不清的写进结果单' },
}
const role = (name: string, workspaces: string[], over: Record<string, unknown> = {}) => ({
  name,
  kind: 'automated' as const,
  workspaces,
  claim_minutes: 60,
  ...over,
})
/** 凭据编号。 */
const KEEPER = 6
const ONE = 7
const SEVERAL = 8
const READER = 9
const WORLD = 10
const SECOND = 11
const ROLES = {
  keeper: {
    file: role('整理员', [WS, GLOBAL], { can: ['kb_propose'], automation: [RULE] }),
    creds: [KEEPER],
  },
  one: { file: role('只进一个项目', [WS, GLOBAL]), creds: [ONE] },
  several: { file: role('进几个项目', [WS, OTHER_WS]), creds: [SEVERAL] },
  reader: { file: role('读外部内容', [WS], { reads_external: true }), creds: [READER] },
  world: {
    file: role('管全局的', [GLOBAL], {
      automation: [{ ...RULE, when: { ...RULE.when, workspace: GLOBAL } }],
    }),
    creds: [WORLD],
  },
  second: {
    file: role('另一条规则', [WS], { automation: [{ ...RULE, id: 'again' }] }),
    creds: [SECOND],
  },
}

const envs: Env[] = []
afterEach(async () => {
  for (const e of envs.splice(0)) await e.cleanup()
})

async function setup(afterPrincipalRead?: () => Promise<void>) {
  const clock = stepClock(T0, 0)
  const e = await deliveryEnv({
    roles: true,
    clock,
    extraRoles: ROLES,
    ...(afterPrincipalRead ? { afterPrincipalRead } : {}),
  })
  envs.push(e)
  const automation = () =>
    createAutomation({
      home: e.home,
      ledger: e.store,
      evidence: () => ({ kind: 'automated', reads_external: false }),
      hasCredential: () => true,
      knowledge: knowledgeSnapshots(raindownPaths(e.home).brain),
      registeredSecrets: e.registeredSecrets,
      now: clock.peek,
    })
  const all = () => e.store.eventsAfter(0, {}, 100_000)
  return Object.assign(e, {
    clock,
    of: (type: string) => all().filter((x) => x.type === type),
    /** 到点：每次都新建一份自动化（像中枢重启过），走调度器用的回调。返回新开的任务，没开为 null。 */
    async fire(who = 'keeper', rule = 'tidy') {
      const before = e.store.seq()
      const found = automation()
        .rules.read()
        .find((r) => r.id === `auto:${who}:${rule}`)
      if (!found) throw new Error('没有登记这条规则')
      await found.onFire(new Date(clock.peek()), false)
      const created = all().find((x) => x.seq > before && x.type === 'task.created')
      if (created?.type !== 'task.created') {
        // 不开就什么也不写。
        expect(e.store.seq()).toBe(before)
        return null
      }
      const context = created.payload.contract.context ?? []
      const signals = created.payload.automation?.signals ?? []
      expect(signals.length).toBeGreaterThanOrEqual(context.length)
      expect(new Set(signals).size).toBe(signals.length)
      for (const line of context)
        expect(Buffer.byteLength(JSON.stringify(line))).toBeLessThanOrEqual(SIGNAL_TEXT_MAX_BYTES)
      return { id: created.task_id as string, context, signals, payload: created.payload }
    },
    async nextDay(...tasks: ({ id: string } | null)[]) {
      for (const t of tasks) if (t) await e.post(`/v1/tasks/${t.id}/cancel`, {})
      clock.advance(DAY)
    },
    search: (n: number, query: string, over: Record<string, unknown> = {}) =>
      e.roleCall(n, 'POST', '/v1/kb/search', { query, ...over }),
  })
}
type S = Awaited<ReturnType<typeof setup>>

const claim = async (e: S, id: string, n: number) =>
  (await e.roleCall(n, 'POST', `/v1/tasks/${id}/claim`, {})).body.data.claim.claim_id as string
/** 角色交一份要本人看的结果单，返回任务和结果单编号。 */
async function handedIn(
  e: S,
  o: { knowledge?: unknown; by?: number; task?: Record<string, unknown> } = {},
) {
  const by = o.by ?? ONE
  const task = await e.create(o.task ?? {})
  const r = await e.roleCall(by, 'POST', `/v1/tasks/${task.id}/report`, {
    claim_id: await claim(e, task.id, by),
    status: 'ready',
    summary: '做完了',
    fields: { output: '见共享文档' },
    ...(o.knowledge === undefined ? {} : { knowledge: o.knowledge }),
  })
  if (r.status !== 200) throw new Error(r.text)
  return { id: task.id, sub: r.body.data.submission.submission_id as string }
}
async function returned(e: S, o: Parameters<typeof handedIn>[1] = {}) {
  const t = await handedIn(e, o)
  const r = await e.post(`/v1/tasks/${t.id}/return`, { submission_id: t.sub, reason: '数字对不上' })
  expect(r.status).toBe(200)
  return t
}

const note = (title: string, over: Record<string, unknown> = {}, body?: string) =>
  doc(internalHeaderOf('note', { title, workspace: WS, ...over }), body)
/** 按指定日期提交（当地中午）。 */
async function commitOn(e: S, day: string) {
  const at = `${Math.floor(new Date(`${day}T12:00:00`).getTime() / 1000)} +0000`
  const env = { ...process.env, GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at }
  const id = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
  for (const args of [
    ['add', '-A'],
    [...id, 'commit', '-qm', day],
  ]) {
    const r = await git(brainOf(e), args, { env })
    if (r.code !== 0) throw new Error(r.stderr)
  }
}

describe('搜不到', () => {
  test('只能进一个项目的角色一天搜三次：只多一条，线索里写着这句；第二天再搜是新的一条', async () => {
    const e = await setup()
    for (let i = 0; i < 3; i++) {
      const r = await e.search(ONE, '发票抬头怎么改')
      expect([r.status, r.body.data.results]).toEqual([200, []])
    }
    expect(e.of('kb.missed').map((x) => [x.actor, x.workspace, x.payload])).toEqual([
      [
        'hub',
        WS,
        {
          reader: 'role:one',
          workspace: WS,
          query: '发票抬头怎么改',
          day: localDate(new Date(T0)),
        },
      ],
    ])
    const t = await e.fire()
    expect(t?.context).toEqual(['搜不到：「发票抬头怎么改」'])
    await e.nextDay(t)
    await e.search(ONE, '发票抬头怎么改')
    expect((await e.fire())?.context).toEqual(['搜不到：「发票抬头怎么改」'])
  })

  test('不记的：几个项目的、能读外部内容的、有线索规则的、只管全局的、目录请求、搜得到的、参数不对的', async () => {
    const e = await setup()
    put(e, 'internal/invoice.md', note('发票抬头怎么改'))
    await commitBrain(e)
    const seq = e.store.seq()
    for (const n of [SEVERAL, READER, KEEPER, WORLD]) await e.search(n, '没有人写过的事')
    expect((await e.roleCall(ONE, 'POST', '/v1/kb/search', {})).body.data.catalogue).toBeDefined()
    expect((await e.search(ONE, '发票抬头')).body.data.results).toHaveLength(1)
    // 只看规范里没有，但内部知识里有：不算搜不到。
    expect((await e.search(ONE, '发票抬头', { tier: 'norm' })).body.data.results).toEqual([])
    // 点名要外部调研的不记。
    expect((await e.search(ONE, '没有人写过的事', { research: true })).status).toBe(200)
    expect((await e.search(ONE, '长'.repeat(501))).status).toBe(400)
    expect(e.store.seq()).toBe(seq)
    // 同一个角色真的搜不到时照记：上面不是记录这条路断了。
    await e.search(ONE, '没有人写过的事')
    expect(e.of('kb.missed')).toHaveLength(1)
  })

  test('手上有自动化开的任务、有没结束的试单时不记；做完了照记', async () => {
    const e = await setup()
    await returned(e)
    // 本人把自动化开的任务转给没有规则的角色。
    const auto = await e.fire()
    if (!auto) throw new Error('没有开任务')
    const over = await e.post(`/v1/tasks/${auto.id}/handoff`, {
      mode: 'reassign',
      to: 'one',
      seen_claim_id: null,
    })
    if (over.status !== 200) throw new Error(JSON.stringify(over.body))
    await e.search(ONE, '审查时搜的')
    expect(e.of('kb.missed')).toHaveLength(0)
    await e.post(`/v1/tasks/${auto.id}/cancel`, {})
    await e.search(ONE, '做完以后搜的')
    expect(e.of('kb.missed')).toHaveLength(1)
    if (!e.tokens) throw new Error('没有凭据')
    const trial = await createTrialService({
      home: e.home,
      tokens: e.tokens,
      ledger: e.store,
    }).start('one')
    if (!trial.ok) throw new Error(trial.error.code)
    await e.search(ONE, '试单时搜的')
    expect(e.of('kb.missed')).toHaveLength(1)
  })

  test('检索的途中角色变了：范围变宽、加了线索规则都不记，只改名字照记', async () => {
    let e!: S
    let change: Record<string, unknown> | null = null
    e = await setup(async () => {
      const next = change
      change = null
      if (next) writePrincipal(e.home, 'one', next)
    })
    const search = async (query: string, next: Record<string, unknown>) => {
      writePrincipal(e.home, 'one', ROLES.one.file)
      change = next
      expect((await e.search(ONE, query)).status).toBe(200)
      expect(change).toBeNull()
      return e.of('kb.missed').length
    }
    expect(await search('第一句', role('变宽', [WS, OTHER_WS]))).toBe(0)
    expect(await search('第二句', role('换了项目', [OTHER_WS]))).toBe(0)
    expect(await search('第三句', { ...ROLES.one.file, automation: [RULE] })).toBe(0)
    expect(await search('第四句', role('只改名字', [WS, GLOBAL]))).toBe(1)
  })

  test('检索的途中角色失效了：不管在哪一次读角色之后，被拒的都不记', async () => {
    let e!: S
    let left = 0
    e = await setup(async () => {
      if (--left === 0) writePrincipal(e.home, 'one', { name: '只剩名字' })
    })
    const seen: [number, number][] = []
    for (const after of [1, 2, 3]) {
      writePrincipal(e.home, 'one', ROLES.one.file)
      const before = e.of('kb.missed').length
      left = after
      const { status } = await e.search(ONE, `第 ${after} 次之后失效`)
      left = 0
      seen.push([status, e.of('kb.missed').length - before])
    }
    expect(seen[0]).toEqual([403, 0])
    for (const [status, added] of seen) expect(added).toBe(status === 200 ? 1 : 0)
  })

  test('库里有别的条目、只搜到意思相近的：照样记；按词对上了就不记', async () => {
    const e = await setup()
    put(e, 'internal/leave.md', note('员工离职当天停用账号'))
    await commitBrain(e)
    const near = (await e.search(ONE, '有人不干了，权限怎么收回')).body.data
    expect(near.results.map((r: { id: string }) => r.id)).toContain('internal/leave')
    expect(near.note).toBeDefined()
    expect(e.of('kb.missed')).toHaveLength(1)
    await e.search(ONE, '离职')
    expect(e.of('kb.missed')).toHaveLength(1)
  })

  test('没有筛选又都没对上：不再看第二次；带筛选的、只对上日志的要再看一次', async () => {
    const e = await setup()
    const none = { results: [], note: KB_NOT_FOUND_NOTE }
    const who: Principal = {
      id: 'one',
      name: '只进一个项目',
      kind: 'automated',
      owner: 'user',
      workspaces: [WS],
      can: [],
      reads_external: false,
      claim_minutes: 60,
    }
    const missed = async (input: Record<string, unknown>, found: unknown = none) => {
      const before = e.of('kb.missed').length
      const query = `没人写过的事 ${JSON.stringify(input)}`
      const record = await missedOf(
        // 数据目录不存在：再看一次就会失败，记不下来。
        { home: join(e.home, 'gone'), ledger: e.store, at: T0 },
        who,
        kbReaderOfRole(who),
        { query, limit: 5, includeJournal: true, ...input },
        found as never,
      )
      record?.(who)
      return e.of('kb.missed').length - before
    }
    expect(await missed({})).toBe(1)
    expect(await missed({ tier: 'norm' })).toBe(0)
    expect(await missed({ type: 'note' })).toBe(0)
    const near = { results: [{ tier: 'internal' }], note: KB_SIMILAR_NOTE }
    expect(await missed({ a: 1 }, near)).toBe(1)
    expect(await missed({ a: 2 }, { results: [{ tier: 'internal' }] })).toBe(0)
    expect(await missed({ a: 3 }, { results: [{ tier: 'journal' }] })).toBe(0)
  })

  test('查询里的密钥先换掉再截到 200 字', async () => {
    const e = await setup()
    await e.search(ONE, `${REGISTERED} ${'问'.repeat(300)}`)
    const [saved] = e.of('kb.missed')
    if (saved?.type !== 'kb.missed') throw new Error('没有记')
    expect(saved.payload.query).not.toContain(REGISTERED)
    expect([...saved.payload.query]).toHaveLength(200)
  })
})

describe('从任务来的线索', () => {
  test('有线索才开：退回的那天开一张只读任务，写着任务编号和怎么看原因，不抄原因；第二天不开', async () => {
    const e = await setup()
    const t = await returned(e)
    const task = await e.fire()
    expect(task?.payload).toMatchObject({
      readonly: true,
      automation: { role: 'keeper', rule: 'tidy' },
    })
    expect(task?.context).toHaveLength(1)
    expect(task?.context[0]).toContain(t.id)
    expect(task?.context[0]).toContain('section=history')
    expect(JSON.stringify(task?.payload)).not.toContain('数字对不上')
    // 照着写的办法读得到原因。
    const read = await e.roleCall(KEEPER, 'GET', `/v1/tasks/${t.id}?section=history`)
    expect(read.text).toContain('数字对不上')
    await e.nextDay(task)
    expect(await e.fire()).toBeNull()
  })

  test('自动完成之后又被本人退回的也算；领取过期重新排队、本人重试的不算', async () => {
    const e = await setup()
    const auto = await handedIn(e, { task: { owner_sign_off: false } })
    const back = await e.post(`/v1/tasks/${auto.id}/return`, {
      submission_id: auto.sub,
      reason: '漏了',
    })
    expect(back.status).toBe(200)
    const failed = await e.create()
    await e.roleCall(ONE, 'POST', `/v1/tasks/${failed.id}/report`, {
      claim_id: await claim(e, failed.id, ONE),
      status: 'failed',
      summary: '做不了',
      reason: '缺权限',
    })
    expect((await e.post(`/v1/tasks/${failed.id}/retry`, {})).status).toBe(200)
    await claim(e, (await e.create()).id, ONE)
    e.clock.advance(61 * 60_000)
    expect(sweepExpiredClaims(e.store, e.clock)).toBe(1)
    expect(e.of('task.requeued').length).toBeGreaterThan(1)
    const context = (await e.fire())?.context ?? []
    expect(context).toHaveLength(1)
    expect(context[0]).toContain(auto.id)
  })

  test('报上来的问题：一份结果单一句，多一个看不到的问题，任务里的文字逐字节不变；标识逐个记', async () => {
    const first = { kind: 'outdated', id: 'internal/refund', note: '期限改成 14 天了' }
    const elsewhere = { kind: 'wrong', id: 'internal/elsewhere', note: '别的项目那条不对' }
    const global = { kind: 'wrong', id: 'internal/world', note: '全局那条不对' }
    const last = { kind: 'missing', note: '没有写发票' }
    /** 编号每次不同、长度固定：换成等长的占位再比。`waiting` 是同时积压的搜不到。 */
    const opened = async (problems: unknown[], waiting = 0) => {
      const e = await setup()
      // 交的人三条都看得到；整理员看不到别的项目那条，只能进这个项目的人看不到全局那条。
      writePrincipal(e.home, 'several', role('都能进', [WS, OTHER_WS, GLOBAL]))
      put(e, 'internal/refund.md', note('退款怎么处理'))
      put(e, 'internal/elsewhere.md', note('别的项目的安排', { workspace: OTHER_WS }))
      put(e, 'internal/world.md', note('全局的', { workspace: undefined }))
      await commitBrain(e)
      for (let i = 0; i < waiting; i++) await e.search(ONE, `第 ${i} 件没写过的事`)
      const t = await handedIn(e, { by: SEVERAL, knowledge: { problems } })
      const task = await e.fire()
      if (!task) throw new Error('没有开任务')
      // 同项目的角色看得到这张任务，标识（一个问题一项）不给它看。
      for (const section of ['contract', 'history']) {
        const seen = await e.roleCall(ONE, 'GET', `/v1/tasks/${task.id}?section=${section}`)
        expect(seen.status).toBe(200)
        expect(seen.text).not.toContain('reported:')
      }
      const text = JSON.stringify(task.payload.contract)
        .replaceAll(t.id, 't'.repeat(t.id.length))
        .replaceAll(t.sub, 's'.repeat(t.sub.length))
      await e.nextDay(task)
      return { text, context: task.context, signals: task.signals, next: await e.fire() }
    }
    const plain = await opened([first, last])
    expect(plain.context).toHaveLength(1)
    expect(plain.context[0]).toContain('写了知识问题')
    expect(plain.context[0]).not.toMatch(/internal\/|14 天|发票|第|个/)
    expect([plain.signals.length, plain.next]).toEqual([2, null])
    const hidden = await opened([first, elsewhere, last])
    expect([hidden.text, hidden.signals.length, hidden.next]).toEqual([plain.text, 2, null])
    // 整理员看得到、同项目别人看不到的那条：标识多一个，文字不变。
    const partly = await opened([first, global, last])
    expect([partly.text, partly.signals.length, partly.next]).toEqual([plain.text, 3, null])
    // 名额满了也一样：按句数算，不按问题个数算。
    const [few, many] = [await opened([first], 12), await opened([first, global, last], 12)]
    expect(many.text).toBe(few.text)
    expect([few.signals.length, many.signals.length]).toEqual([10, 12])
    expect(many.next?.context).toEqual(few.next?.context as string[])
    expect(many.next?.context).toHaveLength(3)
  }, 30_000)

  test('技能里的文件：删掉之后报它的问题不派，放回来再派', async () => {
    const e = await setup()
    const skill = `---\nname: hello\ndescription: 打招呼\nmetadata:\n  workspace: ${WS}\n---\n用法\n`
    put(e, 'skills/hello/SKILL.md', skill)
    put(e, 'skills/hello/a.txt', '怎么问好\n')
    await commitBrain(e)
    await handedIn(e, {
      knowledge: { problems: [{ kind: 'wrong', id: 'skills/hello/a.txt', note: '写反了' }] },
    })
    rmSync(join(brainOf(e), 'skills/hello/a.txt'))
    await commitBrain(e)
    expect(await e.fire()).toBeNull()
    put(e, 'skills/hello/a.txt', '怎么问好\n')
    await commitBrain(e)
    expect((await e.fire())?.context[0]).toContain('报上来的问题')
  })

  test('整理员自己的：自己开出的任务里搜空、报缺，自己交的、被退回的，都不再叫醒自己', async () => {
    const e = await setup()
    await returned(e)
    const task = await e.fire()
    if (!task) throw new Error('没有开任务')
    await e.search(KEEPER, '整理时没搜到的')
    const r = await e.roleCall(KEEPER, 'POST', `/v1/tasks/${task.id}/report`, {
      claim_id: await claim(e, task.id, KEEPER),
      status: 'ready',
      summary: '理好了',
      fields: { output: '提了两条' },
      knowledge: { problems: [{ kind: 'missing', note: '缺一条发票说明' }] },
    })
    expect(r.status).toBe(200)
    // 自动完成的整理任务被本人退回：是自动化任务上的事，也不算。
    await e.post(`/v1/tasks/${task.id}/return`, {
      submission_id: r.body.data.submission.submission_id,
      reason: '没理完',
    })
    // 本人派给它的普通任务里它自己报的问题。
    await handedIn(e, {
      by: KEEPER,
      knowledge: { problems: [{ kind: 'missing', note: '还缺一条' }] },
    })
    await e.nextDay(task)
    expect(e.of('kb.missed')).toHaveLength(0)
    expect(await e.fire()).toBeNull()
  })

  test('整理员写规则之前自己建的任务，被退回也不是它的线索，对别的规则是', async () => {
    const e = await setup()
    writePrincipal(e.home, 'keeper', role('整理员', [WS, GLOBAL], { can: ['task_create'] }))
    e.must(await e.setEntry('keeper'))
    const made = await e.roleCall(KEEPER, 'POST', '/v1/delivery-tasks', {
      goal: '整理周报',
      workspace: WS,
      assignee: 'one',
      idempotency_key: 'k1',
    })
    expect(made.status).toBe(201)
    writePrincipal(e.home, 'keeper', ROLES.keeper.file)
    const id = made.body.data.task.id as string
    const r = await e.roleCall(ONE, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: await claim(e, id, ONE),
      status: 'ready',
      summary: '做完了',
      fields: { output: '见共享文档' },
    })
    await e.post(`/v1/tasks/${id}/return`, {
      submission_id: r.body.data.submission.submission_id,
      reason: '数字对不上',
    })
    expect(await e.fire()).toBeNull()
    expect((await e.fire('second', 'again'))?.context[0]).toContain(id)
  })

  test('带外部标记的任务、别的项目的任务不成线索', async () => {
    const e = await setup()
    await returned(e, { by: READER, task: { readonly: true } })
    await returned(e, { by: SEVERAL, task: { workspace: OTHER_WS } })
    expect(await e.fire()).toBeNull()
    await returned(e)
    expect((await e.fire())?.context).toHaveLength(1)
  })
})

describe('从条目来的线索', () => {
  test('出处变了：核实之后改过才算；重新核实后没有；再改又是新的一条', async () => {
    const e = await setup()
    const a = (day: string) =>
      put(e, 'internal/a.md', note('甲', { sources: ['internal/b'], verified_on: day }))
    a('2026-12-01')
    put(e, 'internal/b.md', note('乙'))
    await commitOn(e, '2026-12-01')
    expect(await e.fire()).toBeNull()
    put(e, 'internal/b.md', note('乙', {}, '改了\n'))
    await commitOn(e, '2026-12-10')
    const first = await e.fire()
    expect(first?.context).toHaveLength(1)
    expect(first?.context[0]).toContain('出处变了：internal/a')
    await e.nextDay(first)
    expect(await e.fire()).toBeNull()
    a('2026-12-11')
    await commitOn(e, '2026-12-11')
    expect(await e.fire('second', 'again')).toBeNull()
    put(e, 'internal/b.md', note('乙', {}, '又改了\n'))
    await commitOn(e, '2026-12-20')
    const again = await e.fire()
    expect(again?.context[0]).toContain('出处变了：internal/a')
    expect(again?.signals).not.toEqual(first?.signals)
  })

  test('整理员提的修改生效：对它自己不是线索，对别的规则是', async () => {
    const e = await setup()
    const by = { verified_on: '2026-01-02' }
    put(e, 'internal/a.md', note('甲', { sources: ['internal/b'], ...by }))
    put(e, 'internal/b.md', note('乙', { sources: ['internal/a'], ...by }))
    await commitOn(e, '2026-01-02')
    const after = note('乙', { sources: ['internal/a'], ...by }, '正文\n\n补一段\n')
    const id = await proposedKb(e, KEEPER, 'internal/b', after)
    const ok = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    if (ok.status !== 200) throw new Error(JSON.stringify(ok.body))
    expect(await e.fire()).toBeNull()
    expect((await e.fire('second', 'again'))?.context[0]).toContain('出处变了：internal/a')
  })

  test('被引用的条目退回补充：照常恢复；引用方对别的规则又是一条新线索，对提补充的整理员不是', async () => {
    const e = await setup()
    const old = note('乙')
    put(e, 'internal/a.md', note('甲', { sources: ['internal/b'], verified_on: '2026-01-02' }))
    put(e, 'internal/b.md', old)
    await commitOn(e, '2026-01-02')
    const id = await proposedKb(e, KEEPER, 'internal/b', note('乙', {}, '正文\n\n补一段\n'))
    const ok = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    if (ok.status !== 200) throw new Error(JSON.stringify(ok.body))
    const applied = await e.fire('second', 'again')
    expect(applied?.context[0]).toContain('出处变了：internal/a')
    await e.nextDay(applied)
    expect(await e.fire('second', 'again')).toBeNull()

    const r = await e.call('POST', `/v1/suggestions/${id}/revert`, { kind: 'wrong' })
    expect(r.body.data?.revert.file).toBe('restored')
    expect(readBrain(e, 'internal/b.md')).toBe(old)
    expect(await e.fire()).toBeNull()
    const again = await e.fire('second', 'again')
    expect(again?.context).toHaveLength(1)
    expect(again?.context[0]).toContain('出处变了：internal/a')
    expect(again?.signals).not.toEqual(applied?.signals)
  })

  test('别人改过、整理员又改了出处：不翻回去派别人那次；之后别人再改才派', async () => {
    const e = await setup()
    const a = { sources: ['internal/b'], verified_on: '2026-12-01' }
    put(e, 'internal/a.md', note('甲', a))
    put(e, 'internal/b.md', note('乙'))
    await commitOn(e, '2026-12-01')
    put(e, 'internal/b.md', note('乙', {}, '别人改的\n'))
    await commitOn(e, '2026-12-10')
    const id = await proposedKb(e, KEEPER, 'internal/b', note('乙', {}, '别人改的\n\n补一段\n'))
    const ok = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    if (ok.status !== 200) throw new Error(JSON.stringify(ok.body))
    expect(await e.fire()).toBeNull()
    expect((await e.fire('second', 'again'))?.context[0]).toContain('出处变了：internal/a')
    put(e, 'internal/b.md', note('乙', {}, '别人再改\n'))
    await commitBrain(e)
    expect((await e.fire())?.context[0]).toContain('出处变了：internal/a')
  })

  test('巡检问题：过期、断链、没出处各一条，30 天内只派一次；取代断了不写目标；孤页不算', async () => {
    const e = await setup()
    const plan = (over: Record<string, unknown>, body?: string) =>
      doc(internalHeaderOf('plan', { workspace: WS, ...over }), body)
    put(e, 'internal/old.md', plan({ title: '旧计划', verified_on: '2026-01-02' }))
    put(e, 'internal/link.md', note('断链的', {}, '见 [[internal/gone]]\n'))
    put(e, 'internal/by.md', note('被取代的', { superseded_by: 'internal/hidden-one' }))
    put(
      e,
      'internal/bare.md',
      plan({ title: '没出处的', sources: ['research/demo/r-111111111111'] }),
    )
    put(e, 'internal/world.md', note('全局的', { workspace: undefined }, '见 [[internal/gone2]]\n'))
    await commitOn(e, '2026-12-01')
    const t = await e.fire()
    const text = t?.context.join('\n') ?? ''
    for (const line of [
      '过期：internal/old 很久没有核实过了，用 kb_get 看原条目',
      '断链：internal/link 里写的 internal/gone 找不到了，用 kb_get 看原条目',
      '断链：internal/by 里写的一条找不到了，用 kb_get 看原条目',
      '没出处：internal/bare 没有可用的出处，检索和 kb_get 都读不到它，要使用者处理',
    ])
      expect(t?.context).toContain(line)
    expect(text).not.toMatch(/hidden-one|孤页|internal\/world/)
    await e.nextDay(t)
    expect(await e.fire()).toBeNull()
    // 全局条目只归写着 ws/global 的规则。
    expect((await e.fire('world'))?.context).toEqual([
      '断链：internal/world 里写的 internal/gone2 找不到了，用 kb_get 看原条目',
    ])
    e.clock.advance(30 * DAY)
    expect((await e.fire())?.context.join('\n')).toContain('过期：internal/old')
  })

  test('取代的那条换了一个还是断的：是新的线索，任务里仍不写是哪一条', async () => {
    const e = await setup()
    const by = (id: string) => put(e, 'internal/by.md', note('被取代的', { superseded_by: id }))
    by('internal/gone-one')
    await commitBrain(e)
    const first = await e.fire()
    expect(first?.context).toHaveLength(1)
    by('internal/gone-two')
    await commitBrain(e)
    await e.nextDay(first)
    const second = await e.fire()
    expect(second?.context).toEqual(first?.context as string[])
    expect(second?.context.join()).not.toContain('gone')
    expect(second?.signals).not.toEqual(first?.signals)
  })

  test('读不到的条目里有两处断链：各算一条，同一批别的线索照常派', async () => {
    const e = await setup()
    const bare = internalHeaderOf('plan', {
      title: '没出处的',
      workspace: WS,
      sources: ['research/demo/r-111111111111'],
    })
    put(e, 'internal/bare.md', doc(bare, '见 [[internal/gone]] 和 [[internal/lost]]\n'))
    await commitBrain(e)
    await e.search(ONE, '没人写过的事')
    const t = await e.fire()
    const broken = '断链：internal/bare 里写的一条找不到了，检索和 kb_get 都读不到它，要使用者处理'
    expect(t?.context.filter((c) => c === broken)).toHaveLength(2)
    expect(t?.context).toContain('搜不到：「没人写过的事」')
    expect(new Set(t?.signals).size).toBe(t?.signals.length as number)
    await e.nextDay(t)
    expect(await e.fire()).toBeNull()
  })

  test('一批里有一条算不出标识、有两条重复：只影响它们自己', async () => {
    const e = await setup()
    put(e, 'internal/link.md', note('断链的', {}, '见 [[internal/gone]]\n'))
    await commitBrain(e)
    await e.search(ONE, '没人写过的事')
    const view = await readSignalView(e.home, localDate(new Date(T0)))
    const [issue] = view?.issues ?? []
    if (!view || !issue) throw new Error('没有巡检问题')
    const skipped: string[] = []
    const found = knowledgeSignals(
      // JSON 写不出来的目标：标识算不出来。
      { ...view, issues: [{ ...issue, target: 1n as never }, issue, issue] },
      e.store,
      {
        owner: { id: 'keeper', workspaces: [WS, GLOBAL], reads_external: false, can: [] },
        rule: 'tidy',
        workspace: WS,
        at: T0,
        skipped: (kind) => skipped.push(kind),
      },
    )
    expect(found.map((s) => [s.kind, s.ids.length])).toEqual([
      ['missed', 1],
      ['patrol', 1],
    ])
    expect(skipped).toEqual(['patrol'])
  })

  test('决策没达标：归条目现在的项目；条目不在了、达标的不算', async () => {
    const e = await setup()
    const judged = (n: number, decision: string, bad: number) => {
      const record = `oc-${String(n).padStart(12, '0')}`
      const fixed = { ...fixedOf({ record }), workspace: WS, decision }
      fixed.source = { ...fixed.source, workspace: WS }
      seedOutcome(e.store, {
        fixed,
        tallies: [tallied({ record, bad })],
        judged: { record, verdict: bad > 2 ? 'missed' : 'met', judged_on: '2026-12-23' },
      })
    }
    const decision = (id: string) =>
      put(
        e,
        `${id}.md`,
        doc(internalHeaderOf('decision', { title: id, workspace: WS, decided_on: '2026-12-01' })),
      )
    decision('internal/decisions/cache')
    decision('internal/decisions/fine')
    await commitOn(e, '2026-12-01')
    judged(1, 'internal/decisions/cache', 50)
    judged(2, 'internal/decisions/fine', 0)
    judged(3, 'internal/decisions/removed', 50)
    const context = (await e.fire())?.context ?? []
    expect(context.filter((c) => c.startsWith('没达标'))).toEqual([
      '没达标：决策 internal/decisions/cache 到期判定没有达标，用 kb_get 看它和它的成效',
    ])
  })
})

describe('派一次', () => {
  test('积压：14 条分两天派完，第三天不开；没写进去的不算派过', async () => {
    const e = await setup()
    for (let i = 0; i < 14; i++) await e.search(ONE, `第 ${i} 件没写过的事`)
    const first = await e.fire()
    expect(first?.context).toHaveLength(KNOWLEDGE_SIGNALS_MAX)
    // 上一张没做完，到点也不开。
    e.clock.advance(DAY)
    expect(await e.fire()).toBeNull()
    await e.nextDay(first)
    const second = await e.fire()
    expect(second?.context).toHaveLength(4)
    expect(new Set([...(first?.signals ?? []), ...(second?.signals ?? [])]).size).toBe(14)
    await e.nextDay(second)
    expect(await e.fire()).toBeNull()
    await e.nextDay()
    expect(await e.fire()).toBeNull()
  })

  test('两条规则各派各的；账本重建之后也不重复', async () => {
    const e = await setup()
    await e.search(ONE, '没人写过的事')
    const [mine, theirs] = [await e.fire(), await e.fire('second', 'again')]
    expect([mine?.signals, theirs?.signals]).toEqual([mine?.signals, mine?.signals])
    expect(mine?.signals).toHaveLength(1)
    await e.nextDay(mine, theirs)
    expect(e.store.rebuild().ok).toBe(true)
    expect([await e.fire(), await e.fire('second', 'again')]).toEqual([null, null])
  })

  test('次序：报上来的、退回的、搜不到的、巡检的；很长的查询截到上限', async () => {
    const e = await setup()
    put(e, 'internal/link.md', note('断链的', {}, '见 [[internal/gone]]\n'))
    await commitBrain(e)
    await e.search(ONE, `怎么 办\n${'很长的一句话'.repeat(20)}`)
    await returned(e)
    await handedIn(e, { knowledge: { problems: [{ kind: 'missing', note: '缺发票' }] } })
    const t = await e.fire()
    expect(t?.context.map((c) => c.split('：')[0])).toEqual([
      '报上来的问题',
      '被退回',
      '搜不到',
      '断链',
    ])
    expect(t?.context[2]).toMatch(/^搜不到：「怎么 办 很长.*…$/)
  })

  test('角色文件写坏了：不开、不写账本、不提醒，改好了照常派', async () => {
    const e = await setup()
    await e.search(ONE, '没人写过的事')
    writePrincipal(e.home, 'keeper', { ...ROLES.keeper.file, can: ['task_create'] })
    expect(await e.fire()).toBeNull()
    writePrincipal(e.home, 'keeper', ROLES.keeper.file)
    expect((await e.fire())?.context).toHaveLength(1)
  })

  test('读不到知识库：这次不开、不写账本，好了照常派', async () => {
    const e = await setup()
    await e.search(ONE, '没人写过的事')
    const dir = brainOf(e)
    renameSync(join(dir, '.git'), join(dir, 'git-away'))
    expect(await e.fire()).toBeNull()
    renameSync(join(dir, 'git-away'), join(dir, '.git'))
    expect((await e.fire())?.context).toHaveLength(1)
  })
})

describe('只给经手人看的任务（add-task-sharing-rules D4）', () => {
  /** 对话里派给 `one` 的一张，要本人看。 */
  async function privateTask(e: S) {
    const { deliverable } = await e.create()
    if (deliverable === null) throw new Error('没有约定')
    return taskFrom(e.store, `t-chat-${e.store.seq()}`, chatBasis, {
      workspace: WS,
      deliverable,
      assignee: 'one',
      by: 'role:several',
      owner_sign_off: true,
    })
  }
  const problem = { problems: [{ kind: 'missing', note: '没写抬头怎么改' }] }

  test('报上来的问题、被退回都不成线索；同样的事出在普通任务上照成', async () => {
    const e = await setup()
    const id = await privateTask(e)
    const r = await e.roleCall(ONE, 'POST', `/v1/tasks/${id}/report`, {
      claim_id: await claim(e, id, ONE),
      status: 'ready',
      summary: '做完了',
      fields: { output: '见共享文档' },
      knowledge: problem,
    })
    const submission_id = r.body.data.submission.submission_id
    expect(
      (await e.post(`/v1/tasks/${id}/return`, { submission_id, reason: '数字对不上' })).status,
    ).toBe(200)
    expect(await e.fire()).toBeNull()
    await returned(e, { knowledge: problem })
    const t = await e.fire()
    expect(t?.context).toHaveLength(2)
    expect(JSON.stringify(t?.payload).includes(id)).toBe(false)
  })

  test('手上有这样的任务时搜不到的不记，做完了照记', async () => {
    const e = await setup()
    const id = await privateTask(e)
    // 只指给它、还没领，和领着在做，都分不清是为哪件事搜的。
    await e.search(ONE, '还没领时搜的')
    await claim(e, id, ONE)
    await e.search(ONE, '做的时候搜的')
    expect(e.of('kb.missed')).toHaveLength(0)
    await e.post(`/v1/tasks/${id}/cancel`, {})
    await e.search(ONE, '做完以后搜的')
    expect(e.of('kb.missed')).toHaveLength(1)
  })
})
