import { expect, test } from 'bun:test'
import type { Principal } from '@raindown/core'
import type { RoleCaller } from '../src/delivery/hooks.ts'
import {
  CONTRACT_RUNS,
  type ContractRun,
  flowServiceContract,
  sentencesOf,
} from './flow-contract.ts'
import { createFlowFake, FLOW_FAKE } from './flow-fake.ts'

/** 假实现过同一组约定测试（add-flows 1.5）；真服务做好后在它自己的测试里再过一遍。 */

const caller = (id: string): RoleCaller =>
  ({
    kind: 'role',
    actor: `role:${id}`,
    principal: { id } as Principal,
    credential: { id: 'tok_000000000001', delegate: false },
  }) as unknown as RoleCaller

flowServiceContract('假实现', async () => {
  const fake = createFlowFake()
  return {
    service: fake.service,
    empty: FLOW_FAKE.empty,
    workspace: FLOW_FAKE.workspace,
    full: FLOW_FAKE.full,
    flow: FLOW_FAKE.flows.ready,
    broken: FLOW_FAKE.flows.broken,
    stale: FLOW_FAKE.flows.stale,
    runs: FLOW_FAKE.runs,
    caller,
    askExternal: () => {
      fake.askExternal(FLOW_FAKE.runs.running, 'draft', 2)
      return { step: 'draft', seat: 2 }
    },
    touch: (run: ContractRun) => fake.touch(FLOW_FAKE.runs[run]),
    rename: fake.setName,
    opinion: () => fake.opinionOf(FLOW_FAKE.runs.round2, 'merge', 1),
    claimOf: (run: ContractRun) => fake.claimOf(FLOW_FAKE.runs[run], 'merge', 1),
  }
})

test('页面那一块要的状态一样不缺，运行编号各不相同', () => {
  expect(Object.keys(FLOW_FAKE.runs)).toEqual([...CONTRACT_RUNS])
  const ids = [...Object.values(FLOW_FAKE.runs), ...Object.values(FLOW_FAKE.states)]
  expect(new Set(ids).size).toBe(ids.length)
})

test('当场填模型：没填时写在那个人旁边，填了一样的写谁和谁相同，填好就没有问题', async () => {
  const fake = createFlowFake()
  const { workspace, flows, people } = FLOW_FAKE
  const problems = async () => {
    const r = await fake.service.get(workspace, flows.stale)
    return r.ok ? r.data.problems.map((p) => [p.code, p.who]) : r.error.code
  }
  expect(await problems()).toEqual([['model_missing', [people.no_model]]])
  fake.setModel(people.no_model, ' MODEL-A ')
  expect(await problems()).toEqual([['model_same', ['aa', people.no_model]]])
  fake.setModel(people.no_model, 'model-e')
  expect(await problems()).toEqual([])
})

test('选了总入口：写明它能派活，换一个', async () => {
  const { service } = createFlowFake()
  const r = await service.people(FLOW_FAKE.workspace)
  const entry = r.ok ? r.data.people.find((p) => p.id === FLOW_FAKE.people.dispatches) : null
  expect(entry?.blocked).toContain('能派活')
})

test('句子里的名字跟着此刻的角色走：改名用新名，重名带标识，删掉的写标识', async () => {
  const fake = createFlowFake()
  const said = () => {
    const r = fake.service.run(FLOW_FAKE.runs.not_enough)
    return r.ok ? sentencesOf(r.data).join('\n') : r.error.code
  }
  expect(said()).toContain('示例乙 报失败')
  fake.setName('bb', '示例改名')
  expect(said()).toContain('示例改名 报失败')
  fake.setName('bb', '示例丙')
  expect(said()).toContain('示例丙（bb） 报失败')
  expect(said()).toContain('示例丙（cc） 报失败')
  fake.setName('bb', null)
  expect(said()).toContain('bb 报失败')
  expect(said()).toContain('示例丙 报失败')
})
