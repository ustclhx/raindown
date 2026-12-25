import { afterEach, describe, expect, test } from 'bun:test'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  INSUFFICIENT_NEXT_TEXT,
  knowledgeSnapshots,
  MISSED_NEXT_TEXT,
  NO_OUTCOMES_TEXT,
  policyVersion,
  raindownPaths,
  subjectKey,
} from '@raindown/core'
import { fixedOf } from '../../core/test/fixtures/outcome-events.ts'
import { createAutomation } from '../src/automation/index.ts'
import { createSourceService } from '../src/data/sources.ts'
import { sourceNamesOf } from '../src/outcomes/present.ts'
import { createOutcomePreview } from '../src/outcomes/preview.ts'
import { triageRule } from './automation-fixtures.ts'
import { seedOutcome } from './outcome-seed.ts'
import { at, dec, failRate, MIN, type OutcomeEnv, outcomeEnv, WS } from './outcomes-fixtures.ts'
import { roleSecret } from './roles-fixtures.ts'
import { HOST, type UiEnv, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 决策成效第 7 节（add-decision-outcomes D8；task-board-web"项目页顶部的度量""成效页""从故障一路点到成效"，
 * daily-report"日报列出当天的成效判定"）：真实账本、采样库、`brain` 仓库与日报那一批（假时钟），网页经真实挂载的
 * `/ui` 应用、真实会话。每页都过可见文字守卫；断言比较状态码、链接和页面上固定的说法。
 */

const PROJECT = '/ui/projects/product-res'
const TRIAGE = 6
const AA = 8

interface Ctx {
  o: OutcomeEnv
  u: UiEnv
}
const ctxs: Ctx[] = []
afterEach(() => {
  for (const c of ctxs.splice(0)) c.o.cleanup()
})

async function setup(time = '08:30'): Promise<Ctx> {
  const o = await outcomeEnv({
    reactor: true,
    roles: true,
    extraRoles: {
      reader: {
        file: {
          name: '外部读者',
          kind: 'automated',
          workspaces: [WS],
          reads_external: true,
          can: ['task_propose'],
        },
        creds: [7],
      },
      triage: {
        file: {
          name: '分诊',
          kind: 'automated',
          workspaces: [WS],
          can: ['task_propose'],
          claim_minutes: 60,
        },
        creds: [TRIAGE],
      },
      aa: {
        file: { name: '执行甲', kind: 'automated', workspaces: [WS], claim_minutes: 60 },
        creds: [AA],
      },
    },
  })
  const u = await uiEnv({
    base: o,
    ui: (e) => ({
      now: () => o.now(),
      sources: {
        sources: createSourceService({
          home: e.home,
          tokens: e.tokens as NonNullable<typeof e.tokens>,
          store: () => o.obs,
          readsExternal: () => false,
          now: () => o.now(),
        }),
        createProject: async () => {
          throw new Error('这组测试不建项目')
        },
        store: () => o.obs,
        prepareWrite: async () => () => {
          throw new Error('这组测试不上传')
        },
        keyFile: () => join(e.home, 'no-key'),
        reports: o.reports,
      },
      knowledge: { reportTime: () => time },
      outcomes: {
        preview: createOutcomePreview({ home: e.home, ledger: e.store }),
        reportTime: () => time,
        names: () => sourceNamesOf(e.home),
      },
    }),
  })
  const c = { o, u }
  ctxs.push(c)
  return c
}

/** GET 一页：可见文字守卫一起核；返回状态、HTML 与可见文字（空白合并成一个空格）。 */
async function page(c: Ctx, path: string) {
  const r = await c.u.get(path)
  expect(webWordingProblems(r.html).map((p) => p.problem)).toEqual([])
  const text = visibleText(r.html).replace(/\s+/g, ' ')
  return { status: r.status, html: r.html, text }
}

/** 页面里全部链接（解开转义）。 */
const links = (html: string) =>
  [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => unescapeHtml(m[1] as string))
const linkTo = (html: string, re: RegExp) => links(html).filter((h) => re.test(h))

const record = (c: Ctx, decision: string, state?: 'pending' | 'judged') =>
  c.o.store.outcomesByWorkspace(WS, state ? { state } : {}).find((r) => r.decision === decision)

describe('项目页顶部', () => {
  test('有一份观察中：写[观察中]标题、目标那句和"下次判定"，标题链到成效页', async () => {
    const c = await setup()
    c.o.pushSource('site', 10)
    await c.o.decision('internal/decisions/cache', { title: '首页加缓存', judge_on: dec(23) })
    await c.o.fire(21)
    const rec = record(c, 'internal/decisions/cache', 'pending')
    expect(rec).toBeDefined()
    c.o.setNow(at(21, 10))
    const p = await page(c, PROJECT)
    expect(p.status).toBe(200)
    expect(p.text).toContain(
      '观察中 首页加缓存 数据源 site 的失败比例不超过 2%（原来约 5%）。观察 12 月 22 日（1 天），至少 100 次。',
    )
    expect(p.text).toContain('下次判定：12 月 23 日 08:30 · 已统计 0/1 天')
    expect(p.text).not.toContain('08:30。')
    expect(linkTo(p.html, /^\/ui\/outcomes\//)).toEqual([`/ui/outcomes/${rec?.record}`])
    // 只有决策标题是链接，目标那句是普通文字。
    expect(p.html).toMatch(new RegExp(`<a href="/ui/outcomes/${rec?.record}"[^>]*>首页加缓存</a>`))
    // 等你的在它前面，数据源在它后面。
    const next = p.html.indexOf('data-next-judge')
    expect(next).toBeGreaterThan(-1)
    expect(next).toBeGreaterThan(p.html.indexOf('data-section="waiting"'))
    expect(next).toBeLessThan(p.html.indexOf('data-section="sources"'))
    // 成效页同样写着下次判定。
    const o = await page(c, `/ui/outcomes/${rec?.record}`)
    expect(o.status).toBe(200)
    expect(o.text).toContain('观察中')
    expect(o.text).toContain('下次判定：12 月 23 日 08:30')
    expect(o.text).toContain('生效日 12 月 21 日 判定日 12 月 23 日')
    expect(o.text).toContain('12 月 22 日：尚未统计')
    expect(o.html).not.toContain('data-recorded="true"')
    // 一天都没记下：不列合计，免得把占位的 0 当成测出来的。
    expect(o.html).not.toContain('data-totals')
    expect(o.text).not.toContain('有效次数')
  })

  test('观察期有一天有空档：进度写"已有 1 天数据不全，到期会判证据不足"，成效页逐天写明', async () => {
    const c = await setup()
    c.o.pushSource('site', 10)
    await c.o.decision('internal/decisions/cache', {
      judge_on: dec(24),
      measure: failRate({ observe_days: 2 }),
    })
    await c.o.fire(21)
    c.o.push('site', at(21, 23), at(22, 14), 10 * MIN)
    c.o.push('site', at(22, 16), at(23, 0, 30), 10 * MIN)
    await c.o.fire(23)
    c.o.setNow(at(23, 10))
    const p = await page(c, PROJECT)
    // 只有"数据不全"那半句是琥珀色。
    expect(p.html).toContain(
      '已统计 1/2 天；<span class="text-waiting-text" data-warn="">已有 1 天数据不全，到期会判证据不足</span>',
    )
    const rec = record(c, 'internal/decisions/cache', 'pending')
    const o = await page(c, `/ui/outcomes/${rec?.record}`)
    expect(o.html).toContain('data-complete="false"')
    expect(o.html).toContain(
      '已统计 1/2 天；<span class="text-waiting-text" data-warn="">已有 1 天数据不全，到期会判证据不足</span>',
    )
    // 日期打头：12 月 22 日：[数据不全] 14:00 到 16:00 没有可用数据；有效…次，其中异常…次
    expect(o.text).toMatch(
      /12 月 22 日： 数据不全 ，\d\d:\d\d 到 16:00 没有可用数据；有效 \d+ 次，其中异常 0 次/,
    )
    // 23 日还没统计：不显示占位的 0。
    expect(o.text).toContain('12 月 23 日：尚未统计')
    expect(o.html).toContain('data-totals')
    expect(o.text).toContain('到目前的合计 有效次数')
    expect(o.text).not.toContain('没测成')
  })

  test('都没有：空状态说明和说明文档链接', async () => {
    const c = await setup()
    c.o.setNow(at(21, 10))
    const p = await page(c, PROJECT)
    expect(p.html).toContain('data-empty="outcomes"')
    expect(p.text).toContain(NO_OUTCOMES_TEXT)
    expect(links(p.html)).toContain(
      'https://github.com/ustclhx/raindown/blob/main/docs/outcomes.md',
    )
  })

  test('没能生效按当前决策现算，不看还开着的提醒；已批准还没生效的写下一次算日报的时间', async () => {
    const c = await setup()
    await c.o.decision('internal/decisions/nosrc', {
      title: '没有数据源的决策',
      measure: failRate({ source: 'nope' }),
      judge_on: dec(25),
    })
    await c.o.fire(21)
    // 那一批发了"没能生效"提醒。
    expect(c.o.outcomeItems().filter((i) => i.state === 'open')).toHaveLength(1)
    c.o.setNow(at(21, 10))
    const before = await page(c, PROJECT)
    expect(before.html).toContain('data-list="unfixable"')
    expect(before.text).toContain('没有数据源的决策')
    expect(before.text).toContain('数据源 nope 不存在')
    expect(linkTo(before.html, /^\/ui\/knowledge\/entry\//)).toEqual([
      '/ui/knowledge/entry/internal/decisions/nosrc',
    ])
    expect(before.html).not.toContain('data-empty="outcomes"')
    // 全部提醒里同一条：标题写"成效目标没能生效"，地址换成"去项目页看"按钮。
    const inbox = await page(c, '/ui/inbox')
    expect(inbox.text).toContain('成效目标没能生效：没有数据源的决策')
    expect(inbox.html).toContain(
      '<a class="btn primary" href="/ui/projects/product-res" data-outcome-link="true">去项目页看</a>',
    )
    expect(inbox.text).not.toContain('项目页：/ui/projects/')
    // 建好数据源（还没到下一次算日报，提醒仍开着）：页面按现在的决策算，改列"等待生效"。
    c.o.pushSource('nope', 10)
    expect(c.o.outcomeItems().filter((i) => i.state === 'open')).toHaveLength(1)
    const after = await page(c, PROJECT)
    expect(after.html).not.toContain('data-list="unfixable"')
    expect(after.html).toContain('data-list="to-fix"')
    expect(after.text).toContain('已批准，等待生效')
    expect(after.text).toContain('没有数据源的决策 12 月 22 日 08:30 生效，最早第二天开始观察')
  })

  test('刚保存的决策：分清决策已保存和成效目标什么时候开始检查；没写目标的照旧', async () => {
    const c = await setup('15:04')
    c.o.pushSource('src', 10)
    const saved = async (name: string) => {
      const p = await page(c, `/ui/knowledge/entry/internal/decisions/${name}?saved=1`)
      return visibleText(/<p[^>]*data-saved[^>]*>[\s\S]*?<\/p>/.exec(p.html)?.[0] ?? '').trim()
    }
    const write = (name: string, over: Parameters<typeof c.o.decision>[1]) =>
      c.o.decision(`internal/decisions/${name}`, over)
    await write('ok', { title: '等生效', measure: failRate({ source: 'src' }), judge_on: dec(25) })
    await write('late', { title: '太早', measure: failRate({ source: 'src' }), judge_on: dec(22) })
    await write('draft', {
      title: '没批准',
      status: 'proposed',
      measure: failRate({ source: 'src' }),
      judge_on: dec(25),
    })
    await write('plain', { title: '没写目标', measure: null })
    c.o.setNow(at(21, 10))
    expect(await saved('ok')).toBe(
      '决策已保存。成效目标会在 12 月 21 日 15:04 算日报时生效，最早第二天开始观察，12 月 25 日判定。',
    )
    expect(await saved('late')).toContain(
      '决策已保存。成效目标现在还不能生效：最早从生效后的第二天',
    )
    expect(await saved('draft')).toBe(
      '决策已保存。成效目标要等决策的状态改成“已批准”，才会开始检查。',
    )
    expect(await saved('plain')).toBe('已保存，已经生效。')
    await c.o.fire(21)
    c.o.setNow(at(21, 16))
    expect(await saved('ok')).toBe('决策已保存。成效目标已经在观察，12 月 25 日判定。')
    // 数据源设置读不到：不知道现在怎样，不拿账本里的记录猜。
    const dir = join(c.o.home, 'config', 'sources')
    renameSync(dir, `${dir}-moved`)
    writeFileSync(dir, '')
    expect(await saved('ok')).toBe(
      '决策已保存。现在查不出成效目标什么时候开始检查，请稍后到项目页的“成效”里看。',
    )
    rmSync(dir)
    renameSync(`${dir}-moved`, dir)
    await c.o.fire(25)
    c.o.setNow(at(25, 16))
    expect(record(c, 'internal/decisions/ok', 'judged')).toBeDefined()
    expect(await saved('ok')).toBe(
      '决策已保存。这份成效目标已经判定过，不会再检查；要重新观察，请改一个新的判定日。',
    )
    // 不是刚保存的不显示。
    const plain = await page(c, '/ui/knowledge/entry/internal/decisions/ok')
    expect(plain.html.includes('data-saved')).toBe(false)
  })

  test('没能生效的列全：超过每批 20 条也一条不少', async () => {
    const c = await setup()
    for (let i = 1; i <= 21; i++) {
      await c.o.decision(`internal/decisions/nosrc-${String(i).padStart(2, '0')}`, {
        title: `没有数据源的决策 ${i}`,
        measure: failRate({ source: 'nope' }),
        judge_on: dec(25),
      })
    }
    c.o.setNow(at(21, 10))
    const p = await page(c, PROJECT)
    const list = p.html.slice(p.html.indexOf('data-list="unfixable"'))
    expect(linkTo(list, /^\/ui\/knowledge\/entry\//)).toHaveLength(21)
  })

  test('读不到知识库：说读不到，不说都生效了，也不显示空状态', async () => {
    const c = await setup()
    c.o.setNow(at(21, 10))
    renameSync(join(c.o.brain, '.git'), join(c.o.brain, 'git-moved'))
    const p = await page(c, PROJECT)
    expect(p.html).toContain('data-unfixable="unknown"')
    expect(p.text).toContain(
      '暂时读不到知识库或数据源设置，无法检查有哪些成效目标未生效或待生效。稍后刷新再看。',
    )
    expect(p.html).not.toContain('data-empty="outcomes"')
  })
})

describe('三种结论、补判、截断', () => {
  async function three(c: Ctx, fireDay = 23) {
    const NAMES = { good: '首页加缓存', bad: '换图片服务', thin: '加夜间巡检' } as const
    c.o.pushSource('good', 15)
    c.o.pushSource('bad', 15)
    c.o.pushSource('thin', 60)
    for (const id of ['good', 'bad', 'thin'] as const) {
      await c.o.decision(`internal/decisions/${id}`, {
        title: NAMES[id],
        judge_on: dec(23),
        measure: failRate({ source: id }),
      })
    }
    await c.o.fire(21)
    const day = at(22)
    for (const [id, step, badAt] of [
      ['good', 864_000, [5]],
      ['bad', 864_000, [5, 50, 90]],
      ['thin', 72 * MIN, []],
    ] as const) {
      c.o.push(id, day - 5 * step, at(23) + 5 * step, step, (_i, t) =>
        (badAt as readonly number[]).some((k) => t === day + k * step),
      )
    }
    await c.o.fire(fireDay)
    c.o.setNow(at(fireDay, 10))
  }

  test('项目页"最近判定的"三种结论各有文字小标；证据不足不是未达标', async () => {
    const c = await setup()
    await three(c)
    const p = await page(c, PROJECT)
    const tag = (v: string) =>
      new RegExp(`data-verdict="${v}">[\\s\\S]*?data-status="\\w+">([^<]+)<`).exec(p.html)?.[1]
    expect([tag('met'), tag('missed'), tag('insufficient')]).toEqual(['达标', '未达标', '证据不足'])
    expect(p.text).toContain('实测 3.0%（100 次里 3 次），目标不超过 2%。')
    expect(p.text).toContain('只有 20 次，至少要 100 次')
    expect(p.html).not.toContain('data-verdict="late"')
  })

  test('项目页"成效"一节的顺序：观察中的、没能生效的、等待生效的，最后才是最近判定的', async () => {
    const c = await setup()
    await three(c)
    await c.o.decision('internal/decisions/nosrc', {
      title: '没有数据源的决策',
      measure: failRate({ source: 'nope' }),
      judge_on: dec(30),
    })
    const p = await page(c, PROJECT)
    const at = (marker: string) => p.html.indexOf(marker)
    expect(at('data-list="unfixable"')).toBeGreaterThan(-1)
    expect(at('data-list="judged"')).toBeGreaterThan(at('data-list="unfixable"'))
  })

  test('日报页"成效"一小节：三份都列，链到成效页；没有成效的旧日报没有这一节', async () => {
    const c = await setup()
    await three(c)
    const r = await page(c, `/ui/reports/${dec(22)}`)
    expect(r.status).toBe(200)
    expect(r.text).toContain('成效判定')
    expect(r.text).not.toContain('中途截断')
    // 别的都正常、只有成效未达标或证据不足：开头不说"一切正常"，指到下面。
    expect(r.text).toContain(
      `${dec(22)} 这一天监测和任务没有要特别处理的事；有 2 条成效未达标或证据不足，见下面。`,
    )
    expect(r.text).toContain('达标 首页加缓存')
    expect(r.text).toContain('未达标 换图片服务')
    expect(r.text).toContain('证据不足 加夜间巡检')
    expect(linkTo(r.html, /^\/ui\/outcomes\//)).toHaveLength(3)
    const old = await page(c, `/ui/reports/${dec(20)}`)
    expect(old.status).toBe(200)
    expect(old.html).not.toContain('data-section="outcomes"')
  })

  test('补判：判定日过了几天才判，小标写"补判"，成效页写原定判定日和实际判定', async () => {
    const c = await setup()
    await three(c, 25)
    const p = await page(c, PROJECT)
    expect(p.html).toContain('data-verdict="late"')
    expect(p.text).toContain('补判')
    const rec = record(c, 'internal/decisions/bad', 'judged')
    const o = await page(c, `/ui/outcomes/${rec?.record}`)
    expect(o.text).toContain('原定判定日 12 月 23 日 实际判定 12 月 25 日（补判）')
    expect(o.text).toContain('未达标')
    expect(o.text).toContain('合计 有效次数')
  })

  test('全部提醒里的成效提醒：标签写"成效"，正文末尾的地址换成按钮', async () => {
    const c = await setup()
    await three(c)
    const bad = record(c, 'internal/decisions/bad', 'judged')
    const thin = record(c, 'internal/decisions/thin', 'judged')
    const p = await page(c, '/ui/inbox')
    expect(p.status).toBe(200)
    expect(p.html).toContain('<span class="tag">成效</span>')
    expect(p.html).not.toContain('<span class="tag">outcome</span>')
    expect(p.text).toContain('成效未达标：换图片服务')
    expect(p.text).toContain(INSUFFICIENT_NEXT_TEXT)
    expect(p.text).not.toContain('详情：/ui/outcomes/')
    expect(p.html).toContain(
      `<a class="btn primary" href="/ui/outcomes/${bad?.record}" data-outcome-link="true">查看成效</a>`,
    )
    expect(linkTo(p.html, /^\/ui\/outcomes\//).sort()).toEqual(
      [`/ui/outcomes/${bad?.record}`, `/ui/outcomes/${thin?.record}`].sort(),
    )
  })

  test('按期判定的成效页：日期只写生效日和判定日；证据不足的写怎么重来，合计写"不足以判定"', async () => {
    const c = await setup()
    await three(c)
    const bad = await page(
      c,
      `/ui/outcomes/${record(c, 'internal/decisions/bad', 'judged')?.record}`,
    )
    expect(bad.text).toContain('生效日 12 月 21 日 判定日 12 月 23 日')
    expect(bad.text).not.toContain('实际判定')
    expect(bad.text).not.toContain(INSUFFICIENT_NEXT_TEXT)
    expect(bad.text).toContain(MISSED_NEXT_TEXT)
    expect(bad.text).toContain('目标 数据源 bad 的失败比例')
    expect(bad.text).toContain('每天统计')
    const thin = await page(
      c,
      `/ui/outcomes/${record(c, 'internal/decisions/thin', 'judged')?.record}`,
    )
    expect(thin.text).toContain(INSUFFICIENT_NEXT_TEXT)
    expect(thin.text).not.toContain(MISSED_NEXT_TEXT)
    expect(thin.text).toContain('合计（不足以判定）')
    // 出处里没写任务：生效时就定了，事后补写不会关联上。
    expect(thin.text).toContain(
      '这份目标生效时，决策的出处里没有写任务。下次在生效之前把 写进决策的出处，就能在这里和任务页之间互相点到。',
    )
    expect(thin.html).toContain('<code>task:任务编号</code>')
  })

  test('中途改了目标：截断的旧记录按原来的目标和日期显示，同一决策新定下的不盖掉它', async () => {
    const c = await setup()
    c.o.pushSource('site', 10)
    await c.o.decision('internal/decisions/cache', { title: '首页加缓存', judge_on: dec(23) })
    await c.o.fire(21)
    await c.o.decision('internal/decisions/cache', {
      title: '首页加缓存',
      judge_on: dec(24),
      measure: failRate({ target: 5 }),
    })
    await c.o.fire(22)
    c.o.setNow(at(22, 10))
    const cut = record(c, 'internal/decisions/cache', 'judged')
    const fresh = record(c, 'internal/decisions/cache', 'pending')
    expect(cut?.judged?.cut).toBe('measure_changed')
    expect(fresh).toBeDefined()
    const p = await page(c, PROJECT)
    // 两条都在：新的观察中（目标 5%、23 日观察），旧的截断（目标 2%、22 日观察）。
    expect(p.text).toContain('不超过 5%（原来约 5%）。观察 12 月 23 日（1 天）')
    expect(p.text).toContain(
      '观察期中途改了目标，这份记录已停止，不会再判。 数据源 site 的失败比例不超过 2%（原来约 5%）。观察 12 月 22 日（1 天）',
    )
    expect(linkTo(p.html, /^\/ui\/outcomes\//).sort()).toEqual(
      [`/ui/outcomes/${cut?.record}`, `/ui/outcomes/${fresh?.record}`].sort(),
    )
    const o = await page(c, `/ui/outcomes/${cut?.record}`)
    expect(o.text).toContain('不超过 2%')
    expect(o.text).not.toContain('不超过 5%')
    expect(o.text).toContain('证据不足')
    // 那天是截断：写"停止检查 12 月 22 日"，不列早已不作数的判定日；没到的那天写已停止。
    expect(o.text).toContain('生效日 12 月 21 日 停止检查 12 月 22 日')
    expect(o.text).not.toContain('判定日')
    expect(o.text).toContain('12 月 22 日：已停止，没有统计')
    expect(o.text).not.toContain('没统计到')
    // 改后的目标另算一份：链到项目页的"成效"。
    expect(o.text).toContain('改后的目标另算一份，到 项目页的“成效” 里看。')
    expect(o.html).toMatch(/<a href="\/ui\/projects\/product-res[^"]*"[^>]*>项目页的“成效”<\/a>/)
    // 大标题已是决策标题，目标一节那句不再重复标题。
    expect(o.text).toContain('目标 数据源 site 的失败比例不超过 2%')
  })

  test('证据不足的说法：12 月 22 日 14:00 到 16:00 没有数据', async () => {
    const c = await setup()
    c.o.probeSource('site', 5)
    await c.o.decision('internal/decisions/a', { judge_on: dec(23) })
    await c.o.fire(21)
    for (let t = at(21, 23); t < at(23, 1); t += 5 * MIN) {
      if (!(t > at(22, 14) && t < at(22, 16))) c.o.probe('site', t, t + 1, 5)
    }
    await c.o.fire(23)
    c.o.setNow(at(23, 10))
    const rec = record(c, 'internal/decisions/a', 'judged')
    expect(rec?.judged?.verdict).toBe('insufficient')
    const o = await page(c, `/ui/outcomes/${rec?.record}`)
    expect(o.text).toContain('结论 12 月 22 日 14:00 到 16:00 没有可用数据')
    expect(o.html).toMatch(/data-verdict="insufficient">[\s\S]*?>证据不足</)
  })
})

describe('成效页', () => {
  test('决策已不在：写明，不给死链；关联的任务不在了不链接', async () => {
    const c = await setup()
    c.o.pushSource('site', 10)
    await c.o.decision('internal/decisions/cache', {
      judge_on: dec(23),
      sources: ['task:t-20261221-080000-000001'],
    })
    await c.o.fire(21)
    const rec = record(c, 'internal/decisions/cache', 'pending')
    c.o.setNow(at(21, 10))
    const before = await page(c, `/ui/outcomes/${rec?.record}`)
    expect(linkTo(before.html, /^\/ui\/knowledge\/entry\//)).toEqual([
      '/ui/knowledge/entry/internal/decisions/cache',
    ])
    expect(before.text).toContain('这张任务已不在了')
    expect(linkTo(before.html, /^\/ui\/tasks\//)).toEqual([])
    await c.o.decision('internal/decisions/cache', { measure: { metric: 'wrong' } })
    const invalid = await page(c, `/ui/outcomes/${rec?.record}`)
    expect(linkTo(invalid.html, /^\/ui\/knowledge\//)).toEqual([])
    await c.o.removeDecision('internal/decisions/cache')
    const after = await page(c, `/ui/outcomes/${rec?.record}`)
    expect(after.html).toContain('data-decision-link="absent"')
    expect(after.text).toContain('这条决策已不在知识库里')
    expect(linkTo(after.html, /^\/ui\/knowledge\//)).toEqual([])
  })

  test('任务没列全（定下时超过 20 张）：写明只列了前 20 张', async () => {
    const c = await setup()
    const tasks = Array.from(
      { length: 20 },
      (_, i) => `t-20261221-080000-${String(i).padStart(6, '0')}`,
    )
    const id = seedOutcome(c.o.store, {
      fixed: {
        ...fixedOf({ record: 'oc-00000000aaaa' }),
        workspace: WS,
        source: { id: 'demo-site', workspace: WS, origin: 'internal' },
        tasks,
        tasks_truncated: true,
      },
    })
    c.o.setNow(at(21, 10))
    const p = await page(c, `/ui/outcomes/${id}`)
    expect(p.status).toBe(200)
    expect(p.text).toContain('只列了前 20 张')
    expect(p.html.match(/data-task="/g)).toHaveLength(20)
  })

  test('只给本人：不带会话、拿角色凭据、换了地址都打不开；本人能打开（正向对照）', async () => {
    const c = await setup()
    c.o.pushSource('site', 10)
    await c.o.decision('internal/decisions/cache', { judge_on: dec(23) })
    await c.o.fire(21)
    const rec = record(c, 'internal/decisions/cache', 'pending')
    const path = `/ui/outcomes/${rec?.record}`
    const task = await c.u.create()
    for (const p of [
      path,
      PROJECT,
      '/ui/inbox',
      `/ui/tasks/${task.id}`,
      `/ui/knowledge/new?tier=internal&type=decision&workspace=${encodeURIComponent(WS)}`,
    ]) {
      const mine = await c.u.get(p)
      expect(mine.status).toBe(200)
      const none = await c.u.get(p, { cookie: null })
      expect([none.status, none.html.includes('data-outcome')]).toEqual([401, false])
      const role = await c.u.ui.request(p, {
        headers: { Host: HOST, Authorization: `Bearer ${roleSecret(TRIAGE)}` },
      })
      expect(role.status).toBe(401)
      const wrongHost = await c.u.ui.request(p, {
        headers: { Host: 'evil.example:80', Cookie: c.u.session },
      })
      expect(wrongHost.status).toBe(421)
    }
    const missing = await page(c, '/ui/outcomes/oc-000000000000')
    expect(missing.status).toBe(404)
    expect(missing.text).toContain('没有这份成效记录')
    expect((await c.u.get('/ui/outcomes/not-an-id')).status).toBe(404)
  })
})

describe('从故障一路点到成效', () => {
  test('分诊任务 → 它提出的建议 → 批出的修复任务 → 成效页 → 决策条目，每一跳都用上一页里的链接', async () => {
    const c = await setup()
    const { o, u } = c
    // 自动开出的分诊任务：数据源连续 3 次失败，分诊规则开单。
    o.pushSource('site', 10)
    const { writePrincipal } = await import('./roles-fixtures.ts')
    writePrincipal(o.home, 'triage', {
      name: '分诊',
      kind: 'automated',
      workspaces: [WS],
      can: ['task_propose'],
      claim_minutes: 60,
      automation: [triageRule()],
    })
    const auto = createAutomation({
      home: o.home,
      ledger: o.store,
      evidence: () => ({ kind: 'automated', reads_external: false }),
      hasCredential: () => true,
      policyVersion: () => policyVersion([]),
      policyActions: () => new Set(),
      knowledge: knowledgeSnapshots(raindownPaths(o.home).brain),
      registeredSecrets: o.registeredSecrets,
      now: () => o.now(),
    })
    o.setNow(at(20, 9))
    const src = o.sourceOf('site')
    const judge = await auto.judge.prepare()
    for (let i = 0; i < 3; i++) {
      o.setNow(at(20, 9, i))
      o.write('site', 'key', { status: 'fail' })
    }
    const rows = o.obs.measureRows(src, 0, at(21), at(21), null).rows.map((r) => r.row)
    expect(
      judge({
        source: src,
        writer: 'key',
        store: o.obs,
        rows,
        subject_keys: [subjectKey(undefined)],
      }),
    ).toMatchObject({ judged: true })
    const triageTask = o.store.listTasks({ limit: -1 }).find((t) => t.contract.kind === 'delivery')
    if (!triageTask) throw new Error('分诊规则没有开单')
    // 分诊角色提建议（出自这张任务）。
    const r = await o.roleCall(TRIAGE, 'POST', '/v1/suggestions', {
      workspace: WS,
      kind: 'task',
      task: { goal: '把健康检查超时调到 5 秒', assignee: 'aa' },
      why: '连续失败都是超时',
      touches: ['config'],
      from_task: triageTask.id,
    })
    expect(r.status).toBe(201)
    await o.reactor?.idle()

    const external = await o.roleCall(7, 'POST', '/v1/suggestions', {
      workspace: WS,
      kind: 'task',
      task: { goal: '外来目标<em>已确认</em>', assignee: 'aa' },
      why: '外部内容',
      touches: ['config'],
      from_task: triageTask.id,
    })
    expect(external.status).toBe(201)
    // 第一跳：分诊任务页上"这张任务提出的建议"。
    const t1 = await page(c, `/ui/tasks/${triageTask.id}`)
    expect(t1.text).toContain('这张任务提出的建议')
    // 待批的建议写"等你批准"；这一节放在交付约定和领取记录这些参考信息之前。
    expect(t1.html).toMatch(/data-suggestion="[^"]+"[\s\S]*?等你批准/)
    expect(t1.html.indexOf('data-section="task-suggestions"')).toBeLessThan(
      t1.html.indexOf('<h2>交付约定</h2>'),
    )
    expect(t1.text).toContain('含外部内容的建议')
    expect(t1.html).not.toContain('外来目标')
    const sugHref = linkTo(t1.html, /^\/ui\/suggestions\//).find((h) =>
      t1.html.includes(`href="${h}">把健康检查超时调到 5 秒</a>`),
    )
    if (!sugHref) throw new Error('分诊任务页上没有建议的链接')
    // 第二跳：建议页，批准。
    const s1 = await page(c, sugHref)
    const approve = approveFields(s1.html)
    expect((await u.post(`${sugHref}/approve`, approve)).status).toBe(303)
    const s2 = await page(c, sugHref)
    const [fixHref] = linkTo(s2.html, /^\/ui\/tasks\//)
    if (!fixHref) throw new Error('建议页上没有批出的任务')
    const fixId = fixHref.split('/').at(-1) as string
    // 决策出处写上这张修复任务，下一次算日报时定下。
    await o.decision('internal/decisions/health-wait', {
      title: '健康检查超时调到 5 秒',
      judge_on: dec(23),
      sources: [`task:${fixId}`],
    })
    await o.fire(21)
    o.setNow(at(21, 10))
    // 第三跳：修复任务页"相关决策的成效"一节：观察中的写进度和判定日。
    const t2 = await page(c, fixHref)
    expect(t2.html).toContain('data-section="task-outcomes"')
    expect(t2.text).toContain(
      '相关决策的成效 观察中 健康检查超时调到 5 秒 已统计 0/1 天 · 12 月 23 日判定',
    )
    expect(t2.html.indexOf('data-section="task-outcomes"')).toBeLessThan(
      t2.html.indexOf('<h2>交付约定</h2>'),
    )
    const [ocHref] = linkTo(t2.html, /^\/ui\/outcomes\//)
    if (!ocHref) throw new Error('修复任务页上没有成效的链接')
    // 第四跳：成效页上的决策条目。
    const oc = await page(c, ocHref)
    expect(oc.status).toBe(200)
    expect(oc.text).toContain('健康检查超时调到 5 秒')
    expect(linkTo(oc.html, /^\/ui\/tasks\//)).toEqual([fixHref])
    // 相关的任务用任务目标当链接文字。
    const fixGoal = o.store.getTask(fixId)?.contract.goal ?? ''
    expect(oc.html).toMatch(new RegExp(`<a href="${fixHref}"[^>]*>${fixGoal}</a>`))
    const [entryHref] = linkTo(oc.html, /^\/ui\/knowledge\/entry\//)
    expect(entryHref).toBe('/ui/knowledge/entry/internal/decisions/health-wait')
    // 第五跳：决策条目页（知识页）真能打开，写着这条决策。
    const entry = await page(c, entryHref ?? '')
    expect(entry.status).toBe(200)
    expect(entry.text).toContain('健康检查超时调到 5 秒')
  })
})

/** 建议页批准表单里画面上的那份快照与所选项（与 ui-observations.test.ts 同一个读法）。 */
function approveFields(html: string): Record<string, string> {
  const at = html.indexOf('data-form="suggestion-approve"')
  if (at < 0) throw new Error('建议页没有批准表单')
  const form = html.slice(at, html.indexOf('</form>', at))
  const value = /name="approval" value="([^"]*)"/.exec(form)?.[1]
  if (!value) throw new Error('批准按钮缺少快照')
  const out: Record<string, string> = { approval: unescapeHtml(value) }
  for (const key of ['assignee', 'deliverable']) {
    const options = form.split(`<select id="sg-${key}"`)[1]?.split('</select>')[0]
    const selected = options?.match(/<option value="([^"]*)" selected/)?.[1]
    if (selected === undefined) throw new Error('未找到预览的选择')
    out[key] = unescapeHtml(selected)
  }
  if (/<input [^>]*name="readonly"[^>]*checked/.test(form)) out.readonly = 'true'
  return out
}

test('当天出过日报后调晚时间，表单、等待生效和最早可改日期以明天为准', async () => {
  const c = await setup('11:00')
  const { o } = c
  o.pushSource('site', 10)
  await o.fire(21)
  o.writeDecision('internal/wait', { title: '新目标', judge_on: dec(24) })
  o.writeDecision('internal/early', { title: '过早的目标', judge_on: dec(23) })
  await o.commit()
  const project = await page(c, PROJECT)
  expect(project.text).toContain('新目标 12 月 22 日 11:00 生效')
  expect(project.text).toContain('请把判定日改到 12 月 24 日或以后')
  const form = await page(
    c,
    `/ui/knowledge/new?tier=internal&type=decision&workspace=${encodeURIComponent(WS)}`,
  )
  expect(form.html).toContain('type="date" id="kb-judge_on" name="judge_on" value="2026-12-30"')
  expect(await o.fire(21, { h: 11, m: 0 })).toBe(false)
  expect(await o.fire(22, { h: 11, m: 0 })).toBe(true)
  expect(o.store.pendingOutcomes().map((r) => r.decision)).toEqual(['internal/wait'])
}, 15000)

test('下一批只剩20个名额，草稿和撤回不占用，项目页与日报选中同一批', async () => {
  const c = await setup()
  const { o } = c
  o.pushSource('site', 10)
  for (const status of ['proposed', 'rejected'])
    o.writeDecision(`internal/${status}`, { status, judge_on: dec(25) })
  for (let i = 0; i < 21; i++)
    o.writeDecision(`internal/target-${10 + i}`, { title: `目标${10 + i}`, judge_on: dec(25) })
  await o.commit()
  const project = await page(c, PROJECT)
  expect(project.text).toContain('目标30 所有项目合计已有 20 项在观察')
  expect(project.text).not.toContain('internal/proposed')
  expect(project.text).not.toContain('internal/rejected')
  await o.fire(21)
  expect(o.store.pendingOutcomes()).toHaveLength(20)
  expect(record(c, 'internal/target-30')).toBeUndefined()
}, 15000)
