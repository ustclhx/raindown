import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  brainDir,
  commitBrain,
  docOf,
  kbWorld,
  normDoc,
  putBrain,
  WS,
} from './knowledge-e2e-fixtures.ts'
import { DAY, type Json, local, localDate, type World } from './observations-e2e-fixtures.ts'

/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）：验收 5"巡检"。
 *
 * 按 design D12 每类写一个只触发这一类的最小样例，本人在磁盘上手改并提交（绕过写入检查），分别看两处：
 * `raindown kb validate`（工作区，真实命令行）与中枢对当前提交的巡检（`GET /v1/reports/daily?today=true` 的知识一段）。
 * 再换成合法对照，两处都为空。
 *
 * 中枢与命令行取同一时区的今天，日期样例留足跨午夜余量。
 *
 * 已有单元测试覆盖、这里不重写的组合：各类的边界（恰好 90 天、恰好放下的规范组合）、优先级、稳定排序与 key
 * （`core/test/kb-patrol.test.ts`）；日报的新问题比对与截断（`hub/test/daily-report-knowledge.test.ts`）。
 */

const today = localDate(Date.now())
const T0 = local(Number(today.slice(0, 4)), Number(today.slice(5, 7)), Number(today.slice(8)), 10)
const RECENT = localDate(T0 - 30 * DAY)
const KINDS = [
  'invalid',
  'legacy',
  'norm_too_long',
  'playbook_broken',
  'broken_link',
  'no_source',
  'stale',
  'orphan',
  'research_expired',
] as const
type Kind = (typeof KINDS)[number]

const internal = (type: string, over: Record<string, unknown> = {}) => ({
  type,
  title: `一条${type}`,
  summary: '巡检样例',
  workspace: WS,
  sources: ['用户确认（2030-12-01）'],
  verified_on: RECENT,
  ...over,
})
const research = (expires_on: string) =>
  docOf(
    {
      title: '竞品调研',
      summary: '竞品定价',
      workspace: WS,
      sources: ['https://example.com/pricing'],
      written_by: 'user',
      written_at: `${RECENT}T00:00:00.000Z`,
      expires_on,
    },
    '正文\n',
  )
const RESEARCH = 'research/demo/r-0123456789ab.md'

/** 每类只触发这一类的最小样例：路径 → 内容。 */
const BAD: Record<Kind, Record<string, string>> = {
  // 规范带未知键（不用对象形状的 measure：它现在是决策的合法字段）。
  invalid: { 'norms/bad.md': normDoc(1, '规范正文', { colour: 'red' }) },
  legacy: { 'resources/x.md': '# 旧格式的资源\n' },
  // 手改绕过写入检查：两条各 1500 字节的全局规范，同一组合合计超过 3072。
  norm_too_long: {
    'norms/a.md': normDoc(1, 'a'.repeat(1500)),
    'norms/b.md': normDoc(1, 'b'.repeat(1500)),
  },
  // 做法的必读页不在库里。
  playbook_broken: {
    'skills/weekly/SKILL.md': docOf(
      { name: 'weekly', description: '周报' },
      '```yaml raindown-run\nkind: weekly-report\ngives:\n  - { name: report, label: 正文, type: text, max_length: 2000, required: true }\nreads: [internal/nope]\n```\n',
    ),
  },
  broken_link: {
    'internal/n.md': docOf(
      { type: 'note', title: '笔记', summary: '断链' },
      '见 [[internal/nope]]\n',
    ),
  },
  // 手改出来的资源，出处只有外部调研。
  no_source: {
    'internal/r.md': docOf(
      internal('resource', { resource_kind: 'domain', sources: ['research/demo/r-0123456789ab'] }),
    ),
  },
  stale: {
    'internal/r.md': docOf(internal('resource', { resource_kind: 'domain', verified_on: null })),
  },
  orphan: { 'internal/plan.md': docOf(internal('plan')) },
  research_expired: { [RESEARCH]: research(localDate(T0 - 2 * DAY)) },
}

/** 合法对照：一条字段齐全的规范、放得下的两条规范、journal 下的文件、代码块里的链接、有入口链接的计划与资源、
 * 30 天前核实、有一条非外部出处、没过期的调研。 */
const GOOD: Record<string, string> = {
  'norms/a.md': normDoc(1, 'a'.repeat(1500)),
  'norms/b.md': normDoc(1, 'b'.repeat(900)),
  'journal/2030-12-01.md': '# 2030-12-01\n\n随手记\n',
  'internal/p.md': docOf(
    internal('project'),
    '[[internal/plan]] [[internal/r]] [[internal/n]]\n\n```\n[[internal/nope]]\n```\n',
  ),
  'internal/plan.md': docOf(internal('plan')),
  'internal/r.md': docOf(
    internal('resource', {
      resource_kind: 'domain',
      sources: ['research/demo/r-0123456789ab', '用户确认（2030-12-01）'],
    }),
  ),
  'internal/n.md': docOf({ type: 'note', title: '笔记', summary: '没有出处的笔记' }),
  [RESEARCH]: research(localDate(T0 + 30 * DAY)),
}

describe('验收 5：巡检', () => {
  let w: World
  afterAll(async () => {
    await w?.close()
  }, 60_000)

  /** 两处巡检：命令行（退出码与按类计数）、中枢对当前提交（按类计数与需提醒的 key 数）。 */
  const patrol = async () => {
    const cli = await w.rd(['kb', 'validate'])
    // 有格式错误时退出码 1，报告在 details 里。
    const report: Json = cli.code === 0 ? cli.json?.data : cli.json?.error?.details
    const hub = await w.api('GET', '/v1/reports/daily?today=true')
    const k = hub.body?.data?.report?.knowledge
    expect([
      Array.isArray(report?.issues),
      Array.isArray(k?.keys),
      Object.keys(k?.counts ?? {}).sort(),
    ]).toEqual([true, true, [...KINDS].sort()])
    return {
      code: cli.code,
      cli: (report?.issues ?? []).map((i: Json) => i.kind),
      hubStatus: hub.status,
      hub: Object.entries(k?.counts ?? {}).flatMap(([kind, n]) =>
        Array.from({ length: Number(n) }, () => kind),
      ),
      keys: (k?.keys ?? []).length,
    }
  }

  const write = async (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) putBrain(w, path, text)
    await commitBrain(w, '巡检样例')
  }
  const remove = async (files: Record<string, string>) => {
    for (const path of Object.keys(files)) rmSync(join(brainDir(w), path), { force: true })
    await commitBrain(w, '删掉巡检样例')
  }

  test('每类一个只触发它的样例：命令行与中枢各报一条（invalid 退出码 1，其余 0）；换成合法对照后两处都为空、退出码 0', async () => {
    w = await kbWorld(T0)
    await w.start()
    // 起点：init 建的库两处都为空。
    expect(await patrol()).toEqual({ code: 0, cli: [], hubStatus: 200, hub: [], keys: 0 })
    const got: Record<string, unknown> = {}
    for (const kind of KINDS) {
      await write(BAD[kind])
      got[kind] = await patrol()
      await remove(BAD[kind])
    }
    // 需提醒的类进 key；legacy、orphan、research_expired 不提醒（design D12）。
    const remind = (kind: Kind) => (['legacy', 'orphan', 'research_expired'].includes(kind) ? 0 : 1)
    expect(got).toEqual(
      Object.fromEntries(
        KINDS.map((kind) => [
          kind,
          {
            code: kind === 'invalid' ? 1 : 0,
            cli: [kind],
            hubStatus: 200,
            hub: [kind],
            keys: remind(kind),
          },
        ]),
      ),
    )
    // 合法对照：同样的路径换成合法内容，两处都为空、退出码 0。
    await write(GOOD)
    expect(await patrol()).toEqual({ code: 0, cli: [], hubStatus: 200, hub: [], keys: 0 })
    await w.stop()
  }, 120_000)
})
