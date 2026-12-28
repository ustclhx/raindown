import { afterEach, describe, expect, test } from 'bun:test'
import {
  APPROVAL_TARGET_MAX,
  CHAT_BEFORE_ITEMS_MAX,
  CHAT_EXTERNAL_HIDDEN,
  CHAT_MSGS_MAX,
  CHAT_OPEN_CHARS_MAX,
  CHAT_PACK_MAX_BYTES,
  CHAT_TEXT_MAX,
  type ChatClaimData,
  type ChatMaterialLine,
  type ChatPage,
  chatClaimData,
  chatPage,
  chatReportData,
  DELIVERY_GOAL_MAX,
  type Did,
  ENTRY_DAILY_RELAYED_MAX,
  ENTRY_SELF,
  type EntryPack,
  type ImportantThing,
  jsonBytes,
  NOTES_UNREAD_CHARS_MAX,
  notesUnread,
  type Result,
  roomLeft,
  routeRejected,
  type TaskView,
  taskView,
} from '@raindown/core'
import type { ChatService, ChatTurnView, EntryService } from '../src/chat/types.ts'
import type { ApprovalService, NoteService } from '../src/delivery/approval.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import { CHAT_FAKE, createChatFake, saveEntry } from './chat-fake.ts'
import { createChatReal } from './chat-real.ts'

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
  /** bot 那一头：和真的一样是请求，会被拒绝。 */
  bot: {
    /** `credential` 不写是它的第一份凭据。 */
    caller(role: string, credential?: string): RoleCaller
    /** 领走派给它的任务，或换一份会话接着做；返回领取编号。 */
    startTask(task_id: string): Promise<Result<string>>
    /** 申请点头，返回点头编号；`key` 是重发号。 */
    ask(task_id: string, thing: ImportantThing, key: string): Promise<Result<string>>
    submit(
      task_id: string,
      i: { summary: string; did?: Did[]; seen_note?: string },
    ): Promise<Result<unknown>>
    failTask(task_id: string): Promise<Result<unknown>>
    /** 在别处口头交代来的一张。 */
    relay(
      role: string,
      workspace: string,
      i: { assignee: string; goal: string; key: string },
    ): Promise<Result<TaskView>>
    /** 凭据断开、重新接上。 */
    disconnect(role: string): Promise<Result<unknown>>
    reconnect(role: string): Promise<Result<unknown>>
  }
  /** 使用者在任务页上做的。 */
  owner: {
    giveBack(task_id: string): Promise<Result<unknown>>
    retry(task_id: string): Promise<Result<unknown>>
    handOff(task_id: string, to: string): Promise<Result<unknown>>
  }
}
const subjects: Record<string, () => Promise<Subject & { close?: () => unknown }>> = {
  假的: () => createChatFake({ seed: false }).ready,
  真的: () => createChatReal({ entry: true }),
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
const detailsOf = (r: Result<unknown>) => (r.ok ? null : r.error.details)
/** 高置信规则认得出的样例，运行时才拼起来。 */
const SECRET = ['ghp', 'A1b2'.repeat(9)].join('_')
/** 同一个 bot 的第二份凭据。 */
const OTHER = 'tok_000000000002'

/** 每一包都按最终编码量：不超过上限。 */
const sized = (pack: ChatClaimData): ChatClaimData => {
  expect(jsonBytes(pack)).toBeLessThanOrEqual(CHAT_PACK_MAX_BYTES)
  return chatClaimData.parse(pack)
}

const PUBLISH: ImportantThing = { action: 'publish', target: 'demo-app', detail: '构建号 1' }

for (const [name, make] of Object.entries(subjects)) {
  describe(name, () => {
    const closes: (() => unknown)[] = []
    afterEach(async () => {
      for (const close of closes.splice(0)) await close()
    })
    const start = async () => {
      const s = await make()
      if (s.close) closes.push(s.close)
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
        return sized(must(await s.chat.pack(s.bot.caller(role), { ...got, seen })))
      }
      const report = (role: string, pack: { id: string; claim_id: string }, body: object) =>
        s.chat.report(s.bot.caller(role), {
          turn_id: pack.id,
          at: s.now(),
          body: { claim_id: pack.claim_id, ...body },
        })
      const claim = (role: string, turn_id: string, credential?: string, seen?: string) =>
        s.chat.claim(s.bot.caller(role, credential), { turn_id, at: s.now(), seen })
      const reply = async (role: string, pack: ChatClaimData, summary: string) =>
        chatReportData.parse(must(await report(role, pack, { status: 'reply', summary })))
      const view = (chat_id: string) => must(s.chat.view(chat_id))
      const turn = (chat_id: string, turn_id: string) =>
        view(chat_id).turns.find((t) => t.turn_id === turn_id) as ChatTurnView
      /** 设好总入口，说几句，它领走。 */
      const withEntry = async (...texts: string[]) => {
        must(
          await saveEntry(s.entry, ENTRY_WS, {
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
      /** 从 `part` 起一页页翻到底，每一页都不超过上限。 */
      const pages = (role: string, turn_id: string, part = 1) => {
        const all: ChatPage[] = []
        for (let at: number | undefined = part; at !== undefined; at = all.at(-1)?.next) {
          const page = must(s.chat.page(s.bot.caller(role), turn_id, at))
          expect(jsonBytes(page)).toBeLessThanOrEqual(CHAT_PACK_MAX_BYTES)
          all.push(chatPage.parse(page))
        }
        return all
      }
      return { ...s, say, next, report, claim, reply, view, turn, withEntry, route, pages }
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

    test('同一个号、内容不一样：每个带号的动作都是冲突，什么都没变，也不给回旧的', async () => {
      const s = await start()
      const sent = { workspace: WS, to: 'aa', text: '你好', key: 'k' }
      const { chat_id, turn_id } = must(await s.chat.send(sent))
      await s.say('aa', '再说一句', chat_id)
      const seen = s.view(chat_id).seen
      const move = { turn_id, to: 'cc', seen, key: 'k' }
      const moved = must(await s.chat.move(move))
      must(
        await s.report('cc', await s.next('cc'), { status: 'failed', summary: 'x', reason: 'x' }),
      )
      const ask = { turn_id: moved.turn_id, seen: s.view(chat_id).seen, key: 'k' }
      const asked = must(await s.chat.again(ask))
      const pick = { chat_id, msgs: [1], to: 'aa', seen: s.view(chat_id).seen, key: 'k' }
      const made = must(await s.chat.toTask(pick))
      const before = s.view(chat_id)
      for (const r of [
        await s.chat.send({ ...sent, text: '换了' }),
        await s.chat.send({ ...sent, to: 'cc' }),
        await s.chat.send({ ...sent, chat_id, refs: [1] }),
        await s.chat.move({ ...move, to: 'dd' }),
        await s.chat.again({ ...ask, turn_id }),
        await s.chat.toTask({ ...pick, msgs: [2] }),
        await s.chat.toTask({ ...pick, to: 'cc' }),
      ])
        expect(codeOf(r)).toBe('idempotency_conflict')
      expect(must(await s.chat.move(move))).toEqual(moved)
      expect(must(await s.chat.again(ask))).toEqual(asked)
      expect(must(await s.chat.toTask(pick))).toEqual(made)
      expect(s.view(chat_id)).toEqual(before)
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
      const key = { workspace: WS, to: 'aa', text: `密钥 ${SECRET}`, key: 'key' }
      expect(codeOf(await s.chat.send(key))).toBe('secret_detected')
      const many = await s.say('bb', '1')
      for (let i = 2; i <= CHAT_MSGS_MAX; i++) await s.say('bb', `${i}`, many.chat_id)
      const more = { workspace: WS, chat_id: many.chat_id, to: 'bb', text: '多一句', key: 'x' }
      expect(codeOf(await s.chat.send(more))).toBe('chat_full')
      const full = await s.chat.send({ ...more, key: 'y' })
      expect(roomLeft.parse(detailsOf(full))).toEqual({ chars_left: 0 })
      expect(s.view(many.chat_id).messages).toHaveLength(CHAT_MSGS_MAX)
    })

    test('还能写多少按真正碰到的那个限制写：四个字节的字先碰到字节', async () => {
      const s = await start()
      const send = (text: string, chat_id?: string) =>
        s.chat.send({
          workspace: WS,
          ...(chat_id === undefined ? {} : { chat_id }),
          to: 'aa',
          text,
          key: `${text.length}`,
        })
      const wide = await send('🙂'.repeat(1650))
      expect(codeOf(wide)).toBe('chat_full')
      const left = roomLeft.parse(detailsOf(wide))
      expect(left).toHaveProperty('bytes_left')
      const bytes = 'bytes_left' in left ? left.bytes_left : 0
      // 照它说的写正好放得下，多一个就放不下。
      expect(codeOf(await send('🙂'.repeat(Math.floor(bytes / 4) + 1)))).toBe('chat_full')
      expect(codeOf(await send('🙂'.repeat(Math.floor(bytes / 4))))).toBe('ok')
    })

    test('取走了还没回的也算在里面：再说、再问一次、改发过来都先算，放不下就什么都不改', async () => {
      const s = await start()
      const { chat_id, turn_id } = await s.say('aa', '第 1 句')
      await s.report('aa', await s.next('aa'), { status: 'failed', summary: 'x', reason: '不行' })
      for (let i = 2; i <= 11; i++) await s.say('aa', `第 ${i} 句`, chat_id)
      const doing = await s.next('aa')
      for (let i = 12; i <= 21; i++) await s.say('aa', `第 ${i} 句`, chat_id)
      const other = await s.say('cc', '给别人的', chat_id)
      const before = s.view(chat_id)
      const { seen } = before
      const more = { workspace: WS, chat_id, to: 'aa', text: '再一句', key: 'x' }
      for (const refused of [
        await s.chat.send(more),
        await s.chat.again({ turn_id, seen, key: 'a' }),
        await s.chat.move({ turn_id: other.turn_id, to: 'aa', seen, key: 'm' }),
      ]) {
        expect(codeOf(refused)).toBe('chat_full')
        expect(roomLeft.parse(detailsOf(refused))).toEqual({ chars_left: 0 })
      }
      expect(s.view(chat_id)).toEqual(before)
      await s.reply('aa', doing, '好')
      const again = await s.chat.again({ turn_id, seen: s.view(chat_id).seen, key: 'b' })
      expect(s.turn(chat_id, must(again).turn_id).msgs[0]).toBe(1)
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
        from: [{ turn_id, why: 'again', msgs: [1] }],
      })
      expect((await s.next('aa')).owner).toEqual([[1, '在吗']])
    })

    test('到没到期只看请求什么时候到的：备料跨过那一刻也不改判', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '在吗')
      const pack = await s.next('aa')
      const send = (at: number) =>
        s.chat.report(s.bot.caller('aa'), {
          turn_id: pack.id,
          at,
          body: { claim_id: pack.claim_id, status: 'reply', summary: '在' },
        })
      const due = s.now() + 10 * MINUTE
      s.advance(10 * MINUTE + 1)
      expect(codeOf(await send(due - 1))).toBe('ok')
      expect(s.turn(chat_id, pack.id).how).toBe('replied')
      const second = await s.say('aa', '还在吗', chat_id)
      const late = await s.next('aa')
      const at = s.now() + 10 * MINUTE
      const r = await s.chat.report(s.bot.caller('aa'), {
        turn_id: second.turn_id,
        at,
        body: { claim_id: late.claim_id, status: 'reply', summary: '在' },
      })
      expect(codeOf(r)).toBe('claim_inactive')
    })

    test('到期前到的请求，处理时这一轮已经按到期结束了：结束了就是结束了，不挽回', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '在吗')
      const pack = await s.next('aa')
      const due = s.now() + 10 * MINUTE
      s.advance(10 * MINUTE + 1)
      // 清扫、打开页面都会先把它记成到期。
      expect(s.turn(chat_id, pack.id).how).toBe('expired')
      const r = await s.chat.report(s.bot.caller('aa'), {
        turn_id: pack.id,
        at: due - 1,
        body: { claim_id: pack.claim_id, status: 'reply', summary: '在' },
      })
      expect(codeOf(r)).toBe('claim_inactive')
      expect(s.view(chat_id).messages).toHaveLength(1)
    })

    test('不带编号来领也看请求什么时候到的：到期前到的不清旧的、不发新的，到期时到的才发', async () => {
      const s = await start()
      const first = await s.say('aa', '第一个对话')
      const second = await s.say('aa', '第二个对话')
      await s.next('aa')
      const due = s.now() + 10 * MINUTE
      s.advance(10 * MINUTE + 5)
      expect(s.chat.claimNext(s.bot.caller('aa'), due - 1)).toBeNull()
      expect(must(s.chat.claimNext(s.bot.caller('aa'), due)).turn_id).toBe(second.turn_id)
      expect(s.turn(first.chat_id, first.turn_id).how).toBe('expired')
    })

    test('只认领走它的那份凭据：同一个 bot 的另一份凭据拿着编号来报、来重发，都只知道作废了', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '把标题改短')
      const pack = await s.next('aa')
      const send = (credential: string | undefined, body: object) =>
        s.chat.report(s.bot.caller('aa', credential), {
          turn_id: pack.id,
          at: s.now(),
          body: { claim_id: pack.claim_id, idempotency_key: 'r1', ...body },
        })
      const begin = { status: 'start', summary: '改标题' }
      const before = s.view(chat_id)
      for (const body of [begin, { status: 'reply', summary: '好' }])
        expect(codeOf(await send(OTHER, body))).toBe('claim_inactive')
      expect(s.view(chat_id)).toEqual(before)
      const { claim_id, task_id } = must(await send(undefined, begin)) as Record<string, unknown>
      expect(typeof task_id).toBe('string')
      const stolen = await send(OTHER, begin)
      expect(codeOf(stolen)).toBe('claim_inactive')
      for (const secret of [claim_id, task_id])
        expect(JSON.stringify(stolen)).not.toContain(secret as string)
      expect(must(await send(undefined, begin))).toMatchObject({ claim_id, task_id })
    })

    test('带编号再领是接手：旧的领取编号作废；别的 bot 领不到', async () => {
      const s = await start()
      await s.say('aa', '你好')
      const old = await s.next('aa')
      expect(codeOf(await s.claim('bb', old.id))).toBe('not_found')
      const taken = must(await s.claim('aa', old.id))
      expect(taken.claim_id).not.toBe(old.claim_id)
      expect(codeOf(await s.report('aa', old, { status: 'reply', summary: '旧的' }))).toBe(
        'claim_inactive',
      )
      await s.reply('aa', taken, '新的')
    })

    test('领到之后被另一份会话接手：先来的只知道作废了，拿不到后来那次的编号', async () => {
      for (const credential of [undefined, OTHER]) {
        const s = await start()
        await s.say('aa', '你好')
        const first = must(s.chat.claimNext(s.bot.caller('aa'), s.now()))
        const taken = must(await s.claim('aa', first.turn_id, credential))
        expect(taken.claim_id).not.toBe(first.claim_id)
        const late = await s.chat.pack(s.bot.caller('aa'), first)
        expect(codeOf(late)).toBe('claim_inactive')
        expect(JSON.stringify(late)).not.toContain(taken.claim_id)
        // 编号对、凭据不对，也不给。
        const { claim_id } = taken
        const stranger = s.bot.caller('aa', credential === undefined ? OTHER : undefined)
        const steal = await s.chat.pack(stranger, { turn_id: first.turn_id, claim_id })
        expect(codeOf(steal)).toBe('claim_inactive')
      }
    })

    test('组包组到一半被接手：先来的要么拿到自己那次，要么作废，不会拿到别人的', async () => {
      const s = await start()
      await s.say('aa', '你好')
      const first = must(s.chat.claimNext(s.bot.caller('aa'), s.now()))
      const [mine, theirs] = await Promise.all([
        s.chat.pack(s.bot.caller('aa'), first),
        s.claim('aa', first.turn_id, OTHER),
      ])
      if (mine.ok) expect(mine.data.claim_id).toBe(first.claim_id)
      else expect(mine.error.code).toBe('claim_inactive')
      expect(must(theirs).claim_id).not.toBe(first.claim_id)
    })

    test('同时只回一轮：按编号也领不到第二轮，回完了才行', async () => {
      const s = await start()
      await s.say('aa', '第一个对话')
      const other = await s.say('aa', '第二个对话')
      const doing = await s.next('aa')
      expect(codeOf(await s.claim('aa', other.turn_id))).toBe('claim_limit')
      expect(s.turn(other.chat_id, other.turn_id).state).toBe('waiting')
      await s.reply('aa', doing, '好')
      expect(must(await s.claim('aa', other.turn_id)).owner).toEqual([[1, '第二个对话']])
    })

    test('seen 只对拿到它的那份凭据算数，别的凭据、别的 bot 带着来照常给前文', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '问 1')
      const { seen } = await s.reply('aa', await s.next('aa'), '答 1')
      const { turn_id } = await s.say('aa', '问 2', chat_id)
      expect(must(await s.claim('aa', turn_id, undefined, seen))).not.toHaveProperty('before')
      const before = [
        ['owner', '问 1'],
        ['me', '答 1'],
      ]
      expect(must(await s.claim('aa', turn_id, OTHER, seen)).before as unknown).toEqual(before)
      await s.say('cc', '也问你', chat_id)
      const c = await s.next('cc')
      const again = await s.reply('cc', c, '答')
      expect(must(await s.claim('aa', turn_id, undefined, again.seen)).before).toHaveLength(2)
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
      const fresh = must(await s.claim('aa', same.id))
      expect(fresh.before).toHaveLength(CHAT_BEFORE_ITEMS_MAX)
      expect(fresh.before?.at(-1)).toEqual(['me', '答 5'])
      expect(fresh.more).toBe('更早的：task_show 带这个 id 和 part=1')
      const pages = s.pages('aa', same.id).toReversed()
      for (const page of pages) expect(page).not.toHaveProperty('material')
      const all = [1, 2, 3, 4, 5].flatMap((i) => [
        ['owner', `问 ${i}`],
        ['me', `答 ${i}`],
      ])
      expect(pages.flatMap((p) => p.before ?? []) as unknown).toEqual(all)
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
      expect(pack.material).toEqual([['role:aa', '12 单']])
      await s.reply('bb', pack, '今天 12 单')
      expect(s.view(chat_id).messages.at(-1)?.external).toBe(true)
      expect(s.chat.list()[0]?.last_external).toBe(true)
      const refused = await pass('aa', [4], '写显示名')
      if (!refused.ok) expect(refused.error.message).toContain('查订单')
      expect(codeOf(await pass('aa', [4], '看看这句'))).toBe('external_task')
      expect(codeOf(await pass('aa', [9], '没有这句'))).toBe('invalid_arguments')
      expect(JSON.stringify(await pass('aa', [2], '再看看'))).not.toContain(CHAT_EXTERNAL_HIDDEN)
    })

    test('翻前文也分两栏：当面对它说的，和转来给它看的；名字恰好叫 owner 的 bot 也分得清', async () => {
      const s = await start()
      const { chat_id } = await s.say('owner', '今天有几单')
      await s.reply('owner', await s.next('owner'), '12 单')
      const ask = async (text: string, refs: number[]) =>
        must(await s.chat.send({ workspace: WS, chat_id, to: 'bb', text, refs, key: text }))
      await ask('核一下', [1, 2])
      const pack = await s.next('bb')
      const material = [
        ['owner', '今天有几单'],
        ['role:owner', '12 单'],
      ]
      expect(pack.owner).toEqual([[3, '核一下']])
      expect(pack.material as unknown).toEqual(material)
      await s.reply('bb', pack, '对的')
      // 它自己以前说的再转给它：也是资料。
      await ask('照这句写', [4])
      const next = await s.next('bb')
      expect(next.material).toEqual([['me', '对的', 'external']])
      const before = [
        ['owner', '核一下'],
        ['me', '对的', 'external'],
      ]
      expect(next.before as unknown).toEqual(before)
      // 先是这一轮的资料，再往后才是以前的。
      const [now, past] = s.pages('bb', next.id)
      expect(now?.material).toEqual(next.material as ChatMaterialLine[])
      expect(now).not.toHaveProperty('before')
      expect(past).toMatchObject({ before, material })
    })

    // ---------- 整包不超过上限 ----------

    /** 对话里先攒下几句 2000 字的旧话，各由 `cc` 回过。 */
    const oldLines = async (s: Awaited<ReturnType<typeof start>>, texts: string[]) => {
      let chat_id: string | undefined
      for (const text of texts) {
        chat_id = (await s.say('cc', text, chat_id, ENTRY_WS)).chat_id
        await s.reply('cc', await s.next('cc'), '好')
      }
      return { chat_id: chat_id as string, refs: texts.map((_, i) => i * 2 + 1) }
    }
    const said = (pages: ChatPage[]) => pages.flatMap((p) => p.material ?? [])

    test('资料放不下时截短并写明，使用者的话一字不缩；照它说的翻得到全文', async () => {
      const s = await start()
      const { chat_id, refs } = await oldLines(s, ['一'.repeat(CHAT_TEXT_MAX)])
      const text = '二'.repeat(CHAT_TEXT_MAX)
      must(await s.chat.send({ workspace: ENTRY_WS, chat_id, to: 'aa', text, refs, key: 't' }))
      const pack = await s.next('aa')
      expect(pack.owner[0]?.[1]).toBe(text)
      expect(pack.material_more).toContain('part=1')
      const [who, cut] = pack.material?.[0] ?? []
      expect(who).toBe('owner')
      expect('一'.repeat(CHAT_TEXT_MAX).startsWith(cut as string)).toBe(true)
      expect(cut?.length).toBeLessThan(CHAT_TEXT_MAX)
      expect(said(s.pages('aa', pack.id)) as unknown).toEqual([
        ['owner', '一'.repeat(CHAT_TEXT_MAX)],
      ])
    })

    test('资料放得下就不写"没给全"；一句资料一页也放不下的，分几页，拼起来是全文', async () => {
      const s = await start()
      const wide = '🌻'.repeat(1600)
      const { chat_id } = await oldLines(s, ['短的'])
      await s.say('cc', '写长一点', chat_id, ENTRY_WS)
      // bot 的话只限字数：控制字符编码后一个占六个字节，一句就超过一整页。
      const long = `头${'\u0001'.repeat(1998)}尾`
      await s.reply('cc', await s.next('cc'), long)
      const pass = async (refs: number[], key: string) =>
        must(await s.chat.send({ workspace: ENTRY_WS, chat_id, to: 'aa', text: key, refs, key }))
      await pass([1], '看这句')
      const small = await s.next('aa')
      expect(small.material as unknown).toEqual([['owner', '短的']])
      expect(small).not.toHaveProperty('material_more')
      await s.reply('aa', small, wide.slice(0, 20))
      await pass([1, 4], '再看这两句')
      const big = await s.next('aa')
      expect(big.material_more).toBeDefined()
      const now = s.pages('aa', big.id).filter((p) => p.before === undefined)
      const pieces = now.filter((p) => p.piece !== undefined)
      expect(pieces.length).toBeGreaterThan(1)
      expect(pieces.map((p) => p.piece)).toEqual(
        pieces.map((_, i) => [i + 1, pieces.length] as [number, number]),
      )
      expect(
        said(pieces)
          .map(([, text]) => text)
          .join(''),
      ).toBe(long)
      expect(said(now)[0] as unknown).toEqual(['owner', '短的'])
    })

    test('前文、资料、使用者的话都写满：先少给前文，普通的和总入口的都不超过上限', async () => {
      const s = await start()
      must(
        await saveEntry(s.entry, ENTRY_WS, {
          role: 'demo-bot',
          can_send_to: null,
          deliverable: null,
          paused: false,
        }),
      )
      const wide = '"'.repeat(CHAT_TEXT_MAX)
      const { chat_id, refs } = await oldLines(s, [wide, '一'.repeat(CHAT_TEXT_MAX), wide])
      const ask = async (to: string, text: string, key: string) =>
        must(await s.chat.send({ workspace: ENTRY_WS, chat_id, to, text, refs, key }))
      for (const role of ['aa', 'demo-bot']) {
        await ask(role, '先看看', `${role}-1`)
        await s.reply(role, await s.next(role), '看'.repeat(700))
        // 四个字节的字：这是使用者一次能说的最多的字节。
        const text = '🌻'.repeat(1600)
        await ask(role, text, `${role}-2`)
        const pack = await s.next(role)
        expect(pack.kind).toBe(role === 'aa' ? 'chat' : 'entry')
        expect(pack.owner.map(([, t]) => t)).toEqual([text])
        expect(pack).not.toHaveProperty('before')
        expect(pack.more).toMatch(/part=\d+$/)
        if (pack.kind === 'entry') expect(pack.roster.length + (pack.roster_more ?? 0)).toBe(6)
        // 照 `more` 写的那一页翻，就是以前的话，不会再给一遍这一轮的资料。
        const from = Number(pack.more?.match(/part=(\d+)$/)?.[1])
        expect(s.pages(role, pack.id, from)[0]?.before?.at(-1)?.[0]).toBe('me')
        expect(
          said(s.pages(role, pack.id).slice(0, from - 1))
            .map(([, t]) => t)
            .join(''),
        ).toBe([wide, '一'.repeat(CHAT_TEXT_MAX), wide].join(''))
        await s.reply(role, pack, '好')
      }
    })

    test('还没取走就改发了的一轮，原来那个 bot 翻不到转来的资料', async () => {
      const s = await start()
      const { chat_id, refs } = await oldLines(s, ['悄悄话'])
      const sent = must(
        await s.chat.send({ workspace: ENTRY_WS, chat_id, to: 'aa', text: '看', refs, key: 't' }),
      )
      const { seen } = s.view(chat_id)
      must(await s.chat.move({ turn_id: sent.turn_id, to: 'dd', seen, key: 'm' }))
      expect(said(s.pages('aa', sent.turn_id))).toEqual([])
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

    test('起过任务再重发：还归它时和第一次一样；转给别人以后不给编号，也不重复建', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '核对退款')
      const pack = await s.next('aa')
      const body = { status: 'start', summary: '核对', idempotency_key: 'r1' }
      const first = must(await s.report('aa', pack, body))
      expect(must(await s.report('aa', pack, body))).toEqual(first)
      const [card] = s.view(chat_id).cards
      const task_id = card?.task.id as string
      must(await s.owner.handOff(task_id, 'cc'))
      const again = await s.report('aa', pack, body)
      expect(codeOf(again)).toBe('claim_inactive')
      if (!again.ok) expect(again.error.message).toContain('已经起过任务')
      expect(JSON.stringify(again)).not.toMatch(/[a-z]+-[0-9a-f]{16}|t-\d{8}/)
      expect(s.view(chat_id).cards).toHaveLength(1)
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

    test('又没回成：再问的是新的那一次，旧的那次不能再点', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '导出订单')
      const no = async () => {
        const pack = await s.next('aa')
        must(await s.report('aa', pack, { status: 'failed', summary: '不行', reason: '登不上' }))
        return pack.id
      }
      const again = (turn_id: string, key: string) =>
        s.chat.again({ turn_id, seen: s.view(chat_id).seen, key })
      const first = await no()
      must(await again(first, 'a'))
      const second = await no()
      const before = s.view(chat_id)
      expect(codeOf(await again(first, 'b'))).toBe('invalid_arguments')
      expect(s.view(chat_id)).toEqual(before)
      const third = must(await again(second, 'c')).turn_id
      expect(s.turn(chat_id, third).from).toEqual([{ turn_id: second, why: 'again', msgs: [1] }])
    })

    test('话里、标题里有密钥的不收，哪一处写的都一样', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('发公告')
      const one = { op: 'dispatch', msgs: [1], to: 'aa' }
      for (const actions of [
        [{ op: 'reply', msgs: [1], text: SECRET }],
        [{ op: 'ask', msgs: [1], text: `是 ${SECRET} 吗` }],
        [{ ...one, title: ['AK', 'IA', 'Q7ZT'.repeat(4)].join('') }],
      ])
        expect(codeOf(await s.route(pack, actions))).toBe('secret_detected')
      const failed = { status: 'failed', summary: SECRET, reason: '不行' }
      expect(codeOf(await s.report('demo-bot', pack, failed))).toBe('secret_detected')
      expect(s.view(chat_id).messages).toHaveLength(1)
      expect(s.view(chat_id).cards).toEqual([])
    })

    test('自己起任务：要求是原话，当场领走；手上满了就照建，等空出来', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '把标题改短')
      await s.say('aa', '别超过十个字', chat_id)
      const start1 = { status: 'start', summary: '改短标题' }
      const got = chatReportData.parse(must(await s.report('aa', await s.next('aa'), start1)))
      if (!('claim_id' in got)) throw new Error('没有领走')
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

    test('能读外部内容的 bot 自己起任务：任务是只读的，不能申请点头', async () => {
      const s = await start()
      const { chat_id } = await s.say('bb', '整理本周反馈')
      const start1 = { status: 'start', summary: '整理反馈' }
      must(await s.report('bb', await s.next('bb'), start1))
      const [card] = s.view(chat_id).cards
      expect(taskView.parse(card?.task).status).toBe('running')
      expect(codeOf(await s.bot.ask(card?.task.id as string, PUBLISH, 'a'))).toBe('readonly_task')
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
        from: [{ turn_id, why: 'moved', msgs: [1] }],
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
        s.chat.toTask({ chat_id, msgs, to: 'cc', seen, key })
      const seen = s.view(chat_id).seen
      const made = must(await pick([1], seen, 'a'))
      expect(made.rest).toHaveLength(1)
      expect(s.turn(chat_id, turn_id).how).toBe('tasked')
      expect(s.turn(chat_id, made.rest[0] as string)).toMatchObject({
        to: 'aa',
        msgs: [2],
        state: 'waiting',
        from: [{ turn_id, why: 'rest', msgs: [2] }],
      })
      expect(s.view(chat_id).cards[0]).toMatchObject({
        from: [{ turn_id, msgs: [1] }],
        task: { assignee: 'cc', status: 'queued', contract: { goal: '把标题改短' } },
      })
      expect(codeOf(await pick([1], seen, 'b'))).toBe('chat_changed')
      await s.reply('aa', await s.next('aa'), '九点')
      expect(codeOf(await pick([3], s.view(chat_id).seen, 'c'))).toBe('invalid_arguments')
    })

    test('一次从两轮里各选一句：剩下的各排各的，都给出来；卡片写明每句从哪一轮来', async () => {
      const s = await start()
      const a = await s.say('aa', '1')
      await s.say('aa', '2', a.chat_id)
      const c = await s.say('cc', '3', a.chat_id)
      await s.say('cc', '4', a.chat_id)
      const { chat_id } = a
      const { seen } = s.view(chat_id)
      const made = must(await s.chat.toTask({ chat_id, msgs: [3, 1], to: 'aa', seen, key: 't' }))
      expect(made.rest.map((id) => s.turn(chat_id, id))).toMatchObject([
        { to: 'aa', msgs: [2], from: [{ turn_id: a.turn_id, why: 'rest', msgs: [2] }] },
        { to: 'cc', msgs: [4], from: [{ turn_id: c.turn_id, why: 'rest', msgs: [4] }] },
      ])
      expect(s.view(chat_id).cards[0]?.from).toEqual([
        { turn_id: a.turn_id, msgs: [1] },
        { turn_id: c.turn_id, msgs: [3] },
      ])
    })

    test('剩下的并进已经在等的一轮：按原来的先后排，哪几句从哪来写得清', async () => {
      const s = await start()
      const { chat_id, turn_id } = await s.say('aa', '1')
      await s.say('aa', '2', chat_id)
      await s.next('aa')
      const waiting = await s.say('aa', '3', chat_id)
      const { seen } = s.view(chat_id)
      const made = must(await s.chat.toTask({ chat_id, msgs: [2], to: 'aa', seen, key: 't' }))
      expect(made.rest).toEqual([waiting.turn_id])
      expect(s.turn(chat_id, waiting.turn_id)).toMatchObject({
        msgs: [1, 3],
        from: [{ turn_id, why: 'rest', msgs: [1] }],
      })
      expect((await s.next('aa')).owner.map(([, text]) => text)).toEqual(['1', '3'])
    })

    test('资料跟着带它的那句话走：那句转走了，剩下的一轮里就没有这份资料', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '今天有几单')
      await s.reply('aa', await s.next('aa'), '12 单')
      const ask = async (text: string, refs: number[]) =>
        must(await s.chat.send({ workspace: WS, chat_id, to: 'cc', text, refs, key: text }))
      await ask('写成一句话', [2])
      await ask('你几点在', [])
      const { seen } = s.view(chat_id)
      must(await s.chat.toTask({ chat_id, msgs: [3], to: 'aa', seen, key: 't' }))
      const pack = await s.next('cc')
      expect(pack.owner).toEqual([[4, '你几点在']])
      expect(pack).not.toHaveProperty('material')
    })

    test('从几轮里选的合起来太长、超过 20 句：不建，写还能写多少，什么都没变', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '一'.repeat(CHAT_TEXT_MAX))
      await s.reply('aa', await s.next('aa'), '好')
      await s.say('cc', '二'.repeat(CHAT_TEXT_MAX), chat_id)
      const before = s.view(chat_id)
      const pick = (msgs: number[], key: string) =>
        s.chat.toTask({ chat_id, msgs, to: 'aa', seen: s.view(chat_id).seen, key })
      // 两句各 2000 字，中间一个换行：比 4000 多一个字。
      const long = await pick([3, 1, 3], 'a')
      expect(codeOf(long)).toBe('task_too_long')
      expect(roomLeft.parse(detailsOf(long))).toEqual({
        chars_left: DELIVERY_GOAL_MAX - CHAT_TEXT_MAX - 1,
      })
      expect(s.view(chat_id)).toEqual(before)
      must(await pick([3], 'b'))

      const many = await s.say('aa', '1')
      for (let i = 2; i <= CHAT_MSGS_MAX; i++) await s.say('aa', `${i}`, many.chat_id)
      await s.reply('aa', await s.next('aa'), '好')
      await s.say('aa', '第 22 句', many.chat_id)
      const all = [...Array(CHAT_MSGS_MAX).keys()].map((i) => i + 1)
      const at = s.view(many.chat_id)
      const over = await s.chat.toTask({
        chat_id: many.chat_id,
        msgs: [...all, 22],
        to: 'aa',
        seen: at.seen,
        key: 'c',
      })
      expect(codeOf(over)).toBe('task_too_long')
      expect(roomLeft.parse(detailsOf(over))).toEqual({ chars_left: 0 })
      expect(s.view(many.chat_id)).toEqual(at)
      // 重复选的只算一次：去重后正好 20 句，收。
      must(
        await s.chat.toTask({
          chat_id: many.chat_id,
          msgs: [...all, ...all],
          to: 'aa',
          seen: at.seen,
          key: 'd',
        }),
      )
    })

    test('一次最多转 20 句给它看：多了不发，重复选的只算一次', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '1')
      for (let i = 2; i <= CHAT_MSGS_MAX; i++) await s.say('aa', `${i}`, chat_id)
      await s.reply('aa', await s.next('aa'), '好')
      const all = [...Array(CHAT_MSGS_MAX + 1).keys()].map((i) => i + 1)
      const before = s.view(chat_id)
      const pass = (refs: number[], key: string) =>
        s.chat.send({ workspace: WS, chat_id, to: 'cc', text: '看看', refs, key })
      const over = await pass(all, 'a')
      expect(codeOf(over)).toBe('chat_full')
      expect(roomLeft.parse(detailsOf(over))).toEqual({ chars_left: 0 })
      expect(s.view(chat_id)).toEqual(before)
      must(await pass([...all.slice(1), ...all.slice(1)], 'b'))
      expect((await s.next('cc')).material).toHaveLength(CHAT_MSGS_MAX)
    })

    test('转成任务也核对方接不接得了：能读外部内容的只能接只读的', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '改首页')
      const before = s.view(chat_id)
      const { seen } = before
      const r = await s.chat.toTask({ chat_id, msgs: [1], to: 'bb', seen, key: 't' })
      expect(codeOf(r)).toBe('external_reader_limit')
      expect(s.view(chat_id)).toEqual(before)
    })

    test('删掉就没有了；已经起的任务不受影响', async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '你好')
      expect(must(s.chat.remove(chat_id))).toEqual({ cleaned: true })
      // 已经删了的再点一次还是删了；从来没有过的才是找不到。
      expect(must(s.chat.remove(chat_id))).toEqual({ cleaned: true })
      expect(codeOf(s.chat.remove('h-ffffffffffffffff'))).toBe('not_found')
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
        saveEntry(s.entry, ENTRY_WS, { role, can_send_to: null, deliverable: null, paused })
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
      expect(must(await save(null))).toEqual({ setting: null, note: null })
      expect(await s.entry.setting(ENTRY_WS)).toBeNull()
    })

    test('暂停以后：不再默认选它；手动发给它照普通 bot 处理，取走的那一包也不能再派', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('核对退款')
      const pause = { role: 'demo-bot', can_send_to: null, deliverable: null, paused: true }
      must(await saveEntry(s.entry, ENTRY_WS, pause))
      const compose = async () => must(await s.chat.compose({ workspace: ENTRY_WS, chat_id }))
      expect((await compose()).default_to).toBeNull()
      const send = [{ op: 'dispatch', msgs: [1], to: 'aa', title: '核对' }]
      expect(codeOf(await s.route(pack, send))).toBe('not_entry')
      const begin = { status: 'start', summary: '核对' }
      expect(codeOf(await s.report('demo-bot', pack, begin))).toBe('not_entry')
      await s.reply('demo-bot', pack, '我来看')
      await s.say('aa', '你在吗', chat_id, ENTRY_WS)
      await s.say('demo-bot', '你在吗', chat_id, ENTRY_WS)
      expect((await compose()).default_to).toBe('aa')
      const plain = await s.next('demo-bot')
      expect(plain.kind).toBe('chat')
      expect(codeOf(await s.route(plain, [{ op: 'reply', msgs: [4], text: '在' }]))).not.toBe('ok')
      await s.reply('demo-bot', plain, '在')
    })

    test('项目文件里的 entry 早就写着别的：按没设处理，保存之前说得出会换掉什么', async () => {
      const s = await start()
      const { leftover } = CHAT_FAKE.workspaces
      expect(await s.entry.setting(leftover)).toBeNull()
      expect(await s.entry.leftover(leftover)).toBe('index.ts')
      const setting = { role: 'demo-bot', can_send_to: null, deliverable: null, paused: false }
      must(await saveEntry(s.entry, leftover, setting))
      expect(await s.entry.leftover(leftover)).toBeNull()
      expect(await s.entry.leftover(ENTRY_WS)).toBeNull()
    })

    test('总入口的包：派出去的转给了别人，写现在这个人；停的也是看着这个人停', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('核对退款')
      must(await s.route(pack, [{ op: 'dispatch', msgs: [1], to: 'aa', title: '核对' }]))
      const task = s.view(chat_id).cards[0]?.task.id as string
      must(await s.bot.startTask(task))
      must(await s.owner.handOff(task, 'cc'))
      await s.say('demo-bot', '停掉吧', chat_id, ENTRY_WS)
      const next = await s.next('demo-bot')
      expect((next as EntryPack).tasks?.[0]?.slice(0, 2)).toEqual([task, 'cc'])
      must(await s.route(next, [{ op: 'stop', msgs: [2], task }]))
    })

    test('总入口的包：另有名单；它还没回又补了一句，并进同一轮，重领一次拿到全部', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('发公告')
      expect(pack.kind).toBe('entry')
      expect(pack.roster.map(([id, , what]) => [id, what === ENTRY_SELF])).toEqual([
        ['demo-bot', true],
        ['aa', false],
        ['bb', false],
      ])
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

    test('派给自己：有空位的当场领走，满了的排队；回执、下一包、补、停都对；start 不收', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('改首页错字', '补一页说明')
      const own = (n: number, title: string) => ({
        op: 'dispatch',
        msgs: [n],
        to: 'demo-bot',
        title,
      })
      const before = s.view(chat_id)
      const begin = await s.report('demo-bot', pack, { status: 'start', summary: '改错字' })
      expect(codeOf(begin)).toBe('invalid_arguments')
      if (!begin.ok) expect(begin.error.message).toContain('to 写你自己')
      // 没写明收得懂的客户端读不了几张的回执：写之前就拒绝。
      const both = [own(1, '改错字'), own(2, '写说明')]
      expect(codeOf(await s.route(pack, both))).toBe('invalid_arguments')
      expect(s.view(chat_id)).toEqual(before)
      const body = {
        status: 'route',
        summary: '两件我来转',
        actions: both,
        idempotency_key: 'both',
      }
      const got = chatReportData.parse(
        must(await s.report('demo-bot', pack, { ...body, tasks: true })),
      )
      // 收不懂的重发拿到普通回执，收得懂的照旧取回编号；谁也没有多建。
      const { tasks: _tasks, ...plain } = got as typeof got & { tasks: unknown }
      expect(must(await s.report('demo-bot', pack, body))).toEqual(plain)
      expect(must(await s.report('demo-bot', pack, { ...body, tasks: true }))).toEqual(got)
      const ids = s.view(chat_id).cards.map((c) => c.task.id) as [string, string]
      expect('tasks' in got ? got.tasks : null).toEqual([
        { title: '改错字', task_id: ids[0], claim_id: expect.any(String) },
        { title: '写说明', task_id: ids[1], note: '手上的交了再领' },
      ])
      expect(s.view(chat_id).cards.map((c) => c.task.status)).toEqual(['running', 'queued'])
      await s.say('demo-bot', '错字有两处', chat_id, ENTRY_WS)
      const next = (await s.next('demo-bot')) as EntryPack
      expect(next.roster[0]).toEqual(['demo-bot', '1/1', ENTRY_SELF])
      expect(next.tasks?.map(([id, who]) => [id, who])).toEqual(ids.map((id) => [id, 'demo-bot']))
      must(
        await s.route(next, [
          { op: 'attach', msgs: [3], task: ids[0] },
          { op: 'stop', msgs: [3], task: ids[1] },
        ]),
      )
      const after = s.view(chat_id).cards
      expect(after[0]?.notes).toMatchObject([{ text: '错字有两处', from: 'entry' }])
      expect(after.map((c) => c.task.status)).toEqual(['running', 'cancelled'])
    })

    test('一次回完：漏了一句、派给名单外的，整批不做；都对了一起生效', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('核对退款', '改首页', '哈哈')
      const before = s.view(chat_id)
      const send = (msgs: number[], to: string, more = {}) => ({
        op: 'dispatch',
        msgs,
        to,
        title: '做事',
        ...more,
      })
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
      // 能读外部内容的只能接只读的：没写只读，整批不做。
      expect(await refused([send([1], 'aa'), send([2], 'bb'), ignore])).toMatchObject([
        { action: 2 },
      ])
      // 依据了不在这一轮里的话：退回，不出错。
      const ask = { op: 'ask', msgs: [1, 999], text: '?' }
      expect((await refused([ask, send([2], 'aa'), ignore]))?.[0]?.message).toContain('999')
      const both = [{ op: 'ask', msgs: [1], text: '?' }, send([1, 2], 'aa'), ignore]
      expect(codeOf(await s.route(pack, both))).toBe('invalid_arguments')
      must(await s.route(pack, [send([1], 'aa'), send([2], 'bb', { readonly: true }), ignore]))
      const v = s.view(chat_id)
      expect(v.cards.map((c) => [c.task.assignee, c.task.contract.goal, c.from])).toEqual([
        ['aa', '核对退款', [{ turn_id: pack.id, msgs: [1] }]],
        ['bb', '改首页', [{ turn_id: pack.id, msgs: [2] }]],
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
      must(await s.bot.startTask(task))
      const seen_note = s.view(chat_id).cards[0]?.notes.at(-1)?.note_id as string
      must(await s.bot.submit(task, { summary: '核对好了', seen_note }))
      expect(codeOf(await s.route(stop, [{ op: 'stop', msgs: [3], task }]))).toBe('route_rejected')
      expect(s.view(chat_id).cards[0]?.task.status).toBe('done')
    })

    test('同一批里按先后试：先停再补不行，几次补话加起来超了也不行，都没成就什么都没变', async () => {
      const s = await start()
      const { chat_id, pack } = await s.withEntry('核对退款')
      must(await s.route(pack, [{ op: 'dispatch', msgs: [1], to: 'aa', title: '核对' }]))
      const task = s.view(chat_id).cards[0]?.task.id as string
      for (let i = 1; i <= 9; i++) must(await s.notes.add(task, { text: `补 ${i}`, key: `${i}` }))
      await s.say('demo-bot', '也看前天的', chat_id, ENTRY_WS)
      await s.say('demo-bot', '算了', chat_id, ENTRY_WS)
      const next = await s.next('demo-bot')
      const before = s.view(chat_id)
      const [attach, stop] = [
        { op: 'attach', msgs: [2], task },
        { op: 'stop', msgs: [3], task },
      ]
      const refused = async (actions: object[]) => {
        const r = await s.route(next, actions)
        expect(codeOf(r)).toBe('route_rejected')
        expect(s.view(chat_id)).toEqual(before)
        return routeRejected.parse(detailsOf(r)).problems
      }
      expect(await refused([stop, attach])).toMatchObject([{ action: 2 }])
      const twice = [attach, { ...attach, msgs: [3] }]
      expect(await refused(twice)).toMatchObject([{ action: 2, left: { chars_left: 0 } }])
      must(await s.route(next, [attach, stop]))
      expect(s.view(chat_id).cards[0]?.task.status).toBe('cancelled')
    })

    test('在别处交代的：只有总入口能建，名单外、接不了的不行；暂停后都不行', async () => {
      const s = await start()
      await s.withEntry('你好')
      let key = 0
      const relay = (role: string, assignee: string) =>
        s.bot.relay(role, ENTRY_WS, { assignee, goal: '补日报', key: `r-${++key}` })
      // 没开建任务的，和现在一样；开了而不是总入口的见 `chat-entry.test.ts`。
      expect(codeOf(await relay('aa', 'bb'))).toBe('forbidden')
      expect((await relay('demo-bot', 'cc')).ok).toBe(false)
      expect(codeOf(await relay('demo-bot', 'bb'))).toBe('external_reader_limit')
      const long = { assignee: 'aa', goal: '长'.repeat(DELIVERY_GOAL_MAX + 1), key: 'long' }
      expect(codeOf(await s.bot.relay('demo-bot', ENTRY_WS, long))).toBe('task_too_long')
      expect(must(await relay('demo-bot', 'aa'))).toMatchObject({
        assignee: 'aa',
        basis: { kind: 'relayed', entry: 'demo-bot' },
      })
      const paused = { role: 'demo-bot', can_send_to: null, deliverable: null, paused: true }
      must(await saveEntry(s.entry, ENTRY_WS, paused))
      expect(codeOf(await relay('demo-bot', 'aa'))).toBe('not_entry')
    })

    test('口头交代的每天有上限；到数了，原样重发仍拿得回原来那张', async () => {
      const s = await start()
      await s.withEntry('你好')
      const relay = (key: string, assignee = 'aa') =>
        s.bot.relay('demo-bot', ENTRY_WS, { assignee, goal: '补日报', key })
      const setting = { role: 'demo-bot', can_send_to: null, deliverable: null, paused: false }
      must(await saveEntry(s.entry, ENTRY_WS, setting))
      const made: TaskView[] = []
      for (let i = 1; i <= ENTRY_DAILY_RELAYED_MAX; i++) made.push(must(await relay(`r-${i}`)))
      const last = `r-${ENTRY_DAILY_RELAYED_MAX}`
      expect(must(await relay(last)).id).toBe(made.at(-1)?.id as string)
      expect(codeOf(await relay(last, 'cc'))).toBe('idempotency_conflict')
      expect(codeOf(await relay('new'))).toBe('dispatch_limit')
      expect((await s.entry.setting(ENTRY_WS))?.today.relayed).toBe(ENTRY_DAILY_RELAYED_MAX)
      s.advance(24 * 60 * MINUTE)
      expect(codeOf(await relay('new'))).toBe('ok')
    })

    // ---------- 点头与补话 ----------

    const withTask = async () => {
      const s = await start()
      const { chat_id } = await s.say('aa', '发布')
      const { cards } = await (async () => {
        const seen = s.view(chat_id).seen
        must(await s.chat.toTask({ chat_id, msgs: [1], to: 'aa', seen, key: 't' }))
        return s.view(chat_id)
      })()
      const task = cards[0]?.task.id as string
      must(await s.bot.startTask(task))
      const card = () => s.view(chat_id).cards[0]
      /** 问一件，使用者点同意；它还没来取。 */
      const askAndAgree = async (thing: ImportantThing, key: string) => {
        const approval_id = must(await s.bot.ask(task, thing, key))
        must(await s.approvals.decide(task, { approval_id, decision: 'agreed' }))
        return approval_id
      }
      /** 正常走一遍：问、点同意、它重新领走。 */
      const agree = async (thing: ImportantThing, key: string) => {
        const approval_id = await askAndAgree(thing, key)
        must(await s.bot.startTask(task))
        return approval_id
      }
      return { ...s, chat_id, task, card, askAndAgree, agree }
    }

    test('等点头：卡片上写哪一件；答一次就关闭，再点没有用', async () => {
      const s = await withTask()
      const approval_id = must(await s.bot.ask(s.task, PUBLISH, 'a'))
      expect(s.card()?.task.claim?.paused_at).not.toBeNull()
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
      // 它来取之前计时一直停着，卡片写在等它，不写在做。
      expect(s.card()?.task.claim?.paused_at).not.toBeNull()
      expect(s.card()?.stage_note).toBe('等它来取')
      must(await s.bot.startTask(s.task))
      expect(s.card()?.task.claim?.paused_at).toBeNull()
      expect(s.card()?.stage_note).toBeNull()
      expect(s.card()?.approvals).toMatchObject([{ state: 'agreed' }])
    })

    test('等点头时只能报失败；同一个号再问是同一件；同时最多一件在等', async () => {
      const s = await withTask()
      const approval_id = must(await s.bot.ask(s.task, PUBLISH, 'a'))
      expect(must(await s.bot.ask(s.task, PUBLISH, 'a'))).toBe(approval_id)
      const other = { ...PUBLISH, detail: '构建号 2' }
      expect(codeOf(await s.bot.ask(s.task, other, 'a'))).toBe('submission_conflict')
      expect(codeOf(await s.bot.ask(s.task, other, 'b'))).toBe('awaiting_approval')
      expect(codeOf(await s.bot.submit(s.task, { summary: '好了', did: [] }))).toBe(
        'awaiting_approval',
      )
      must(await s.bot.failTask(s.task))
      expect(s.card()).toMatchObject({
        block_seq: null,
        task: { status: 'failed' },
        approvals: [{ state: 'void', why: 'failed' }],
      })
    })

    test('点了以后要重新领：领之前旧的领取号只能报失败，别的都不收，写明重新领', async () => {
      for (const decision of ['agreed', 'declined'] as const) {
        const s = await withTask()
        const approval_id = must(await s.bot.ask(s.task, PUBLISH, 'a'))
        must(await s.approvals.decide(s.task, { approval_id, decision }))
        const before = s.card()
        for (const r of [
          await s.bot.submit(s.task, { summary: '好了', did: [{ approval_id }] }),
          await s.bot.ask(s.task, { ...PUBLISH, detail: '构建号 2' }, 'b'),
          await s.bot.ask(s.task, PUBLISH, 'a'),
        ]) {
          expect(codeOf(r)).toBe('awaiting_approval')
          if (!r.ok) expect(r.error.message).toContain('重新领')
        }
        expect(s.card()).toEqual(before)
        must(await s.bot.startTask(s.task))
        // 重新领走以后：同一个号还是那一件，交结果照常收。
        expect(must(await s.bot.ask(s.task, PUBLISH, 'a'))).toBe(approval_id)
        must(await s.bot.submit(s.task, { summary: '好了', did: [{ approval_id }] }))
        expect(s.card()?.task.status).toBe(decision === 'agreed' ? 'done' : 'verifying')
      }
      const s = await withTask()
      await s.askAndAgree(PUBLISH, 'a')
      must(await s.bot.failTask(s.task))
      expect(s.card()).toMatchObject({
        task: { status: 'failed' },
        approvals: [{ state: 'void', why: 'failed' }],
      })
    })

    test('重发号按任务和角色认：换了人用同一个号是新的一件，同一个 bot 换会话还是原来那件', async () => {
      const s = await withTask()
      const mine = await s.agree(PUBLISH, 'k')
      must(await s.bot.startTask(s.task))
      expect(must(await s.bot.ask(s.task, PUBLISH, 'k'))).toBe(mine)
      expect(s.card()?.approvals).toHaveLength(1)
      must(await s.owner.handOff(s.task, 'cc'))
      must(await s.bot.startTask(s.task))
      // 换了人，内容不一样也不算冲突：两边各记各的号。
      const theirs = must(await s.bot.ask(s.task, { ...PUBLISH, detail: '构建号 2' }, 'k'))
      expect(theirs).not.toBe(mine)
      expect(s.card()?.approvals).toMatchObject([
        { approval_id: mine, state: 'void', why: 'handed_off' },
        { approval_id: theirs, state: 'waiting' },
      ])
    })

    test('同一个点头编号写两次、一次写超过五件：不收，任务还在做', async () => {
      const s = await withTask()
      const approval_id = await s.agree(PUBLISH, 'a')
      const many = [1, 2, 3, 4, 5, 6].map((i) => ({ ...PUBLISH, detail: `构建号 ${i}` }))
      for (const did of [[{ approval_id }, { approval_id }], many])
        expect(codeOf(await s.bot.submit(s.task, { summary: '好了', did }))).toBe(
          'invalid_arguments',
        )
      expect(s.card()).toMatchObject({
        task: { status: 'running' },
        approvals: [{ state: 'agreed' }],
      })
      must(await s.bot.submit(s.task, { summary: '好了', did: [{ approval_id }] }))
    })

    test('补话写到放不下为止，仍问得了一件写到最长的点头', async () => {
      const s = await withTask()
      const add = (text: string) => s.notes.add(s.task, { text, key: text })
      // 四个字节的字先碰到说明的字节，不是字数。
      const r = await add('🌻'.repeat(NOTES_UNREAD_CHARS_MAX))
      expect(codeOf(r)).toBe('note_refused')
      const left = roomLeft.parse(detailsOf(r))
      const bytes = 'bytes_left' in left ? left.bytes_left : 0
      expect(bytes).toBeGreaterThan(0)
      must(await add('🌻'.repeat(Math.floor(bytes / 4)) + 'x'.repeat(bytes % 4)))
      expect(codeOf(await add('再来一句长的'.repeat(3)))).toBe('note_refused')
      const longest = { ...PUBLISH, target: '\u0001'.repeat(APPROVAL_TARGET_MAX) }
      must(await s.bot.ask(s.task, longest, 'a'))
    })

    test('没用完的最多五件；用掉一件交了结果，都点过头的直接完成', async () => {
      const s = await withTask()
      const ids: string[] = []
      for (let i = 1; i <= 5; i++)
        ids.push(await s.agree({ ...PUBLISH, detail: `第 ${i} 笔` }, `${i}`))
      const sixth = await s.bot.ask(s.task, PUBLISH, '6')
      expect(codeOf(sixth)).toBe('approval_limit')
      if (!sixth.ok)
        for (const part of ['5 件', '没得到同意不能做', '没做完不能报完成'])
          expect(sixth.error.message).toContain(part)
      expect(s.card()?.approvals).toHaveLength(5)
      const did = ids.map((approval_id) => ({ approval_id }))
      must(await s.bot.submit(s.task, { summary: '好了', did }))
      expect(s.card()).toMatchObject({ task: { status: 'done' }, concerns: [] })
      expect(s.card()?.approvals.map((a) => a.state)).toEqual(Array(5).fill('used'))
    })

    test('等使用者看的原因是核对出来的：没写、没问过、没说做没做，各是一条', async () => {
      const s = await withTask()
      const used = await s.agree(PUBLISH, 'a')
      await s.agree({ ...PUBLISH, detail: '构建号 2' }, 'b')
      // 问过点头却没写做了哪几件，或写了不是这张的编号：不收。
      for (const more of [{}, { did: [{ approval_id: 'a-ffffffffffffffff' }] }])
        expect(codeOf(await s.bot.submit(s.task, { summary: '好了', ...more }))).toBe(
          'invalid_arguments',
        )
      const did = [{ approval_id: used }, { ...PUBLISH, detail: '构建号 3' }]
      must(await s.bot.submit(s.task, { summary: '好了', did }))
      expect(s.card()?.task.status).toBe('verifying')
      expect(s.card()?.concerns).toEqual([
        { why: 'unasked', thing: { ...PUBLISH, detail: '构建号 3' } },
        { why: 'unreported', thing: { ...PUBLISH, detail: '构建号 2' } },
      ])
    })

    test('等点头时断开：旧卡关了、不用再点，写明给换人或停；重新接上也不恢复', async () => {
      const s = await withTask()
      const approval_id = must(await s.bot.ask(s.task, PUBLISH, 'a'))
      must(await s.bot.disconnect('aa'))
      const closed = {
        block_seq: null,
        stage_note: '它已经断开，这一次不用点了。可以换人或停',
        approvals: [{ state: 'void', why: 'disconnected' }],
      }
      expect(s.card()).toMatchObject(closed)
      must(await s.bot.reconnect('aa'))
      expect(s.card()).toMatchObject(closed)
      const agree = { approval_id, decision: 'agreed' } as const
      expect(codeOf(await s.approvals.decide(s.task, agree))).toBe('approval_closed')
    })

    test('交了还在等看时断开：只关还没用的那件，用掉的不动；退回重做、重新接上都不恢复', async () => {
      const s = await withTask()
      const used = await s.agree(PUBLISH, 'a')
      await s.agree({ ...PUBLISH, detail: '构建号 2' }, 'b')
      must(await s.bot.submit(s.task, { summary: '好了', did: [{ approval_id: used }] }))
      expect(s.card()?.approvals.map((a) => a.state)).toEqual(['used', 'agreed'])
      must(await s.bot.disconnect('aa'))
      const after = [{ state: 'used' }, { state: 'void', why: 'disconnected' }]
      expect(s.card()).toMatchObject({ task: { status: 'verifying' }, approvals: after })
      must(await s.bot.reconnect('aa'))
      must(await s.owner.giveBack(s.task))
      must(await s.bot.startTask(s.task))
      expect(s.card()?.approvals).toMatchObject(after)
      // 用过的编号不能再用一次。
      must(await s.bot.submit(s.task, { summary: '又好了', did: [{ approval_id: used }] }))
      expect(s.card()?.concerns).toMatchObject([{ why: 'void' }])
    })

    test('同意之后：换会话仍算；退回、失败后重试给它、转走，都永久不算', async () => {
      const cases: Record<string, (s: Awaited<ReturnType<typeof withTask>>) => Promise<unknown>> = {
        returned: async (s) => {
          must(await s.bot.submit(s.task, { summary: '好了', did: [] }))
          must(await s.owner.giveBack(s.task))
        },
        failed: async (s) => {
          must(await s.bot.failTask(s.task))
          must(await s.owner.retry(s.task))
        },
        handed_off: async (s) => {
          must(await s.owner.handOff(s.task, 'cc'))
          must(await s.owner.handOff(s.task, 'aa'))
        },
      }
      for (const [why, happen] of Object.entries(cases)) {
        const s = await withTask()
        const approval_id = await s.agree(PUBLISH, 'a')
        must(await s.bot.startTask(s.task))
        expect(s.card()?.approvals).toMatchObject([{ state: 'agreed' }])
        await happen(s)
        must(await s.bot.startTask(s.task))
        expect(s.card()?.approvals).toMatchObject([{ approval_id, state: 'void', why }])
      }
    })

    test('同意之后又补了一句：那次同意不算了', async () => {
      const s = await withTask()
      await s.askAndAgree(PUBLISH, 'a')
      must(await s.notes.add(s.task, { text: '标题再改短', key: 'n' }))
      expect(s.card()?.approvals).toMatchObject([{ state: 'void', why: 'note' }])
    })

    test('补话：同一次提交只记一条；没确认过的写满就不收，领过也不行；交了以后不收，写明该怎么办', async () => {
      const s = await withTask()
      const add = (text: string, key: string) => s.notes.add(s.task, { text, key })
      expect(must(await add('一句', 'a'))).toEqual(must(await add('一句', 'a')))
      expect(s.card()).toMatchObject({ note_refusal: null, notes: [{ text: '一句', seen: false }] })
      const long = await add('x'.repeat(1999), 'b')
      expect(codeOf(long)).toBe('note_refused')
      if (!long.ok) expect(roomLeft.parse(long.error.details)).toEqual({ chars_left: 1998 })
      for (let i = 2; i <= 10; i++) must(await add(`第 ${i} 句`, `k${i}`))
      const full = await add('第 11 句', 'k11')
      expect(codeOf(full)).toBe('note_refused')
      expect(roomLeft.parse(detailsOf(full))).toEqual({ chars_left: 0 })
      // 只领过不算看过；带回编号交了，就不能再补。
      must(await s.bot.startTask(s.task))
      expect(codeOf(await add('第 11 句', 'k11'))).toBe('note_refused')
      const seen_note = s.card()?.notes.at(-1)?.note_id as string
      must(await s.bot.submit(s.task, { summary: '好了', seen_note }))
      expect(codeOf(await add('还有', 'z'))).toBe('note_refused')
      expect(s.card()?.note_refusal).not.toBeNull()
    })

    test('补话字数没满、任务说明放不下的，写还剩多少字节；照它写就放得下', async () => {
      const s = await withTask()
      const add = (text: string) => s.notes.add(s.task, { text, key: text })
      const r = await add('🙂'.repeat(2000))
      expect(codeOf(r)).toBe('note_refused')
      const left = roomLeft.parse(detailsOf(r))
      const bytes = 'bytes_left' in left ? left.bytes_left : 0
      expect(codeOf(await add('x'.repeat(Math.min(bytes, 2000))))).toBe('ok')
      expect(bytes).toBeGreaterThan(0)
    })

    test('没看过补话就交：不收，给全文和编号；带旧编号再退、只给后面那句，带最新的才收', async () => {
      const s = await withTask()
      const add = async (text: string) =>
        must(await s.notes.add(s.task, { text, key: text })).note_id
      const submit = (seen_note?: string) =>
        s.bot.submit(s.task, { summary: '好了', ...(seen_note === undefined ? {} : { seen_note }) })
      const first = await add('只看台湾')
      for (const r of [await submit(), await submit()]) {
        expect(codeOf(r)).toBe('notes_unread')
        expect(notesUnread.parse(detailsOf(r))).toEqual({ notes: ['只看台湾'], seen_note: first })
      }
      const second = await add('按周分')
      const old = await submit(first)
      expect(codeOf(old)).toBe('notes_unread')
      expect(notesUnread.parse(detailsOf(old))).toEqual({
        notes: ['按周分'],
        seen_note: second,
      })
      expect(s.card()?.task.status).toBe('running')
      must(await submit(second))
      expect(s.card()?.task.status).toBe('done')
    })

    test('页面上只写来没来领过；转给别人以后重新算', async () => {
      const s = await withTask()
      must(await s.notes.add(s.task, { text: '只看台湾', key: 'n' }))
      must(await s.bot.startTask(s.task))
      expect(s.card()?.notes).toMatchObject([{ seen: true }])
      must(await s.owner.handOff(s.task, 'cc'))
      expect(s.card()?.notes).toMatchObject([{ seen: false }])
      must(await s.bot.startTask(s.task))
      const seen_note = s.card()?.notes.at(-1)?.note_id as string
      must(await s.bot.submit(s.task, { summary: '好了', seen_note }))
    })
  })
}
