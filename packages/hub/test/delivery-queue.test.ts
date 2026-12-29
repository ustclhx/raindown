import { afterEach, describe, expect, test } from 'bun:test'
import {
  type Principal,
  TRIAL_DELIVERABLE,
  trialDecoyContract,
  trialMainContract,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import { createDeliveryQueue } from '../src/delivery/queue.ts'
import type { EventInput, LedgerStore } from '../src/index.ts'
import {
  answerDrafts,
  askDraft,
  at,
  awaitOf,
  claimedTask,
  reassignDraft,
  reclaimDraft,
  returnDraft,
  stuckDraft,
  submitDrafts,
  write,
} from './connect-ledger-fixtures.ts'
import {
  claimIdOf,
  deliveryContractOf,
  must,
  pinnedPlain,
  submissionIdOf,
  tempLedger,
  WS,
} from './ledger-helpers.ts'
import { createdDraft, releaseDraft, roleClaimDraft, roleCred, T0 } from './wake-ledger-fixtures.ts'

/** 名额和待办次序（add-bot-connect 2.4；D13、D16）：`slots`、`waiting`、`held` 的逐行对照。 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

const OTHER = 'ws/other'
const principalOf = (id: string, over: Partial<Principal> = {}): Principal => ({
  id,
  name: id,
  kind: 'automated',
  owner: 'user',
  workspaces: [WS],
  can: [],
  reads_external: false,
  claim_minutes: 60,
  ...over,
})
async function setup() {
  const t = await tempLedger({ now: () => T0 })
  cleanups.push(t.cleanup)
  const roles = new Map<string, Principal | null>([
    ['aa', principalOf('aa')],
    ['bb', principalOf('bb')],
  ])
  const queue = createDeliveryQueue({
    ledger: t.store,
    home: t.dir,
    principal: (id) => roles.get(id) ?? null,
  })
  return { store: t.store, queue, roles }
}
const plan = { role: 'aa', pickup_minutes: 15 }
const wait = { await_pickup: awaitOf() }

/** 建一轮指给 aa 的试单 `t-m<n>`，可绑定凭据。 */
function trial(store: LedgerStore, m: number, n: number, bound?: string) {
  const runId = `tr-${String(n).padStart(12, '0')}`
  const contract = trialMainContract({
    workspace: WS,
    roleId: 'aa',
    runId,
    code: 'Ab12Cd',
    decoyId: `t-d${n}`,
  })
  const created = (id: string, c: object) =>
    ({
      type: 'task.created',
      task_id: id,
      workspace: WS,
      payload: { contract: c, deliverable: TRIAL_DELIVERABLE },
    }) as EventInput
  return write(store, m, [
    created(`t-m${n}`, {
      ...contract,
      trial: { ...contract.trial, ...(bound === undefined ? {} : { credential_id: bound }) },
    }),
    created(`t-d${n}`, trialDecoyContract({ workspace: WS, runId })),
  ])
}
const claimTrial = (store: LedgerStore, m: number, n: number, cred: number) => {
  const c = roleClaimDraft(`t-m${n}`, 'aa', cred, T0)
  write(store, m, { ...c, payload: { ...c.payload, due_at: null } } as EventInput)
}

describe('waiting 的次序', () => {
  test('七种来源按种类排，同一种按进入这个状态的先后；每一项的各栏逐行对照', async () => {
    const { store, queue } = await setup()
    // 故意倒着安排：越该先给的越晚出现。
    write(store, 0, createdDraft('t-open2', {}))
    write(store, 1, createdDraft('t-open1', {}))
    const open2 = 1
    write(store, 2, createdDraft('t-assigned', { assignee: 'aa', plan }))
    const assigned = store.seq()
    write(store, 3, createdDraft('t-handed'))
    const handed = write(store, 4, reassignDraft('t-handed', 1, 64, wait))
    claimedTask(store, 't-returned', 2, 5)
    write(store, 6, submitDrafts('t-returned', 2, 2))
    const returned = write(store, 7, returnDraft('t-returned', 2, wait))
    // 退回自动完成、又指给它的：已回到待领，和退回同一类。
    const auto = createdDraft('t-auto')
    write(store, 8, {
      ...auto,
      payload: {
        ...auto.payload,
        contract: deliveryContractOf({ owner_sign_off: false }),
        deliverable: pinnedPlain,
        knowledge: UNAVAILABLE_KNOWLEDGE,
      },
    } as EventInput)
    write(store, 9, roleClaimDraft('t-auto', 'aa', 3, T0 + 1e9))
    const [sub, checked] = submitDrafts('t-auto', 3, 3, 'aa', {
      deliverable_version: pinnedPlain.version,
    }) as [EventInput, EventInput]
    must(
      store.appendMany(
        [
          sub,
          {
            ...checked,
            payload: {
              submission_id: submissionIdOf(3),
              results: [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }],
            },
          } as EventInput,
          {
            type: 'task.auto_accepted',
            task_id: 't-auto',
            workspace: WS,
            payload: { submission_id: submissionIdOf(3) },
          },
        ],
        { actor: 'role:aa', actors: ['role:aa', 'hub', 'hub'], at: Date.parse(at(10)) },
      ),
    )
    const reopened = write(store, 11, {
      type: 'task.requeued',
      task_id: 't-auto',
      workspace: WS,
      payload: {
        reason: 'owner_return',
        submission_id: submissionIdOf(3),
        return_reason: '不对',
        assignee: 'aa',
      },
    })
    // 两张被回答的：先提问的后回答，按回答的先后排。
    claimedTask(store, 't-ans2', 4, 12)
    write(store, 13, askDraft('t-ans2'))
    claimedTask(store, 't-ans1', 5, 14)
    write(store, 15, askDraft('t-ans1'))
    const ans1 = write(store, 16, answerDrafts('t-ans1', wait))
    const ans2 = write(store, 17, answerDrafts('t-ans2', wait))
    const trialSeq = trial(store, 18, 1, roleCred('aa', 9).id) - 1

    const row = (
      task_id: string,
      kind: string,
      round_seq: number,
      m: number,
      claim: number | null,
      planned: boolean,
      credential_id: string | null = null,
    ) => ({
      task_id,
      kind,
      round_seq,
      since: at(m),
      claim_id: claim === null ? null : claimIdOf(claim),
      credential_id,
      planned,
    })
    expect(queue.waiting('aa')).toEqual([
      row('t-m1', 'trial', trialSeq, 18, null, false, roleCred('aa', 9).id),
      row('t-ans1', 'answered', ans1, 16, 5, true),
      row('t-ans2', 'answered', ans2, 17, 4, true),
      row('t-returned', 'returned', returned, 7, 2, true),
      row('t-auto', 'returned', reopened, 11, null, false),
      row('t-handed', 'handed', handed, 4, 1, true),
      row('t-assigned', 'assigned', assigned, 2, null, true),
      row('t-open2', 'open', open2, 0, null, false),
      row('t-open1', 'open', open2 + 1, 1, null, false),
    ] as never)
    // bb 只看得到没指给谁的。
    expect(queue.waiting('bb').map((w) => w.task_id)).toEqual(['t-open2', 't-open1'])
  })

  test('放回待领的按放回算新的一轮，照原指派；计划是给别人的不算', async () => {
    const { store, queue } = await setup()
    write(store, 0, createdDraft('t-a', { assignee: 'aa' }))
    write(store, 1, roleClaimDraft('t-a', 'aa', 1, T0 + 1e9))
    expect(queue.waiting('aa')).toEqual([])
    const seq = write(store, 2, releaseDraft('t-a', 'aa', 1, plan))
    expect(queue.waiting('aa')).toMatchObject([{ kind: 'assigned', round_seq: seq, planned: true }])
    expect(queue.waiting('bb')).toEqual([])
  })

  test('看不见的、没资格领的不在里面；角色文件读不出时为空', async () => {
    const { store, queue, roles } = await setup()
    write(store, 0, createdDraft('t-ok'))
    write(store, 0, createdDraft('t-other', { ws: OTHER }))
    write(store, 0, createdDraft('t-bb', { assignee: 'bb' }))
    const readonly = createdDraft('t-ro')
    write(store, 0, { ...readonly, payload: { ...readonly.payload, readonly: true } } as EventInput)
    trial(store, 1, 1)
    const ids = () => queue.waiting('aa').map((w) => w.task_id)
    expect(ids()).toEqual(['t-m1', 't-ok', 't-ro'])
    // 开了动手能力，只读的领不了；能读外部内容，只领得了只读的和试单。
    roles.set('aa', principalOf('aa', { can: ['task_create'] }))
    expect(ids()).toEqual(['t-m1', 't-ok'])
    roles.set('aa', principalOf('aa', { reads_external: true }))
    expect(ids()).toEqual(['t-m1', 't-ro'])
    roles.set('aa', principalOf('aa', { workspaces: [OTHER] }))
    expect(ids()).toEqual(['t-other'])
    roles.set('aa', null)
    expect(ids()).toEqual([])
  })

  test('被回答之后项目从它的范围里去掉：不再给它', async () => {
    const { store, queue, roles } = await setup()
    claimedTask(store, 't-a', 1)
    write(store, 1, askDraft('t-a'))
    write(store, 2, answerDrafts('t-a', wait))
    expect(queue.waiting('aa')).toHaveLength(1)
    roles.set('aa', principalOf('aa', { workspaces: [] }))
    expect(queue.waiting('aa')).toEqual([])
  })
})

describe('名额', () => {
  test('哪些状态占名额：逐行对照', async () => {
    const { store, queue } = await setup()
    const used = () => queue.slots('aa').used
    write(store, 0, createdDraft('t-a', { assignee: 'aa' }))
    const steps: [string, number, () => unknown][] = [
      ['待领', 0, () => {}],
      ['在做', 1, () => write(store, 1, roleClaimDraft('t-a', 'aa', 1, T0 + 1e9))],
      ['接手自己的', 1, () => write(store, 2, reclaimDraft('t-a', 1, 2, 999))],
      ['提问', 0, () => write(store, 3, askDraft('t-a'))],
      ['回答了、等它来取', 0, () => write(store, 4, answerDrafts('t-a', wait))],
      ['取走', 1, () => write(store, 5, reclaimDraft('t-a', 2, 3, 999))],
      ['报卡住', 0, () => write(store, 6, stuckDraft('t-a'))],
      ['没带等它来取的回答', 1, () => write(store, 7, answerDrafts('t-a', {}, 2))],
      ['等签收', 0, () => write(store, 8, submitDrafts('t-a', 3, 1))],
      ['退回、等它来取', 0, () => write(store, 9, returnDraft('t-a', 1, wait))],
      ['用旧号又交了', 0, () => write(store, 10, submitDrafts('t-a', 3, 2))],
      [
        '转给了 bb',
        0,
        () =>
          write(store, 11, {
            ...reassignDraft('t-a', 4, 999, { role: 'bb', from: { n: 3, role: 'aa' } }),
            payload: {
              ...reassignDraft('t-a', 4, 999, { role: 'bb', from: { n: 3, role: 'aa' } }).payload,
              voided_submission_id: submissionIdOf(2),
            },
          } as EventInput),
      ],
    ]
    for (const [name, want, act] of steps) {
      act()
      expect([name, used()]).toEqual([name, want])
    }
    expect(queue.slots('bb').used).toBe(1)
  })

  test('试单不占名额，但在手上的清单里，带着绑定的凭据', async () => {
    const { store, queue } = await setup()
    trial(store, 0, 1, roleCred('aa', 1).id)
    claimTrial(store, 1, 1, 1)
    claimedTask(store, 't-a', 2, 2)
    expect(queue.slots('aa')).toEqual({ used: 1, max: 1 })
    expect(queue.held('aa')).toEqual([
      { task_id: 't-m1', claimed_at: at(1), trial: true, credential_id: roleCred('aa', 1).id },
      { task_id: 't-a', claimed_at: at(2), trial: false, credential_id: null },
    ])
  })

  test('上限取角色文件，没写是 1；读不出时为 null，占着的张数照数', async () => {
    const { store, queue, roles } = await setup()
    claimedTask(store, 't-a', 1)
    expect(queue.slots('aa')).toEqual({ used: 1, max: 1 })
    roles.set('aa', principalOf('aa', { max_active: 3 }))
    expect(queue.slots('aa')).toEqual({ used: 1, max: 3 })
    roles.set('aa', null)
    expect(queue.slots('aa')).toEqual({ used: 1, max: null })
    expect(queue.held('aa')).toEqual([])
  })

  test('在做的任务所在项目被撤掉：照样占名额，清单里没有它', async () => {
    const { store, queue, roles } = await setup()
    claimedTask(store, 't-a', 1)
    roles.set('aa', principalOf('aa', { workspaces: [OTHER] }))
    expect(queue.slots('aa').used).toBe(1)
    expect(queue.held('aa')).toEqual([])
  })

  test('先按看得见的筛、再数、再截：看不见的排在前面也不挤掉看得见的', async () => {
    const { store, queue, roles } = await setup()
    roles.set('aa', principalOf('aa', { max_active: 20 }))
    const hidden = (id: string, n: number) => {
      write(store, n, createdDraft(id, { ws: OTHER }))
      write(store, n, roleClaimDraft(id, 'aa', n, T0 + 1e9, OTHER))
    }
    // 看不见的六张先领、先等，比清单要截的 5 张还多；之后才是看得见的。
    for (let n = 1; n <= 6; n++) hidden(`t-h${n}`, n)
    for (let n = 1; n <= 60; n++) write(store, 10, createdDraft(`t-hw${n}`, { ws: OTHER }))
    for (let n = 11; n <= 12; n++) claimedTask(store, `t-v${n}`, n, n)
    write(store, 20, createdDraft('t-vw'))
    expect(
      queue
        .held('aa')
        .slice(0, 5)
        .map((h) => h.task_id),
    ).toEqual(['t-v11', 't-v12'])
    expect(queue.held('aa')).toHaveLength(2)
    expect(queue.waiting('aa').map((w) => w.task_id)).toEqual(['t-vw'])
    expect(queue.slots('aa').used).toBe(8)
  })
})
