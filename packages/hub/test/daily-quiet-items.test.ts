import { afterEach, describe, expect, test } from 'bun:test'
import {
  hasReportOutcomes,
  type InboxLevel,
  type InboxSource,
  parseInboxConfig,
  REPORT_OUTCOMES_HEADING,
  renderDailyReport,
  withoutReportOutcomes,
} from '@raindown/core'
import { bindInboxLevels } from '../src/index.ts'
import { must } from './ledger-helpers.ts'
import { dec, type OutcomeEnv, outcomeEnv, WS } from './outcomes-fixtures.ts'

/**
 * 日报怎么对待只进日报的条目：关哪些、列哪些、哪天算要看一眼（docs/inbox.md "日报"）。
 * 条目直接写进账本，级别就是设置算出来的结果；日报按计划时刻真算。
 */

const envs: OutcomeEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})
async function env() {
  const e = await outcomeEnv()
  envs.push(e)
  await e.fire(20)
  return e
}

function put(
  e: OutcomeEnv,
  item_id: string,
  source: InboxSource,
  level: InboxLevel,
  title: string,
) {
  const payload = { item_id, source, level, title, source_ref: 'x' }
  must(e.store.append({ type: 'inbox.item_created', workspace: WS, payload }, { actor: 'hub' }))
}

/** 12 月 d 日算的日报（日期是前一天）与它的收件箱条目正文。 */
async function fire(e: OutcomeEnv, d: number) {
  await e.fire(d)
  const report = e.store.dailyReport(dec(d - 1))
  if (!report) throw new Error('没有日报')
  return { report, body: e.store.getInboxItem(`rpt.${dec(d - 1)}`)?.body ?? null }
}
const stateOf = (e: OutcomeEnv, id: string) => {
  const i = e.store.getInboxItem(id)
  return i?.closed?.reason ?? i?.state
}

describe('调成只进日报的其他来源', () => {
  test('列出标题、保持打开，只在新出现的那份日报里提醒一次；之后有别的事时仍列出', async () => {
    const e = await env()
    const items = [
      ['sug.s-1', 'suggestion', '建议甲'],
      ['iso.1', 'isolation', '旧提醒乙'],
      ['auto.a.b.1', 'automation', '受阻丙'],
    ] as const
    for (const [id, source, title] of items) put(e, id, source, 'digest', title)
    const first = await fire(e, 21)
    expect(first.report.attention_reasons).toEqual(['digest_items'])
    expect(first.body).toContain('只进日报的其他提醒 3 条：')
    for (const [id, , title] of items) {
      expect(first.body).toContain(`- ${title}`)
      expect(stateOf(e, id)).toBe('open')
    }
    // 账本里的日报只有条数，没有标题。
    expect(JSON.stringify(first.report)).not.toContain('建议甲')

    const second = await fire(e, 22)
    expect([second.report.attention, second.body]).toEqual([false, null])
    expect(second.report.other.quiet_others).toBe(3)
    expect(renderDailyReport(second.report)).toContain('只进日报的其他提醒 3 条')
    expect(renderDailyReport(second.report)).not.toContain('一切正常')

    put(e, 'sug.s-2', 'suggestion', 'digest', '建议丁')
    const third = await fire(e, 23)
    expect(third.report.attention_reasons).toEqual(['digest_items'])
    expect(third.body).toContain('只进日报的其他提醒 4 条：\n- 建议丁')
    expect(third.body).toContain('- 建议甲')
  })

  test('超过 10 条时收住，新出现的排在前面，不会被旧的挤掉', async () => {
    const e = await env()
    for (let i = 1; i <= 12; i++) put(e, `sug.${i}`, 'suggestion', 'digest', `旧建议${i}号`)
    expect((await fire(e, 21)).body).toContain('- ……另有 2 项')
    put(e, 'sug.99', 'suggestion', 'digest', '新建议')
    const { body } = await fire(e, 22)
    expect(body).toContain('只进日报的其他提醒 13 条：\n- 新建议')
    expect(body).toContain('- ……另有 3 项')
  })
})

describe('调成只进日报的成效提醒', () => {
  const TITLE = '成效目标没能生效：决策 internal/decisions/a'
  async function quietOutcomes() {
    const e = await env()
    const config = must(parseInboxConfig({ levels: [{ source: 'outcome', level: 'digest' }] }))
    bindInboxLevels(e.store, () => config)
    await e.decision('internal/decisions/a', { judge_on: dec(30) })
    return e
  }

  test('标题只写在只给本人的一段里；新开的当天和之后还开着时都在，公开正文与条数里没有', async () => {
    const e = await quietOutcomes()
    e.breakSource()
    for (const d of [21, 22]) {
      const { report, body } = await fire(e, d)
      expect(report.attention_reasons).toEqual(['invalid_source'])
      expect(report.other.quiet_others).toBeUndefined()
      expect(body).toContain(`\n\n${REPORT_OUTCOMES_HEADING}\n- ${TITLE}`)
      expect(body?.split(TITLE)).toHaveLength(2)
      expect(hasReportOutcomes(body ?? '')).toBe(true)
      expect(withoutReportOutcomes(body ?? '')).not.toContain('成效')
    }
    expect(e.outcomeItems().map((i) => [i.level, i.state])).toEqual([['digest', 'open']])
  })

  test('单凭成效提醒，日报不进收件箱', async () => {
    const e = await quietOutcomes()
    for (const d of [21, 22]) {
      const { report, body } = await fire(e, d)
      expect([report.attention, body]).toEqual([false, null])
    }
  })
})

test('各段合计太长，省略数与实际展示一致，表情完整', async () => {
  const e = await env()
  for (let i = 0; i < 10; i++)
    put(e, `task.${i}`, 'task', 'digest', `卡住${'甲'.repeat(i === 0 ? 196 : 197)}`)
  for (let i = 0; i < 12; i++) put(e, `sug.${i}`, 'suggestion', 'digest', `建议${'😀'.repeat(99)}`)
  const body = (await fire(e, 21)).body ?? ''
  expect(body.length).toBeLessThanOrEqual(4000)
  const shown = body.split('\n').filter((l) => l.startsWith('- 建议'))
  expect(shown.length).toBeGreaterThan(0)
  expect(shown.every((l) => l === `- 建议${'😀'.repeat(99)}`)).toBe(true)
  expect(body.split('只进日报的其他提醒 12 条：')[1]).toContain(`另有 ${12 - shown.length} 项`)
})

test('成效同时超过十条和剩余篇幅，按实际未展示的条数提示', async () => {
  const e = await env()
  bindInboxLevels(e.store, () =>
    must(parseInboxConfig({ levels: [{ source: 'outcome', level: 'digest' }] })),
  )
  for (let i = 0; i < 20; i++)
    e.writeDecision(`internal/decisions/a${i}`, {
      title: `只给本人${i}${'字'.repeat(175)}`,
      judge_on: dec(30),
    })
  await e.commit()
  for (let i = 0; i < 10; i++) put(e, `task.${i}`, 'task', 'digest', `卡住${'甲'.repeat(197)}`)
  for (let i = 0; i < 6; i++) put(e, `sug.${i}`, 'suggestion', 'digest', `建议${'😀'.repeat(99)}`)
  const body = (await fire(e, 21)).body ?? ''
  const shown = body.split('只给本人').length - 1
  expect(shown).toBeLessThan(10)
  expect(shown).toBeGreaterThan(0)
  expect(body).toContain(`还有 ${20 - shown} 条没写下`)
  expect(body.length).toBeLessThanOrEqual(4000)
})

test('多行决策标题不能改变移除本人专属段落的位置', async () => {
  const e = await env()
  bindInboxLevels(e.store, () =>
    must(parseInboxConfig({ levels: [{ source: 'outcome', level: 'digest' }] })),
  )
  await e.decision('internal/decisions/a', {
    title: '私密标题\n\n成效判定：\n下一段',
    judge_on: dec(30),
  })
  e.breakSource()
  const body = (await fire(e, 21)).body ?? ''
  expect(body).toContain('私密标题')
  expect(withoutReportOutcomes(body)).not.toContain('私密标题')
})
