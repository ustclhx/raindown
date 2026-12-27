import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  answersDigest,
  BOT_SYNC_FAILURES,
  type BotAnswersConfig,
  type BotList,
  type BotListDiff,
  type BotListItem,
  type BotProgressConfig,
  fail,
  listSource,
} from '@raindown/core'
import { fileGroups } from '../src/ui/bot-views.tsx'
import { webWording } from '../src/ui/wording.tsx'
import {
  ago,
  botDetail,
  changed,
  commitOf,
  type FakeBots,
  fakeBots,
  NOW,
  version,
} from './bot-fixtures.ts'
import { currentOf, extraScripts, mainOf, navOf } from './shell-html.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 网页上 bot 的存档（add-bot-archive 2.1，design D6、D8、D10）：角色页一节、详情页、逐行差异、两个按钮。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
/** 停住的时钟："几分钟前"不随测试快慢变。 */
const clock = Object.assign(() => NOW, { peek: () => NOW, advance: () => {} })
async function setup(f: FakeBots) {
  const e = await uiEnv({ roles: true, clock, ui: () => ({ bots: f.service }) })
  envs.push(e)
  /** 取一页：顺带查可见文字的规矩、没有脚本和内联样式。 */
  const open = async (path: string, status = 200) => {
    const r = await e.get(path)
    expect(r.status).toBe(status)
    expect(webWordingProblems(r.html)).toEqual([])
    expect(extraScripts(r.html)).toEqual([])
    expect(r.html).not.toContain(' style=')
    return { ...r, text: visibleText(r.html).replace(/\s+/g, ' ') }
  }
  return { ...e, open }
}
const stateOf = (html: string, id: string) =>
  new RegExp(`data-bot-id="${id}"[\\s\\S]*?data-bot-state="([a-z]+)"`).exec(html)?.[1]

/** 列表的每一行：标识、整行的链接、标题。 */
const rowsOf = (html: string, key: 'bot-id' | 'version') =>
  [...html.matchAll(new RegExp(`<li data-${key}="([^"]*)"[^>]*>([\\s\\S]*?)</li>`, 'g'))].map(
    ([, id, row = '']) => {
      const title = /<p class="font-medium[^>]*>([\s\S]*?)<\/p>/.exec(row)?.[1] ?? ''
      return [id, /<a href="([^"]*)"/.exec(title)?.[1] ?? null, visibleText(title).trim()]
    },
  )

describe('角色页"bot 的存档"一节', () => {
  test('四种状态各一句话；登记坏了的照样列出；不进顶层导航', async () => {
    const f = fakeBots([
      botDetail('saved-bot', {
        // 自己写了不存的、隐藏的不算"没存进去"。
        skipped: [
          { path: 'AGENTS.md', reason: 'excluded', count: 1 },
          { path: '', reason: 'hidden', count: 4 },
        ],
      }),
      botDetail('skip-bot', {
        skipped: [{ path: 'notes/key.md', reason: 'secret', count: 1, rules: ['demo-rule'] }],
      }),
      botDetail('fail-bot', {
        status: { failure: 'root_unavailable', last_success_at: ago(120), consecutive_failures: 8 },
      }),
      botDetail('new-bot', {
        head: null,
        files: [],
        status: { first_attempt_at: null, last_attempt_at: null, last_success_at: null },
      }),
    ])
    f.invalid.push({ id: 'broken-bot', message: '缺少名字' })
    const e = await setup(f)
    const { html, text } = await e.open('/ui/roles')
    expect(['saved-bot', 'skip-bot', 'fail-bot', 'new-bot'].map((id) => stateOf(html, id))).toEqual(
      ['saved', 'partial', 'failed', 'never'],
    )
    expect(text).toMatch(/已存好 示例 saved-bot 3 分钟前 ?检查过 · 最近一次有改动是 3 小时前/)
    expect(text).toMatch(/有文件没存 · 1 个/)
    expect(text).toMatch(
      /存档没成功 示例 fail-bot 打不开这个 bot 的文件夹.*上次存档成功是 2 小时前/,
    )
    expect(text).toMatch(/还没存过 示例 new-bot 还没有存下内容/)
    expect(text).toMatch(/broken-bot 这个 bot 的设置读不出来，暂时不能存档：缺少名字/)
    // 每一行：标识、点过去的地址、名称；设置坏了的没有名称，也不能点。
    expect(rowsOf(html, 'bot-id')).toEqual([
      ...['saved-bot', 'skip-bot', 'fail-bot', 'new-bot'].map((id) => [
        id,
        `/ui/bots/${id}`,
        `示例 ${id}`,
      ]),
      ['broken-bot', null, 'broken-bot'],
    ])
    expect(navOf(html).some((n) => n.href.startsWith('/ui/bots'))).toBe(false)
  })

  test('没有登记：写明这是什么，给一条能照抄的命令', async () => {
    const e = await setup(fakeBots())
    const { html, text } = await e.open('/ui/roles')
    expect(html).toContain('data-empty="bots"')
    expect(html).toContain('raindown bot add demo-bot --name &quot;示例 bot&quot; --root ')
    expect(text).toContain('只有你能看')
  })

  test('没接上存档服务时没有这一节，详情页不存在', async () => {
    const e = await uiEnv({ roles: true })
    envs.push(e)
    expect((await e.get('/ui/roles')).html).not.toContain('data-section="bots"')
    expect((await e.get('/ui/bots/demo-bot')).status).toBe(404)
  })
})

test('只看平台进度的 bot：两页都写明不存档，没有文件夹、核对按钮和空着的几节；以前存过的照样能看', async () => {
  const only = (id: string, head: null | undefined) => {
    const d = botDetail(id, head === null ? { head, files: [] } : {})
    const { root: _, ...bot } = d.bot
    return { ...d, bot, skipped: [] }
  }
  const e = await setup(fakeBots([only('watcher', null), only('had-archive', undefined)]))
  const list = await e.open('/ui/roles')
  expect(stateOf(list.html, 'watcher')).toBe('none')
  expect(list.text).toContain('只看平台进度，不存档')
  // 核对为空以后手动去掉了文件夹：旧的失败还在，也不让人确认清空。
  const emptied = only('was-emptied', null)
  emptied.status.failure = 'emptied'
  const left = await setup(fakeBots([emptied]))
  expect((await left.open('/ui/bots/was-emptied')).html).not.toContain('accept-empty')
  const sections = (html: string) => [...html.matchAll(/data-section="([a-z]+)"/g)].map((m) => m[1])
  const page = await e.open('/ui/bots/watcher')
  expect(page.text).toContain('只看平台进度，不存档')
  expect([page.text.includes('文件夹'), page.html.includes('/sync"')]).toEqual([false, false])
  expect(sections(page.html)).toEqual(['settings'])
  expect(sections((await e.open('/ui/bots/had-archive')).html)).toEqual([
    'files',
    'history',
    'settings',
  ])
})

describe('详情页', () => {
  test('写明现在存着什么、没存什么和为什么、历史版本；对应的角色能点过去', async () => {
    const f = fakeBots([
      botDetail('demo-bot', {
        bot: { append_only: ['MEMORY.md', 'notes/a.md'], roles: ['helper', 'gone-role'] },
        files: [
          { path: 'MEMORY.md', sha256: 'a'.repeat(64), bytes: 2048 },
          { path: '技能/说明 一.md', sha256: 'b'.repeat(64), bytes: 10 },
        ],
        skipped: [
          { path: 'notes/key.md', reason: 'secret', count: 1, rules: ['demo-rule'] },
          { path: '', reason: 'secret', count: 2 },
          { path: 'img', reason: 'not_text', count: 7 },
        ],
      }),
    ])
    f.versions.set('demo-bot', [
      version(5, [changed('MEMORY.md'), changed('SOUL.md')]),
      version(4, []),
      version(3, [
        { path: 'a.md', change: 'added', added_lines: 1, deleted_lines: 0 },
        ...['1', '2', '3', '4'].map((n) => ({
          path: `old-${n}.md`,
          change: 'deleted' as const,
          added_lines: 0,
          deleted_lines: 1,
        })),
      ]),
      version(2, [{ path: 'MEMORY.md', change: 'added', added_lines: 9, deleted_lines: 0 }]),
    ])
    const e = await setup(f)
    const { html, text } = await e.open('/ui/bots/demo-bot')
    expect(html).toContain('<title>示例 demo-bot 的存档 · Raindown</title>')
    const to = (n: number) => `/ui/bots/demo-bot/versions/${commitOf(n)}`
    expect(rowsOf(html, 'version')).toEqual([
      [commitOf(5), to(5), '改了 2 个文件：MEMORY.md、SOUL.md'],
      [commitOf(4), to(4), '存着的文件没变，只是没存进去的有变化'],
      [commitOf(3), to(3), '新增 1 个文件：a.md；删了 4 个文件：old-1.md、old-2.md、old-3.md 等'],
      [commitOf(2), to(2), '第一次存下，共 1 个文件：MEMORY.md'],
    ])
    expect(currentOf(html)).toEqual(['bot 和角色'])
    expect(html).toMatch(/<code[^>]*>技能\/说明 一.md<\/code>/)
    expect(html).toMatch(
      /只能补行的文件<[\s\S]*?<code[^>]*>MEMORY.md<\/code>、<code[^>]*>notes\/a.md<\/code>[\s\S]*?平台会/,
    )
    expect(html).toMatch(/<code[^>]*>notes\/key.md<\/code>（疑似包含密钥，已跳过）/)
    expect(text).toContain('文件名本身像密钥，不在这里写出来：2 个')
    expect(html).toMatch(/<code[^>]*>img<\/code>：7 个/)
    // 只有个数变了不另存一版：写明是哪时候的个数。
    expect(text).toContain('7 个（上次存版时）：')
    expect(text).not.toContain('3 个（上次存版时）')
    expect(html).toContain('href="/ui/roles/helper"')
    expect(text).toContain('gone-role（已经不在了）')
    expect(text).toContain('改了 2 个文件：MEMORY.md、SOUL.md')
    expect(text).toContain('存着的文件没变，只是没存进去的有变化')
    expect(text).toContain('新增 1 个文件：a.md；删了 4 个文件：old-1.md、old-2.md、old-3.md 等')
    expect(text).toContain('第一次存下，共 1 个文件：MEMORY.md')
    expect(html).toContain(`href="/ui/bots/demo-bot/versions/${commitOf(5)}"`)
  })

  test('角色的设置读不出来，不说成角色不在了', async () => {
    const e = await setup(
      fakeBots([botDetail('demo-bot', { bot: { roles: ['helper', 'broken-role', 'gone-role'] } })]),
    )
    writeFileSync(join(e.home, 'config/principals/broken-role.yaml'), 'name: [')
    const { html, text } = await e.open('/ui/bots/demo-bot')
    expect(html).toMatch(/<a href="\/ui\/roles\/helper"[^>]*>写作助手<\/a>/)
    expect(text).toMatch(/写作助手 broken-role（设置读不出来） ?gone-role（已经不在了）/)
  })

  test('存着的文件按用处分组；一组多了先收起来', () => {
    const files = [
      ...['SOUL.md', 'MEMORY.md', 'memory/a.md', 'memory-notes.md', 'skills/x/SKILL.md', 'a/b.md'],
      ...['memoryless/c.md'],
    ].map((path) => ({ path, sha256: '', bytes: 1 }))
    expect(fileGroups(files).map((g) => [g.title, g.files.map((f) => f.path)])).toEqual([
      ['人设和说明', ['SOUL.md']],
      ['记忆', ['MEMORY.md', 'memory/a.md', 'memory-notes.md']],
      ['技能', ['skills/x/SKILL.md']],
      ['其他文件', ['a/b.md', 'memoryless/c.md']],
    ])
  })

  test('能不能在平台上签收：没登记的不提；登记了没确认、启用了、和别的 bot 撞了角色，各自写明', async () => {
    const answers: BotAnswersConfig = {
      read: ['/bin/demo', '{item}'],
      read_after: ['/bin/demo', '{item}', '{after}'],
      records: '',
      fields: {
        ...{ id: 'id', at: 'at', questions: 'q[]', prompt: 'p' },
        ...{ options: 'o[]', label: 'l', answers: 'a', text: 't' },
      },
      owner: { at: 'actor', only: { kind: ['owner'] } },
    }
    const progress: BotProgressConfig = {
      platform: '示例平台',
      open: ['/bin/demo'],
      recent: ['/bin/demo'],
      items: '',
      fields: { id: 'id', title: 't', status: 's', updated_at: 'at' },
      status: { open: 'doing' },
      answers,
    }
    const f = fakeBots([
      botDetail('plain-bot'),
      botDetail('demo-bot', { bot: { roles: ['helper'], progress } }),
    ])
    const e = await setup(f)
    const state = async (id = 'demo-bot') =>
      /data-sign-off="(\w+)"/.exec((await e.open(`/ui/bots/${id}`)).html)?.[1]
    expect(await state('plain-bot')).toBeUndefined()
    expect(await state()).toBe('unconfirmed')
    const { bot } = f.bots.get('demo-bot') ?? botDetail('demo-bot')
    bot.progress = {
      ...progress,
      answers: { ...answers, confirmed: { digest: answersDigest(bot), at: ago(1) } },
    }
    expect(await state()).toBe('on')
    expect((await e.open('/ui/bots/demo-bot')).text).toContain(
      '含外部内容的任务仍在 Raindown 里签收',
    )
    f.bots.set('other-bot', botDetail('other-bot', { bot: { roles: ['helper'], progress } }))
    expect(await state()).toBe('off')
    f.service.list = async () => fail('failure', 'config_invalid', '读不出来')
    expect(await state()).toBe('unknown')
  })

  test('历史一页 30 个，新的在前，能翻到更早的再回来', async () => {
    const f = fakeBots([botDetail('demo-bot')])
    f.versions.set(
      'demo-bot',
      Array.from({ length: 65 }, (_, i) => version(100 - i, [changed(`f${i}.md`)], i)),
    )
    const e = await setup(f)
    const seen: string[] = []
    let path: string | undefined = '/ui/bots/demo-bot'
    const sizes: number[] = []
    while (path) {
      const { html } = await e.open(path)
      const found = [...html.matchAll(/data-version="([0-9a-f]+)"/g)].map((m) => m[1] as string)
      sizes.push(found.length)
      seen.push(...found)
      expect(html.includes('data-page="newest"')).toBe(sizes.length > 1)
      path = /href="([^"#]+)#history" data-page="older"/.exec(html)?.[1]
    }
    expect(sizes).toEqual([30, 30, 5])
    expect(seen).toEqual(Array.from({ length: 65 }, (_, i) => commitOf(100 - i)))
    await e.open(`/ui/bots/demo-bot?before=${commitOf(999)}`, 404)
    await e.open('/ui/bots/demo-bot?before=--all', 404)
  })

  test('翻页时历史读不出来：说实际的故障、保留状态码，不说成没有这一版', async () => {
    const f = fakeBots([botDetail('demo-bot')])
    const e = await setup(f)
    f.service.history = async () => fail('failure', 'git_failed', '读不出存档的历史')
    const broken = await e.open(`/ui/bots/demo-bot?before=${commitOf(5)}`, 500)
    expect(broken.text).toContain('读不出存档的历史')
    expect(broken.text).not.toContain('找不到这一版')
    f.service.history = async () => fail('retryable', 'hub_busy', '正在停止')
    await e.open(`/ui/bots/demo-bot?before=${commitOf(5)}`, 503)
  })

  test('确认清空时读不到当前状态：返回失败页，一次也不核对', async () => {
    const f = fakeBots([botDetail('demo-bot', { status: { failure: 'emptied' } })])
    const e = await setup(f)
    f.next = { commit: commitOf(8) }
    await e.open('/ui/bots/demo-bot')
    f.service.show = async () => fail('failure', 'git_failed', '读不出存档')
    const r = await e.post('/ui/bots/demo-bot/accept-empty')
    expect([r.status, f.syncs]).toEqual([500, []])
    expect(webWordingProblems(r.html)).toEqual([])
    expect(visibleText(r.html)).toContain('读不出存档。这次什么都没做。请回到这个 bot 的存档页刷新')
  })

  test('"确认是我清空的"只在清空那种失败时出现，别的状态都没有；每种失败都写明怎么办', async () => {
    const f = fakeBots([botDetail('demo-bot')])
    const e = await setup(f)
    const bot = f.bots.get('demo-bot')
    if (!bot) throw new Error('没有 bot')
    for (const failure of [null, ...BOT_SYNC_FAILURES]) {
      bot.status.failure = failure
      const { html, text } = await e.open('/ui/bots/demo-bot')
      expect([failure, html.includes('accept-empty')]).toEqual([failure, failure === 'emptied'])
      expect(html).toContain('action="/ui/bots/demo-bot/sync"')
      expect(text.includes('存档没成功')).toBe(failure !== null)
    }
  })

  test('存档没成功：成功过的才说"上次存档成功时没有"，从没成功过的不虚构一次成功', async () => {
    const failing = (id: string, last_success_at: string | null) =>
      botDetail(id, {
        ...(last_success_at === null ? { head: null, files: [] } : {}),
        status: { failure: 'root_unavailable', last_success_at },
      })
    const e = await setup(fakeBots([failing('demo-new', null), failing('demo-old', ago(120))]))
    const skipped = async (id: string) =>
      visibleText(
        /<section [^>]*data-section="skipped"[\s\S]*?<\/section>/.exec(
          (await e.open(`/ui/bots/${id}`)).html,
        )?.[0] ?? '',
      )
    const fresh = await skipped('demo-new')
    expect(fresh).toContain('还没有成功存过')
    expect(fresh).not.toContain('上次存档成功')
    expect(await skipped('demo-old')).toContain('上次存档成功时没有')
  })

  test('现在存档：有改动、没改动、没成功各自看得出来；确认清空只在还是清空时才生效', async () => {
    const f = fakeBots([botDetail('demo-bot')])
    const e = await setup(f)
    const press = async (action: string, handmade = false) => {
      const r = await e.post(`/ui/bots/demo-bot/${action}`, {}, { handmade })
      expect(r.status).toBe(303)
      return (await e.open(r.location ?? '')).text
    }
    f.next = { commit: commitOf(7) }
    expect(await press('sync')).toContain('有改动，已经存成新的一版')
    f.next = { commit: null }
    expect(await press('sync')).toContain('没有新的改动')
    // 旧页面上的确认按钮：现在不是清空，不能带着确认去核对。
    f.syncs = []
    await press('accept-empty', true)
    expect(f.syncs).toEqual([])
    f.next = { failure: 'emptied' }
    const emptied = await press('sync')
    expect(emptied).toContain('刚刚存了一次，没有成功')
    expect(emptied).toContain('确认是我清空的')
    // 根本没开始核对（Raindown 正在停）：不能说成"刚刚存了一次"。
    const { sync } = f.service
    f.service.sync = async () => fail('retryable', 'hub_busy', '中枢正在停止，这次没有存档')
    const busy = await e.post('/ui/bots/demo-bot/sync')
    expect([busy.status, busy.html.includes('刚刚存了一次')]).toEqual([503, false])
    expect(webWordingProblems(busy.html)).toEqual([])
    f.service.sync = sync
    f.next = { commit: commitOf(8) }
    await press('accept-empty')
    expect(f.syncs).toEqual([
      { id: 'demo-bot', acceptEmpty: false },
      { id: 'demo-bot', acceptEmpty: true },
    ])
  })
})

describe('某一版的逐行差异', () => {
  test('加的、删的除颜色外有记号和文字；文件名和内容里的 HTML、图片、链接都只是文字', async () => {
    const f = fakeBots([botDetail('demo-bot')])
    const evil = '<script>alert(1)</script><img src=x onerror=alert(1)>'
    const markdown = '![图](https://example.invalid/a.png) [点我](javascript:alert(1))'
    f.versions.set('demo-bot', [version(5, [changed(`${evil}.md`)])])
    f.diffs.set(commitOf(5), [
      {
        ...changed(`${evil}.md`),
        truncated: false,
        hunks: [
          [
            { kind: 'same', text: '\t没变 \u202e反过来' },
            { kind: 'deleted', text: '旧的一行' },
            { kind: 'added', text: evil },
            { kind: 'added', text: markdown },
          ],
          [{ kind: 'same', text: '另一段' }],
        ],
      },
    ])
    const e = await setup(f)
    for (const path of ['/ui/bots/demo-bot', `/ui/bots/demo-bot/versions/${commitOf(5)}`]) {
      const { html } = await e.open(path)
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(mainOf(html)).not.toContain('<img')
      expect(html).not.toMatch(/(?:href|src)="(?:javascript|https?):/)
    }
    const { html, text } = await e.open(`/ui/bots/demo-bot/versions/${commitOf(5)}`)
    expect([...html.matchAll(/data-op="(\w+)"/g)].map((m) => m[1])).toEqual([
      'same',
      'del',
      'add',
      'add',
      'same',
    ])
    expect(html).toContain('![图](https://example.invalid/a.png)')
    expect(text).toContain('加上：')
    expect(text).toContain('删掉：')
    expect(text).toContain('中间没变的行省略了')
    expect(html).toContain('\\u{202e}')
    expect(html).toContain('\t没变')
  })

  test('太大的一版：先放得下的照样显示，放不下的只写名字，并给取出的命令', async () => {
    const f = fakeBots([botDetail('demo-bot')])
    const big = Array.from({ length: 5000 }, () => ({ kind: 'added' as const, text: '一行' }))
    f.versions.set('demo-bot', [version(5, [changed('big.md'), changed('small.md')])])
    f.diffs.set(commitOf(5), [
      { ...changed('big.md'), truncated: false, hunks: [big] },
      { ...changed('small.md'), truncated: false, hunks: [[{ kind: 'added', text: '小文件' }]] },
    ])
    const e = await setup(f)
    const { html } = await e.open(`/ui/bots/demo-bot/versions/${commitOf(5)}`)
    expect(html.match(/data-op=/g)?.length).toBe(1)
    expect(html).toContain('big.md')
    expect(html).toContain('小文件')
    expect(html).toContain(`raindown bot export demo-bot --version ${commitOf(5)}`)
  })

  test('不存在的 bot 和版本是 404', async () => {
    const e = await setup(fakeBots([botDetail('demo-bot')]))
    await e.open('/ui/bots/nope', 404)
    await e.open(`/ui/bots/demo-bot/versions/${commitOf(9)}`, 404)
    await e.open('/ui/bots/demo-bot/versions/HEAD', 404)
  })
})

describe('平台上的清单', () => {
  const list = (title: string): BotList => ({
    title,
    command: ['/usr/bin/true'],
    items: '',
    fields: { 名字: 'name' },
  })
  const [plans, tools, fresh] = ['日程', '工具', '新加的'].map(list) as [BotList, BotList, BotList]
  const stored = (l: BotList, items: BotListItem[]) => ({
    title: l.title,
    source: listSource(l),
    items,
  })
  const read = (l: BotList, o: { failed_since?: string; reason?: string } = {}) => ({
    source: listSource(l),
    title: l.title,
    last_success_at: ago(60),
    failed_since: null,
    reason: null,
    ...o,
  })

  test('没登记清单的 bot，详情页一个字都不多', async () => {
    const e = await setup(fakeBots([botDetail('demo-bot')]))
    const { html, text } = await e.open('/ui/bots/demo-bot')
    expect([html.includes('data-section="lists"'), text.includes('清单')]).toEqual([false, false])
  })

  test('每份的内容和读到的时间；没读到的写明原因和内容是哪时候的；长的折起来；只按文字显示', async () => {
    const long = `${'长'.repeat(300)}<img src=x>`
    const f = fakeBots([
      botDetail('demo-bot', {
        bot: { lists: [plans, tools, fresh] },
        status: {
          lists: [
            read(plans, { failed_since: ago(30), reason: '平台的程序报错退出了。' }),
            read(tools),
          ],
        },
        lists: [
          stored(plans, [{ 名字: '早上好', 开着: false, 说明: long }]),
          stored(
            tools,
            Array.from({ length: 30 }, (_, i) => ({ 名字: `t${i}` })),
          ),
        ],
      }),
    ])
    const e = await setup(f)
    const { html, text } = await e.open('/ui/bots/demo-bot')
    const part = (state: string) =>
      new RegExp(`data-list="${state}"[\\s\\S]*?(?=data-list=|</section>)`).exec(html)?.[0] ?? ''
    expect(text).toMatch(
      /从 \S+ \S+ 起一直没读到。 ?平台的程序报错退出了。下面 1 项是 \S+ \S+ 读到的/,
    )
    const folded = (html: string, summary: string) =>
      new RegExp(`<details([^>]*)><summary[^>]*>(?:<svg[\\s\\S]*?</svg>)?${summary}`).exec(
        html,
      )?.[1]
    expect(folded(part('failed'), '日程（')).toContain(' open=""')
    expect(part('failed')).toMatch(/<code[^>]*>否<\/code>/)
    expect(folded(part('failed'), '说明：<code[^>]*>长{40}…</code>')).not.toContain(' open=""')
    expect(part('failed')).toContain('&lt;img src=x&gt;')
    expect(part('read')).toContain('30 项，1 小时前读到')
    expect(folded(part('read'), '工具（')).not.toContain(' open=""')
    expect(part('waiting')).toContain('还没读过，下次存档时会读')
  })

  test('历史和某一版写明清单怎么变的，不说成文件没变；前后逐项列出，太多的给出看全的命令', async () => {
    const f = fakeBots([botDetail('demo-bot')])
    const diff = (o: Partial<BotListDiff>): BotListDiff => ({
      title: '日程',
      change: 'changed',
      source_changed: false,
      added: 0,
      changed: 1,
      deleted: 0,
      names: ['早上好'],
      items: [
        {
          before: { 名字: '早上好', 时间: '08:00', 开着: true },
          after: { 名字: '早上好', 时间: '09:30', 开着: true },
        },
      ],
      ...o,
    })
    const put = (n: number, d: BotListDiff) => {
      f.listDiffs.set(commitOf(n), [d])
      const { items: _, ...change } = d
      return { ...version(n, []), lists: [change] }
    }
    const big = Array.from({ length: 5000 }, (_, i) => ({ before: null, after: { 名字: `${i}` } }))
    f.versions.set('demo-bot', [
      put(5, diff({})),
      put(4, diff({ source_changed: true })),
      put(3, diff({ change: 'added', changed: 0, added: 5000, items: big })),
    ])
    const e = await setup(f)
    const { text } = await e.open('/ui/bots/demo-bot')
    expect(text).toContain('“日程”改了 1 项（早上好）')
    expect(text).toContain(
      '改过“日程”的读取设置，读到的内容也不同：改了 1 项（早上好）。不一定是平台上变了',
    )
    expect(text).not.toContain('存着的文件没变')
    const one = await e.open(`/ui/bots/demo-bot/versions/${commitOf(5)}`)
    const ops = [...one.html.matchAll(/data-op="(\w+)"[\s\S]*?<code[^>]*>([^<]*)/g)]
    expect(ops.map((m) => [m[1], m[2]])).toEqual([
      ['same', '名字：早上好'],
      ['del', '时间：08:00'],
      ['add', '时间：09:30'],
    ])
    expect(one.text).toContain('行首“+”是加上的')
    const many = await e.open(`/ui/bots/demo-bot/versions/${commitOf(3)}`)
    expect(many.html).not.toContain('data-op=')
    expect(many.html).toContain(`raindown bot diff demo-bot --version ${commitOf(3)}`)
  })
})

test('未登录看不到任何 bot；未登录和跨站的提交都被拒，不会核对', async () => {
  const f = fakeBots([
    botDetail('demo-bot', { bot: { name: '不该露出的名字' }, status: { failure: 'emptied' } }),
  ])
  f.versions.set('demo-bot', [version(5, [changed('MEMORY.md')])])
  const e = await setup(f)
  for (const path of [
    '/ui/roles',
    '/ui/bots/demo-bot',
    '/ui/bots/nope',
    `/ui/bots/demo-bot/versions/${commitOf(5)}`,
  ]) {
    const r = await e.get(path, { cookie: null })
    expect([path, r.status]).toEqual([path, 401])
    expect(r.html).not.toContain('不该露出的名字')
  }
  for (const action of ['sync', 'accept-empty']) {
    const url = `/ui/bots/demo-bot/${action}`
    expect((await e.post(url, {}, { cookie: null })).status).toBe(401)
    expect((await e.post(url, {}, { origin: null })).status).toBe(403)
    expect((await e.post(url, {}, { origin: 'https://example.invalid' })).status).toBe(403)
  }
  expect(f.syncs).toEqual([])
})

test('换容量单位：只换普通文字里跟在数字后的，反引号里的原文和名字里的字母不动', () => {
  expect(webWording('请打开 `MiBot/9 KiB.md`，超过 256 KiB，一共 32MiB')).toBe(
    '请打开 `MiBot/9 KiB.md`，超过 256 KB，一共 32MB',
  )
  expect(webWording('MiBot 的 KiB.md')).toBe('MiBot 的 KiB.md')
})
