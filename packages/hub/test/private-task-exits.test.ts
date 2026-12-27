import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  briefHistoryPageSchema,
  canUnboundSeeTask,
  git,
  raindownPaths,
  roleActor,
  suggestionDigest,
  taskBriefSchema,
  withoutOptionLabels,
} from '@raindown/core'
import type { EventInput } from '../src/index.ts'
import { deliveryEnv, type Env, type ResponseJson, WS } from './delivery-fixtures.ts'
import { ensureRunsOf } from './flow-ledger-fixtures.ts'
import { claimIdOf, deliveryContractOf, deliveryDrafts, must } from './ledger-helpers.ts'
import { credId } from './roles-fixtures.ts'
import { sseReader, testToken } from './server-fixtures.ts'
import { createdDraft } from './wake-ledger-fixtures.ts'

/**
 * 只给经手人看的任务从别的路漏不漏（add-task-sharing-rules D4；role-visibility）：没有绑定角色的会话、
 * 换手之后的历史和说明、读到一半时换手。经真实路由。
 */

const CRED = { aa: 21, bb: 22 } as const
type Role = keyof typeof CRED
const extraRoles = Object.fromEntries(
  Object.entries(CRED).map(([id, c]) => [
    id,
    {
      file: {
        kind: 'automated' as const,
        name: id,
        workspaces: [WS],
        can: ['task_propose'],
        claim_minutes: 60,
        max_active: 20,
      },
      creds: [c],
    },
  ]),
)
let n = 0
const SOURCES = {
  对话: () => ({ kind: 'chat', chat_id: `h-${'0'.repeat(16)}`, msgs: [++n], via: 'owner' }),
  工作流: () => ({
    kind: 'flow',
    run_id: `r-${(++n).toString(16).padStart(16, '0')}`,
    step: 'draft',
    seat: 1,
    round: 1,
    inputs: [],
    missing: [],
  }),
  别处交代: () => ({ kind: 'relayed', entry: 'demo-bot' }),
} as const
type Source = keyof typeof SOURCES
const PRIVATE = ['对话', '工作流'] as const

const newId = () => `t-20261228-000000-${(++n).toString(16).padStart(6, '0')}`
function put(e: Env, source: Source | null, over: { contract?: object; payload?: object } = {}) {
  const id = newId()
  const draft = createdDraft(id, { ws: WS })
  const made = {
    ...draft,
    payload: {
      ...(draft.payload as object),
      ...over.payload,
      contract: {
        ...deliveryContractOf({ workspace: WS, assignee: 'aa', goal: `目标 ${id}` }),
        ...over.contract,
      },
      ...(source ? { basis: SOURCES[source]() } : {}),
      ...(source === '工作流' ? { readonly: true } : {}),
    },
  } as EventInput
  ensureRunsOf(e.store, made)
  must(
    e.store.append(made, {
      actor: source === '工作流' ? 'hub' : source === '别处交代' ? 'role:demo-bot' : 'user',
    }),
  )
  return id
}
const cred = (role: Role) =>
  ({ id: credId(CRED[role]), role_id: role, kind: 'automated', delegate: false }) as const
const due = (e: Env) =>
  new Date(Date.parse(e.store.latestEvent()?.ts ?? '') + 3_600_000).toISOString()
const write = (e: Env, id: string, actor: string, type: string, payload: object) =>
  must(e.store.append({ type, task_id: id, workspace: WS, payload } as EventInput, { actor }))
function claim(e: Env, id: string, role: Role) {
  const claim_id = claimIdOf(++n)
  write(e, id, roleActor(role), 'task.claimed', {
    claim_id,
    claimant: roleActor(role),
    credential: cred(role),
    due_at: due(e),
  })
  return claim_id
}
/** 换个会话接着做，得到新编号。 */
function reclaim(e: Env, id: string, role: Role) {
  const claim_id = claimIdOf(++n)
  write(e, id, roleActor(role), 'task.reclaimed', {
    from_claim_id: e.store.activeClaim(id)?.claim_id,
    claim_id,
    claimant: roleActor(role),
    credential: cred(role),
    due_at: due(e),
  })
  return claim_id
}
function handoff(e: Env, id: string, to: Role) {
  const prev = e.store.taskClaims(id).at(-1)
  write(e, id, 'user', 'task.handed_off', {
    mode: 'reassign',
    from_claim_id: e.store.activeClaim(id)?.claim_id ?? null,
    previous_claim_id: prev?.claim_id ?? null,
    previous_claimant: prev?.claimant ?? null,
    stop_confirmed_claim_id: e.store.handoffStopClaim(id),
    to_claim: { claim_id: claimIdOf(++n), claimant: roleActor(to), due_at: due(e) },
  })
}
const draftsOf = (id: string) => deliveryDrafts(id, { ws: WS, claim: claimIdOf(1) })
/** 提问并由本人回答；经真实的回答入口。 */
function ask(e: Env, id: string, role: Role, text: string, labels: readonly string[]) {
  const d = draftsOf(id)['task.blocked:question'].payload
  write(e, id, roleActor(role), 'task.blocked', {
    ...d,
    message: text,
    question: {
      text,
      options: labels.map((label) => ({ label, description: `说明${label}` })),
      recommended: labels[0],
    },
  })
  return e.store.latestTaskEvent(id, 'task.blocked')?.seq as number
}
const answer = (e: Env, id: string, block_seq: number, text: string) =>
  must(e.tasks.replyTask(id, { block_seq, text }, { actor: 'user' }))

const MISSING = 't-20261228-999999-ffffff'
const as = (actor: string) => ({ 'X-Raindown-Actor': actor })
const listed = (r: { body: ResponseJson }): string[] =>
  r.body.data.tasks.map((t: { id: string }) => t.id)

describe('没有绑定角色的会话', () => {
  let e: Env
  const visible: string[] = []
  const hidden: string[] = []
  const other = (path: string) => e.call('GET', path, undefined, as('claude'))
  beforeAll(async () => {
    e = await deliveryEnv({ roles: true, extraRoles, reactor: true, boundToken: 30 })
    visible.push(put(e, null), put(e, '别处交代'))
    for (const s of [...PRIVATE, ...PRIVATE]) hidden.push(put(e, s))
  })
  afterAll(() => e.cleanup())

  test('列表：先排除再分页，按状态、阶段、父任务筛都没有；本人照旧全有，普通任务照旧看得到', async () => {
    // 私有的 4 张更新，不先排除的话第一页两张都是它们。
    expect(listed(await other('/v1/tasks?limit=2'))).toEqual([...visible].reverse())
    expect(listed(await other('/v1/tasks?limit=1&offset=1'))).toEqual([visible[0] as string])
    for (const q of ['status=queued', `workspace=${WS}`])
      expect(listed(await other(`/v1/tasks?${q}`)).sort()).toEqual([...visible].sort())
    const own = listed(await e.call('GET', '/v1/tasks'))
    expect([...visible, ...hidden].every((id) => own.includes(id))).toBe(true)

    // 挂在私有任务下面的普通任务：看得到，但不写父任务是谁，按那张父任务也筛不出来。
    const parent = hidden[0] as string
    const child = put(e, null, { contract: { parent } })
    const pages = [
      await other('/v1/tasks'),
      await other(`/v1/tasks/${child}`),
      await other(`/v1/tasks/${child}?section=events`),
    ]
    expect(pages.map((p) => [p.status, JSON.stringify(p.body).includes(child)])).toEqual(
      Array(3).fill([200, true]),
    )
    expect(pages.some((p) => JSON.stringify(p.body).includes(parent))).toBe(false)
    expect(listed(await other(`/v1/tasks?parent=${parent}`))).toEqual([])
    expect(listed(await e.call('GET', `/v1/tasks?parent=${parent}`))).toEqual([child])
  })

  test('详情各分段、取消、领取、上报、重试：和不存在的逐字节相同；普通任务照旧', async () => {
    const calls: [string, 'GET' | 'POST', string][] = [
      ['详情', 'GET', ''],
      ...['summary', 'events', 'replies'].map(
        (s) => [s, 'GET', `?section=${s}`] as [string, 'GET', string],
      ),
      ['取消', 'POST', '/cancel'],
      ['领取', 'POST', '/claim'],
      ['上报', 'POST', '/report'],
      ['重试', 'POST', '/retry'],
    ]
    const seq = e.store.seq()
    const wrong: string[] = []
    for (const [what, method, tail] of calls) {
      const at = (id: string) =>
        e.call(method, `/v1/tasks/${id}${tail}`, method === 'POST' ? {} : undefined, as('claude'))
      const missing = await at(MISSING)
      expect(missing.status).toBeGreaterThanOrEqual(400)
      for (const id of hidden) {
        const r = await at(id)
        const text = JSON.stringify(r.body).replaceAll(id, MISSING)
        if (r.status !== missing.status || text !== JSON.stringify(missing.body)) wrong.push(what)
      }
      if (method === 'GET') expect((await at(visible[0] as string)).status).toBe(200)
    }
    expect([wrong, e.store.seq()]).toEqual([[], seq])
  })

  test('事件流：补发和实时都没有私有任务的事件，也没有提到它的别的事件；普通任务的都在，本人的一条不少', async () => {
    const suggest = (from_task: string, i: number) => {
      const content = {
        workspace: WS,
        by: 'aa',
        kind: 'task' as const,
        task: { goal: `从任务里来的 ${from_task}` },
        why: '还差一步',
        touches: ['config'] as ['config'],
        from_task,
      }
      must(
        e.store.append(
          {
            type: 'suggestion.created',
            workspace: WS,
            payload: {
              id: `sg-${i.toString(16).padStart(12, '0')}`,
              ...content,
              digest: suggestionDigest(content),
            },
          } as EventInput,
          { actor: 'role:aa' },
        ),
      )
    }
    suggest(hidden[1] as string, 1)
    suggest(visible[0] as string, 2)
    const open = async (actor: string) =>
      sseReader(
        await e.app.request('/v1/events?after=0', {
          headers: { Authorization: `Bearer ${testToken}`, ...as(actor) },
        }),
      )
    /** 一直读到最后那张普通任务的建单为止。 */
    const until = async (stream: ReturnType<typeof sseReader>, last: string) => {
      let text = ''
      while (!text.includes(`"task_id":"${last}"`)) text += `${await stream.next()}\n`
      return text
    }
    const [unbound, own] = [await open('claude'), await open('user')]
    try {
      const marker = put(e, null)
      const early = [await until(unbound, marker), await until(own, marker)]
      // 连着的时候再来：私有的一张、普通的一张。
      const live = [put(e, '对话'), put(e, '工作流')]
      const last = put(e, null)
      const late = [await until(unbound, last), await until(own, last)]
      const all = [early[0], late[0]].join('')
      expect([...hidden, ...live].filter((id) => all.includes(id))).toEqual([])
      expect([...visible, marker, last].filter((id) => !all.includes(id))).toEqual([])
      expect(all).toContain(`从任务里来的 ${visible[0]}`)
      expect(hidden.every((id) => early[1]?.includes(id))).toBe(true)
      expect(live.every((id) => late[1]?.includes(id))).toBe(true)
    } finally {
      await unbound.cancel()
      await own.cancel()
    }
  })

  test('收件箱：私有任务的提醒、出自它的建议都没有，收起按不存在；日报条目里去掉它那几行，普通任务的照旧', async () => {
    const [secret, plain] = [put(e, '工作流'), put(e, null)]
    for (const id of [secret, plain]) {
      claim(e, id, 'aa')
      ask(e, id, 'aa', `要不要 ${id}`, ['要', '不要'])
    }
    const itemOf = (id: string) => `sug.${id}`
    // 只进日报的两条提醒，标题里有任务目标。
    for (const id of [secret, plain])
      must(
        e.store.append(
          {
            type: 'inbox.item_created',
            task_id: id,
            workspace: WS,
            payload: {
              item_id: `sug.${id}`,
              level: 'digest',
              source: 'pick',
              source_ref: id,
              title: `没人来领：只在标题里 ${id === secret ? '甲事' : '乙事'}`,
              body: '正文',
              actions: [],
            },
          } as EventInput,
          { actor: 'hub' },
        ),
      )
    expect(await e.reports.fire(e.clock.peek() + 24 * 60 * 60 * 1000)).toBe(true)
    // 卡住的提醒由反应器开。
    expect(e.store.listInboxItems({ task_id: secret, source: 'task' })).toHaveLength(1)
    const own = JSON.stringify((await e.call('GET', '/v1/inbox')).body)
    expect(['甲事', '乙事', `要不要 ${secret}`].filter((s) => !own.includes(s))).toEqual([])
    const r = await other('/v1/inbox')
    const seen = JSON.stringify(r.body)
    expect(r.status).toBe(200)
    expect([secret, '甲事', ...hidden].filter((s) => seen.includes(s))).toEqual([])
    const report = (r.body.data.items as { id: string; body: string }[]).find((i) =>
      i.id.startsWith('rpt.'),
    )
    expect(report?.body).toContain('乙事')
    expect(seen).toContain(`要不要 ${plain}`)
    const dismiss = (id: string) =>
      e.call('POST', `/v1/inbox/${id}/act`, { action: 'dismiss' }, as('claude'))
    const [gone, missing] = [await dismiss(itemOf(secret)), await dismiss('sug.none')]
    expect([gone.status, gone.body]).toEqual([missing.status, missing.body])
    expect((await dismiss(itemOf(plain))).body.error.code).toBe('user_only')
  })

  test('SQL 和 canUnboundSeeTask 是同一条规则', async () => {
    const all = e.store.listTasks({ limit: -1 }).map((t) => t.id)
    const byRule = all.filter((id) => {
      const found = e.store.roleTaskLookup(id)
      return found !== null && canUnboundSeeTask(found.task)
    })
    expect(e.store.listTasks({ unbound: true, limit: -1 }).map((t) => t.id)).toEqual(byRule)
    expect(byRule.length).toBeLessThan(all.length)
  })
})

describe('换手之后', () => {
  let e: Env
  beforeAll(async () => {
    e = await deliveryEnv({ roles: true, extraRoles })
  })
  afterAll(() => e.cleanup())
  const read = async (id: string) => {
    const get = (q: string) => e.roleCall(CRED.bb, 'GET', `/v1/tasks/${id}${q}`)
    const [brief, history] = [await get(''), await get('?section=history')]
    expect([brief.status, history.status]).toEqual([200, 200])
    taskBriefSchema.parse(brief.body.data)
    briefHistoryPageSchema.parse(history.body.data)
    return { brief: brief.body.data, text: `${brief.text}\n${history.text}` }
  }

  test.each(PRIVATE)('%s：接手得来的编号不再出现，转手和到期两种引用都是', async (source) => {
    const id = put(e, source)
    claim(e, id, 'aa')
    const first = reclaim(e, id, 'aa')
    handoff(e, id, 'bb')
    expect((await read(id)).text).not.toContain(first)

    // 到期：中枢写的到期记录引用的也是接手来的编号。
    const late = put(e, source)
    claim(e, late, 'aa')
    const second = reclaim(e, late, 'aa')
    const c = e.store.activeClaim(late)
    e.clock.advance(2 * 3_600_000)
    write(e, late, 'hub', 'task.claim_expired', { claim_id: second, due_at: c?.due_at })
    handoff(e, late, 'bb')
    const { text } = await read(late)
    expect(text).toContain('task.claim_expired')
    expect(text).not.toContain(second)
  })

  test('本人点选的答复：工作流里换成第几项，补充的话和本人自己写的照旧；对话的不变', async () => {
    const [one, two] = ['保留旧的那一套', '全部换成新的']
    const cases: [reply: string, shown: string][] = [
      [two, '我选择上一个问题的第 2 项'],
      [`${two}，不过先别发`, '我选择上一个问题的第 2 项，不过先别发'],
      [`先等等\n${one}`, '先等等\n我选择上一个问题的第 1 项'],
      ['你自己看着办', '你自己看着办'],
    ]
    for (const [reply, shown] of cases) {
      for (const source of PRIVATE) {
        const id = put(e, source)
        claim(e, id, 'aa')
        answer(e, id, ask(e, id, 'aa', '怎么改', [one, two]), reply)
        handoff(e, id, 'bb')
        const { brief, text } = await read(id)
        expect([source, brief.pinned.last_answer.text]).toEqual([
          source,
          source === '工作流' ? shown : reply,
        ])
        if (source === '工作流') expect([one, two].filter((s) => text.includes(s))).toEqual([])
      }
    }
  })

  test('自己问的，选项照旧；答给前一个人的不算答了它自己那一问', async () => {
    const id = put(e, '工作流')
    claim(e, id, 'aa')
    handoff(e, id, 'bb')
    const own = ask(e, id, 'bb', 'bb 自己问的', ['左边', '右边'])
    handoff(e, id, 'aa')
    answer(e, id, ask(e, id, 'aa', 'aa 问的', ['上面', '下面']), '下面')
    handoff(e, id, 'bb')
    const { brief, text } = await read(id)
    expect(brief.pinned.open_question).toMatchObject({ seq: own, text: 'bb 自己问的' })
    expect(brief.pinned.last_answer.text).toBe('我选择上一个问题的第 2 项')
    expect(text).not.toContain('下面')
    answer(e, id, ask(e, id, 'bb', '再问一次', ['左边', '右边']), '右边')
    expect((await read(id)).brief.pinned.last_answer.text).toBe('右边')
  })

  test('选项怎么认：长的先比，一行里连着写的是自己的话', () => {
    const labels = ['三家', '三家都要', '1']
    const cases = {
      三家都要: '我选择上一个问题的第 2 项',
      '三家 再加一家': '我选择上一个问题的第 1 项 再加一家',
      三家公司都不行: '三家公司都不行',
      我想要三家: '我想要三家',
      '1.5 倍': '1.5 倍',
      '1': '我选择上一个问题的第 3 项',
    }
    for (const [text, want] of Object.entries(cases))
      expect(withoutOptionLabels(text, labels)).toBe(want)
    expect(withoutOptionLabels('照旧', [])).toBe('照旧')
  })
})

/** 每次请求认证读一次角色文件，读完再核时读第二次：第二次读完的那一刻换手，之后没有别的等待。 */
describe('读到一半换手', () => {
  let e: Env
  let reads = 0
  let swap: (() => void) | null = null
  beforeAll(async () => {
    e = await deliveryEnv({
      roles: true,
      extraRoles,
      afterPrincipalRead: async (id) => {
        if (id === 'aa' && swap !== null && ++reads === 2) {
          swap()
          swap = null
        }
      },
    })
    const dir = join(raindownPaths(e.home).brain, 'skills', 'hello')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      '---\nname: hello\ndescription: 打个招呼\n---\n固定的那一版\n',
    )
    const brain = raindownPaths(e.home).brain
    expect((await git(brain, ['add', '-A'])).code).toBe(0)
    const who = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
    const c = await git(brain, [...who, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x'])
    expect(c.code).toBe(0)
  })
  afterAll(() => e.cleanup())

  const READS: Record<string, (id: string) => ReturnType<Env['roleCall']>> = {
    说明: (id) => e.roleCall(CRED.aa, 'GET', `/v1/tasks/${id}`),
    历史: (id) => e.roleCall(CRED.aa, 'GET', `/v1/tasks/${id}?section=history`),
    合同: (id) => e.roleCall(CRED.aa, 'GET', `/v1/tasks/${id}?section=contract`),
    固定技能: (id) => e.roleCall(CRED.aa, 'POST', '/v1/kb/get', { id: 'skills/hello', task: id }),
  }
  test.each(Object.keys(READS))('%s：换走了按不存在返回；普通任务换走照旧给', async (what) => {
    const plain = await e.create({ skills: ['hello'] })
    const created = e.store.latestTaskEvent(plain.id, 'task.created')
    if (created?.type !== 'task.created') throw new Error('没有建单事件')
    const { knowledge } = created.payload
    expect(knowledge?.skills.map((s) => s.id)).toEqual(['skills/hello'])
    const go = READS[what] as (typeof READS)[string]
    for (const source of [...PRIVATE, null]) {
      const id = put(e, source, { payload: { knowledge }, contract: { skills: ['hello'] } })
      claim(e, id, 'aa')
      expect((await go(id)).status).toBe(200)
      reads = 0
      swap = () => handoff(e, id, 'bb')
      const during = await go(id)
      expect(swap === null).toBe(true)
      const missing = await go(MISSING)
      expect([source, during.status]).toEqual([source, source === null ? 200 : 404])
      if (source !== null) expect(during.text.replaceAll(id, MISSING)).toBe(missing.text)
      // 看完就取消，免得占名额。
      must(e.store.append(draftsOf(id)['task.cancelled'], { actor: 'user' }))
    }
  })
})
