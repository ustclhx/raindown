import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { botProgress } from '../src/bot-progress/schema.ts'
import { progressFailurePath } from '../src/bot-progress/text.ts'
import {
  type BotProgressConfig,
  PROGRESS_FAILURES,
  type ProgressFailure,
  type ProgressSnapshot,
  progressFailureText,
  progressSnapshot,
  type ReadProgressOptions,
  readProgress,
} from '../src/index.ts'
import { entry, type FakePlatform, fakePlatform, page, T0 } from './bot-progress-helpers.ts'

/** 读平台上的进度（add-platform-progress D1–D5）：真的起进程，跑仓库里的假小程序。 */

setDefaultTimeout(60_000)
// `bun test` 里进程一开始就起的第一个命令，偶尔收不到它结束的通知（约百分之一）；先让事件循环转一圈就不会。
beforeAll(() => Bun.sleep(20))
const roots: string[] = []
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})
function platform(): FakePlatform {
  const root = mkdtempSync(join(tmpdir(), 'raindown-progress-'))
  roots.push(root)
  return fakePlatform(root)
}
const now = () => new Date('2026-12-23T00:00:00Z')

async function snapshot(c: BotProgressConfig, o: ReadProgressOptions = {}) {
  const r = await readProgress(c, { now, ...o })
  if (!r.ok) throw new Error(progressFailureText(r.failure))
  // 给中枢的快照都要过得了落盘用的校验。
  return progressSnapshot.parse(r.snapshot) as ProgressSnapshot
}
async function failure(c: BotProgressConfig, o: ReadProgressOptions = {}) {
  const r = await readProgress(c, { now, ...o })
  if (r.ok) throw new Error('应当读不成')
  return r.failure
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function until(cond: () => boolean) {
  for (let i = 0; !cond(); i++) {
    if (i > 2000) throw new Error('等待超时')
    await Bun.sleep(10)
  }
}

describe('按对照转成统一样子', () => {
  test('带外层、分页、ISO 时间的输出：全部字段，三页都读完', async () => {
    const p = platform()
    p.gives(
      'open',
      page(
        [
          entry('a', {
            status: 'needs_you',
            updatedAt: '2026-12-20T16:00:00+08:00',
            wait: { text: '等你选一个' },
            question: { text: '用哪一版？' },
            description: '说明',
            chat: { title: '对话一' },
            number: 12,
            links: [{ ref: 'https://example.invalid/1' }, { ref: null }, {}],
          }),
        ],
        'p2',
      ),
    )
    p.gives('open-p2', page([entry('b', { wait: null, links: [] })], 3))
    p.gives('open-3', page([entry('c', { status: 'planned' })], ''))
    p.gives('recent', page([entry('b'), entry('d', { status: 'done' })]))
    const s = await snapshot(p.config())
    expect(s.open[0]).toEqual({
      id: 'a',
      title: '事项 a',
      state: 'needs_owner',
      updated_at: T0,
      waiting_for: '等你选一个',
      question: '用哪一版？',
      note: '说明',
      place: '对话一',
      number: '12',
      links: ['https://example.invalid/1'],
      task_ids: [],
    })
    expect(s.open.map((i) => [i.id, i.state])).toEqual([
      ['a', 'needs_owner'],
      ['b', 'doing'],
      ['c', 'todo'],
    ])
    expect(s.closed.map((i) => [i.id, i.state])).toEqual([['d', 'done']])
    expect([s.platform, s.read_at]).toEqual(['示例平台', '2026-12-23T00:00:00.000Z'])
    expect(p.calls()).toEqual(['open', 'open-p2', 'open-3', 'recent'])
  })

  test('输出本身就是列表、编号是数字、状态是真假、秒与毫秒：只改对照', async () => {
    const p = platform()
    const seconds = Date.parse(T0) / 1000
    p.gives('open', [{ no: 17, name: '甲', closed: false, at: seconds, who: ['张', '李'] }])
    p.gives('recent', [{ no: 18, name: '乙', closed: true, at: seconds * 1000 }])
    const config: BotProgressConfig = {
      platform: '另一个平台',
      open: p.command('open'),
      recent: p.command('recent'),
      items: '',
      fields: { id: 'no', title: 'name', status: 'closed', updated_at: 'at', waiting_for: 'who[]' },
      status: { false: 'doing', true: 'cancelled' },
    }
    const s = await snapshot(config)
    expect(s.open).toEqual([
      expect.objectContaining({ id: '17', updated_at: T0, waiting_for: '张\n李', links: [] }),
    ])
    expect(s.closed).toEqual([
      expect.objectContaining({ id: '18', updated_at: T0, state: 'cancelled' }),
    ])
  })

  test('分组的列表用 [] 摊开；分组是 null 不当成没有事项', async () => {
    const p = platform()
    const at = (groups: unknown) => ({ groups })
    p.gives('open', at([{ items: [entry('a')] }, { items: [] }, { items: [entry('b')] }]))
    p.gives('recent', at([]))
    const { next: _, open_next: __, ...rest } = p.config()
    for (const items of ['groups[].items', 'groups[].items[]']) {
      expect((await snapshot({ ...rest, items })).open.map((i) => i.id)).toEqual(['a', 'b'])
      p.gives('recent', at(null))
      expect((await failure({ ...rest, items })).reason).toBe('items_missing')
      p.gives('recent', at([{}]))
      expect((await failure({ ...rest, items })).reason).toBe('items_missing')
      p.gives('recent', at([]))
    }
  })

  test('关闭的有 500 件，等本人的那件照常读到；两条命令之间关了的只算关了；只在 recent 里的没关的也留着', async () => {
    const p = platform()
    p.gives('open', page([entry('wait', { status: 'needs_you' }), entry('late')]))
    p.gives(
      'recent',
      page([
        ...Array.from({ length: 500 }, (_, i) => entry(`c${i}`, { status: 'done' })),
        entry('late', { status: 'canceled', updatedAt: '2026-12-20T08:01:00Z' }),
        entry('brand-new'),
      ]),
    )
    const s = await snapshot(p.config())
    expect(s.open.map((i) => i.id)).toEqual(['wait', 'brand-new'])
    expect(s.closed).toHaveLength(501)
    expect(s.closed.find((i) => i.id === 'late')?.state).toBe('cancelled')
  })

  test('两条命令都给出的事项：更新时间新的一份为准，不管哪份说关了；时间相同内容不同整份不收', async () => {
    const p = platform()
    const older = { updatedAt: '2026-12-18T08:00:00Z' }
    // 时区写法不同，按时刻比。
    const newer = { updatedAt: '2026-12-20T16:30:00+08:00' }
    const read = async (open: Record<string, unknown>, recent: Record<string, unknown>) => {
      p.gives('open', page([entry('a', open)]))
      p.gives('recent', page([entry('x'), entry('a', recent)]))
      const s = await snapshot(p.config())
      const pick = (list: typeof s.open) => list.filter((i) => i.id === 'a').map((i) => i.state)
      return [pick(s.open), pick(s.closed)]
    }
    // 旧的关闭记录盖不掉重新打开的。
    expect(await read({ status: 'needs_you' }, { status: 'done', ...older })).toEqual([
      ['needs_owner'],
      [],
    ])
    // recent 更新为等本人。
    expect(await read({}, { status: 'needs_you', ...newer })).toEqual([['needs_owner'], []])
    expect(await read({}, { status: 'done', ...newer })).toEqual([[], ['done']])
    expect(await read({}, {})).toEqual([['doing'], []])
    // 翻页漏了、recent 里还开着的：每一轮都在，不会被当成缺席。
    p.gives('open', page([]))
    p.gives('recent', page([entry('a', { status: 'needs_you', ...older })]))
    for (let round = 0; round < 2; round++)
      expect((await snapshot(p.config())).open.map((i) => i.state)).toEqual(['needs_owner'])

    p.gives('open', page([entry('a')]))
    p.gives('recent', page([entry('x'), entry('a', { status: 'done' })]))
    expect(await failure(p.config())).toEqual({
      reason: 'duplicate_conflict',
      command: 'recent',
      item: 2,
    })
  })

  test('翻页时同一件出现两次：内容一样只留一件；不一样整份不收，差别在截掉的部分里也算', async () => {
    const p = platform()
    const long = '长'.repeat(600)
    p.gives('open', page([entry('a', { description: long })], 'x'))
    p.gives('open-x', page([entry('a', { description: long })]))
    expect((await snapshot(p.config())).open).toHaveLength(1)
    p.gives('open-x', page([entry('z'), entry('a', { description: `${long}变了` })]))
    expect(await failure(p.config())).toEqual({
      reason: 'duplicate_conflict',
      command: 'open_next',
      item: 2,
    })
  })
})

describe('遮蔽、截短与任务编号', () => {
  const ID = 't-20261223-120000-3fa9c2'
  // 运行时拼出来，仓库里不出现像密钥的文字。
  const key = ['ghp', 'A1b2C3d4'.repeat(5)].join('_')

  test('密钥遮蔽、每项 500 字以内；横跨第 500 字的密钥也不留半截', async () => {
    const p = platform()
    p.gives(
      'open',
      page([
        entry('a', {
          title: `标题 ${key}`,
          description: `${'字'.repeat(480)} ${key} ${'尾'.repeat(100)}`,
          question: { text: key },
          links: [{ ref: `https://example.invalid/?k=${key}` }],
        }),
        entry(key),
      ]),
    )
    const s = await snapshot(p.config())
    expect(JSON.stringify(s).includes('A1b2')).toBe(false)
    expect(s.open[0]?.note?.length).toBeLessThanOrEqual(500)
    expect(s.open[1]?.id).toStartWith('sha256:')
  })

  test('在截短之前、从标题、说明、问题、链接里找完整的编号；连着别的字的不算', async () => {
    const p = platform()
    const id = (n: number) => `t-20261223-12000${n}-3fa9c2`
    p.gives(
      'open',
      page([
        entry('a', {
          title: `做 ${ID}。`,
          description: `${'字'.repeat(700)}（${id(1)}）又提到${ID}`,
          question: { text: `${id(2)}？` },
          links: [{ ref: `http://127.0.0.1/ui/tasks/${id(3)}?x=1` }],
          wait: { text: id(4) },
        }),
        entry('b', { title: `x${ID} ${ID}0 ${ID}-2 my-${ID} t-20261223-120000-3FA9C2` }),
      ]),
    )
    const s = await snapshot(p.config())
    expect(s.open.map((i) => i.task_ids)).toEqual([[ID, id(1), id(2), id(3)], []])
  })
})

describe('读不成就整份不收，写明哪里对不上', () => {
  test('每种字段问题：原因、第几个、哪个字段、该改登记里的哪一项', async () => {
    const cases: [unknown, Partial<ProgressFailure>, string][] = [
      [
        entry('a', { title: '  ' }),
        { reason: 'field_missing', field: 'title' },
        'progress.fields.title',
      ],
      [entry(null), { reason: 'field_missing', field: 'id' }, 'progress.fields.id'],
      [
        entry('a', { updatedAt: null }),
        { reason: 'field_missing', field: 'updated_at' },
        'progress.fields.updated_at',
      ],
      [
        entry('a', { updatedAt: '2026-12-20 08:00' }),
        { reason: 'field_invalid', field: 'updated_at' },
        'progress.fields.updated_at',
      ],
      [
        entry('a', { updatedAt: '2026-12-20T08:00:00' }),
        { reason: 'field_invalid', field: 'updated_at' },
        'progress.fields.updated_at',
      ],
      [
        entry('a', { updatedAt: 1e300 }),
        { reason: 'field_invalid', field: 'updated_at' },
        'progress.fields.updated_at',
      ],
      [
        entry('a', { updatedAt: 1_700_000_000_000_000 }),
        { reason: 'field_invalid', field: 'updated_at' },
        'progress.fields.updated_at',
      ],
      [entry(2 ** 60), { reason: 'field_invalid', field: 'id' }, 'progress.fields.id'],
      [entry('x'.repeat(201)), { reason: 'field_invalid', field: 'id' }, 'progress.fields.id'],
      [
        entry('a', { wait: '文字' }),
        { reason: 'field_invalid', field: 'waiting_for' },
        'progress.fields.waiting_for',
      ],
      [
        entry('a', { description: {} }),
        { reason: 'field_invalid', field: 'note' },
        'progress.fields.note',
      ],
      [
        entry('a', { links: {} }),
        { reason: 'field_invalid', field: 'links' },
        'progress.fields.links',
      ],
      [
        entry('a', { status: 'archived' }),
        { reason: 'status_unknown', status: 'archived' },
        'progress.status',
      ],
      [
        entry('a', { status: 'constructor' }),
        { reason: 'status_unknown', status: 'constructor' },
        'progress.status',
      ],
      ['不是对象', { reason: 'field_invalid', field: 'id' }, 'progress.fields.id'],
    ]
    const p = platform()
    for (const [bad, expected, path] of cases) {
      p.gives('open', page([entry('ok'), bad]))
      const f = await failure(p.config())
      expect(f).toEqual({ command: 'open', item: 2, ...expected } as ProgressFailure)
      expect(progressFailurePath(f)).toBe(path)
      expect(progressFailureText(f)).toContain('第 2 个事项')
    }
    expect(
      progressFailureText({ reason: 'status_unknown', command: 'open', item: 2, status: 'x' }),
    ).toBe(
      '读没关的事项（open）时，第 2 个事项的状态是“x”，登记里没有写它对应哪一种。请在 status 里加上。',
    )
  })

  test('命令与输出的问题；第二页失败也整份不收；平台给的文字和错误输出不进结果', async () => {
    const p = platform()
    const sh = (body: string) => ['/bin/sh', '-c', body]
    const reasons = async (over: Partial<BotProgressConfig>) => {
      const f = await failure(p.config(over))
      expect(`${JSON.stringify(f)}${progressFailureText(f)}`.includes('mark')).toBe(false)
      return [f.command, f.reason]
    }
    expect(await reasons({ open: [join(p.dir, 'missing')] })).toEqual([
      'open',
      'command_not_started',
    ])
    expect(await reasons({ open: sh('echo mark >&2; exit 3') })).toEqual(['open', 'command_failed'])
    expect(await reasons({ open: sh('kill -9 $$') })).toEqual(['open', 'command_failed'])
    expect(await reasons({ recent: sh('echo mark') })).toEqual(['recent', 'output_invalid'])
    expect(await reasons({ recent: sh('printf \'"\\377"\'') })).toEqual([
      'recent',
      'output_invalid',
    ])
    expect(await reasons({ recent: sh('true') })).toEqual(['recent', 'output_invalid'])
    for (const output of [
      { error: 'mark' },
      { result: null },
      { result: { items: null } },
      [],
      'null',
    ]) {
      p.gives('recent', output)
      expect(await reasons({})).toEqual(['recent', 'items_missing'])
    }
    p.gives('recent', page([]))
    p.gives('open', page([entry('a')], 'p2'))
    expect(await reasons({})).toEqual(['open_next', 'command_failed'])
  })

  test('游标：像选项的、带空白的、太长的、不是文字的、转回读过的都不用', async () => {
    const p = platform()
    for (const bad of ['-rf', 'a b', '换页', 'x'.repeat(201), '\n', {}, true, 1.5]) {
      p.gives('open', page([], bad))
      expect(await failure(p.config())).toEqual({ reason: 'cursor_invalid', command: 'open' })
    }
    expect(p.calls().every((c) => c === 'open')).toBe(true)
    p.gives('open', page([], 'a'))
    p.gives('open-a', page([], 'b'))
    p.gives('open-b', page([], 'a'))
    expect(await failure(p.config())).toEqual({ reason: 'cursor_invalid', command: 'open_next' })
  })

  test('页数和输出合计的上限：正好到上限能读，多一点整份不收', async () => {
    const p = platform()
    p.gives('open', page([entry('p1')], '2'))
    p.gives('open-2', page([entry('p2')], '3'))
    p.gives('open-3', page([entry('p3')]))
    expect((await snapshot(p.config(), { limits: { pages: 3 } })).open).toHaveLength(3)
    expect((await failure(p.config(), { limits: { pages: 2 } })).reason).toBe('too_many_pages')
    const size = ['open', 'open-2', 'open-3', 'recent']
      .map((n) => readFileSync(join(p.dir, `${n}.json`)).length)
      .reduce((a, b) => a + b)
    expect((await snapshot(p.config(), { limits: { bytes: size } })).open).toHaveLength(3)
    expect(await failure(p.config(), { limits: { bytes: size - 1 } })).toEqual({
      reason: 'output_too_large',
      command: 'recent',
    })
  })

  test('将近 4 MiB 的输出完整读到；一直输出的程序超过上限就被结束', async () => {
    const p = platform()
    const items = Array.from({ length: 3500 }, (_, i) => entry(i, { extra: 'x'.repeat(1000) }))
    p.gives('open', page(items))
    expect((await snapshot(p.config())).open).toHaveLength(3500)
    const endless = ['/bin/sh', '-c', 'exec yes']
    expect((await failure(p.config({ open: endless }))).reason).toBe('output_too_large')
  })
})

describe('时限与停下', () => {
  const stuck = (p: FakePlatform) => {
    const pids = join(p.dir, 'pids')
    const command = ['/bin/sh', '-c', `sleep 300 & echo $! $$ >'${pids}'; wait`]
    const read = () => (existsSync(pids) ? readFileSync(pids, 'utf8') : '').trim()
    return {
      command,
      started: () => read().includes(' '),
      gone: () =>
        read()
          .split(' ')
          .every((pid) => !alive(Number(pid))),
    }
  }

  test('单条命令超时：整个进程组都结束', async () => {
    const p = platform()
    const s = stuck(p)
    const f = await failure(p.config({ recent: s.command }), { limits: { commandMs: 3000 } })
    expect(f).toEqual({ reason: 'timeout', command: 'recent' })
    expect([s.started(), s.gone()]).toEqual([true, true])
  })

  test('整轮的时限管住每一条命令', async () => {
    const p = platform()
    const s = stuck(p)
    const f = await failure(p.config({ open: s.command }), { limits: { totalMs: 3000 } })
    expect(f).toEqual({ reason: 'timeout', command: 'open' })
    expect((await failure(p.config(), { limits: { totalMs: 0 } })).reason).toBe('timeout')
    expect(s.gone()).toBe(true)
  })

  test('调用方要求停下：在途的命令被结束，返回 stopped；已经停下的不再起进程', async () => {
    const p = platform()
    const s = stuck(p)
    const stop = new AbortController()
    const reading = failure(p.config({ recent: s.command }), { signal: stop.signal })
    await until(s.started)
    stop.abort()
    expect(await reading).toEqual({ reason: 'stopped', command: 'recent' })
    expect(s.gone()).toBe(true)
    const calls = p.calls().length
    expect((await failure(p.config(), { signal: stop.signal })).reason).toBe('stopped')
    expect(p.calls()).toHaveLength(calls)
  })

  test('命令只拿得到允许的环境变量', async () => {
    const p = platform()
    const out = join(p.dir, 'env')
    await snapshot(
      p.config({ open: ['/bin/sh', '-c', `env >'${out}'; echo '${JSON.stringify(page([]))}'`] }),
      { env: { ...process.env, RAINDOWN_HOME: '/tmp/env-mark', HTTP_PROXY: 'env-mark' } },
    )
    expect(readFileSync(out, 'utf8').includes('env-mark')).toBe(false)
  })
})

test('每个原因都有说明：中文、写明要做什么', () => {
  for (const reason of PROGRESS_FAILURES) {
    const text = progressFailureText({ reason, command: 'open', field: 'id', item: 1, status: 'x' })
    expect(text).toMatch(/^读没关的事项（open）时.+。$/)
    expect(text.includes('undefined')).toBe(false)
  }
})

describe('登记里的 progress 一节', () => {
  const paths = (value: unknown) => {
    const r = botProgress.safeParse(value)
    return r.success ? [] : r.error.issues.map((i) => i.path.join('.'))
  }

  test('不合格的写明是哪一项', () => {
    const c = platform().config()
    const { next: _, ...noNext } = c
    const { open_next: __, ...noOpenNext } = c
    const { id: ___, ...noId } = c.fields
    const cases: [unknown, string[]][] = [
      [c, []],
      [{ ...c, open: ['platform', 'list'] }, ['open.0']],
      [{ ...c, open: [] }, ['open']],
      [{ ...c, recent: [...c.recent, 'a\nb'] }, ['recent.4']],
      [{ ...c, open: [...c.open, '{cursor}'] }, ['open.4']],
      [{ ...c, open_next: ['/bin/x', '--cursor={cursor}'] }, ['open_next.1']],
      [{ ...c, open_next: ['/bin/{cursor}'] }, ['open_next.0']],
      [{ ...c, open_next: ['/bin/x', '{cursor}', '{cursor}'] }, ['open_next']],
      [{ ...c, open_next: ['/bin/x'] }, ['open_next']],
      [noNext, ['next']],
      [noOpenNext, ['open_next']],
      [{ ...c, fields: noId }, ['fields.id']],
      [{ ...c, fields: { ...c.fields, id: 'links[].id' } }, ['fields.id']],
      [{ ...c, fields: { ...c.fields, note: 'a | b' } }, []],
      [{ ...c, fields: { ...c.fields, note: 'a[0].b' } }, ['fields.note']],
      [{ ...c, fields: { ...c.fields, note: 'a..b' } }, ['fields.note']],
      [{ ...c, fields: { ...c.fields, closed_at: 'x' } }, ['fields']],
      [{ ...c, items: 'a.' }, ['items']],
      [{ ...c, status: {} }, ['status']],
      [{ ...c, status: { open: 'waiting' } }, ['status.open']],
      [{ ...c, platform: ' ' }, ['platform']],
    ]
    for (const [value, expected] of cases) expect(paths(value)).toEqual(expected)
  })
})
