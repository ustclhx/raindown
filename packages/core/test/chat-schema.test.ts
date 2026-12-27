import { describe, expect, test } from 'bun:test'
import {
  briefApproval,
  briefNotes,
  chatClaimData,
  chatClaimRequest,
  chatReportData,
  chatReportRequest,
  createDeliveryTaskRequest,
  deliverableSpec,
  deliverableVersion,
  deliveryReportData,
  deliveryReportRequest,
  ENTRY_DISPATCH_MAX,
  entryActions,
  ledgerEvent,
  OPEN_ROLE_TOOLS,
  openDeliveryReportData,
  openDeliveryReportRequest,
  raindownReportInput,
  reportStatusProblem,
  roleReportInput,
  roomLeft,
  routeRejected,
  workspaceSchema,
} from '../src/index.ts'
import { type TaskEventOut, toEventOut } from '../src/ledger/protocol.ts'
import { PINNED_GENERAL } from './helpers.ts'

/** 对话、总入口、点头和补话的格式（add-conversation 1.1–1.4）。对外的格式还没有接，这里同时核它们没变。 */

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
    const sent = { chat_id, turn_id, to: 'aa', msgs: [1], refs: [], key: 'k' }
    expect(parses('chat.sent', sent, {})).toBe(true)
    expect(parses('chat.sent', { ...sent, text: '原话' }, {})).toBe(false)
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
    expect(errors([send(1), send(1), say('reply', 1)])).toEqual([])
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
    const receipt = { seq: 1, seen }
    const queued = { ...receipt, task_id: 't_1', note: '手上的交了再领' }
    for (const good of [
      receipt,
      { ...receipt, more: 1 },
      { ...receipt, task_id: 't_1', claim_id },
      queued,
    ])
      expect(chatReportData.safeParse(good).success).toBe(true)
    expect(chatReportData.safeParse({ ...queued, claim_id }).success).toBe(false)
  })
})

describe('任务的上报', () => {
  const open = (body: object) =>
    openDeliveryReportRequest.safeParse({ claim_id, summary: '好', ...body }).success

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

  test('申请点头的回执：编号、此刻的结论、链接；对外的回执还不认它', () => {
    const agreed = { ...receipt, duplicate: true, state: 'agreed', note: '发吧' }
    for (const good of [receipt, agreed, { ...receipt, state: 'void', why: 'note' }, { seq: 3 }])
      expect(openDeliveryReportData.safeParse(good).success).toBe(true)
    for (const bad of [
      { ...receipt, state: 'void' },
      { ...receipt, why: 'note' },
    ])
      expect(openDeliveryReportData.safeParse(bad).success).toBe(false)
    expect(deliveryReportData.safeParse(receipt).success).toBe(false)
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
    expect(briefApproval.safeParse([asked]).success).toBe(true)
    expect(briefApproval.safeParse([]).success).toBe(false)
    expect(briefNotes.safeParse({ unread: ['改短点'], read: 3 }).success).toBe(true)
    expect(briefNotes.safeParse({}).success).toBe(false)
  })
})

describe('对外的格式还没有接', () => {
  test('上报不收新的状态和字段，建任务不收标题，约定文件不收 acts', () => {
    const base = { claim_id, status: 'ready', summary: '好', fields: {} }
    expect(deliveryReportRequest.safeParse(base).success).toBe(true)
    for (const extra of [
      { did: [] },
      { seen_note: note_id },
      { actions: [] },
      ...['approval', 'reply', 'start', 'route'].map((status) => ({ status })),
    ]) {
      expect(deliveryReportRequest.safeParse({ ...base, ...extra }).success).toBe(false)
      expect(raindownReportInput.safeParse({ id: 't_1', ...base, ...extra }).success).toBe(false)
      expect(roleReportInput.safeParse({ id: 't_1', ...base, ...extra }).success).toBe(false)
    }
    const task = { goal: '整理', workspace: 'ws/demo' }
    expect(createDeliveryTaskRequest.safeParse(task).success).toBe(true)
    expect(createDeliveryTaskRequest.safeParse({ ...task, title: '整理' }).success).toBe(false)
    const { spec } = PINNED_GENERAL
    expect(deliverableSpec.safeParse(spec).success).toBe(true)
    expect(deliverableSpec.safeParse({ ...spec, acts: ['publish'] }).success).toBe(false)
  })

  test('约定写了 acts 才换版本，没写的和原来一样', () => {
    const spec = PINNED_GENERAL.spec as Parameters<typeof deliverableVersion>[0]
    const with_ = (acts?: string[]) => deliverableVersion({ ...spec, acts } as typeof spec)
    expect(with_(undefined)).toBe(deliverableVersion(spec))
    expect(with_(['publish'])).not.toBe(deliverableVersion(spec))
  })

  test('打开之后的工具：总入口必须写指给谁和重发号，不能选约定', () => {
    const { input } = OPEN_ROLE_TOOLS.task_create
    const good = { goal: '整理', workspace: 'ws/demo', assignee: 'aa', idempotency_key: 'k' }
    expect(input.safeParse(good).success).toBe(true)
    for (const bad of [
      { assignee: undefined },
      { idempotency_key: undefined },
      { deliverable: 'general' },
      { readonly: true },
      { owner_sign_off: false },
    ])
      expect([bad, input.safeParse({ ...good, ...bad }).success]).toEqual([bad, false])
    // 六种写法都在说明里，每一种都照说明写得出来。
    for (const { value } of entryActions.element.options.map((o) => o.shape.op))
      expect(OPEN_ROLE_TOOLS.task_create.description).toContain(`op:"${value}"`)
  })
})

describe('项目文件的 entry', () => {
  const file = { id: 'demo-app', kind: 'product', name: '示例', description: '示例项目', repos: [] }

  test('旧文件读出来和写着的一样，不多一项', () => {
    const read = workspaceSchema.parse(file)
    expect(read).not.toHaveProperty('entry')
    expect(JSON.stringify(workspaceSchema.parse(read))).toBe(JSON.stringify(read))
  })

  test('写了的原样读出来，没写的项不补缺省值；写错的不收', () => {
    for (const entry of [
      { role: 'demo-bot' },
      { role: 'demo-bot', can_send_to: ['aa', 'bb'], deliverable: 'general', paused: true },
    ])
      expect(workspaceSchema.parse({ ...file, entry })).toMatchObject({ entry })
    expect(workspaceSchema.parse({ ...file, entry: { role: 'aa' } }).entry).toEqual({ role: 'aa' })
    for (const entry of [{}, { role: 'A' }, { role: 'aa', can_send_to: [] }, { role: 'aa', x: 1 }])
      expect(workspaceSchema.safeParse({ ...file, entry }).success).toBe(false)
  })
})
