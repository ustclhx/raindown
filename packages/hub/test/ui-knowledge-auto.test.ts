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
  approveKb,
  brainOf,
  CURATOR,
  commitBrain,
  commits,
  fingerprintKb,
  head,
  type KbEnv,
  NORM,
  normDoc,
  proposedKb,
  put,
  readBrain,
  research,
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
/** 退回之后，三种恢复结果都写着当时怎么写进去的。 */
const WAS_AUTO = '当时是自动生效的，没有经过你确认'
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
    expect(trial.text).toContain('只有新笔记、在笔记或普通资料末尾补的一段，才可能')
    expect(trial.text).toContain('决策、规范、账号类始终要你批')
    const early = await u.post(`${HOME}/auto-apply`, { state: 'on' }, { handmade: true })
    expect([early.status, early.html.includes('还没到能开启的时候，这次没有开启')]).toEqual([
      409,
      true,
    ])
    for (const fields of [{}, { state: 'maybe' }, { state: 'on', more: '1' }]) {
      const seq = e.store.seq()
      expect((await u.post(`${HOME}/auto-apply`, fields, { handmade: true })).status).toBe(400)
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
      '这份要你批：规范、技能、决策、计划、项目说明、账号和资料库的改动都要你批。',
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
    expect(shown.text).toContain(WAS_AUTO)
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
    expect(kept.text).toContain(WAS_AUTO)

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
    expect(half.text).toContain(WAS_AUTO)
    expect((await u.post(`${page(second.id)}/revert`, { resume: 'true' })).status).toBe(303)
    expect(readBrain(e, FILE).includes('乙补')).toBe(false)
    expect(has((await open(page(second.id))).html, 'data-revert="restored"')).toEqual([true])
    // 重复点一次不出错；没退回过的没有要接着恢复的。
    expect(
      (await u.post(`${page(second.id)}/revert`, { resume: 'true' }, { handmade: true })).status,
    ).toBe(303)
    const third = await propose(e, more(`task:${await accepted(e)}`, '丙补'))
    const nothing = await u.post(`${page(third.id)}/revert`, { resume: 'true' }, { handmade: true })
    expect([nothing.status, nothing.html.includes('没有要接着恢复的')]).toEqual([409, true])

    const norm = await proposedKb(e, CURATOR, NORM, normDoc(1))
    const early = await u.post(`${page(norm)}/revert`, { verdict: 'wrong' }, { handmade: true })
    expect([early.status, early.html.includes('没有写进知识库，不用退回')]).toEqual([409, true])
  })

  test('本人批准过的退回之后，写的是当时是你批准的', async () => {
    const e = await setup()
    const { u, open } = await web(e)
    const id = await proposedKb(e, CURATOR, NORM, normDoc(1))
    const r = await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })
    expect(r.status).toBe(200)
    await u.post(`${page(id)}/revert`, { verdict: 'not_needed' })
    const { html, text } = await open(page(id))
    expect(has(html, 'data-revert="restored"', 'data-applied-by="user"')).toEqual([true, true])
    expect([text.includes('当时是你批准的'), text.includes('自动生效的')]).toEqual([true, false])
  })

  test('没恢复的原因照实写在页面上：外部调研引用着新条目、原来的头部写坏了；补充被引用照样恢复', async () => {
    const { e, source } = await opened()
    const { u, open } = await web(e)
    const fresh = 'internal/fresh'
    const made = await propose(
      e,
      body({ path: fresh, after: noteDoc('新写的\n', { title: '新的', sources: [source] }) }),
    )
    const rid = await research(e, '0123456789ab', undefined, [fresh, ID])
    await u.post(`${page(made.id)}/revert`, { verdict: 'not_needed' })
    const cited = await open(page(made.id))
    expect(cited.html).toContain('data-revert="not_restored"')
    expect(cited.text).toContain(`别的条目引用着它，所以没有删：外部调研 ${rid}`)

    const old = readBrain(e, FILE)
    const added = await propose(e, more(source))
    await u.post(`${page(added.id)}/revert`, { verdict: 'wrong' })
    expect((await open(page(added.id))).html).toContain('data-revert="restored"')
    expect(readBrain(e, FILE)).toBe(old)

    put(e, `${NORM}.md`, normDoc(3).replace('version: 3', 'version: ['))
    await commitBrain(e)
    const id = await proposedKb(e, CURATOR, NORM, normDoc(4))
    expect((await approveKb(e, id, { fingerprint: await fingerprintKb(e, id) })).status).toBe(200)
    await u.post(`${page(id)}/revert`, { verdict: 'wrong' })
    const broken = await open(page(id))
    expect(broken.html).toContain('data-revert="not_restored"')
    expect(broken.text).toContain('开头那一段的格式写坏了，读不出来')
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

  test('自动补过一次，之后又自动补、退回十次：仍写着没有经过你确认', async () => {
    const { e, source } = await opened()
    const { u, open } = await web(e)
    const a = await propose(e, more(source, '甲补'))
    // 出处要是这次新写的：换一张，退回后又能再用。
    const other = `task:${await accepted(e)}`
    for (let n = 0; n < 10; n++) {
      const s = await propose(e, more(other, `第 ${n} 次补`))
      expect(s.auto).toBe(true)
      await u.post(`${page(s.id)}/revert`, { verdict: 'not_needed' })
      expect(await last(e)).toEqual({ suggestion: a.id, created: false })
    }
    const shown = await open(ENTRY)
    expect(shown.text).toContain('最近一次补充是自动生效的，没有经过你确认')
    expect(shown.html).toContain(`data-auto-applied="${a.id}"`)
  })

  test('删掉的条目由角色在原来的地址重新写：算整条都是自动新写的', async () => {
    const { e, source } = await opened()
    const { open } = await web(e)
    rmSync(join(brainOf(e), FILE))
    await commitBrain(e)
    const s = await propose(
      e,
      body({ path: ID, after: noteDoc('重新写的\n', { sources: [source] }) }),
    )
    expect(s.auto).toBe(true)
    expect(await last(e)).toEqual({ suggestion: s.id, created: true })
    expect((await open(ENTRY)).text).toContain('这条是自动生效的，没有经过你确认')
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

  /** 自动生效两条都退回"内容有误"：Raindown 当场停用。返回第二条。 */
  async function stopped(e: KbEnv, u: Awaited<ReturnType<typeof web>>['u'], source: string) {
    applied(e.store, 200)
    revertSample(e.store, 200, 'wrong')
    const s = await propose(e, more(source))
    await u.post(`${page(s.id)}/revert`, { verdict: 'wrong' })
    return s
  }

  test('停用后重新攒够又开启、又自动生效一条，三天后才出日报：停用写当时的 2 条错 2 条，现在写开着', async () => {
    const clock = stepClock(at(20, 9, 0))
    const { e, source } = await opened(clock)
    const { open, fire, u } = await web(e, clock)
    const s = await stopped(e, u, source)
    expect((await open(page(s.id))).text).toContain('现在的知识修改都等你批')
    clock.advance(DAY)
    rights(e.store, 301, 50)
    expect((await turn(e, 'on')).status).toBe(200)
    applied(e.store, 400)
    clock.advance(2 * DAY)
    const { report, item } = await fire(24)
    expect(report.knowledge?.auto).toMatchObject({
      state: 'on',
      recent: { applied: 1, wrong: 0 },
      stopped: [{ applied: 2, wrong: 2 }],
    })
    expect([report.attention_reasons, item !== null]).toEqual([['auto_stopped'], true])
    clock.advance(DAY)
    const shown = await open(`/ui/reports/${dateOf(24)}`)
    expect(shown.text).toContain('停用过：停用前最近 30 天自动生效 2 条，其中 2 条内容有误')
    expect(shown.text).toContain('现在开着：最近 30 天自动生效 1 条，其中 0 条内容有误')
    expect(shown.text.includes('等你批')).toBe(false)
    // 退回的那一页同样：停用是当时的事，现在按现在的状态说。
    const back = (await open(page(s.id))).text
    expect(back).toContain('自动生效停用了：最近 30 天自动生效 2 条，其中 2 条内容有误')
    expect([back.includes('后来你又开启了'), back.includes('都等你批')]).toEqual([true, false])
  })

  test('两轮都被停用、中间没出日报：两次各写各的数字，只有一份提醒；下一份不再写', async () => {
    const clock = stepClock(at(20, 9, 0))
    const { e, source } = await opened(clock)
    const { open, fire, u } = await web(e, clock)
    await stopped(e, u, source)
    clock.advance(DAY)
    rights(e.store, 301, 50)
    expect((await turn(e, 'on')).status).toBe(200)
    for (const n of [400, 401, 402]) applied(e.store, n)
    revertSample(e.store, 400, 'wrong')
    const s = await propose(e, more(`task:${await accepted(e)}`, '丙'))
    await u.post(`${page(s.id)}/revert`, { verdict: 'wrong' })
    clock.advance(DAY)
    const { report, item } = await fire(23)
    expect(report.knowledge?.auto?.stopped).toEqual([
      { applied: 2, wrong: 2 },
      { applied: 4, wrong: 2 },
    ])
    expect([report.attention_reasons, item !== null]).toEqual([['auto_stopped'], true])
    clock.advance(DAY)
    const shown = await open(`/ui/reports/${dateOf(23)}`)
    expect(shown.text).toContain('停用过 2 次：第 1 次停用前最近 30 天自动生效 2 条')
    expect(shown.text.split('现在都等你批')).toHaveLength(2)
    const next = await fire(24)
    expect([next.report.knowledge?.auto?.stopped, next.item]).toEqual([undefined, null])
  })

  test('同一毫秒里先停用、再退回第三条：日报和退回页都只算停用之前退回的', async () => {
    const clock = stepClock(at(20, 9, 0), 0)
    const { e, source } = await opened(clock)
    const { open, fire, u } = await web(e, clock)
    applied(e.store, 201)
    const s = await stopped(e, u, source)
    revertSample(e.store, 201, 'wrong')
    const { report } = await fire(21)
    expect(report.knowledge?.auto?.stopped).toEqual([{ applied: 3, wrong: 2 }])
    expect((await open(page(s.id))).text).toContain('自动生效 3 条，其中 2 条内容有误')
  })

  test('停用后又开启、本人自己又关掉：日报仍提醒停用过，退回页仍写着；停用之后才退回的不算进当时', async () => {
    const clock = stepClock(at(20, 9, 0))
    const { e, source } = await opened(clock)
    const { open, fire, u } = await web(e, clock)
    // 这条在停用之前生效、停用之后才退回。
    applied(e.store, 201)
    const s = await stopped(e, u, source)
    clock.advance(60_000)
    revertSample(e.store, 201, 'wrong')
    rights(e.store, 301, 50)
    for (const state of ['on', 'off'] as const) expect((await turn(e, state)).status).toBe(200)
    clock.advance(DAY)
    const { report, item } = await fire(22)
    expect([report.attention_reasons, item !== null]).toEqual([['auto_stopped'], true])
    expect(report.knowledge?.auto).toMatchObject({
      state: 'trial',
      stopped: [{ applied: 3, wrong: 2 }],
    })
    const back = (await open(page(s.id))).text
    expect(back).toContain('自动生效停用了：最近 30 天自动生效 3 条，其中 2 条内容有误')
    expect(back).toContain('现在的知识修改都等你批')
  })

  test('达标提醒过、开启、又关掉、重新攒够：新的一轮再提醒一次', async () => {
    const clock = stepClock(at(20, 9, 0))
    const e = await setup(clock)
    const { fire } = await web(e, clock)
    rights(e.store, 1, 50)
    expect((await fire(21)).report.attention_reasons).toEqual(['auto_ready'])
    clock.advance(DAY)
    for (const state of ['on', 'off'] as const) expect((await turn(e, state)).status).toBe(200)
    rights(e.store, 101, 50)
    const again = await fire(22)
    expect([again.report.attention_reasons, again.item !== null]).toEqual([['auto_ready'], true])
  })

  test('同一轮达标提醒过，退回让它不达标、又判对一条重新达标：不再提醒', async () => {
    const clock = stepClock(at(20, 9, 0))
    const e = await setup(clock)
    const { fire } = await web(e, clock)
    judged(e.store, 1, 'wrong')
    rights(e.store, 2, 49)
    expect((await fire(21)).report.attention_reasons).toEqual(['auto_ready'])
    clock.advance(DAY)
    revertSample(e.store, 30, 'wrong')
    const lost = (await fire(22)).report
    expect(lost.knowledge?.auto).toMatchObject({ judged: 50, wrong: 2 })
    clock.advance(DAY)
    rights(e.store, 60, 1)
    const { report, item } = await fire(23)
    expect(report.knowledge?.auto).toMatchObject({ judged: 50, wrong: 1 })
    expect([report.attention, item]).toEqual([false, null])
  })
})
