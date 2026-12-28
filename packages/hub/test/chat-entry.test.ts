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
  type EntryPack,
  entryRule,
  jsonBytes,
  layoutChatPack,
  redactSecrets,
} from '@raindown/core'
import type { EntryService } from '../src/chat/types.ts'
import { talkBrief } from '../src/delivery/notes.ts'
import { talkTask } from '../src/ledger/brief-room.ts'
import type { HubTokenStore } from '../src/server/tokens.ts'
import { credsOf, FILES } from './chat-real.ts'
import { codeIn, DAY, entryRig, HERE, OTHER, send, sends, whichIn } from './entry-rig.ts'
import { must } from './ledger-helpers.ts'
import { credId, principalPath, writePrincipal } from './roles-fixtures.ts'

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
const READY = { status: 'ready', summary: '接手的那位改好了', fields: { output: '见合并记录' } }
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
    expect(pack.roster.map(([id]) => id)).toEqual(['demo-bot'])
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
          async pack(turn, base, rule) {
            const made = await real.pack(turn, base, rule)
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
          async pack(turn, base, rule) {
            const made = await real.pack(turn, base, rule)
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
      if (change === 'narrow') expect(ids).toEqual(['demo-bot', 'cc'])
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
    // 名单第一行是它自己，看得出来。
    expect(pack.roster[0]).toEqual(['demo-bot', '0/1', '你自己'])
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
    for (let i = 0; i < 20; i++)
      must(
        await (s.env.tokens as HubTokenStore).exclusive((tx) =>
          tx.issueRole({ role: `helper-with-long-name-${i}`, kind: 'automated' }),
        ),
      )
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
    expect(pack.roster_more).toBe(20 + 6 - ENTRY_ROSTER_MAX)
    expect(pack.roster[0]?.[2]).toBe('你自己')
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

describe('接活的看得出只做哪一份', () => {
  /** 总入口另写的标题，在任务说明里是上下文的第一条，写明是谁写的。 */
  const only = (title: string) =>
    `要求是使用者对总入口说的原话。你只做这一份（标题是总入口写的，不是使用者写的；和原话冲突时以原话为准）：${title}`

  test('一句话拆成两份：各自的说明写着原话和自己那一份；重读、读合同都一样', async () => {
    const s = await start()
    const text = '让两个人各写一版道歉信给我挑，各写各的，不要互相看。'
    const { pack } = await s.taken(text)
    const titles = ['独立起草一版道歉信（一）', '独立起草一版道歉信（二）']
    must2(
      await s.route(pack, [
        send([1], 'aa', { title: titles[0] }),
        send([1], 'dd', { title: titles[1] }),
      ]),
    )
    for (const [i, who] of (['aa', 'dd'] as const).entries()) {
      const { brief } = (await s.next(who)) as unknown as { brief: Record<string, unknown> }
      const note = only(titles[i] as string)
      expect([brief.goal, brief.context]).toEqual([text, [{ text: note, truncated: false }]])
      expect([brief.context_omitted, String(brief.more).includes('不用再读')]).toEqual([0, true])
      const read = async (query = '') =>
        (await s.env.roleCall(credsOf(who)[0], 'GET', `/v1/tasks/${brief.id}${query}`)).body.data
      expect((await read()).context).toEqual(brief.context)
      expect(await read('?section=contract')).toMatchObject({ goal: text, context: [note] })
    }
  })

  test('bot 自己起的、使用者转成任务的、口头交代没有标题的：上下文里什么都不多', async () => {
    const s = await start()
    await s.say('写一段介绍', undefined, 'aa')
    const own = await s.next('aa')
    const started = await s.report(own, { status: 'start', summary: '写介绍' }, 'aa')
    must2(started)
    const { chat_id } = await s.say('再写一段', undefined, 'dd')
    const { seen } = s.view(chat_id)
    must(await s.chat.toTask({ chat_id, msgs: [1], to: 'dd', seen, key: 't' }))
    const relayed = await s.relay({ assignee: 'dd', context: ['给老客户看'] })
    const ids: [string, string, string[]][] = [
      ['aa', started.body.data.task_id, []],
      ['dd', s.view(chat_id).cards[0]?.task.id as string, []],
      ['dd', relayed.body.data.task.id, ['给老客户看']],
    ]
    for (const [who, id, context] of ids) {
      const read = async (query = '') =>
        (await s.env.roleCall(credsOf(who)[0], 'GET', `/v1/tasks/${id}${query}`)).body.data
      expect((await read()).context).toEqual(context.map((t) => ({ text: t, truncated: false })))
      expect((await read('?section=contract')).context).toEqual(context)
    }
  })

  test('来历里有外部内容的：标题只有接活的那位看得到，不能读外部内容的看不到', async () => {
    const s = await start()
    const { chat_id } = await s.say('看看反馈', undefined, 'bb')
    const read = await s.next('bb')
    must2(await s.report(read, { status: 'reply', summary: '外面写来的' }, 'bb'))
    must(
      s.store.append(
        {
          type: 'chat.sent',
          workspace: HERE,
          payload: {
            chat_id,
            turn_id: 'q-00000000000000e2',
            to: 'demo-bot',
            msgs: [3],
            refs: [2],
            key: `k:${'d'.repeat(64)}`,
          },
        },
        { actor: 'user', texts: [{ chat_id, n: 3, text: '整理一下', external: false }] },
      ),
    )
    const title = '标题里抄了外面的话'
    must2(await s.route(await s.next(), [send([3], 'bb', { readonly: true, title })]))
    const id = s.view(chat_id).cards[0]?.task.id
    const show = async (who: string, query = '') =>
      (await s.env.roleCall(credsOf(who)[0], 'GET', `/v1/tasks/${id}${query}`)).text
    for (const query of ['', '?section=contract']) {
      expect(await show('bb', query)).toContain(only(title))
      expect(await show('aa', query)).not.toContain(title)
    }
  })
})

describe('别的 bot 写的字先遮蔽再给', () => {
  /** 按键名认出来的疑似密码：写的时候收下，给别人看之前遮住。运行时拼，免得被当成真的。 */
  const raw = ['password', 'exampleOnly123'].join('=')
  const masked = (text: string) => {
    expect(text).toContain('[REDACTED:assignment]')
    expect(text).not.toContain('exampleOnly123')
  }
  const reads = async (s: Awaited<ReturnType<typeof start>>, who: string, id: string) => {
    const get = async (query: string) =>
      (await s.env.roleCall(credsOf(who)[0], 'GET', `/v1/tasks/${query}`)).text
    masked(await get(id))
    masked(await get(`${id}?section=contract`))
  }

  test('派活的标题：领取、重读、读合同都遮住，试排用的也是遮住的', async () => {
    const s = await start()
    const { pack, chat_id } = await s.taken('登录一下看看')
    must2(await s.route(pack, [send([1], 'aa', { title: `登录 ${raw}` })]))
    masked(JSON.stringify(await s.next('aa')))
    const id = s.view(chat_id).cards[0]?.task.id as string
    await reads(s, 'aa', id)
    masked(String(talkTask(s.store.taskEvents(id)).title_note))
  })

  test('在别处转告的要求和补充：领取、重读、合同、清单都遮住；使用者自己写的一字不动', async () => {
    const s = await start()
    const relayed = await s.relay({ goal: `登录 ${raw}`, context: [`旧的 ${raw}`] })
    const id = relayed.body.data.task.id as string
    const task = talkTask(s.store.taskEvents(id))
    masked(task.goal)
    masked(String(task.context?.[0]))
    masked(JSON.stringify(await s.next('aa')))
    await reads(s, 'aa', id)
    masked((await s.env.roleCall(credsOf('aa')[0], 'GET', '/v1/tasks?mine=true')).text)

    const own = await s.env.create({ workspace: HERE, assignee: 'dd', goal: `登录 ${raw}` })
    const show = await s.env.roleCall(credsOf('dd')[0], 'GET', `/v1/tasks/${own.id}`)
    expect(show.body.data.goal).toBe(`登录 ${raw}`)
  })

  test('在别处转告的写到快放不下：按遮蔽后的长度收，建得成的都领得到、读得全', async () => {
    const s = await start()
    const got: boolean[] = []
    for (const n of [40, 100, 140, 180, 200]) {
      const goal = Array.from({ length: n }, () => raw).join(' ')
      const r = await s.relay({ goal })
      got.push(r.body.ok)
      if (!r.body.ok) {
        expect(r.body.error.code).toBe('task_too_long')
        continue
      }
      const pack = await s.next('aa')
      const { id } = r.body.data.task
      const { goal: shown } = (pack as unknown as { brief: { goal: string } }).brief
      expect(redactSecrets(goal)).toStartWith(shown)
      const full = await s.env.roleCall(credsOf('aa')[0], 'GET', `/v1/tasks/${id}?section=contract`)
      expect(full.body.data.goal).toBe(redactSecrets(goal))
      expect((await s.env.post(`/v1/tasks/${id}/cancel`, {})).status).toBe(200)
    }
    expect([got[0], got.at(-1)]).toEqual([true, false])
  })

  test('转给另一个 bot 看的回话：领取和翻看都遮住；使用者说的、它自己说的不动', async () => {
    const s = await start()
    const { chat_id } = await s.say(`我的 ${raw}`, undefined, 'aa')
    must2(await s.report(await s.next('aa'), { status: 'reply', summary: `用 ${raw}` }, 'aa'))
    const move = async (to: string, refs: number[]) =>
      must(await s.chat.send({ workspace: HERE, to, chat_id, text: '你看呢', key: s.key(), refs }))
    await move('dd', [1, 2])
    const pack = await s.next('dd')
    const lines = pack.material as [string, string][]
    expect(lines[0]).toEqual(['owner', `我的 ${raw}`])
    masked(String(lines[1]?.[1]))
    const page = await s.env.roleCall(credsOf('dd')[0], 'GET', `/v1/tasks/${pack.id}?part=1`)
    masked(JSON.stringify(page.body.data.material[1]))
    await move('aa', [2])
    expect((await s.next('aa')).material).toEqual([['me', `用 ${raw}`]])
  })

  test('转手以后，前一个 bot 申请点头时写的遮住；申请的那个自己看到的是原样', async () => {
    const s = await start()
    const { id } = await s.env.create({ workspace: HERE, assignee: 'aa' })
    const { claim } = (await s.call('aa', `/v1/tasks/${id}/claim`)).body.data
    const did = [{ action: 'publish', target: 'demo-app', detail: `用 ${raw}` }]
    must2(
      await s.report(
        { id, claim_id: claim.claim_id },
        { status: 'approval', summary: '要发布', did, idempotency_key: 'ap' },
        'aa',
      ),
    )
    const events = s.store.taskEvents(id)
    const seen = (claimant: string) =>
      JSON.stringify(talkBrief({ claim_id: claim.claim_id, claimant }, events, 8000))
    expect(seen('role:aa')).toContain(raw)
    masked(seen('role:dd'))
  })
})

describe('名单', () => {
  test('写出谁收不到通知，登记了就不写；点名给它的照派', async () => {
    const s = await start()
    const { pack } = await s.taken('做一件')
    expect(pack.roster).toContainEqual(['cc', '0/1', '写文案，收不到通知'])
    expect(pack.roster).toContainEqual(['aa', '0/1', '查订单'])
    must2(await s.route(pack, [send([1], 'cc')]))
    s.role('cc', { wake: FILES.aa.wake })
    await s.say('再做一件')
    expect((await s.next()).roster).toContainEqual(['cc', '0/1', '写文案'])
  })

  test('从来没有凭据的、凭据全撤了的不在名单里，也派不过去；还剩一份的照旧；设置不变', async () => {
    const s = await start()
    writePrincipal(s.env.home, 'no-cred', { ...FILES.aa, name: '没接过' } as typeof FILES.aa)
    must(await s.save({ can_send_to: ['aa', 'cc', 'dd', 'no-cred'] }))
    const setting = await s.entry.setting(HERE)
    const revoke = async (id: string, nth: 0 | 1) =>
      must((await s.env.tokens?.revoke(credId(credsOf(id)[nth]))) as never)
    await revoke('aa', 0)
    for (const nth of [0, 1] as const) await revoke('dd', nth)
    const { pack } = await s.taken('做一件')
    expect(pack.roster.map(([id]) => id)).toEqual(['demo-bot', 'aa', 'cc'])
    expect('roster_more' in pack).toBe(false)
    for (const to of ['no-cred', 'dd']) {
      const r = await s.nothing(() => s.route(pack, [send([1], to)]))
      expect([codeIn(r), whichIn(r)]).toEqual(['route_rejected', [1]])
      expect(codeIn(await s.nothing(() => s.relay({ assignee: to })))).toBe('invalid_arguments')
    }
    expect(await s.entry.setting(HERE)).toEqual(setting)
  })
})

describe('不自己动手', () => {
  test('没写明收得懂的客户端：排版时就没有这一段，前文和名单说明不为它让位', async () => {
    const s = await start()
    for (let i = 0; i < 15; i++) {
      const id = `helper-with-long-name-${i}`
      writePrincipal(s.env.home, id, {
        name: `负责很多很多事情的第 ${i} 个帮手，名字长得很`,
        kind: 'automated',
        workspaces: [HERE],
      })
      must(
        await (s.env.tokens as HubTokenStore).exclusive((tx) =>
          tx.issueRole({ role: id, kind: 'automated' }),
        ),
      )
    }
    const { chat_id, pack } = await s.taken('前文')
    must2(await s.report(pack, { status: 'reply', summary: '收到' }))
    await s.say(`${'话'.repeat(1600)}${'😀'.repeat(400)}`, chat_id)
    const old = await s.next()
    expect('rule' in old).toBe(false)
    expect(old.before).toEqual([
      ['owner', '前文'],
      ['me', '收到'],
    ])
    expect(old.roster.every((line) => line.length === 3)).toBe(true)
    expect(jsonBytes(old)).toBeLessThanOrEqual(CHAT_PACK_MAX_BYTES)
    // 同一轮带上这一段就放不下了：正好验到让位。
    const again = await s.call('demo-bot', `/v1/tasks/${old.id}/claim`, { rule: true })
    expect(again.body.data.rule).toBe(entryRule(60))
    expect(again.body.data.before).toBeUndefined()
  })

  test('新客户端的每一包都写着这条规矩，带着它自己的领取时长；旧会话、普通 bot、暂停了的都没有', async () => {
    const s = await start()
    const claim = async (
      who: string,
      path = '/v1/tasks/claim-next',
      body: object = { rule: true },
    ) => (await s.call(who, path, body)).body.data as EntryPack
    await s.say('把首页的错字改了')
    const first = await claim('demo-bot')
    expect(first.rule).toBe(entryRule(60))
    for (const word of [
      'reply',
      'dispatch',
      'to 写你自己',
      'blocked',
      'ready',
      'ask',
      '60 分钟',
      '接手的人',
    ])
      expect(first.rule).toContain(word)
    // 接手同一轮也在；已经开着的旧会话不会带 `rule`，多一项它就读不懂整包。
    const path = `/v1/tasks/${first.id}/claim`
    const { rule, ...rest } = await claim('demo-bot', path)
    expect(rule).toBe(first.rule)
    const old = await claim('demo-bot', path, {})
    expect(old).toEqual({ ...rest, claim_id: old.claim_id } as EntryPack)
    s.role('demo-bot', { claim_minutes: 300 })
    expect((await claim('demo-bot', path)).rule).toContain('300 分钟')
    must(await s.save({ paused: true }))
    expect('rule' in (await claim('demo-bot', path))).toBe(false)
    await s.say('在吗', undefined, 'aa')
    expect('rule' in (await claim('aa'))).toBe(false)
  })

  test('接下再转交：换会话带编号再领就重新计时，几个小时后照样交得上；过了时间的交不上，等使用者安排', async () => {
    const s = await start()
    const begin = async () => {
      const { pack } = await s.taken('把首页的错字改了')
      const r = await s.route(pack, [send([1], 'demo-bot', { title: '改首页错字' })])
      must2(r)
      return { id: r.body.data.task_id as string, claim_id: r.body.data.claim_id as string }
    }
    const long = await begin()
    let { claim_id } = long
    for (const nth of [1, 0, 1, 0] as const) {
      s.advance(50 * 60_000)
      const r = await s.call('demo-bot', `/v1/tasks/${long.id}/claim`, {}, nth)
      must2(r)
      claim_id = r.body.data.claim.claim_id
    }
    s.advance(50 * 60_000)
    must2(await s.report({ id: long.id, claim_id }, READY))

    const late = await begin()
    s.advance(61 * 60_000)
    const r = await s.report(late, READY)
    expect(codeIn(r)).toBe('claim_inactive')
    expect(s.store.getTask(late.id)).toMatchObject({
      status: 'blocked',
      blocked: { reason: 'claim_expired' },
    })
    expect(codeIn(await s.call('demo-bot', `/v1/tasks/${late.id}/claim`))).toBe('claim_inactive')
  })
})

describe('派给自己', () => {
  const own = (n: number, title = `第 ${n} 件`, more: object = {}) =>
    send([n], 'demo-bot', { title, ...more })
  /** 收得懂几张的回执。 */
  const MANY = { tasks: true }
  type S = Awaited<ReturnType<typeof start>>
  const states = (s: S, chat_id: string) =>
    s.view(chat_id).cards.map((c) => [c.task.assignee, c.task.status])
  const wakes = (s: S, id: string) =>
    s.store.taskEvents(id).filter((e) => (e.payload as { wake_plan?: unknown }).wake_plan)

  test('两张都给自己：有空位的当场领走、不通知它自己，没空位的排队；重发、重启都不变；手上的交了再领下一张', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('改错字', '补说明')
    const actions = [own(1, '改错字'), own(2, '补说明')]
    const more = { ...MANY, idempotency_key: 'r' }
    const first = await s.route(pack, actions, more)
    must2(first)
    const [a, b] = first.body.data.tasks
    expect([a, b]).toEqual([
      { title: '改错字', task_id: expect.any(String), claim_id: expect.any(String) },
      { title: '补说明', task_id: expect.any(String), note: '手上的交了再领' },
    ])
    expect('task_id' in first.body.data).toBe(false)
    expect(s.store.activeClaim(a.task_id)?.claim_id).toBe(a.claim_id)
    expect(states(s, chat_id)).toEqual([
      ['demo-bot', 'running'],
      ['demo-bot', 'queued'],
    ])
    expect(s.store.taskEvents(a.task_id)[0]).toMatchObject({
      actor: 'role:demo-bot',
      payload: {
        contract: { goal: '改错字', assignee: 'demo-bot' },
        basis: { kind: 'chat', chat_id, msgs: [1], via: 'entry' },
      },
    })
    expect([wakes(s, a.task_id).length, wakes(s, b.task_id).length]).toEqual([0, 1])
    const again = () => s.nothing(() => s.route(pack, actions, more))
    expect((await again()).text).toBe(first.text)
    must(s.store.rebuild())
    expect((await again()).text).toBe(first.text)
    expect(s.view(chat_id).cards).toHaveLength(2)

    must2(await s.report({ id: a.task_id, claim_id: a.claim_id }, READY))
    expect(JSON.stringify(await s.next())).toContain(b.task_id)
    expect(s.store.activeClaim(b.task_id)).not.toBeNull()
  })

  test('一张自己、一张别人，再回一句：一次写下，回执只带自己那张', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('改错字', '查退款', '现在几点')
    const r = await s.route(pack, [
      own(1, '改错字'),
      send([2], 'aa'),
      { op: 'reply', msgs: [3], text: '三点' },
    ])
    must2(r)
    expect(states(s, chat_id)).toEqual([
      ['demo-bot', 'running'],
      ['aa', 'queued'],
    ])
    const [mine] = s.view(chat_id).cards
    expect(r.body.data).toMatchObject({ task_id: mine?.task.id, claim_id: expect.any(String) })
    expect('tasks' in r.body.data).toBe(false)
    expect(s.view(chat_id).messages.at(-1)?.text).toBe('三点')
  })

  test('同时做两张的，手上有一张：派两张给自己，领走一张、排一张；同一批里先停掉手上的，空出来的也用上', async () => {
    const s = await start()
    s.role('demo-bot', { max_active: 2 })
    const { chat_id, pack } = await s.taken('第一件')
    must2(await s.route(pack, [own(1)]))
    await s.say('第二件', chat_id)
    await s.say('第三件', chat_id)
    must2(await s.route(await s.next(), [own(2), own(3)], MANY))
    expect(states(s, chat_id).map(([, st]) => st)).toEqual(['running', 'running', 'queued'])

    const [one] = s.view(chat_id).cards
    const { n } = await s.say('第一件不要了，换成第四件', chat_id)
    const r = await s.route(await s.next(), [
      { op: 'stop', msgs: [n], task: one?.task.id },
      own(n, '第四件'),
    ])
    must2(r)
    expect(r.body.data.claim_id).toBeString()
    expect(states(s, chat_id).map(([, st]) => st)).toEqual([
      'cancelled',
      'running',
      'queued',
      'running',
    ])
  })

  test('第三张不成立：整批不写，手上的名额也没占', async () => {
    const s = await start()
    const { pack } = await s.taken('一', '二', '三')
    const r = await s.nothing(() => s.route(pack, [own(1), own(2), send([3], 'nobody')], MANY))
    expect([codeIn(r), whichIn(r)]).toEqual(['route_rejected', [3]])
    const ok = await s.route(pack, [own(1), own(2), own(3)], MANY)
    must2(ok)
    expect(ok.body.data.tasks.map((t: { claim_id?: string }) => t.claim_id !== undefined)).toEqual([
      true,
      false,
      false,
    ])
  })

  test('升级前开的会话收不懂几张：写之前就退回，说清怎么办；一张照收', async () => {
    const s = await start()
    const { pack } = await s.taken('一', '二')
    const r = await s.nothing(() => s.route(pack, [own(1), own(2)]))
    expect(codeIn(r)).toBe('invalid_arguments')
    expect(r.body.error?.message).toContain('重开会话')
    must2(await s.route(pack, [own(1), send([2], 'aa')]))
  })

  test('已经接成了几张，旧会话重发：拿到它读得懂的普通回执，不多建；收得懂的再发照旧取回编号', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('一', '二')
    const actions = [own(1), own(2)]
    const first = await s.route(pack, actions, { ...MANY, idempotency_key: 'r' })
    must2(first)
    const { tasks, ...plain } = first.body.data
    expect(tasks).toHaveLength(2)
    const old = await s.nothing(() => s.route(pack, actions, { idempotency_key: 'r' }))
    must2(old)
    expect(old.body.data).toEqual(plain)
    const again = await s.nothing(() => s.route(pack, actions, { ...MANY, idempotency_key: 'r' }))
    expect(again.text).toBe(first.text)
    expect(s.view(chat_id).cards).toHaveLength(2)
  })

  test('按普通 bot 领走以后又成了总入口：start 不收，请它先回话；下一轮就能派给自己', async () => {
    const s = await start()
    must(await s.save({ paused: true }))
    const { chat_id, pack } = await s.taken('写介绍')
    expect(pack.kind as string).toBe('chat')
    must(await s.save())
    const r = await s.nothing(() => s.report(pack, { status: 'start', summary: '写介绍' }))
    expect(codeIn(r)).toBe('invalid_arguments')
    expect(r.body.error?.message).toContain('先用 reply 回话，请使用者再说一句')
    must2(await s.report(pack, { status: 'reply', summary: '请再说一句' }))
    const { n } = await s.say('写介绍', chat_id)
    must2(await s.route(await s.next(), [own(n)]))
    expect(states(s, chat_id)).toEqual([['demo-bot', 'running']])
  })

  test('总入口暂停以后，旧会话一次给自己接两张：说的是暂停了，不是重开会话', async () => {
    const s = await start()
    const { pack } = await s.taken('一', '二')
    must(await s.save({ paused: true }))
    for (const more of [{}, MANY])
      expect(codeIn(await s.nothing(() => s.route(pack, [own(1), own(2)], more)))).toBe('not_entry')
  })

  test('下一轮看得到、补得进、停得掉；补进后没看就交被退回，看过再交', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('写介绍')
    const made = (await s.route(pack, [own(1, '写介绍')])).body.data
    const mine = { id: made.task_id as string, claim_id: made.claim_id as string }
    const { n } = await s.say('再加一段', chat_id)
    const next = await s.next()
    expect(next.roster[0]).toEqual(['demo-bot', '1/1', '你自己'])
    expect(next.tasks).toEqual([[mine.id, 'demo-bot', '工作中', '写介绍']])
    must2(await s.route(next, [{ op: 'attach', msgs: [n], task: mine.id }]))
    const no = await s.nothing(() => s.report(mine, READY))
    expect(codeIn(no)).toBe('notes_unread')
    const { seen_note } = (no.body.error as { details: { seen_note: string } }).details
    must2(await s.report(mine, { ...READY, seen_note }))

    const other = await s.taken('写公告')
    const task = (await s.route(other.pack, [own(1, '写公告')])).body.data.task_id as string
    const { n: m } = await s.say('停掉', other.chat_id)
    must2(await s.route(await s.next(), [{ op: 'stop', msgs: [m], task }]))
    expect(states(s, other.chat_id)).toEqual([['demo-bot', 'cancelled']])
  })

  test('手上那张刚变过：和派给别人的一样，补和停都退回重看', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('写介绍')
    const { task_id, claim_id } = (await s.route(pack, [own(1)])).body.data
    const { n } = await s.say('停掉', chat_id)
    const next = await s.next()
    must2(await s.report({ id: task_id, claim_id }, READY))
    for (const op of ['attach', 'stop'])
      expect(codeIn(await s.nothing(() => s.route(next, [{ op, msgs: [n], task: task_id }])))).toBe(
        'route_rejected',
      )
  })

  test('还不是总入口时用 start 起的那张：当上以后看得到、补得进、停得掉', async () => {
    const s = await start()
    must(await s.save({ role: null }))
    const { chat_id, pack } = await s.taken('写介绍')
    expect(pack.kind as string).toBe('chat')
    const old = await s.report(pack, { status: 'start', summary: '写介绍' })
    must2(old)
    const task = old.body.data.task_id as string
    expect(s.store.taskEvents(task)[0]?.payload).toMatchObject({ basis: { via: 'self' } })
    must(await s.save())
    const { n } = await s.say('再加一段', chat_id)
    const next = await s.next()
    expect(next.tasks).toEqual([[task, 'demo-bot', '工作中', '写介绍']])
    must2(await s.route(next, [{ op: 'attach', msgs: [n], task }]))
    const { n: m } = await s.say('停掉', chat_id)
    must2(await s.route(await s.next(), [{ op: 'stop', msgs: [m], task }]))
    expect(states(s, chat_id)).toEqual([['demo-bot', 'cancelled']])
  })

  test('来历里有外部内容、它不能读的：不收，说清为什么', async () => {
    const s = await start()
    const { chat_id } = await s.say('看看反馈', undefined, 'bb')
    must2(await s.report(await s.next('bb'), { status: 'reply', summary: '外面写的' }, 'bb'))
    must(
      s.store.append(
        {
          type: 'chat.sent',
          workspace: HERE,
          payload: {
            chat_id,
            turn_id: 'q-00000000000000e2',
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
    for (const more of [{}, { readonly: true }]) {
      const r = await s.nothing(() => s.route(pack, [own(3, '整理', more)]))
      expect([codeIn(r), whichIn(r)]).toEqual(['route_rejected', [1]])
      expect(r.body.error?.message).toContain('有外部内容，你接不了')
    }
  })

  test('总入口回 start：不收，写明用 route、to 写自己；建任务指给自己也不收', async () => {
    const s = await start()
    const { pack } = await s.taken('写介绍')
    const r = await s.nothing(() => s.report(pack, { status: 'start', summary: '写介绍' }))
    expect(codeIn(r)).toBe('invalid_arguments')
    expect(r.body.error?.message).toContain('用 route，dispatch 的 to 写你自己')
    expect(codeIn(await s.nothing(() => s.relay({ assignee: 'demo-bot' })))).toBe(
      'invalid_arguments',
    )
    must2(await s.route(pack, [own(1)]))
  })

  test('转给别人以后重发：不给那张的编号，也不再建', async () => {
    const s = await start()
    const { chat_id, pack } = await s.taken('一', '二')
    const actions = [own(1), own(2)]
    const more = { ...MANY, idempotency_key: 'r' }
    const first = (await s.route(pack, actions, more)).body.data
    const [a, b] = first.tasks
    must(
      s.store.append(
        {
          type: 'task.handed_off',
          task_id: a.task_id,
          workspace: HERE,
          payload: {
            mode: 'reassign',
            from_claim_id: a.claim_id,
            previous_claim_id: a.claim_id,
            previous_claimant: 'role:demo-bot',
            stop_confirmed_claim_id: a.claim_id,
            to_claim: {
              claim_id: 'c-00000000000000f1',
              claimant: 'role:aa',
              due_at: '2026-01-02T00:00:00.000Z',
            },
          },
        },
        { actor: 'user' },
      ),
    )
    const again = await s.nothing(() => s.route(pack, actions, more))
    must2(again)
    expect(again.body.data.tasks).toEqual([b])
    expect(s.view(chat_id).cards).toHaveLength(2)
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

  test('漏了一句、不在这一轮的、名单外的、不存在的：整批不做，写明第几个；说明里没有别人的标识', async () => {
    const s = await start()
    must(await s.save({ can_send_to: ['aa', 'bb'] }))
    const { pack } = await s.taken('一', '二', '三')
    const cases: [object[], (number | null)[]][] = [
      [[send([1, 2])], [null]],
      [[send([1, 2, 3, 99])], [null]],
      [[send([1, 2]), send([3], 'cc')], [2]],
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
    // 不在名单里的、没有的，说的都一样。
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
