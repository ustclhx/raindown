import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { initRaindownHome } from '../src/init.ts'
import type { KbReader } from '../src/kb/access.ts'
import { kbSearchOp } from '../src/ops/search.ts'
import type { Result } from '../src/result.ts'
import {
  KB_NOT_FOUND_NOTE,
  KB_SIMILAR_NOTE,
  kbSearchOutput,
  type SearchInput,
} from '../src/schema/search.ts'
import { queryIndex, rankKnowledge, searchIndex } from '../src/search/index-db.ts'
import { mergeRanks, rankByMeaning, segmentsOf } from '../src/search/meaning.ts'
import { rankDocs } from '../src/search/rank.ts'
import * as sqlite from '../src/sqlite.ts'
import {
  internalHeaderOf,
  normHeaderOf,
  skillHeaderOf,
  tempHome,
  writeKbFile,
  writeText,
} from './helpers.ts'

/**
 * 按意思找（add-knowledge-finding D6；knowledge-access"检索"）。
 *
 * 不同电脑算出的向量有极小差别：只断言差得很远的先后，不断言具体的余弦。
 */

const USER: KbReader = { kind: 'user' }
const DEMO: KbReader = {
  kind: 'role',
  principal: { id: 'reader', workspaces: ['ws/demo'], reads_external: false, can: [] },
}
const LEAVE = '有人不干了，权限怎么收回'

function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.data
}

let home: string
beforeEach(async () => {
  home = tempHome('raindown-meaning-')
  value(await initRaindownHome(home))
})
afterEach(() => rmSync(dirname(home), { recursive: true, force: true }))

const note = (name: string, over: Record<string, unknown> = {}, body = '正文\n') =>
  writeKbFile(
    home,
    `internal/${name}.md`,
    internalHeaderOf('note', { workspace: 'ws/demo', summary: '记一笔', ...over }),
    body,
  )
const search = async (input: SearchInput, reader: KbReader = USER) => {
  const data = value(await searchIndex(home, input, reader))
  expect(kbSearchOutput.safeParse(data).success).toBe(true)
  return data
}
const TEA = ['茶杯的尺寸', '紫砂壶的泥料', '快递的包装', '新茶的采摘', '网店的首图', '展会的展台']
/** 员工离职那条，加几条不相干的。 */
function library() {
  note('leave', { title: '员工离职', summary: '当天停用账号' }, '收到通知后当天停用全部账号。\n')
  TEA.forEach((title, i) => {
    note(`tea-${i}`, { title, summary: `${title}说明` }, `${title}写在这里。\n`)
  })
}
/** 直接看索引库里存着哪些向量。 */
const vectors = async () => {
  const db = await sqlite.openDatabase(join(home, 'state/index.db'))
  try {
    return new Map(
      (
        db.prepare('SELECT hash, rowid AS at FROM vectors').all() as { hash: string; at: number }[]
      ).map((r) => [r.hash, r.at]),
    )
  } finally {
    db.close()
  }
}

describe('按意思找', () => {
  test('没有共用的字也找得到；写明只是意思相近，并附目录；片段是最像的那一段的开头', async () => {
    library()
    for (const reader of [USER, DEMO]) {
      const r = await search({ query: LEAVE }, reader)
      expect(r.results[0]?.id).toBe('internal/leave')
      expect(r.results[0]?.snippet).toMatch(/^(当天停用账号|收到通知后当天停用全部账号。)$/)
      expect(r.note).toBe(KB_SIMILAR_NOTE)
      expect(r.catalogue?.text).toContain('internal/leave 员工离职')
      // 没有多出来的字段。
      expect(Object.keys(r).sort()).toEqual(['catalogue', 'note', 'results'])
      expect(Object.keys(r.results[0] ?? {}).sort()).toEqual(
        ['id', 'score', 'snippet', 'summary', 'tier', 'title', 'type'].sort(),
      )
    }
    const human = kbSearchOp.human?.(await search({ query: LEAVE })) ?? ''
    expect(human.indexOf('internal/leave')).toBeLessThan(human.indexOf(KB_SIMILAR_NOTE))
    // 按词对上了：不写说明，对上的在最前。
    const exact = await search({ query: '停用账号' })
    expect([exact.note, exact.results[0]?.id]).toEqual([undefined, 'internal/leave'])
  })

  test('只按意思找到的不挤掉日志：一条知识都没对上时，那天的日志在；对上几条就只让出几个位子', async () => {
    for (let i = 0; i < 10; i++) note(`n${i}`, { title: `茶杯 ${i}` })
    for (const day of ['01', '02', '03', '04', '05', '06'])
      writeText(
        join(home, `brain/journal/2026-12-${day}.md`),
        `# 2026-12-${day}\n\n## 09:00:00 · user\n\n灯塔巡检\n`,
      )
    const only = await search({ query: '灯塔巡检' })
    expect(only.results.map((r) => r.tier)).toEqual(Array(5).fill('journal'))
    expect(only.note).toBeUndefined()
    note('lamp', { title: '灯塔' })
    const mixed = await search({ query: '灯塔巡检' })
    expect(mixed.results.map((r) => r.tier)).toEqual(['internal', ...Array(4).fill('journal')])
    expect(mixed.results[0]?.id).toBe('internal/lamp')
    // 日志不够占满时，意思相近的补在知识这一边。
    const more = await search({ query: '灯塔巡检', limit: 10 })
    expect(more.results.map((r) => r.tier)).toEqual([
      ...Array(4).fill('internal'),
      ...Array(6).fill('journal'),
    ])
  })

  test('看不到的、被取代的、不合过滤的不在里面；它们增删前后返回逐字节相同', async () => {
    library()
    const inputs: SearchInput[] = [
      { query: LEAVE },
      { query: LEAVE, limit: 100 },
      { query: '离职 账号' },
      { query: '茶具有多大', tier: 'internal' },
      { query: '杯子大小', type: 'note', limit: 2 },
    ]
    const all = async () => {
      const out: string[] = []
      for (const i of inputs) out.push(JSON.stringify(await searchIndex(home, i, DEMO)))
      return out
    }
    const before = await all()
    for (let i = 0; i < 30; i++)
      note(`hidden-${i}`, { title: `离职交接 ${i}`, workspace: 'ws/other' }, `${LEAVE}\n`)
    note('old', { title: LEAVE, superseded_by: 'internal/leave' })
    expect(await all()).toEqual(before)
    // 本人先查一遍，让别的项目的向量也进库；角色看到的仍不变。
    const mine = await search({ query: LEAVE, limit: 100 })
    expect(mine.results.filter((r) => r.id.startsWith('internal/hidden-'))).toHaveLength(30)
    expect(mine.results.map((r) => r.id)).not.toContain('internal/old')
    expect(await all()).toEqual(before)
    // 向量全部重算，这回和看不到的内容一起算：同一段文字的向量不受同一次算的别的内容影响。
    rmSync(join(home, 'state/index.db'))
    await search({ query: LEAVE, limit: 100 })
    expect(await all()).toEqual(before)

    writeKbFile(home, 'norms/leave.md', normHeaderOf({ title: '离职规矩', workspace: 'ws/demo' }))
    writeKbFile(home, 'skills/tea/SKILL.md', skillHeaderOf('tea', { description: '泡茶' }))
    expect((await search({ query: LEAVE, tier: 'norm' })).results.map((r) => r.id)).toEqual([
      'norms/leave',
    ])
    for (const r of (await search({ query: LEAVE, type: 'note', limit: 100 })).results)
      expect(r.type).toBe('note')
    expect(await search({ query: LEAVE, type: 'plan' })).toMatchObject({
      results: [],
      note: KB_NOT_FOUND_NOTE,
    })
  }, 30_000)

  test('网页那边同一套排法：条目和次序与检索相同', async () => {
    library()
    const { scanHomeBrain } = await import('../src/entries.ts')
    const { rankFieldsOf } = await import('../src/kb/catalogue.ts')
    const docs = value(await scanHomeBrain(home)).entries.map((e) => ({
      id: e.id,
      fields: rankFieldsOf(e),
    }))
    for (const [query, matched] of [
      [LEAVE, []],
      ['停用账号', ['internal/leave']],
    ] as const) {
      const web = await rankKnowledge(home, query, docs)
      const { results } = await search({ query, limit: 100 })
      expect(web.ids).toEqual(results.map((r) => r.id))
      expect([...web.matched]).toEqual([...matched])
    }
  })
})

describe('存着的向量', () => {
  test('内容没变不重算；改了只算改的，删了、被取代了的随同步删掉', async () => {
    library()
    // 不检索就不算：字段查询和目录都用不到。
    value(await queryIndex(home, ['type=note'], USER))
    await search({})
    expect((await vectors()).size).toBe(0)
    await search({ query: LEAVE })
    const first = await vectors()
    expect(first.size).toBe(14)
    await search({ query: '另一句话' })
    expect(await vectors()).toEqual(first)

    note('leave', { title: '员工离职', summary: '当天停用账号' }, '改过的正文。\n')
    await search({ query: LEAVE })
    const second = await vectors()
    expect(second.size).toBe(14)
    expect([...second].filter(([hash, at]) => first.get(hash) === at)).toHaveLength(13)

    rmSync(join(home, 'brain/internal/tea-0.md'))
    note('tea-1', { title: TEA[1], summary: `${TEA[1]}说明`, superseded_by: 'internal/tea-2' })
    value(await queryIndex(home, ['type=note'], USER))
    expect((await vectors()).size).toBe(10)
  })

  test('算好之后、写之前，别的进程删了库里的向量：结果不变，下一次照常补上', async () => {
    library()
    const want = JSON.stringify(await search({ query: LEAVE }))
    note('extra', { title: '快递单号' })
    const after = JSON.stringify(await search({ query: LEAVE }))
    rmSync(join(home, 'brain/internal/extra.md'))
    expect(JSON.stringify(await search({ query: LEAVE }))).toBe(want)
    note('extra', { title: '快递单号' })

    const open = sqlite.openDatabase
    let begun = 0
    const other = await open(join(home, 'state/index.db'))
    const spy = spyOn(sqlite, 'openDatabase').mockImplementation(async (...args) => {
      const db = await open(...args)
      return {
        ...db,
        exec: (sql) => {
          // 第一个事务取向量，第二个写；在两个之间删。
          if (sql === 'BEGIN IMMEDIATE' && ++begun === 2) other.exec('DELETE FROM vectors')
          db.exec(sql)
        },
      }
    })
    try {
      expect(JSON.stringify(await search({ query: LEAVE }))).toBe(after)
      expect(begun).toBe(2)
    } finally {
      spy.mockRestore()
      other.close()
    }
    expect((await vectors()).size).toBe(2)
    expect(JSON.stringify(await search({ query: LEAVE }))).toBe(after)
    expect((await vectors()).size).toBe(16)
  })
})

describe('切段与合并', () => {
  const fields = (...texts: string[]) => texts.map((text) => ({ text, weight: 1 }))

  test('标题加摘要一段，每条常见问法一段，正文 300 字以内一段、前面加标题，太长的段落切开', () => {
    const long = '长'.repeat(650)
    const cut = segmentsOf(
      fields(
        '标题',
        '问法一\n问法二',
        '摘要',
        `${'甲'.repeat(200)}\n\n${'乙'.repeat(90)}\n${long}`,
      ),
    )
    expect(cut.map((s) => s.text)).toEqual([
      '标题\n摘要',
      '问法一',
      '问法二',
      `标题\n${'甲'.repeat(200)}\n${'乙'.repeat(90)}\n`,
      `标题\n${'长'.repeat(300)}\n`,
      `标题\n${'长'.repeat(300)}\n`,
      `标题\n${'长'.repeat(50)}\n`,
    ])
    expect(cut[3]?.source.startsWith('甲')).toBe(true)
    expect(new Set(cut.map((s) => s.hash)).size).toBe(6)
  })

  test('超过 512 个词元的截断，不报错；截掉的部分不影响结果', async () => {
    const run = (tail: string) =>
      rankByMeaning(
        '长'.repeat(600),
        [{ id: 'a', fields: fields(`${'标题很长 '.repeat(300)}${tail}`, '', '', '') }],
        () => new Map(),
      )
    const [a, b] = [await run('甲'), await run('乙')]
    expect(a.hits.map((h) => h.id)).toEqual(['a'])
    expect([...a.fresh.values()]).toEqual([...b.fresh.values()])
    expect([...a.fresh.keys()]).not.toEqual([...b.fresh.keys()])
  })

  test('两边各取前 50 名，得分是 1/(60+名次) 之和；同分按词的在前，再按标识', () => {
    expect(mergeRanks(['b', 'a'], ['a', 'b', 'c'])).toEqual([
      { id: 'b', score: 1 / 60 + 1 / 61 },
      { id: 'a', score: 1 / 61 + 1 / 60 },
      { id: 'c', score: 1 / 62 },
    ])
    expect(mergeRanks(['z'], ['a']).map((h) => h.id)).toEqual(['z', 'a'])
    const word = Array.from({ length: 60 }, (_, i) => `w${i}`)
    const meaning = [...Array.from({ length: 55 }, (_, i) => `m${i}`), 'w59']
    const merged = mergeRanks(word, meaning).map((h) => h.id)
    // 意思相近的只取 50 名；按词对上的一条不少，50 名以后的接在最后。
    expect(merged).toHaveLength(110)
    expect(merged.slice(-10)).toEqual(word.slice(50))
    expect(merged).not.toContain('m50')
    // 按词第 53 名正好是按意思第一：照样接在后面。
    const names = Array.from({ length: 53 }, (_, i) => `${i}`)
    expect(mergeRanks(names, ['52', '1']).map((h) => h.id)).toEqual(['1', '0', ...names.slice(2)])
  })

  test('要的条数多于 50：对上词的一条不少，50 名以后的按词的先后接在后面', async () => {
    for (let i = 0; i < 60; i++)
      note(`lamp-${i}`, { title: '灯塔', summary: `${'塔'.repeat(i)}说明` })
    const { scanHomeBrain } = await import('../src/entries.ts')
    const { rankFieldsOf } = await import('../src/kb/catalogue.ts')
    const word = rankDocs(
      '灯塔',
      value(await scanHomeBrain(home)).entries.map((e) => ({
        ref: e.id,
        id: e.id,
        fields: rankFieldsOf(e),
      })),
    ).map((h) => h.id)
    const { results } = await search({ query: '灯塔', limit: 100 })
    expect(results).toHaveLength(60)
    expect(results.slice(50).map((r) => r.id)).toEqual(word.slice(50))
  }, 30_000)

  test('常见问法一条一段：技能按顿号或空格分开，普通条目的问法里的空格保留', async () => {
    const { rankFieldsOf } = await import('../src/kb/catalogue.ts')
    const { trustedEntryOf } = await import('../src/entries.ts')
    const { renderEntry } = await import('../src/write/api.ts')
    const sources = (path: string, header: Record<string, unknown>) => {
      const r = trustedEntryOf(path, Buffer.from(renderEntry(header, '')))
      if (!r.ok) throw new Error(path)
      return segmentsOf(rankFieldsOf(r.entry)).map((s) => s.source)
    }
    const skill = (aliases: string) =>
      sources('skills/doc/SKILL.md', skillHeaderOf('doc', { metadata: { aliases } })).slice(1)
    expect(skill('写文档、写 手册')).toEqual(['写文档', '写 手册'])
    expect(skill('写文档 写手册  做说明')).toEqual(['写文档', '写手册', '做说明'])
    expect(
      sources('internal/a.md', internalHeaderOf('note', { aliases: ['Claude Code 怎么装'] })),
    ).toContain('Claude Code 怎么装')
  })
})

describe('在单独的进程里', () => {
  const idsOf = (r: { data: { results: { id: string }[] } }) => r.data.results.map((x) => x.id)
  const probe = async (
    mode: 'offline' | 'broken' | 'corrupt' | `poison:${string}` | `together:${string}`,
    ...queries: string[]
  ) => {
    const args = [join(import.meta.dir, 'fixtures/meaning-probe.ts'), mode, home, ...queries]
    const sandbox =
      mode === 'offline' && process.platform === 'darwin'
        ? ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)']
        : []
    const [bin, ...rest] = [...sandbox, process.execPath, ...args] as [string, ...string[]]
    const { stdout, stderr } = await promisify(execFile)(bin, rest, { timeout: 60_000 })
    return { ...JSON.parse(stdout.trim().split('\n').at(-1) as string), stderr }
  }

  test('断网：第一次检索按词和按意思都照常，没有任何对外连接', async () => {
    library()
    const r = await probe('offline', LEAVE, '停用账号')
    expect([r.attempts, r.controls]).toEqual([[], 2])
    expect(r.results[0].data.results[0].id).toBe('internal/leave')
    expect(r.results[0].data.note).toBe(KB_SIMILAR_NOTE)
    expect(r.results[1].data.results[0].id).toBe('internal/leave')
    expect(r.check).toMatchObject({ ok: true })
  }, 60_000)

  test('推理库加载不了：按词照常返回、不报错，只告诉一次；体检写明只按词找、原因和怎么修', async () => {
    library()
    note('renew', { title: '域名续费' })
    const r = await probe('broken', '续费', LEAVE)
    expect(r.results[0].data.results.map((x: { id: string }) => x.id)).toEqual(['internal/renew'])
    expect(r.results[1].data).toMatchObject({ results: [], note: KB_NOT_FOUND_NOTE })
    expect(r.told).toHaveLength(1)
    expect(r.check).toMatchObject({ ok: false, severity: 'warning' })
    expect(r.check.message).toContain('检索现在只按词找：运行小模型的组件打不开')
    expect(r.check.message).toContain('打不开推理库')
    expect(r.check.hint).toContain('bun install')
  }, 60_000)

  test('模型文件坏了：按词照常返回，体检给的办法是恢复模型文件', async () => {
    note('renew', { title: '域名续费' })
    const r = await probe('corrupt', '续费')
    expect(r.results[0].data.results.map((x: { id: string }) => x.id)).toEqual(['internal/renew'])
    expect(r.told).toHaveLength(1)
    expect(r.check.message).toContain('小模型的文件坏了')
    expect(r.check.hint).toContain('git checkout -- packages/core/models')
  }, 60_000)

  test.each([
    ['搜的话', '续', ['续费', '续费']],
    ['条目的文字', '域', ['续费', '续费']],
  ])(
    '加载好以后，算%s时出错：丢掉按意思的排名，按词照常返回，只告诉一次，原文不外漏',
    async (_, bad, queries) => {
      library()
      note('renew', { title: '域名续费' })
      const r = await probe(`poison:${bad}`, ...queries)
      for (const found of r.results)
        expect(found.data.results.map((x: { id: string }) => x.id)).toEqual(['internal/renew'])
      expect(r.told).toEqual(['小模型算到一半出错，已经停用'])
      expect(r.check.message).toBe('检索现在只按词找：小模型算到一半出错，已经停用')
      expect(r.check.hint).toContain('git checkout -- packages/core/models 和 bun install')
      expect(r.stderr).toBe('')
    },
    60_000,
  )

  test('几个同时搜、其中一个出错停用：别的也不再往下算，都只按词返回，不留下算了一半的向量', async () => {
    library()
    note('renew', { title: '域名续费' })
    const r = await probe('together:续', '停用账号', '续费', LEAVE)
    expect(r.results.map(idsOf)).toEqual([['internal/leave'], ['internal/renew'], []])
    expect([r.told.length, r.later]).toEqual([1, 0])
    expect((await vectors()).size).toBe(0)
  }, 60_000)
})
