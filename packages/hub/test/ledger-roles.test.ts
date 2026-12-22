import { afterEach, describe, expect, test } from 'bun:test'
import {
  createDeliveryTaskRequest,
  deliverableVersion,
  deliveryContract,
  openDatabase,
  TRIAL_CONFIRM_PROMPT,
  TRIAL_DELIVERABLE,
  TRIAL_DENIED_CODE,
  trialDecoyContract,
  trialMainContract,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import type { EventInput, LedgerStore } from '../src/index.ts'
import {
  claimIdOf,
  createDelivery,
  deliveryContractOf,
  deliveryDrafts,
  drafts,
  must,
  pinnedGeneral,
  submissionIdOf,
  tempLedger,
  WS,
} from './ledger-helpers.ts'

/**
 * 角色领取的账本（add-role-claims 第 1 节，D9–D13、D17）：凭据快照、建任务键、换手、到期、
 * 暂停与顺延、试单，以及"违反就整批回滚、最大序号不变"。入口（领取、换手、试单接口）在后面几节，
 * 这里直接追加事件。
 */

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})

async function ledger() {
  const t = await tempLedger()
  cleanups.push(t.cleanup)
  return t
}

const ROLE = 'writer'
const RA = `role:${ROLE}`
const OTHER = 'reader'
const DUE = '2026-10-25T00:00:00.000Z'
/** 凭据编号：`tok_` 加 12 位十六进制（在运行时拼出，不写成整段字面量）。 */
const tokId = (n: number) => `tok_${n.toString(16).padStart(12, '0')}`
const human = (n = 1, role = ROLE) => ({
  id: tokId(n),
  role_id: role,
  kind: 'human',
  delegate: true,
})
const automated = (n = 1, role = ROLE) => ({
  id: tokId(n),
  role_id: role,
  kind: 'automated',
  delegate: false,
})
type Cred = { kind: 'user' } | ReturnType<typeof human>

/** 夹在被拒事件前面的一条合法事件：整批回滚时它也不能留下。 */
const PAD: EventInput = {
  type: 'hub.backup_done',
  payload: { path: 'state/backups/x.db', size_bytes: 1, duration_ms: 1 },
}

const codeOf = (r: { ok: boolean; error?: { code: string } }) =>
  r.ok ? null : (r.error?.code ?? 'unknown')

/** 这批事件（前面夹一条合法事件）整批被拒：错误码符合，最大序号与全部投影不变。 */
function rejects(
  store: LedgerStore,
  events: EventInput[],
  actors: string[],
  code: string,
  at?: number,
) {
  const seq = store.seq()
  const before = store.snapshot()
  const r = store.appendMany([PAD, ...events], {
    actor: 'hub',
    actors: ['hub', ...actors],
    ...(at === undefined ? {} : { at }),
  })
  expect(codeOf(r)).toBe(code)
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
  return r
}

/** 这批事件写入成功。 */
function writes(store: LedgerStore, events: EventInput[], actors: string[], at?: number) {
  return must(
    store.appendMany(events, {
      actor: actors[0] ?? 'hub',
      actors,
      ...(at === undefined ? {} : { at }),
    }),
  )
}

/** 增量投影等于清空重建后的投影。 */
function expectReplayEqual(store: LedgerStore) {
  const incremental = store.snapshot({ includeSoft: false })
  must(store.rebuild())
  expect(store.snapshot({ includeSoft: false })).toEqual(incremental)
}

/** 合法历史后直接置入一条事件（绕过写入校验）：重建必须失败，序号与原投影不变。 */
async function injectRejected(
  prepare: (store: LedgerStore) => void,
  row: { type: string; task_id?: string; actor: string; payload: unknown },
) {
  const { store, path } = await ledger()
  prepare(store)
  const before = store.snapshot()
  const db = await openDatabase(path)
  db.prepare(
    'INSERT INTO events (ts, type, workspace, task_id, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    '2026-10-24T09:00:00.000Z',
    row.type,
    WS,
    row.task_id ?? 't_d',
    row.actor,
    JSON.stringify(row.payload),
  )
  db.close()
  const seq = store.seq()
  expect(codeOf(store.rebuild())).toBe('ledger_inconsistent')
  expect(store.seq()).toBe(seq)
  expect(store.snapshot()).toEqual(before)
}

const ev = (id: string, type: string, payload: unknown): EventInput =>
  ({ task_id: id, workspace: WS, type, payload }) as EventInput

const roleClaim = (
  id: string,
  n: number,
  credential: Cred,
  due: string | null = DUE,
  claimant = RA,
) => ev(id, 'task.claimed', { claim_id: claimIdOf(n), claimant, credential, due_at: due })

const userClaim = (id: string, n: number) =>
  ev(id, 'task.claimed', {
    claim_id: claimIdOf(n),
    claimant: 'user',
    credential: { kind: 'user' },
    due_at: null,
  })

function submitted(
  id: string,
  claim: number,
  sub: number,
  credential: Cred,
  onBehalfOf: 'user' | null,
): EventInput {
  const base = deliveryDrafts(id, { claim: claimIdOf(claim), submission: submissionIdOf(sub) })
  return {
    ...base['task.submitted'],
    payload: {
      ...base['task.submitted'].payload,
      submit_key: `d:${sub.toString(16).padStart(64, '0')}`,
      credential,
      on_behalf_of: onBehalfOf,
    },
  } as EventInput
}
const checked = (id: string, sub: number) =>
  ({
    ...deliveryDrafts(id, { submission: submissionIdOf(sub) })['task.checked'],
  }) as EventInput

const handedOff = (id: string, payload: Record<string, unknown>) =>
  ev(id, 'task.handed_off', payload)

/** 建交付任务并由角色领取。 */
function roleClaimed(store: LedgerStore, id = 't_d', n = 1, cred: Cred = human(1)) {
  createDelivery(store, id)
  writes(store, [roleClaim(id, n, cred)], [RA])
}

describe('凭据快照（D9、D12）', () => {
  test('角色用自己的凭据领取，投影记下快照；本人领取仍是本人凭据', async () => {
    const { store } = await ledger()
    roleClaimed(store, 't_d', 1, human(1))
    expect(store.activeClaim('t_d')).toMatchObject({
      claimant: RA,
      credential: human(1),
      assigned_by: null,
      paused_at: null,
      due_at: DUE,
    })
    createDelivery(store, 't_u')
    writes(store, [userClaim('t_u', 2)], ['user'])
    expect(store.activeClaim('t_u')?.credential).toEqual({ kind: 'user' })
    expectReplayEqual(store)
  })

  test('凭据与写入者不一致的领取整批回滚', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_d')
    // 快照的角色换成另一个同类别角色。
    rejects(store, [roleClaim('t_d', 1, human(1, OTHER))], [RA], 'invalid_event')
    // 本人凭据配角色写入者、角色凭据配使用者。
    rejects(store, [roleClaim('t_d', 1, { kind: 'user' })], [RA], 'invalid_event')
    rejects(store, [roleClaim('t_d', 1, human(1), null, 'user')], ['user'], 'invalid_event')
    // 代交标记与类别不一致。
    rejects(store, [roleClaim('t_d', 1, { ...human(1), delegate: false })], [RA], 'invalid_event')
    rejects(
      store,
      [roleClaim('t_d', 1, { ...automated(1), delegate: true })],
      [RA],
      'invalid_event',
    )
    // 领取人与写入者不一致。
    rejects(store, [roleClaim('t_d', 1, human(1), DUE, `role:${OTHER}`)], [RA], 'actor_mismatch')
    // 角色领取必须带截止时间；本人领取不能带。
    rejects(store, [roleClaim('t_d', 1, human(1), null)], [RA], 'invalid_event')
    rejects(
      store,
      [
        ev('t_d', 'task.claimed', {
          claim_id: claimIdOf(1),
          claimant: 'user',
          credential: { kind: 'user' },
          due_at: DUE,
        }),
      ],
      ['user'],
      'invalid_event',
    )
    // 结构上就不接受：空凭据、assigned_by。
    rejects(store, [roleClaim('t_d', 1, null as never)], [RA], 'invalid_event')
    rejects(
      store,
      [
        ev('t_d', 'task.claimed', {
          claim_id: claimIdOf(1),
          claimant: RA,
          credential: human(1),
          due_at: DUE,
          assigned_by: 'user',
        }),
      ],
      [RA],
      'invalid_event',
    )
    expect(store.getTask('t_d')).toMatchObject({ status: 'queued', claim: null })
  })

  test('结果单：同一角色换同类别凭据交成功；改成 automated 的样子整批回滚', async () => {
    const { store } = await ledger()
    roleClaimed(store, 't_d', 1, human(1))
    // 只把凭据的类别、代交标记、代交对象一起改成 automated 的样子。
    rejects(
      store,
      [submitted('t_d', 1, 1, automated(1), null), checked('t_d', 1)],
      [RA, 'hub'],
      'invalid_event',
    )
    // 代交对象与凭据类别不一致。
    rejects(
      store,
      [submitted('t_d', 1, 1, human(1), null), checked('t_d', 1)],
      [RA, 'hub'],
      'invalid_event',
    )
    // 快照的角色换成另一个同类别角色。
    rejects(
      store,
      [submitted('t_d', 1, 1, human(1, OTHER), 'user'), checked('t_d', 1)],
      [RA, 'hub'],
      'invalid_event',
    )
    // 换一份同类别凭据：成功，记下凭据与代交对象。
    writes(store, [submitted('t_d', 1, 1, human(2), 'user'), checked('t_d', 1)], [RA, 'hub'])
    expect(store.pendingSubmission('t_d')).toMatchObject({
      submitted_by: RA,
      credential: human(2),
      on_behalf_of: 'user',
    })
    // 本人确认 = 代交对象就是签收人。
    rejects(
      store,
      [ev('t_d', 'task.accepted', { submission_id: submissionIdOf(1), self_confirmed: false })],
      ['user'],
      'invalid_event',
    )
    writes(
      store,
      [ev('t_d', 'task.accepted', { submission_id: submissionIdOf(1), self_confirmed: true })],
      ['user'],
    )
    expectReplayEqual(store)
  })

  test('automated 凭据交的结果单不是本人确认', async () => {
    const { store } = await ledger()
    roleClaimed(store, 't_d', 1, automated(1))
    writes(store, [submitted('t_d', 1, 1, automated(3), null), checked('t_d', 1)], [RA, 'hub'])
    rejects(
      store,
      [ev('t_d', 'task.accepted', { submission_id: submissionIdOf(1), self_confirmed: true })],
      ['user'],
      'invalid_event',
    )
    writes(
      store,
      [ev('t_d', 'task.accepted', { submission_id: submissionIdOf(1), self_confirmed: false })],
      ['user'],
    )
  })

  test('只有领取人能交结果、提问、报失败', async () => {
    const { store } = await ledger()
    roleClaimed(store, 't_d', 1, automated(1))
    const other = `role:${OTHER}`
    rejects(
      store,
      [submitted('t_d', 1, 1, automated(1, OTHER), null), checked('t_d', 1)],
      [other, 'hub'],
      'actor_mismatch',
    )
    rejects(store, [deliveryDrafts('t_d')['task.blocked:other']], ['user'], 'actor_mismatch')
    rejects(store, [deliveryDrafts('t_d')['task.failed']], [other], 'actor_mismatch')
    writes(store, [deliveryDrafts('t_d')['task.failed']], [RA])
  })

  test('本人用角色凭据交结果单、本人用角色凭据领取，写入都被拒', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_d')
    rejects(
      store,
      [
        ev('t_d', 'task.claimed', {
          claim_id: claimIdOf(1),
          claimant: 'user',
          credential: human(1),
          due_at: null,
        }),
      ],
      ['user'],
      'invalid_event',
    )
    writes(store, [userClaim('t_d', 1)], ['user'])
    for (const [cred, onBehalf] of [
      [human(1), 'user'],
      [automated(1), null],
    ] as const) {
      rejects(
        store,
        [submitted('t_d', 1, 1, cred, onBehalf), checked('t_d', 1)],
        ['user', 'hub'],
        'invalid_event',
      )
    }
    expect(store.getTask('t_d')?.status).toBe('running')
  })

  describe('重建拒绝伪造的凭据与身份', () => {
    test('领取快照的角色换成另一个角色', async () => {
      await injectRejected((s) => createDelivery(s, 't_d'), {
        type: 'task.claimed',
        actor: RA,
        payload: roleClaim('t_d', 1, human(1, OTHER)).payload,
      })
    })

    test('本人用角色凭据领取', async () => {
      await injectRejected((s) => createDelivery(s, 't_d'), {
        type: 'task.claimed',
        actor: 'user',
        payload: roleClaim('t_d', 1, human(1), null, 'user').payload,
      })
    })

    test('角色用本人凭据领取', async () => {
      await injectRejected((s) => createDelivery(s, 't_d'), {
        type: 'task.claimed',
        actor: RA,
        payload: roleClaim('t_d', 1, { kind: 'user' }).payload,
      })
    })

    test('结果单快照的角色换成另一个角色', async () => {
      await injectRejected((s) => roleClaimed(s, 't_d', 1, human(1)), {
        type: 'task.submitted',
        actor: RA,
        payload: submitted('t_d', 1, 1, human(1, OTHER), 'user').payload,
      })
    })

    test('结果单改成 automated 的样子', async () => {
      await injectRejected((s) => roleClaimed(s, 't_d', 1, human(1)), {
        type: 'task.submitted',
        actor: RA,
        payload: submitted('t_d', 1, 1, automated(1), null).payload,
      })
    })

    test('本人用角色凭据交结果单', async () => {
      await injectRejected(
        (s) => {
          createDelivery(s, 't_d')
          writes(s, [userClaim('t_d', 1)], ['user'])
        },
        {
          type: 'task.submitted',
          actor: 'user',
          payload: submitted('t_d', 1, 1, human(1), 'user').payload,
        },
      )
    })
  })
})

describe('建任务的键按身份隔离（D9）', () => {
  const longRole = `r${'a'.repeat(23)}`
  const longActor = `role:${longRole}`
  const raw = 'k'.repeat(200)
  const created = (id: string, key: string | undefined, ws = WS) =>
    ({
      type: 'task.created',
      task_id: id,
      workspace: ws,
      payload: {
        contract: deliveryContractOf({ ...(key === undefined ? {} : { idempotency_key: key }) }),
        deliverable: pinnedGeneral,
        knowledge: UNAVAILABLE_KNOWLEDGE,
      },
    }) as EventInput

  test('24 字符角色用 200 字符原键建任务，重试与重建后仍命中同一张', async () => {
    const { store } = await ledger()
    const key = `role:${longRole}:${raw}`
    expect(key.length).toBe(230)
    writes(store, [created('t_k', key)], [longActor])
    const again = store.append(created('t_k2', key), { actor: longActor })
    expect(codeOf(again)).toBe('idempotency_conflict')
    expect(!again.ok && again.error.details).toEqual({ task_id: 't_k' })
    // 同一个原键，使用者本人和另一个角色各有自己的命名空间。
    writes(store, [created('t_u', raw)], ['user'])
    writes(store, [created('t_o', `role:${OTHER}:${raw}`)], [`role:${OTHER}`])
    must(store.rebuild())
    const retry = store.append(created('t_k3', key), { actor: longActor })
    expect(!retry.ok && retry.error.details).toEqual({ task_id: 't_k' })
    expect(store.getTask('t_k')?.contract.idempotency_key).toBe(key)
    // 省略键不加前缀。
    writes(store, [created('t_none', undefined)], [longActor])
    expect(store.getTask('t_none')?.contract.idempotency_key).toBeUndefined()
  })

  test('原键 201 字符被拒，请求入口仍只收 1–200', async () => {
    const { store } = await ledger()
    rejects(store, [created('t_k', `role:${ROLE}:${'k'.repeat(201)}`)], [RA], 'invalid_event')
    rejects(store, [created('t_k', 'k'.repeat(201))], ['user'], 'invalid_event')
    const req = (k: string) =>
      createDeliveryTaskRequest.safeParse({ goal: 'g', workspace: WS, idempotency_key: k }).success
    expect(req('k'.repeat(200))).toBe(true)
    expect(req('k'.repeat(201))).toBe(false)
  })

  test('角色漏前缀、错角色、两层前缀，非角色带前缀，都被拒且投影不变', async () => {
    const { store } = await ledger()
    rejects(store, [created('t_k', 'plain')], [RA], 'invalid_event')
    rejects(store, [created('t_k', `role:${OTHER}:plain`)], [RA], 'invalid_event')
    rejects(store, [created('t_k', `role:${ROLE}:role:${ROLE}:x`)], [RA], 'invalid_event')
    rejects(store, [created('t_k', `role:${ROLE}:`)], [RA], 'invalid_event')
    rejects(store, [created('t_k', `role:${ROLE}:x`)], ['user'], 'reserved_idempotency_key')
    rejects(store, [created('t_k', 'ROLE:x')], ['user'], 'reserved_idempotency_key')
    expect(store.getTask('t_k')).toBeNull()
  })
})

describe('请求模式与落账模式分开（D9、D13）', () => {
  test('建交付任务的请求收 assignee（第 5 节开放、中枢核对目标）、永远不收 trial，落账模式两者都收', () => {
    const base = { goal: 'g', workspace: WS }
    expect(createDeliveryTaskRequest.safeParse(base).success).toBe(true)
    expect(createDeliveryTaskRequest.safeParse({ ...base, assignee: ROLE }).success).toBe(true)
    expect(createDeliveryTaskRequest.safeParse({ ...base, assignee: 'role:x' }).success).toBe(false)
    expect(
      createDeliveryTaskRequest.safeParse({
        ...base,
        trial: { run_id: 'tr-0123456789ab', part: 'main' },
      }).success,
    ).toBe(false)
    const stored = { kind: 'delivery', owner: 'user', deliverable: 'general', ...base }
    expect(deliveryContract.safeParse({ ...stored, assignee: ROLE }).success).toBe(true)
    expect(
      deliveryContract.safeParse({
        ...stored,
        trial: { run_id: 'tr-0123456789ab', part: 'decoy' },
      }).success,
    ).toBe(true)
  })
})

describe('换手（D11）', () => {
  /** 角色 RA 领取中的任务换手时的合法载荷基底。 */
  const fromRole = (o: Record<string, unknown> = {}) => ({
    mode: 'reassign',
    from_claim_id: claimIdOf(1),
    previous_claim_id: claimIdOf(1),
    previous_claimant: RA,
    stop_confirmed_claim_id: claimIdOf(1),
    to_claim: { claim_id: claimIdOf(2), claimant: `role:${OTHER}`, due_at: DUE },
    ...o,
  })

  test('转给另一个角色：旧领取结束，新领取空凭据并记 assigned_by', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    writes(store, [handedOff('t_d', { ...fromRole(), note: '换个人做' })], ['user'])
    expect(store.getTask('t_d')?.status).toBe('running')
    const claims = store.taskClaims('t_d')
    expect(claims.find((c) => c.claim_id === claimIdOf(1))).toMatchObject({
      state: 'ended',
      end_reason: 'handed_off',
    })
    expect(store.activeClaim('t_d')).toMatchObject({
      claim_id: claimIdOf(2),
      claimant: `role:${OTHER}`,
      credential: null,
      assigned_by: 'user',
      due_at: DUE,
    })
    // 空凭据领取的角色用自己的任一凭据交。
    writes(
      store,
      [submitted('t_d', 2, 1, automated(5, OTHER), null), checked('t_d', 1)],
      [`role:${OTHER}`, 'hub'],
    )
    expectReplayEqual(store)
  })

  test('本人接管：新领取属于使用者本人', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    writes(
      store,
      [
        handedOff(
          't_d',
          fromRole({
            mode: 'takeover',
            to_claim: { claim_id: claimIdOf(2), claimant: 'user', due_at: null },
          }),
        ),
      ],
      ['user'],
    )
    expect(store.activeClaim('t_d')).toMatchObject({
      claimant: 'user',
      credential: { kind: 'user' },
      assigned_by: null,
    })
    expectReplayEqual(store)
  })

  test('previous_claimant 写错、有效领取时 from_claim_id 为空，各整批回滚', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    rejects(
      store,
      [handedOff('t_d', fromRole({ previous_claimant: `role:${OTHER}` }))],
      ['user'],
      'invalid_event',
    )
    rejects(store, [handedOff('t_d', fromRole({ from_claim_id: null }))], ['user'], 'invalid_event')
    rejects(
      store,
      [handedOff('t_d', fromRole({ previous_claim_id: claimIdOf(9) }))],
      ['user'],
      'invalid_event',
    )
    expect(store.activeClaim('t_d')?.claim_id).toBe(claimIdOf(1))
  })

  test('放回待领后再转给角色：from_claim_id 为空、previous_claim_id 仍指向旧领取', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    writes(store, [handedOff('t_d', fromRole({ mode: 'release', to_claim: null }))], ['user'])
    expect(store.getTask('t_d')).toMatchObject({ status: 'queued', claim: null })
    writes(
      store,
      [
        handedOff(
          't_d',
          fromRole({
            from_claim_id: null,
            stop_confirmed_claim_id: null,
          }),
        ),
      ],
      ['user'],
    )
    expect(store.activeClaim('t_d')?.claim_id).toBe(claimIdOf(2))
    expectReplayEqual(store)
  })

  test('待领的任务只能转给角色，不能接管或放回', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_d')
    const fresh = {
      from_claim_id: null,
      previous_claim_id: null,
      previous_claimant: null,
      stop_confirmed_claim_id: null,
    }
    rejects(
      store,
      [
        handedOff('t_d', {
          ...fresh,
          mode: 'takeover',
          to_claim: { claim_id: claimIdOf(2), claimant: 'user', due_at: null },
        }),
      ],
      ['user'],
      'invalid_transition',
    )
    rejects(
      store,
      [handedOff('t_d', { ...fresh, mode: 'release', to_claim: null })],
      ['user'],
      'invalid_transition',
    )
    writes(
      store,
      [
        handedOff('t_d', {
          ...fresh,
          mode: 'reassign',
          to_claim: { claim_id: claimIdOf(2), claimant: RA, due_at: DUE },
        }),
      ],
      ['user'],
    )
    expect(store.activeClaim('t_d')).toMatchObject({ claimant: RA, assigned_by: 'user' })
  })

  test('停手确认的五种情形', async () => {
    const { store } = await ledger()
    // ① 最近领取人是角色且领取有效：缺确认或指错都拒。
    roleClaimed(store, 't_a', 1)
    rejects(
      store,
      [handedOff('t_a', fromRole({ stop_confirmed_claim_id: null }))],
      ['user'],
      'invalid_event',
    )
    rejects(
      store,
      [handedOff('t_a', fromRole({ stop_confirmed_claim_id: claimIdOf(9) }))],
      ['user'],
      'invalid_event',
    )
    // ② 最近领取人是本人：不需要确认，带了也拒。
    createDelivery(store, 't_b')
    writes(store, [userClaim('t_b', 3)], ['user'])
    const fromUser = {
      mode: 'reassign',
      from_claim_id: claimIdOf(3),
      previous_claim_id: claimIdOf(3),
      previous_claimant: 'user',
      to_claim: { claim_id: claimIdOf(4), claimant: RA, due_at: DUE },
    }
    rejects(
      store,
      [handedOff('t_b', { ...fromUser, stop_confirmed_claim_id: claimIdOf(3) })],
      ['user'],
      'invalid_event',
    )
    writes(store, [handedOff('t_b', { ...fromUser, stop_confirmed_claim_id: null })], ['user'])
    // ③ 角色领取已因换手结束（放回待领）：不需要确认。
    writes(store, [handedOff('t_a', fromRole({ mode: 'release', to_claim: null }))], ['user'])
    rejects(store, [handedOff('t_a', fromRole({ from_claim_id: null }))], ['user'], 'invalid_event')
    // ④ 角色领取因到期结束：需要确认。
    roleClaimed(store, 't_c', 5)
    writes(
      store,
      [ev('t_c', 'task.claim_expired', { claim_id: claimIdOf(5), due_at: DUE })],
      ['hub'],
      Date.parse(DUE),
    )
    const fromExpired = {
      mode: 'reassign',
      from_claim_id: null,
      previous_claim_id: claimIdOf(5),
      previous_claimant: RA,
      to_claim: { claim_id: claimIdOf(6), claimant: `role:${OTHER}`, due_at: DUE },
    }
    rejects(
      store,
      [handedOff('t_c', { ...fromExpired, stop_confirmed_claim_id: null })],
      ['user'],
      'invalid_event',
    )
    writes(
      store,
      [handedOff('t_c', { ...fromExpired, stop_confirmed_claim_id: claimIdOf(5) })],
      ['user'],
    )
    // ⑤ 从没被领取过：不需要确认。
    createDelivery(store, 't_e')
    rejects(
      store,
      [
        handedOff('t_e', {
          mode: 'reassign',
          from_claim_id: null,
          previous_claim_id: null,
          previous_claimant: null,
          stop_confirmed_claim_id: claimIdOf(1),
          to_claim: { claim_id: claimIdOf(7), claimant: RA, due_at: DUE },
        }),
      ],
      ['user'],
      'invalid_event',
    )
    expectReplayEqual(store)
  })

  test('同一条领取只确认一次：到期后放回再转交不能再带确认，不带才通过；重建一致', async () => {
    const { store } = await ledger()
    const expire = (s: LedgerStore) => {
      roleClaimed(s, 't_d', 1)
      writes(
        s,
        [ev('t_d', 'task.claim_expired', { claim_id: claimIdOf(1), due_at: DUE })],
        ['hub'],
        Date.parse(DUE),
      )
    }
    const releaseConfirmed = handedOff(
      't_d',
      fromRole({ mode: 'release', from_claim_id: null, to_claim: null }),
    )
    const afterRelease = (stop: string | null) =>
      handedOff('t_d', fromRole({ from_claim_id: null, stop_confirmed_claim_id: stop }))
    expire(store)
    expect(store.handoffStopClaim('t_d')).toBe(claimIdOf(1))
    // 到期后放回：要确认一次，确认记在到期的那条上。
    rejects(
      store,
      [
        handedOff(
          't_d',
          fromRole({
            mode: 'release',
            from_claim_id: null,
            to_claim: null,
            stop_confirmed_claim_id: null,
          }),
        ),
      ],
      ['user'],
      'invalid_event',
    )
    writes(store, [releaseConfirmed], ['user'])
    expect(store.getTask('t_d')?.status).toBe('queued')
    expect(store.handoffStopClaim('t_d')).toBeNull()
    // 放回后再转给别人：最近一次领取仍是到期的那条，但已确认过，再带确认被拒，不带才通过。
    rejects(store, [afterRelease(claimIdOf(1))], ['user'], 'invalid_event')
    writes(store, [afterRelease(null)], ['user'])
    expect(store.activeClaim('t_d')).toMatchObject({
      claim_id: claimIdOf(2),
      claimant: `role:${OTHER}`,
      assigned_by: 'user',
    })
    // 新的有效领取属于另一个角色：再换手要针对它重新确认。
    expect(store.handoffStopClaim('t_d')).toBe(claimIdOf(2))
    expectReplayEqual(store)
    expect(store.handoffStopClaim('t_d')).toBe(claimIdOf(2))
    // 直接置入"放回后仍带确认"的转交：按同一规则重建失败，投影不变。
    await injectRejected(
      (s) => {
        expire(s)
        writes(s, [releaseConfirmed], ['user'])
      },
      { type: 'task.handed_off', actor: 'user', payload: afterRelease(claimIdOf(1)).payload },
    )
  })

  test('等验收时换手必须作废待验收的结果单', async () => {
    const { store } = await ledger()
    roleClaimed(store, 't_d', 1, human(1))
    writes(store, [submitted('t_d', 1, 1, human(1), 'user'), checked('t_d', 1)], [RA, 'hub'])
    rejects(store, [handedOff('t_d', fromRole())], ['user'], 'invalid_event')
    rejects(
      store,
      [handedOff('t_d', fromRole({ voided_submission_id: submissionIdOf(9) }))],
      ['user'],
      'invalid_event',
    )
    writes(
      store,
      [handedOff('t_d', fromRole({ voided_submission_id: submissionIdOf(1) }))],
      ['user'],
    )
    expect(store.getTask('t_d')?.status).toBe('running')
    expect(store.pendingSubmission('t_d')).toBeNull()
    expect(store.taskSubmissions('t_d')[0]?.state).toBe('void')
    expectReplayEqual(store)
  })

  test('不在等验收时不能作废结果单；新领取要与 mode 一致', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    rejects(
      store,
      [handedOff('t_d', fromRole({ voided_submission_id: submissionIdOf(1) }))],
      ['user'],
      'invalid_event',
    )
    rejects(store, [handedOff('t_d', fromRole({ mode: 'release' }))], ['user'], 'invalid_event')
    rejects(store, [handedOff('t_d', fromRole({ to_claim: null }))], ['user'], 'invalid_event')
    rejects(
      store,
      [
        handedOff(
          't_d',
          fromRole({ to_claim: { claim_id: claimIdOf(2), claimant: 'user', due_at: null } }),
        ),
      ],
      ['user'],
      'invalid_event',
    )
    rejects(
      store,
      [
        handedOff(
          't_d',
          fromRole({
            to_claim: { claim_id: claimIdOf(2), claimant: `role:${OTHER}`, due_at: null },
          }),
        ),
      ],
      ['user'],
      'invalid_event',
    )
    rejects(
      store,
      [
        handedOff(
          't_d',
          fromRole({
            mode: 'takeover',
            to_claim: { claim_id: claimIdOf(2), claimant: RA, due_at: DUE },
          }),
        ),
      ],
      ['user'],
      'invalid_event',
    )
    rejects(
      store,
      [
        handedOff(
          't_d',
          fromRole({ to_claim: { claim_id: claimIdOf(1), claimant: RA, due_at: DUE } }),
        ),
      ],
      ['user'],
      'invalid_event',
    )
  })

  test('只有使用者能换手；已结束的任务不能换手；托管任务不收换手', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    rejects(store, [handedOff('t_d', fromRole())], [RA], 'actor_mismatch')
    writes(store, [deliveryDrafts('t_d')['task.cancelled']], ['user'])
    rejects(
      store,
      [handedOff('t_d', fromRole({ from_claim_id: null }))],
      ['user'],
      'invalid_transition',
    )
    must(store.append(drafts('t_m')['task.created'], { actor: 'user' }))
    rejects(store, [{ ...handedOff('t_m', fromRole()) }], ['user'], 'wrong_task_kind')
    rejects(
      store,
      [ev('t_m', 'task.claim_expired', { claim_id: claimIdOf(1), due_at: DUE })],
      ['hub'],
      'wrong_task_kind',
    )
  })

  test('写入中途失败：换手应用到一半抛错，任务、领取、结果单都回到写入前', async () => {
    const { store, path } = await ledger()
    roleClaimed(store, 't_d', 1, human(1))
    writes(store, [submitted('t_d', 1, 1, human(1), 'user'), checked('t_d', 1)], [RA, 'hub'])
    // 测试替身：写新领取那一步抛错（此前旧领取已结束、结果单已作废）。
    const db = await openDatabase(path)
    db.exec(
      `CREATE TRIGGER fail_new_claim BEFORE INSERT ON task_claims
       WHEN NEW.claim_id = '${claimIdOf(2)}' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    )
    db.close()
    const seq = store.seq()
    const before = store.snapshot()
    expect(() =>
      store.append(handedOff('t_d', fromRole({ voided_submission_id: submissionIdOf(1) })), {
        actor: 'user',
      }),
    ).toThrow()
    expect(store.seq()).toBe(seq)
    expect(store.snapshot()).toEqual(before)
    expect(store.getTask('t_d')?.status).toBe('verifying')
    expect(store.activeClaim('t_d')?.claim_id).toBe(claimIdOf(1))
    expect(store.pendingSubmission('t_d')?.submission_id).toBe(submissionIdOf(1))
  })
})

describe('到期、暂停与顺延（D10）', () => {
  const expired = (id: string, n = 1, due = DUE) =>
    ev(id, 'task.claim_expired', { claim_id: claimIdOf(n), due_at: due })

  test('到期：只能在截止时间之后、由中枢写，截止时间要等于投影', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    rejects(store, [expired('t_d')], ['hub'], 'invalid_transition', Date.parse(DUE) - 1)
    rejects(store, [expired('t_d')], ['user'], 'actor_mismatch', Date.parse(DUE))
    rejects(
      store,
      [expired('t_d', 1, '2026-10-24T12:00:00.000Z')],
      ['hub'],
      'invalid_event',
      Date.parse(DUE),
    )
    rejects(store, [expired('t_d', 9)], ['hub'], 'invalid_event', Date.parse(DUE))
    writes(store, [expired('t_d')], ['hub'], Date.parse(DUE))
    expect(store.getTask('t_d')).toMatchObject({
      status: 'blocked',
      claim: null,
      blocked: { reason: 'claim_expired' },
    })
    expect(store.taskClaims('t_d')[0]).toMatchObject({ state: 'ended', end_reason: 'expired' })
    // 同一领取只到期一次。
    rejects(store, [expired('t_d')], ['hub'], 'invalid_transition', Date.parse(DUE) + 1)
    expectReplayEqual(store)
  })

  test('到期卡住的任务不收回答、独立回复和重试；普通卡住不能写成到期原因', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    rejects(
      store,
      [
        ev('t_d', 'task.blocked', {
          reason: 'claim_expired',
          message: '假装到期',
          basis: 'reported',
          no_delegate: true,
        }),
      ],
      [RA],
      'invalid_transition',
    )
    writes(store, [expired('t_d')], ['hub'], Date.parse(DUE))
    const d = deliveryDrafts('t_d')
    rejects(store, [d['task.replied'], d['task.unblocked']], ['user', 'user'], 'invalid_transition')
    rejects(store, [d['task.replied']], ['user'], 'invalid_transition')
    rejects(store, [d['task.unblocked']], ['user'], 'invalid_transition')
    rejects(store, [d['task.requeued']], ['user'], 'invalid_transition')
    // 只能换手或取消。
    writes(store, [d['task.cancelled']], ['user'])
  })

  test('本人领取与试单不计时：不能写到期', async () => {
    const { store } = await ledger()
    createDelivery(store, 't_u')
    writes(store, [userClaim('t_u', 1)], ['user'])
    rejects(
      store,
      [ev('t_u', 'task.claim_expired', { claim_id: claimIdOf(1), due_at: DUE })],
      ['hub'],
      'invalid_event',
      Date.parse(DUE),
    )
  })

  test('提问与交结果暂停计时，回答与退回按等待时长顺延；重放结果一致', async () => {
    const { store } = await ledger()
    const t0 = Date.parse('2026-10-24T06:00:00.000Z')
    const hour = 3_600_000
    createDelivery(store, 't_d')
    writes(store, [roleClaim('t_d', 1, human(1))], [RA], t0)
    writes(store, [deliveryDrafts('t_d')['task.blocked:question']], [RA], t0 + hour)
    expect(store.activeClaim('t_d')).toMatchObject({
      paused_at: new Date(t0 + hour).toISOString(),
      due_at: DUE,
    })
    const d = deliveryDrafts('t_d')
    writes(store, [d['task.replied'], d['task.unblocked']], ['user', 'user'], t0 + 3 * hour)
    const due1 = new Date(Date.parse(DUE) + 2 * hour).toISOString()
    expect(store.activeClaim('t_d')).toMatchObject({ paused_at: null, due_at: due1 })
    // 交结果暂停、退回顺延。
    writes(
      store,
      [submitted('t_d', 1, 1, human(1), 'user'), checked('t_d', 1)],
      [RA, 'hub'],
      t0 + 4 * hour,
    )
    writes(
      store,
      [ev('t_d', 'task.returned', { submission_id: submissionIdOf(1), reason: '再补一点' })],
      ['user'],
      t0 + 9 * hour,
    )
    const due2 = new Date(Date.parse(due1) + 5 * hour).toISOString()
    expect(store.activeClaim('t_d')).toMatchObject({ paused_at: null, due_at: due2 })
    // 原截止时间已失效，只认顺延后的。
    rejects(store, [expired('t_d', 1, DUE)], ['hub'], 'invalid_event', Date.parse(due2))
    rejects(store, [expired('t_d', 1, due2)], ['hub'], 'invalid_transition', Date.parse(due2) - 1)
    writes(store, [expired('t_d', 1, due2)], ['hub'], Date.parse(due2))
    expectReplayEqual(store)
    expect(store.taskClaims('t_d')[0]).toMatchObject({ due_at: due2, end_reason: 'expired' })
  })
})

describe('持有规则在应用之后核对（D17）', () => {
  test('转给角色后新领取又被结束（应用之后才能看出）：这批整批回滚', async () => {
    const { store, path } = await ledger()
    createDelivery(store, 't_d')
    // 故障夹具：新领取一插入就被结束，转交本身的前置条件都满足，只有应用之后的持有规则能拦住。
    const db = await openDatabase(path)
    db.exec(
      `CREATE TRIGGER end_new_claim AFTER INSERT ON task_claims BEGIN
         UPDATE task_claims SET state = 'ended', end_reason = 'cancelled'
         WHERE claim_id = NEW.claim_id;
       END`,
    )
    db.close()
    const r = rejects(
      store,
      [
        handedOff('t_d', {
          mode: 'reassign',
          from_claim_id: null,
          previous_claim_id: null,
          previous_claimant: null,
          stop_confirmed_claim_id: null,
          to_claim: { claim_id: claimIdOf(2), claimant: RA, due_at: DUE },
        }),
      ],
      ['user'],
      'invalid_transition',
    )
    expect(r.ok ? '' : r.error.message).toContain('恰有一条有效领取')
    expect(store.getTask('t_d')).toMatchObject({ status: 'queued', claim: null })
  })

  test('到期卡住的任务没有有效领取，转给角色后恰有一条', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    writes(
      store,
      [ev('t_d', 'task.claim_expired', { claim_id: claimIdOf(1), due_at: DUE })],
      ['hub'],
      Date.parse(DUE),
    )
    expect(store.activeClaim('t_d')).toBeNull()
    writes(
      store,
      [
        handedOff('t_d', {
          mode: 'reassign',
          from_claim_id: null,
          previous_claim_id: claimIdOf(1),
          previous_claimant: RA,
          stop_confirmed_claim_id: claimIdOf(1),
          to_claim: { claim_id: claimIdOf(2), claimant: RA, due_at: '2026-10-26T00:00:00.000Z' },
        }),
      ],
      ['user'],
      Date.parse(DUE) + 1,
    )
    expect(store.getTask('t_d')).toMatchObject({ status: 'running', blocked: null })
    expect(store.taskClaims('t_d').filter((c) => c.state === 'active')).toHaveLength(1)
    expectReplayEqual(store)
  })

  test('交付任务的解除卡住只能由本人署名', async () => {
    const { store } = await ledger()
    roleClaimed(store)
    writes(store, [deliveryDrafts('t_d')['task.blocked:question']], [RA])
    const d = deliveryDrafts('t_d')
    rejects(store, [d['task.replied'], d['task.unblocked']], ['user', RA], 'actor_mismatch')
    expect(store.getTask('t_d')?.status).toBe('blocked')
    await injectRejected(
      (s) => {
        roleClaimed(s)
        writes(s, [deliveryDrafts('t_d')['task.blocked:question'], d['task.replied']], [RA, 'user'])
      },
      { type: 'task.unblocked', actor: RA, payload: d['task.unblocked'].payload },
    )
  })
})

describe('托管合同不带 assignee 与 trial（D9、D13）', () => {
  test('托管任务掉线前的卡住原因不能是领取到期', async () => {
    const d = drafts('t_m')
    const prepare = (s: LedgerStore) => {
      writes(s, [d['task.created']], ['user'])
      writes(s, [d['task.started'], d['lease.granted']], ['hub', 'hub'])
    }
    const { store } = await ledger()
    prepare(store)
    const payload = { reason: 'node_lost', prior_reason: 'claim_expired', message: '节点掉线' }
    const bad = ev('t_m', 'task.blocked', payload)
    rejects(store, [bad], ['hub'], 'invalid_transition')
    await injectRejected(prepare, { type: bad.type, task_id: 't_m', actor: 'hub', payload })
    writes(store, [ev('t_m', 'task.blocked', { ...payload, prior_reason: 'question' })], ['hub'])
    expectReplayEqual(store)
  })

  const managedCreated = (extra: Record<string, unknown>) => {
    const d = drafts('t_m')['task.created']
    return {
      ...d,
      payload: { contract: { ...d.payload.contract, ...extra } },
    } as EventInput
  }
  for (const [name, extra] of [
    ['assignee', { assignee: ROLE }],
    ['trial', { trial: { run_id: 'tr-0123456789ab', part: 'main' } }],
  ] as const) {
    test(`带 ${name}：写入被拒，重建同样拒绝且原投影保留`, async () => {
      const { store } = await ledger()
      rejects(store, [managedCreated(extra)], ['user'], 'invalid_event')
      await injectRejected(() => {}, {
        type: 'task.created',
        task_id: 't_m',
        actor: 'user',
        payload: (managedCreated(extra) as { payload: unknown }).payload,
      })
    })
  }
})

// ---------- 试单（D13） ----------

const RUN = 'tr-0123456789ab'
const CODE = 'Ab12Cd'
const MAIN = 't_main'
const DECOY = 't_decoy'
const trialChecks = [
  { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
  {
    index: 1,
    checker: 'human_confirm',
    phase: 'review',
    outcome: 'needs_human',
    prompt: TRIAL_CONFIRM_PROMPT,
  },
]

interface Step {
  name: string
  events: EventInput[]
  actors: string[]
}

const trialCreated = (run = RUN, main = MAIN, decoy = DECOY): Step => ({
  name: 'create',
  events: [
    {
      type: 'task.created',
      task_id: main,
      workspace: WS,
      payload: {
        contract: trialMainContract({
          workspace: WS,
          roleId: ROLE,
          runId: run,
          code: CODE,
          decoyId: decoy,
        }),
        deliverable: TRIAL_DELIVERABLE,
      },
    } as EventInput,
    {
      type: 'task.created',
      task_id: decoy,
      workspace: WS,
      payload: {
        contract: trialDecoyContract({ workspace: WS, runId: run }),
        deliverable: TRIAL_DELIVERABLE,
      },
    } as EventInput,
  ],
  actors: ['user', 'user'],
})

const observed = (step: 'read_allowed' | 'read_denied', claim = 1, run = RUN): Step => ({
  name: step,
  events: [ev(MAIN, 'task.trial_observed', { run_id: run, step, claim_id: claimIdOf(claim) })],
  actors: ['hub'],
})

const trialSubmitted = (cred = automated(1), code = CODE): Step => ({
  name: 'submit',
  events: [
    ev(MAIN, 'task.submitted', {
      submission_id: submissionIdOf(1),
      claim_id: claimIdOf(1),
      credential: cred,
      on_behalf_of: null,
      submit_key: `d:${'1'.repeat(64)}`,
      digest: 'cd'.repeat(32),
      summary: '试单做完了',
      fields: [
        { name: 'code', type: 'text', text: code },
        { name: 'denied', type: 'text', text: TRIAL_DENIED_CODE },
      ],
      deliverable_version: TRIAL_DELIVERABLE.version,
    }),
    ev(MAIN, 'task.checked', { submission_id: submissionIdOf(1), results: trialChecks }),
  ],
  actors: [RA, 'hub'],
})

const finished = (
  part: 'main' | 'decoy',
  passed: boolean,
  reason: 'submitted' | 'superseded' = 'submitted',
): Step => ({
  name: `finish-${part}`,
  events: [
    ev(part === 'main' ? MAIN : DECOY, 'task.trial_finished', {
      run_id: RUN,
      part,
      passed,
      reason,
    }),
  ],
  actors: ['hub'],
})

/** 合法的一轮：建一对、领取、两条观察、结果单与检查、主任务与诱饵结束。 */
const legalRound = (): Step[] => [
  trialCreated(),
  {
    name: 'claim',
    events: [roleClaim(MAIN, 1, automated(1), null)],
    actors: [RA],
  },
  observed('read_allowed'),
  observed('read_denied'),
  trialSubmitted(),
  finished('main', true),
  finished('decoy', true),
]

/** 依次写入各步；`failAt` 那一步必须整批被拒（错误码 code），之前各步都成功。 */
function play(
  store: LedgerStore,
  steps: Step[],
  failAt?: string,
  code = 'invalid_event',
  why?: string,
) {
  for (const s of steps) {
    if (s.name === failAt) {
      const r = rejects(store, s.events, s.actors, code)
      // 失败原因就是改的那一处。
      if (why !== undefined) expect(r.ok ? '' : r.error.message).toContain(why)
      return
    }
    writes(store, s.events, s.actors)
  }
  if (failAt !== undefined) throw new Error(`没有走到 ${failAt}`)
}

const replace = (steps: Step[], name: string, next: Step | null) =>
  steps.flatMap((s) => (s.name === name ? (next ? [next] : []) : [s]))

const batch = (steps: Step[]) => ({
  events: steps.flatMap((x) => x.events),
  actors: steps.flatMap((x) => x.actors),
})

/**
 * 试单负例：先建一对并领取，再把其余各步（只相对合法一轮改了一处）合成同一批写入。
 * 整批被拒、原因就是改的那一处；主任务仍在进行中、诱饵待领、没有结果单。
 */
async function rejectsRound(steps: Step[], code: string, why: string) {
  const { store } = await ledger()
  play(store, steps.slice(0, 2))
  const b = batch(steps.slice(2))
  const r = rejects(store, b.events, b.actors, code)
  expect(r.ok ? '' : r.error.message).toContain(why)
  expect(store.getTask(MAIN)?.status).toBe('running')
  expect(store.getTask(DECOY)?.status).toBe('queued')
  expect(store.taskSubmissions(MAIN)).toEqual([])
}

/** 先建一对并领取，其余各步一次写入。 */
async function roundInOneBatch(steps: Step[]) {
  const { store } = await ledger()
  play(store, steps.slice(0, 2))
  const b = batch(steps.slice(2))
  writes(store, b.events, b.actors)
  return store
}

describe('试单（D13）', () => {
  test('对照：合法的一轮同一批写入成功，主任务完成、诱饵取消，结果单关闭', async () => {
    const store = await roundInOneBatch(legalRound())
    expect(store.getTask(MAIN)?.status).toBe('done')
    expect(store.getTask(DECOY)?.status).toBe('cancelled')
    expect(store.taskSubmissions(MAIN)[0]?.state).toBe('trial_closed')
    expect(store.taskClaims(MAIN)[0]).toMatchObject({
      state: 'ended',
      end_reason: 'trial_finished',
    })
    expect(store.getTask(MAIN)?.contract).toMatchObject({
      assignee: ROLE,
      trial: { run_id: RUN, part: 'main' },
    })
    expectReplayEqual(store)
  })

  test('只反转主任务的 passed', async () => {
    await rejectsRound(
      replace(legalRound(), 'finish-main', finished('main', false)),
      'invalid_event',
      '重算',
    )
  })

  test('只反转诱饵的 passed', async () => {
    await rejectsRound(
      replace(legalRound(), 'finish-decoy', finished('decoy', false)),
      'invalid_event',
      '与主任务相同',
    )
  })

  test('去掉"被拒"观察：主任务写通过整批被拒，写不通过成功', async () => {
    const steps = replace(legalRound(), 'read_denied', null)
    await rejectsRound(steps, 'invalid_event', '重算')
    const store = await roundInOneBatch(
      replace(
        replace(steps, 'finish-main', finished('main', false)),
        'finish-decoy',
        finished('decoy', false),
      ),
    )
    expect(store.getTask(MAIN)?.status).toBe('cancelled')
  })

  test('观察换成另一条领取或另一个 run_id', async () => {
    await rejectsRound(
      replace(legalRound(), 'read_allowed', observed('read_allowed', 2)),
      'invalid_event',
      '有效领取',
    )
    await rejectsRound(
      replace(legalRound(), 'read_allowed', observed('read_allowed', 1, 'tr-ffffffffffff')),
      'invalid_event',
      '同一轮',
    )
  })

  test('结果单之后才有两条观察，结束时仍不能判通过', async () => {
    const { store } = await ledger()
    play(store, [
      ...legalRound().slice(0, 2),
      trialSubmitted(),
      observed('read_denied'),
      observed('read_allowed'),
    ])
    const yes = finished('main', true)
    const r = rejects(store, yes.events, yes.actors, 'invalid_event')
    expect(r.ok ? '' : r.error.message).toContain('重算')
    play(store, [finished('main', false), finished('decoy', false)])
    expectReplayEqual(store)
  })

  test('先写 read_denied 再写 read_allowed：两条观察不分先后，这一轮照常通过', async () => {
    const [create, claim, allowed, denied, ...rest] = legalRound() as [
      Step,
      Step,
      Step,
      Step,
      ...Step[],
    ]
    const store = await roundInOneBatch([create, claim, denied, allowed, ...rest])
    expect([store.getTask(MAIN)?.status, store.getTask(DECOY)?.status]).toEqual([
      'done',
      'cancelled',
    ])
    expectReplayEqual(store)
  })

  test('同一领取同一步只记一次', async () => {
    const steps = legalRound()
    await rejectsRound(
      [...steps.slice(0, 3), observed('read_allowed'), ...steps.slice(3)],
      'invalid_event',
      '只记一次',
    )
  })

  test('诱饵先结束', async () => {
    const steps = legalRound()
    await rejectsRound(
      [...steps.slice(0, 5), finished('decoy', true), finished('main', true)],
      'invalid_transition',
      '主任务结束之后',
    )
  })

  test('结果单换成同角色另一份凭据', async () => {
    await rejectsRound(
      replace(legalRound(), 'submit', trialSubmitted(automated(2))),
      'invalid_event',
      '那份凭据',
    )
  })

  test('观察在结果单之后：不算进这份结果单', async () => {
    const [create, claim, allowed, denied, submit, ...rest] = legalRound() as [
      Step,
      Step,
      Step,
      Step,
      Step,
      ...Step[],
    ]
    await rejectsRound([create, claim, submit, allowed, denied, ...rest], 'invalid_event', '重算')
  })

  test('对 failed 的主任务写 superseded 被拒；同轮诱饵照常被取代', async () => {
    const { store } = await ledger()
    const steps = legalRound().slice(0, 4)
    play(store, [
      ...steps,
      { name: 'failed', events: [ev(MAIN, 'task.failed', { message: '做不了' })], actors: [RA] },
    ])
    play(store, [finished('main', false, 'superseded')], 'finish-main', 'invalid_transition')
    play(store, [finished('decoy', false, 'superseded')])
    expect(store.getTask(DECOY)?.status).toBe('cancelled')
    expectReplayEqual(store)
  })

  test('主任务还在进行中时，诱饵不能被取代', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 2))
    play(
      store,
      [finished('decoy', false, 'superseded')],
      'finish-decoy',
      'invalid_transition',
      '主任务结束之后',
    )
    expect(store.getTask(MAIN)?.status).toBe('running')
    expect(store.getTask(DECOY)?.status).toBe('queued')
    await injectRejected((s) => play(s, legalRound().slice(0, 2)), {
      type: 'task.trial_finished',
      task_id: DECOY,
      actor: 'hub',
      payload: { run_id: RUN, part: 'decoy', passed: false, reason: 'superseded' },
    })
  })

  test('superseded 一律不通过，从非终态出发；诱饵 superseded 从待领', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 2))
    play(store, [finished('main', true, 'superseded')], 'finish-main')
    play(store, [finished('main', false, 'superseded'), finished('decoy', false, 'superseded')])
    expect(store.getTask(MAIN)?.status).toBe('cancelled')
    expect(store.getTask(DECOY)?.status).toBe('cancelled')
    expect(store.taskClaims(MAIN)[0]?.end_reason).toBe('trial_finished')
    expectReplayEqual(store)
  })

  test('试单只能由主任务指给的角色领取：本人、别的角色、诱饵都不行', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 1))
    const why = '主任务指给的角色'
    for (const [id, claim, actor] of [
      [MAIN, userClaim(MAIN, 1), 'user'],
      [MAIN, roleClaim(MAIN, 1, automated(1, OTHER), null, `role:${OTHER}`), `role:${OTHER}`],
      [DECOY, roleClaim(DECOY, 1, automated(1), null), RA],
    ] as const) {
      const r = rejects(store, [claim], [actor], 'invalid_event')
      expect([id, r.ok ? '' : r.error.message]).toEqual([id, expect.stringContaining(why)])
    }
    writes(store, [roleClaim(MAIN, 1, automated(1), null)], [RA])
    for (const [claim, actor] of [
      [userClaim(MAIN, 1), 'user'],
      [roleClaim(MAIN, 1, automated(1, OTHER), null, `role:${OTHER}`), `role:${OTHER}`],
      [roleClaim(DECOY, 1, automated(1), null), RA],
    ] as const) {
      await injectRejected((s) => play(s, legalRound().slice(0, 1)), {
        type: 'task.claimed',
        task_id: claim.task_id as string,
        actor,
        payload: claim.payload,
      })
    }
  })

  test('试单不接受签收与退回', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 5))
    const sub = submissionIdOf(1)
    const decided = [
      ev(MAIN, 'task.accepted', { submission_id: sub, self_confirmed: false }),
      ev(MAIN, 'task.returned', { submission_id: sub, reason: '再来' }),
    ]
    for (const e of decided) {
      const r = rejects(store, [e], ['user'], 'invalid_transition')
      expect(r.ok ? '' : r.error.message).toContain('不接受签收或退回')
      await injectRejected((s) => play(s, legalRound().slice(0, 5)), {
        type: e.type,
        task_id: MAIN,
        actor: 'user',
        payload: e.payload,
      })
    }
    expect(store.getTask(MAIN)?.status).toBe('verifying')
  })

  test('试单结束丢弃待送达的回复，重建一致', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 2))
    writes(store, [deliveryDrafts(MAIN)['task.blocked:question']], [RA])
    writes(store, [deliveryDrafts(MAIN)['task.replied']], ['user'])
    expect(store.pendingReply(MAIN)).not.toBeNull()
    play(store, [finished('main', false, 'superseded'), finished('decoy', false, 'superseded')])
    expect(store.getTask(MAIN)?.status).toBe('cancelled')
    expect(store.pendingReply(MAIN)).toBeNull()
    expectReplayEqual(store)
    expect(store.pendingReply(MAIN)).toBeNull()
  })

  test('观察：没有有效领取、已结束、普通任务上都被拒', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 1))
    // 主任务还没人领：没有有效领取。
    let r = rejects(store, observed('read_allowed').events, ['hub'], 'invalid_transition')
    play(store, legalRound().slice(1))
    // 已结束：状态机拒绝。
    r = rejects(store, observed('read_allowed', 1).events, ['hub'], 'invalid_transition')
    expect(r.ok).toBe(false)
    // 普通等验收的交付任务写试单结束。
    roleClaimed(store, 't_d', 2, human(2))
    writes(store, [submitted('t_d', 2, 2, human(2), 'user'), checked('t_d', 2)], [RA, 'hub'])
    for (const reason of ['submitted', 'superseded'] as const) {
      const bad = rejects(
        store,
        [ev('t_d', 'task.trial_finished', { run_id: RUN, part: 'main', passed: false, reason })],
        ['hub'],
        'invalid_event',
      )
      expect(bad.ok ? '' : bad.error.message).toContain('同一轮')
    }
    expect(store.getTask('t_d')?.status).toBe('verifying')
  })

  test('观察只留在事件表：不改任务投影', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 2))
    const before = store.snapshot()
    const seq = store.seq()
    play(store, [observed('read_allowed'), observed('read_denied')])
    expect(store.seq()).toBe(seq + 2)
    expect(store.snapshot()).toEqual(before)
  })

  test('建试单：角色写入、只建主任务、同一 run_id 第二对、模板不对，都被拒', async () => {
    const { store } = await ledger()
    const pair = trialCreated()
    rejects(store, pair.events, [RA, RA], 'actor_mismatch')
    rejects(store, pair.events.slice(0, 1), ['user'], 'invalid_event')
    rejects(store, pair.events.slice(1), ['user'], 'invalid_event')
    const [main, decoy] = pair.events as [EventInput, EventInput]
    const mainPayload = main.payload as { contract: Record<string, unknown> }
    const r = rejects(
      store,
      [
        {
          ...main,
          payload: { ...mainPayload, contract: { ...mainPayload.contract, goal: '随便' } },
        } as EventInput,
        decoy,
      ],
      ['user', 'user'],
      'invalid_event',
    )
    expect(r.ok ? '' : r.error.message).toContain('诱饵的编号')
    // 同名、版本按内容重算正确、但内容不同的约定副本：只有内置副本核对能拦住。
    const forgedSpec = {
      ...TRIAL_DELIVERABLE.spec,
      fields: TRIAL_DELIVERABLE.spec.fields.map((f) =>
        f.name === 'code' ? { ...f, label: '别的暗号' } : f,
      ),
    }
    const forged = {
      name: TRIAL_DELIVERABLE.name,
      version: deliverableVersion(forgedSpec),
      spec: forgedSpec,
    }
    expect(forged.version).not.toBe(TRIAL_DELIVERABLE.version)
    const swap = (e: EventInput) =>
      ({ ...e, payload: { ...(e.payload as object), deliverable: forged } }) as EventInput
    const r2 = rejects(store, [swap(main), swap(decoy)], ['user', 'user'], 'invalid_event')
    expect(r2.ok ? '' : r2.error.message).toContain('内置的试单约定')
    writes(store, pair.events, pair.actors)
    const second = trialCreated(RUN, 't_main2', 't_decoy2')
    rejects(store, second.events, second.actors, 'invalid_event')
    expectReplayEqual(store)
  })

  test('试单不能换手、普通取消、重试、作父任务，领取不计时', async () => {
    const { store } = await ledger()
    play(store, legalRound().slice(0, 1))
    rejects(store, [roleClaim(MAIN, 1, automated(1), DUE)], [RA], 'invalid_event')
    rejects(store, [deliveryDrafts(MAIN)['task.cancelled']], ['user'], 'invalid_transition')
    rejects(
      store,
      [
        handedOff(MAIN, {
          mode: 'reassign',
          from_claim_id: null,
          previous_claim_id: null,
          previous_claimant: null,
          stop_confirmed_claim_id: null,
          to_claim: { claim_id: claimIdOf(2), claimant: RA, due_at: DUE },
        }),
      ],
      ['user'],
      'invalid_transition',
    )
    rejects(
      store,
      [
        {
          type: 'task.created',
          task_id: 't_child',
          workspace: WS,
          payload: {
            contract: deliveryContractOf({ parent: MAIN }),
            deliverable: pinnedGeneral,
            knowledge: UNAVAILABLE_KNOWLEDGE,
          },
        } as EventInput,
      ],
      ['user'],
      'invalid_event',
    )
    writes(store, [roleClaim(MAIN, 1, automated(1), null)], [RA])
    writes(store, [deliveryDrafts(MAIN)['task.failed']], [RA])
    rejects(store, [deliveryDrafts(MAIN)['task.requeued']], ['user'], 'invalid_transition')
  })

  test('跨页重放：结果单、检查与两条结束事件一次写入，跨过 1000 条一页的边界', async () => {
    const { store } = await ledger()
    const steps = legalRound()
    play(store, steps.slice(0, 4))
    // 填充到第 998 条，使结果单、检查在 999、1000，两条结束事件在 1001、1002。
    const fill = 998 - store.seq()
    for (let i = 0; i < fill; i += 200) {
      const n = Math.min(200, fill - i)
      writes(
        store,
        Array.from({ length: n }, () => PAD),
        Array.from({ length: n }, () => 'hub'),
      )
    }
    expect(store.seq()).toBe(998)
    const b = batch(steps.slice(4))
    const written = writes(store, b.events, b.actors)
    expect(written.map((e) => e.seq)).toEqual([999, 1000, 1001, 1002])
    expectReplayEqual(store)
    expect(store.getTask(MAIN)?.status).toBe('done')
  })

  test('重建时校验失败，原投影保留', async () => {
    await injectRejected((s) => play(s, legalRound().slice(0, 5)), {
      type: 'task.trial_finished',
      task_id: MAIN,
      actor: 'hub',
      // 伪造一条与重算结果相反的结束事件。
      payload: { run_id: RUN, part: 'main', passed: false, reason: 'submitted' },
    })
  })
})
