import { expect, test } from 'bun:test'
import { type ClaimView, ok, type Principal, type TaskView } from '@raindown/core'
import {
  type DeliveryHooks,
  joinDeliveryHooks,
  lateRefuse,
  type RoleCaller,
} from '../src/delivery/hooks.ts'

/** 四个接入点怎么装在一起（add-task-sharing-rules D8）。 */

const caller = {} as RoleCaller
const task = {} as TaskView
const claim = {} as ClaimView
const role = {} as Principal

const ask = async (h: DeliveryHooks) => [
  h.beforeTasks(caller, 0),
  h.refuse(task, role, 'claim', undefined),
  h.briefExtra(task, claim, 100),
  await h.prepareSettle(task),
]

test('一个都没装：四处都当没有', async () => {
  expect(await ask(joinDeliveryHooks())).toEqual([null, null, null, null])
})

test('装了几路：逐个问，第一个有结果的算，后面的不再问', async () => {
  const settle = () => ok([])
  const answers = {
    beforeTasks: ok({ turn_id: 'q-1', claim_id: 'c-1' }),
    refuse: { code: 'not_claimable', message: '同时在做的名额满了' },
    briefExtra: { flow: { round: 2 } },
  } as const
  const some: DeliveryHooks = {
    beforeTasks: () => answers.beforeTasks,
    refuse: () => answers.refuse,
    briefExtra: (_task, _claim, room) => (room === 100 ? answers.briefExtra : null),
    prepareSettle: async () => settle,
  }
  const never = () => {
    throw new Error('前面已经有结果，不该再问')
  }
  const last = {
    beforeTasks: never,
    refuse: never,
    briefExtra: never,
    prepareSettle: never,
  } as unknown as DeliveryHooks
  const got = await ask(joinDeliveryHooks(joinDeliveryHooks(), some, last))
  expect(got).toEqual([answers.beforeTasks, answers.refuse, answers.briefExtra, settle])
})

test('先用的那几处转手去问：没装上当没有；装上以后每一样都带到，到达的时刻也在', () => {
  const asked: unknown[][] = []
  let hooks: DeliveryHooks | undefined
  const refuse = lateRefuse(() => hooks)
  expect(refuse(task, role, 'report', 1234)).toBeNull()
  hooks = {
    ...joinDeliveryHooks(),
    refuse(...a) {
      asked.push(a)
      return { code: 'not_claimable', message: '不行' }
    },
  }
  expect(refuse(task, role, 'report', 1234)).toEqual({ code: 'not_claimable', message: '不行' })
  expect(asked).toEqual([[task, role, 'report', 1234]])
})
