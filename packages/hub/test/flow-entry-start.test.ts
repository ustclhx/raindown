import { expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import {
  editWorkspaceItem,
  fail,
  knowledgeSnapshots,
  ok,
  type Result,
  raindownPaths,
  readWorkspaceItemsSync,
} from '@raindown/core'
import { writeText } from '../../core/test/helpers.ts'
import { type FlowHub, flowBench, makeAndCheck } from './flow-hub-fixtures.ts'

/** 总入口开始一次运行：能不能开，在写入的同一段里问（add-playbook-flows F7）。 */

setDefaultTimeout(30_000)
const APP = 'ws/demo-app'
const page = makeAndCheck('aa', 'bb', { posts: { maker: ['aa'], checker: ['bb', 'cc'] } })
const fresh = flowBench([APP])

async function opened(o: Parameters<typeof fresh>[0] = {}) {
  const h = await fresh(o)
  await h.prepare(APP, page)
  const read = readWorkspaceItemsSync(h.home, APP)
  const text =
    read &&
    editWorkspaceItem(read.text, {
      ...{ section: 'playbooks', item: page.id },
      next: { entry: '2099-01-01T00:00:00+08:00' },
    })
  if (!read || !text) throw new Error('没有打开')
  writeText(join(raindownPaths(h.home).workspaces, read.name), text)
  return h
}
const go = (h: FlowHub, key: string, allow: (people: readonly string[]) => Result<null>) =>
  h.runtime.startRun({
    ...{ workspace: APP, page: page.id, ask: '做一份', key, allow },
    by: { kind: 'entry', role: 'entry-bot' },
  })
const refused: Result<null> = fail('failure', 'dispatch_limit', '到数了')

test('两份会话同时抢最后一次：只开成一次，另一次照核对的原因返回；原样重发不再问', async () => {
  const h = await opened()
  const last = () => (h.service.runs(APP, 50).length === 0 ? ok(null) : refused)
  const both = await Promise.all([go(h, 'k-1', last), go(h, 'k-2', last)])
  expect(both.filter((r) => r.ok)).toHaveLength(1)
  expect<unknown>(both.find((r) => !r.ok)).toEqual(refused)
  expect(h.service.runs(APP, 50)).toHaveLength(1)
  const won = both.findIndex((r) => r.ok)
  expect(await go(h, `k-${won + 1}`, () => refused)).toMatchObject({
    data: { created: false },
  })
})

test('读知识库时换了总入口或改了名单：不开，什么都没写；问的时候给出全部的人，连候补', async () => {
  let changed = false
  const h = await opened({
    knowledge: {
      ...knowledgeSnapshots('/'),
      take: async () => {
        const snap = await knowledgeSnapshots(raindownPaths(h.home).brain).take()
        changed = true
        return snap
      },
    },
  })
  changed = false
  const seq = h.store.seq()
  const asked: (readonly string[])[] = []
  const r = await go(h, 'k-1', (people) => {
    asked.push(people)
    return changed ? refused : ok(null)
  })
  expect<unknown>(r).toEqual(refused)
  expect(asked).toEqual([['aa', 'bb', 'cc']])
  expect(h.store.seq()).toBe(seq)
})
