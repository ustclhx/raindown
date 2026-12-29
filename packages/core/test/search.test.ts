import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { initRaindownHome } from '../src/init.ts'
import { kbGetOp, kbQueryOp, kbSearchOp } from '../src/ops/search.ts'
import type { Result } from '../src/result.ts'
import { kbGetOutput, kbQueryOutput, kbSearchOutput } from '../src/schema/search.ts'
import { searchIndex } from '../src/search/index-db.ts'
import { openDatabase } from '../src/sqlite.ts'
import { internalHeaderOf, tempHome, writeKbFile, writeText } from './helpers.ts'

/** 在临时 brain 写一条内部知识（`internal/<name>.md`），模拟本人手改。 */
const writeEntry = (home: string, id: string, header: Record<string, unknown>, body?: string) =>
  writeKbFile(home, `${id}.md`, header, body)
const note = (over: Record<string, unknown>) => internalHeaderOf('note', over)

function data<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error))
  return result.data
}

describe('检索、读取与结构化查询', () => {
  let home: string
  let previousHome: string | undefined
  const context = () => ({ home, actor: 'codex', via: 'mcp' as const })
  const output = async (query: string) => data(await kbSearchOp.run({ query }, context()))
  const search = async (query: string) => (await output(query)).results
  /** 按词有没有对上；没对上时 `results` 里的都只是意思相近的。 */
  const matched = async (query: string) => (await output(query)).note === undefined
  const query = async (...filters: string[]) =>
    data(await kbQueryOp.run({ filters }, context())).results
  beforeEach(async () => {
    home = tempHome('raindown-search-')
    previousHome = process.env.RAINDOWN_HOME
    process.env.RAINDOWN_HOME = home
    data(await initRaindownHome(home))
    writeEntry(
      home,
      'internal/east',
      internalHeaderOf('project', {
        title: '北边站',
        summary: '发货单产品与域名',
        sources: ['docs/east.md', 'docs/east-zh.md'],
      }),
      '北边站提供发货单查询。\n',
    )
    for (const [id, owner] of [
      ['a', 'website-saas'],
      ['b', 'product-app'],
      ['c', 'website-saas'],
    ]) {
      writeEntry(
        home,
        `internal/sources/${id}`,
        internalHeaderOf('resource', {
          title: `数据源 ${id}`,
          summary: '监控',
          workspace: `ws/${owner}`,
          resource_kind: 'service',
          provider: 'sentry',
          sources: ['用户确认（2026-10-01）'],
        }),
      )
    }
  })
  afterEach(() => {
    if (previousHome === undefined) delete process.env.RAINDOWN_HOME
    else process.env.RAINDOWN_HOME = previousHome
    rmSync(dirname(home), { recursive: true, force: true })
  })

  test('中文检索：三个字与两个字都返回完整摘要和匹配片段', async () => {
    for (const term of ['发货单', '域名']) {
      const results = await search(term)
      expect(await matched(term)).toBe(true)
      expect(results[0]).toMatchObject({ id: 'internal/east' })
      expect(results[0]).toMatchObject({
        tier: 'internal',
        type: 'project',
        title: '北边站',
        summary: '发货单产品与域名',
      })
      expect(results[0]?.snippet).toContain(term)
      expect(kbSearchOutput.safeParse({ results }).success).toBe(true)
    }
  })

  test('头部的其他标量和数组值也能全文匹配', async () => {
    writeEntry(
      home,
      'internal/fields',
      internalHeaderOf('resource', {
        title: '字段测试',
        summary: '无关',
        alias: '发货单',
        tags: ['域名'],
      }),
      '正文没有关键词',
    )
    for (const term of ['发货单', '域名']) {
      expect((await search(term)).map((r) => r.id)).toContain('internal/fields')
    }
  })

  test('按字段查询：多条件 AND、数组包含、重复字段、标量值和稳定 id 顺序', async () => {
    const results = await query('type=resource', 'workspace=ws/website-saas')
    expect(results.map((r) => r.id)).toEqual(['internal/sources/a', 'internal/sources/c'])
    expect(kbQueryOutput.safeParse({ results }).success).toBe(true)
    expect(
      (await query('sources=docs/east.md', 'sources=docs/east-zh.md')).map((r) => r.id),
    ).toEqual(['internal/east'])
    expect(await query('sources=docs/east.md', 'sources=不存在')).toEqual([])
    expect((await query('tier=internal', 'resource_kind=service')).length).toBe(3)
    writeEntry(
      home,
      'internal/values',
      internalHeaderOf('resource', {
        title: '值测试',
        summary: 's',
        active: false,
        count: 3,
        empty: null,
        code: 'a=b',
      }),
    )
    expect(
      (await query('active=false', 'count=3', 'empty=null', 'code=a=b')).map((r) => r.id),
    ).toEqual(['internal/values'])
    expect(await query("workspace=' OR 1=1 --")).toEqual([])
  })

  test('过滤条件格式不合法时返回稳定的 invalid_filter 用法错误', async () => {
    for (const filters of [[], ['type'], ['=value'], ['owner='], ['owner= '], ['bad key=value']]) {
      expect(await kbQueryOp.run({ filters }, context())).toMatchObject({
        ok: false,
        error: { kind: 'usage', code: 'invalid_filter' },
      })
    }
  })

  test('读取：agent 拿公开视图，本人命令行拿完整记录；缺失、旧格式、外部调研返回 not_found', async () => {
    const entry = data(await kbGetOp.run({ id: 'internal/east' }, context()))
    expect(entry).toEqual({
      id: 'internal/east',
      tier: 'internal',
      type: 'project',
      title: '北边站',
      summary: '发货单产品与域名',
      body: '北边站提供发货单查询。\n',
      version: null,
      fields: {
        type: 'project',
        workspace: 'ws/website-saas',
        sources: ['docs/east.md', 'docs/east-zh.md'],
        verified_on: '2026-12-01',
      },
      stale: false,
    })
    expect(kbGetOutput.safeParse(entry).success).toBe(true)
    const owner = data(
      await kbGetOp.run({ id: 'internal/east' }, { home, actor: 'user', via: 'cli' }),
    )
    expect(owner).toMatchObject({ file: 'brain/internal/east.md', bytes: expect.any(Number) })
    const ownerFields = owner as Record<string, unknown>
    expect(
      typeof ownerFields.digest === 'string' && typeof ownerFields.raw_header === 'string',
    ).toBe(true)
    writeText(join(home, 'brain/products/old.md'), '---\ntype: product\ntitle: 旧\n---\n')
    writeText(join(home, 'brain/research/demo/r-0123456789ab.md'), '坏的外部调研')
    for (const id of [
      'missing',
      '../AGENTS',
      '../../etc/passwd',
      'products/old',
      'research/demo/r-0123456789ab',
    ]) {
      expect(await kbGetOp.run({ id }, context())).toMatchObject({
        ok: false,
        error: { kind: 'failure', code: 'not_found' },
      })
    }
  })

  test('增量同步检测相同 mtime 的内容修改，并清除旧的全文和字段值', async () => {
    expect(await matched('发货单')).toBe(true)
    const file = join(home, 'brain/internal/east.md')
    const before = statSync(file)
    writeEntry(
      home,
      'internal/east',
      internalHeaderOf('project', {
        title: '新品牌',
        summary: '新说明',
        workspace: 'ws/product-app',
      }),
      '新说明查询',
    )
    utimesSync(file, before.atime, before.mtime)
    expect(await matched('新说明')).toBe(true)
    expect((await search('新说明'))[0]?.id).toBe('internal/east')
    expect(await matched('发货单')).toBe(false)
    expect(JSON.stringify(await search('发货单'))).not.toContain('发货单')
    expect(await query('sources=docs/east-zh.md')).toEqual([])
    expect((await query('workspace=ws/product-app')).map((r) => r.id)).toEqual([
      'internal/east',
      'internal/sources/b',
    ])
  })

  test('增量同步发现新增和删除，且每次结构化查询也先同步', async () => {
    await search('发货单')
    writeEntry(home, 'internal/new', note({ title: '新增内容', summary: '新标签' }))
    expect((await query('type=note')).map((r) => r.id)).toEqual(['internal/new'])
    expect((await search('新增内容'))[0]?.id).toBe('internal/new')
    unlinkSync(join(home, 'brain/internal/new.md'))
    expect(await matched('新增内容')).toBe(false)
    expect((await search('新增内容')).map((r) => r.id)).not.toContain('internal/new')
    expect(await query('type=note')).toEqual([])
  })

  test('删除 index.db 后自动重建，版本不匹配时也整体重建', async () => {
    const expected = await search('发货单')
    const file = join(home, 'state/index.db')
    unlinkSync(file)
    expect(await search('发货单')).toEqual(expected)
    const db = await openDatabase(file)
    db.exec("UPDATE entries SET title = '错误缓存'; PRAGMA user_version = 0")
    db.close()
    expect(await search('发货单')).toEqual(expected)
  })

  test('journal 可检索、读取、过滤，默认排在普通条目之后，删除后也同步移除', async () => {
    writeText(join(home, 'brain/journal/2026-10-24.md'), '# 日志\n\n发货单部署完成\n')
    const both = (await search('发货单')).map((r) => r.id)
    expect([both[0], both.at(-1)]).toEqual(['internal/east', 'journal/2026-10-24'])
    const without = data(
      await kbSearchOp.run({ query: '发货单', includeJournal: false }, context()),
    )
    expect(without.results[0]?.id).toBe('internal/east')
    expect(without.results.some((r) => r.tier === 'journal')).toBe(false)
    const internalOnly = data(
      await kbSearchOp.run({ query: '发货单', tier: 'internal' }, context()),
    )
    expect(internalOnly.results[0]?.id).toBe('internal/east')
    expect(internalOnly.results.every((r) => r.tier === 'internal')).toBe(true)
    expect(data(await kbGetOp.run({ id: 'journal/2026-10-24' }, context()))).toMatchObject({
      tier: 'journal',
      body: '# 日志\n\n发货单部署完成\n',
    })
    unlinkSync(join(home, 'brain/journal/2026-10-24.md'))
    expect(await matched('部署完成')).toBe(false)
    expect((await search('部署完成')).some((r) => r.tier === 'journal')).toBe(false)
  })

  test('检索语法的操作符和通配符都当普通文字，不报错也不扩大结果', async () => {
    writeEntry(
      home,
      'internal/literal',
      note({ title: '字面值', summary: '字面' }),
      'a"b 星号* 保留OR 单独% 下划_ 路径\\ 发货单 OR 不存在',
    )
    for (const term of ['"', '*', 'OR', 'a"b', '%', '_', '\\', '发货单 OR 不存在']) {
      const output = data(await kbSearchOp.run({ query: term, type: 'note' }, context()))
      expect(output.note).toBeUndefined()
      expect(output.results.map((r) => r.id)).toEqual(['internal/literal'])
    }
    // OR 不是操作符，只是一个词：三个词都有的排在前面。
    expect((await search('发货单 OR 未收录')).slice(0, 2).map((r) => r.id)).toEqual([
      'internal/literal',
      'internal/east',
    ])
    for (const term of ['"""', '***', 'NEAR(未收录)']) {
      expect(await matched(term)).toBe(false)
    }
  })

  test('按相关度排序，支持类型和数量限制，human 输出包含缩进片段', async () => {
    writeEntry(home, 'internal/body', note({ title: '正文匹配', summary: '无' }), '发货单')
    writeEntry(home, 'internal/title', note({ title: '发货单', summary: '无' }), '其他内容')
    const output = data(
      await kbSearchOp.run({ query: '发货单', type: 'note', limit: 1 }, context()),
    )
    expect(output.results.map((r) => r.id)).toEqual(['internal/title'])
    expect(kbSearchOp.human?.(output)).toBe('internal/title — 发货单：无\n  发货单')
  })

  test('未初始化时返回 not_initialized', async () => {
    expect(await searchIndex(join(home, 'missing'), { query: '发货单' })).toMatchObject({
      ok: false,
      error: { code: 'not_initialized' },
    })
  })
})
