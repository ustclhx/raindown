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
    archive.invalid = [
      { id: 'broken', message: `原文 ${BODY_MARK}` },
      { id: BODY_MARK, message: 'x' },
    ]
    await bots.syncAll()
    expect(archive.calls).toEqual(['list', 'sync:one', 'sync:two', 'sync:three', 'sync:four'])
    expect(archive.peak).toBe(1)
    expect(logs).toEqual([
      'warn bot 存档的登记文件有问题，没有核对 {"bot":"broken"}',
      'warn 有登记文件的名字不合规，没有核对 {"count":1}',
      'warn bot 存档没核对成功 {"bot":"one","reason":"root_unavailable"}',
      'warn bot 存档没核对成功 {"bot":"two","reason":"internal_error"}',
      'info bot 存档存了一版 {"bot":"three","changed":2,"added":1,"deleted":0}',
    ])
  })

  test('只看平台进度的不核对，也不记成没核对成功', async () => {
    const { archive, logs, bots } = service('one', 'two')
    const { root: _, ...only } = demoBot('one')
    archive.bots.set('one', only)
    await bots.syncAll()
    expect([archive.calls, logs]).toEqual([['list', 'sync:two'], []])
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

test('试读清单不用排队；停机等它读完，停了就不再接', async () => {
  const { archive, bots } = service('one')
  const [syncing, reading] = [gate(), gate()]
  archive.behave.set('one', async () => {
    await syncing.passed
    return unchanged('one')
  })
  const running = bots.sync('one')
  await Bun.sleep(5)
  expect((await bots.tryLists([])).ok).toBe(true)
  archive.tryLists = async () => {
    await reading.passed
    return ok([])
  }
  const trying = bots.tryLists([])
  let stopped = false
  const stop = bots.stop().then(() => {
    stopped = true
  })
  syncing.open()
  await running
  await Bun.sleep(20)
  expect(stopped).toBe(false)
  reading.open()
  expect((await trying).ok).toBe(true)
  await stop
  expect(await bots.tryLists([])).toMatchObject({ ok: false, error: { code: 'hub_busy' } })
})

describe('所有核对排一队', () => {
  test('手动核对别的 bot、定时的一轮同时来：一次只做一个，都做完；排着队的同一个 bot 共用结果', async () => {
    const { archive, bots } = service('one', 'two', 'three')
    for (const id of ['one', 'two', 'three']) {
      archive.behave.set(id, async () => {
        await Bun.sleep(5)
        return unchanged(id)
      })
    }
    const queued = [bots.sync('one'), bots.sync('two'), bots.sync('two'), bots.syncAll()]
    await Promise.all(queued)
    expect(archive.peak).toBe(1)
    expect(archive.calls.filter((c) => c === 'sync:two').length).toBeLessThanOrEqual(2)
    expect(archive.calls.slice(0, 1)).toEqual(['list'])
    expect(archive.calls).toContain('sync:three')
  })

  test('停机时排着队还没开始的跳过', async () => {
    const { archive, bots } = service('one', 'two')
    const g = gate()
    archive.behave.set('one', async () => {
      await g.passed
      return unchanged('one')
    })
    const running = bots.sync('one')
    const waiting = bots.sync('two')
    await Bun.sleep(5)
    const stop = bots.stop()
    g.open()
    await stop
    expect((await running).ok).toBe(true)
    expect(await waiting).toMatchObject({ ok: false, error: { code: 'hub_busy' } })
    expect(archive.calls).toEqual(['sync:one'])
  })
})

describe('退回和登记改动也排这一队', () => {
  const what = { commit: V2, base: 'base', files: [{ path: 'MEMORY.md' }] }

  test('等前面的核对做完再动，按先后；先看不用等；日志只有标识、个数和结果', async () => {
    const { archive, logs, bots } = service('one', 'two')
    const g = gate()
    archive.behave.set('one', async () => {
      await g.passed
      return unchanged('one')
    })
    const doing = [
      bots.sync('one'),
      bots.edit('one', { name: 'x' }),
      bots.restore('one', what),
      bots.add(demoBot('three')),
      bots.remove('two'),
    ]
    await Bun.sleep(5)
    expect((await bots.restorePlan('one', V2)).ok).toBe(true)
    expect(archive.calls).toEqual(['sync:one', 'restore-plan'])
    g.open()
    for (const r of await Promise.all(doing)) expect(r.ok).toBe(true)
    expect(archive.calls.slice(2)).toEqual(['edit', 'restore:one', 'add', 'remove'])
    expect(logs).toEqual(['info bot 的文件退回好了 {"bot":"one","files":1,"saved":"new"}'])
  })

  test('核对不跨过中间的登记改动、移除重登和退回去用旧结果；停机时照样收尾', async () => {
    const { archive, bots } = service('one')
    const g = gate()
    const seen: string[] = []
    archive.behave.set('one', async () => {
      await g.passed
      seen.push(archive.bots.get('one')?.name ?? '')
      return unchanged('one')
    })
    const first = bots.sync('one')
    await Bun.sleep(5)
    const all = [
      bots.edit('one', { name: '改过' }),
      bots.sync('one'),
      bots.sync('one'),
      bots.remove('one'),
      bots.add({ ...demoBot('one'), name: '重登' }),
      bots.sync('one'),
      bots.restore('one', what),
      bots.sync('one'),
    ]
    g.open()
    for (const r of await Promise.all([first, ...all])) expect(r.ok).toBe(true)
    const sync = 'sync:one'
    expect(archive.calls).toEqual([sync, 'edit', sync, 'remove', 'add', sync, 'restore:one', sync])
    expect(seen).toEqual(['示例 bot', '改过', '重登', '重登'])
    expect(archive.peak).toBe(1)

    // 停机夹在中间：接下的改动做完，还没轮到的核对不开始。
    archive.calls.length = 0
    const hold = gate()
    archive.behave.set('one', async () => {
      await hold.passed
      return unchanged('one')
    })
    const running = bots.sync('one')
    const edit = bots.edit('one', { name: '停机前' })
    const late = bots.sync('one')
    await Bun.sleep(5)
    const stop = bots.stop()
    hold.open()
    await stop
    expect([(await running).ok, (await edit).ok]).toEqual([true, true])
    expect(await late).toMatchObject({ ok: false, error: { code: 'hub_busy' } })
    expect(archive.calls).toEqual([sync, 'edit'])
  })

  test('确认清空后马上移除、换个文件夹重新登记：确认只用在原来的登记上', async () => {
    const { archive, bots } = service('one')
    const seen: [string | undefined, boolean][] = []
    archive.behave.set('one', async ({ acceptEmpty }) => {
      seen.push([archive.bots.get('one')?.root, acceptEmpty])
      await Bun.sleep(5)
      return acceptEmpty ? unchanged('one') : emptied()
    })
    const [plain, ...rest] = await Promise.all([
      bots.sync('one'),
      bots.sync('one', { acceptEmpty: true }),
      bots.remove('one'),
      bots.add(demoBot('one', { root: '/tmp/raindown-demo/other' })),
    ])
    expect(plain).toMatchObject({ ok: false, error: { code: 'emptied' } })
    for (const r of rest) expect(r.ok).toBe(true)
    expect(seen).toEqual([
      ['/tmp/raindown-demo/one', false],
      ['/tmp/raindown-demo/one', true],
    ])
    expect(archive.calls).toEqual(['sync:one', 'sync:one', 'remove', 'add'])
  })

  test('退回没做完，核对不开始；出错的原文不进日志和返回，后面的照做', async () => {
    const { archive, logs, bots } = service('one')
    const g = gate()
    archive.restore = async () => {
      await g.passed
      throw new Error(BODY_MARK)
    }
    const doing = bots.restore('one', what)
    const next = bots.sync('one')
    await Bun.sleep(5)
    expect(archive.calls).toEqual([])
    g.open()
    expect(await doing).toMatchObject({ ok: false, error: { code: 'internal_error' } })
    expect(JSON.stringify(await doing)).not.toContain(BODY_MARK)
    expect(logs).toEqual(['warn bot 的文件没退回成 {"bot":"one","reason":"internal_error"}'])
    expect((await next).ok).toBe(true)
  })

  test('停机：已经开始的退回做完才停，排着队的和之后来的不再开始；标识不合规不往下传', async () => {
    const { archive, bots } = service('one')
    const bad = [await bots.restore(BODY_MARK, what), await bots.restorePlan(BODY_MARK, V2)]
    for (const r of bad) expect(r).toMatchObject({ ok: false, error: { code: 'bot_not_found' } })
    const g = gate()
    const real = archive.restore
    archive.restore = async (id, o) => {
      await g.passed
      return real(id, o)
    }
    const running = bots.restore('one', what)
    const waiting = bots.restore('one', what)
    await Bun.sleep(5)
    let stopped = false
    const stop = bots.stop().then(() => {
      stopped = true
    })
    await Bun.sleep(20)
    expect(stopped).toBe(false)
    g.open()
    await stop
    expect((await running).ok).toBe(true)
    for (const r of [await waiting, await bots.restore('one', what)])
      expect(r).toMatchObject({ ok: false, error: { code: 'hub_busy' } })
    expect(archive.calls).toEqual(['restore:one'])
  })
})

test('停机：等已经开始的取出和登记改动做完；之后的写入都不再开始', async () => {
  const { archive, bots } = service('one')
  const g = gate()
  const slow =
    <A extends unknown[], R>(run: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      await g.passed
      return run(...a)
    }
  archive.export = slow(archive.export)
  archive.edit = slow(archive.edit)
  const doing = [bots.export('one', '/tmp/out'), bots.edit('one', { name: 'x' })]
  let stopped = false
  const stop = bots.stop().then(() => {
    stopped = true
  })
  await Bun.sleep(20)
  expect(stopped).toBe(false)
  for (const r of await Promise.all([
    bots.export('one', '/tmp/out'),
    bots.edit('one', {}),
    bots.add(demoBot('two')),
    bots.remove('one'),
  ])) {
    expect(r).toMatchObject({ ok: false, error: { code: 'hub_busy' } })
  }
  g.open()
  await stop
  for (const r of await Promise.all(doing)) expect(r.ok).toBe(true)
  expect(archive.calls).toEqual(['export:/tmp/out', 'edit'])
})

test('失败和异常都换成固定说明，不带原文和细节；填写不对的说明保留', async () => {
  const { archive, logs, bots } = service('one')
  const leak = (code: string) => async () =>
    fail('failure', code, `原文 ${BODY_MARK}`, { stderr: BODY_MARK })
  const boom = async () => {
    throw new Error(BODY_MARK)
  }
  for (const [with_, code] of [
    [leak('write_failed'), 'write_failed'],
    [leak('没见过的'), 'internal_error'],
    [boom, 'internal_error'],
  ] as const) {
    Object.assign(archive, { sync: with_ })
    const r = await bots.sync('one')
    expect(r).toMatchObject({ ok: false, error: { code } })
    expect(JSON.stringify(r)).not.toContain(BODY_MARK)
  }
  for (const with_ of [leak('git_failed'), leak('secret_scan_unavailable'), boom]) {
    for (const m of [
      'list',
      'show',
      'add',
      'edit',
      'remove',
      'history',
      'diff',
      'export',
    ] as const) {
      Object.assign(archive, { [m]: with_ })
    }
    Object.assign(archive, { alerts: with_ })
    for (const r of [
      await bots.list(),
      await bots.show('one'),
      await bots.add(demoBot()),
      await bots.edit('one', {}),
      await bots.remove('one'),
      await bots.history('one'),
      await bots.diff('one'),
      await bots.export('one', '/tmp/out'),
      await bots.alerts({ from: 0, to: 1, now: 1 }),
    ]) {
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toContain(BODY_MARK)
    }
  }
  expect(logs.join('\n')).not.toContain(BODY_MARK)

  archive.add = async () =>
    fail('failure', 'invalid_bot', '名字不能为空', {
      problems: [{ path: 'name', message: '不能为空', input: BODY_MARK }],
      raw: BODY_MARK,
    })
  expect(await bots.add(demoBot())).toEqual(
    fail('failure', 'invalid_bot', '名字不能为空', {
      problems: [{ path: 'name', message: '不能为空' }],
    }),
  )
})

test('存档模块会给的每个错误码都有自己的说明，不落到内部出错', async () => {
  const { archive, bots } = service('one')
  for (const code of [
    'bot_not_found',
    'bot_exists',
    'bot_not_archived',
    'bot_file_staged',
    'bot_file_modified',
    'bot_write_failed',
    'bot_version_not_found',
    'config_check_failed',
    'config_commit_failed',
    'secret_scan_unavailable',
    'invalid_arguments',
    'export_failed',
    'git_failed',
    'bot_changed',
    'bot_restore_blocked',
    'bot_restore_failed',
  ]) {
    archive.history = async () => fail('failure', code, '原文')
    const r = await bots.history('one')
    expect([code, r]).toMatchObject([code, { ok: false, error: { code } }])
  }
})

test('退回的错误码原样保留；只有没能全部恢复的带详情：本次选过的文件和原件位置', async () => {
  const { archive, bots } = service('one')
  const originals = '/tmp/raindown-demo/.raindown-restore-1'
  const restore = () =>
    bots.restore('one', { commit: 'a'.repeat(40), base: 'b', files: [{ path: 'a.md' }] })
  const details = { left: ['a.md', 'other.md'], originals }
  for (const code of ['bot_changed', 'bot_restore_blocked', 'bot_restore_failed']) {
    archive.restore = async () => fail('failure', code, '原文', details)
    const r = await restore()
    expect([code, r]).toMatchObject([code, { ok: false, error: { code } }])
    expect(JSON.stringify(r)).not.toContain(originals)
  }
  archive.restore = async () => fail('failure', 'bot_restore_partial', '原文', details)
  const partial = await restore()
  expect(partial).toMatchObject({
    ok: false,
    error: { code: 'bot_restore_partial', details: { left: ['a.md'], originals } },
  })
  expect(JSON.stringify(partial)).not.toContain('other.md')
  // bot 的文件夹被挪动过：只有名字，照样放行并说明。
  const name = '.raindown-restore-1'
  archive.restore = async () =>
    fail('failure', 'bot_restore_partial', '原文', { ...details, originals: name })
  const moved = await restore()
  expect(moved).toMatchObject({ ok: false, error: { details: { originals: name } } })
  expect(moved.ok ? '' : moved.error.message).toContain('按这个文件夹名去找')
  for (const bad of ['/etc/passwd', 'passwd', `x/${name}`, `../${name}`]) {
    archive.restore = async () =>
      fail('failure', 'bot_restore_partial', '原文', { ...details, originals: bad })
    expect([bad, await restore()]).toMatchObject([bad, { error: { code: 'internal_error' } }])
  }
})

test('不合规的标识：不往下传，不进日志和返回', async () => {
  const { archive, logs, bots } = service('one')
  for (const r of [
    await bots.sync(BODY_MARK),
    await bots.show(BODY_MARK),
    await bots.edit(BODY_MARK, {}),
    await bots.remove(BODY_MARK),
    await bots.history('../one'),
    await bots.diff(BODY_MARK),
    await bots.export(BODY_MARK, '/tmp/out'),
  ]) {
    expect(r).toMatchObject({ ok: false, error: { code: 'bot_not_found' } })
    expect(JSON.stringify(r)).not.toContain(BODY_MARK)
  }
  expect([archive.calls, logs]).toEqual([[], []])
})
