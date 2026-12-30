import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import {
  APPROVALS_OPEN_MAX,
  type AskedApproval,
  approvalLimit,
  BRIEF_APPROVAL_CUT,
  BRIEF_NOTES_HOW,
  briefApproval,
  briefNotes,
  CAPABILITY_TOOLS,
  CHAT_OPEN_BYTES_MAX,
  CHAT_PACK_MAX_BYTES,
  type ChatMaterialLine,
  chatClaimData,
  chatClaimRequest,
  chatPage,
  chatReportData,
  chatReportRequest,
  chatReportTexts,
  chatRoom,
  createDeliveryTaskRequest,
  deliverableSpec,
  deliverableVersion,
  deliveryReportData,
  deliveryReportRequest,
  ENTRY_DISPATCH_MAX,
  ENTRY_NO_NOTICE,
  ENTRY_SELF,
  type EntryPack,
  entryActions,
  entryPack,
  entryRule,
  jsonBytes,
  layoutBriefApproval,
  layoutChatPack,
  layoutChatPage,
  leastBriefApproval,
  ledgerEvent,
  loadWorkspaces,
  mergeMsgs,
  raindownReportInput,
  raindownReportOp,
  reportStatusProblem,
  roleCallInput,
  rolePinnedDeliverable,
  roleReportInput,
  roleToolInput,
  roomLeft,
  routeRejected,
  TASK_EVENT_RULES,
  taskClaimOp,
  taskCreateDeliveryOp,
  workspaceEntry,
  workspaceSchema,
} from '../src/index.ts'
import { type TaskEventOut, toEventOut } from '../src/ledger/protocol.ts'
import { PINNED_GENERAL } from './helpers.ts'

/** 对话、总入口、点头和补话的格式（add-conversation 1.1–1.4）。 */

const hex = '0123456789abcdef'
const [chat_id, turn_id, claim_id, approval_id, note_id] = ['h', 'q', 'c', 'a', 'n'].map(
  (p) => `${p}-${hex}`,
) as [string, string, string, string, string]
const thing = { action: 'publish', target: 'demo-app', detail: '构建号 1' }
const report = { key: `k:${'a'.repeat(64)}`, digest: 'b'.repeat(64) }
const at = '2026-12-28T00:00:00.000Z'

const parses = (type: string, payload: object, scope: object = { task_id: 't_1' }) =>
  ledgerEvent.safeParse({
    seq: 1,
    ts: at,
    type,
    workspace: 'ws/demo',
    actor: 'user',
    ...scope,
    payload,
  }).success

describe('事件', () => {
  const ended = (more: object) => parses('chat.ended', { chat_id, turn_id, ...more }, {})

  test('一轮怎么结束的，和带的东西对得上才收', () => {
    const done = [{ op: 'dispatch', msgs: [1], task: 't_1' }]
    for (const [body, good] of [
      [{ how: 'replied', claim_id, reply: 2, report }, true],
      [{ how: 'replied', reply: 2 }, false],
      [{ how: 'started', claim_id, done: [{ op: 'start', msgs: [1], task: 't_1' }] }, true],
      [{ how: 'started', claim_id, done }, false],
      [{ how: 'routed', claim_id, done }, true],
      [{ how: 'routed', claim_id }, false],
      [{ how: 'routed', claim_id, done: [{ op: 'reply', msgs: [1] }] }, false],
      [{ how: 'routed', claim_id, done: [{ op: 'reply', msgs: [1], reply: 2 }] }, true],
      [{ how: 'tasked', done: [{ op: 'task', msgs: [1], task: 't_1' }] }, true],
      [{ how: 'stopped' }, true],
      [{ how: 'stopped', claim_id }, false],
      [{ how: 'expired' }, true],
      [{ how: 'moved', reply: 2 }, false],
      [{ how: 'asked', claim_id, reply: 2 }, false],
    ] as const)
      expect([body, ended(body)]).toEqual([body, good])
  })

  test('对话的事件里放不进正文；只给使用者本人', () => {
    const sent = { chat_id, turn_id, to: 'aa', msgs: [1], refs: [], key: report.key }
    expect(parses('chat.sent', sent, {})).toBe(true)
    expect(parses('chat.sent', { ...sent, text: '原话' }, {})).toBe(false)
    // 重发号由外面给，只收摘要：不然原话能从这里留下来，删了正文也还在。
    for (const key of ['这是正文', 'k', `k:${'A'.repeat(64)}`])
      expect([key, parses('chat.sent', { ...sent, key }, {})]).toEqual([key, false])
    const event = (type: string, payload: object) =>
      ({
        seq: 1,
        ts: at,
        type,
        workspace: 'ws/demo',
        actor: 'user',
        payload,
      }) as unknown as TaskEventOut
    for (const [type, payload] of [
      ['chat.sent', sent],
      ['chat.ended', { chat_id, turn_id, how: 'stopped' }],
      ['chat.deleted', { chat_id }],
    ] as const) {
      expect(toEventOut(event(type, payload), { kind: 'user' })).not.toBeNull()
      for (const kind of ['role', 'other'])
        expect(
          toEventOut(event(type, payload), {
            kind,
            reads_external: true,
          } as unknown as Parameters<typeof toEventOut>[1]),
        ).toBeNull()
    }
  })

  test('重新排队的写明从哪一轮来、为什么；不另写转了哪几句', () => {
    const from = { turn_id: 'q-fedcba9876543210', why: 'rest' }
    const sent = { chat_id, turn_id, to: 'aa', msgs: [1], refs: [], key: report.key }
    for (const why of ['moved', 'rest', 'again'])
      expect(parses('chat.sent', { ...sent, from: { ...from, why } }, {})).toBe(true)
    for (const bad of [
      { from: { ...from, why: 'later' } },
      { from: { ...from, turn_id } },
      { from, refs: [2] },
    ])
      expect([bad, parses('chat.sent', { ...sent, ...bad }, {})]).toEqual([bad, false])
    expect(mergeMsgs([3], [1, 3], [2])).toEqual([1, 2, 3])
  })

  test('总入口的一次决定：账本和上报拦的一样，超张数、又问又派、答两次都不收', () => {
    const send = (n: number) => ({ op: 'dispatch', msgs: [n] })
    const say = (op: string, n: number) => ({ op, msgs: [n] })
    for (const [actions, good] of [
      [[1, 2, 3, 4, 5].map(send), true],
      [[1, 2, 3, 4, 5, 6].map(send), false],
      [[say('ask', 1), send(1)], false],
      [[say('ask', 1), send(2)], true],
      [[say('reply', 1), say('reply', 2)], false],
      [[say('ask', 1), say('ask', 2)], false],
    ] as const) {
      const done = actions.map((a) => ({
        ...a,
        ...(a.op === 'dispatch' ? { task: 't_1' } : { reply: 9 }),
      }))
      const asked = actions.map((a) => ({
        ...a,
        ...(a.op === 'dispatch' ? { to: 'aa', title: '做事' } : { text: '好' }),
      }))
      expect([
        actions,
        ended({ how: 'routed', claim_id, done }),
        entryActions.safeParse(asked).success,
      ]).toEqual([actions, good, good])
    }
  })

  test('断开时关点头：交了还在等看的也能关；别的结束了的不能', () => {
    const { from } = TASK_EVENT_RULES['task.approval_closed']
    expect([...from].sort()).toEqual(['blocked', 'running', 'verifying'])
  })

  test('点头：申请要写明哪一件；决定只有同意和不同意', () => {
    const blocked = { reason: 'approval', message: '等你点头', report }
    expect(parses('task.blocked', { ...blocked, approval: { approval_id, ...thing } })).toBe(true)
    for (const bad of [{ action: 'other' }, { target: '长'.repeat(101) }, { detail: '' }])
      expect(
        parses('task.blocked', { ...blocked, approval: { approval_id, ...thing, ...bad } }),
      ).toBe(false)
    const decided = (decision: string) =>
      parses('task.unblocked', { approval: { approval_id, decision }, await_pickup: undefined })
    expect(['agreed', 'declined', 'later'].map(decided)).toEqual([true, true, false])
  })
})

describe('bot 那一头', () => {
  const report1 = (body: object) => chatReportRequest.safeParse({ claim_id, ...body }).success

  test('四种状态各要带什么', () => {
    const actions = [{ op: 'ignore', msgs: [1] }]
    for (const [body, good] of [
      [{ status: 'reply', summary: '好' }, true],
      [{ status: 'reply', summary: '长'.repeat(2001) }, false],
      [{ status: 'failed', summary: '不行', reason: '登录不上' }, true],
      [{ status: 'failed', summary: '不行' }, false],
      [{ status: 'start', summary: '长'.repeat(30) }, true],
      [{ status: 'start', summary: '长'.repeat(31) }, false],
      [{ status: 'route', summary: '好', actions }, true],
      [{ status: 'route', summary: '好' }, false],
      [{ status: 'reply', summary: '好', actions }, false],
      [{ status: 'ready', summary: '好' }, false],
    ] as const)
      expect([body, report1(body)]).toEqual([body, good])
  })

  test('bot 写的每一处文字都列得出来，收之前逐处查密钥', () => {
    const texts = (body: object) => chatReportTexts(chatReportRequest.parse({ claim_id, ...body }))
    expect(texts({ status: 'failed', summary: '甲', reason: '乙' })).toEqual(['甲', '乙'])
    const actions = [
      { op: 'reply', msgs: [1], text: '丙' },
      { op: 'ask', msgs: [2], text: '丁' },
      { op: 'dispatch', msgs: [3], to: 'aa', title: '戊' },
      { op: 'ignore', msgs: [4] },
    ]
    expect(texts({ status: 'route', summary: '甲', actions })).toEqual(['甲', '丙', '丁', '戊'])
  })

  test('没回的话装不装得下：按碰到的那个限制写，正好放得下和多一个', () => {
    const one = (text: string) => chatRoom([[1, text]])
    expect(one('好'.repeat(2000))).toEqual({ ok: true })
    expect(one('好'.repeat(2001))).toEqual({ ok: false, left: { chars_left: 2000 }, chars: 2000 })
    const wide = one('🙂'.repeat(1650))
    if (wide.ok || !('bytes_left' in wide.left)) throw new Error('应当是字节不够')
    expect(one('🙂'.repeat(wide.chars))).toEqual({ ok: true })
    expect(wide.chars).toBe(Math.floor(wide.left.bytes_left / 4))
    const many = Array.from({ length: 21 }, (_, i) => [i + 1, '好'] as const)
    expect(chatRoom(many.slice(1))).toEqual({ ok: true })
    expect(chatRoom(many)).toEqual({ ok: false, left: { chars_left: 0 }, chars: 0 })
    // 编号的位数也占地方：用真的编号算。
    const at = (n: number) => chatRoom([[n, '🙂'.repeat(wide.chars)]]).ok
    expect([at(1), at(10_000)]).toEqual([true, false])
  })

  test('用错状态：写明这个编号能用哪几种', () => {
    for (const s of ['reply', 'failed', 'start', 'route'])
      expect(reportStatusProblem(turn_id, s)).toBeNull()
    for (const s of ['ready', 'question', 'blocked', 'approval', undefined])
      expect(reportStatusProblem(turn_id, s)).toContain('reply、failed、start、route')
    for (const s of ['ready', 'question', 'blocked', 'failed', 'approval'])
      expect(reportStatusProblem('t_1', s)).toBeNull()
    for (const s of ['reply', 'start', 'route', 'progress'])
      expect(reportStatusProblem('t_1', s)).toContain('question、ready、blocked、failed、approval')
  })

  test('总入口的决定：答和问各一个，最多派五张，同一句不能又问又派', () => {
    const errors = (actions: object[]) => {
      const r = entryActions.safeParse(actions)
      return r.success ? [] : r.error.issues.map((i) => i.message)
    }
    const send = (n: number) => ({ op: 'dispatch', msgs: [n], to: 'aa', title: '做事' })
    const say = (op: string, n: number) => ({ op, msgs: [n], text: '好' })
    const many = Array.from({ length: ENTRY_DISPATCH_MAX + 1 }, (_, i) => send(i + 1))
    expect(errors(many.slice(1))).toEqual([])
    expect(errors(many).join()).toContain('最多派 5 张')
    expect(errors([send(1), { ...send(1), to: 'bb' }, say('reply', 1)])).toEqual([])
    expect(errors([send(1), say('reply', 1), send(1)]).join()).toContain('第 1 个和第 3 个决定一样')
    for (const other of [send(1), say('reply', 1), say('ask', 1)])
      expect(errors([other, { op: 'ignore', msgs: [1] }]).join()).toContain('第 1 个和第 2 个')
    expect(errors([say('reply', 1), say('reply', 2)]).join()).toContain('reply 最多一个')
    expect(errors([say('ask', 1), say('ask', 2)]).join()).toContain('ask 最多一个')
    expect(errors([say('ask', 1), send(1)]).join()).toContain('第 1 句')
    expect(errors([{ ...send(1), deliverable: 'general' }])).toHaveLength(1)
    expect(errors([{ ...send(1), readonly: false }])).toHaveLength(1)
  })

  test('领取、回执、seen 的写法', () => {
    const pack = {
      kind: 'chat',
      id: turn_id,
      claim_id,
      project: 'ws/demo-app',
      owner: [[1, '你好']],
    }
    const entry = { ...pack, kind: 'entry', roster: [['aa', '0/1', '查订单']] }
    expect(chatClaimData.safeParse(pack).success).toBe(true)
    expect(chatClaimData.safeParse(entry).success).toBe(true)
    expect(chatClaimData.safeParse({ ...pack, roster: entry.roster }).success).toBe(false)
    const seen = `${chat_id}:13`
    expect(chatClaimRequest.safeParse({}).success).toBe(true)
    expect(chatClaimRequest.safeParse({ seen }).success).toBe(true)
    for (const bad of [chat_id, `${chat_id}:0`, '13'])
      expect(chatClaimRequest.safeParse({ seen: bad }).success).toBe(false)
    // 当面说的只有两方；转来的写明是谁，角色带前缀，名字叫 owner 的也分得清。
    const lines = (more: object) => [
      chatClaimData.safeParse({ ...pack, ...more }).success,
      chatPage.safeParse({ kind: 'chat', id: turn_id, part: 1, ...more }).success,
    ]
    for (const [more, good] of [
      [
        {
          before: [
            ['owner', '问'],
            ['me', '答', 'external'],
          ],
        },
        true,
      ],
      [
        {
          material: [
            ['owner', '旧话'],
            ['me', '答'],
            ['role:owner', '话', 'external'],
          ],
        },
        true,
      ],
      [{ before: [['role:aa', '话']] }, false],
      [{ material: [['aa', '话']] }, false],
      [{ material: [['role:', '话']] }, false],
      [{ material: [] }, false],
    ] as const)
      expect([more, ...lines(more)]).toEqual([more, good, good])
    const receipt = { seq: 1, seen }
    const queued = { ...receipt, task_id: 't_1', note: '手上的交了再领' }
    for (const good of [
      receipt,
      { ...receipt, more: 1 },
      { ...receipt, task_id: 't_1', claim_id },
      queued,
    ])
      expect(chatReportData.safeParse(good).success).toBe(true)
    for (const bad of [
      { ...queued, claim_id },
      { ...receipt, claim_id },
      { ...receipt, task_id: 't_1' },
      { ...receipt, note: queued.note },
    ])
      expect([bad, chatReportData.safeParse(bad).success]).toEqual([bad, false])
  })
})

describe('任务的上报', () => {
  const open = (body: object) =>
    deliveryReportRequest.safeParse({ claim_id, summary: '好', ...body }).success

  test('申请点头：一次一件、写全、带重发号', () => {
    const ask = { status: 'approval', did: [thing], idempotency_key: 'k' }
    expect(open(ask)).toBe(true)
    for (const bad of [
      { did: undefined },
      { did: [] },
      { did: [thing, thing] },
      { did: [{ approval_id }] },
      { idempotency_key: undefined },
      { fields: {} },
      { seen_note: note_id },
    ])
      expect([bad, open({ ...ask, ...bad })]).toEqual([bad, false])
  })

  test('动作写错：第一次出错就把六种动作和两种写法列全', () => {
    const did = [{ ...thing, action: 'deploy' }]
    const r = deliveryReportRequest.safeParse({
      claim_id,
      summary: '好',
      status: 'approval',
      did,
      idempotency_key: 'k',
    })
    const said = r.success ? '' : r.error.issues.map((i) => i.message).join()
    for (const word of ['publish', 'pay', 'message', 'delete', 'access', 'rules', 'approval_id'])
      expect(said).toContain(word)
  })

  test('交结果：did 最多五件、同一编号一次；别的状态不收', () => {
    const ready = { status: 'ready', fields: {} }
    for (const good of [{}, { did: [] }, { did: [{ approval_id }, thing] }, { seen_note: note_id }])
      expect(open({ ...ready, ...good })).toBe(true)
    for (const bad of [
      { did: Array(6).fill(thing) },
      { did: [{ approval_id }, { approval_id }] },
      { did: [{ approval_id, ...thing }] },
      { seen_note: 'n-1' },
    ])
      expect([bad, open({ ...ready, ...bad })]).toEqual([bad, false])
    const failed = { status: 'failed', reason: '做不了' }
    expect(open(failed)).toBe(true)
    expect(open({ ...failed, did: [] })).toBe(false)
  })
})

describe('回执和任务说明里的两段', () => {
  const receipt = {
    seq: 3,
    approval_id,
    state: 'waiting',
    url: 'http://127.0.0.1:8123/ui/tasks/t_1',
  }

  test('申请点头的回执：编号、此刻的结论、链接', () => {
    const agreed = { ...receipt, duplicate: true, state: 'agreed', note: '发吧' }
    for (const good of [receipt, agreed, { ...receipt, state: 'void', why: 'note' }, { seq: 3 }])
      expect(deliveryReportData.safeParse(good).success).toBe(true)
    for (const bad of [
      { ...receipt, state: 'void' },
      { ...receipt, why: 'note' },
    ])
      expect(deliveryReportData.safeParse(bad).success).toBe(false)
  })

  test('还能写多少：字数或字节，只写一种', () => {
    for (const good of [{ chars_left: 0 }, { bytes_left: 120 }])
      expect(roomLeft.safeParse(good).success).toBe(true)
    for (const bad of [{}, { bytes_left: -1 }, { chars_left: 1, bytes_left: 3 }])
      expect(roomLeft.safeParse(bad).success).toBe(false)
    const problems = [{ action: 2, message: '放不下', left: { bytes_left: 120 } }]
    expect(routeRejected.safeParse({ problems }).success).toBe(true)
  })

  test('没问过点头、没补过话，就没有那一段', () => {
    const asked = { approval_id, ...thing, state: 'waiting' }
    expect(briefApproval.safeParse({ items: [asked] }).success).toBe(true)
    expect(briefApproval.safeParse({ items: [] }).success).toBe(false)
    const given = { unread: ['改短点'], seen_note: note_id, how: BRIEF_NOTES_HOW }
    expect(briefNotes.safeParse({ ...given, more: 1, read: 3 }).success).toBe(true)
    // 给了正文就一定写编号和怎么带回来，没给正文也不能只给编号。
    for (const bad of [{ unread: ['改短点'] }, { seen_note: note_id, read: 1 }])
      expect(briefNotes.safeParse(bad).success).toBe(false)
    expect(briefNotes.safeParse({}).success).toBe(false)
  })

  const asked = (n: number, more: Partial<AskedApproval> = {}): AskedApproval => ({
    approval_id: `a-${String(n).padStart(16, '0')}`,
    state: 'agreed',
    action: 'pay',
    target: '字'.repeat(100),
    detail: '细'.repeat(500),
    ...more,
  })
  const good = (items: object[]) => briefApproval.safeParse({ items }).success

  test('点头那一段：最多一件在等，没用完的五件，其他结论五件；没给全的要标出来', () => {
    const some = (n: number, more: Partial<AskedApproval> = {}) =>
      Array.from({ length: n }, (_, i) => asked(i, more))
    expect(good(some(5))).toBe(true)
    expect(good(some(6))).toBe(false)
    expect(good([asked(1, { state: 'waiting' }), ...some(4)])).toBe(true)
    expect(good(some(2, { state: 'waiting' }))).toBe(false)
    expect(good(some(5, { state: 'declined' }))).toBe(true)
    expect(good(some(6, { state: 'declined' }))).toBe(false)
    const { detail: _detail, ...bare } = asked(1)
    expect(good([bare])).toBe(false)
    expect(good([{ ...bare, cut: true }])).toBe(false)
    const cut = { items: [{ ...bare, cut: true }], how: BRIEF_APPROVAL_CUT }
    expect(briefApproval.safeParse(cut).success).toBe(true)
  })

  test('装进多少字节都行：还能用的一件不漏、对象是全的，长的截短并写明先读全再动手', () => {
    const note = '附'.repeat(2000)
    const past = [1, 2, 3, 4, 5, 6].map((n) => asked(n, { state: 'void', why: 'note', note }))
    const open = [7, 8, 9, 10, 11].map((n) => asked(n, { note }))
    const all = [...past, ...open]
    const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
    const least = size(layoutBriefApproval(all, 0))
    for (const room of [0, least, 3000, 4226, 6000, 1_000_000]) {
      const got = briefApproval.parse(layoutBriefApproval(all, room))
      expect(size(got)).toBeLessThanOrEqual(Math.max(room, least))
      const shown = got.items.filter((a) => a.state === 'agreed')
      expect(shown.map((a) => a.approval_id)).toEqual(open.map((a) => a.approval_id))
      for (const a of shown) {
        expect(a.target).toBe('字'.repeat(100))
        const whole = a.detail === open[0]?.detail && a.note === note
        expect(a.cut === true).toBe(!whole)
      }
      expect(got.items.length + (got.more ?? 0)).toBe(all.length)
      expect(got.how === undefined).toBe(got.items.every((a) => a.cut === undefined))
    }
    expect(layoutBriefApproval([], 1000)).toBeNull()
    const short = asked(1, { target: 'demo-app', detail: '构建号 1' })
    expect(layoutBriefApproval([short], 1000)).toEqual({ items: [short] })
  })
})

describe('对外的格式', () => {
  test('角色的上报收新的状态和字段；命令行和别的会话里没有；建任务不收标题；约定文件和角色读到的都收 acts', () => {
    const base = { claim_id, status: 'ready', summary: '好', fields: {} }
    expect(deliveryReportRequest.safeParse(base).success).toBe(true)
    for (const extra of [
      { did: [] },
      { seen_note: note_id },
      { actions: [] },
      ...['approval', 'reply', 'start', 'route'].map((status) => ({ status })),
    ]) {
      const body = { id: 't_1', ...base, ...extra }
      expect([extra, roleReportInput.safeParse(body).success]).toEqual([extra, true])
      expect([extra, raindownReportInput.safeParse(body).success]).toEqual([extra, false])
    }
    // 任务的上报不收对话那几种，`actions` 也只给对话。
    for (const extra of [{ actions: [] }, { status: 'reply' }, { status: 'route' }])
      expect(deliveryReportRequest.safeParse({ ...base, ...extra }).success).toBe(false)
    const task = { goal: '整理', workspace: 'ws/demo' }
    expect(createDeliveryTaskRequest.safeParse(task).success).toBe(true)
    expect(createDeliveryTaskRequest.safeParse({ ...task, title: '整理' }).success).toBe(false)
    const { spec } = PINNED_GENERAL
    for (const schema of [deliverableSpec, rolePinnedDeliverable.shape.spec]) {
      expect(schema.safeParse(spec).success).toBe(true)
      expect(schema.safeParse({ ...spec, acts: ['publish'] }).success).toBe(true)
      expect(schema.safeParse({ ...spec, acts: ['deploy'] }).success).toBe(false)
    }
  })

  test('角色调用时按"通用的加上清单里多出来的"核；命令行仍是通用的那份', () => {
    const call = roleCallInput(raindownReportOp)
    const talk = { id: turn_id, claim_id, status: 'reply', summary: '好', idempotency_key: 'k' }
    expect(call.safeParse(talk).success).toBe(true)
    expect(raindownReportOp.input.safeParse(talk).success).toBe(false)
    expect(roleCallInput(taskClaimOp).safeParse({ seen: `${chat_id}:1` }).success).toBe(true)
    expect(taskClaimOp.input.safeParse({ seen: `${chat_id}:1` }).success).toBe(false)
  })

  test('约定写了 acts 才换版本，没写的和原来一样', () => {
    const spec = PINNED_GENERAL.spec as Parameters<typeof deliverableVersion>[0]
    const with_ = (acts?: string[]) => deliverableVersion({ ...spec, acts } as typeof spec)
    expect(with_(undefined)).toBe(deliverableVersion(spec))
    expect(with_(['publish'])).not.toBe(deliverableVersion(spec))
  })

  test('建任务的工具：总入口必须写重发号，不能选约定；指给谁和做法写哪样由中枢核', () => {
    const input = roleToolInput(taskCreateDeliveryOp)
    const good = { goal: '整理', workspace: 'ws/demo', assignee: 'aa', idempotency_key: 'k' }
    expect(input.safeParse(good).success).toBe(true)
    const byPage = { ...good, assignee: undefined, playbook: 'daily-check' }
    expect(input.safeParse(byPage).success).toBe(true)
    for (const bad of [
      { idempotency_key: undefined },
      { deliverable: 'general' },
      { readonly: true },
      { owner_sign_off: false },
    ])
      expect([bad, input.safeParse({ ...good, ...bad }).success]).toEqual([bad, false])
    // 六种写法都在说明里，每一种都照说明写得出来。
    for (const { value } of entryActions.element.options.map((o) => o.shape.op))
      expect(CAPABILITY_TOOLS.task_create.description).toContain(`op:"${value}"`)
  })
})

describe('项目文件的 entry', () => {
  const file = { id: 'demo-app', kind: 'product', name: '示例', description: '示例项目', repos: [] }

  test('旧文件读出来和写着的一样，不多一项', () => {
    const read = workspaceSchema.parse(file)
    expect(read).not.toHaveProperty('entry')
    expect(JSON.stringify(workspaceSchema.parse(read))).toBe(JSON.stringify(read))
  })

  test('写了的原样读出来，没写的项不补缺省值；写错的不算', () => {
    for (const entry of [
      { role: 'demo-bot' },
      { role: 'demo-bot', can_send_to: ['aa', 'bb'], deliverable: 'general', paused: true },
    ])
      expect(workspaceSchema.parse({ ...file, entry })).toMatchObject({ entry })
    expect(workspaceSchema.parse({ ...file, entry: { role: 'aa' } }).entry).toEqual({ role: 'aa' })
    for (const entry of [{}, { role: 'A' }, { role: 'aa', can_send_to: [] }, { role: 'aa', x: 1 }])
      expect(workspaceEntry.safeParse(entry).success).toBe(false)
  })

  test('升级前自己加的 entry 不是这个意思：项目照常读出来，当作没设', async () => {
    // 升级前存下的文件，一个字没改；`entry` 那时可以随便写。
    const old = (entry: string) => `# 项目：任务、角色和数据源都归在某个项目下。改这个文件立即生效。
id: demo-app
kind: product
name: 示例
description: 示例项目
repos:
  - /tmp/demo-app
${entry}
tags: [web]
`
    for (const entry of [
      '',
      'entry: index.ts',
      'entry: [a, b]',
      'entry: { main: index.ts }',
      'entry: 3',
    ]) {
      const home = mkdtempSync(join(tmpdir(), 'chat-entry-'))
      try {
        mkdirSync(join(home, 'config', 'workspaces'), { recursive: true })
        writeFileSync(join(home, 'config', 'workspaces', 'demo-app.yaml'), old(entry))
        const r = await loadWorkspaces(home)
        if (!r.ok) throw new Error(r.error.message)
        expect(r.data.issues).toEqual([])
        expect(r.data.workspaces.find((w) => w.id === 'demo-app')).toMatchObject({
          name: '示例',
          repos: ['/tmp/demo-app'],
        })
        expect(workspaceSchema.parse(parse(old(entry))).entry).toBeUndefined()
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  })
})

describe('领取的一包和翻看的一页怎么装', () => {
  const id = (n: number) => String(n).padStart(16, '0')
  /** 使用者的话写满：20 句、编码后正好到上限。 */
  const owner = (() => {
    const rows = Array.from({ length: 20 }, (_, i) => [1_000_000 + i, ''] as [number, string])
    const left = CHAT_OPEN_BYTES_MAX - jsonBytes(rows)
    return rows.map(([n], i) => [n, 'x'.repeat(i === 0 ? left : 0)] as [number, string])
  })()
  const full = (material: ChatMaterialLine[]): EntryPack => ({
    kind: 'entry',
    id: turn_id,
    claim_id,
    project: `ws/${'w'.repeat(60)}`,
    owner,
    before: Array.from({ length: 6 }, () => ['owner', '前'.repeat(250)]),
    material,
    more: '更早的：task_show 带这个 id 和 part=1',
    roster: Array.from({ length: 15 }, (_, i) => [
      `r${String(i).padStart(23, 'o')}`,
      '99/99',
      i === 0 ? ENTRY_SELF : `${'说'.repeat(20)}，${ENTRY_NO_NOTICE}`,
    ]),
    rule: entryRule(10_080),
    roster_more: 999,
    tasks: Array.from({ length: 15 }, (_, i) => [
      `t_${id(i)}`,
      `r${String(i).padStart(23, 'o')}`,
      '在做',
      '题'.repeat(15),
    ]),
  })

  test('样样写到最长：使用者的话一字不缩，整包仍不超过上限，资料写明没给全', () => {
    const material = Array.from(
      { length: 20 },
      (): ChatMaterialLine => [`role:r${'o'.repeat(23)}`, '\u0001'.repeat(2000), 'external'],
    )
    const pack = layoutChatPack(full(material))
    expect(jsonBytes(owner)).toBe(CHAT_OPEN_BYTES_MAX)
    expect(jsonBytes(pack)).toBeLessThanOrEqual(CHAT_PACK_MAX_BYTES)
    expect(pack.owner).toEqual(owner)
    expect(pack.roster).toHaveLength(15)
    // 说明去掉了，哪个是它自己、谁收不到通知仍看得出来。
    expect(pack.roster.map(([, , what]) => what)).toEqual([
      ENTRY_SELF,
      ...Array(14).fill(ENTRY_NO_NOTICE),
    ])
    expect(pack.rule).toBe(entryRule(10_080))
    expect(pack.before).toBeUndefined()
    expect(pack.material_more).toBeDefined()
    expect(pack.tasks?.length ?? 0).toBe(15 - (pack.tasks_more ?? 0))
    expect(jsonBytes(entryPack.parse({ ...pack, owner: [[1, 'x']] }))).toBeGreaterThan(0)
  })

  test('放得下就原样给；一句太长就切成几段，拼起来一个字不少', () => {
    const small = { ...full([['owner', '甲']]), owner: [[1, '看一下']] as [number, string][] }
    const { before: _before, more: _more, ...rest } = small
    expect(layoutChatPack(rest)).toEqual(rest)

    const long = '𠮷"字'.repeat(4000)
    const material: ChatMaterialLine[] = [
      ['owner', '甲'],
      ['me', long],
      ['owner', '乙'],
    ]
    const past = [{ material: [], before: [['owner', '更早的']] as ['owner', string][] }]
    const pages = []
    for (let part: number | undefined = 1; part !== undefined; part = pages.at(-1)?.next) {
      const page = chatPage.parse(layoutChatPage({ id: turn_id, part, material, past }))
      expect(jsonBytes(page)).toBeLessThanOrEqual(CHAT_PACK_MAX_BYTES)
      pages.push(page)
    }
    const pieces = pages.filter((p) => p.piece !== undefined)
    expect(pieces.map((p) => p.piece)).toEqual(pieces.map((_, i) => [i + 1, pieces.length]))
    expect(pieces.map((p) => p.material?.[0]?.[1]).join('') === long).toBe(true)
    expect(pages.at(-1)?.before).toEqual([['owner', '更早的']])
    // 从第几页起是更早的，领取时写的就是第几页。
    const more = layoutChatPack({ ...small, material }).more
    expect(more).toBe(`更早的：task_show 带这个 id 和 part=${pages.length}`)
  })
})

test('问不了点头：件数满了和地方不够是两种说法，都写明没得到同意不能做', () => {
  const count = approvalLimit(APPROVALS_OPEN_MAX, 1000)
  const room = approvalLimit(1, -1)
  expect(approvalLimit(APPROVALS_OPEN_MAX - 1, 0)).toBeNull()
  expect(count).toContain('5 件')
  expect(room).toContain('把 target 写短，仍要看得出是哪一个，细节放进 detail')
  for (const said of [count, room]) expect(said).toContain('没得到同意不能做，没做完不能报完成')
})

test('点头那一段最少占多少：没有还能用的就留出写到最长的一件，有了就按真的算', () => {
  const one: AskedApproval = { approval_id, state: 'agreed', ...thing } as AskedApproval
  const none = jsonBytes(leastBriefApproval([]))
  expect(none).toBeGreaterThan(600)
  expect(
    jsonBytes(leastBriefApproval([{ ...one, state: 'used' } as AskedApproval])),
  ).toBeGreaterThanOrEqual(none)
  expect(leastBriefApproval([one])).toEqual(layoutBriefApproval([one], 0) as never)
})
