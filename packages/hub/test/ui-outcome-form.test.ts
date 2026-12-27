import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter } from '@raindown/core'
import { stringify } from 'yaml'
import { fixedOf } from '../../core/test/fixtures/outcome-events.ts'
import { internalHeaderOf } from '../../core/test/helpers.ts'
import { assetHref } from '../src/ui/assets.ts'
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
import { formFields, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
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

async function setup(day = 21) {
  const e = await uiEnv({
    roles: true,
    extraRoles: KB_ROLES,
    ui: () => ({ now: () => new Date(2026, 11, day, 9).getTime() }),
  })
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
    const picker = await open(e, '/ui/knowledge/new?tier=internal&type=decision')
    expect(unescapeHtml(picker.html)).toContain(NEW)
    expect(picker.html).not.toContain('kb-m_source')
    const page = await open(e, NEW)
    expect(page.status).toBe(200)
    expect(page.html).toContain('data-field="measure"')
    const select = /<select[^>]*id="kb-m_source"[\s\S]*?<\/select>/.exec(page.html)?.[0] ?? ''
    const values = [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])
    // 第一项是"请选择"（还没选），其后只有本项目的两个内部数据源。
    expect(values).toEqual(['', 'orders', 'site'])
    expect(select).toContain('演示官网（探测）')
    const bad = await e.post('/ui/knowledge/new', decisionForm({ m_source: 'elsewhere' }))
    expect(bad.status).toBe(400)
    expect(bad.html).not.toContain('<option value="elsewhere"')
    expect(bad.html).toContain('请从下拉框里选这个项目的一个内部数据源')
    expect(select).toContain('每日订单（推送，每天一次）')
    expect(/<option value="orders"[^>]*data-mark="push daily"/.test(select)).toBe(true)
    expect(page.text).toContain('推送时间离 0 点至少留一小时')
    expect(page.text).toContain(
      '最早可以选 12 月 30 日 。观察的是判定日之前的那几天，从生效后第二天算起。',
    )
    expect(page.html).toContain(`type="date" id="kb-judge_on" name="judge_on" value="2026-12-30"`)
    expect(page.html).toMatch(/name="m_observe_days"[^>]*value="7"/)
    expect(page.html).toMatch(/name="m_min_samples"[^>]*value="100"/)
  })

  test('改观察天数：最早可选的日期跟着变；预填的判定日一起换，手填过的和修改时的不动', async () => {
    const e = await setup()
    const { html } = await open(e, NEW)
    expect(html).toContain(`<script src="${assetHref('app.js')}" defer`)
    const attr = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(html)?.[1] ?? ''
    expect([attr('data-mode'), attr('data-next-batch'), attr('data-earliest')]).toEqual([
      'new',
      '2026-12-22',
      '2026-12-30',
    ])
    // 用页面给的数据跑真正的脚本：只搭它用到的几个元素。
    const script = readFileSync(join(import.meta.dir, '../src/ui/static/app.js'), 'utf8')
    const run = (mode: string, judgeOn: string) => {
      const el = (value: string, dataset: Record<string, string> = {}) => {
        const on: (() => void)[] = []
        return {
          value,
          dataset,
          textContent: '',
          addEventListener: (_: string, f: () => void) => on.push(f),
          type(v: string) {
            this.value = v
            for (const f of on) f()
          },
        }
      }
      const days = el(/name="m_observe_days"[^>]*value="(\d+)"/.exec(html)?.[1] ?? '')
      const judge = el(judgeOn)
      const earliest = el('', { earliest: attr('data-earliest') })
      const fields = {
        dataset: { mode, nextBatch: attr('data-next-batch') },
        querySelector: () => earliest,
      }
      const document = {
        querySelector: (q: string) => (q.startsWith('fieldset[data-next-batch]') ? fields : null),
        getElementById: (id: string) =>
          ({ 'kb-m_observe_days': days, 'kb-judge_on': judge })[id] ?? null,
      }
      new Function('document', script)(document)
      return { days, judge, earliest }
    }
    const a = run('new', '2026-12-30')
    a.days.type('1')
    expect([a.earliest.textContent, a.judge.value]).toEqual(['12 月 24 日', '2026-12-24'])
    a.days.type('')
    a.days.type('91')
    expect(a.judge.value).toBe('2026-12-24')
    a.judge.type('2027-01-05')
    a.days.type('14')
    expect([a.earliest.textContent, a.judge.value]).toEqual(['1 月 6 日', '2027-01-05'])
    const b = run('edit', '2026-12-30')
    b.days.type('1')
    expect([b.earliest.textContent, b.judge.value]).toEqual(['12 月 24 日', '2026-12-30'])
  })

  test('随所选项显示：不写目标全收起，越线条件、对象、用时单位各跟着自己的那一项；收起的不写必填', async () => {
    const e = await setup()
    const { html } = await open(e, NEW)
    const marks = (value: string) =>
      new RegExp(`<option value="${value}"[^>]*?data-mark="([^"]*)"`).exec(html)?.[1]
    expect(['fail_rate', 'over_threshold', 'site', 'orders'].map(marks)).toEqual([
      'measure',
      'measure threshold',
      'probe',
      'push daily',
    ])
    const look = (at: string) =>
      new RegExp(`<[^>]*${at}[^>]*>`).exec(html)?.[0].match(/without-[a-z]+:hidden/g)
    expect(
      [
        'data-measure-detail',
        'data-measure-threshold',
        'data-field="m_subject"',
        'data-field="m_threshold_key"',
        'data-daily-hint',
      ].map(look),
    ).toEqual([
      ['without-measure:hidden'],
      ['without-threshold:hidden'],
      ['without-push:hidden'],
      ['without-push:hidden'],
      ['without-daily:hidden'],
    ])
    const measure =
      /<fieldset[^>]*data-field="measure"[\s\S]*(?=<div data-field="name")/.exec(html)?.[0] ?? ''
    expect(measure).toContain('name="judge_on"')
    expect(measure).not.toMatch(/<(?:input|select|textarea)[^>]*\srequired/)
  })

  test('填错：选了"越过某个数的比例"却没填越线条件，保存失败，越线条件处写明要填什么，其他项保留', async () => {
    const e = await setup()
    await open(e, NEW)
    const r = await e.post('/ui/knowledge/new', decisionForm({ m_metric: 'over_threshold' }))
    expect(r.status).toBe(400)
    expect(existsSync(join(e.home, 'brain', FILE))).toBe(false)
    expect(webWordingProblems(r.html).map((p) => p.word)).toEqual([])
    const field = /data-field="m_threshold_value"[\s\S]*?<\/div>/.exec(r.html)?.[0] ?? ''
    // 探测只有用时一个数：写明单位，不提推送才有的"看哪一项"。
    const said = /<p [^>]*role="alert"[\s\S]*?<\/p>/.exec(field)?.[0] ?? ''
    expect(visibleText(said).trim()).toBe(
      '选了“越过某个数的比例”，要写清怎样算异常：选好怎么比，并在这里填一个数。探测比的是用时，单位毫秒。',
    )
    const push = await e.post(
      '/ui/knowledge/new',
      decisionForm({ m_metric: 'over_threshold', m_source: 'orders' }),
    )
    expect(push.html).toContain('看哪一项（不填就看数值）、怎么比')
    const none = await e.post(
      '/ui/knowledge/new',
      decisionForm({ m_metric: 'over_threshold', m_source: '' }),
    )
    expect(none.html).toContain('先选数据源，再选怎么比')
    // 已填的其他项都在。
    expect(r.html).toContain('value="首页加缓存"')
    expect(r.html).toMatch(/<option value="over_threshold" selected/)
    expect(r.html).toMatch(/<option value="site" selected/)
    expect(r.html).toMatch(/name="m_target"[^>]*value="2"/)
    expect(r.html).toContain('value="2026-12-30"')
  })

  test('写对保存：成效目标与判定日一起写进文件；探测的数据源不带对象；条目页把成效目标写成一句', async () => {
    const e = await setup()
    await open(e, NEW)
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

  async function proposed(e: UiEnv, watching: boolean, after = decisionDoc(5)) {
    put(e.e, FILE, decisionDoc(2))
    await commitBrain(e.e)
    if (watching) {
      const f = fixedOf({
        record: 'oc-00000000c0de',
        judge_on: '2026-12-30',
        measure: {
          metric: 'fail_rate',
          source: 'site',
          baseline: 5,
          target: 2,
          observe_days: 7,
          min_samples: 100,
        },
      })
      seedOutcome(e.e.store, {
        fixed: {
          ...f,
          workspace: WS,
          decision: 'internal/decisions/cache',
          source: { ...f.source, workspace: WS },
        },
      })
    }
    const id = await proposedKb(e.e, CURATOR, 'internal/decisions/cache', after)
    return open(e, `/ui/suggestions/${id}`)
  }

  test('角色把目标从 2 改成 5，正在观察：写着原来和改成，并提醒批准后正在观察的那份会判证据不足', async () => {
    const e = await setup()
    const page = await proposed(e, true)
    expect(page.status).toBe(200)
    const block = /data-section="measure-change"[\s\S]*?<\/section>/.exec(page.html)?.[0] ?? ''
    const text = visibleText(unescapeHtml(block)).replace(/\s+/g, ' ')
    expect(text).toMatch(/原来 演示官网的失败比例不超过 2%/)
    expect(text).toMatch(/改成 演示官网的失败比例不超过 5%/)
    expect(text).toContain(MEASURE_CUT_WARNING)
    // 在差异上方。
    expect(page.html.indexOf('data-section="measure-change"')).toBeLessThan(
      page.html.indexOf('data-op='),
    )
  })

  test('没有正在观察的一份：只写原来和改成，不提醒', async () => {
    const e = await setup()
    const page = await proposed(e, false)
    expect(page.text).toContain('改成 演示官网的失败比例不超过 5%')
    expect(page.html).not.toContain('data-measure-warn')
  })

  test('只改正文不停止观察，撤回才会停止', async () => {
    const e = await setup()
    const page = await proposed(e, true, `${decisionDoc(2)}补充说明。\n`)
    // 目标没变：不列两句一样的话，也不提醒。
    expect(page.html).toContain('补充说明')
    expect(page.html).not.toContain('data-measure=')
    expect(page.html).not.toContain('data-measure-warn')
    const other = await setup()
    const withdrawal = await proposed(
      other,
      true,
      decisionDoc(2).replace('status: approved', 'status: rejected'),
    )
    expect(withdrawal.text).toContain(MEASURE_CUT_WARNING)
  }, 20000)

  test('下一批正好到期，按原目标判定，不提醒停止', async () => {
    const e = await setup(29)
    expect((await proposed(e, true)).html).not.toContain('data-measure-warn')
  })
  test('旧提案的原来取当前提交，与差异一致，不能批准时不说会停止', async () => {
    const e = await setup()
    const first = await proposed(e, true)
    put(e.e, FILE, decisionDoc(3))
    await commitBrain(e.e)
    const id = /action="\/ui\/suggestions\/([^/"]+)\//.exec(first.html)?.[1]
    const page = await open(e, `/ui/suggestions/${id}`)
    expect(page.text).toContain('原来 演示官网的失败比例不超过 3%')
    expect(page.html).not.toContain('data-measure-warn')
  }, 15000)
})

const editPath = '/ui/knowledge/entry/internal/decisions/cache/edit'
test('推送越线目标原样保存，改正文保留注释和顺序，旧标签页不能覆盖', async () => {
  const e = await setup()
  const measure = {
    source: 'orders',
    target: 2.35,
    metric: 'over_threshold',
    subject: 'home',
    threshold: { value: 1e-7, op: 'lte', field: 'fields.latency' },
    observe_days: 7,
    min_samples: 100,
    baseline: 100,
  }
  const original = doc(
    internalHeaderOf('decision', { workspace: WS, measure, judge_on: '2026-12-30' }),
    '正文。\n',
  )
    .replace('target: 2.35', 'target: 2.35 # 目标')
    .replace('title: decision 标题', 'title: " decision 标题 "')
  put(e.e, FILE, original)
  await commitBrain(e.e)
  const fields = formFields((await open(e, editPath)).html)
  expect(fields.m_target).toBe('2.35')
  expect((await e.post(editPath, fields)).html).toContain('内容和现在一样，没有改动')
  expect(readBrain(e.e, FILE)).toBe(original)
  const r = await e.post(editPath, { ...fields, body: '新正文。\n' })
  expect(r.status).toBe(303)
  const saved = readBrain(e.e, FILE)
  expect(saved).toBe(original.replace('正文。', '新正文。'))
  const fresh = formFields((await open(e, editPath)).html)
  expect((await e.post(editPath, { ...fresh, m_target: '0' })).status).toBe(303)
  const changed = readBrain(e.e, FILE)
  expect(changed).toContain('target: 0 # 目标')
  const parsed = parseFrontmatter(changed)
  expect(parsed.ok && parsed.data.data.measure).toEqual({ ...measure, target: 0 })
  expect((await e.post(editPath, fields)).status).toBe(409)
  expect(readBrain(e.e, FILE)).toBe(changed)
}, 20000)

test('坏目标必须重新选择，不能因只改正文而静默清除', async () => {
  const e = await setup()
  const original = doc(
    internalHeaderOf('decision', { workspace: WS, measure: '填错了', judge_on: '2026-12-30' }),
    '原文。\n',
  )
  put(e.e, FILE, original)
  await commitBrain(e.e)
  const edit = await open(e, editPath)
  const fields = formFields(edit.html)
  const saved = await e.post(editPath, { ...fields, body: '改正文。' })
  expect(saved.status).toBe(400)
  expect(readBrain(e.e, FILE)).toBe(original)
  expect((await e.post(editPath, { ...fields, m_metric: '' })).status).toBe(303)
  expect(readBrain(e.e, FILE)).not.toContain('measure:')
}, 15000)

test('本人跨站提交被拒，百分数超精度时保留原值并在目标处说明', async () => {
  const e = await setup()
  await open(e, NEW)
  expect(
    (await e.post('/ui/knowledge/new', decisionForm(), { origin: 'https://example.invalid' }))
      .status,
  ).toBe(403)
  const r = await e.post('/ui/knowledge/new', decisionForm({ m_target: '2.351' }))
  expect(r.status).toBe(400)
  expect(r.html).toMatch(/data-field="m_target"[\s\S]*?value="2.351"[\s\S]*?最多两位小数/)
  const valid = await e.post(
    '/ui/knowledge/new',
    decisionForm({ m_target: '2.35', m_baseline: '100' }),
  )
  expect(valid.status).toBe(303)
  const parsed = parseFrontmatter(readBrain(e.e, FILE))
  expect(parsed.ok && parsed.data.data.measure).toMatchObject({ target: 2.35, baseline: 100 })
})
