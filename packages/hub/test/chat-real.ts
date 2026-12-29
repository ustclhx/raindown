import {
  type Did,
  type EntryPack,
  fail,
  type ImportantThing,
  layoutChatPack,
  loadPrincipal,
  loadPrincipalSync,
  ok,
  type Principal,
  parseRoleActor,
  type Result,
  type TaskView,
} from '@raindown/core'
import { writeWorkspace } from '../../core/test/helpers.ts'
import type { EntryService, EntrySetting } from '../src/chat/types.ts'
import {
  type ApprovalUpkeep,
  createApprovalService,
  createApprovalUpkeep,
} from '../src/delivery/approval.ts'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import { createNoteService, talkHooks } from '../src/delivery/notes.ts'
import type { LedgerStore } from '../src/ledger/store.ts'
import { CHAT_FAKE } from './chat-fake.ts'
import { deliveryEnv, type RoleFixture } from './delivery-fixtures.ts'
import { stepClock } from './ledger-helpers.ts'
import { credId } from './roles-fixtures.ts'

/**
 * 真的对话服务（add-conversation 第 3 节）过约定测试用的那一套：真的账本、角色文件、凭据登记和交付服务，
 * 角色和项目照 `CHAT_FAKE`。点头和补话也是真的；总入口是替身，只会回话、问回来、不处理，派活由第 4 块接上真的。
 */

const W = CHAT_FAKE.workspaces
const ALL = Object.values(W) as string[]
const START = Date.parse('2026-01-01T08:00:00.000Z')

/** 每个角色两份凭据，编号从这里数起。`roleSecret` 每 130 个一轮回，除以 130 的余数也要和别的夹具错开。 */
const FIRST_CRED = 0x140
const IDS = ['demo-bot', 'aa', 'bb', 'cc', 'dd', 'owner'] as const
export const credsOf = (id: string): [number, number] => {
  const at = IDS.indexOf(id as (typeof IDS)[number])
  const first = FIRST_CRED + 2 * at
  return [first, first + 1]
}

const roleFile = (name: string, more: Record<string, unknown> = {}): RoleFixture['file'] => ({
  name,
  kind: 'automated',
  workspaces: ALL,
  max_active: 1,
  claim_minutes: 60,
  wake: { url: 'http://127.0.0.1:9/never', body: '{"id":"{{id}}"}', pickup_minutes: 15 },
  ...more,
})
export const FILES: Record<(typeof IDS)[number], RoleFixture['file']> = {
  'demo-bot': roleFile('总管', { can: ['task_create'] }),
  aa: roleFile('查订单'),
  bb: roleFile('看反馈', { reads_external: true }),
  cc: roleFile('写文案', { wake: undefined }),
  dd: roleFile('改页面'),
  owner: roleFile('记账'),
}
export const CHAT_ROLES: Record<string, RoleFixture> = Object.fromEntries(
  IDS.map((id) => [id, { file: FILES[id], creds: credsOf(id) }]),
)

/** 总入口的替身：设置在内存里，包里只加名单，会 `reply`、`ask`、`ignore`。 */
export function entryStub(): EntryService {
  const settings = new Map<string, EntrySetting>()
  const usable: EntryService['usable'] = (workspace) => {
    const s = settings.get(workspace)
    return s === undefined || s.paused ? null : { role: s.role, page: ok(null) }
  }
  const later = () => fail('failure', 'internal_error', '第 4 块接上真的总入口以后才有')
  return {
    usable,
    setting: async (workspace) => settings.get(workspace) ?? null,
    leftover: async () => null,
    version: async (workspace) => JSON.stringify(settings.get(workspace) ?? null),
    async save(workspace, i, seen) {
      if (seen !== JSON.stringify(settings.get(workspace) ?? null))
        return fail('failure', 'chat_changed', '总入口的设置刚才变了')
      if (i.role === null) {
        settings.delete(workspace)
        return ok({ setting: null, note: null })
      }
      const s: EntrySetting = {
        role: i.role,
        name: String(CHAT_ROLES[i.role]?.file.name),
        can_send_to: i.can_send_to,
        playbook: i.playbook,
        paused: i.paused,
        problem: null,
        today: { chat: 0, relayed: 0 },
      }
      settings.set(workspace, s)
      return ok({ setting: s, note: null })
    },
    pack: async (turn, base) => (): Result<EntryPack> => {
      const names = settings.get(turn.workspace)?.can_send_to
      const list = IDS.filter((id) => id !== turn.role && (names?.includes(id) ?? true))
      const roster = list.map((id): [string, string, string] => [
        id,
        '0/1',
        String(CHAT_ROLES[id]?.file.name),
      ])
      return ok(layoutChatPack({ ...base, kind: 'entry', roster }))
    },
    async route(_caller, turn, actions) {
      return ok(() => {
        if (usable(turn.workspace)?.role !== turn.role)
          return fail('failure', 'not_entry', '现在不是总入口')
        const done = []
        for (const a of actions) {
          if (a.op !== 'reply' && a.op !== 'ask' && a.op !== 'ignore') return later()
          done.push({ op: a.op, msgs: a.msgs, ...(a.op === 'ignore' ? {} : { text: a.text }) })
        }
        return ok({ events: [], done })
      })
    },
    mayCreate: later,
    mayAssign: later,
    pageAdded: async () => later(),
    mayOpen: later,
    mayGive: later,
    quotaLeft: later,
  }
}

/** `entry` 不写是替身；写 true 装上真的，角色建单也归它管，给函数的在真的外面包一层。 */
export async function createChatReal(
  o: {
    entry?: EntryService | true | ((entry: EntryService) => EntryService)
    /** `aa` 的第几份凭据是填请求头接入签的：做通试一试之前只给试单。 */
    trial_first?: 0 | 1
  } & Pick<
    NonNullable<Parameters<typeof deliveryEnv>[0]>,
    'reactor' | 'afterPrincipalRead' | 'afterKnowledge'
  > = {},
) {
  const clock = stepClock(START, 0)
  const real = o.entry === true || typeof o.entry === 'function' ? o.entry : undefined
  const stub = typeof o.entry === 'object' ? o.entry : entryStub()
  // 点头和补话的真服务（第 5 块）。
  let upkeep: ApprovalUpkeep | undefined
  let store: LedgerStore
  const e = await deliveryEnv({
    clock,
    hooks: {
      beforeTasks: () => null,
      refuse: () => null,
      briefExtra: (...a) => talkHooks(store, (id) => upkeep?.missed(id) ?? []).briefExtra(...a),
      prepareSettle: async () => null,
    },
    service: {
      approvalUrl: (t, a) => `http://127.0.0.1:1/ui/tasks/${t}#${a}`,
      approvals: { close: (id) => upkeep?.close(id) ?? ok(null) },
    },
    roles: true,
    extraRoles:
      o.trial_first === undefined
        ? CHAT_ROLES
        : {
            ...CHAT_ROLES,
            aa: {
              file: FILES.aa,
              creds: credsOf('aa'),
              trial_first: [credsOf('aa')[o.trial_first]],
            },
          },
    chat: real === undefined ? { entry: stub } : {},
    ...(typeof real === 'function' ? { entry: real } : {}),
    ...(o.reactor === undefined ? {} : { reactor: o.reactor }),
    ...(o.afterKnowledge === undefined ? {} : { afterKnowledge: o.afterKnowledge }),
    ...(o.afterPrincipalRead === undefined ? {} : { afterPrincipalRead: o.afterPrincipalRead }),
  })
  const entry = real === undefined ? stub : e.entry
  if (e.chat === null || e.tokens === undefined) throw new Error('对话没有装上')
  for (const ws of ALL) {
    const id = ws.slice(3)
    const old = real !== undefined && ws === W.leftover ? { entry: 'index.ts' } : {}
    writeWorkspace(e.home, id, {
      id,
      kind: 'product',
      name: id,
      description: id,
      repos: [],
      ...old,
    })
  }
  const { delivery, tokens } = e
  store = e.store
  const closing = createApprovalUpkeep({ tokens, ledger: store })
  upkeep = closing

  const dropped = new Set<string>()
  const caller = (role: string, credential = 'tok_000000000001'): RoleCaller => {
    const read = loadPrincipalSync(e.home, role)
    if (!read.ok) throw new Error(read.error.message)
    // 第一份断开以后，重新接上用的是第二份。
    const first = credential === 'tok_000000000001' && !dropped.has(role)
    const n = credsOf(role)[first ? 0 : 1]
    return {
      kind: 'role',
      principal: read.data as Principal,
      credential: { id: credId(n), kind: 'automated', delegate: false },
    }
  }
  const assignee = (task_id: string) => {
    // 转手以后指派不变，经手的是现在领着的那位。
    const claimant = store.activeClaim(task_id)?.claimant
    const id = claimant ? parseRoleActor(claimant) : store.getTask(task_id)?.assignee
    if (id == null) throw new Error(`没有派给谁：${task_id}`)
    return id
  }
  const user = { caller: { kind: 'user' as const, actor: 'user' as const } }
  /** 拿着现在这次领取上报；`key` 不写时每次都是新的。 */
  let keys = 0
  const report = (task_id: string, body: Record<string, unknown>) =>
    delivery.report(
      task_id,
      {
        claim_id: store.taskClaims(task_id).at(-1)?.claim_id,
        idempotency_key: `real-${++keys}`,
        ...body,
      },
      { caller: caller(assignee(task_id)) },
    )
  return {
    env: e,
    chat: e.chat,
    entry,
    approvals: createApprovalService({
      ledger: store,
      principals: (id) => loadPrincipal(e.home, id),
      upkeep: closing,
      now: () => clock.peek(),
    }),
    notes: createNoteService({ ledger: store, now: () => clock.peek() }),
    now: () => clock.peek(),
    advance: clock.advance,
    bot: {
      caller,
      async startTask(task_id: string): Promise<Result<string>> {
        const r = delivery.claimTask(task_id, {}, { caller: caller(assignee(task_id)) })
        return r.ok ? ok(r.data.claim.claim_id) : r
      },
      async ask(task_id: string, thing: ImportantThing, key: string): Promise<Result<string>> {
        const r = await report(task_id, {
          status: 'approval',
          summary: '要你点头',
          did: [thing],
          idempotency_key: key,
        })
        if (!r.ok) return r
        if (!('approval_id' in r.data)) throw new Error('没有点头编号')
        return ok(r.data.approval_id)
      },
      submit: (task_id: string, i: { summary: string; did?: Did[]; seen_note?: string }) =>
        report(task_id, { status: 'ready', fields: { output: '见共享文档第三节' }, ...i }),
      failTask: (task_id: string) =>
        report(task_id, { status: 'failed', summary: '没做成', reason: '没做成' }),
      async relay(
        role: string,
        workspace: string,
        i: { assignee: string; goal: string; key: string },
      ): Promise<Result<TaskView>> {
        const { key: idempotency_key, ...rest } = i
        const body = { workspace, idempotency_key, ...rest }
        const r = await delivery.createTask(body, { caller: caller(role) })
        if (!r.ok) return r
        if (!('task' in r.data)) throw new Error('该建成一张任务')
        return ok(r.data.task)
      },
      async disconnect(role: string) {
        const r = await tokens.revoke(credId(credsOf(role)[0]))
        dropped.add(role)
        return r
      },
      reconnect: async (_role: string) => ok(null),
    },
    owner: {
      giveBack(task_id: string) {
        const submission_id = store.pendingSubmission(task_id)?.submission_id
        return delivery.returnTask(task_id, { submission_id, reason: '重做' }, user)
      },
      retry: (task_id: string) => e.tasks.retryTask(task_id, { actor: 'user', ...user }),
      handOff(task_id: string, to: string) {
        const claim_id = store.activeClaim(task_id)?.claim_id ?? null
        const stopped = claim_id === null ? {} : { stop_confirmed: true }
        const body = { mode: 'reassign', to, seen_claim_id: claim_id, ...stopped }
        return delivery.handoff(task_id, body, user)
      },
    },
    close: e.cleanup,
  }
}
