import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listDiffs } from '../src/bot-archive/list-changes.ts'
import {
  type BotList,
  type BotRegistration,
  botListChangeText,
  botListViews,
  createBotArchive,
} from '../src/index.ts'
import { cleanup, codeOf, data, registered, type World, world } from './bot-archive-helpers.ts'
import { type FakePlatform, fakePlatform } from './bot-progress-helpers.ts'
import { fakeStripeKey } from './helpers.ts'

/** 平台上的清单（add-bot-restore D7）：登记、试读、核对时读和存。平台一律是仓库里的假小程序。 */

setDefaultTimeout(60_000)
afterEach(cleanup)

const MINUTE = 60_000
const schedules = (p: FakePlatform, over: Partial<BotList> = {}): BotList => ({
  title: '日程',
  command: p.command('schedules'),
  items: 'result.schedules',
  where: { 'bot.id': 'demo-1' },
  fields: { 名字: 'name', 时间: 'at', 开着: 'enabled' },
  optional: { 重复: 'rule' },
  ...over,
})
const tools = (p: FakePlatform): BotList => ({
  title: '工具',
  command: p.command('tools'),
  items: '',
  fields: { 名字: 'id' },
})
const job = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  at: '08:00',
  enabled: true,
  rule: null,
  nextRun: Math.random(),
  bot: { id: 'demo-1' },
  ...over,
})
const jobs = (...items: unknown[]) => ({ result: { schedules: items } })

/** 登记好两份清单、存过一版的一套。 */
async function listed(): Promise<{ w: World; p: FakePlatform }> {
  const w = await registered()
  const p = fakePlatform(w.root)
  p.gives('schedules', jobs(job('早上好'), job('周报', { rule: 'weekly' })))
  p.gives('tools', [{ id: 'search' }])
  w.put('MEMORY.md', '记忆\n')
  data(await w.archive.edit('demo-bot', { lists: [schedules(p), tools(p)] }))
  expect(await sync(w)).not.toBeNull()
  return { w, p }
}
async function sync(w: World): Promise<string | null> {
  w.clock.now = new Date(w.clock.now.getTime() + 15 * MINUTE)
  return data(await w.archive.sync('demo-bot')).commit
}
const kept = (w: World, commit = 'HEAD'): Record<string, unknown> =>
  Object.fromEntries(
    (
      JSON.parse(w.git('show', `${commit}:bots/demo-bot/archive.json`)).lists as {
        title: string
        items: unknown[]
      }[]
    ).map((l) => [l.title, l.items]),
  )
const status = async (w: World) => data(await w.archive.show('demo-bot')).status.lists

describe('核对时读', () => {
  test('没登记清单的：存出来的清单文件、登记文件和以前逐字节一样；旧状态文件照常读', async () => {
    const w = await registered()
    w.put('MEMORY.md', '记忆\n')
    await sync(w)
    const { sha256, bytes } = w.manifest().files[0] as {
      sha256: string
      bytes: number
    }
    expect(w.stored('archive.json').toString()).toBe(
      `${JSON.stringify({ version: 1, files: [{ path: 'MEMORY.md', sha256, bytes }], skipped: [] }, null, 2)}\n`,
    )
    expect(readFileSync(join(w.config, 'bots/demo-bot.yaml'), 'utf8')).not.toContain('lists')
    const file = join(w.home, 'state', 'bot-archive.json')
    const old = JSON.parse(readFileSync(file, 'utf8'))
    delete old['demo-bot'].lists
    writeFileSync(file, JSON.stringify(old))
    expect(data(await w.archive.show('demo-bot')).status).toMatchObject({
      last_success_at: '2026-12-20T08:15:00.000Z',
      lists: [],
    })
    const commits = w.commits()
    expect(await sync(w)).toBeNull()
    expect(w.commits()).toBe(commits)
  })

  test('只存写明的字段和这个 bot 的，按内容排好；改了时间存一版，旧的还在；只换先后或别的字段不存', async () => {
    const { w, p } = await listed()
    const first = w.head()
    const [morning, weekly] = [
      { 名字: '早上好', 时间: '08:00', 开着: true },
      { 名字: '周报', 时间: '08:00', 开着: true, 重复: 'weekly' },
    ]
    expect(kept(w)).toEqual({ 日程: [weekly, morning], 工具: [{ 名字: 'search' }] })
    p.gives(
      'schedules',
      jobs(
        job('别人的', { bot: { id: 'demo-2' }, at: 5 }),
        job('周报', { rule: 'weekly' }),
        job('早上好'),
      ),
    )
    expect(await sync(w)).toBeNull()
    p.gives('schedules', jobs(job('早上好', { at: '09:30' }), job('周报', { rule: 'weekly' })))
    const second = await sync(w)
    expect(second).toBe(w.head())
    expect(kept(w).日程).toEqual([weekly, { ...morning, 时间: '09:30' }])
    expect(kept(w, first).日程).toEqual([weekly, morning])
    // 真的没有了，和读不到是两回事。
    p.gives('schedules', jobs())
    expect(await sync(w)).not.toBeNull()
    expect(kept(w).日程).toEqual([])
  })

  test('一份读不到：保留上一份，文件和别的清单照存；写明从什么时候起、为什么，读到了就清掉', async () => {
    const { w, p } = await listed()
    const before = kept(w).日程
    p.missing('schedules')
    p.gives('tools', [{ id: 'search' }, { id: 'calendar' }])
    w.put('MEMORY.md', '改了一行\n')
    expect(await sync(w)).not.toBeNull()
    expect(kept(w)).toEqual({ 日程: before, 工具: [{ 名字: 'calendar' }, { 名字: 'search' }] })
    expect(w.stored('MEMORY.md').toString()).toBe('改了一行\n')
    expect(await sync(w)).toBeNull()
    const [bad, good] = await status(w)
    expect(bad).toEqual({
      source: expect.stringMatching(/^[0-9a-f]{64}$/),
      title: '日程',
      last_success_at: '2026-12-20T08:15:00.000Z',
      failed_since: '2026-12-20T08:30:00.000Z',
      reason: expect.stringContaining('报错退出'),
    })
    expect(bad?.reason).not.toContain('stderr-mark')
    expect(good).toMatchObject({
      last_success_at: '2026-12-20T08:45:00.000Z',
      failed_since: null,
      reason: null,
    })
    p.gives('schedules', jobs(job('早上好')))
    await sync(w)
    expect((await status(w))[0]).toMatchObject({ failed_since: null, reason: null })
  })

  test('像是有密钥：这份保留上一份，提交、状态和返回里都没有那段文字', async () => {
    const { w, p } = await listed()
    const before = kept(w).日程
    const key = fakeStripeKey()
    p.gives('schedules', jobs(job('早上好', { at: `令牌 "${key}"` })))
    w.put('MEMORY.md', '改了\n')
    expect(await sync(w)).not.toBeNull()
    expect(kept(w)).toMatchObject({ 日程: before })
    const shown = await w.archive.show('demo-bot')
    expect((await status(w))[0]?.reason).toContain('密钥')
    expect(w.git('log', '-p', '--', 'bots')).not.toContain(key)
    expect(JSON.stringify(shown)).not.toContain(key)
    expect(readFileSync(join(w.home, 'state/bot-archive.json'), 'utf8')).not.toContain(key)
  })

  test('改了命令、新的还没读成：不拿旧的顶替；去掉的不再写；以前的版本不变', async () => {
    const { w, p } = await listed()
    const first = w.head()
    data(
      await w.archive.edit('demo-bot', {
        lists: [schedules(p, { command: p.command('no-such') }), tools(p)],
      }),
    )
    expect(await sync(w)).not.toBeNull()
    expect(kept(w)).toEqual({ 工具: [{ 名字: 'search' }] })
    expect(Object.keys(kept(w, first))).toEqual(['日程', '工具'])
    expect((await status(w))[0]).toMatchObject({ last_success_at: null, title: '日程' })
    data(await w.archive.edit('demo-bot', { lists: [] }))
    expect(await sync(w)).not.toBeNull()
    expect(w.manifest()).not.toHaveProperty('lists')
    expect(await status(w)).toEqual([])
    expect(readFileSync(join(w.config, 'bots/demo-bot.yaml'), 'utf8')).not.toContain('lists')
  })

  test('文件夹被清空、扫描密钥的工具用不了：整轮不存，清单也不存、状态不变', async () => {
    const { w, p } = await listed()
    const [head, before] = [w.head(), await status(w)]
    p.gives('schedules', jobs(job('新的')))
    rmSync(join(w.bot, 'MEMORY.md'))
    expect(codeOf(await w.archive.sync('demo-bot'))).toBe('emptied')
    w.put('MEMORY.md', '记忆\n')
    const none = createBotArchive({ home: w.home, settleMs: 5, gitleaksBin: join(w.root, 'none') })
    expect(codeOf(await none.sync('demo-bot'))).toBe('secret_scan_unavailable')
    expect([w.head(), await status(w)]).toEqual([head, before])
  })

  test('退回时不读清单，沿用现在的那份；存版的结果不受影响', async () => {
    const { w, p } = await listed()
    const first = w.head()
    p.gives('schedules', jobs(job('新的')))
    w.put('MEMORY.md', '改了\n')
    await sync(w)
    const [now, calls, before] = [kept(w), p.calls().length, await status(w)]
    const { base } = data(await w.archive.restorePlan('demo-bot', first))
    p.missing('schedules')
    const files = [{ path: 'MEMORY.md' }]
    expect(data(await w.archive.restore('demo-bot', { commit: first, base, files })).saved).toBe(
      'new',
    )
    expect(w.stored('MEMORY.md').toString()).toBe('记忆\n')
    expect([kept(w), p.calls().length, await status(w)]).toEqual([now, calls, before])
  })

  test('中枢停机时没读完：文件照存，清单保留上一份，不算没读到', async () => {
    const { w } = await listed()
    const before = [kept(w), await status(w)]
    w.put('MEMORY.md', '改了\n')
    const stopping = createBotArchive({
      home: w.home,
      settleMs: 5,
      progress: { signal: AbortSignal.abort() },
    })
    expect(data(await stopping.sync('demo-bot')).commit).not.toBeNull()
    expect([kept(w), await status(w)]).toEqual(before)
  })
})

describe('给人看', () => {
  test('历史写明哪份开始存、改了哪几项、读法改过、不再有；差异带每一项的前后；只改了没存的名单时没有清单', async () => {
    const { w, p } = await listed()
    const newest = async () => data(await w.archive.history('demo-bot', { limit: 1 })).versions[0]
    const said = async () => (await newest())?.lists.map(botListChangeText)
    expect(await said()).toEqual([
      '从这一版起存了“日程”，共 2 项（周报、早上好）',
      '从这一版起存了“工具”，共 1 项（search）',
    ])
    p.gives('schedules', jobs(job('早上好', { at: '09:30' }), job('月报')))
    await sync(w)
    expect(await said()).toEqual([
      '“日程”改了 1 项（早上好）、多了 1 项（月报）、少了 1 项（周报）',
    ])
    expect(await newest()).toMatchObject({ files: [], lists: [{ title: '日程', changed: 1 }] })
    const morning = { 名字: '早上好', 时间: '08:00', 开着: true }
    const diff = data(await w.archive.diff('demo-bot'))
    expect(diff.lists[0]?.items[0]).toEqual({
      before: morning,
      after: { ...morning, 时间: '09:30' },
    })
    expect(diff.version.lists[0]).not.toHaveProperty('items')
    // 只换了读法，读到的一样；再去掉一份。
    data(
      await w.archive.edit('demo-bot', {
        lists: [schedules(p, { optional: { 备注: 'note' } }), tools(p)],
      }),
    )
    await sync(w)
    expect(await said()).toEqual(['改过“日程”的读取设置，内容没变'])
    data(await w.archive.edit('demo-bot', { lists: [tools(p)] }))
    await sync(w)
    expect(await said()).toEqual(['从这一版起没有“日程”了，原来共 2 项（早上好、月报）'])
    w.put('big.md', 'x'.repeat(300 * 1024))
    await sync(w)
    expect(await newest()).toMatchObject({ files: [], lists: [] })
  })

  test('查看时带现在存着的清单；没读到的写明原因、从什么时候起、内容是哪时候的', async () => {
    const { w, p } = await listed()
    const views = async () =>
      botListViews(data(await w.archive.show('demo-bot')), w.clock.now.getTime())
    expect((await views()).map((v) => [v.title, v.state, v.text, v.items?.length])).toEqual([
      ['日程', 'read', '2 项，刚刚读到', 2],
      ['工具', 'read', '1 项，刚刚读到', 1],
    ])
    p.missing('schedules')
    await sync(w)
    const [bad] = await views()
    expect([bad?.state, bad?.items?.length]).toEqual(['failed', 2])
    expect(bad?.text).toMatch(
      /^从 2026-12-20 \d\d:30 起一直没读到。平台的程序报错退出了。.*下面 2 项是 2026-12-20 \d\d:15 读到的/,
    )
    // 登记刚改过：旧读法读到的不算这一份的。
    data(await w.archive.edit('demo-bot', { lists: [schedules(p, { title: '新日程' })] }))
    expect(await views()).toMatchObject([{ title: '新日程', state: 'waiting', items: null }])
    expect(data(await w.archive.list()).bots[0]).not.toHaveProperty('lists')
  })

  test('退回时列出那一版有、最近存下的没有的，写明那份什么时候读到的；不影响能退回什么', async () => {
    const { w, p } = await listed()
    const first = w.head()
    const plan = async (commit = first) => data(await w.archive.restorePlan('demo-bot', commit))
    expect((await plan()).lists).toEqual([])
    const { base } = await plan()
    p.gives('schedules', jobs(job('早上好', { at: '09:30' }), job('周报', { rule: 'weekly' })))
    data(await w.archive.edit('demo-bot', { lists: [schedules(p)] }))
    await sync(w)
    const later = await plan()
    expect(later.lists).toEqual([
      {
        title: '日程',
        items: [{ 名字: '早上好', 时间: '08:00', 开着: true }],
        latest: { read_at: '2026-12-20T08:30:00.000Z' },
      },
      { title: '工具', items: [{ 名字: 'search' }], latest: null },
    ])
    expect([later.base, later.files]).toEqual([base, []])
    expect((await plan(w.head())).lists).toEqual([])
  })

  test('超过一天没读到：提一次，标识不变；读到了、或登记里改掉了就不再提', async () => {
    const { w, p } = await listed()
    const HOUR = 60 * MINUTE
    const stale = async (hours: number) =>
      data(
        await w.archive.alerts({ from: 0, to: 0, now: w.clock.now.getTime() + hours * HOUR }),
      ).filter((a) => a.kind === 'list_stale')
    expect(await stale(48)).toEqual([])
    p.missing('schedules')
    await sync(w)
    expect(await stale(23)).toEqual([])
    const [one, ...rest] = await stale(24)
    expect([one, rest]).toEqual([
      expect.objectContaining({ list: '日程', last_success_at: '2026-12-20T08:15:00.000Z' }),
      [],
    ])
    await sync(w)
    expect((await stale(48))[0]?.key).toBe(one?.key as string)
    p.gives('schedules', jobs(job('早上好')))
    await sync(w)
    expect(await stale(48)).toEqual([])
    p.missing('schedules')
    await sync(w)
    expect(await stale(48)).toHaveLength(1)
    data(await w.archive.edit('demo-bot', { lists: [tools(p)] }))
    expect(await stale(48)).toEqual([])
  })

  test('配对：先去掉完全相同的，再按名字配；同名的按先后一一对应，多出来的算新增或去掉', () => {
    const list = (...items: Record<string, string>[]) => [{ title: '日程', source: 's', items }]
    const [a1, a2, a3, a4] = ['1', '2', '3', '4'].map((t) => ({ 名字: 'a', 时间: t }))
    const pairs = (b: unknown[], a: unknown[]) =>
      listDiffs(list(...(b as [])), list(...(a as []))).flatMap((d) =>
        d.items.map((i) => [i.before?.时间 ?? null, i.after?.时间 ?? null]),
      )
    expect(pairs([a1, a2], [a2, a3, a4])).toEqual([
      ['1', '3'],
      [null, '4'],
    ])
    expect(pairs([a1, a1], [a1])).toEqual([['1', null]])
    // 字段先后不同不算变。
    expect(pairs([a1], [{ 时间: '1', 名字: 'a' }])).toEqual([])
  })
})

describe('试读', () => {
  test('给出会存下的全部内容；没有登记、版本和状态', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    p.gives('schedules', jobs(job('早上好'), job('别人的', { bot: { id: 'demo-2' } })))
    p.gives('tools', [])
    const head = w.head()
    expect(data(await w.archive.tryLists([schedules(p), tools(p)]))).toEqual([
      { title: '日程', items: [{ 名字: '早上好', 时间: '08:00', 开着: true }] },
      { title: '工具', items: [] },
    ])
    expect(w.head()).toBe(head)
    expect(existsSync(join(w.config, 'bots'))).toBe(false)
    expect(readdirSync(join(w.home, 'state'))).not.toContain('bot-archive.json')
  })

  test('对不上就说是哪一份的哪一处，不当成空表，不带读到的内容', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    const mark = '输出里的文字'
    const at = async (output: unknown, over: Partial<BotList> = {}) => {
      p.gives('schedules', output)
      p.gives('tools', [{ id: 'search' }])
      const r = await w.archive.tryLists([tools(p), schedules(p, over)])
      if (r.ok) return 'ok'
      expect(JSON.stringify(r)).not.toContain(mark)
      const { problems } = r.error.details as { problems: { path: string; message: string }[] }
      expect(problems).toHaveLength(1)
      expect(problems[0]?.message).toStartWith('日程：')
      return problems[0]?.path
    }
    const good = job(mark)
    for (const [output, path, over] of [
      ['不是 JSON', 'command'],
      [{ result: { renamed: [good] } }, 'items'],
      [jobs(...Array.from({ length: 2000 }, (_, i) => job(`${i}`.padEnd(100, '长')))), 'items'],
      [jobs(job(fakeStripeKey())), 'items'],
      [jobs(good, { ...good, bot: undefined }), undefined],
      [jobs({ ...good, bot: undefined }, { ...good, bot: mark }), 'where'],
      [jobs(good, { ...good, name: undefined }), 'fields.名字'],
      [jobs({ ...good, name: null }), 'fields.名字'],
      [jobs({ ...good, name: { text: mark } }), 'fields.名字'],
      [jobs({ ...good, at: 2 ** 60 }), 'fields.时间'],
      [
        `{"result":{"schedules":[{"name":"a","at":1e999,"enabled":true,"bot":{"id":"demo-1"}}]}}`,
        'fields.时间',
      ],
      [jobs({ ...good, rule: [mark] }), 'optional.重复'],
      [jobs({ ...good, rule: undefined, at: 0.5, enabled: false, name: '' }), undefined],
      [[mark], 'fields.名字', { items: '', where: {} }],
    ] as [unknown, string | undefined, Partial<BotList>?][])
      expect([output, await at(output, over)]).toEqual([
        output,
        path === undefined ? 'ok' : `lists.1.${path}`,
      ])
  })

  test('几份合用一轮的输出上限；扫描用不了、中枢正在停止时各自说明', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    p.gives('schedules', jobs(job('早上好')))
    p.gives('tools', [{ id: 'x'.repeat(600) }])
    const lists = [tools(p), schedules(p)]
    const tryWith = (o: Partial<Parameters<typeof createBotArchive>[0]>) =>
      createBotArchive({ home: w.home, ...o }).tryLists(lists)
    const r = await tryWith({ progress: { limits: { bytes: 650 } } })
    expect(r).toMatchObject({ error: { details: { problems: [{ path: 'lists.1.command' }] } } })
    expect(codeOf(await tryWith({ gitleaksBin: join(w.root, 'none') }))).toBe(
      'secret_scan_unavailable',
    )
    expect(await tryWith({ progress: { signal: AbortSignal.abort() } })).toMatchObject({
      error: { kind: 'retryable', code: 'hub_busy' },
    })
    expect(codeOf(await w.archive.tryLists([tools(p), tools(p)]))).toBe('invalid_bot')
  })
})

describe('登记', () => {
  test('写回登记文件再读出来一样；写法不对、像密钥、没有文件夹的都不保存', async () => {
    const w = await world()
    const p = fakePlatform(w.root)
    const bot = (lists: BotList[], over: Partial<BotRegistration> = {}): BotRegistration => ({
      id: 'demo-bot',
      name: '示例 bot',
      root: w.bot,
      exclude: [],
      append_only: [],
      lists,
      roles: [],
      ...over,
    })
    const ok = schedules(p)
    const key = fakeStripeKey()
    const paths = async (b: BotRegistration) => {
      const r = await w.archive.add(b)
      if (r.ok) throw new Error('应当被拒')
      expect(JSON.stringify(r)).not.toContain(key)
      return (r.error.details as { problems: { path: string }[] }).problems.map((x) => x.path)
    }
    for (const [list, path] of [
      [{ ...ok, title: ' ' }, 'title'],
      [{ ...ok, command: ['relative'] }, 'command.0'],
      [{ ...ok, items: 'a..b' }, 'items'],
      [{ ...ok, fields: {} }, 'fields'],
      [{ ...ok, fields: { 名字: 'tags[].name' } }, 'fields.名字'],
      [{ ...ok, optional: { 名字: 'rule' } }, 'optional.名字'],
      [{ ...ok, title: key }, 'title'],
      [{ ...ok, command: [...ok.command, `--token=${key}`] }, 'command'],
      [{ ...ok, where: { 'bot.id': key } }, 'where'],
    ] as [BotList, string][])
      expect(await paths(bot([list]))).toEqual([`lists.0.${path}`])
    expect(await paths(bot([ok, ok]))).toEqual(['lists.1.title'])
    expect(
      await paths(bot(Array.from({ length: 6 }, (_, i) => ({ ...ok, title: `${i}` })))),
    ).toEqual(['lists'])
    const { root: _, ...noRoot } = bot([ok], { progress: p.config() })
    expect(await paths(noRoot)).toEqual(['lists'])
    expect(existsSync(join(w.config, 'bots'))).toBe(false)
    // 登记时不运行命令：先看再保存由入口把关。
    const lists = [ok, tools(p)]
    expect(data(await w.archive.add(bot(lists))).bot.lists).toEqual(lists)
    expect(data(await w.archive.show('demo-bot')).bot).toEqual(bot(lists))
    expect(data(await w.archive.edit('demo-bot', { name: '新名字' })).lists).toEqual(lists)
    expect(existsSync(join(p.dir, 'calls'))).toBe(false)
  })
})
