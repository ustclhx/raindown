import { describe, expect, test } from 'bun:test'
import { fail, ok } from '@raindown/core'
import { createBotArchiveService } from '../src/bot-archive/service.ts'
import { BODY_MARK, demoBot, fakeBots, gate, unchanged, V2 } from './bot-archive-fixtures.ts'
import { collectingLogger, type LogLines } from './roles-e2e-fixtures.ts'

/** 中枢里的 bot 存档服务（add-bot-archive D5）：逐个做、同一个 bot 不重叠、停机收尾、日志不带内容。 */

function service(...ids: string[]) {
  const archive = fakeBots(...ids.map((id) => demoBot(id)))
  const logs: LogLines = []
  return {
    archive,
    logs,
    bots: createBotArchiveService({ archive, logger: collectingLogger(logs) }),
  }
}
const emptied = () => fail('failure', 'emptied', '清空了')

describe('逐个核对', () => {
  test('一个返回失败、一个抛出异常，其余照常；一次只做一个；日志只有标识、结果和个数', async () => {
    const { archive, logs, bots } = service('one', 'two', 'three', 'four')
    archive.behave.set('one', () => fail('failure', 'root_unavailable', `原文 ${BODY_MARK}`))
    archive.behave.set('two', () => {
      throw new Error(`原文 ${BODY_MARK}`)
    })
    archive.behave.set('three', async () => {
      await Bun.sleep(5)
      return ok({ id: 'three', commit: V2, changed: 2, added: 1, deleted: 0 })
    })
    archive.invalid = [{ id: 'broken', message: `原文 ${BODY_MARK}` }]
    await bots.syncAll()
    expect(archive.calls).toEqual(['list', 'sync:one', 'sync:two', 'sync:three', 'sync:four'])
    expect(archive.peak).toBe(1)
    expect(logs).toEqual([
      'warn bot 存档的登记文件有问题，没有核对 {"bot":"broken"}',
      'warn bot 存档没核对成功 {"bot":"one","reason":"root_unavailable"}',
      'warn bot 存档没核对成功 {"bot":"two","reason":"internal_error"}',
      'info bot 存档存了一版 {"bot":"three","changed":2,"added":1,"deleted":0}',
    ])
  })

  test('读不出登记：不抛出，记一条', async () => {
    const { archive, logs, bots } = service()
    archive.list = async () => {
      throw new Error(BODY_MARK)
    }
    await bots.syncAll()
    expect(logs).toEqual(['warn bot 存档读不出登记，这一轮没有核对 {"reason":"internal_error"}'])
  })
})

describe('同一个 bot 不重叠', () => {
  test('同时来的请求等同一轮的结果，做完后再来才另起一轮；上一轮没做完时整轮也不另起', async () => {
    const { archive, bots } = service('one')
    const g = gate()
    archive.behave.set('one', async () => {
      await g.passed
      return unchanged('one')
    })
    const all = [bots.syncAll(), bots.syncAll()]
    const single = [bots.sync('one'), bots.sync('one')]
    await Bun.sleep(5)
    g.open()
    await Promise.all(all)
    const [a, b] = await Promise.all(single)
    expect(a).toEqual(unchanged('one'))
    expect(b).toEqual(a as never)
    expect(archive.calls).toEqual(['list', 'sync:one'])
    await bots.sync('one')
    expect(archive.calls.filter((c) => c === 'sync:one')).toHaveLength(2)
  })

  test('确认清空时正好有一轮在做：那一轮因清空没存，再带着确认做一次；那一轮存成了就不重做', async () => {
    const { archive, bots } = service('one')
    const seen: boolean[] = []
    archive.behave.set('one', async ({ acceptEmpty }) => {
      seen.push(acceptEmpty)
      await Bun.sleep(5)
      return acceptEmpty ? unchanged('one') : emptied()
    })
    const plain = bots.sync('one')
    const confirmed = [
      bots.sync('one', { acceptEmpty: true }),
      bots.sync('one', { acceptEmpty: true }),
    ]
    expect(await plain).toMatchObject({ ok: false, error: { code: 'emptied' } })
    for (const r of await Promise.all(confirmed)) expect(r.ok).toBe(true)
    expect(seen).toEqual([false, true])
    expect(archive.peak).toBe(1)

    archive.behave.set('one', async () => {
      await Bun.sleep(5)
      return unchanged('one')
    })
    archive.calls.length = 0
    await Promise.all([bots.sync('one'), bots.sync('one', { acceptEmpty: true })])
    expect(archive.calls).toEqual(['sync:one'])
  })
})

test('停机：等正在做的那一轮结束，后面的 bot 不再开始，之后的请求说明中枢正在停止', async () => {
  const { archive, bots } = service('one', 'two')
  const g = gate()
  let finished = false
  archive.behave.set('one', async () => {
    await g.passed
    finished = true
    return unchanged('one')
  })
  const all = bots.syncAll()
  await Bun.sleep(5)
  let stopped = false
  const stop = bots.stop().then(() => {
    stopped = true
  })
  await Bun.sleep(20)
  expect([finished, stopped]).toEqual([false, false])
  g.open()
  await Promise.all([stop, all])
  expect(finished).toBe(true)
  expect(await bots.sync('two')).toMatchObject({
    ok: false,
    error: { kind: 'retryable', code: 'hub_busy' },
  })
  await bots.syncAll()
  expect(archive.calls).toEqual(['list', 'sync:one'])
})
