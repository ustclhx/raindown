import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { earliestJudgeOn, localDate } from '@raindown/core'
import { stringify } from 'yaml'
import { fixedOf } from '../../core/test/fixtures/outcome-events.ts'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { nextBatchAt } from '../src/outcomes/preview.ts'
import { MEASURE_CUT_WARNING } from '../src/ui/kb-review-views.tsx'
import { OTHER_WS, WS } from './delivery-fixtures.ts'
import {
  CURATOR,
  commitBrain,
  doc,
  KB_ROLES,
  proposedKb,
  put,
  readBrain,
} from './kb-diff-fixtures.ts'
import { seedOutcome } from './outcome-seed.ts'
import { type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 决策表单的成效目标与审修改页的成效目标人话（add-decision-outcomes 第 7 节 7.3；task-board-web
 * "决策表单的度量"两个 Scenario）。知识页的表单与审修改页沿用第 8B 节的写法：保存失败留住已填的内容、
 * 逐项报错、不丢表单没管到的头部字段。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

async function setup() {
  const e = await uiEnv({ roles: true, extraRoles: KB_ROLES })
  envs.push(e)
  const dir = join(e.home, 'config', 'sources')
  mkdirSync(dir, { recursive: true })
  const source = (id: string, body: Record<string, unknown>) =>
    writeFileSync(join(dir, `${id}.yaml`), stringify(body))
  source('site', {
    name: '演示官网',
    workspace: WS,
    origin: 'internal',
    probe: { url: 'https://example.invalid/', every_minutes: 5 },
  })
  source('orders', {
    name: '每日订单',
    workspace: WS,
    origin: 'internal',
    expect_every_minutes: 1440,
  })
  source('feed', { name: '外部订阅', workspace: WS, origin: 'external' })
  source('elsewhere', { name: '别的项目的站', workspace: OTHER_WS, origin: 'internal' })
  return e
}

async function open(e: UiEnv, path: string) {
  const r = await e.get(path)
  expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
  return { ...r, text: visibleText(unescapeHtml(r.html)).replace(/\s+/g, ' ') }
}

const NEW = `/ui/knowledge/new?tier=internal&type=decision&workspace=${encodeURIComponent(WS)}`

/** 一份决策的新建表单（各项按页面上的名字）。 */
const decisionForm = (over: Record<string, string> = {}) => ({
  tier: 'internal',
  type: 'decision',
  name: 'decisions/cache',
  title: '首页加缓存',
  summary: '首页加缓存',
  body: '首页静态资源缓存一天。\n',
  status: 'approved',
  expected_outcome: '首页失败少一些',
  decided_on: '2026-12-20',
  workspace: WS,
  sources: '用户确认（2026-12-20）',
  verified_on: '',
  m_metric: 'fail_rate',
  m_source: 'site',
  m_subject: '',
  m_threshold_key: '',
  m_threshold_op: '',
  m_threshold_value: '',
  m_baseline: '5',
  m_target: '2',
  m_observe_days: '7',
  m_min_samples: '100',
  judge_on: '2026-12-30',
  ...over,
})

const FILE = 'internal/decisions/cache.md'

describe('决策表单的成效目标', () => {
  test('新建决策：数据源下拉只列本项目的内部数据源；判定日预填下一次算日报 + 1 + 观察天数；每天推一次的有提示', async () => {
    const e = await setup()
    const page = await open(e, NEW)
    expect(page.status).toBe(200)
    expect(page.html).toContain('data-field="measure"')
    const select = /<select id="kb-m_source"[\s\S]*?<\/select>/.exec(page.html)?.[0] ?? ''
    const values = [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])
    // 第一项是"请选择"（还没选），其后只有本项目的两个内部数据源。
    expect(values).toEqual(['', 'orders', 'site'])
    expect(select).toContain('演示官网（探测）')
    expect(select).toContain('每日订单（推送，每天一次）')
    expect(/<option value="orders"[^>]*data-daily="true"/.test(select)).toBe(true)
    expect(page.text).toContain('推送时间离 0 点至少留一小时')
    const next = localDate(new Date(nextBatchAt(Date.now(), '08:30')))
    expect(page.html).toContain(`name="judge_on" type="date" value="${earliestJudgeOn(next, 7)}"`)
    expect(page.html).toMatch(/name="m_observe_days"[^>]*value="7"/)
    expect(page.html).toMatch(/name="m_min_samples"[^>]*value="100"/)
  })

  test('填错：选了"越过某个数的比例"却没填越线条件，保存失败，越线条件处写明要填什么，其他项保留', async () => {
    const e = await setup()
    const r = await e.post('/ui/knowledge/new', decisionForm({ m_metric: 'over_threshold' }))
    expect(r.status).toBe(400)
    expect(existsSync(join(e.home, 'brain', FILE))).toBe(false)
    expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
    const field = /data-field="m_threshold_value"[\s\S]*?<\/div>/.exec(r.html)?.[0] ?? ''
    expect(visibleText(unescapeHtml(field))).toContain('要写清怎样算异常')
    // 已填的其他项都在。
    expect(r.html).toContain('value="首页加缓存"')
    expect(r.html).toMatch(/<option value="over_threshold" selected/)
    expect(r.html).toMatch(/<option value="site" selected/)
    expect(r.html).toMatch(/name="m_target"[^>]*value="2"/)
    expect(r.html).toContain('value="2026-12-30"')
  })

  test('写对保存：成效目标与判定日一起写进文件；探测的数据源不带对象；条目页把成效目标写成一句', async () => {
    const e = await setup()
    const r = await e.post('/ui/knowledge/new', decisionForm({ m_subject: 'home' }))
    expect(r.status).toBe(303)
    const saved = readBrain(e.e, FILE)
    expect(saved).toContain('metric: fail_rate')
    expect(saved).toContain('source: site')
    expect(saved).toContain('target: 2')
    expect(saved).toContain('judge_on: 2026-12-30')
    expect(saved).not.toContain('subject')
    const entry = await open(e, '/ui/knowledge/entry/internal/decisions/cache')
    expect(entry.text).toContain('演示官网的失败比例不超过 2%')
    expect(entry.html).not.toContain('metric')
  })

  test('改成"不写成效目标"：成效目标和判定日一起去掉，其余头部字段不丢', async () => {
    const e = await setup()
    put(
      e.e,
      FILE,
      doc(
        internalHeaderOf('decision', {
          workspace: WS,
          sources: ['用户确认（2026-12-01）'],
          decided_on: '2026-12-20',
          judge_on: '2026-12-30',
          measure: {
            metric: 'fail_rate',
            source: 'site',
            baseline: 5,
            target: 2,
            observe_days: 7,
            min_samples: 100,
          },
        }),
        '首页静态资源缓存一天。\n',
      ),
    )
    await commitBrain(e.e)
    const edit = await open(e, '/ui/knowledge/entry/internal/decisions/cache/edit')
    expect(edit.html).toMatch(/<option value="fail_rate" selected/)
    expect(edit.html).toMatch(/<option value="site" selected/)
    const base = /name="_base" value="([^"]+)"/.exec(edit.html)?.[1] ?? ''
    const fields = decisionForm({ m_metric: '' })
    const { tier: _t, name: _n, type: _y, workspace: _w, ...rest } = fields
    const r = await e.post('/ui/knowledge/entry/internal/decisions/cache/edit', {
      ...rest,
      _base: base,
    })
    expect(r.status).toBe(303)
    const saved = readBrain(e.e, FILE)
    expect(saved).not.toContain('measure')
    expect(saved).not.toContain('judge_on')
    expect(saved).toContain('expected_outcome')
    expect(saved).toContain('decided_on')
  })
})

describe('审决策的修改：差异上方写新旧成效目标', () => {
  const decisionDoc = (target: number) =>
    doc(
      internalHeaderOf('decision', {
        workspace: WS,
        sources: ['用户确认（2026-12-01）'],
        decided_on: '2026-12-20',
        judge_on: '2026-12-30',
        measure: {
          metric: 'fail_rate',
          source: 'site',
          baseline: 5,
          target,
          observe_days: 7,
          min_samples: 100,
        },
      }),
      '首页静态资源缓存一天。\n',
    )

  async function proposed(e: UiEnv, watching: boolean) {
    put(e.e, FILE, decisionDoc(2))
    await commitBrain(e.e)
    if (watching) {
      const f = fixedOf({ record: 'oc-00000000c0de' })
      seedOutcome(e.e.store, {
        fixed: {
          ...f,
          workspace: WS,
          decision: 'internal/decisions/cache',
          source: { ...f.source, workspace: WS },
        },
      })
    }
    const id = await proposedKb(e.e, CURATOR, 'internal/decisions/cache', decisionDoc(5))
    return open(e, `/ui/suggestions/${id}`)
  }

  test('角色把目标从 2 改成 5，正在观察：写着原来和改成，并提醒批准后正在观察的那份会判证据不足', async () => {
    const e = await setup()
    const page = await proposed(e, true)
    expect(page.status).toBe(200)
    const block = /data-section="measure-change"[\s\S]*?<\/div>/.exec(page.html)?.[0] ?? ''
    const text = visibleText(unescapeHtml(block)).replace(/\s+/g, ' ')
    expect(text).toContain('原来：演示官网的失败比例不超过 2%')
    expect(text).toContain('改成：演示官网的失败比例不超过 5%')
    expect(text).toContain(MEASURE_CUT_WARNING)
    // 在差异上方。
    expect(page.html.indexOf('data-section="measure-change"')).toBeLessThan(
      page.html.indexOf('data-op='),
    )
  })

  test('没有正在观察的一份：只写原来和改成，不提醒', async () => {
    const e = await setup()
    const page = await proposed(e, false)
    expect(page.text).toContain('改成：演示官网的失败比例不超过 5%')
    expect(page.html).not.toContain('data-measure-warn')
  })
})
