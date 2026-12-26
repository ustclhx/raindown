import { describe, expect, test } from 'bun:test'
import { renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  type DailyReport,
  git,
  type ReportKnowledge,
  renderDailyReport,
  reportPatrolOf,
} from '@raindown/core'
import { internalHeaderOf, writeKbFile, writeText } from '../../core/test/helpers.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import { deliveryEnv } from './delivery-fixtures.ts'

/**
 * 日报的知识一节在中枢里（add-reviewed-knowledge 8A，design D12；knowledge-patrol"日报的知识一节"、
 * daily-report"知识库有新问题"）：对 brain 当前提交跑巡检，与这一天之前最近一份有知识统计的日报比；新问题只提醒一次，
 * 旧问题不打扰；读不到知识库时日报照常生成；账本写入收口核对"新出现"，重放不受影响。
 */

const at = (d: number, h = 8, m = 30) => new Date(2026, 11, d, h, m, 0).getTime()
const dateOf = (d: number) => `2026-12-${String(d - 1).padStart(2, '0')}`

/** 运行时拼出的标记串：条目标题里放它，确认日报不带标题。 */
const TITLE_MARK = ['RD', 'KB', 'TITLE', 'MARK'].join('-')

async function commitAll(home: string): Promise<void> {
  const dir = join(home, 'brain')
  expect((await git(dir, ['add', '-A'])).code).toBe(0)
  const c = await git(dir, [
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'x',
  ])
  expect(c.code).toBe(0)
}

type Env = Awaited<ReturnType<typeof deliveryEnv>>

/** 按 12 月 d 日 08:30 的计划时刻算一份日报（日期是前一天）；返回入账的那份。 */
async function fire(e: Env, d: number, o: { home?: boolean; logs?: string[] } = {}) {
  const reports = createDailyReports({
    ledger: e.store,
    clock: { now: () => at(d) },
    ...(o.home === false ? {} : { home: e.home }),
    logger: { warn: (m, x) => o.logs?.push(`${m} ${JSON.stringify(x ?? '')}`) },
  })
  expect(await reports.fire(at(d))).toBe(true)
  const r = e.store.dailyReport(dateOf(d))
  if (!r) throw new Error('没有入账')
  return r
}
const item = (e: Env, d: number) => e.store.getInboxItem(`rpt.${dateOf(d)}`)

/** 一条有断链的笔记（标题带标记串）。 */
const brokenNote = (home: string, name: string, targets: string[]) =>
  writeKbFile(
    home,
    `internal/${name}.md`,
    internalHeaderOf('note', { title: `${TITLE_MARK} ${name}` }),
    `${targets.map((t) => `见 [[internal/${t}]]`).join('\n')}\n`,
  )
/** 一条出处只有外部调研的资源（手改出来的 no_source）。 */
const noSource = (home: string, ok = false) =>
  writeKbFile(
    home,
    'internal/res-a.md',
    internalHeaderOf('resource', {
      title: `${TITLE_MARK} 资源`,
      sources: ok ? ['用户确认（2026-12-01）'] : ['research/xuanxue-saas/r-0123456789ab'],
    }),
  )

describe('新问题只提醒一次，旧问题不打扰', () => {
  test('断链一直在不提醒；没提交的改动不算；提交一条没出处的提醒一次；隔几天与最近一份比；修好后又出现再提醒', async () => {
    const e = await deliveryEnv()
    try {
      brokenNote(e.home, 'hub', ['nope'])
      await commitAll(e.home)
      // 第一份（上一份不存在）：全算已知。
      const d1 = await fire(e, 22)
      expect([
        reportPatrolOf(d1)?.counts.broken_link,
        reportPatrolOf(d1)?.new,
        d1.attention,
      ]).toEqual([1, [], false])
      expect(item(e, 22)).toBeNull()
      // 只有旧问题的一天。
      const d2 = await fire(e, 23)
      expect([
        reportPatrolOf(d2)?.counts.broken_link,
        reportPatrolOf(d2)?.new,
        d2.attention,
      ]).toEqual([1, [], false])
      expect(item(e, 23)).toBeNull()
      // 工作区里有没提交的没出处资源：不算。
      noSource(e.home)
      const d3 = await fire(e, 24)
      expect([reportPatrolOf(d3)?.counts.no_source, d3.attention]).toEqual([0, false])
      // 提交后：新出现一条，进收件箱，理由"知识库有新问题"。
      await commitAll(e.home)
      const d4 = await fire(e, 25)
      expect([reportPatrolOf(d4)?.counts.no_source, reportPatrolOf(d4)?.new.length]).toEqual([1, 1])
      expect(d4.attention_reasons).toEqual(['knowledge_new'])
      const body = item(e, 25)?.body ?? ''
      expect([
        body.includes('- 知识库有新问题'),
        body.includes(
          '知识库：有 2 处要整理（链接断了 1 处、没写出处 1 处），其中 1 处是新出现的。',
        ),
        body.includes('到网页知识页"需要整理"（/ui/knowledge/patrol）看'),
      ]).toEqual([true, true, true])
      // 第二天仍在、没有别的新问题：不进收件箱。
      const d5 = await fire(e, 26)
      expect([reportPatrolOf(d5)?.new, d5.attention, item(e, 26)]).toEqual([[], false, null])
      // 中间缺一天日报（中枢没开），修好后与最近一份比：没有新问题。
      noSource(e.home, true)
      await commitAll(e.home)
      const d7 = await fire(e, 28)
      expect([reportPatrolOf(d7)?.counts.no_source, reportPatrolOf(d7)?.new, d7.attention]).toEqual(
        [0, [], false],
      )
      // 同一问题修好后又出现：算新出现。
      noSource(e.home)
      await commitAll(e.home)
      const d8 = await fire(e, 29)
      expect(reportPatrolOf(d8)?.new).toEqual(reportPatrolOf(d4)?.new as string[])
      expect(d8.attention_reasons).toEqual(['knowledge_new'])
      // 日报事件与条目里没有条目标题。
      const events = JSON.stringify(
        e.store.eventsAfter(0, undefined, 100_000).filter((x) => x.type === 'report.daily'),
      )
      const bodies = e.store.listInboxItems({ limit: 1000 }).map((i) => i.body)
      expect([events.includes(TITLE_MARK), bodies.some((b) => b.includes(TITLE_MARK))]).toEqual([
        false,
        false,
      ])
    } finally {
      e.cleanup()
    }
  })

  test('升级当天：上一份日报没有知识一节，今天 30 条问题（含旧格式文件）全算已知，不进收件箱', async () => {
    const e = await deliveryEnv()
    try {
      // 升级前的日报：没有知识一节。
      const before = await fire(e, 22, { home: false })
      expect(before.knowledge).toBeUndefined()
      brokenNote(
        e.home,
        'hub',
        Array.from({ length: 25 }, (_, i) => `nope-${i}`),
      )
      for (let i = 0; i < 5; i++) writeText(join(e.home, `brain/resources/old-${i}.md`), '旧\n')
      await commitAll(e.home)
      const r = await fire(e, 23)
      expect([
        reportPatrolOf(r)?.counts.broken_link,
        reportPatrolOf(r)?.counts.legacy,
        reportPatrolOf(r)?.new,
        r.attention,
        item(e, 23),
      ]).toEqual([25, 5, [], false, null])
    } finally {
      e.cleanup()
    }
  })

  test('问题太多：要提醒的 600 条，没列全、不判新增、不进收件箱，正文写"没列全"', async () => {
    const e = await deliveryEnv()
    try {
      await fire(e, 22)
      brokenNote(
        e.home,
        'hub',
        Array.from({ length: 600 }, (_, i) => `nope-${i}`),
      )
      await commitAll(e.home)
      const r = await fire(e, 23)
      expect([
        reportPatrolOf(r)?.truncated,
        reportPatrolOf(r)?.keys.length,
        reportPatrolOf(r)?.new,
        r.attention,
        item(e, 23),
      ]).toEqual([true, 500, [], false, null])
      expect(renderDailyReport(r)).toContain('知识库问题超过 500 条，没列全，请到知识页看。')
      // 第二天降到 3 条：上一份没列全，仍不判新增。
      brokenNote(e.home, 'hub', ['a', 'b', 'c'])
      await commitAll(e.home)
      const next = await fire(e, 24)
      expect([reportPatrolOf(next)?.truncated, reportPatrolOf(next)?.new, next.attention]).toEqual([
        false,
        [],
        false,
      ])
    } finally {
      e.cleanup()
    }
  })
})

describe('知识库读不到时日报照常生成', () => {
  test('不是仓库：日报照常、没有知识一节、不因此提醒，日志只写原因代码；首次读到时全算已知；没有 brain 目录同样', async () => {
    const e = await deliveryEnv()
    try {
      brokenNote(e.home, 'hub', ['nope'])
      await commitAll(e.home)
      const gitDir = join(e.home, 'brain/.git')
      const moved = join(e.home, 'brain-git-aside')
      renameSync(gitDir, moved)
      const logs: string[] = []
      const r = await fire(e, 22, { logs })
      expect([r.knowledge, r.attention]).toEqual([undefined, false])
      expect(logs).toEqual(['知识库读不到，这份日报没有知识一节 {"reason":"not_repository"}'])
      expect(renderDailyReport(r).includes('知识库')).toBe(false)
      renameSync(moved, gitDir)
      const back = await fire(e, 23)
      expect([
        reportPatrolOf(back)?.counts.broken_link,
        reportPatrolOf(back)?.new,
        back.attention,
      ]).toEqual([1, [], false])
      rmSync(join(e.home, 'brain'), { recursive: true, force: true })
      const gone = await fire(e, 24, { logs })
      expect([gone.knowledge, gone.attention, logs.at(-1)]).toEqual([
        undefined,
        false,
        '知识库读不到，这份日报没有知识一节 {"reason":"not_initialized"}',
      ])
    } finally {
      e.cleanup()
    }
  })
})

describe('账本：写入收口与重放分开', () => {
  test('"新出现"要与上一份日报比得出，写入时核对；重建投影时照原样重放', async () => {
    const e = await deliveryEnv()
    try {
      brokenNote(e.home, 'hub', ['nope'])
      await commitAll(e.home)
      const first = await fire(e, 22)
      const keys = reportPatrolOf(first)?.keys ?? []
      // 伪造的一份：多了一个 key，却说没有新问题。
      const extra = 'abcdef012345'
      const forged: DailyReport = {
        ...first,
        date: dateOf(23),
        knowledge: {
          ...(reportPatrolOf(first) as ReportKnowledge),
          counts: {
            ...(reportPatrolOf(first) as ReportKnowledge).counts,
            broken_link: 2,
          },
          keys: [...keys, extra],
          new: [],
        },
      }
      const rejected = e.store.appendMany([{ type: 'report.daily', payload: forged }], {
        actor: 'hub',
      })
      expect(!rejected.ok && rejected.error.code).toBe('invalid_event')
      // 前后不一致（有新增却没给理由）也在写入时被拒。
      const noReason = e.store.appendMany(
        [
          {
            type: 'report.daily',
            payload: {
              ...forged,
              knowledge: {
                ...(forged.knowledge as NonNullable<DailyReport['knowledge']>),
                new: [extra],
              },
            },
          },
        ],
        { actor: 'hub' },
      )
      expect(!noReason.ok && noReason.error.code).toBe('invalid_event')
      // 正向对照：照实写的那份（同批带条目）收下。
      const honest = e.store.appendMany(
        [
          {
            type: 'report.daily',
            payload: {
              ...forged,
              knowledge: {
                ...(forged.knowledge as NonNullable<DailyReport['knowledge']>),
                new: [extra],
              },
              attention: true,
              attention_reasons: ['knowledge_new'],
            },
          },
          {
            type: 'inbox.item_created',
            payload: {
              item_id: `rpt.${dateOf(23)}`,
              level: 'digest',
              source: 'digest',
              source_ref: dateOf(23),
              title: '日报',
              body: '知识库有新问题',
            },
          },
        ],
        { actor: 'hub' },
      )
      expect(honest.ok).toBe(true)
      const before = [e.store.dailyReport(dateOf(22)), e.store.dailyReport(dateOf(23))]
      expect(e.store.rebuild().ok).toBe(true)
      expect([e.store.dailyReport(dateOf(22)), e.store.dailyReport(dateOf(23))]).toEqual(before)
    } finally {
      e.cleanup()
    }
  })
})
