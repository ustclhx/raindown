import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { AUTO_HELD_TEXT, lastAutoApplied, renderDailyReport } from '@raindown/core'
import { createDailyReports } from '../src/reports/daily.ts'
import {
  accepted,
  applied,
  body,
  cleanup,
  code,
  DAY,
  FILE,
  ID,
  judged,
  more,
  noteDoc,
  opened,
  propose,
  revert as revertSample,
  rights,
  setup,
  turn,
} from './kb-auto-fixtures.ts'
import {
  brainOf,
  CURATOR,
  commitBrain,
  commits,
  head,
  type KbEnv,
  NORM,
  normDoc,
  proposedKb,
  put,
  readBrain,
} from './kb-diff-fixtures.ts'
import { must, stepClock } from './ledger-helpers.ts'
import { formTo, uiEnv, unescapeHtml } from './ui-fixtures.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/**
 * 给本人看的自动生效（add-knowledge-evolution 第 4 节，D9；task-board-web、daily-report 增量）：知识页的开关与进度、
 * 建议页的说明与退回、条目页那句、日报那一段。在与接口同一个账本、同一个建议服务上挂网页。
 */

// 每条都要跑好几次 git 和密钥扫描，机器忙时五秒不够。
setDefaultTimeout(60_000)
afterEach(cleanup)

const at = (d: number, h = 8, m = 30) => new Date(2026, 11, d, h, m, 0).getTime()
const dateOf = (d: number) => `2026-12-${String(d - 1).padStart(2, '0')}`

async function web(e: KbEnv, clock?: ReturnType<typeof stepClock>) {
  const reportsAt = (now: () => number) =>
    createDailyReports({
      ledger: e.store,
      clock: { now },
      home: e.home,
      logger: { warn: () => {} },
    })
  const u = await uiEnv({
    base: e,
    ...(clock ? { clock } : {}),
    ui: () => ({
      sources: {
        // 没有数据源：日报页只用到它们的名字。
        sources: { readable: () => false },
        reports: reportsAt(() => clock?.peek() ?? Date.now()),
      } as never,
    }),
  })
  const open = async (path: string) => {
    const r = await u.get(path)
    expect([path, r.status, webWordingProblems(r.html).map((p) => p.word)]).toEqual([path, 200, []])
    return { html: r.html, text: visibleText(unescapeHtml(r.html)).replace(/\s+/g, ' ') }
  }
  /** 按 12 月 d 日 08:30 的计划时刻出前一天的日报。 */
  const fire = async (d: number) => {
    expect(await reportsAt(() => at(d)).fire(at(d))).toBe(true)
    const r = e.store.dailyReport(dateOf(d))
    if (!r) throw new Error('没有入账')
    return { report: r, item: e.store.getInboxItem(`rpt.${dateOf(d)}`) }
  }
  return { u, open, fire }
}
const HOME = '/ui/knowledge'
const page = (id: string) => `/ui/suggestions/${id}`
const section = (html: string, name: string) =>
  new RegExp(`<section[^>]*data-section="${name}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? ''
const has = (html: string, ...marks: string[]) => marks.map((m) => html.includes(m))

describe('知识页的"自动生效"', () => {
  test('没判满只写进度；硬交开启被拒并写明；判满才有按钮；开启、关闭各走一遍，不撤已经写进去的', async () => {
    const e = await setup()
    const { u, open } = await web(e)
    rights(e.store, 1, 48)
    judged(e.store, 49, 'wrong')
    const trial = await open(HOME)
    expect(trial.text).toContain('已经攒了 49 条，其中 1 条内容有误，还差 1 条')
    expect(has(trial.html, 'data-form="auto-on"')).toEqual([false])
    const early = await u.post(`${HOME}/auto-apply`, { state: 'on' })
    expect([early.status, early.html.includes('还没到能开启的时候，这次没有开启')]).toEqual([
      409,
      true,
    ])
    for (const fields of [{}, { state: 'maybe' }, { state: 'on', more: '1' }]) {
      const seq = e.store.seq()
      expect((await u.post(`${HOME}/auto-apply`, fields)).status).toBe(400)
      expect(e.store.seq()).toBe(seq)
    }

    judged(e.store, 50, 'right')
    const ready = await open(HOME)
    expect(ready.text).toContain('可以开启了')
    expect(has(ready.html, 'data-form="auto-on"')).toEqual([true])
    const on = await u.post(`${HOME}/auto-apply`, { state: 'on' })
    expect([on.status, on.location]).toEqual([303, '/ui/knowledge#auto'])

    const s = await propose(e, more(`task:${await accepted(e)}`))
    const shown = section((await open(HOME)).html, 'auto-apply')
    expect(
      has(shown, 'data-state="on"', `data-auto-applied="${s.id}"`, `href="${page(s.id)}"`),
    ).toEqual([true, true, true])
    expect(shown).toContain('最近 30 天自动生效 1 条，其中 0 条内容有误')

    const file = readBrain(e, FILE)
    expect((await u.post(`${HOME}/auto-apply`, { state: 'off' })).status).toBe(303)
    const off = await open(HOME)
    expect(has(off.html, 'data-auto-off="user"', `data-auto-applied="${s.id}"`)).toEqual([
      true,
      true,
    ])
    expect(off.text).toContain('你关掉了自动生效，条数从那时重新攒')
    expect(readBrain(e, FILE)).toBe(file)
  })

  test('错的太多不能开启；没登录、别的来源都改不了开关', async () => {
    const e = await setup()
    const { u, open } = await web(e)
    judged(e.store, 1, 'wrong')
    judged(e.store, 2, 'wrong')
    rights(e.store, 3, 48)
    const home = await open(HOME)
    expect(home.text).toContain('还不能开启：最近 50 条里 2 条内容有误，最多只能错 1 条')
    expect(has(home.html, 'data-form="auto-on"')).toEqual([false])
    const seq = e.store.seq()
    for (const o of [{ cookie: null }, { origin: 'http://elsewhere.example' }])
      expect((await u.post(`${HOME}/auto-apply`, { state: 'on' }, o)).status).toBeGreaterThan(400)
    expect(e.store.seq()).toBe(seq)
  })
})

describe('建议页', () => {
  test('待批的写为什么要你批：还没开启、开启之前提的、有没提交的改动、按规则要本人批', async () => {
    const e = await setup()
    const { open } = await web(e)
    const source = `task:${await accepted(e)}`
    rights(e.store, 1, 50)
    const before = await propose(e, more(source, '开启之前提的'))
    const held = async (id: string) =>
      /<p[^>]*data-held=""[^>]*>([\s\S]*?)<\/p>/.exec((await open(page(id))).html)?.[1]
    expect(await held(before.id)).toBe(`${AUTO_HELD_TEXT.trial}。`)
    expect((await turn(e, 'on')).status).toBe(200)
    expect(await held(before.id)).toBe(`${AUTO_HELD_TEXT.before_on}。`)

    const norm = await proposedKb(e, CURATOR, NORM, normDoc(1))
    expect(await held(norm)).toBe(
      '这份要你批：规范、技能、决策、计划、项目说明和账号类资源的改动都要你批。',
    )
    expect(e.store.getSuggestion(norm)?.state).toBe('pending')

    put(e, FILE, `${readBrain(e, FILE)}本人正在写\n`)
    const dirty = await propose(e, more(source, '撞上没提交的改动'))
    expect(await held(dirty.id)).toContain('知识库里有还没存好的改动')
  })

  test('看一条已经自动生效的：本人后来又改过，从日报点进来只看到当时补的那一段，写明没有经过你确认，有退回', async () => {
    const clock = stepClock(at(20, 9, 0))
    const { e, source } = await opened(clock)
    const { open, fire } = await web(e, clock)
    const s = await propose(e, more(source, '自动补的一段'))
    put(e, FILE, `${readBrain(e, FILE)}\n本人后来写的\n`)
    await commitBrain(e)
    await fire(21)
    clock.advance(DAY)
    const report = await open(`/ui/reports/${dateOf(21)}`)
    const href = /data-report-applied="1"[\s\S]*?href="([^"]+)"/.exec(report.html)?.[1]
    expect([href, report.text.includes('没有经过你确认')]).toEqual([page(s.id), true])
    const shown = await open(href as string)
    const change = section(shown.html, 'change')
    expect(has(change, '自动补的一段', '本人后来写的')).toEqual([true, false])
    expect(shown.text).toContain('自动生效，没有经过你确认')
    expect(formTo(shown.html, `${page(s.id)}/revert`)).not.toBeNull()
  })

  test('退回：没选原因不退；选了就恢复，之后没有按钮，再交写明只能退一次', async () => {
    const { e, source } = await opened()
    const { u, open } = await web(e)
    const before = readBrain(e, FILE)
    const s = await propose(e, more(source))
    const count = await commits(e)
    const none = await u.post(`${page(s.id)}/revert`, { _note: '写错了' })
    expect([none.status, ...has(none.html, '请先在下面选一个原因', '写错了')]).toEqual([
      400,
      true,
      true,
    ])
    expect(await commits(e)).toBe(count)
    const done = await u.post(`${page(s.id)}/revert`, { verdict: 'wrong', _note: '写错了' })
    expect([done.status, done.location, readBrain(e, FILE)]).toEqual([303, page(s.id), before])
    const shown = await open(page(s.id))
    expect(has(shown.html, 'data-revert="restored"', 'data-form="kb-revert"')).toEqual([
      true,
      false,
    ])
    expect(shown.text).toContain('你退回了这份修改（内容有误），知识库已恢复成原来的样子')
    const again = await u.post(`${page(s.id)}/revert`, { verdict: 'wrong' })
    expect([again.status, again.html.includes('每份只能退一次')]).toEqual([409, true])
  })

  test('后来又改过的只记判断、给去修改的入口；停在半路的给"接着恢复"，点了就恢复；待批的退不了', async () => {
    const { e, source } = await opened()
    const { u, open } = await web(e)
    const first = await propose(e, more(source, '甲补'))
    const second = await propose(e, more(`task:${await accepted(e)}`, '乙补'))
    await u.post(`${page(first.id)}/revert`, { verdict: 'not_needed' })
    const kept = await open(page(first.id))
    expect(has(kept.html, 'data-revert="not_restored"', `${ID}/edit`)).toEqual([true, true])
    expect(kept.text).toContain('后来又改过')

    must(
      e.store.append(
        {
          type: 'suggestion.reverted',
          workspace: e.store.getSuggestion(second.id)?.workspace as string,
          payload: { id: second.id, kind: 'wrong' },
        },
        { actor: 'user' },
      ),
    )
    const half = await open(page(second.id))
    expect(has(half.html, 'data-revert="unfinished"', 'data-form="kb-resume"')).toEqual([
      true,
      true,
    ])
    expect((await u.post(`${page(second.id)}/revert`, { resume: 'true' })).status).toBe(303)
    expect(readBrain(e, FILE).includes('乙补')).toBe(false)
    expect(has((await open(page(second.id))).html, 'data-revert="restored"')).toEqual([true])
    // 重复点一次不出错；没退回过的没有要接着恢复的。
    expect((await u.post(`${page(second.id)}/revert`, { resume: 'true' })).status).toBe(303)
    const third = await propose(e, more(`task:${await accepted(e)}`, '丙补'))
    const nothing = await u.post(`${page(third.id)}/revert`, { resume: 'true' })
    expect([nothing.status, nothing.html.includes('没有要接着恢复的')]).toEqual([409, true])

    const norm = await proposedKb(e, CURATOR, NORM, normDoc(1))
    const early = await u.post(`${page(norm)}/revert`, { verdict: 'wrong' })
    expect([early.status, early.html.includes('没有写进知识库，不用退回')]).toEqual([409, true])
  })

  test('退到错得太多：当场写明自动生效停用了和原因，知识页也写着', async () => {
    const { e, source } = await opened()
    const { u, open } = await web(e)
    applied(e.store, 200)
    revertSample(e.store, 200, 'wrong')
    const s = await propose(e, more(source))
    await u.post(`${page(s.id)}/revert`, { verdict: 'wrong' })
    const shown = await open(page(s.id))
    expect(shown.text).toContain(
      '这次退回后，自动生效停用了：最近 30 天自动生效 2 条，其中 2 条内容有误',
    )
    const home = await open(HOME)
    expect(has(home.html, 'data-auto-off="hub"')).toEqual([true])
    expect(home.text).toContain('自动停用了：当时最近 30 天自动生效 2 条')
  })
})

describe('条目页', () => {
  const ENTRY = `/ui/knowledge/entry/${ID}`
  const last = async (e: KbEnv) => must(await lastAutoApplied(e.home, ID, await head(e)))

  test('最近一次补充是自动的就写明并给入口；退回后看退回之前是谁写的；本人写过之后不再写', async () => {
    const { e, source } = await opened()
    const { u, open } = await web(e)
    expect([await last(e), (await open(ENTRY)).text.includes('自动生效')]).toEqual([null, false])
    const a = await propose(e, more(source, '甲补'))
    const b = await propose(e, more(`task:${await accepted(e)}`, '乙补'))
    const shown = await open(ENTRY)
    expect(shown.text).toContain('最近一次补充是自动生效的，没有经过你确认')
    expect(shown.html).toContain(`data-auto-applied="${b.id}"`)
    // 退掉后一条，现在的内容是前一条写的，仍没有经过本人确认。
    await u.post(`${page(b.id)}/revert`, { verdict: 'not_needed' })
    expect(await last(e)).toEqual({ suggestion: a.id, created: false })
    put(e, FILE, `${readBrain(e, FILE)}\n本人写的\n`)
    await commitBrain(e)
    expect([await last(e), (await open(ENTRY)).text.includes('自动生效')]).toEqual([null, false])
  })

  test('整条都是自动新写的，说的是"这条"', async () => {
    const { e, source } = await opened()
    const { open } = await web(e)
    const s = await propose(
      e,
      body({
        path: 'internal/fresh',
        after: noteDoc('新写的\n', { title: '新的', sources: [source] }),
      }),
    )
    expect(s.auto).toBe(true)
    expect((await open('/ui/knowledge/entry/internal/fresh')).text).toContain(
      '这条是自动生效的，没有经过你确认',
    )
  })
})

describe('日报', () => {
  test('昨天自动生效了两条、退回一条：列出标题和入口，收件箱没有新条目；从没用过时没有这一段', async () => {
    const clock = stepClock(at(20, 9, 0))
    const e = await setup(clock)
    const { open, fire, u } = await web(e, clock)
    const unused = await fire(20)
    expect([unused.report.knowledge && 'auto' in unused.report.knowledge, unused.item]).toEqual([
      false,
      null,
    ])
    const source = `task:${await accepted(e)}`
    rights(e.store, 1, 50)
    expect(code(await turn(e, 'on'))).toBeUndefined()
    // 试判样本、签收都在开启那天；自动生效的在第二天。
    clock.advance(DAY)
    const a = await propose(e, more(source, '甲补'))
    const b = await propose(e, more(`task:${await accepted(e)}`, '乙补'))
    await u.post(`${page(b.id)}/revert`, { verdict: 'not_needed' })
    const { report, item } = await fire(22)
    expect([report.attention_reasons, item]).toEqual([[], null])
    expect(report.knowledge?.auto).toMatchObject({
      applied: { count: 2, suggestions: [b.id, a.id] },
      reverted: 1,
      state: 'on',
      recent: { applied: 2, wrong: 0 },
    })
    // 事件里只有编号，没有标题。
    expect(JSON.stringify(report).includes('列表翻页')).toBe(false)
    clock.advance(DAY)
    const shown = await open(`/ui/reports/${dateOf(22)}`)
    expect(has(shown.html, `href="${page(a.id)}"`, `href="${page(b.id)}"`)).toEqual([true, true])
    expect(shown.text).toContain('列表翻页会漏最后一条')
    // 第三天什么都没有：不重复列。
    expect((await fire(23)).report.knowledge?.auto?.applied).toEqual({ count: 0, suggestions: [] })
  })

  test('一天超过 10 条：只列 10 条，写还有几条', async () => {
    const clock = stepClock(at(20, 9, 0))
    const { e } = await opened(clock)
    const { open, fire } = await web(e, clock)
    for (let n = 200; n < 212; n++) applied(e.store, n)
    const { report } = await fire(21)
    expect(report.knowledge?.auto?.applied.suggestions.length).toBe(10)
    clock.advance(DAY)
    expect((await open(`/ui/reports/${dateOf(21)}`)).text).toContain('还有 2 条没列出')
  })

  test('试判达标：50 条里错 1 条，进收件箱，写可以开启了和去哪里开；第二天不再提醒', async () => {
    const clock = stepClock(at(20, 9, 0))
    const e = await setup(clock)
    const { open, fire } = await web(e, clock)
    judged(e.store, 1, 'wrong')
    rights(e.store, 2, 49)
    const first = await fire(21)
    expect(first.report.attention_reasons).toEqual(['auto_ready'])
    expect(has(first.item?.body ?? '', '自动生效可以开启了', '/ui/knowledge#auto')).toEqual([
      true,
      true,
    ])
    clock.advance(DAY)
    expect((await open(`/ui/reports/${dateOf(21)}`)).html).toContain('href="/ui/knowledge#auto"')
    const second = await fire(22)
    expect([second.report.attention, second.item]).toEqual([false, null])
  })

  test('停用当天巡检失败：没有巡检计数，仍写停用和原因，进收件箱，不写一切正常；第二天不再提醒', async () => {
    const clock = stepClock(at(20, 9, 0))
    const { e, source } = await opened(clock)
    const { fire, u } = await web(e, clock)
    applied(e.store, 200)
    revertSample(e.store, 200, 'wrong')
    const s = await propose(e, more(source))
    await u.post(`${page(s.id)}/revert`, { verdict: 'wrong' })
    rmSync(join(brainOf(e), '.git'), { recursive: true, force: true })
    const { report, item } = await fire(21)
    expect(Object.keys(report.knowledge ?? {})).toEqual(['auto'])
    expect(report.attention_reasons).toEqual(['auto_stopped'])
    const text = renderDailyReport(report)
    expect(text).toContain('停用前最近 30 天自动生效 2 条，其中 2 条内容有误')
    expect([text.includes('一切正常'), item !== null]).toEqual([false, true])
    const next = await fire(22)
    expect([next.report.attention, next.item]).toEqual([false, null])
  })
})
