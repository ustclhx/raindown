import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  askData,
  asked,
  BB,
  entry,
  MINUTE,
  record,
  says,
  signOffWorld,
  type World,
  withProbe,
} from './platform-signoff-fixtures.ts'
import { type ProbeTarget, startTarget } from './probe-target.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * 从平台读本人的签收，不漏也不重（add-platform-signoff D5）：真实的中枢、账本和登记，假的平台程序。
 */

setDefaultTimeout(60_000)
const roots: string[] = []
const worlds: World[] = []
const targets: ProbeTarget[] = []
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.stop()
  for (const t of targets.splice(0)) await t.close()
  cleanRoots(roots)
})
async function world(o: Parameters<typeof signOffWorld>[1] & { off?: boolean } = {}) {
  const w = await signOffWorld(roots, o)
  worlds.push(w)
  await w.start()
  await w.register()
  if (!o.off) await w.enable()
  return w
}
describe('读取不漏也不重', () => {
  test('找到题之后平台读不到，其间本人答了、事项也关闭不见了：恢复后仍签收', async () => {
    const w = await world()
    const t = await w.submitted()
    asked(w, t)
    await w.round()
    for (const name of ['open', 'recent', 'show-i-1-e-1']) w.platform.missing(name)
    await w.round()
    const down = await w.signOff(t.id)
    expect(down).toMatchObject({ state: 'asked', problem: 'command_failed' })
    w.lists()
    w.platform.gives('recent', { result: { items: [], nextCursor: null } })
    w.records(
      'i-1',
      [record('e-1', t.at(1), askData(t.prompt))],
      [says('e-2', t.at(2), 'e-1', '通过')],
    )
    await w.round()
    expect(await w.status(t.id)).toBe('done')
  })

  test('提问和答复之间隔着 500 条：分几轮读完，不从头重读', async () => {
    const w = await world()
    const t = await w.submitted()
    w.lists(entry('i-1', { updatedAt: t.at(9), description: t.id }))
    const pages = Array.from({ length: 25 }, (_, p) =>
      Array.from({ length: 20 }, (_, i) => record(`m-${p * 20 + i}`, t.at(2), {})),
    )
    w.records('i-1', [record('e-1', t.at(1), askData(t.prompt))], ...pages, [
      says('e-2', t.at(3), 'e-1', '通过'),
    ])
    await w.round()
    // 每轮最多 20 条命令。
    expect(w.reads()).toHaveLength(20)
    expect(await w.status(t.id)).toBe('verifying')
    await w.round()
    expect(await w.status(t.id)).toBe('done')
    expect(new Set(w.reads()).size).toBe(w.reads().length)
  })

  test('取证先没通过，后来再查通过：没通过时写明，通过后签收，平台上不用再答', async () => {
    let code = 500
    const target = await startTarget((_q, res) => {
      res.statusCode = code
      res.end('ok')
    })
    targets.push(target)
    const w = await world({ prepare: withProbe(target.url()) })
    const t = await w.submitted({ deliverable: 'probed' })
    await w.evidence().idle()
    expect((await w.show(t.id)).delivery.evidence.state).toBe('fail')
    asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
    await w.round()
    expect(await w.signOff(t.id)).toMatchObject({ state: 'evidence_failed', problem: null })
    expect(await w.status(t.id)).toBe('verifying')
    code = 200
    expect((await w.user(`/v1/tasks/${t.id}/evidence`, {})).status).toBe(200)
    await w.round()
    expect(await w.status(t.id)).toBe('done')
  })

  test('中枢重启：从记着的地方接着读', async () => {
    const w = await world()
    const t = await w.submitted()
    asked(w, t)
    await w.round()
    await w.stop()
    const before = w.reads().length
    // 停着的时候答了，事项也不在列表里了。
    w.records(
      'i-1',
      [record('e-1', t.at(1), askData(t.prompt))],
      [says('e-2', t.at(2), 'e-1', '通过')],
    )
    w.lists()
    await w.start()
    expect(await w.status(t.id)).toBe('done')
    expect(w.reads().slice(before)).toEqual(['show-i-1-e-1', 'show-i-1-e-2'])
  })

  test('进度文件丢了、坏了：从头找回来，照样签收，不漏', async () => {
    const w = await world()
    for (const spoil of [
      () => rmSync(w.statePath),
      () => writeFileSync(w.statePath, '{"version":1,"bots":{"demo-bot"'),
      () => writeFileSync(w.statePath, '{"version":1,"bots":{"demo-bot":{"enabled":3}}}'),
    ]) {
      const t = await w.submitted()
      asked(w, t)
      await w.round()
      expect(existsSync(w.statePath)).toBe(true)
      await w.stop()
      spoil()
      asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
      await w.start()
      expect(await w.status(t.id)).toBe('done')
    }
  })

  test('写了账本、没来得及存进度就退出：再读到同一条答复，账本不变', async () => {
    const w = await world()
    const t = await w.submitted()
    asked(w, t)
    await w.round()
    const kept = readFileSync(w.statePath, 'utf8')
    w.records(
      'i-1',
      [record('e-1', t.at(1), askData(t.prompt))],
      [says('e-2', t.at(2), 'e-1', '通过')],
    )
    await w.round()
    const events = await w.events(t.id)
    expect(events.at(-1)?.type).toBe('task.accepted')
    await w.stop()
    writeFileSync(w.statePath, kept)
    await w.start()
    await w.round()
    expect(await w.events(t.id)).toEqual(events)
    expect(w.state()).toEqual({ version: 1, bots: {} })
  })

  test('一个事项一直读不成：别的照样签收，写明原因；平台进度照常显示', async () => {
    const w = await world()
    const stuck = await w.submitted({ goal: '第一件' })
    const t = await w.submitted()
    w.lists(
      entry('i-bad', { updatedAt: stuck.at(3), description: stuck.id }),
      entry('i-1', { updatedAt: t.at(3), description: t.id }),
    )
    w.records('i-1', [
      record('e-1', t.at(1), askData(t.prompt)),
      says('e-2', t.at(2), 'e-1', '通过'),
    ])
    await w.round()
    expect(await w.status(t.id)).toBe('done')
    for (let i = 0; i < 2; i++) await w.round()
    expect(await w.signOff(stuck.id)).toMatchObject({ state: 'looking', problem: 'command_failed' })
    const { bots, items } = (await w.user('/v1/bot-progress')).body.data
    expect(bots[0].problem).toBeNull()
    expect(items.map((i: { id: string }) => i.id).sort()).toEqual(['i-1', 'i-bad'])
    // 好了以后补上。
    w.records('i-bad', [
      record('e-1', stuck.at(1), askData(stuck.prompt)),
      says('e-2', stuck.at(2), 'e-1', '通过'),
    ])
    await w.round()
    expect(await w.status(stuck.id)).toBe('done')
  })
})

describe('什么时候不读', () => {
  test('一个都没启用：不多运行命令、不多写文件、不多读账本', async () => {
    const w = await world({ off: true })
    await w.submitted()
    w.lists(entry('i-1', { updatedAt: new Date(w.clock.now()).toISOString() }))
    await w.round()
    expect(w.reads()).toEqual([])
    expect(existsSync(w.statePath)).toBe(false)
  })

  test('登记一变立刻停：找到的题不再读，回执也不再带题面；角色对应两个 bot 时都停', async () => {
    const w = await world()
    await w.register('demo-two', ['bb'])
    await w.enable('demo-two')
    const t = await w.submitted()
    const other = await w.submitted({}, BB)
    expect(other.receipt).toHaveProperty('ask_owner')
    asked(w, t)
    await w.round()
    expect((await w.signOff(t.id)).state).toBe('asked')
    await w.good(w.user('/v1/bots/demo-bot', { roles: ['aa', 'cc'] }))
    asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
    const reads = w.reads().length
    expect(await w.signOff(t.id)).toBeUndefined()
    await w.round()
    expect(await w.status(t.id)).toBe('verifying')
    expect(w.reads().slice(reads).length).toBeLessThanOrEqual(2)
    expect(w.state().bots).not.toHaveProperty('demo-bot')
    expect((await w.submitted()).receipt).not.toHaveProperty('ask_owner')
    expect(await w.signOff(other.id)).not.toBeUndefined()
  })

  test('每分钟自己读一轮，不用谁来叫', async () => {
    const w = await world()
    const t = await w.submitted()
    asked(w, t, says('e-2', t.at(2), 'e-1', '通过'))
    await w.clock.advance(MINUTE)
    for (let i = 0; i < 1000 && (await w.status(t.id)) !== 'done'; i++) await Bun.sleep(10)
    expect(await w.status(t.id)).toBe('done')
  })
})
