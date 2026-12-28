import { afterAll, expect, test } from 'bun:test'
import { createWakeService } from '../src/wake/service.ts'
import { cleanRoots } from './roles-fixtures.ts'
import { type Service, trace } from './wake-no-flows.ts'

const roots: string[] = []
afterAll(() => cleanRoots(roots))

/** 接上了工作流，只是一次都没有在跑。 */
const idle: Service = (o) =>
  createWakeService({
    ...o,
    flows: {
      running: () => [],
      waiting: () => {
        throw new Error('没有在跑的，不该来问')
      },
    },
  })

test('没有工作流在跑：同一串操作，接上工作流以前以后发的通知一条不差', async () => {
  let rings = 0
  let reminded = 0
  for (let seed = 1; seed <= 16; seed++) {
    const before = await trace(roots, seed, createWakeService)
    expect({ seed, log: await trace(roots, seed, idle) }).toEqual({ seed, log: before })
    rings += before.filter((x) => x.includes('/')).length
    reminded += before.filter((x) => x.includes('提醒')).length
  }
  expect(rings).toBeGreaterThan(100)
  expect(reminded).toBeGreaterThan(5)
}, 60_000)
