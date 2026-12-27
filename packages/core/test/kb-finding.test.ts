import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, rmSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { scanHomeBrain } from '../src/entries.ts'
import { initRaindownHome } from '../src/init.ts'
import type { KbReader } from '../src/kb/access.ts'
import { rankFieldsOf } from '../src/kb/catalogue.ts'
import { kbSearchOp } from '../src/ops/search.ts'
import type { Result } from '../src/result.ts'
import {
  KB_CATALOGUE_MAX_BYTES,
  KB_NOT_FOUND_NOTE,
  KB_SIMILAR_NOTE,
  kbGetOutput,
  kbQueryOutput,
  kbSearchOutput,
  RESEARCH_DATA_HINT,
  type SearchInput,
} from '../src/schema/search.ts'
import { getEntry, queryIndex, searchIndex } from '../src/search/index-db.ts'
import { rankDocs } from '../src/search/rank.ts'
import { rankStored, snippetOf } from '../src/search/stored.ts'
import * as sqlite from '../src/sqlite.ts'
import {
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  tempHome,
  writeKbFile,
  writeText,
} from './helpers.ts'

/** 按词检索、目录与搜空（add-knowledge-finding D2–D4；knowledge-access"检索""知识目录"）。 */

const NOW = new Date(2026, 11, 26, 12)
const USER: KbReader = { kind: 'user' }
const TASK: KbReader = { kind: 'task', workspace: 'ws/demo' }
const role = (workspaces: string[], reads_external = false): KbReader => ({
  kind: 'role',
  principal: { id: 'reader', workspaces, reads_external, can: [] },
})
const DEMO = role(['ws/demo'])
const DEMO_ALL = role(['ws/demo', 'ws/xuanxue-saas'])

function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.data
}

let home: string
beforeEach(async () => {
  home = tempHome('raindown-finding-')
  value(await initRaindownHome(home))
})
afterEach(() => rmSync(dirname(home), { recursive: true, force: true }))

const note = (name: string, over: Record<string, unknown> = {}, body = '正文\n') =>
  writeKbFile(
    home,
    `internal/${name}.md`,
    internalHeaderOf('note', { workspace: 'ws/demo', ...over }),
    body,
  )
const other = (name: string, over: Record<string, unknown> = {}, body = '正文\n') =>
  note(name, { workspace: 'ws/other', ...over }, body)
const journal = (day: string, text: string) =>
  writeText(join(home, 'brain/journal', `${day}.md`), text)
const research = (ws: string, n: number, title: string, body: string, expires = '2027-03-01') =>
  writeText(
    join(home, `brain/research/${ws}/r-${String(n).padStart(12, '0')}.md`),
    `---\ntitle: ${title}\nsummary: 摘录\nworkspace: ws/${ws}\nsources: [https://news.example/a]\nwritten_by: user\nwritten_at: 2026-12-01T00:00:00Z\nexpires_on: ${expires}\n---\n${body}`,
  )

const search = async (input: SearchInput, reader: KbReader = USER) => {
  const data = value(await searchIndex(home, input, reader, { now: NOW }))
  expect(kbSearchOutput.safeParse(data).success).toBe(true)
  return data
}
const ids = async (query: string, reader: KbReader = USER, over: Partial<SearchInput> = {}) =>
  (await search({ query, ...over }, reader)).results.map((r) => r.id)

describe('按词匹配', () => {
  test('多个词和整句都找得到，排在只碰巧含一个词的前面；换个说法靠常见问法', async () => {
    note('renew', { title: '域名续费流程' }, '到期前 30 天在 registrar 后台续费')
    for (let i = 0; i < 6; i++) note(`decoy-${i}`, { title: `站点 ${i}` }, '这个站点绑了域名')
    writeKbFile(
      home,
      'internal/refund.md',
      internalHeaderOf('decision', {
        workspace: 'ws/demo',
        title: '售后规则',
        aliases: ['退款多久到账'],
      }),
    )
    expect((await ids('续费 registrar'))[0]).toBe('internal/renew')
    expect((await ids('域名快到期了要怎么续费'))[0]).toBe('internal/renew')
    expect((await ids('退款多久到账'))[0]).toBe('internal/refund')
    // 默认最多 5 条。
    expect(await ids('域名')).toHaveLength(5)
    // 含这个词的七条都在，只是意思相近的排在它们后面。
    const all = await ids('域名', USER, { limit: 20 })
    expect(all.indexOf('internal/refund')).toBe(7)
    expect(all).toHaveLength(8)
  })

  test('从词表取行的分数和 rankDocs 逐位一致；技能的名字和描述不重复算', async () => {
    note('a', { title: '发布 checklist', aliases: ['上线步骤'] }, '发布前看一遍 checklist')
    note('b', { title: '回滚', summary: '发布坏了怎么退' }, 'rollback')
    writeKbFile(home, 'norms/n.md', normHeaderOf({ title: '发布规矩' }))
    writeKbFile(home, 'skills/ship/SKILL.md', skillHeaderOf('ship', { description: '发布用' }))
    const docs = value(await scanHomeBrain(home)).entries.map((e) => ({
      ref: e,
      id: e.id,
      fields: rankFieldsOf(e),
    }))
    await search({ query: '发布' })
    const db = await sqlite.openDatabase(join(home, 'state/index.db'))
    try {
      for (const query of ['发布 checklist', '发布前怎么上线', 'ship', 'roll', '布']) {
        const want = rankDocs(query, docs).map((h) => [h.id, h.score])
        const got = rankStored(db, query, { docs: 'docs', terms: 'terms', where: '1', params: [] })
        expect(want.length).toBeGreaterThan(0)
        expect(got.hits.map((h) => [h.id, h.score])).toEqual(want)
      }
    } finally {
      db.close()
    }
  })

  test('半个英文单词退回子串：可信知识、日志、外部调研各自判断', async () => {
    note('checker', {}, '工具叫 kumichecker，别改')
    expect(await ids('kumi')).toEqual(['internal/checker'])
    // 日志和外部调研里有独立的词，不影响可信知识退回子串。
    journal('2026-12-01', '# 2026-12-01\n\n## 09:00:00 · codex · ws/demo\n\n用了 kumi\n')
    research('demo', 1, 'kumi 介绍', 'kumi')
    const r = await search({ query: 'kumi', research: true })
    expect(r.results.map((x) => x.id)).toEqual(['internal/checker', 'journal/2026-12-01'])
    expect(r.research?.items).toHaveLength(1)
  })

  test('结果带核实日期、是否过期、决策状态；kb_get 也带 stale', async () => {
    const put = (name: string, type: 'resource' | 'decision', over: Record<string, unknown>) =>
      writeKbFile(home, `internal/${name}.md`, internalHeaderOf(type, { title: '灯塔', ...over }))
    put('old', 'resource', { verified_on: '2026-09-26' })
    put('edge', 'resource', { verified_on: '2026-09-27' })
    put('never', 'resource', { verified_on: null })
    put('no', 'decision', { status: 'rejected', verified_on: '2020-01-01' })
    note('plain', { title: '灯塔' })
    const found = Object.fromEntries(
      (await search({ query: '灯塔', limit: 20 })).results.map((r) => [
        r.id.slice('internal/'.length),
        [r.verified_on, r.stale, r.status],
      ]),
    )
    expect(found).toEqual({
      old: ['2026-09-26', true, undefined],
      edge: ['2026-09-27', false, undefined],
      never: [null, true, undefined],
      no: ['2020-01-01', false, 'rejected'],
      plain: [undefined, undefined, undefined],
    })
    for (const [name, stale] of [
      ['old', true],
      ['edge', false],
      ['never', true],
      ['no', false],
      ['plain', undefined],
    ] as const) {
      const got = value(await getEntry(home, `internal/${name}`, DEMO_ALL, { now: NOW }))
      expect(kbGetOutput.safeParse(got).success).toBe(true)
      expect([name, 'stale' in got ? got.stale : undefined]).toEqual([name, stale])
    }
    // 人读的输出：核实日期、过期、状态都看得见；驳回的不进目录。
    const human = kbSearchOp.human?.(await search({ query: '灯塔', limit: 20 })) ?? ''
    for (const text of ['核实于 2026-09-26，已过期，要重新核实', '还没核实过', '已否决'])
      expect(human).toContain(text)
    expect((await search({})).catalogue?.text).not.toContain('internal/no ')
  })
})

describe('看不到的内容', () => {
  test('别的项目、日志、外部调研、被取代的增删前后，返回逐字节相同', async () => {
    note('a', { title: '发布清单' }, '发布前检查 kumichecker')
    note('b', { title: '清单', summary: '发布' }, '很长的正文 '.repeat(20))
    note('c', { title: '周报' }, '发布')
    journal('2026-12-01', '# 2026-12-01\n\n## 09:00:00 · codex · ws/demo\n\n发布完成\n')
    research('demo', 1, '发布调研', '发布')
    const inputs: SearchInput[] = [
      { query: '发布清单怎么检查', limit: 100 },
      { query: '发布', limit: 2 },
      { query: 'kumi' },
      { query: '单' },
      { query: '火星基地' },
      { query: '火星基地', tier: 'internal', research: true },
      {},
      { research: true },
    ]
    const all = async (reader: KbReader) => {
      const out: string[] = []
      for (const i of inputs)
        out.push(JSON.stringify(await searchIndex(home, i, reader, { now: NOW })))
      return out
    }
    const before = { role: await all(DEMO), task: await all(TASK) }
    expect(before.role[2]).toContain('internal/a')

    for (let i = 0; i < 50; i++)
      other(`hidden-${i}`, { title: '发布清单', aliases: ['火星基地'] }, '发布 kumi 单 检查')
    note('zz-old', { title: '发布清单 kumi 火星基地', superseded_by: 'internal/a' })
    writeText(join(home, 'brain/internal/broken.md'), '---\ntype: note\n---\n发布 kumi')
    journal(
      '2026-12-01',
      '# 2026-12-01\n\n## 09:00:00 · codex · ws/demo\n\n发布完成\n## 10:00:00 · codex · ws/other\n\n发布 kumi 火星基地 单\n### 发布 kumi\n火星基地\n',
    )
    journal('2026-12-02', '# 2026-12-02\n\n## 09:00:00 · codex · ws/other\n\n发布 kumi 火星基地\n')
    research('demo', 2, '火星基地', '发布 kumi')
    research('other', 3, '火星基地', '发布 kumi')
    expect(await all(DEMO)).toEqual(before.role)
    expect(await all(TASK)).toEqual(before.task)
    // 正向对照：本人看得到它们。
    expect((await search({ query: '火星基地', limit: 100 })).results.length).toBe(52)
  }, 30_000)

  test('有资格的读者：别的项目和过期的外部调研不影响顺序，标题片段只在 data', async () => {
    const reader = role(['ws/demo'], true)
    research('demo', 1, '竞品报价', '报价 报价 套餐')
    research('demo', 2, '套餐', `报价 ${'其他内容 '.repeat(30)}`)
    research('demo', 3, '闲聊', '套餐')
    const run = async () => {
      const r = (await search({ query: '报价套餐', research: true }, reader)).research
      return {
        items: r?.items,
        // 标记每次随机，去掉再比。
        data: r?.data?.map((d) => ({ ...d, text: d.text.replace(/RD-[0-9a-f]{16}/g, '') })),
      }
    }
    const before = await run()
    expect(before.items?.length).toBe(3)
    for (let i = 10; i < 40; i++) research('other', i, '套餐', '套餐 套餐')
    for (let i = 40; i < 60; i++) research('demo', i, '套餐', '套餐', '2026-12-25')
    // 本人先查一遍，让别的项目的也进索引。
    expect(
      (await search({ query: '套餐', research: true, limit: 100 })).research?.items,
    ).toHaveLength(33)
    expect(await run()).toEqual(before)
    const full = await search({ query: '报价套餐', research: true }, reader)
    expect(JSON.stringify({ ...full, research: full.research?.items })).not.toContain('竞品报价')
    expect(Object.keys(full.research?.items[0] ?? {})).toEqual(['id', 'workspace', 'expires_on'])
  }, 30_000)
})

describe('日志', () => {
  test('先归并成天再截条数，取看得到的记录里最相关的；不规范的段只有本人和本机搜得到', async () => {
    const lines = Array.from(
      { length: 8 },
      (_, i) => `## 09:00:0${i} · codex · ws/demo\n\n灯塔 灯塔 灯塔\n`,
    )
    journal('2026-12-01', `# 2026-12-01\n\n${lines.join('\n')}`)
    journal(
      '2026-12-02',
      '# 2026-12-02\n\n## 09:00:00 · codex · ws/demo\n\n今天修了灯塔的灯，还有很多别的事\n## 10:00:00 · codex · ws/other\n\n灯塔 机密\n##11:00 随手写\n灯塔 草稿\n',
    )
    const two = await search({ query: '灯塔', limit: 2 }, TASK)
    expect(two.results.map((r) => r.id)).toEqual(['journal/2026-12-01', 'journal/2026-12-02'])
    expect(two.results[1]?.snippet).toContain('修了灯塔的灯')
    expect(await ids('机密', TASK)).toEqual([])
    expect(await ids('草稿', TASK)).toEqual([])
    expect(await ids('草稿', { kind: 'local' })).toEqual(['journal/2026-12-02'])
    expect(await ids('草稿')).toEqual(['journal/2026-12-02'])
    expect(await ids('灯塔', role(['ws/demo', 'ws/global']))).toEqual([])
    // 知识在前，日志只用剩下的名额；按级过滤时没有日志。
    note('lamp', {}, '灯塔')
    expect(await ids('灯塔', TASK, { limit: 1 })).toEqual(['internal/lamp'])
    expect(await ids('灯塔', TASK, { limit: 2 })).toEqual(['internal/lamp', 'journal/2026-12-01'])
    expect(await ids('灯塔', TASK, { tier: 'norm' })).toEqual([])
  })
})

describe('日志按日期与时间', () => {
  const DAY = '2026-12-27'
  const day = (date: string, ...records: [time: string, ws: string, text: string][]) =>
    journal(
      date,
      `# ${date}\n\n${records.map(([t, ws, text]) => `## ${t} · codex · ${ws}\n\n${text}\n`).join('')}`,
    )

  test('没有知识竞争时，按完整日期查得到当天；当天没写到日期就给最早一条，分数是 0', async () => {
    day(
      DAY,
      ['10:00:00', 'ws/demo', '晚一点'],
      ['09:00:00', 'ws/demo', '早起'],
      ['08:00:00', 'ws/other', '别人的'],
    )
    for (const limit of [1, 5]) {
      const { results } = await search({ query: DAY, limit }, TASK)
      expect(results.map((r) => [r.id, r.score])).toEqual([[`journal/${DAY}`, 0]])
      expect(results[0]?.snippet).toContain('早起')
    }
    expect((await ids(DAY))[0]).toBe(`journal/${DAY}`)
    expect(await ids(DAY, DEMO)).toEqual([])
    // 平常的词不会因为日期带出日志；按级、种类过滤或不要日志时也没有。
    expect(await ids('2026 年计划', TASK)).toEqual([])
    for (const over of [{ tier: 'norm' }, { type: 'note' }, { includeJournal: false }] as const)
      expect(await ids(DAY, TASK, over)).toEqual([])
  })

  test('知识先占名额：精确命中的知识不被当天的日志挤掉', async () => {
    day(DAY, ['09:00:00', 'ws/demo', '早起'])
    note('n0', { title: DAY }, DAY)
    for (const reader of [USER, TASK]) {
      expect(await ids(DAY, reader, { limit: 1 })).toEqual(['internal/n0'])
      expect((await ids(DAY, reader)).slice(0, 2)).toEqual(['internal/n0', `journal/${DAY}`])
    }
    for (let i = 1; i < 5; i++) note(`n${i}`, { title: DAY }, DAY)
    const five = [0, 1, 2, 3, 4].map((i) => `internal/n${i}`)
    for (const reader of [USER, TASK, DEMO]) expect(await ids(DAY, reader)).toEqual(five)
    expect(await ids(DAY, TASK, { limit: 6 })).toEqual([...five, `journal/${DAY}`])
  })

  test('当天有实际命中时，片段和分数都用命中的那条，不借别的记录、别的日期的', async () => {
    day(DAY, ['01:11:11', 'ws/demo', '早起'], ['23:55:55', 'ws/demo', `${DAY} ${DAY} 灯塔`])
    const alone = (await search({ query: DAY }, TASK)).results[0]
    expect(alone?.snippet).toContain('灯塔')
    // 命中的分数就是同样的词换个写法（不当日期看）时那条记录的分数。
    const plain = (await search({ query: `${DAY}，` }, TASK)).results[0]
    expect(plain?.snippet).toContain('灯塔')
    expect(alone?.score).toBe(plain?.score as number)

    // 另一天得分更高：当天仍排在日志最前，两天各用各的分数。
    day('2026-12-28', ['09:00:00', 'ws/demo', `${DAY} `.repeat(10)])
    const both = (await search({ query: DAY }, TASK)).results
    const other = (await search({ query: `${DAY}，` }, TASK)).results
    expect(both.map((r) => r.id)).toEqual([`journal/${DAY}`, 'journal/2026-12-28'])
    expect(other.map((r) => r.id)).toEqual(['journal/2026-12-28', `journal/${DAY}`])
    expect(both).toEqual([...other].reverse())
    expect(both[0]?.score).toBeLessThan(both[1]?.score as number)
    // 当天没有命中时，也不借另一天的分数。
    day(DAY, ['01:11:11', 'ws/demo', '早起'])
    const [first, second] = (await search({ query: DAY }, TASK)).results
    expect([first?.id, first?.score]).toEqual([`journal/${DAY}`, 0])
    expect(second?.score).toBeGreaterThan(0)
  })

  test('那天只有看不到的记录时，和没有这一天逐字节相同', async () => {
    day('2026-12-26', ['09:00:00', 'ws/demo', '昨天的事'])
    const both = async () => [
      JSON.stringify(await search({ query: DAY }, TASK)),
      JSON.stringify(await search({ query: DAY }, DEMO)),
    ]
    const none = await both()
    journal(
      DAY,
      `# ${DAY}\n\n## 09:00:00 · codex · ws/other\n\n别人的 ${DAY}\n## 9:30 不规范 ${DAY}\n`,
    )
    expect(await both()).toEqual(none)
  })

  test('同分按记录时间，时间也相同按原来的先后', async () => {
    journal(
      '2026-12-27',
      '# 2026-12-27\n\n## 23:55:55 · codex · ws/demo\n\n灯塔 迟到\n## 01:11:11 · codex · ws/demo\n\n灯塔 早起\n## 01:11:11 · codex · ws/demo\n\n灯塔 又来\n',
    )
    for (const reader of [TASK, USER])
      expect((await search({ query: '灯塔' }, reader)).results[0]?.snippet).toContain('早起')
  })
})

describe('被取代的', () => {
  test('检索和目录只有新的；按标识读得到旧的；字段查询标出来，不能按取代它的条目查', async () => {
    note('a', { title: '旧规矩', superseded_by: 'internal/b' }, '浏览器任务派给谁：甲')
    note('b', { title: '新规矩' }, '浏览器任务派给谁：乙')
    for (const reader of [USER, DEMO, TASK])
      expect(await ids('浏览器任务派给谁', reader)).toEqual(['internal/b'])
    const { catalogue } = await search({}, DEMO)
    expect(catalogue).toEqual({ text: 'ws/demo\ninternal/b 新规矩', omitted: 0 })
    const a = value(await getEntry(home, 'internal/a', DEMO, { now: NOW }))
    expect(JSON.stringify(a)).toContain('甲')
    expect('fields' in a && a.fields).toMatchObject({
      superseded: true,
      superseded_by: 'internal/b',
    })
    const listed = value(await queryIndex(home, ['type=note'], DEMO))
    expect(kbQueryOutput.safeParse(listed).success).toBe(true)
    expect(listed.results.map((r) => [r.id, r.superseded])).toEqual([
      ['internal/a', true],
      ['internal/b', undefined],
    ])
    for (const reader of [USER, DEMO])
      for (const target of ['internal/b', 'internal/none'])
        expect(await queryIndex(home, [`superseded_by=${target}`], reader)).toMatchObject({
          ok: false,
          error: { code: 'invalid_filter', message: '不能按 superseded_by 查询' },
        })
  })
})

test('按出处查询：指向取代目标的出处，只有看得到目标的读者查得到', async () => {
  const old = (name: string, over: Record<string, unknown> = {}) =>
    writeKbFile(
      home,
      `internal/${name}.md`,
      internalHeaderOf('resource', {
        workspace: 'ws/demo',
        sources: ['docs/a.md', 'internal/new'],
        ...over,
      }),
    )
  old('old', { superseded_by: 'internal/new' })
  old('live')
  const both = role(['ws/demo', 'ws/other'])
  const query = async (reader: KbReader, ...filters: string[]) =>
    value(await queryIndex(home, filters, reader)).results.map((r) => r.id)
  const bySource = (reader: KbReader) => query(reader, 'sources=internal/new')
  const all = ['internal/live', 'internal/old']

  // 转走前：同项目的都查得到。
  note('new')
  for (const reader of [USER, { kind: 'local' } as KbReader, TASK, DEMO, both])
    expect(await bySource(reader)).toEqual(all)
  expect(await query(DEMO, 'sources=internal/new', 'sources=docs/a.md', 'type=resource')).toEqual(
    all,
  )
  expect(await query(DEMO, 'sources=internal/new', 'type=note')).toEqual([])

  // 转走后：本人和两个项目都能进的照旧；只能进原项目的查不到旧条，和目标被删时一样。
  other('new')
  for (const reader of [USER, both]) expect(await bySource(reader)).toEqual(all)
  const moved = [await bySource(DEMO), await bySource(TASK)]
  expect(moved).toEqual([['internal/live'], ['internal/live']])
  expect(await query(DEMO, 'sources=docs/a.md')).toEqual(all)
  rmSync(join(home, 'brain/internal/new.md'))
  expect([await bySource(DEMO), await bySource(TASK)]).toEqual(moved)
})

describe('目录与搜空', () => {
  test('搜空时写明没有找到，附看得到的目录，沿用级与种类过滤；不写词直接给目录', async () => {
    note('mine', { title: '自己的\n笔记' })
    other('secret', { title: '别人的' })
    writeKbFile(home, 'norms/rule.md', normHeaderOf({ title: '规矩', workspace: 'ws/demo' }))
    journal('2026-12-01', '# 2026-12-01\n\n## 09:00:00 · user\n\n随便\n')
    research('demo', 1, '外部标题', '火星基地')
    const text = 'ws/demo\nnorms/rule 规矩\ninternal/mine 自己的 笔记'
    const { results, ...rest } = await search({ query: '火星基地' }, DEMO)
    expect(rest).toEqual({ note: KB_SIMILAR_NOTE, catalogue: { text, omitted: 0 } })
    // 只是意思相近的也只有自己看得到的。
    expect(results.map((r) => r.id).sort()).toEqual(['internal/mine', 'norms/rule'])
    // 这一级、这一种里一条都没有：没有上面几条可说。
    const none = await search({ query: '火星基地', tier: 'skill' }, DEMO)
    expect(none).toEqual({
      results: [],
      note: KB_NOT_FOUND_NOTE,
      catalogue: { text: '', omitted: 0 },
    })
    expect(await search({}, DEMO)).toEqual({ results: [], catalogue: { text, omitted: 0 } })
    for (const filter of [{ tier: 'internal' }, { type: 'note' }] as const)
      expect((await search({ query: '火星基地', ...filter }, DEMO)).catalogue?.text).toBe(
        'ws/demo\ninternal/mine 自己的 笔记',
      )
    expect((await search({})).catalogue?.text).toContain('internal/secret 别人的')
    // 找得到时没有这两项。
    expect(Object.keys(await search({ query: '自己的' }, DEMO))).toEqual(['results'])

    // 只有外部调研对得上：可信部分照样写没有找到；不写词时外部调研是固定的空节。
    const reader = role(['ws/demo'], true)
    const only = await search({ query: '火星基地', research: true }, reader)
    expect([only.note, only.catalogue?.text]).toEqual([KB_SIMILAR_NOTE, text])
    expect(only.research?.items).toHaveLength(1)
    expect(await search({ research: true }, reader)).toEqual({
      results: [],
      catalogue: { text, omitted: 0 },
      research: { hint: RESEARCH_DATA_HINT, items: [] },
    })
    const human = kbSearchOp.human?.(only) ?? ''
    expect(human).toContain(KB_SIMILAR_NOTE)
    expect(human).toContain('internal/mine 自己的 笔记')
    expect(human).toContain('外部调研（未核实）')
  })

  test('500 条时目录不超过 8 KiB、没有半行，写明看得到的里还有几条', async () => {
    for (let i = 0; i < 500; i++) note(`n-${i}`, { title: `第 ${i} 条 "笔记" ${'长'.repeat(30)}` })
    other('hidden')
    const { catalogue } = await search({ query: '火星基地' }, DEMO)
    if (!catalogue) throw new Error('没有目录')
    expect(Buffer.byteLength(JSON.stringify(catalogue))).toBeLessThanOrEqual(KB_CATALOGUE_MAX_BYTES)
    const lines = catalogue.text.split('\n').slice(1)
    expect(lines.length).toBeGreaterThan(50)
    expect(lines.every((l) => /^internal\/n-\d+ 第 \d+ 条 "笔记" 长{30}$/.test(l))).toBe(true)
    expect(catalogue.omitted).toBe(500 - lines.length)
    expect(catalogue.hint).toContain(`还有 ${catalogue.omitted} 条没有列出；换个词`)
  }, 30_000)
})

describe('同一次读取只看一个版本', () => {
  /** 每次打开索引库之前，先让"别的请求"改文件并完整同步一遍：返回要和改前或改后其中一版完全一样。 */
  const interleaved = async (
    change: () => void,
    undo: () => void,
    read: () => Promise<unknown>,
  ) => {
    const before = JSON.stringify(await read())
    change()
    const after = JSON.stringify(await read())
    const open = sqlite.openDatabase
    const seen: string[] = []
    // 第几次打开时插进去：每个空当各试一遍。
    for (const at of [1, 2]) {
      undo()
      await read()
      let n = 0
      let ran = false
      const spy = spyOn(sqlite, 'openDatabase').mockImplementation(async (...args) => {
        n++
        if (n === at && !ran) {
          ran = true
          change()
          value(await searchIndex(home, { query: '别的请求' }, USER, { now: NOW }))
        }
        return open(...args)
      })
      try {
        seen.push(JSON.stringify(await read()))
      } finally {
        spy.mockRestore()
      }
      if (at === 1) expect(ran).toBe(true)
    }
    for (const s of seen) expect([before, after]).toContain(s)
    return { before, after }
  }

  test('字段查询：中途换项目、换出处，查不到原项目的出处', async () => {
    const r = await interleaved(
      () => note('a', { title: '甲', sources: ['visible.md'] }),
      () => other('a', { title: '甲', sources: ['hidden.md'] }),
      async () => {
        const out = value(await queryIndex(home, ['sources=hidden.md'], DEMO))
        expect(out.results).toEqual([])
        return out
      },
    )
    expect(r.before).toBe(r.after)
  })

  test('检索：中途改标题和项目，命中、搜空和附的目录出自同一版', async () => {
    note('keep', { title: '一直在' })
    note('a', { title: '灯塔' })
    const r = await interleaved(
      () => other('a', { title: '换了' }),
      () => note('a', { title: '灯塔' }),
      () => search({ query: '灯塔' }, DEMO),
    )
    expect(r.before).toContain('internal/a')
    expect(r.after).toContain(KB_SIMILAR_NOTE)
    expect(r.after).not.toContain('internal/a')
  })
})

describe('读文件出错', () => {
  const readers = [DEMO, role(['ws/demo', 'ws/global'], true)]
  const responses = async () => {
    const out: string[] = []
    for (const reader of readers) {
      for (const input of [{ query: '灯塔' }, { query: '2026-12-27' }, { query: '没有的' }, {}])
        out.push(JSON.stringify(await searchIndex(home, input, reader, { now: NOW })))
      out.push(JSON.stringify(await queryIndex(home, ['type=note'], reader)))
    }
    return out
  }

  test('日志增、删、改、读不了，角色拿到的逐字节相同，库里已有的日志索引也留着', async () => {
    note('a', { title: '灯塔' })
    const before = await responses()
    expect(before[0]).toContain('internal/a')
    const day = '2026-12-27'
    const file = join(home, 'brain/journal', `${day}.md`)
    journal(day, `# ${day}\n\n## 09:00:00 · codex · ws/demo\n\n灯塔 没有的\n`)
    expect(await responses()).toEqual(before)
    // 本人同步一遍让日志进索引；角色再查之后，日志没有被当成删除。
    expect(await ids('灯塔')).toEqual(['internal/a', `journal/${day}`])
    expect(await responses()).toEqual(before)
    const db = await sqlite.openDatabase(join(home, 'state/index.db'))
    const kept = db.prepare("SELECT count(*) AS n FROM entries WHERE tier = 'journal'").get()
    db.close()
    expect(kept).toEqual({ n: 1 })
    journal(day, `# ${day}\n\n## 09:00:00 · user\n\n灯塔 灯塔 改过\n`)
    expect(await responses()).toEqual(before)
    chmodSync(file, 0)
    try {
      expect(await responses()).toEqual(before)
      // 读得到日志的：照旧报错；路径只给本人看。
      const owner = await searchIndex(home, { query: '灯塔' }, USER)
      expect(owner.ok ? '' : owner.error.message).toContain(file)
      for (const reader of [TASK, { kind: 'local' } as KbReader])
        for (const r of [
          await searchIndex(home, { query: '灯塔' }, reader),
          await queryIndex(home, ['type=note'], reader),
        ])
          expect(r).toEqual({
            ok: false,
            error: {
              kind: 'failure',
              code: 'index_failed',
              message: '同步检索索引失败，请让使用者检查知识库',
            },
          })
    } finally {
      chmodSync(file, 0o600)
    }
    rmSync(file)
    expect(await responses()).toEqual(before)
  })

  test('扫描途中文件没了当作已删除', async () => {
    note('a', { title: '灯塔' })
    note('b', { title: '灯塔' })
    journal('2026-12-27', '# 2026-12-27\n\n## 09:00:00 · codex · ws/demo\n\n灯塔\n')
    const real = fsp.readFile
    const spy = spyOn(fsp, 'readFile').mockImplementation(((path: string, ...rest: unknown[]) => {
      if (/internal\/b\.md$|2026-12-27\.md$/.test(String(path))) rmSync(path, { force: true })
      return (real as (...a: unknown[]) => unknown)(path, ...rest)
    }) as typeof fsp.readFile)
    try {
      expect(await ids('灯塔')).toEqual(['internal/a'])
      expect(spy.mock.calls.length).toBeGreaterThan(0)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('目录的上限只看现行的', () => {
  test.each([
    ['被取代的', { type: 'note', superseded_by: 'internal/n100' }],
    ['驳回的', { type: 'decision', status: 'rejected' }],
  ] as const)('99 条变 100 条，多的那条是%s：不带词和搜空都逐字节相同', async (_name, extra) => {
    for (let i = 100; i <= 198; i++)
      note(`n${i}`, { title: i === 144 ? `${'风'.repeat(30)}a` : '风'.repeat(55) })
    // 驳回的决策照样搜得到，可以出现在意思相近的里面；目录和说明不变。
    const both = async () => {
      const { results, ...rest } = await search({ query: '火星基地' }, DEMO)
      if (extra.type === 'note') expect(results.map((r) => r.id)).not.toContain('internal/zz')
      return [JSON.stringify(await search({}, DEMO)), JSON.stringify(rest)]
    }
    const before = await both()
    const size = Buffer.byteLength(JSON.stringify((await search({}, DEMO)).catalogue))
    expect(size).toBeLessThanOrEqual(KB_CATALOGUE_MAX_BYTES)
    const { type, ...over } = extra
    writeKbFile(
      home,
      'internal/zz.md',
      internalHeaderOf(type, { workspace: 'ws/demo', title: '旧的', ...over }),
    )
    expect(await both()).toEqual(before)
  })

  test('全量刚好装得下时不为提示留位置', async () => {
    const wrap = (text: string) => Buffer.byteLength(JSON.stringify({ text, omitted: 0 }))
    const lines = Array.from({ length: 80 }, (_, i) => [`n${100 + i}`, 'x'.repeat(60)] as const)
    let left =
      KB_CATALOGUE_MAX_BYTES -
      wrap(['ws/demo', ...lines.map(([id, t]) => `internal/${id} ${t}`)].join('\n'))
    for (const [id, title] of lines) note(id, { title })
    // 用短标题的几条把剩下的字节正好填满：每条占 \\n、标识、空格和标题。
    for (let i = 0; left > 0; i++) {
      const base = 2 + `internal/z${i} `.length
      const room = left - base > 60 ? Math.min(60, left - base - (base + 1)) : left - base
      note(`z${i}`, { title: 'y'.repeat(room) })
      left -= base + room
    }
    const { catalogue } = await search({}, DEMO)
    expect([catalogue?.omitted, Buffer.byteLength(JSON.stringify(catalogue))]).toEqual([
      0,
      KB_CATALOGUE_MAX_BYTES,
    ])
  })
})

test('片段取命中词最密的一段，不超过 160 字，英文按整词算', () => {
  const words = (...texts: string[]) => texts.map((text) => ({ text, word: true }))
  const long = `域名 ${'无关的话'.repeat(80)}ＤＯＭＡＩＮ 的域名要续费${'后面的话'.repeat(80)}`
  const cut = snippetOf([long], words('域名', '续费', 'domain'))
  expect(cut).toContain('ＤＯＭＡＩＮ 的域名要续费')
  expect(Array.from(cut).length).toBeLessThanOrEqual(160)
  expect([cut.startsWith('…'), cut.endsWith('…')]).toEqual([true, true])
  expect(snippetOf(['kumichecker 在前', '这里有 kumi'], words('kumi'))).toBe('这里有 kumi')
  expect(snippetOf(['短文\n\n 域名'], words('域名'))).toBe('短文 域名')
})
