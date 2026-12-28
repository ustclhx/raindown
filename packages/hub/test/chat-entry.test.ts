import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync } from 'node:fs'
import {
  CHAT_EXTERNAL_HIDDEN,
  CHAT_PACK_MAX_BYTES,
  CHAT_TEXT_MAX,
  DELIVERY_GOAL_MAX,
  ENTRY_DAILY_CHAT_MAX,
  ENTRY_HELD_CHARS_MAX,
  ENTRY_ROSTER_MAX,
  ENTRY_TASKS_MAX,
  jsonBytes,
  layoutChatPack,
} from '@raindown/core'
import type { EntryService } from '../src/chat/types.ts'
import { codeIn, DAY, entryRig, HERE, OTHER, send, sends, whichIn } from './entry-rig.ts'
import { must } from './ledger-helpers.ts'
import { principalPath, writePrincipal } from './roles-fixtures.ts'

/** 真的总入口（add-conversation 4.1–4.3，project-entry 的场景）。每一类拒绝都核过账本里一条都没多。 */

setDefaultTimeout(30_000)

const closes: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})
const start = async (o: Parameters<typeof entryRig>[0] = {}) => {
  const s = await entryRig(o)
  closes.push(s.close)
  return s
}
const ask = (msgs: number[]) => ({ op: 'ask', msgs, text: '哪一个？' })
const ignore = (msgs: number[]) => ({ op: 'ignore', msgs })

describe('设置', () => {
  test('换一个总入口：原来那个不能再派，派出去的照常；设置写在项目文件里', async () => {
    const s = await start()
    const { pack, chat_id } = await s.withTask()
    s.role('dd', { can: ['task_create'] })
    must(await s.save({ role: 'dd' }))
    expect(s.entry.usable(HERE)).toEqual({ role: 'dd', deliverable: 'general' })
    expect(codeIn(await s.nothing(() => s.route(pack, [send([3], 'cc')])))).toBe('not_entry')
    expect(codeIn(await s.nothing(() => s.relay()))).toBe('not_entry')
    expect(s.view(chat_id).cards[0]?.task.status).toBe('queued')
  })

  test('条件不再满足：按没有总入口处理，写明原因；恢复了就又能用', async () => {
    const s = await start()
    const cases: [() => void, string, string][] = [
      [() => s.role('demo-bot', { can: [] }), 'no_task_create', '总管 没有开“建任务”'],
      [() => s.role('demo-bot', { workspaces: [OTHER] }), 'not_in_project', '总管 不能进'],
      [
        () => s.role('demo-bot', { can: [], reads_external: true }),
        'reads_external',
        '总管 能读外部内容',
      ],
      [() => rmSync(principalPath(s.env.home, 'demo-bot')), 'role_missing', '不在了'],
    ]
    for (const [change, code, words] of cases) {
      change()
      const now = await s.entry.setting(HERE)
      expect(now?.problem?.code).toBe(code as never)
      expect(now?.problem?.message).toContain(words)
      expect(now?.problem?.message).not.toContain('demo-bot')
      expect(s.entry.usable(HERE)).toBeNull()
      s.role('demo-bot', {})
      expect(s.entry.usable(HERE)?.role).toBe('demo-bot')
    }
  })

  test('不够格的、派给自己的、名单里有进不来的、没有的约定：不保存，设置不变', async () => {
    const s = await start()
    const before = await s.entry.setting(HERE)
    for (const more of [
      { role: 'aa' },
      { role: 'nobody' },
      { can_send_to: ['demo-bot', 'aa'] },
      { can_send_to: ['aa', 'nobody'] },
      { can_send_to: [] },
      { can_send_to: ['aa', 'aa'] },
      { deliverable: 'nothing' },
    ]) {
      const r = await s.save(more)
      expect(r.ok ? 'ok' : r.error.code).toBe('invalid_arguments')
    }
    expect(await s.entry.setting(HERE)).toEqual(before)
  })

  test('看到的不是最新的：保存、暂停、取消都不照做', async () => {
    const s = await start()
    const old = await s.entry.version(HERE)
    must(await s.save({ can_send_to: ['aa'] }))
    const now = await s.entry.setting(HERE)
    const base = { can_send_to: null, deliverable: null, paused: false }
    for (const i of [
      { ...base, role: 'demo-bot' },
      { ...base, role: 'demo-bot', paused: true },
      { ...base, role: null },
    ]) {
      const r = await s.entry.save(HERE, i, old)
      expect(r.ok ? 'ok' : r.error.code).toBe('chat_changed')
    }
    expect(await s.entry.setting(HERE)).toEqual(now)
  })

  test('名单里的都离开了：直接保存不生效，选了都能派才变成全部', async () => {
    const s = await start()
    must(await s.save({ can_send_to: ['aa'] }))
    s.role('aa', { workspaces: [OTHER] })
    const now = await s.entry.setting(HERE)
    const r = await s.save({ can_send_to: ['aa'] })
    expect([r.ok, r.ok ? '' : r.error.code]).toEqual([false, 'invalid_arguments'])
    expect(await s.entry.setting(HERE)).toEqual(now)
    await s.say('派一下')
    const pack = await s.next()
    expect(pack.roster).toEqual([])
    expect(codeIn(await s.nothing(() => s.route(pack, [send([1], 'cc')])))).toBe('route_rejected')
    must(await s.save())
    must2(await s.route(pack, [send([1], 'cc')]))
  })

  test('取走以后暂停、换人、取消：派和起任务都不行，直接回话照收', async () => {
    const s = await start()
    s.role('dd', { can: ['task_create'] })
    for (const more of [{ paused: true }, { role: 'dd' }, { role: null }]) {
      must(await s.save())
      const { pack } = await s.taken('做一件')
      must(await s.save(more))
      for (const body of [
        { status: 'route', summary: '派', actions: [send([1])] },
        { status: 'start', summary: '做' },
      ])
        expect(codeIn(await s.nothing(() => s.report(pack, body)))).toBe('not_entry')
      must2(await s.report(pack, { status: 'reply', summary: '好' }))
    }
  })

  test('一个角色是几个项目的总入口，各设各的', async () => {
    const s = await start()
    must(await s.save({ paused: true }, OTHER))
    expect(s.entry.usable(OTHER)).toBeNull()
    expect(s.entry.usable(HERE)?.role).toBe('demo-bot')
    must(await s.save({ role: null }))
    expect(await s.entry.setting(HERE)).toBeNull()
    expect(await s.entry.setting(OTHER)).toMatchObject({ role: 'demo-bot', paused: true })
  })
})

describe('那一包', () => {
  test('内容给出之前暂停了、换了人：拿到普通的一包，没有名单', async () => {
    for (const more of [{ paused: true }, { role: 'dd' }]) {
      let during: (() => unknown) | null = null
      const s = await start({
        wrap: (real): EntryService => ({
          ...real,
          async pack(turn, base) {
            const made = await real.pack(turn, base)
            await during?.()
            return made
          },
        }),
      })
      s.role('dd', { can: ['task_create'] })
      await s.say('派一下')
      during = async () => {
        during = null
        must(await s.save(more))
      }
      const pack = await s.next()
      expect([String(pack.kind), 'roster' in pack, 'tasks' in pack]).toEqual(['chat', false, false])
    }
  })

  test('组好以后、给出去之前收窄了范围、移走了人、名额变了：给出去的是新的', async () => {
    for (const change of ['narrow', 'left', 'gone'] as const) {
      let during: (() => unknown) | null = null
      const s = await start({
        wrap: (real): EntryService => ({
          ...real,
          async pack(turn, base) {
            const made = await real.pack(turn, base)
            await during?.()
            return made
          },
        }),
      })
      await s.say('派一下')
      during = async () => {
        during = null
        if (change === 'narrow') must(await s.save({ can_send_to: ['cc'] }))
        if (change === 'left') s.role('aa', { workspaces: [OTHER] })
        if (change === 'gone') rmSync(principalPath(s.env.home, 'aa'))
      }
      const pack = await s.next()
      const ids = pack.roster.map(([id]) => id)
      expect(ids).not.toContain('aa')
      if (change === 'narrow') expect(ids).toEqual(['cc'])
    }
  })

  test('名单写手上几张和上限，任务看不到也算；只列它自己派的，换过人的不给上一任派的', async () => {
    const s = await start()
    // 使用者另派给 aa 一张，正在做：总入口看不到，但占着名额。
    const own = await s.env.create({ workspace: OTHER, assignee: 'aa' })
    must2(await s.call('aa', `/v1/tasks/${own.id}/claim`))
    const { pack, task, chat_id } = await s.withTask()
    expect(pack.roster).toContainEqual(['aa', '1/1', '查订单'])
    expect(pack.tasks).toEqual([[task, 'aa', '待领', '做事']])
    expect(JSON.stringify(pack)).not.toContain(own.id)
    expect(JSON.stringify(pack)).not.toContain('demo-bot')
    // 换成 dd，再换回来。
    must2(await s.report(pack, { status: 'reply', summary: '好' }))
    s.role('dd', { can: ['task_create'] })
    must(await s.save({ role: 'dd' }))
    await s.say('接着办', chat_id, 'dd')
    const theirs = await s.next('dd')
    expect([theirs.kind, 'tasks' in theirs]).toEqual(['entry', false])
    const stop = [{ op: 'stop', msgs: theirs.owner.map(([n]) => n), task }]
    const r = await s.nothing(() =>
      s.report(theirs, { status: 'route', summary: '停', actions: stop }, 'dd'),
    )
    expect(codeIn(r)).toBe('route_rejected')
  })

  test('结束一天以上的不列；标题来自外部内容的换成占位', async () => {
    const s = await start()
    const { chat_id, pack, task } = await s.withTask()
    must2(await s.route(pack, [{ op: 'stop', msgs: [2], task }]))
    await s.say('在吗', chat_id)
    const soon = await s.next()
    expect(soon.tasks).toEqual([[task, 'aa', '已停', '做事']])
    must2(await s.report(soon, { status: 'reply', summary: '在' }))
    s.advance(DAY + 1000)
    await s.say('在吗', chat_id)
    expect('tasks' in (await s.next())).toBe(false)
  })

  test('依据的话带着外部内容：派出的任务来历照实记，标题和正文在它的返回里都不出现', async () => {
    const s = await start()
    const SECRETLY = '外面写来的原文'
    const { chat_id } = await s.say('看看反馈', undefined, 'bb')
    const read = await s.next('bb')
    must2(await s.report(read, { status: 'reply', summary: SECRETLY }, 'bb'))
    // 页面上转不给它：直接写进账本，核它派出去的来历。
    must(
      s.store.append(
        {
          type: 'chat.sent',
          workspace: HERE,
          payload: {
            chat_id,
            turn_id: 'q-00000000000000e1',
            to: 'demo-bot',
            msgs: [3],
            refs: [2],
            key: `k:${'e'.repeat(64)}`,
          },
        },
        { actor: 'user', texts: [{ chat_id, n: 3, text: '整理一下', external: false }] },
      ),
    )
    const pack = await s.next()
    expect(JSON.stringify(pack)).toContain(CHAT_EXTERNAL_HIDDEN)
    // 不能读外部内容的接不了；没写只读的也不行。
    for (const a of [send([3], 'aa', { readonly: true }), send([3], 'bb')])
      expect(codeIn(await s.nothing(() => s.route(pack, [a])))).toBe('route_rejected')
    const secretTitle = '标题里抄了外面的话'
    const done = await s.route(pack, [send([3], 'bb', { readonly: true, title: secretTitle })])
    must2(done)
    const id = s.view(chat_id).cards[0]?.task.id as string
    expect(s.store.taskEvents(id)[0]?.payload).toMatchObject({
      provenance: { external: true, via: ['role:bb'] },
      readonly: true,
    })
    await s.say('怎么样了', chat_id)
    const after = await s.next()
    expect(after.tasks?.[0]).toEqual([id, 'bb', '待领', CHAT_EXTERNAL_HIDDEN])
    for (const r of [pack, done.body, after]) {
      expect(JSON.stringify(r)).not.toContain(SECRETLY)
    }
    expect(JSON.stringify(after)).not.toContain(secretTitle)
  })

  test('使用者的话放满、15 人、15 张任务：不超过 8192 字节，话一字不缩，多的写还有几个', async () => {
    const s = await start()
    for (let i = 0; i < 20; i++)
      writePrincipal(s.env.home, `helper-with-long-name-${i}`, {
        name: `负责很多很多事情的第 ${i} 个帮手，名字长得很`,
        kind: 'automated',
        workspaces: [HERE],
      })
    let chat_id: string | undefined
    // 四轮派 20 张。
    for (let i = 0; i < 4; i++) {
      chat_id = (await s.say(`第 ${i} 件`, chat_id)).chat_id
      const pack = await s.next()
      const n = pack.owner.map(([m]) => m)
      const sends = [0, 1, 2, 3, 4].map((x) =>
        send(n, `helper-with-long-name-${x}`, { title: '名字很长的一件事情要做完它才行啊' }),
      )
      must2(await s.route(pack, sends))
    }
    const texts = Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(100, '话'))
    for (const t of texts) await s.say(t, chat_id)
    const pack = await s.next()
    expect(jsonBytes(pack)).toBeLessThanOrEqual(CHAT_PACK_MAX_BYTES)
    expect(pack.owner.map(([, t]) => t)).toEqual(texts)
    expect(pack.roster).toHaveLength(ENTRY_ROSTER_MAX)
    expect(pack.roster_more).toBe(20 + 5 - ENTRY_ROSTER_MAX)
    expect((pack.tasks?.length ?? 0) + (pack.tasks_more ?? 0)).toBe(20)
    expect(pack.tasks?.length).toBeLessThanOrEqual(ENTRY_TASKS_MAX)
    // 就是 `layoutChatPack` 收的，再收一遍不变。
    expect(layoutChatPack(pack)).toEqual(pack)
  }, 30_000)

  test('先发再撤：原来那次作废，再领拿到两句；换一份会话来领，名单和任务照样完整', async () => {
    const s = await start()
    const { chat_id, pack, task } = await s.withTask('发公告')
    await s.say('先别发', chat_id)
    expect(codeIn(await s.nothing(() => s.route(pack, [send([3], 'aa')])))).toBe('claim_inactive')
    const again = await s.next('demo-bot', 1)
    expect(again.owner.map(([, t]) => t)).toEqual(['发公告', '先别发'])
    expect(again.roster).toEqual(pack.roster)
    expect(again.tasks?.map(([id]) => id)).toEqual([task])
  })
})

describe('一次回完', () => {
  test('拆给两个人：要求是整句原话，各带通知，约定照项目的设置；原样重发回同一张回执', async () => {
    const s = await start()
    const text = '查昨天的退款，再起草一份公告，都别发出去'
    const { chat_id, pack } = await s.taken(text)
    const actions = [send([1], 'aa', { title: '查退款' }), send([1], 'dd', { sign_off: true })]
    const first = await s.route(pack, actions, { idempotency_key: 'r' })
    must2(first)
    for (const _ of [1, 2, 3])
      expect((await s.nothing(() => s.route(pack, actions, { idempotency_key: 'r' }))).text).toBe(
        first.text,
      )
    const cards = s.view(chat_id).cards
    expect(cards.map((c) => [c.task.assignee, c.task.contract.goal])).toEqual([
      ['aa', text],
      ['dd', text],
    ])
    const made = cards.map((c) => s.store.taskEvents(c.task.id)[0])
    expect(made).toMatchObject([
      {
        actor: 'role:demo-bot',
        payload: {
          contract: { owner_sign_off: false, title: '查退款', deliverable: 'general' },
          basis: { kind: 'chat', chat_id, msgs: [1], via: 'entry' },
          wake_plan: { role: 'aa' },
        },
      },
      { payload: { contract: { owner_sign_off: true }, wake_plan: { role: 'dd' } } },
    ])
    expect(new Set(cards.map((c) => c.task.id)).size).toBe(2)
  })

  test('漏了一句、不在这一轮的、名单外的、派给自己、不存在的：整批不做，写明第几个；说明里没有别人的标识', async () => {
    const s = await start()
    must(await s.save({ can_send_to: ['aa', 'bb'] }))
    const { pack } = await s.taken('一', '二', '三')
    const cases: [object[], (number | null)[]][] = [
      [[send([1, 2])], [null]],
      [[send([1, 2, 3, 99])], [null]],
      [[send([1, 2]), send([3], 'cc')], [2]],
      [[send([1, 2, 3], 'demo-bot')], [1]],
      [[send([1, 2, 3], 'nobody')], [1]],
      [
        [send([1, 2], 'bb'), send([3], 'cc')],
        [1, 2],
      ],
    ]
    const said = new Set<string>()
    for (const [actions, which] of cases) {
      const r = await s.nothing(() => s.route(pack, actions))
      expect([codeIn(r), whichIn(r)]).toEqual(['route_rejected', which])
      said.add(r.body.error?.message as string)
      expect(r.text).not.toMatch(/写文案|"cc"/)
    }
    // 不在名单里的、没有的、它自己，说的都一样。
    const same = (to: string) => s.route(pack, [send([1, 2, 3], to)]).then((r) => r.text)
    expect(await same('cc')).toBe(await same('nobody'))
    expect(await s.nothing(() => s.route(pack, [ask([1]), send([1, 2, 3])])).then(codeIn)).toBe(
      'invalid_arguments',
    )
    must2(await s.route(pack, [send([1, 2, 3])]))
  })

  test('标题和答的话里有密钥：不收，什么都没写', async () => {
    const s = await start()
    const { pack } = await s.taken('一')
    const secret = ['AKIA', 'Q7RT2XW9'.repeat(2)].join('')
    for (const a of [send([1], 'aa', { title: secret }), { op: 'reply', msgs: [1], text: secret }])
      expect(codeIn(await s.nothing(() => s.route(pack, [a])))).toBe('secret_detected')
  })

  test('补进和停掉：补的是整句原话，一次写下；停了的写明已停', async () => {
    const s = await start()
    const { chat_id, pack, task, n } = await s.withTask('也看看前天的')
    must2(await s.route(pack, [{ op: 'attach', msgs: [n], task }]))
    expect(s.view(chat_id).cards[0]?.notes).toMatchObject([{ text: '也看看前天的', from: 'entry' }])
    const { n: m } = await s.say('算了', chat_id)
    must2(await s.route(await s.next(), [{ op: 'stop', msgs: [m], task }]))
    expect(s.view(chat_id).cards[0]?.task.status).toBe('cancelled')
    expect(s.store.taskEvents(task).at(-1)).toMatchObject({
      type: 'task.cancelled',
      actor: 'role:demo-bot',
      payload: { basis: { chat_id, msgs: [m] } },
    })
  })

  test('那一包给出以后换人、退回、做完、到失败：补和停都整批不做，连同一批里派的也没有', async () => {
    const changes: Record<string, (s: Awaited<ReturnType<typeof start>>, task: string) => unknown> =
      {
        换人: (s, task) => s.owner.handOff(task, 'dd'),
        做完: async (s, task) => {
          must(await s.bot.startTask(task))
          must(await s.bot.submit(task, { summary: '好了' }))
        },
        没做成: async (s, task) => {
          must(await s.bot.startTask(task))
          must(await s.bot.failTask(task))
        },
        退回: async (s, task) => {
          must(await s.bot.startTask(task))
          must(await s.bot.submit(task, { summary: '好了' }))
          const [sub] = s.store.taskSubmissions(task)
          must(
            await s.env.delivery.returnTask(
              task,
              { submission_id: sub?.submission_id, reason: '重做' },
              { caller: { kind: 'user' } },
            ),
          )
        },
      }
    for (const [name, change] of Object.entries(changes)) {
      const s = await start()
      const { pack, task, n } = await s.withTask()
      await change(s, task)
      for (const op of ['attach', 'stop']) {
        const r = await s.nothing(() => s.route(pack, [send([n], 'cc'), { op, msgs: [n], task }]))
        expect([name, op, codeIn(r), whichIn(r)]).toEqual([name, op, 'route_rejected', [2]])
        expect(r.body.error?.message).toContain(task)
      }
    }
  }, 30_000)

  test('领之前就已经交了的：也不能补、不能停，写明已经交了', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('核对退款')
    must2(await s.route(pack, [send([1], 'aa', { sign_off: true })]))
    const task = s.view(chat_id).cards[0]?.task.id as string
    must(await s.bot.startTask(task))
    must(await s.bot.submit(task, { summary: '好了' }))
    await s.say('停', chat_id)
    const late = await s.next()
    expect(late.tasks).toEqual([[task, 'aa', '等人审阅', '做事']])
    const n = late.owner[0]?.[0] as number
    for (const op of ['attach', 'stop']) {
      const r = await s.nothing(() => s.route(late, [{ op, msgs: [n], task }]))
      expect(r.body.error?.message).toContain('已经交了')
    }
  })

  test('停错对象：使用者建的、别的对话派的、别的总入口派的、没有的，说的都一样', async () => {
    const s = await start()
    const own = await s.env.create({ workspace: HERE, assignee: 'aa' })
    const other = await s.withTask()
    must2(await s.report(other.pack, { status: 'reply', summary: '好' }))
    const { pack } = await s.taken('停掉')
    const said = new Set<string>()
    for (const task of [own.id, other.task, 't-20260101-000000-ffffff']) {
      const r = await s.nothing(() => s.route(pack, [{ op: 'stop', msgs: [1], task }]))
      expect(codeIn(r)).toBe('route_rejected')
      said.add(r.text)
    }
    expect(said.size).toBe(1)
    expect(s.store.getTask(own.id)?.status).toBe('queued')
  })

  test('先停再补不行；几次补话加起来放不下，写明是第几个、还剩多少', async () => {
    const s = await start()
    const { chat_id, task, n } = await s.withTask()
    const ns = [n]
    for (const more of ['再', '还', '又']) ns.push((await s.say(more, chat_id)).n)
    const pack = await s.next()
    const [stop, attach] = ['stop', 'attach'].map((op) => ({ op, msgs: ns, task }))
    const r = await s.nothing(() => s.route(pack, [stop, attach] as object[]))
    expect(whichIn(r)).toEqual([2])
    // 依据的句子各不一样的 11 次。
    const many = Array.from({ length: 11 }, (_, i) => ({
      ...attach,
      msgs: ns.filter((_, bit) => ((15 - i) >> bit) % 2 === 1),
    }))
    const full = await s.nothing(() => s.route(pack, many))
    expect(whichIn(full)).toEqual([11])
    expect(full.body.error?.details.problems[0].left).toEqual({ chars_left: 0 })
    must2(await s.route(pack, [...many.slice(0, 2), stop] as object[]))
  })

  test('问回来的：超过 10 句或 1000 字整批退回；和下一句一起给；重建以后每句的去向不变', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken(...Array.from({ length: 11 }, (_, i) => `第 ${i} 件`))
    const all = pack.owner.map(([n]) => n)
    expect(codeIn(await s.nothing(() => s.route(pack, [ask(all)])))).toBe('route_rejected')
    must2(await s.route(pack, [ask([1]), ignore([2]), send(all.slice(2))]))
    must(s.store.rebuild())
    await s.say('第一件', chat_id)
    const next = await s.next()
    expect(next.owner.map(([n]) => n)).toEqual([1, 13])
    expect(
      s
        .view(chat_id)
        .messages.filter((m) => m.ignored)
        .map((m) => m.n),
    ).toEqual([2])
    must2(await s.report(next, { status: 'reply', summary: '好' }))

    const long = await s.taken('长'.repeat(ENTRY_HELD_CHARS_MAX), '再一句')
    expect(codeIn(await s.nothing(() => s.route(long.pack, [ask([1, 2])])))).toBe('route_rejected')
    must2(await s.route(long.pack, [ask([1]), ignore([2])]))
  })

  test('问回来以后换了总入口：不带给新的那位', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('把那个改一下')
    must2(await s.route(pack, [ask([1])]))
    s.role('dd', { can: ['task_create'] })
    must(await s.save({ role: 'dd' }))
    await s.say('价格表', chat_id, 'dd')
    expect((await s.next('dd')).owner.map(([, t]) => t)).toEqual(['价格表'])
  })

  test('只有项目的约定、名额、角色算数：备料以后收窄了名单、移走了人、关了能力，整批不做', async () => {
    let during: (() => unknown) | null = null
    const s = await start({
      wrap: (real) => ({
        ...real,
        async route(...a) {
          const r = await real.route(...a)
          await during?.()
          return r
        },
      }),
    })
    const { pack } = await s.taken('一')
    const cases: [() => unknown, string][] = [
      [() => s.save({ can_send_to: ['cc'] }), 'route_rejected'],
      [() => s.role('aa', { workspaces: [OTHER] }), 'route_rejected'],
      [() => s.role('demo-bot', { can: [] }), 'not_entry'],
      [() => s.save({ paused: true }), 'not_entry'],
    ]
    for (const [change, code] of cases) {
      during = change
      expect(codeIn(await s.nothing(() => s.route(pack, [send([1])])))).toBe(code)
      during = null
      s.role('aa', {})
      s.role('demo-bot', {})
      must(await s.save())
    }
    must2(await s.route(pack, [send([1])]))
  })

  test('整句放不进一张任务说明的不会出现：一轮的话放满也派得出去', async () => {
    const s = await start()
    const { pack } = await s.taken('"\\'.repeat(CHAT_TEXT_MAX / 2))
    must2(await s.route(pack, [send([1])]))
  })

  test(`一天最多 ${ENTRY_DAILY_CHAT_MAX} 张，超过的那一批一张都不建；第二天恢复；使用者自己建不受影响`, async () => {
    const s = await start()
    let chat_id: string | undefined
    const five = async () => {
      chat_id = (await s.say('干活', chat_id)).chat_id
      const pack = await s.next()
      const n = pack.owner.map(([m]) => m)
      return { pack, n, five: sends(5, n) }
    }
    for (let i = 0; i < ENTRY_DAILY_CHAT_MAX / 5 - 1; i++) {
      const t = await five()
      must2(await s.route(t.pack, t.five))
    }
    const t = await five()
    must2(await s.route(t.pack, t.five.slice(0, 4)))
    const over = await five()
    const r = await s.nothing(() => s.route(over.pack, over.five.slice(0, 2)))
    expect([codeIn(r), r.body.error?.message]).toEqual([
      'dispatch_limit',
      expect.stringContaining('请使用者直接派'),
    ])
    must2(await s.route(over.pack, [send(over.n)]))
    expect((await s.entry.setting(HERE))?.today.chat).toBe(ENTRY_DAILY_CHAT_MAX)
    await s.env.create({ workspace: HERE, assignee: 'aa' })
    s.advance(DAY)
    const next = await five()
    must2(await s.route(next.pack, next.five))
  }, 30_000)
})

test('要求的上限够放一轮的话', () => {
  expect(DELIVERY_GOAL_MAX).toBeGreaterThanOrEqual(CHAT_TEXT_MAX)
})

function must2(r: { status: number; text: string }) {
  if (r.status >= 300) throw new Error(r.text)
}
