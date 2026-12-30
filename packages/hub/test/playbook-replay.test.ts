import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { Person } from './flow-hub-fixtures.ts'
import { type FlowPage, flowPage, pageStep, pageText } from './flow-page-fixtures.ts'
import { ledgerSteps } from './playbook-e2e-canvas.ts'
import {
  APP,
  type E2eHub,
  ENTRY,
  type Event,
  e2eHub,
  readText,
  reportLines,
} from './playbook-e2e-rig.ts'
import { CASES, type ReplayCase, type Want } from './playbook-replay-cases.ts'
import { formFields } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/**
 * 重放 12 件复查（add-playbook-flows 6.3）：同一个真实中枢上，周一早上一件接一件走完，第二天出日报，再逐件照预先写好的表核。
 * 看的都是本人、总入口真能看到的地方。
 */

setDefaultTimeout(30_000)
const RULES = 'internal/review-rules'
const DAY = '2026-12-28'
const PEOPLE: Record<string, Person> = { aa: { name: '示例甲' }, bb: { name: '示例乙' } }
const own = (page: string) => `internal/${page}-points`

/** 又触发的两件和原来那件是同一页。 */
const firsts = CASES.filter((c) => c.again === undefined)
const pageOf = (c: ReplayCase): FlowPage =>
  flowPage(
    c.page,
    { reviewer: [c.n % 2 === 0 ? 'bb' : 'aa'] },
    [
      pageStep(
        'look',
        c.what,
        { state: ['达到', '没达到', '没读到数据'], note: 'line' },
        { post: 'reviewer' },
      ),
    ],
    {
      description: c.what,
      top: {
        reads: [RULES, own(c.page)],
        expect: { state: '达到' },
        ...(c.at === undefined ? {} : { every: { weekly: { day: 'mon', at: c.at } } }),
      },
    },
  )

let h: E2eHub
/** 每一件说的是哪一次：运行编号，或者 `miss-<事件序号>`。 */
const ids = new Map<number, string>()
/** 第 12 件到点时还没走完的上一次：本人当天早上先开的。 */
let before_12 = ''
/** 漏读那几件第一次交的时候，中枢怎么答。 */
const refusals = new Map<number, { code: string; pages: number; submitted: number }>()

const startedOn = (events: readonly Event[], page: string) =>
  events.filter((e) => e.type === 'flow.started' && e.payload.flow_id === page)
const idOf = (c: ReplayCase) => ids.get(c.n) as string

/** 指给它的 bot 领走、读完、交上；要漏读的先不读就交一次。 */
async function work(c: ReplayCase, run_id: string) {
  const { live } = h
  const role = c.n % 2 === 0 ? 'bb' : 'aa'
  const { state, note } = c.answer as NonNullable<ReplayCase['answer']>
  const submit = { status: 'ready', summary: note, fields: { state, note } }
  if (c.skips_reading) {
    const { brief, claim } = live.good(await live.tool(role, 'task_claim'))
    const at = { role, id: brief.id as string, claim: claim.claim_id as string }
    // 只读做法页，两页必读页都没读。
    live.good(await live.tool(role, 'kb_get', { id: `skills/${c.page}`, task: at.id }))
    const { error } = (await live.report(at, submit)).body
    const events = await h.events()
    refusals.set(c.n, {
      code: error.code,
      pages: error.details.problems.length,
      submitted: events.filter((e) => e.type === 'task.submitted' && e.task_id === at.id).length,
    })
    for (const id of [RULES, own(c.page)])
      live.good(await live.tool(role, 'kb_get', { id, task: at.id }))
    live.good(await live.report(at, submit))
  } else await live.submit(await live.claim(role), note, { state, note })
  const ended = (await h.events()).some(
    (e) => e.type === 'flow.ended' && e.payload.run_id === run_id && e.payload.how === 'done',
  )
  if (!ended) throw new Error(`第 ${c.n} 件没有走完`)
}

const ask = (c: ReplayCase) => ({ workspace: APP, goal: c.what, playbook: c.page })
/** 总入口用做法开工；重发号按页定，又触发的那一件和原来的一样。 */
const byEntry = async (c: ReplayCase) =>
  h.live.good(
    await h.live.tool(ENTRY, 'task_create', { ...ask(c), idempotency_key: `review-${c.page}` }),
  )

async function open(c: ReplayCase): Promise<string> {
  if (c.opened === 'entry') return (await byEntry(c)).run_id
  if (c.opened === 'user') return h.live.start({ workspace: APP, playbook: c.page }, c.what)
  if (c.opened === 'user_web') {
    // 从做法页点“现在开一次”进来，看过由谁做再交。
    const at_page = `/ui/tasks/new?workspace=${encodeURIComponent(APP)}&playbook=${c.page}`
    const at = await h.live.post('/ui/tasks', {
      ...formFields((await h.live.page(at_page)).html),
      goal: c.what,
    })
    const run = /^\/ui\/runs\/(r-[0-9a-f]{16})/.exec(at.location ?? '')?.[1]
    if (run === undefined) throw new Error(`网页上没开成：${at.status} ${at.text}`)
    return run
  }
  const e = await h.due(c.page, `${DAY}T${c.at}`)
  return e.type === 'flow.started' ? e.payload.run_id : `miss-${e.seq}`
}

/** 此刻从各处看到的这一件。 */
async function shown(c: ReplayCase): Promise<Want> {
  const id = idOf(c)
  const events = await h.events()
  const again = c.again !== undefined
  const missed = id.startsWith('miss-')
  const items = await h.inbox()
  const about = [id, `every:${APP}:${c.page}`]
  const entry = await h.live.tool(ENTRY, 'task_show', { id })
  const status = entry.body.ok ? entry.body.data.status : null
  const run = missed ? null : await runOf(id)
  return {
    // 又触发的只算多出来的；第 12 件的上一次不是它自己开的。
    starts: startedOn(events, c.page).length - (again ? 1 : 0) - (c.n === 12 ? 1 : 0),
    missed: events.filter((e) => e.type === 'flow.missed' && e.payload.page === c.page).length,
    picked: run?.picked ?? null,
    verdict: run?.verdict ?? null,
    inbox: items.filter((i) => about.includes(i.source_ref)).length,
    entry: status,
    daily: reportLines(await h.report(DAY), c.page).length,
  }
}

const VERDICTS = { as_expected: '符合预期', differs: '和预期不同' } as const
/** 运行页最上面的状态，和最后结果里选的那一项。页面只写着“完成”、没写符不符合时，前一样是 null。 */
async function runOf(id: string): Promise<Pick<Want, 'picked' | 'verdict'>> {
  const { html } = await h.live.runPage(id)
  const main = html.slice(html.indexOf('<main'))
  const status = /data-status="([a-z_]+)"/.exec(main)?.[1] ?? ''
  const final = main.split('data-section="final"')[1]?.split('</section>')[0] ?? ''
  const picked = /(?:没达到|达到|没读到数据)/.exec(visibleText(final.split('<dl')[1] ?? ''))?.[0]
  const verdict = status === 'done' ? null : VERDICTS[status as keyof typeof VERDICTS]
  if (verdict === undefined) throw new Error(`运行页写着 ${status}`)
  return { picked: picked as Want['picked'], verdict: verdict ?? null }
}

beforeAll(async () => {
  h = await e2eHub({
    start: `${DAY}T08:30`,
    people: PEOPLE,
    pages: firsts.map((c) => {
      const page = pageOf(c)
      // 岗位名在一个项目里只有一组人：两个人轮着做，就用两个岗位名。
      const post = `reviewer-${c.n % 2}`
      const steps = page.steps.map((s) => ({ ...s, post }))
      const posts = { [post]: page.posts.reviewer as string[] }
      const text = pageText({ ...page, steps })
      return { ...page, posts, text, auto: c.opened === 'every', entry: c.opened === 'entry' }
    }),
    reads: Object.fromEntries([
      [RULES, readText('复查怎么判', '取不到数就选没读到数据，不要猜。')],
      ...firsts.map((c) => [own(c.page), readText(`第 ${c.n} 件看哪里`, c.what)] as const),
    ]),
  })
}, 60_000)
afterAll(() => h?.stop())

async function byHand(cases: readonly ReplayCase[]) {
  for (const c of cases) {
    if (c.again !== undefined) {
      const seq = (await h.events()).length
      expect(await byEntry({ ...c, what: CASES[c.again - 1]?.what as string })).toEqual({
        run_id: ids.get(c.again),
        created: false,
      })
      expect((await h.events()).length).toBe(seq)
      ids.set(c.n, ids.get(c.again) as string)
      continue
    }
    ids.set(c.n, await open(c))
    await work(c, idOf(c))
  }
}
const manual = CASES.filter((c) => c.opened !== 'every')
test('第 1–5 件，本人和总入口开的：重发的不多开，漏读的先被退', () => byHand(manual.slice(0, 5)))
test('第 6–8 件，本人和总入口开的：漏读的先被退', () => byHand(manual.slice(5)))

const auto = CASES.filter((c) => c.opened === 'every')
const [nine, ten, eleven, twelve] = auto as [ReplayCase, ReplayCase, ReplayCase, ReplayCase]
test('第 9、10 件，自己开始的：重启后又触发的不多开', async () => {
  // 第 12 件的上一次：本人当天早上先开了一次，到点时还没人做完。
  before_12 = await h.live.start({ workspace: APP, playbook: twelve.page }, '先看一遍')

  ids.set(9, await open(nine))
  // 重启时把时钟拨回计划时刻之前，同一个时刻真的再到一次。
  await h.restartAt(`${DAY}T08:59`)
  await h.to(`${DAY}T09:01`)
  ids.set(10, await open(ten))
  expect(ids.get(10)).toBe(ids.get(9) as string)
  await work(nine, idOf(nine))
})

test('第 11、12 件，自己开始的：上一次没走完的记没开成，不补开', async () => {
  ids.set(11, await open(eleven))
  await work(eleven, idOf(eleven))

  ids.set(12, await open(twelve))
  // 上一次走完以后也不补开。
  await work({ ...twelve, answer: { state: '达到', note: '都看过了' } }, before_12)
  await h.to(`${DAY}T09:25`)
  expect(startedOn(await h.events(), twelve.page).map((e) => e.payload.run_id)).toEqual([before_12])
})

test('逐件照表核；重建投影以后每一项都一样', async () => {
  await h.restartAt('2026-12-29T08:29')
  await h.to('2026-12-29T08:31')
  const seen = async () => Promise.all(CASES.map(shown))
  const first = await seen()
  // 运行页现在走完只写“完成”，符不符合由总入口读到的那一句核；页面只要有一件写了，就每一件都要写对。
  const written = first.some((x) => x.verdict !== null)
  expect(first).toEqual(
    CASES.map(({ want }) => ({ ...want, verdict: written ? want.verdict : null })),
  )

  const texts = async () => ({
    inbox: await h.inbox(),
    entry: await Promise.all(
      CASES.map(async (c) => (await h.live.tool(ENTRY, 'task_show', { id: idOf(c) })).body),
    ),
    steps: await Promise.all(
      CASES.map(async (c) =>
        idOf(c).startsWith('miss-') ? null : ledgerSteps(await h.events(), idOf(c)),
      ),
    ),
    report: await h.report(DAY),
  })
  const before = await texts()
  await h.user('POST', '/v1/hub/rebuild', {})
  expect(await seen()).toEqual(first)
  expect(await texts()).toEqual(before)
})

test('漏读的三件：第一次交被退、账本里没有这次交，读完再交才收', () => {
  expect([...refusals]).toEqual(
    CASES.filter((c) => c.skips_reading).map((c) => [
      c.n,
      { code: 'submission_rejected', pages: 2, submitted: 0 },
    ]),
  )
})

test('没读到数据的几件：运行页、总入口、收件箱、日报没有一处写成正常；总入口读到选的那一项', async () => {
  const items = await h.inbox()
  for (const c of CASES.filter((x) => x.answer?.state === '没读到数据')) {
    const id = idOf(c)
    const { html } = await h.live.runPage(id)
    const entry = await h.live.tool(ENTRY, 'task_show', { id })
    const places = [
      visibleText(html.slice(html.indexOf('<main'))),
      entry.text,
      ...items.filter((i) => i.source_ref === id).map((i) => `${i.title}\n${i.body}`),
      ...reportLines(await h.report(DAY), c.page),
    ]
    for (const text of places) expect(text).not.toMatch(/正常|符合预期|没有异常/)
    expect(entry.body.data.result.fields).toEqual([
      expect.objectContaining({ text: '没读到数据' }),
      expect.objectContaining({ text: c.answer?.note }),
    ])
  }
})

test('第 8 件只有结论：没有取消、停掉任何东西，也没有改项目设置', async () => {
  const eight = CASES[7] as ReplayCase
  const events = await h.events()
  const run = events.filter(
    (e) => e.payload.run_id === idOf(eight) || e.payload.basis?.run_id === idOf(eight),
  )
  const [created] = run.filter((e) => e.type === 'task.created')
  expect(created?.payload.readonly).toBe(true)
  const all = events.filter((e) => run.includes(e) || e.task_id === created?.task_id)
  expect([...new Set(all.map((e) => e.type))]).toEqual([
    'flow.started',
    'task.created',
    'task.claimed',
    'task.page_read',
    'task.submitted',
    'task.checked',
    'task.auto_accepted',
    'flow.ended',
  ])
  expect(events.filter((e) => /cancelled|decided|suggestion/.test(e.type))).toEqual([])
  expect(readFileSync(h.project, 'utf8')).toBe(h.project_at_start)
})
