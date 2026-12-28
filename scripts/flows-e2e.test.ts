import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import { flowHome } from '../packages/hub/test/flow-hub-fixtures.ts'
import { type FlowLive, flowLive, LIVE_PEOPLE, SHEET } from '../packages/hub/test/flow-live.ts'
import { commitPrincipals } from '../packages/hub/test/roles-fixtures.ts'
import {
  BUN,
  CLOCK_START,
  createSandbox,
  HUB_LAUNCHER,
  type Proc,
  REPO,
  type Receiver,
  type Sandbox,
  startReceiver,
  waitFor,
} from './bot-access-e2e-fixtures.ts'
import { freePort } from './free-port.ts'

/**
 * 工作流不开模型的端到端（add-flows 6.2）：真的中枢进程，使用者只点网页，五个 bot 只经网络入口领活、读、交，
 * 通知发到本机接收端、真的收到。一条走到底：加模板 → 开跑 → 三份 → 缺一份 → 合 → 退回两次 → 换人 → 我来看 → 完成，
 * 中途重启一次。第二次运行走时限：到点停下，延长以后接着做。
 */

const WS = 'ws/demo-app'
const HOUR = 3_600_000

let sb: Sandbox
let rx: Receiver
let hub: Proc
let port = 0
let home = ''
let token = ''
let f: FlowLive
let now = CLOCK_START

async function startHub() {
  hub = sb.spawn(
    'hub',
    [BUN, HUB_LAUNCHER],
    sb.env({ RAINDOWN_HOME: home, RAINDOWN_E2E_CLOCK_START: String(now) }),
  )
  await hub.line('中枢就绪', (l) => l.startsWith('ready '))
  token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  f = await flowLive({ url: `http://127.0.0.1:${port}`, userToken: token, people: LIVE_PEOPLE })
}
let tags = 0
async function advance(ms: number) {
  const tag = `t${++tags}`
  hub.write(`advance ${ms} ${tag}\n`)
  await hub.line('时间往前走', (l) => l === `advanced ${tag}`, 60_000)
  now += ms
}
/** 等到每个 bot 各收到这么多次通知。 */
const notified = async (want: Record<string, number>) => {
  const count = () => Object.fromEntries(Object.keys(want).map((id) => [id, rx.count(id)]))
  const same = () => JSON.stringify(count()) === JSON.stringify(want)
  await waitFor('通知送到', () => (same() ? true : undefined)).catch(() => {})
  expect(count()).toEqual(want)
}

beforeAll(async () => {
  sb = createSandbox()
  rx = startReceiver((key) => key)
  for (const id of Object.keys(LIVE_PEOPLE)) rx.respond(id, 200)
  port = await freePort()
  const people = Object.fromEntries(
    Object.entries(LIVE_PEOPLE).map(([id, p]) => [id, { ...p, wake: { url: rx.url(id) } }]),
  )
  const made = await flowHome([WS], people)
  // 挪进沙盒，测试进程没了也会一起清掉。
  home = join(sb.root, 'data')
  renameSync(dirname(made.home), home)
  home = join(home, 'home')
  commitPrincipals(home)
  writeFileSync(join(home, 'config', 'hub.yaml'), `port: ${port}\n`)
  await startHub()
}, 60_000)
afterAll(async () => {
  rx?.stop()
  await sb?.close()
}, 30_000)

const plan = (who: string, round = 1) =>
  `# ${who}第 ${round} 版\n\n${'写清楚要做什么、为什么。'.repeat(600)}\n\n${who}第 ${round} 版写完了`
const REVIEWS = { fix: { verdict: 'fix', must: '第二节的数字没有出处' }, ok: { verdict: 'ok' } }

let flow = ''

test('加模板 → 开跑 → 三份 → 缺一份 → 合 → 退回两次 → 换人 → 我来看 → 完成；中途重启一次', async () => {
  flow = await f.addFlow(
    WS,
    'three-drafts',
    {
      'who.writer.1': 'aa',
      'who.writer.2': 'bb',
      'who.writer.3': 'dd',
      'who.lead.1': 'demo-bot',
      'who.reviewer.1': 'bb',
    },
    { dd: 'model-d2' },
  )
  const ASK = '给首页写三种改版的思路，各说清楚代价'
  const run = await f.start(flow, ASK)
  await notified({ aa: 1, bb: 1, dd: 1, 'demo-bot': 0, ee: 0, cc: 0, 'entry-bot': 0 })

  const [aa, bb, dd] = [await f.claim('aa'), await f.claim('bb'), await f.claim('dd')]
  for (const it of [aa, bb, dd]) expect(it.brief.flow.owner).toBe(ASK)
  await f.submit(aa, '甲的摘要', { plan: plan('aa'), unsure: '费用没核实' })
  await f.submit(bb, '乙的摘要', { plan: plan('bb'), unsure: '工期没核实' })
  await notified({ aa: 1, bb: 1, dd: 1, 'demo-bot': 0 })
  // 第三份没交成：两份就够，写明缺谁，接着合。
  await f.report(dd, { status: 'failed', summary: '额度用完了', reason: '额度用完了' })
  await notified({ aa: 1, bb: 1, dd: 1, 'demo-bot': 1 })
  expect((await f.runPage(run)).text).toContain('额度用完了')

  const merge = await f.claim('demo-bot')
  const { from, missing } = merge.brief.flow as { from: string[]; missing: string[] }
  expect(from.map((l) => l.split(' ')[0])).toEqual(['aa', 'bb'])
  expect(missing).toEqual(['dd 报失败：额度用完了'])
  for (const line of from) {
    const [who, sheet] = line.split(' ') as [string, string]
    expect((await f.readDoc(merge, sheet)).text).toContain(plan(who))
  }
  await f.submit(merge, '合好了', {
    plan: plan('demo-bot'),
    choices: '取了甲的结构\n舍了乙的第三节',
  })
  await notified({ bb: 2, 'demo-bot': 1 })
  await f.submit(await f.claim('bb'), '有一处必须改', REVIEWS.fix)
  await notified({ bb: 2, 'demo-bot': 2 })

  // 第二稿做到一半，中枢重启：领取还在，通知不重发，看得到退回的意见和自己的上一版。
  const second = await f.claim('demo-bot')
  expect(second.brief.flow.back).toContain('第二节的数字没有出处')
  expect(await hub.stop()).toBe(0)
  await startHub()
  const again = f.good(await f.tool('demo-bot', 'task_show', { id: second.id }))
  expect(again.flow).toEqual(second.brief.flow)
  const own = (second.brief.flow.mine as string).match(SHEET)?.[0] as string
  expect((await f.readDoc(second, own)).text).toContain(plan('demo-bot'))
  await f.submit(second, '改好了', { plan: plan('demo-bot', 2), choices: '补了出处' })
  await notified({ aa: 1, bb: 3, dd: 1, 'demo-bot': 2 })
  await f.submit(await f.claim('bb'), '还有一处', REVIEWS.fix)
  await notified({ bb: 3, 'demo-bot': 3 })

  // 第三稿领走以后换人：换上的收到通知，换掉的再交不收。
  const third = await f.claim('demo-bot')
  await f.decide(run, 'swap', { step: 'merge', seat: 1 }, { to: 'ee', stopped_claim: third.claim })
  await notified({ 'demo-bot': 3, ee: 1 })
  const late = await f.report(third, { status: 'failed', summary: '不成', reason: '不成' })
  expect(late.body.error.code).toBe('not_found')
  await f.submit(await f.claim('ee'), '重新合好了', { plan: plan('ee', 3), choices: '都补了' })
  await notified({ bb: 4 })
  await f.submit(await f.claim('bb'), '没有必须改的', REVIEWS.ok)

  // 轮到使用者：收件箱里有一条，页面上读得到这一稿，点“可以”才算完成。
  const box = await waitFor('轮到使用者的提醒', async () => {
    const r = await f.user('GET', '/v1/inbox')
    return r.text.includes(run) ? r : undefined
  })
  expect(box.status).toBe(200)
  expect((await f.runPage(run)).text).toContain('ee第 3 版写完了')
  await f.decide(run, 'seen', { step: 'read' })
  const end = await f.runPage(run)
  expect(end.html).not.toContain('data-decide=')
  // 全程每个通知都是约定的样子，每一轮恰好一次。
  await notified({ aa: 1, bb: 4, dd: 1, 'demo-bot': 3, ee: 1, cc: 0, 'entry-bot': 0 })
  for (const id of Object.keys(LIVE_PEOPLE))
    expect(rx.arrivals(id).every((a) => a.formatOk && a.status === 200)).toBe(true)
}, 120_000)

test('到了时限：停下等使用者定，收件箱里有一条；延长以后接着做', async () => {
  // 时限改成一小时，不用真的走一天：直接改项目里的那个文件，下一次开跑就照新的。
  const file = join(home, 'config', 'flows', 'demo-app', 'three-drafts.yaml')
  const text = readFileSync(file, 'utf8')
  expect(text).toContain('hours: 24')
  writeFileSync(file, text.replace('hours: 24', 'hours: 1'))
  const run = await f.start(flow, '给搜索页写三种改版的思路')
  const held = [await f.claim('aa'), await f.claim('bb'), await f.claim('dd')]
  await advance(HOUR + 60_000)
  const stopped = await f.runPage(run)
  expect(stopped.html).toContain('data-pause="deadline"')
  await waitFor('停下的提醒', async () =>
    (await f.user('GET', '/v1/inbox')).text.includes(run) ? true : undefined,
  )
  for (const it of held)
    await f.submit(
      it,
      `${it.role} 的摘要`,
      { plan: plan(it.role), unsure: '没有' },
      it.role === 'dd' ? 'model-d2' : undefined,
    )
  expect(rx.count('demo-bot')).toBe(3)
  await f.decide(run, 'more_time', {}, { hours: '2' })
  await notified({ 'demo-bot': 4 })
  expect((await f.claim('demo-bot')).brief.flow.from).toHaveLength(3)
  await f.decide(run, 'stop')
}, 120_000)

const PLATFORMS = /claude|codex|gemini|openai|chatgpt|openclaw|hermes|cursor|grok|anthropic/i
const PROCESS = /child_process|\bspawn|\bexecFile|\bexecSync|Bun\.\$|Worker\(/

test('工作流的代码和模板里没有平台的名字，也不启动进程', () => {
  const files = ['packages/core/src/flows', 'packages/hub/src/flows'].flatMap((dir) =>
    readdirSync(join(REPO, dir), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name)),
  )
  files.push(
    ...[
      'core/src/ledger/flow-events.ts',
      'hub/src/ledger/flow.ts',
      'hub/src/ledger/flow-checks.ts',
      'hub/src/wake/flow-turns.ts',
      'hub/src/ui/flow-routes.tsx',
      'hub/src/ui/flow-form.ts',
      'hub/src/ui/flow-form-views.tsx',
      'hub/src/ui/flow-words.ts',
      'hub/src/ui/run-views.tsx',
    ].map((p) => join(REPO, 'packages', p)),
  )
  expect(files.filter((p) => p.endsWith('.yaml'))).toHaveLength(2)
  const found = files.flatMap((p) => {
    const text = readFileSync(p, 'utf8')
    return [PLATFORMS, PROCESS].flatMap((re) => {
      const hit = re.exec(text)?.[0]
      return hit === undefined ? [] : [`${p.slice(REPO.length + 1)} 提到了 ${hit}`]
    })
  })
  if (found.length > 0)
    throw new Error(
      `${found.join('；')}。工作流只按角色和模型的名字办事，不认平台，也不替谁启动程序；平台相关的放进接入那一层`,
    )
})
