import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { raindownPaths } from '../packages/core/src/index.ts'
import { internalHeaderOf } from '../packages/core/test/helpers.ts'
import { flowHome, type Person } from '../packages/hub/test/flow-hub-fixtures.ts'
import { type FlowLive, flowLive, SHEET } from '../packages/hub/test/flow-live.ts'
import { setPosts } from '../packages/hub/test/flow-page-fixtures.ts'
import { commitPrincipals } from '../packages/hub/test/roles-fixtures.ts'
import {
  BUN,
  CLI_MAIN,
  CLOCK_START,
  createSandbox,
  HUB_LAUNCHER,
  type Json,
  type Proc,
  type Sandbox,
} from './bot-access-e2e-fixtures.ts'
import { freePort } from './free-port.ts'
import { docOf, NORM, normDoc } from './knowledge-e2e-fixtures.ts'

/**
 * 做法页带动的一次运行，走完（add-playbook-flows 1.9）：真的中枢进程，本人只用命令行，四个 bot 只用网络工具。
 * 用的是文档里那页样例：两个人各写一份、合一稿、复核退回一次再过；走到一半把做法页、规范、必读页各改一次，
 * 后面的人看到的仍是开始时那一版。
 */

const WS = 'ws/demo-app'
const PAGE = 'feature-plan'
const PEOPLE: Record<string, Person> = {
  aa: { name: '示例甲', model: 'model-a' },
  bb: { name: '示例乙', model: 'model-b' },
  cc: { name: '示例丙', model: 'model-c' },
  dd: { name: '示例丁', model: 'model-d' },
}
const SAMPLE = readFileSync(
  new URL('../packages/core/test/fixtures/playbook-plan.md', import.meta.url),
  'utf8',
)
const page = (title: string, body: string) =>
  docOf(internalHeaderOf('project', { title, summary: title, workspace: 'ws/global' }), `${body}\n`)

let sb: Sandbox
let hub: Proc
let home = ''
let f: FlowLive
let files = 0
const fileOf = (text: string) => {
  const path = join(sb.root, `f-${files++}`)
  writeFileSync(path, text)
  return path
}
/** 本人跑一条命令，返回 `--json` 里的内容。 */
async function rd(...args: string[]): Promise<Json> {
  const r = await sb.run([BUN, CLI_MAIN, ...args, '--json'], sb.env({ RAINDOWN_HOME: home }))
  if (r.code !== 0) throw new Error(`${args.join(' ')}：${r.stdout}${r.stderr}`)
  return JSON.parse(r.stdout).data
}
const write = (id: string, text: string) => rd('kb', 'write', id, '--file', fileOf(text))

/** 领下一件，带上说明里那几页的编号版本和读到的全文。 */
async function claim(role: string) {
  const at = await f.claim(role)
  const pages = at.brief.playbook.slice(1) as string[]
  const read = await Promise.all(
    pages.map((l) => f.tool(role, 'kb_get', { id: l.split(' ')[0], task: at.id })),
  )
  return { ...at, pages, text: JSON.stringify(read.map(f.good)) }
}

beforeAll(async () => {
  sb = createSandbox()
  const made = await flowHome([WS], PEOPLE, [])
  home = join(sb.root, 'data')
  renameSync(dirname(made.home), home)
  home = join(home, 'home')
  commitPrincipals(home)
  const port = await freePort()
  writeFileSync(join(home, 'config', 'hub.yaml'), `port: ${port}\n`)
  setPosts(home, WS, { writer: ['aa', 'bb'], lead: ['cc'], reviewer: ['dd'] })
  hub = sb.spawn(
    'hub',
    [BUN, HUB_LAUNCHER],
    sb.env({ RAINDOWN_HOME: home, RAINDOWN_E2E_CLOCK_START: String(CLOCK_START) }),
  )
  await hub.line('中枢就绪', (l) => l.startsWith('ready '))
  const userToken = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
  f = await flowLive({ url: `http://127.0.0.1:${port}`, home, userToken, people: PEOPLE })
}, 60_000)
afterAll(async () => {
  await sb?.close()
}, 30_000)

test('两个写、一个合、一个复核，退回一次再过；途中改了做法页、规范、必读页，仍按开始时那一版', async () => {
  await write('internal/product-scope', page('产品范围', '第一版的范围'))
  await write('internal/review-points', page('复核要点', '第一版的要点'))
  await write(NORM, normDoc(1, '第一版的规范'))
  await write(`skills/${PAGE}`, SAMPLE)

  const start = (ask: string) => rd('task', 'new', ask, '--workspace', WS, '--playbook', PAGE)
  const { run_id, created } = await start('给示例产品的导出功能出一份方案')
  expect(created).toBe(true)
  expect(run_id).toMatch(/^r-[0-9a-f]{16}$/)

  const [aa, bb] = [await claim('aa'), await claim('bb')]
  expect(aa.text).toContain('第一版的范围')
  expect((await f.tool('bb', 'task_show', { id: aa.id })).body.ok).toBe(false)

  await write('internal/product-scope', page('产品范围', '第二版的范围'))
  await write('internal/review-points', page('复核要点', '第二版的要点'))
  await write(NORM, normDoc(2, '第二版的规范'))
  await write(`skills/${PAGE}`, SAMPLE.replace('把几份合成一稿', '改过：把几份合成一稿'))

  await f.submit(aa, '甲写好了', { plan: '# 甲的方案\n\n先做导出按钮。' })
  await f.submit(bb, '乙写好了', { plan: '# 乙的方案\n\n先做定时导出。' })
  const first = await claim('cc')
  expect(first.brief.goal).toStartWith('把几份合成一稿')
  expect(first.pages).toEqual(aa.pages)
  expect(first.text).not.toContain('第二版')
  await f.submit(first, '合好了', { plan: '# 合稿第一轮', choices: '取了甲的' })

  const check = await claim('dd')
  expect(check.text).toContain('第一版的要点')
  expect(check.text).not.toContain('第二版')
  await f.submit(check, '有一处', { verdict: '要改', must: '没写费用' })

  const again = await claim('cc')
  expect(again.id).toBe(first.id)
  expect(again.brief.flow).toMatchObject({ round: 2, back: expect.stringContaining('没写费用') })
  const mine = again.brief.flow.mine.match(SHEET)?.[0] as string
  expect((await f.readDoc(again, mine)).text).toContain('合稿第一轮')
  await f.submit(again, '改好了', { plan: '# 合稿第二轮\n\n费用一百元。', choices: '补了费用' })
  const second = await claim('dd')
  const sheet = second.brief.flow.from[0].match(SHEET)?.[0] as string
  expect((await f.readDoc(second, sheet)).text).toContain('合稿第二轮')
  await f.submit(second, '可以了', { verdict: '通过' })

  // 从头到尾没有要本人点的；知识库里改的都还在，再开一次就照新的。
  expect(JSON.stringify(await rd('inbox', 'list'))).not.toContain(run_id)
  for (const at of [aa, bb, first, check])
    expect((await rd('task', 'show', at.id)).task.status).toBe('done')
  await start('再出一份')
  const next = await claim('aa')
  expect(next.text).toContain('第二版的范围')
  expect(next.pages).not.toEqual(aa.pages)
}, 120_000)
