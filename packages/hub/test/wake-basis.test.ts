import { afterEach, describe, expect, test } from 'bun:test'
import {
  basisRules,
  planWake,
  roleActor,
  type TaskBasis,
  UNAVAILABLE_KNOWLEDGE,
} from '@raindown/core'
import { basisTaskCreated } from '../src/delivery/hub-task.ts'
import type { EventInput } from '../src/index.ts'
import { chatBasis, flowBasis, flowTask, relayedBasis } from './basis-fixtures.ts'
import { failDraft, submitDrafts, tryWrite, write } from './connect-ledger-fixtures.ts'
import { ensureRunsOf } from './flow-ledger-fixtures.ts'
import { must, pinnedGeneral, WS } from './ledger-helpers.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { createdDraft, minutes, roleClaimDraft, T0 } from './wake-ledger-fixtures.ts'
import { type Rig, type RoundRole, roundRig } from './wake-round-fixtures.ts'

/**
 * 有来源的任务真的通知到（add-task-sharing-rules D7，role-wake"有来源的任务真的通知到"）：四种来源各一张，
 * 本机的真实端口收到；名额空出来、中枢重启之后各再验一次。
 */

const roots: string[] = []
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  cleanRoots(roots)
})
const rig = (
  roles: Record<string, RoundRole> = { aa: {} },
  o: Parameters<typeof roundRig>[3] = {},
) => roundRig(roots, cleanups, roles, o)

const now = (r: Rig) => (r.clock.now() - T0) / minutes(1)
const put = async (r: Rig, drafts: EventInput | EventInput[], actor: string) => {
  ensureRunsOf(r.store, drafts)
  must(tryWrite(r.store, now(r), [drafts].flat(), { actor }))
}
const ROLE_AA = {
  id: 'aa',
  workspaces: [WS],
  wake: { url: 'https://bot.example/hook', pickup_minutes: 15 },
}

/** 四种来源：谁写的、来源怎么写。 */
const SOURCES: readonly [name: string, actor: string, basis: TaskBasis | null][] = [
  ['总入口派的', 'role:bb', chatBasis],
  ['别处交代的', 'role:bot', relayedBasis],
  ['自己起、没能当场领走的', 'role:aa', { ...chatBasis, via: 'self' } as TaskBasis],
  ['工作流的一步', 'hub', flowBasis()],
]
/** 指给 aa 的一张，计划由 `planWake` 算，不手写。 */
function sourced(id: string, actor: string, basis: TaskBasis | null): EventInput {
  const kind = actor === 'hub' ? 'hub' : actor === 'user' ? 'user' : 'role'
  const plan = planWake(
    { type: 'task.created' },
    kind,
    { assignee: 'aa', trial_part: null, sourced: basis !== null },
    ROLE_AA,
  )
  const plain = createdDraft(id, { assignee: 'aa', ...(plan === null ? {} : { plan }) })
  if (basis?.kind === 'flow') {
    return basisTaskCreated(id, {
      workspace: WS,
      goal: '起草一版',
      deliverable: pinnedGeneral,
      role: 'aa',
      basis,
      policyVersion: 'abcdef012345',
      knowledge: UNAVAILABLE_KNOWLEDGE,
      ...(plan === null ? {} : { wakePlan: plan }),
    })
  }
  return {
    ...plain,
    payload: { ...(plain.payload as object), ...(basis === null ? {} : { basis }) },
  } as EventInput
}

describe('四种来源各一张', () => {
  test.each(SOURCES)('%s：建好就收到恰好一次', async (_name, actor, basis) => {
    const r = await rig()
    await put(r, sourced('t-1', actor, basis), actor)
    await r.idle()
    expect(r.received).toHaveLength(1)
    await r.advance(minutes(3))
    expect(r.received).toHaveLength(1)
  })

  test.each(SOURCES)('%s：名额满着时先不发，空出来之后收到', async (_name, actor, basis) => {
    const r = await rig()
    write(r.store, now(r), createdDraft('t-busy'))
    write(r.store, now(r), roleClaimDraft('t-busy', 'aa', 1, r.clock.now() + minutes(600)))
    await put(r, sourced('t-1', actor, basis), actor)
    await r.advance(minutes(1))
    expect(r.received).toHaveLength(0)
    write(r.store, now(r), submitDrafts('t-busy', 1, 1))
    await r.advance(minutes(1))
    expect(r.received).toHaveLength(1)
  })

  test.each(SOURCES)(
    '%s：中枢停着时建的，重启之后收到恰好一次，再重启不再发',
    async (_name, actor, basis) => {
      const r = await rig()
      await r.stop()
      await put(r, sourced('t-1', actor, basis), actor)
      await r.boot()
      expect(r.received).toHaveLength(1)
      await r.stop()
      await r.boot()
      await r.advance(minutes(3))
      expect(r.received).toHaveLength(1)
    },
  )
})

test('没有来源的角色建单：没有计划，建好、空出名额、重启都是零请求', async () => {
  const r = await rig()
  const draft = sourced('t-1', 'role:bb', null)
  expect(draft.payload).not.toHaveProperty('wake_plan')
  await put(r, draft, roleActor('bb'))
  await r.advance(minutes(3))
  await r.stop()
  await r.boot()
  await r.advance(minutes(3))
  expect(r.received).toHaveLength(0)
})

test('没做成换给另一位：中枢重新排队时带计划，换上来的那位收到', async () => {
  const r = await rig({ aa: {}, bb: { wake: false } })
  flowTask(r.store, 't-1', { workspace: WS, deliverable: pinnedGeneral, role: 'bb' })
  write(r.store, now(r), roleClaimDraft('t-1', 'bb', 1, r.clock.now() + minutes(60)), 'bb')
  write(r.store, now(r), failDraft('t-1'), 'bb')
  const plan = planWake(
    { type: 'task.requeued' },
    'hub',
    { assignee: 'aa', trial_part: null, sourced: true },
    ROLE_AA,
  )
  const back = {
    type: 'task.requeued',
    task_id: 't-1',
    workspace: WS,
    payload: { reason: 'flow_backup', assignee: 'aa', wake_plan: plan },
  } as EventInput
  await put(r, back, 'hub')
  await r.idle()
  expect(r.received.map((x) => x.path)).toEqual(['/aa'])
})

test('接入点不让领的不通知；放开之后照常', async () => {
  let no = true
  const r = await rig(
    { aa: {} },
    { refuse: () => (no ? { code: 'not_claimable', message: '同时在做的满了' } : null) },
  )
  await put(r, sourced('t-1', 'hub', flowBasis()), 'hub')
  await r.advance(minutes(1))
  expect(r.received).toHaveLength(0)
  no = false
  await r.stop()
  await r.boot()
  expect(r.received).toHaveLength(1)
})

test('按来源开的任务：带来源、不带自动化来源，写入者是中枢，只读', () => {
  const p = sourced('t-1', 'hub', flowBasis()).payload as Record<string, unknown>
  expect(p).toMatchObject({
    basis: flowBasis(),
    readonly: true,
    mandate: { created_by: 'hub', origin: 'hub' },
    contract: { assignee: 'aa', owner: 'user', owner_sign_off: false },
  })
  expect(p).not.toHaveProperty('automation')
  expect(basisRules('flow').managed_by).toBe('run')
})
