import { afterAll, describe, expect, test } from 'bun:test'
import { commitBrain, docOf, kbWorld, putBrain, WS } from './knowledge-e2e-fixtures.ts'
import {
  addRole,
  controlDispatchAndSupervisor,
  controlFakePrograms,
  DAY,
  HOUR,
  inboxIdle,
  type Json,
  type LedgerRow,
  local,
  localDate,
  MIN,
  modelCounters,
  newTask,
  noModelCalls,
  type World,
  waitFor,
} from './observations-e2e-fixtures.ts'

/**
 * 知识库不开模型的端到端测试（add-reviewed-knowledge 第 10 节）：验收 7"平静的一天"。
 *
 * 子进程中枢（`knowledge-e2e-hub.ts`，假时钟）带一个本地推送渠道。日报在每天 08:30 生成前一天的那份，
 * 下面的"某日的日报"指那天 08:30 生成的那份。计数器：收件箱新条目、推送（`inbox.pushed`）、
 * 假 `claude` / `codex` 的标记文件、派工、主管唤醒；"0 次"是全部为 0 且标记文件不存在。
 *
 * - 真正零问题的库：D 日、D+1 日两份日报都有知识一段、全为 0；收件箱没有新条目、推送 0、模型 0。
 * - 只有旧问题的库：D 日的日报（含一条已知断链）；D+1 日的日报同样 0。正向对照：D+1 日加一条缺出处的资源，
 *   D+2 日的日报进收件箱一次、理由"知识库有新问题"、推送一次；D+3 日不再提醒。之后各计数器各有一次正向对照。
 *
 * 已有中枢级测试覆盖、这里不重写的组合：两份里任何一份没列全时不判新增、读不到知识库时省略本段、
 * 过期只计数（`hub/test/daily-report-knowledge.test.ts`、`daily-knowledge-history.test.ts`）。
 */

const D = local(2031, 3, 5)
const at = (day: number, h: number, m = 0) => D + day * DAY + h * HOUR + m * MIN

const count = <T>(xs: T[], p: (x: T) => boolean) => xs.filter(p).length
/** 打扰计数：收件箱新条目、推送。 */
const disturbances = (events: LedgerRow[]) => ({
  items: count(events, (e) => e.type === 'inbox.item_created'),
  pushed: count(events, (e) => e.type === 'inbox.pushed'),
})

/** 推进到某一刻（每次一小时以内，到点的定时器依次执行完）。 */
async function runTo(w: World, t: number) {
  while (w.now < t) await w.advance(Math.min(HOUR, t - w.now))
}

/** 等某一天的日报入账（日报要读 git，与假时钟不同步）再取。 */
const reportOf = (w: World, date: string) =>
  waitFor(`${date} 的日报入账`, async () => {
    const r = (await w.events()).filter(
      (e) => e.type === 'report.daily' && e.payload?.date === date,
    )
    return r.length > 0 ? r : undefined
  })

/** 一份日报的知识一段（按类计数里非零的、需提醒的 key 数、新问题数）与是否要看一眼。 */
const knowledgeLine = (r: LedgerRow) => {
  const k: Json = r.payload?.knowledge
  return {
    counts: Object.fromEntries(Object.entries(k?.counts ?? {}).filter(([, n]) => Number(n) > 0)),
    keys: k?.keys?.length,
    new: k?.new?.length,
    attention: r.payload?.attention,
    reasons: r.payload?.attention_reasons,
  }
}

const brokenNote = docOf(
  { type: 'note', title: '笔记', summary: '一条已知断链' },
  '见 [[internal/nope]]\n',
)
const noSource = docOf({
  type: 'resource',
  title: 'example.com',
  summary: '主站域名',
  workspace: WS,
  resource_kind: 'domain',
  sources: ['research/demo/r-0123456789ab'],
  verified_on: '2031-03-01',
})

// 对照接收端实际收到的消息数，避免重复发送却只记了一次账。
async function deliveries(w: World) {
  const proc = w.hub?.proc
  if (!proc) throw new Error('中枢未启动')
  const tag = crypto.randomUUID()
  proc.write(`deliveries ${tag}\n`)
  const line = await proc.line('读取渠道收到的消息条数', (s) => s.startsWith(`deliveries ${tag} `))
  return Number(line.split(' ').at(-1))
}
const prepareWake = (w: World) =>
  addRole(w, 'watcher', [
    '--kind',
    'automated',
    '--workspace',
    WS,
    `--wake-url=${w.rx.url('watcher')}`,
    '--wake-no-auth',
  ])
describe('验收 7：平静的一天', () => {
  const worlds: World[] = []
  afterAll(async () => {
    for (const w of worlds) await w.close()
  }, 60_000)

  test('真正零问题的一天：D+1 日收件箱没有知识条目、推送 0、模型 0', async () => {
    const w = await kbWorld(at(-1, 10))
    worlds.push(w)
    await w.start({ notify: true })
    await prepareWake(w)
    const start = await w.seq()
    await runTo(w, at(1, 8, 31))
    const [repD] = await reportOf(w, localDate(at(-1, 0)))
    const [repD1] = await reportOf(w, localDate(at(0, 0)))
    await inboxIdle(w)
    expect([repD && knowledgeLine(repD), repD1 && knowledgeLine(repD1)]).toEqual([
      { counts: {}, keys: 0, new: 0, attention: false, reasons: [] },
      { counts: {}, keys: 0, new: 0, attention: false, reasons: [] },
    ])
    expect(await deliveries(w)).toBe(0)
    expect(disturbances(await w.events(start))).toEqual({ items: 0, pushed: 0 })
    expect(w.rx.count('watcher')).toBe(0)
    expect(await noModelCalls(w)).toBe(true)
    await w.stop()
  }, 120_000)

  test('只有旧问题的一天同样 0；D+1 日新加一条缺出处的资源，D+2 日的日报进收件箱一次、理由"知识库有新问题"、推送一次，D+3 日不再提醒；各计数器各有一次正向对照', async () => {
    const w = await kbWorld(at(-1, 10))
    worlds.push(w)
    putBrain(w, 'internal/broken.md', brokenNote)
    await commitBrain(w, '一条已知断链')
    await w.start({ notify: true })
    await prepareWake(w)
    const start = await w.seq()

    // D 日的日报：带知识一段，含一条已知断链；第一次有这一段，全部算已知，不提醒。
    await runTo(w, at(0, 8, 31))
    const [repD] = await reportOf(w, localDate(at(-1, 0)))
    expect(repD && knowledgeLine(repD)).toEqual({
      counts: { broken_link: 1 },
      keys: 1,
      new: 0,
      attention: false,
      reasons: [],
    })
    // D+1 日的日报：只有旧问题，同样 0。
    await runTo(w, at(1, 8, 31))
    const [repD1] = await reportOf(w, localDate(at(0, 0)))
    await inboxIdle(w)
    expect(repD1 && knowledgeLine(repD1)).toEqual({
      counts: { broken_link: 1 },
      keys: 1,
      new: 0,
      attention: false,
      reasons: [],
    })
    expect(await deliveries(w)).toBe(0)
    expect(disturbances(await w.events(start))).toEqual({ items: 0, pushed: 0 })
    expect(w.rx.count('watcher')).toBe(0)
    expect(await noModelCalls(w)).toBe(true)

    // 正向对照：D+1 日 10:00 本人手改提交一条缺出处的资源。
    await runTo(w, at(1, 10))
    putBrain(w, 'internal/site.md', noSource)
    await commitBrain(w, '缺出处的资源')
    const before = await w.seq()
    await runTo(w, at(2, 8, 31))
    const [repD2] = await reportOf(w, localDate(at(1, 0)))
    expect(repD2 && knowledgeLine(repD2)).toEqual({
      counts: { broken_link: 1, no_source: 1 },
      keys: 2,
      new: 1,
      attention: true,
      reasons: ['knowledge_new'],
    })
    const item = `rpt.${localDate(at(1, 0))}`
    await waitFor(
      '已推送 D+2 日的日报条目',
      async () =>
        (await w.events(before)).some(
          (e) => e.type === 'inbox.pushed' && e.payload?.op === 'send',
        ) || undefined,
    )
    const shown = await w.rd(['report', 'show', '--date', localDate(at(1, 0))], { json: false })
    expect([
      (await w.events(before))
        .filter((e) => e.type === 'inbox.item_created')
        .map((e) => e.payload?.item_id),
      disturbances(await w.events(before)),
      shown.out.includes('知识库有新问题'),
    ]).toEqual([[item], { items: 1, pushed: 1 }, true])

    // D+3 日：问题还在，但不再提醒。
    expect(await deliveries(w)).toBe(1)
    const afterAlert = await w.seq()
    await runTo(w, at(3, 8, 31))
    const [repD3] = await reportOf(w, localDate(at(2, 0)))
    await inboxIdle(w)
    expect([repD3 && knowledgeLine(repD3), disturbances(await w.events(afterAlert))]).toEqual([
      { counts: { broken_link: 1, no_source: 1 }, keys: 2, new: 0, attention: false, reasons: [] },
      { items: 0, pushed: 0 },
    ])
    expect(await deliveries(w)).toBe(1)
    // 整段没有模型调用；计数器的正向对照：两个假程序各一次，主管唤醒与派工各一次。
    expect(w.rx.count('watcher')).toBe(0)
    expect(await noModelCalls(w)).toBe(true)
    expect((await newTask(w, { goal: '叫醒对照', assignee: 'watcher' })).status).toBe(201)
    await waitFor('收到叫醒请求', () => (w.rx.count('watcher') === 1 ? true : undefined))
    await controlFakePrograms(w)
    await controlDispatchAndSupervisor(w)
    expect([await modelCounters(w), await noModelCalls(w)]).toEqual([
      { claude: 1, codex: 1, dispatch: 1, supervisor: 1 },
      false,
    ])
    expect(count(await w.events(start), (e) => e.type === 'report.daily')).toBe(4)
    await w.stop()
  }, 120_000)
})
