import { describe, expect, test } from 'bun:test'
import {
  CHAT_BEFORE_ITEMS_MAX,
  CHAT_BEFORE_MORE,
  CHAT_EXTERNAL_HIDDEN,
  CHAT_MSGS_MAX,
  CHAT_OPEN_CHARS_MAX,
  CHAT_PACK_MAX_BYTES,
  type ChatClaimData,
  chatClaimData,
  chatPage,
  chatReportData,
  ENTRY_DAILY_RELAYED_MAX,
  type EntryPack,
  type ImportantThing,
  type Result,
  roomLeft,
  routeRejected,
  type TaskView,
} from '@raindown/core'
import type { ChatService, ChatTurnView, EntryService } from '../src/chat/types.ts'
import type { ApprovalService, NoteService } from '../src/delivery/approval.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import { CHAT_FAKE, createChatFake } from './chat-fake.ts'

/**
 * `ChatService`、`EntryService`、点头和补话的约定（add-conversation 1.5）：同一组规则，真的和假的各过一遍。
 * 页面照假的做，两边答得一样，换过去才不用改。真的服务做好后，在 `subjects` 里加一行。
 * 起点：没有对话、没有总入口；角色和项目照 `CHAT_FAKE`，一个 bot 同时只做一张任务。
 */

interface Subject {
  chat: ChatService
  entry: EntryService
  approvals: ApprovalService
  notes: NoteService
  now(): number
  advance(ms: number): void
  bot: {
    caller(role: string): RoleCaller
    startTask(task_id: string): string
    /** 申请点头，返回点头编号。 */
    ask(task_id: string, thing: ImportantThing): string
    submit(task_id: string, summary: string): void
    /** 在别处口头交代来的一张。 */
    relay(role: string, workspace: string, assignee: string, goal: string): Result<TaskView>
  }
}
const subjects: Record<string, () => Promise<Subject>> = {
  假的: () => createChatFake({ seed: false }).ready,
}

const { entry: ENTRY_WS, plain: WS } = CHAT_FAKE.workspaces
const SECOND = 1000
const MINUTE = 60 * SECOND

const must = <T>(r: Result<T> | null): T => {
  if (r === null) throw new Error('什么也没有给')
  if (!r.ok) throw new Error(`${r.error.code}：${r.error.message}`)
  return r.data
}
const codeOf = (r: Result<unknown>) => (r.ok ? 'ok' : r.error.code)

for (const [name, make] of Object.entries(subjects)) {
  describe(name, () => {
    const start = async () => {
      const s = await make()
      let key = 0
      const say = async (to: string, text: string, chat_id?: string, workspace: string = WS) =>
        must(
          await s.chat.send({
            workspace,
            ...(chat_id === undefined ? {} : { chat_id }),
            to,
            text,
            key: `k-${++key}`,
          }),
        )
      const next = async (role: string, seen?: string): Promise<ChatClaimData> => {
        const got = must(s.chat.claimNext(s.bot.caller(role), s.now()))
        return chatClaimData.parse(must(await s.chat.pack(s.bot.caller(role), got.turn_id, seen)))
      }
      const report = (role: string, pack: { id: string; claim_id: string }, body: object) =>
        s.chat.report(s.bot.caller(role), pack.id, { claim_id: pack.claim_id, ...body })
      const reply = async (role: string, pack: ChatClaimData, summary: string) =>
        chatReportData.parse(must(await report(role, pack, { status: 'reply', summary })))
      const view = (chat_id: string) => must(s.chat.view(chat_id))
      const turn = (chat_id: string, turn_id: string) =>
        view(chat_id).turns.find((t) => t.turn_id === turn_id) as ChatTurnView
      /** 设好总入口，说几句，它领走。 */
      const withEntry = async (...texts: string[]) => {
        must(
          await s.entry.save(ENTRY_WS, {
            role: 'demo-bot',
            can_send_to: ['aa', 'bb'],
            deliverable: null,
            paused: false,
          }),
        )
        let chat_id: string | undefined
        for (const text of texts) chat_id = (await say('demo-bot', text, chat_id, ENTRY_WS)).chat_id
        return { chat_id: chat_id as string, pack: (await next('demo-bot')) as EntryPack }
      }
      const route = (pack: { id: string; claim_id: string }, actions: object[]) =>
        report('demo-bot', pack, { status: 'route', summary: '安排好了', actions })
      return { ...s, say, next, report, reply, view, turn, withEntry, route }
    }

    // ---------- 说一句话、取走 ----------

    test('没取走之前连着说的都进同一轮，只取一次；取走以后再说的是下一轮', async () => {
      const s = await start()
      const first = await s.say('aa', '第 1 句')
      for (let i = 2; i <= 5; i++) {
        const sent = await s.say('aa', `第 ${i} 句`, first.chat_id)
        expect(sent).toEqual({ chat_id: first.chat_id, turn_id: first.turn_id, n: i })
      }
      const pack = await s.next('aa')
      expect(pack.kind).toBe('chat')
      expect(pack.project).toBe(WS)
      expect(pack.owner.map(([n]) => n)).toEqual([1, 2, 3, 4, 5])
      expect(pack).not.toHaveProperty('before')
      const later = await s.say('aa', '补一句', first.chat_id)
      expect(later.turn_id).not.toBe(first.turn_id)
      // 正在回的那一轮不给第二份会话，等着的也要等它回完。
      expect(s.chat.claimNext(s.bot.caller('aa'), s.now())).toBeNull()
      expect((await s.reply('aa', pack, '好')).more).toBe(1)
      expect((await s.next('aa')).owner).toEqual([[6, '补一句']])
    })

    test('同一次提交重复送达只存一次', async () => {
      const s = await start()
      const sent = { workspace: WS, to: 'aa', text: '你好', key: 'same' }
      const [a, b] = [must(await s.chat.send(sent)), must(await s.chat.send(sent))]
      expect(b).toEqual(a)
      expect(s.view(a.chat_id).messages).toHaveLength(1)
      expect(s.chat.list()).toHaveLength(1)
    })

    test('一轮装不下时不收，写还能写多少；带密钥的不收', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '好'.repeat(CHAT_OPEN_CHARS_MAX - 10))
      const send = (text: string) =>
        s.chat.send({ workspace: WS, chat_id, to: 'aa', text, key: text })
      const long = await send('长'.repeat(11))
      expect(codeOf(long)).toBe('chat_full')
      if (!long.ok) expect(roomLeft.parse(long.error.details)).toEqual({ chars_left: 10 })
      expect(codeOf(await send('长'.repeat(10)))).toBe('ok')
      const key = {
        workspace: WS,
        to: 'aa',
        text: `密钥 ${['ghp', 'A1b2'.repeat(9)].join('_')}`,
        key: 'key',
      }
      expect(codeOf(await s.chat.send(key))).toBe('secret_detected')
      const many = await s.say('bb', '1')
      for (let i = 2; i <= CHAT_MSGS_MAX; i++) await s.say('bb', `${i}`, many.chat_id)
      const more = { workspace: WS, chat_id: many.chat_id, to: 'bb', text: '多一句', key: 'x' }
      expect(codeOf(await s.chat.send(more))).toBe('chat_full')
      expect(s.view(many.chat_id).messages).toHaveLength(CHAT_MSGS_MAX)
    })

    test('等着的时间分三档；到 10 分钟没回算没回成，能再问一次', async () => {
      const s = await start()
      const { chat_id, turn_id } = await s.say('aa', '在吗')
      const waited = () => s.turn(chat_id, turn_id).waited
      expect(waited()).toBe('ok')
      s.advance(90 * SECOND)
      expect(waited()).toBe('slow')
      s.advance(15 * MINUTE - 90 * SECOND)
      expect(waited()).toBe('overdue')
      const pack = await s.next('aa')
      expect(s.turn(chat_id, turn_id)).toMatchObject({ state: 'claimed', waited: 'ok' })
      s.advance(10 * MINUTE)
      const late = await s.report('aa', pack, { status: 'reply', summary: '来晚了' })
      expect(codeOf(late)).toBe('claim_inactive')
      expect(s.turn(chat_id, turn_id)).toMatchObject({ state: 'ended', how: 'expired' })
      expect(s.turn(chat_id, turn_id).reason).not.toBeNull()
      const seen = s.view(chat_id).seen
      const again = must(await s.chat.again({ turn_id, seen, key: 'again' }))
      expect(s.turn(chat_id, again.turn_id)).toMatchObject({
        state: 'waiting',
        msgs: [1],
        from_turn: { turn_id, why: 'again' },
      })
      expect((await s.next('aa')).owner).toEqual([[1, '在吗']])
    })

    test('带编号再领是接手：旧的领取编号作废；别的 bot 领不到', async () => {
      const s = await start()
      await s.say('aa', '你好')
      const old = await s.next('aa')
      expect(codeOf(await s.chat.claim(s.bot.caller('bb'), old.id))).toBe('not_found')
      const taken = must(await s.chat.claim(s.bot.caller('aa'), old.id))
      expect(taken.claim_id).not.toBe(old.claim_id)
      expect(codeOf(await s.report('aa', old, { status: 'reply', summary: '旧的' }))).toBe(
        'claim_inactive',
      )
      await s.reply('aa', taken, '新的')
    })

    // ---------- 前文 ----------

    test('前文只给它取走过的；带上 seen 就不再重给；更早的翻得到，别人的话翻不到', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '问 1')
      let last = await s.reply('aa', await s.next('aa'), '答 1')
      await s.say('bb', '给别人的', chat_id)
      await s.reply('bb', await s.next('bb'), '别人答的')
      for (let i = 2; i <= 5; i++) {
        await s.say('aa', `问 ${i}`, chat_id)
        last = await s.reply('aa', await s.next('aa'), `答 ${i}`)
      }
      await s.say('aa', '接着问', chat_id)
      const same = await s.next('aa', last.seen)
      expect(same).not.toHaveProperty('before')
      expect(same).not.toHaveProperty('more')
      const fresh = must(await s.chat.claim(s.bot.caller('aa'), same.id))
      expect(fresh.before).toHaveLength(CHAT_BEFORE_ITEMS_MAX)
      expect(fresh.before?.at(-1)).toEqual(['me', '答 5'])
      expect(fresh.more).toBe(CHAT_BEFORE_MORE)
      const pages: unknown[][] = []
      for (let part: number | undefined = 1; part !== undefined; ) {
        const page = chatPage.parse(must(s.chat.page(s.bot.caller('aa'), same.id, part)))
        pages.unshift(page.before)
        part = page.next
      }
      const all = [1, 2, 3, 4, 5].flatMap((i) => [
        ['owner', `问 ${i}`],
        ['me', `答 ${i}`],
      ])
      expect(pages.flat()).toEqual(all)
      expect(codeOf(s.chat.page(s.bot.caller('bb'), same.id, 1))).toBe('not_found')
    })

    test('转给别的 bot：原话放在资料里写明是谁说的；带外部内容的，不能读的 bot 收不到', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '今天有几单')
      await s.reply('aa', await s.next('aa'), '12 单')
      const pass = (to: string, refs: number[], text: string) =>
        s.chat.send({ workspace: WS, chat_id, to, text, refs, key: text })
      must(await pass('bb', [2], '写成一句话'))
      const pack = await s.next('bb')
      expect(pack.owner).toEqual([[3, '写成一句话']])
      expect(pack.material).toEqual([['aa', '12 单']])
      await s.reply('bb', pack, '今天 12 单')
      expect(s.view(chat_id).messages.at(-1)?.external).toBe(true)
      expect(codeOf(await pass('aa', [4], '看看这句'))).toBe('external_task')
      expect(codeOf(await pass('aa', [9], '没有这句'))).toBe('invalid_arguments')
      expect(JSON.stringify(await pass('aa', [2], '再看看'))).not.toContain(CHAT_EXTERNAL_HIDDEN)
    })

    // ---------- 回话 ----------

    test('同号同内容重发回原结果，换了内容是冲突；只有一句回话', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '你好')
      const pack = await s.next('aa')
      const body = { status: 'reply', summary: '好的', idempotency_key: 'r1' }
      const first = must(await s.report('aa', pack, body))
      for (let i = 0; i < 20; i++) expect(must(await s.report('aa', pack, body))).toEqual(first)
      const other = await s.report('aa', pack, { ...body, summary: '换了' })
      expect(codeOf(other)).toBe('submission_conflict')
      await s.say('aa', '还有一句', chat_id)
      expect(must(await s.report('aa', pack, body))).toEqual({ ...first, more: 1 })
      expect(s.view(chat_id).messages.filter((m) => m.from !== 'owner')).toHaveLength(1)
    })

    test('用错状态：写明这个编号能用哪几种，什么也没变', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '你好')
      const pack = await s.next('aa')
      for (const status of ['ready', 'question', 'blocked', 'approval']) {
        const r = await s.report('aa', pack, { status, summary: 'x' })
        expect(codeOf(r)).toBe('invalid_arguments')
        if (!r.ok) expect(r.error.message).toContain('reply、failed、start、route')
      }
      const actions = [{ op: 'reply', msgs: [1], text: 'x' }]
      const route = await s.report('aa', pack, { status: 'route', summary: 'x', actions })
      expect(route.ok).toBe(false)
      expect(s.turn(chat_id, pack.id).state).toBe('claimed')
    })

    test('没回成：写原因，能再问一次', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '导出订单')
      const pack = await s.next('aa')
      must(await s.report('aa', pack, { status: 'failed', summary: '不行', reason: '登录不上' }))
      const t = s.turn(chat_id, pack.id)
      expect(t).toMatchObject({ how: 'failed', reason: '登录不上' })
      const seen = s.view(chat_id).seen
      must(await s.chat.again({ turn_id: pack.id, seen, key: 'a' }))
      expect(codeOf(await s.chat.again({ turn_id: pack.id, seen, key: 'b' }))).toBe('chat_changed')
    })

    test('自己起任务：要求是原话，当场领走；手上满了就照建，等空出来', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '把标题改短')
      await s.say('aa', '别超过十个字', chat_id)
      const start1 = { status: 'start', summary: '改短标题' }
      const got = chatReportData.parse(must(await s.report('aa', await s.next('aa'), start1)))
      expect(got).toHaveProperty('claim_id')
      const [card] = s.view(chat_id).cards
      expect(card?.task).toMatchObject({
        id: got.task_id,
        status: 'running',
        assignee: 'aa',
        contract: { goal: '把标题改短\n别超过十个字', title: '改短标题' },
        basis: { kind: 'chat', chat_id, msgs: [1, 2], via: 'self' },
      })
      await s.say('aa', '再改一处', chat_id)
      const second = must(await s.report('aa', await s.next('aa'), start1))
      expect(second).not.toHaveProperty('claim_id')
      expect(second).toHaveProperty('note')
      expect(s.view(chat_id).cards[1]?.task.status).toBe('queued')
    })

    // ---------- 改发、停、转成任务、删 ----------

    test('改发：旧的一轮结束，新的一轮是同样几句；旧的那个 bot 晚到只知道作废了', async () => {
      const s = await start()
      const { chat_id, turn_id } = await s.say('aa', '看一下')
      const pack = await s.next('aa')
      const seen = s.view(chat_id).seen
      const moved = must(await s.chat.move({ turn_id, to: 'bb', seen, key: 'm' }))
      expect(s.turn(chat_id, turn_id).how).toBe('moved')
      expect(s.turn(chat_id, moved.turn_id)).toMatchObject({
        to: 'bb',
        msgs: [1],
        from_turn: { turn_id, why: 'moved' },
      })
      const late = await s.report('aa', pack, { status: 'reply', summary: '我来了' })
      expect(codeOf(late)).toBe('claim_inactive')
      if (!late.ok) expect(JSON.stringify(late.error)).not.toContain('bb')
      // 旧页面上再点：什么都不做。
      expect(codeOf(s.chat.stop(moved.turn_id, seen))).toBe('chat_changed')
      expect((await s.next('bb')).owner).toEqual([[1, '看一下']])
    })

    test('停止等待：等着的补话一起撤掉', async () => {
      const s = await start()
      const { chat_id, turn_id } = await s.say('aa', '看一下')
      const pack = await s.next('aa')
      await s.say('aa', '补一句', chat_id)
      must(s.chat.stop(turn_id, s.view(chat_id).seen))
      expect(s.view(chat_id).turns.map((t) => t.how)).toEqual(['stopped', 'stopped'])
      expect(s.chat.claimNext(s.bot.caller('aa'), s.now())).toBeNull()
      expect(codeOf(await s.report('aa', pack, { status: 'reply', summary: '晚了' }))).toBe(
        'claim_inactive',
      )
    })

    test('转成任务：那一整轮结束，没选中的排成新的一轮；别人的话不能选', async () => {
      const s = await start()
      const { chat_id, turn_id } = await s.say('aa', '把标题改短')
      await s.say('aa', '你几点在', chat_id)
      const pick = (msgs: number[], seen: number, key: string) =>
        s.chat.toTask({ chat_id, msgs, to: 'bb', seen, key })
      const seen = s.view(chat_id).seen
      const made = must(await pick([1], seen, 'a'))
      expect(s.turn(chat_id, turn_id).how).toBe('tasked')
      expect(s.turn(chat_id, made.rest as string)).toMatchObject({
        to: 'aa',
        msgs: [2],
        state: 'waiting',
        from_turn: { turn_id, why: 'rest' },
      })
      expect(s.view(chat_id).cards[0]).toMatchObject({
        msgs: [1],
        task: { assignee: 'bb', status: 'queued', contract: { goal: '把标题改短' } },
      })
      expect(codeOf(await pick([1], seen, 'b'))).toBe('chat_changed')
      await s.reply('aa', await s.next('aa'), '九点')
      expect(codeOf(await pick([3], s.view(chat_id).seen, 'c'))).toBe('invalid_arguments')
    })

    test('删掉就没有了；已经起的任务不受影响', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '你好')
      must(s.chat.remove(chat_id))
      expect(codeOf(s.chat.view(chat_id))).toBe('not_found')
      expect(s.chat.list()).toEqual([])
      expect(s.chat.claimNext(s.bot.caller('aa'), s.now())).toBeNull()
    })

    test('只取新增的话；轮次和卡片总是全的', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '你好')
      await s.reply('aa', await s.next('aa'), '好')
      const later = must(s.chat.view(chat_id, 1))
      expect(later.messages.map((m) => m.n)).toEqual([2])
      expect(later.turns).toHaveLength(1)
    })

    // ---------- 总入口 ----------

    test('没设总入口：不替他选；设了默认发给它；不够格的不收', async () => {
      const s = await start()
      const compose = async () => must(await s.chat.compose({ workspace: ENTRY_WS }))
      expect(await compose()).toMatchObject({ default_to: null, entry: null })
      const save = (role: string | null, paused = false) =>
        s.entry.save(ENTRY_WS, { role, can_send_to: null, deliverable: null, paused })
      expect(codeOf(await save('aa'))).toBe('invalid_arguments')
      expect(await compose()).toMatchObject({ entry: null })
      must(await save('demo-bot'))
      expect(await compose()).toMatchObject({
        default_to: 'demo-bot',
        entry: { role: 'demo-bot', deliverable: 'general', paused: false, problem: null },
      })
      const names = (await compose()).recipients
      expect(names.filter((r) => r.is_entry).map((r) => r.id)).toEqual(['demo-bot'])
      expect(names.find((r) => r.id === 'cc')?.notifiable).toBe(false)
      must(await save('demo-bot', true))
      expect((await compose()).default_to).toBeNull()
      expect(must(await save(null))).toBeNull()
      expect(await s.entry.setting(ENTRY_WS)).toBeNull()
    })

    test('总入口的包：另有名单；它还没回又补了一句，并进同一轮，重领一次拿到全部', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('发公告')
      expect(pack.kind).toBe('entry')
      expect(pack.roster.map(([id]) => id)).toEqual(['aa', 'bb'])
      expect(new TextEncoder().encode(JSON.stringify(pack)).length).toBeLessThanOrEqual(
        CHAT_PACK_MAX_BYTES,
      )
      await s.say('demo-bot', '先别发', chat_id, ENTRY_WS)
      const reply = [{ op: 'reply', msgs: [1], text: '发了' }]
      expect(codeOf(await s.route(pack, reply))).toBe('claim_inactive')
      const all = await s.next('demo-bot')
      expect(all.id).toBe(pack.id)
      expect(all.owner.map(([, text]) => text)).toEqual(['发公告', '先别发'])
    })

    test('一次回完：漏了一句、派给名单外的，整批不做；都对了一起生效', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('核对退款', '改首页', '哈哈')
      const before = s.view(chat_id)
      const send = (msgs: number[], to: string) => ({ op: 'dispatch', msgs, to, title: '做事' })
      const ignore = { op: 'ignore', msgs: [3] }
      const refused = async (actions: object[]) => {
        const r = await s.route(pack, actions)
        expect(codeOf(r)).toBe('route_rejected')
        expect(s.view(chat_id)).toEqual(before)
        return r.ok ? null : routeRejected.parse(r.error.details).problems
      }
      expect((await refused([send([1], 'aa'), ignore]))?.[0]?.message).toContain('2')
      expect(await refused([send([1], 'aa'), send([2], 'cc'), ignore])).toMatchObject([
        { action: 2 },
      ])
      const both = [{ op: 'ask', msgs: [1], text: '?' }, send([1, 2], 'aa'), ignore]
      expect(codeOf(await s.route(pack, both))).toBe('invalid_arguments')
      must(await s.route(pack, [send([1], 'aa'), send([2], 'bb'), ignore]))
      const v = s.view(chat_id)
      expect(v.cards.map((c) => [c.task.assignee, c.task.contract.goal, c.msgs])).toEqual([
        ['aa', '核对退款', [1]],
        ['bb', '改首页', [2]],
      ])
      expect(v.messages.map((m) => m.ignored)).toEqual([false, false, true])
      expect((await s.entry.setting(ENTRY_WS))?.today).toEqual({ chat: 2, relayed: 0 })
    })

    test('问回来的先挂着，和下一句一起给它', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('把价格改一下')
      must(await s.route(pack, [{ op: 'ask', msgs: [1], text: '改成多少？' }]))
      await s.say('demo-bot', '99 元', chat_id, ENTRY_WS)
      const next = await s.next('demo-bot')
      expect(next.owner).toEqual([
        [1, '把价格改一下'],
        [3, '99 元'],
      ])
      must(await s.route(next, [{ op: 'dispatch', msgs: [1, 3], to: 'aa', title: '改价格' }]))
      expect(s.view(chat_id).cards[0]?.task.contract.goal).toBe('把价格改一下\n99 元')
    })

    test('补进和停掉：只能是它在这个对话派的，给出那一包之后变过就不做', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('核对退款')
      must(await s.route(pack, [{ op: 'dispatch', msgs: [1], to: 'aa', title: '核对' }]))
      const task = s.view(chat_id).cards[0]?.task.id as string
      await s.say('demo-bot', '也看看前天的', chat_id, ENTRY_WS)
      const add = (await s.next('demo-bot')) as EntryPack
      expect(add.tasks?.map(([id, to]) => [id, to])).toEqual([[task, 'aa']])
      const strange = [{ op: 'stop', msgs: [2], task: 't-none' }]
      expect(codeOf(await s.route(add, strange))).toBe('route_rejected')
      must(await s.route(add, [{ op: 'attach', msgs: [2], task }]))
      expect(s.view(chat_id).cards[0]?.notes).toMatchObject([
        { text: '也看看前天的', from: 'entry', seen: false },
      ])
      await s.say('demo-bot', '算了', chat_id, ENTRY_WS)
      const stop = await s.next('demo-bot')
      s.bot.startTask(task)
      s.bot.submit(task, '核对好了')
      expect(codeOf(await s.route(stop, [{ op: 'stop', msgs: [3], task }]))).toBe('route_rejected')
      expect(s.view(chat_id).cards[0]?.task.status).toBe('done')
    })

    test('在别处交代的：只有总入口能建，名单外不行，每天有上限；暂停后都不行', async () => {
      const s = await start()
      await s.withEntry('你好')
      const relay = (role: string, to: string) => s.bot.relay(role, ENTRY_WS, to, '补日报')
      expect(codeOf(relay('aa', 'bb'))).toBe('not_entry')
      expect(relay('demo-bot', 'cc').ok).toBe(false)
      expect(must(relay('demo-bot', 'aa'))).toMatchObject({
        assignee: 'aa',
        basis: { kind: 'relayed', entry: 'demo-bot' },
      })
      for (let i = 1; i < ENTRY_DAILY_RELAYED_MAX; i++) must(relay('demo-bot', 'aa'))
      expect(codeOf(relay('demo-bot', 'aa'))).toBe('dispatch_limit')
      s.advance(24 * 60 * MINUTE)
      expect(relay('demo-bot', 'aa').ok).toBe(true)
      must(
        await s.entry.save(ENTRY_WS, {
          role: 'demo-bot',
          can_send_to: null,
          deliverable: null,
          paused: true,
        }),
      )
      expect(codeOf(relay('demo-bot', 'aa'))).toBe('not_entry')
    })

    // ---------- 点头与补话 ----------

    const PUBLISH: ImportantThing = { action: 'publish', target: 'demo-app', detail: '构建号 1' }
    const withTask = async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '发布')
      const { cards } = await (async () => {
        const seen = s.view(chat_id).seen
        must(await s.chat.toTask({ chat_id, msgs: [1], to: 'aa', seen, key: 't' }))
        return s.view(chat_id)
      })()
      const task = cards[0]?.task.id as string
      s.bot.startTask(task)
      return { ...s, chat_id, task, card: () => s.view(chat_id).cards[0] }
    }

    test('等点头：卡片上写哪一件；答一次就关闭，再点没有用', async () => {
      const s = await withTask()
      const approval_id = s.bot.ask(s.task, PUBLISH)
      expect(s.card()).toMatchObject({
        stage: 'waiting-human-answer',
        task: { status: 'blocked', blocked: { reason: 'approval' } },
        approvals: [{ approval_id, ...PUBLISH, state: 'waiting' }],
      })
      expect(s.card()?.block_seq).not.toBeNull()
      expect(s.chat.list()[0]?.needs_you).toBe(true)
      const agree = { approval_id, decision: 'agreed', note: '发吧' } as const
      must(await s.approvals.decide(s.task, agree))
      expect(s.card()).toMatchObject({
        block_seq: null,
        task: { status: 'running' },
        approvals: [{ state: 'agreed', note: '发吧' }],
      })
      expect(codeOf(await s.approvals.decide(s.task, agree))).toBe('approval_closed')
    })

    test('同意之后又补了一句：那次同意不算了', async () => {
      const s = await withTask()
      const approval_id = s.bot.ask(s.task, PUBLISH)
      must(await s.approvals.decide(s.task, { approval_id, decision: 'agreed' }))
      must(await s.notes.add(s.task, { text: '标题再改短', key: 'n' }))
      expect(s.card()?.approvals).toMatchObject([{ state: 'void', why: 'note' }])
    })

    test('补话：同一次提交只记一条；没看过的写满就不收；交了以后不收，写明该怎么办', async () => {
      const s = await withTask()
      const add = (text: string, key: string) => s.notes.add(s.task, { text, key })
      expect(must(await add('一句', 'a'))).toEqual(must(await add('一句', 'a')))
      expect(s.card()).toMatchObject({ note_refusal: null, notes: [{ text: '一句', seen: false }] })
      const long = await add('长'.repeat(1999), 'b')
      expect(codeOf(long)).toBe('note_refused')
      if (!long.ok) expect(roomLeft.parse(long.error.details)).toEqual({ chars_left: 1998 })
      for (let i = 2; i <= 10; i++) must(await add(`第 ${i} 句`, `k${i}`))
      expect(codeOf(await add('第 11 句', 'k11'))).toBe('note_refused')
      s.bot.submit(s.task, '好了')
      expect(codeOf(await add('还有', 'z'))).toBe('note_refused')
      expect(s.card()?.note_refusal).not.toBeNull()
    })
  })
}
