import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROGRESS_VIEW_MAX,
  type ProgressItem,
  type ReadProgress,
  readProgress,
} from '@raindown/core'
import { entry, page, fakePlatform as realPlatform } from '../../core/test/bot-progress-helpers.ts'
import { createBotProgressService, progressSources } from '../src/bot-progress/service.ts'
import { gate } from './bot-archive-fixtures.ts'
import {
  at,
  closedItem,
  DAY,
  fakePlatform,
  item,
  MINUTE,
  PLATFORM,
  progressConfig,
  readFailed,
  readOk,
  snapshot,
  source,
  T0,
} from './bot-progress-fixtures.ts'
import { collectingLogger, type LogLines } from './roles-e2e-fixtures.ts'

/** 中枢里的平台进度服务（add-platform-progress D2–D5）：一轮怎么读、怎么存、给本人看成什么样。 */

const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

function world(...ids: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-progress-'))
  roots.push(dir)
  const statePath = join(dir, 'state', 'bot-progress.json')
  const platform = fakePlatform(...ids.map((id) => source(id)))
  const logs: LogLines = []
  const clock = { now: T0 }
  const tasks = new Set<string>()
  const start = (read: ReadProgress = platform.read) =>
    createBotProgressService({
      sources: platform.sources,
      read,
      statePath,
      linkable: (id) => tasks.has(id),
      now: () => clock.now,
      logger: collectingLogger(logs),
    })
  const progress = start()
  return {
    dir,
    statePath,
    platform,
    logs,
    clock,
    tasks,
    progress,
    restart: start,
    /** 直接收一份：给只看结果的用例用。 */
    apply: (id: string, open: ProgressItem[], closed: ProgressItem[] = [], from?: string) =>
      progress.applyProgress({ id, name: `名称 ${id}` }, snapshot(open, closed, from)),
    ids: async () => (await progress.view()).items.map((i) => i.id),
  }
}

/** 等到这几份真的开始读：一轮先从磁盘读状态文件，固定等几毫秒在忙的机器上不够。 */
async function started(w: ReturnType<typeof world>, count: number) {
  const end = Date.now() + 10_000
  while (w.platform.calls.length < count && Date.now() < end) await Bun.sleep(1)
  expect(w.platform.calls).toHaveLength(count)
}

describe('读一轮', () => {
  test('最多同时读 3 个；上一轮没完不叠加，做完才另起', async () => {
    const w = world('a', 'b', 'c', 'd', 'e')
    const g = gate()
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      w.platform.behave.set(id, async () => {
        await g.passed
        return readOk([item(id)])
      })
    }
    const rounds = [w.progress.readAll(), w.progress.readAll()]
    await started(w, 3)
    await Bun.sleep(10)
    expect(w.platform.calls).toEqual(['a', 'b', 'c'])
    g.open()
    await Promise.all(rounds)
    expect([w.platform.peak, w.platform.calls.length]).toEqual([3, 5])
    expect((await w.ids()).sort()).toEqual(['a', 'b', 'c', 'd', 'e'])
    await w.progress.readAll()
    expect(w.platform.calls).toHaveLength(10)
  })

  test('一个没读成、一个抛出异常，不影响别的；日志只有标识和原因，同一个原因只记一次', async () => {
    const w = world('a', 'b', 'c')
    w.platform.behave.set('a', () => readFailed('status_unknown'))
    w.platform.behave.set('b', () => {
      throw new Error('原文标记')
    })
    w.platform.behave.set('c', () => readOk([item('c1')]))
    await w.progress.readAll()
    await w.progress.readAll()
    const view = await w.progress.view()
    expect(view.items.map((i) => i.id)).toEqual(['c1'])
    expect(view.bots.map((b) => [b.id, b.problem?.reason ?? null, b.last_success_at])).toEqual([
      ['a', 'status_unknown', null],
      ['b', null, null],
      ['c', null, at(T0)],
    ])
    expect(w.logs.filter((l) => l.includes('"a"'))).toEqual([
      'warn bot 的平台进度没读成 {"bot":"a","reason":"status_unknown"}',
    ])
    expect(w.logs.join()).not.toContain('原文标记')
  })

  test('读不到时保留上一份，写明最后读成的时间和从何时起；恢复后自动补上', async () => {
    const w = world('a')
    w.platform.behave.set('a', () => readOk([item('a1')]))
    await w.progress.readAll()
    w.platform.behave.set('a', () => readFailed('timeout'))
    for (const n of [1, 2]) {
      w.clock.now = T0 + n * MINUTE
      await w.progress.readAll()
    }
    const failing = await w.progress.view()
    expect(failing.items.map((i) => i.id)).toEqual(['a1'])
    expect(failing.bots[0]).toEqual({
      id: 'a',
      name: '名称 a',
      platform: PLATFORM,
      last_success_at: at(T0),
      problem: { reason: 'timeout', command: 'open' },
      failing_since: at(T0 + MINUTE),
    })
    w.platform.behave.set('a', () => readOk([item('a1'), item('a2')]))
    await w.progress.readAll()
    const back = await w.progress.view()
    expect([back.items.length, back.bots[0]?.problem]).toEqual([2, null])
  })

  test('读的时候登记改了、移除了或写坏了：这一份不收，也不记没读成', async () => {
    for (const change of ['edit', 'remove', 'break'] as const) {
      for (const reading of [readOk([item('late')]), readFailed()]) {
        const w = world('a')
        w.platform.behave.set('a', () => {
          if (change === 'edit') w.platform.bots = [source('a', { config: progressConfig('b') })]
          else w.platform.bots = []
          if (change === 'break') w.platform.broken.add('a')
          return reading
        })
        await w.progress.readAll()
        const { bots, items } = await w.progress.view()
        expect([change, items, bots.map((b) => b.problem)]).toEqual([
          change,
          [],
          change === 'edit' ? [null] : [],
        ])
      }
    }
  })

  test('只改了名称：照收，显示新名称', async () => {
    const w = world('a')
    w.platform.behave.set('a', () => {
      w.platform.bots = [source('a', { name: '新名称' })]
      return readOk([item('a1')])
    })
    await w.progress.readAll()
    expect((await w.progress.view()).items[0]?.bots).toEqual([{ id: 'a', name: '新名称' }])
  })

  test('移除的 bot 不再显示，下一轮从状态文件里清掉；登记写坏的留着上一份并写明', async () => {
    const w = world('a', 'b')
    for (const id of ['a', 'b']) w.platform.behave.set(id, () => readOk([item(`${id}1`)]))
    await w.progress.readAll()
    w.platform.bots = []
    w.platform.broken.add('b')
    expect(await w.ids()).toEqual(['b1'])
    await w.progress.readAll()
    const view = await w.progress.view()
    expect(view.items.map((i) => i.id)).toEqual(['b1'])
    expect(view.bots).toMatchObject([
      { id: 'b', problem: { reason: 'registration_invalid' }, last_success_at: at(T0) },
    ])
    expect(Object.keys(JSON.parse(readFileSync(w.statePath, 'utf8')).bots)).toEqual(['b'])
  })

  test('停机：在途的读取收到中止，没轮到的不再开始，中止的那一份不记没读成；之后不再开始', async () => {
    const w = world('a', 'b', 'c', 'd')
    let aborted = 0
    for (const id of ['a', 'b', 'c', 'd']) {
      w.platform.behave.set(id, async (signal) => {
        await new Promise((r) => signal?.addEventListener('abort', r))
        aborted++
        return readFailed('stopped')
      })
    }
    const round = w.progress.readAll()
    await started(w, 3)
    await w.progress.stop()
    await round
    await w.progress.readAll()
    expect([aborted, w.platform.calls]).toEqual([3, ['a', 'b', 'c']])
    expect((await w.progress.view()).bots.map((b) => b.problem)).toEqual([null, null, null, null])
  })
})

describe('经真的读取', () => {
  test('翻页漏掉、最近变化里还列着没关的，不算缺席；两边都没有的，连续两轮才移除', async () => {
    const w = world()
    const p = realPlatform(w.dir)
    w.platform.bots = [source('a', { config: p.config() })]
    const progress = w.restart(readProgress)
    const ids = async () => {
      await progress.readAll()
      const { items, bots } = await progress.view()
      expect(bots[0]?.problem).toBeNull()
      return items.map((i) => i.id).sort()
    }
    const asking = entry('asking', { status: 'needs_you' })
    p.gives('open', page([asking, entry('gone'), entry('stays')]))
    expect(await ids()).toEqual(['asking', 'gone', 'stays'])
    p.gives('open', page([entry('stays')]))
    p.gives('recent', page([asking]))
    expect(await ids()).toEqual(['asking', 'gone', 'stays'])
    expect(await ids()).toEqual(['asking', 'stays'])
    expect(await ids()).toEqual(['asking', 'stays'])
    // 最近变化里也不再列它：从这时起才开始数。
    p.gives('recent', page([]))
    expect(await ids()).toEqual(['asking', 'stays'])
    expect(await ids()).toEqual(['stays'])
  })
})

describe('登记写坏了', () => {
  const invalid = { reason: 'registration_invalid' }

  test('第一次就写坏：当场报登记有问题、还没有读到过；满半小时进日报；改好后照常读', async () => {
    const w = world()
    w.platform.brokenProgress = ['a']
    const first = { id: 'a', name: 'a', platform: null, last_success_at: null, problem: invalid }
    expect((await w.progress.view()).bots).toEqual([{ ...first, failing_since: null } as never])
    await w.progress.readAll()
    w.clock.now = T0 + 30 * MINUTE
    await w.progress.readAll()
    expect((await w.progress.view()).bots).toEqual([{ ...first, failing_since: at(T0) } as never])
    const day = { from: T0, to: T0 + DAY, now: w.clock.now }
    expect(await w.progress.alerts(day)).toMatchObject([{ bot: 'a', since: at(T0), until: null }])
    // 重启后还记得从何时起。
    expect((await w.restart().view()).bots[0]?.failing_since).toBe(at(T0))

    w.platform.brokenProgress = []
    w.platform.bots = [source('a')]
    w.platform.behave.set('a', () => readOk([item('a1')]))
    await w.progress.readAll()
    const back = await w.progress.view()
    expect(back.items.map((i) => i.id)).toEqual(['a1'])
    expect(back.bots).toMatchObject([
      { name: '名称 a', platform: PLATFORM, problem: null, failing_since: null },
    ])
  })

  test('重启后写坏：状态文件还在就留着上一份，丢了就报还没有读到过', async () => {
    const w = world('a')
    await w.apply('a', [item('a1')])
    w.platform.bots = []
    w.platform.brokenProgress = ['a']
    const kept = await w.restart().view()
    expect(kept.items.map((i) => i.id)).toEqual(['a1'])
    expect(kept.bots).toMatchObject([
      { name: '名称 a', platform: PLATFORM, last_success_at: at(T0), problem: invalid },
    ])
    rmSync(w.statePath)
    const lost = w.restart()
    await lost.readAll()
    expect(await lost.view()).toMatchObject({
      items: [],
      bots: [{ id: 'a', last_success_at: null, problem: invalid, failing_since: at(T0) }],
    })
  })

  test('整个登记目录读不了：写明读不了，不凭空多出 bot；手里有的留着，恢复后照常', async () => {
    const w = world()
    w.platform.unreadable = true
    await w.progress.readAll()
    expect(await w.progress.view()).toMatchObject({ bots: [], registrations_unreadable: true })
    await w.apply('a', [item('a1')])
    await w.progress.readAll()
    const kept = await w.progress.view()
    expect([kept.items.length, kept.bots[0]?.problem as unknown]).toEqual([1, invalid])
    w.platform.unreadable = false
    w.platform.bots = [source('a')]
    await w.progress.readAll()
    const back = await w.progress.view()
    expect([back.registrations_unreadable, back.bots[0]?.problem]).toEqual([false, null])
  })

  test('照真的登记目录：写了 progress 的才算，YAML 写坏也认得出；只存档的不算；目录读不了单独写明', () => {
    const w = world()
    const dir = join(w.dir, 'config', 'bots')
    mkdirSync(dir, { recursive: true })
    const write = (id: string, text: string) => writeFileSync(join(dir, `${id}.yaml`), text)
    write('empty', 'id: empty\nname: 示例\nprogress: {}\n')
    write('yaml', 'id: yaml\nname: 示例\nprogress:\n  open: [没写完\n')
    write('both', 'id: both\nname: 示例\nroot: /tmp/raindown-demo\nprogress: {}\n')
    write('archive', 'id: archive\nname: 示例\nroot: 相对路径\n')
    write('nested', 'id: nested\nname: 示例\nother:\n  progress: 1\n')
    const seen = progressSources(w.dir)
    expect([seen.bots, seen.brokenProgress, seen.unreadable]).toEqual([
      [],
      ['both', 'empty', 'yaml'],
      false,
    ])
    expect(seen.broken('archive')).toBe(true)
    rmSync(dir, { recursive: true })
    writeFileSync(dir, '占住')
    const blocked = progressSources(w.dir)
    expect([blocked.bots, blocked.brokenProgress, blocked.unreadable]).toEqual([[], [], true])
  })
})

describe('状态文件', () => {
  test('重启后接着用上一份；先写临时文件再改名，不留下临时文件，只有本人能读', async () => {
    const w = world('a')
    await w.apply('a', [item('a1')])
    const again = await w.restart().view()
    expect(again.items.map((i) => i.id)).toEqual(['a1'])
    expect(readdirSync(join(w.dir, 'state'))).toEqual(['bot-progress.json'])
    expect(statSync(w.statePath).mode & 0o777).toBe(0o600)
  })

  test('坏了或丢了：当作没有，下一轮重建', async () => {
    const w = world('a')
    w.platform.behave.set('a', () => readOk([item('a1')]))
    await w.progress.readAll()
    for (const text of ['{"version":1,"bots":{"a":', '{"version":2,"bots":{}}', '[]', null]) {
      if (text === null) rmSync(w.statePath)
      else writeFileSync(w.statePath, text)
      const next = w.restart()
      const before = await next.view()
      expect([before.items, before.bots[0]?.last_success_at]).toEqual([[], null])
      await next.readAll()
      expect((await next.view()).items).toHaveLength(1)
      expect(JSON.parse(readFileSync(w.statePath, 'utf8')).bots.a.items).toHaveLength(1)
    }
  })

  test('写不进去：照常显示，记一条日志', async () => {
    const w = world('a')
    writeFileSync(join(w.dir, 'state'), '占住')
    await w.apply('a', [item('a1')])
    expect(await w.ids()).toEqual(['a1'])
    expect(w.logs.map((l) => l.trim())).toEqual(['warn 平台进度没能写进状态文件，这次只留在内存里'])
  })
})

describe('去重与关联', () => {
  test('恰好对应一张存在的任务才关联：不存在的不算，出现两张不关联', async () => {
    const w = world('a')
    w.tasks.add('task-1').add('task-2')
    await w.apply('a', [
      item('one', { task_ids: ['task-1', 'gone'] }),
      item('two', { task_ids: ['task-1', 'task-2'] }),
      item('none', { task_ids: ['gone'] }),
    ])
    const links = Object.fromEntries((await w.progress.view()).items.map((i) => [i.id, i.task_id]))
    expect(links).toEqual({ one: 'task-1', two: null, none: null })
    const ofTask = await w.progress.view({ task: 'task-1' })
    expect(ofTask.items.map((i) => i.id)).toEqual(['one'])
  })

  test('两个 bot 读到同一平台的同一编号只出一条，用较新的那份，写明两个 bot；别的平台同号不合并', async () => {
    const w = world('a', 'b', 'c')
    w.platform.bots = [
      source('a'),
      source('b'),
      source('c', { config: progressConfig('c', '另一个平台') }),
    ]
    await w.apply('a', [item('x', { title: '旧的' })])
    await w.apply('b', [], [closedItem('x', { title: '新的', updated_at: at(T0) })])
    await w.apply('c', [item('x', { title: '别处的' })], [], '另一个平台')
    const { items } = await w.progress.view()
    expect(items.map((i) => [i.platform, i.title, i.state, i.bots.map((b) => b.id)])).toEqual([
      ['另一个平台', '别处的', 'doing', ['c']],
      [PLATFORM, '新的', 'done', ['b', 'a']],
    ])
  })
})

describe('给本人看的一份', () => {
  test('没有登记平台进度：都是空的', async () => {
    expect(await world().progress.view()).toEqual({
      bots: [],
      registrations_unreadable: false,
      items: [],
      not_shown: { needs_owner: 0, open: 0, closed: 0 },
    })
  })

  test('等本人的在前，其次是没关的，最后是关了的；关了 7 天的不再显示，哪怕平台没再读成', async () => {
    const w = world('a')
    await w.apply(
      'a',
      [item('old'), item('new', { updated_at: at(T0) }), item('ask', { state: 'needs_owner' })],
      [closedItem('done', { updated_at: at(T0) })],
    )
    expect(await w.ids()).toEqual(['ask', 'new', 'old', 'done'])
    w.clock.now = T0 + 7 * DAY
    expect(await w.ids()).toEqual(['ask', 'new', 'old'])
  })

  test('超过 300 条：等本人的优先，关了的最先不显示，写明各少了多少；任务页要的不受影响', async () => {
    const w = world('a')
    w.tasks.add('task-1')
    const many = (n: number, name: string, over: Partial<ProgressItem>) =>
      Array.from({ length: n }, (_, i) => item(`${name}${i}`, over))
    await w.apply(
      'a',
      [
        ...many(310, 'doing', { updated_at: at(T0) }),
        item('linked', { task_ids: ['task-1'], updated_at: at(T0 - DAY) }),
        item('ask', { state: 'needs_owner', updated_at: at(T0 - DAY) }),
      ],
      many(500, 'done', { state: 'done' }),
    )
    const view = await w.progress.view()
    expect([view.items.length, view.items[0]?.id]).toEqual([PROGRESS_VIEW_MAX, 'ask'])
    expect(view.not_shown).toEqual({ needs_owner: 0, open: 12, closed: 500 })
    const ofTask = await w.progress.view({ task: 'task-1' })
    expect([ofTask.items.map((i) => i.id), ofTask.not_shown.open]).toEqual([['linked'], 0])
  })
})

describe('日报用的', () => {
  const day = { from: T0, to: T0 + DAY }

  test('连续半小时才算；同一次故障的 key 不变', async () => {
    const w = world('a', 'b')
    w.platform.behave.set('a', () => readFailed('timeout'))
    await w.progress.readAll()
    const early = T0 + 30 * MINUTE - 1
    expect(await w.progress.alerts({ ...day, now: early })).toEqual([])
    const [first] = await w.progress.alerts({ ...day, now: T0 + 30 * MINUTE })
    expect(first).toEqual({
      key: `a:progress:${at(T0)}`,
      bot: 'a',
      name: '名称 a',
      platform: PLATFORM,
      since: at(T0),
      until: null,
      last_success_at: null,
    })
    w.clock.now = T0 + DAY
    await w.progress.readAll()
    const next = { from: T0 + DAY, to: T0 + 2 * DAY, now: T0 + 2 * DAY }
    expect((await w.progress.alerts(next))[0]?.key).toBe(first?.key as string)
  })

  test('写日报前已经恢复的也有，写明起止；别的日子没有', async () => {
    const w = world('a')
    w.platform.behave.set('a', () => readFailed('timeout'))
    await w.progress.readAll()
    w.platform.behave.delete('a')
    w.clock.now = T0 + 60 * MINUTE
    await w.progress.readAll()
    expect(await w.progress.alerts({ ...day, now: T0 + DAY })).toMatchObject([
      { since: at(T0), until: at(T0 + 60 * MINUTE), last_success_at: at(T0 + 60 * MINUTE) },
    ])
    const next = { from: T0 + DAY, to: T0 + 2 * DAY, now: T0 + 2 * DAY }
    expect(await w.progress.alerts(next)).toEqual([])
  })
})
