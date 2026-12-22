import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type DailyReport, git, renderDailyReport } from '@raindown/core'
import { internalHeaderOf, writeKbFile, writeText } from '../../core/test/helpers.ts'
import { createDailyReports } from '../src/reports/daily.ts'
import { deliveryEnv } from './delivery-fixtures.ts'

/**
 * 外部调研的隔离：日报路径（add-reviewed-knowledge 8A.2；research-isolation"日志、提交号与派生物不泄露外部调研"，
 * "巡检与日报只给本人计数与标识"）。第 2 节建立 `research-isolation.test.ts` 后，由后合并的一方把这里并过去。
 *
 * 同一个知识库"有它／没有它"各算一份日报：没过期的外部调研让日报逐字节相同；过期的只让
 * `knowledge.counts.research_expired` 多 1，key 不变、不提醒。标题、摘要、正文、出处里的标记串不出现在
 * 日报事件、收件箱条目、正文、中枢日志与账本库文件（含 -wal）里。
 */

const PLANNED = new Date(2026, 11, 22, 8, 30).getTime()
const DATE = '2026-12-21'
const RESEARCH = 'brain/research/xuanxue-saas/r-0123456789ab.md'
const BROKEN_RESEARCH = 'brain/research/xuanxue-saas/r-ba9876543210.md'

/** 运行时拼出的标记串：标题、摘要、正文、出处各一个。 */
const marks = [1, 2, 3, 4].map((n) => ['RD', 'RESEARCH', 'DAILY', String(n)].join('-'))

function writeResearch(home: string, expiresOn: string): void {
  writeKbFile(
    home,
    RESEARCH.slice('brain/'.length),
    {
      title: `标题 ${marks[0]}`,
      summary: `摘要 ${marks[1]}`,
      workspace: 'ws/xuanxue-saas',
      sources: [`https://example.com/${marks[3]}`],
      written_by: 'user',
      written_at: '2026-12-01T00:00:00Z',
      expires_on: expiresOn,
    },
    `正文 ${marks[2]}\n`,
  )
  // 一条坏的外部调研：头部读不出来，同样只该是一个标识。
  writeText(join(home, BROKEN_RESEARCH), `---\ntitle: [${marks[0]}\n---\n${marks[2]}\n`)
}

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

/** 一个知识库：一条断链、一条过期资源，外部调研按 `research` 给。算一份日报，带回能看到的全部输出。 */
async function run(research: 'none' | 'fresh' | 'expired') {
  const e = await deliveryEnv()
  try {
    writeKbFile(
      e.home,
      'internal/hub.md',
      internalHeaderOf('note'),
      '见 [[internal/nope]]、[[internal/old]]\n',
    )
    writeKbFile(
      e.home,
      'internal/old.md',
      internalHeaderOf('resource', { verified_on: '2026-01-01' }),
    )
    if (research !== 'none')
      writeResearch(e.home, research === 'fresh' ? '2027-12-31' : '2026-01-01')
    await commitAll(e.home)
    // 正向对照：标记串确实在知识库的文件里。
    const planted =
      research === 'none' ||
      marks.every((m) => readFileSync(join(e.home, RESEARCH), 'utf8').includes(m))
    const logs: string[] = []
    const reports = createDailyReports({
      ledger: e.store,
      clock: { now: () => PLANNED },
      home: e.home,
      logger: { warn: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? '')}`) },
    })
    expect(await reports.fire(PLANNED)).toBe(true)
    const report = e.store.dailyReport(DATE) as DailyReport
    const events = JSON.stringify(
      e.store.eventsAfter(0, undefined, 100_000).filter((x) => x.type === 'report.daily'),
    )
    const items = JSON.stringify(e.store.listInboxItems({ limit: 1000 }))
    const files = [e.ledgerPath, `${e.ledgerPath}-wal`]
      .filter((p) => existsSync(p))
      .map((p) => readFileSync(p).toString('latin1'))
    const utf8Marks = marks.map((m) => Buffer.from(m, 'utf8').toString('latin1'))
    const leaked = {
      events: marks.some((m) => events.includes(m)),
      items: marks.some((m) => items.includes(m)),
      text: marks.some((m) => renderDailyReport(report).includes(m)),
      logs: marks.some((m) => logs.join('\n').includes(m)),
      ledger: utf8Marks.some((m) => files.some((f) => f.includes(m))),
    }
    return { report, text: renderDailyReport(report), leaked, planted, logs }
  } finally {
    e.cleanup()
  }
}

const NO_LEAK = { events: false, items: false, text: false, ledger: false, logs: false }

describe('日报里外部调研只出现计数', () => {
  test('没过期的外部调研：有它与没有它的日报逐字节相同', async () => {
    const without = await run('none')
    const withIt = await run('fresh')
    expect(withIt.planted).toBe(true)
    expect(JSON.stringify(withIt.report)).toBe(JSON.stringify(without.report))
    expect(withIt.text).toBe(without.text)
    expect([withIt.leaked, without.leaked]).toEqual([NO_LEAK, NO_LEAK])
    // 两份都有知识一节，确实跑了巡检（断链与过期都在）。
    expect([
      without.report.knowledge?.counts.broken_link,
      without.report.knowledge?.counts.stale,
    ]).toEqual([1, 1])
  })

  test('过期的外部调研：只多一个 research_expired 计数，key、新问题、提醒都不变；四处标记都不出现', async () => {
    const without = await run('none')
    const expired = await run('expired')
    expect(expired.planted).toBe(true)
    expect(expired.report.knowledge?.counts.research_expired).toBe(1)
    const k = expired.report.knowledge as NonNullable<DailyReport['knowledge']>
    const normalized = {
      ...expired.report,
      knowledge: { ...k, counts: { ...k.counts, research_expired: 0 } },
    }
    expect(JSON.stringify(normalized)).toBe(JSON.stringify(without.report))
    expect(expired.leaked).toEqual(NO_LEAK)
    expect(expired.text).toContain('外部调研过了保质期 1 处')
  })
})
