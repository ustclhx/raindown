import { afterEach, describe, expect, test } from 'bun:test'
import { type BotRestoreFile, type BotRestorePlan, fail, ok } from '@raindown/core'
import { botDetail, changed, commitOf, fakeBots, NOW, version } from './bot-fixtures.ts'
import type { FillOptions } from './browser-form.ts'
import { extraScripts, mainOf } from './shell-html.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 网页上把 bot 的文件恢复到某一版（add-bot-restore D6）：看、选、展开、确认、写和没做成的几种。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
const clock = Object.assign(() => NOW, { peek: () => NOW, advance: () => {} })
const URL_ = `/ui/bots/demo-bot/versions/${commitOf(5)}/restore`
const ORIGINALS = '/tmp/bots/demo-bot/.raindown-restore-1'

const file = (path: string, o: Partial<BotRestoreFile> = {}): BotRestoreFile => ({
  path,
  state: 'differs',
  blocked: null,
  whole: true,
  lines: [],
  hunks: [[{ kind: 'added', text: `${path} 的旧内容` }]],
  truncated: false,
  ...o,
})
const LINES = [
  { line: 3, text: '香蕉', after: 2 },
  { line: 4, text: '樱桃', after: 2 },
  { line: 9, text: '梨', after: null },
]
/** 序号：0 只能补行，1 两种都行，2 没有了，3 太长，4 不能选，5 只能补行又没有能补的。 */
const FILES: BotRestoreFile[] = [
  file('MEMORY.md', { whole: false, lines: LINES }),
  file('SOUL.md', {
    lines: LINES,
    hunks: [
      [
        { kind: 'deleted', text: '新加的' },
        { kind: 'added', text: '香蕉' },
      ],
    ],
  }),
  file('skills/run.sh', { state: 'missing' }),
  file('long.md', { truncated: true }),
  file('key.md', { blocked: 'secret', whole: false, hunks: [] }),
  file('done.md', { whole: false }),
]

async function setup(files = FILES, over: Partial<BotRestorePlan> = {}) {
  const f = fakeBots([botDetail('demo-bot')])
  f.versions.set('demo-bot', [version(5, [changed('MEMORY.md')])])
  f.plan = (path) => ({
    id: 'demo-bot',
    commit: commitOf(5),
    base: 'base-1',
    lists: [],
    leftover: null,
    files:
      path === undefined
        ? files
        : files
            .filter((x) => x.path === path)
            .map((x) => ({ ...x, truncated: false, hunks: [[{ kind: 'added', text: '全文' }]] })),
    ...over,
  })
  const e = await uiEnv({ roles: true, clock, ui: () => ({ bots: f.service }) })
  envs.push(e)
  const checked = (r: { status: number; html: string }, status: number) => {
    expect(r.status).toBe(status)
    expect(webWordingProblems(r.html)).toEqual([])
    expect(extraScripts(r.html)).toEqual([])
    expect(r.html).not.toContain(' style=')
    return { html: r.html, text: visibleText(r.html).replace(/\s+/g, ' ') }
  }
  return {
    ...e,
    f,
    open: async (path = URL_, status = 200) => checked(await e.get(path), status),
    send: async (fields: Record<string, string | string[]>, status = 200, o: FillOptions = {}) =>
      checked(await e.post(URL_, { base: 'base-1', ...fields }, o), status),
  }
}
const card = (html: string, i: number) =>
  new RegExp(`<article id="f-${i}"[\\s\\S]*?</article>`).exec(html)?.[0] ?? ''
const writing = { do: 'write', 'mode.2': 'whole' }

test('写明平台上的清单不会跟着恢复，列出要自己照着改的和是跟几点读到的比；没有清单的 bot 不提', async () => {
  const none = await setup()
  expect((await none.open()).html).not.toContain('data-section="lists"')
  const lists = [
    {
      title: '日程',
      items: [{ 名字: '早上好', 时间: '08:00' }],
      latest: { read_at: '2026-12-23T03:00:00.000Z' },
    },
    { title: '工具', items: [{ 名字: 'search' }], latest: null },
  ]
  for (const files of [FILES, []]) {
    const { html, text } = await (await setup(files, { lists })).open()
    expect(text).toContain('平台上的日程、工具这些不会跟着变')
    expect(text).toMatch(/拿来比的是 2026-12-23 \d\d:00 读到的内容，平台上现在可能又变了/)
    expect(text).toContain('最近存下的一版里没有这份清单')
    expect(html).toMatch(/<code[^>]*>08:00<\/code>/)
  }
  // 登记了清单、内容一样：只说一句。
  const same = await setup()
  same.f.bots.set(
    'demo-bot',
    botDetail('demo-bot', {
      bot: { lists: [{ title: '日程', command: ['/x'], items: '', fields: { 名字: 'name' } }] },
    }),
  )
  const { html } = await same.open()
  expect(html).toContain('data-section="lists"')
  expect(html).not.toContain('data-list-gone')
})

describe('看和选', () => {
  test('从某一版的页面进来；什么都没有预先选中；不能选的写明原因，没看全的没有选项', async () => {
    const e = await setup()
    expect((await e.open(`/ui/bots/demo-bot/versions/${commitOf(5)}`)).html).toContain(
      `href="${URL_}"`,
    )
    const { html, text } = await e.open()
    // 唯一带 checked 的是"不恢复"。
    expect([...html.matchAll(/<input[^>]*checked[^>]*>/g)].map((m) => m[0])).toEqual([
      expect.stringContaining('type="radio" name="mode.1" value=""'),
    ])
    expect(card(html, 0)).not.toContain('value="whole"')
    expect(card(html, 0)).toContain('要到平台上去掉')
    expect(visibleText(card(html, 0)).replace(/\s+/g, ' ')).toMatch(
      /放在现在的第 2 行后面： .*放在文件末尾：/,
    )
    // 能补的行跟在"只补缺的行"后面，选中它才露出来。
    expect(card(html, 1)).toMatch(
      /data-mark="lines"[\s\S]*<fieldset data-lines="" class="[^"]*without-lines:hidden/,
    )
    expect(card(html, 2)).toContain('恢复这个文件')
    expect(card(html, 3)).toContain('value="expand:3"')
    expect(card(html, 3)).not.toContain('name="mode.3"')
    expect(card(html, 4)).toContain('像是有密钥')
    expect(card(html, 4)).not.toContain('<input')
    expect(card(html, 5)).toContain('没有能补的行')
    expect(text).toContain('没选的不会动')
    expect(e.f.restores).toEqual([])
  })

  test('展开一个文件：给出全文、能选了，别的已经选的还在；一页放不下的同样要先展开', async () => {
    const big = file('big.md', {
      hunks: [Array.from({ length: 5000 }, () => ({ kind: 'added' as const, text: '一行' }))],
    })
    const e = await setup([...FILES, big])
    expect(card((await e.open()).html, 6)).toContain('value="expand:6"')
    await e.send({ do: 'expand:6' })
    const { html } = await e.send({
      do: 'expand:3',
      seen: '6',
      line: ['0:4', '1:3'],
      'mode.1': 'lines',
    })
    expect(card(html, 3)).toContain('全文')
    expect(card(html, 3)).toContain('name="mode.3" value="whole"')
    expect(card(html, 6)).toContain('name="mode.6"')
    expect(html.match(/name="seen" value="[36]"/g)).toHaveLength(2)
    for (const [i, value] of [
      [0, '0:4'],
      [1, '1:3'],
      [1, 'lines'],
    ] as const) {
      expect(card(html, i)).toMatch(new RegExp(`value="${value}" checked`))
    }
  })

  test('长的差异收起来，写明多了几行；没有的那一边不写“0 行”', async () => {
    const rows = (kind: 'added' | 'deleted', n: number) =>
      Array.from({ length: n }, (_, i) => ({ kind, text: `第 ${i} 行` }))
    const e = await setup([
      file('a.md', { hunks: [rows('added', 30)] }),
      file('b.md', { hunks: [rows('deleted', 30)] }),
      file('c.md', { hunks: [[...rows('added', 20), ...rows('deleted', 10)]] }),
    ])
    const { text } = await e.open()
    expect(text.match(/看不同的地方（[^）]*）/g)).toEqual([
      '看不同的地方（那一版多 30 行）',
      '看不同的地方（现在多 30 行）',
      '看不同的地方（那一版多 20 行，现在多 10 行）',
    ])
    const whole = { 'mode.0': 'whole', 'mode.1': 'whole', 'mode.2': 'whole' }
    const confirm = await e.send({ do: 'review', ...whole })
    expect(confirm.text.match(/看会变的地方（[^）]*）/g)).toEqual([
      '看会变的地方（加回 30 行）',
      '看会变的地方（去掉 30 行）',
      '看会变的地方（加回 20 行，去掉 10 行）',
    ])
  })

  test('没看全的硬塞进来也不算选了；没选、选了补行却没勾行，留在原页说明', async () => {
    const e = await setup()
    const none = await e.send(
      { do: 'write', 'mode.3': 'whole', 'mode.4': 'whole', line: '5:1' },
      400,
      { handmade: true },
    )
    expect(none.text).toContain('还没有选要恢复的文件')
    const half = await e.send({ do: 'review', 'mode.1': 'lines', 'mode.2': 'whole' }, 400)
    expect(card(half.html, 1)).toContain('还没有勾要补哪几行')
    expect(card(half.html, 2)).toMatch(/value="whole" checked/)
    expect(e.f.restores).toEqual([])
  })

  test('没有要恢复的；上次没做完的写明原件在哪；没登记文件夹的没有入口', async () => {
    const e = await setup([], { leftover: ORIGINALS })
    const { html, text } = await e.open()
    expect(html).toContain('data-restore="none"')
    expect(text).toContain('没有要恢复的')
    expect(html).toContain(`>${ORIGINALS}</code>`)
    expect(html).not.toContain('data-form="restore"')
    const bot = e.f.bots.get('demo-bot')
    if (bot) delete bot.bot.root
    expect((await e.open(`/ui/bots/demo-bot/versions/${commitOf(5)}`)).html).not.toContain(URL_)
  })
})

describe('确认和写', () => {
  test('确认页写明每个文件怎么换、请等 bot 停下；确认了才写，只写选中的', async () => {
    const e = await setup()
    const picked = { 'mode.1': 'whole', 'mode.2': 'whole', 'mode.3': 'whole', line: ['0:3', '0:9'] }
    await e.send({ do: 'expand:3' })
    const { html, text } = await e.send({ do: 'review', seen: '3', ...picked })
    expect(text).toContain('确认恢复 4 个文件')
    expect(text).toContain('补上 2 行，现在的内容都留着')
    expect(text).toContain('现在有、那一版没有的 1 行会去掉')
    expect(text).toContain('请等 bot 停下手上的活再点')
    expect(text).toMatch(/会改 示例 demo-bot 的文件夹.*只动下面 4 个文件/)
    expect(html).toContain('>/tmp/bots/demo-bot</code>')
    expect(text).toContain('现在没有这个文件，会恢复回来')
    expect(e.f.restores).toEqual([])
    // 照确认页上的表单原样提交。
    const fields: Record<string, string[]> = {}
    for (const [, name, value] of html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
      fields[name as string] = [...(fields[name as string] ?? []), value as string]
    }
    const back = await e.send({ ...fields, do: 'edit' })
    expect(card(back.html, 0)).toMatch(/value="0:9" checked/)
    await e.send({ do: 'review', seen: '3', ...picked })
    const done = await e.send({ ...fields, do: 'write' })
    expect(e.f.restores).toEqual([
      {
        id: 'demo-bot',
        commit: commitOf(5),
        base: 'base-1',
        files: [
          { path: 'MEMORY.md', lines: [3, 9] },
          { path: 'SOUL.md' },
          { path: 'skills/run.sh' },
          { path: 'long.md' },
        ],
      },
    ])
    expect(done.text).toContain('已恢复 4 个文件')
    expect(done.text).toContain('已经存成新的一版')
    expect(done.text).not.toContain('生效')
  })

  test('没存成一版、和最近一版一样、要重新允许运行，各自说清', async () => {
    const e = await setup()
    const common = { files: ['skills/run.sh'], not_executable: ['skills/run.sh'], commit: null }
    e.f.restored = () => ok({ ...common, saved: 'failed', originals: ORIGINALS })
    const unsaved = await e.send(writing)
    expect(unsaved.text).toMatch(/还没存成新的一版 ?稍后会自动再存/)
    expect(unsaved.html).toContain(`>${ORIGINALS}</code>`)
    expect(unsaved.text).toContain('重新允许它们运行')
    e.f.restored = () => ok({ ...common, saved: 'same', originals: null })
    const same = await e.send(writing)
    expect(same.text).toContain('和最近存的一版一样')
    expect(same.text).not.toContain('原件')
    e.f.restored = () =>
      ok({ ...common, saved: 'new', commit: 'c'.repeat(40), originals: ORIGINALS })
    const kept = await e.send(writing)
    expect(kept.text).toContain('换的时候 bot 又写了内容')
    expect(kept.html).toContain(`>${ORIGINALS}</code>`)
  })

  test('bot 的文件夹被挪动过：三种情况都只写原件文件夹的名字，并说明按名字去找', async () => {
    const e = await setup()
    const originals = ORIGINALS.slice(ORIGINALS.lastIndexOf('/') + 1)
    const common = { files: ['SOUL.md'], not_executable: [], commit: null, originals }
    for (const result of [
      ok({ ...common, saved: 'failed' as const }),
      ok({ ...common, saved: 'same' as const }),
      fail('failure', 'bot_restore_partial', 'x', { left: ['SOUL.md'], originals }),
    ]) {
      e.f.restored = () => result
      const { html, text } = await e.send(writing, result.ok ? 200 : 500)
      expect(html).toContain(`>${originals}</code>`)
      expect(text).toContain('被挪动过，请在电脑上按这个文件夹名去找')
    }
  })

  test('名字像是有密钥的：说有这样的文件，不能选；编出来的选择也不算', async () => {
    const e = await setup([file('', { blocked: 'secret', whole: false, hunks: [] })])
    const { html, text } = await e.open()
    expect(text).toContain('有文件的名字像是有密钥')
    expect(text).toContain('也不能恢复')
    expect(html).not.toMatch(/type="(checkbox|radio)"|value="(review|expand)/)
    await e.send({ do: 'write', base: 'base-1', seen: '0', 'mode.0': 'whole' }, 400, {
      handmade: true,
    })
    expect(e.f.restores).toEqual([])
  })

  test('看过之后变了：哪一步都停下重看，选过的不留；写的时候才变也不说成换了', async () => {
    const e = await setup()
    for (const step of ['expand:3', 'review', 'write', 'edit']) {
      const r = await e.send({ do: step, base: 'base-0', 'mode.2': 'whole' }, 409)
      expect(r.text).toContain('在你看过之后变了')
      expect(r.html).not.toMatch(/value="whole" checked/)
      expect(r.html).toContain('name="base" value="base-1"')
    }
    expect(e.f.restores).toEqual([])
    e.f.restored = () => fail('failure', 'bot_changed', '这次一个文件都没有换')
    const late = await e.send(writing, 409)
    expect(late.text).toContain('内容变了，请重新看一遍')
    expect(late.html).toContain(`href="${URL_}"`)
  })

  test('没换成已恢复、有的没恢复、先存一版没成，各自说清', async () => {
    const e = await setup()
    e.f.restored = () => fail('failure', 'bot_restore_failed', '文件都已经换回原来的样子')
    expect((await e.send(writing, 500)).text).toContain('恢复没做成，文件都换回了原来的样子')
    e.f.restored = () =>
      fail('failure', 'bot_restore_partial', 'x', { left: ['SOUL.md'], originals: ORIGINALS })
    const partial = await e.send(writing, 500)
    expect(partial.text).toContain('恢复中途出错，有几个文件需要你核对')
    expect(partial.html).toContain('>SOUL.md</code>')
    expect(partial.html).toContain(`>${ORIGINALS}</code>`)
    expect(partial.text).toContain('原来没有的文件没有原件')
    e.f.restored = () => fail('retryable', 'unstable', '检查时文件一直在变')
    expect((await e.send(writing, 409)).text).toContain('没有恢复')
  })
})

test('文件名和内容里的 HTML 只当文字；没有这个 bot、这一版是 404；未登录和跨站的都被拒', async () => {
  const evil = '<img src=x onerror=alert(1)>'
  const e = await setup([
    file(`${evil}.md`, { lines: [{ line: 1, text: evil, after: null }], hunks: [] }),
  ])
  expect(mainOf((await e.open()).html)).not.toContain('<img')
  const sent = await e.send({ do: 'review', 'mode.0': 'lines', line: '0:1' })
  expect(mainOf(sent.html)).not.toContain('<img')
  await e.open(URL_.replace('demo-bot', 'nope'), 404)
  await e.open(URL_.replace(commitOf(5), commitOf(9)), 404)
  await e.open(URL_.replace(commitOf(5), 'HEAD'), 404)
  expect((await e.get(URL_, { cookie: null })).status).toBe(401)
  const fields = { base: 'base-1', ...writing }
  expect((await e.post(URL_, fields, { cookie: null })).status).toBe(401)
  expect((await e.post(URL_, fields, { origin: null })).status).toBe(403)
  expect((await e.post(URL_, fields, { origin: 'https://example.invalid' })).status).toBe(403)
  expect(e.f.restores).toEqual([])
})

test('历史和那一版的页面写明是恢复到哪一版', async () => {
  const e = await setup()
  const restored = {
    ...version(6, [changed('MEMORY.md')]),
    restored_from: { commit: commitOf(5), at: '2026-12-22T04:15:00.000Z' },
  }
  e.f.versions.set('demo-bot', [restored, version(5, [changed('MEMORY.md')])] as never)
  e.f.diffs.set(commitOf(6), [{ ...changed('MEMORY.md'), hunks: [], truncated: false }])
  for (const path of ['/ui/bots/demo-bot', `/ui/bots/demo-bot/versions/${commitOf(6)}`]) {
    expect((await e.open(path)).text).toMatch(/恢复到 2026.{2,20} 那一版； ?改了 1 个文件/)
  }
})
