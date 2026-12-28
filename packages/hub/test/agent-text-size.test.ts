import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  CHAT_BEFORE_CHARS_MAX,
  flowReportToolInput,
  flowShowToolFields,
  operations,
  ROLE_CAPABILITY_TOOLS,
  ROLE_SESSION_TOOLS,
  roleSessionToolDescriptions,
  roleToolInput,
} from '@raindown/core'
import { ROLE_INSTRUCTIONS } from '@raindown/mcp'
import type { z } from 'zod'
import { toolInputSchema } from '../../mcp/src/server.ts'
import {
  measureTask,
  measureTools,
  SIZE_ROLES,
  type SizeRole,
  startSizeHub,
  writeSampleKnowledge,
} from './agent-text-fixtures.ts'
import { deliveryEnv, type Env, WS } from './delivery-fixtures.ts'
import { filledIn, flowHome, openFlowHub } from './flow-hub-fixtures.ts'
import { hubBrowser, sayTo } from './hub-browser.ts'
import { must } from './ledger-helpers.ts'
import { callMsg, type EntryHub } from './mcp-entry-fixtures.ts'
import { cleanRoots, roleSecret } from './roles-fixtures.ts'

/**
 * bot 要读的字数上限（role-session "bot 要读的东西有上限"）。bot 按字数花钱，工具清单每个会话都读一遍。
 * `TOOL_SIZES`、`STEP_SIZES` 是压短之后的实测值，合计超过它们加 5% 的余量就失败，并指出是哪一项涨了多少。
 */
const MARGIN = 1.05

/** 每个工具在清单里占的字符数。 */
const TOOL_SIZES: Record<string, number> = {
  task_list: 426,
  task_claim: 289,
  task_show: 431,
  raindown_report: 1650,
  kb_search: 505,
  kb_get: 244,
  task_create: 1078,
  task_propose: 953,
  data_put: 807,
  data_query: 484,
  kb_propose: 1130,
  kb_research: 537,
}
/** 清单响应在工具之外占的字符数（外壳；工具之间的逗号另按个数加）。外层多了字段或同名工具重复都算在这里。 */
const LIST_SHELL = 46
/** 启用了平台签收、又要本人签收时，回执里多出来的题面（add-platform-signoff D3）；没启用时一个字不多。 */
const ASK_OWNER_SIZE = 165
/** 走一张普通任务，每一步请求加返回的字符数。 */
const STEP_SIZES: Record<string, number> = {
  领: 1393,
  交: 692,
}
/** 同一张任务，知识库里有三十条笔记时领取的字符数：目录一节只多在这一步。 */
const CLAIM_WITH_KNOWLEDGE = 2327

/**
 * 不能超过的总数（role-session "bot 要读的东西有上限"）：六个基本工具的清单、总入口的清单、走完一张普通任务、
 * 知识库里有三十条笔记时走完一张。先删话，不提这几个数。
 */
const HARD_MAX = { list: 3600, entry: 5000, task: 2150, taskWithKnowledge: 3100 }

/** 问答各 20 字的一轮对话（add-conversation D16），每一步请求加返回的字符数；`前文` 是放满时领取多出来的。 */
const CHAT_SIZES: Record<string, number> = { 领: 287, 回: 317, 前文: 1606 }
/** 一轮对话不能超过的总数：没有前文、前文放满。先删话，不提这两个数。 */
const CHAT_MAX = { plain: 650, full: 2300 }

const HOW =
  '先删说明里从名字和结构就看得出的话；参数说明写在操作定义的 roleParams，工具说明写在 ROLE_SESSION_SUMMARIES 或 CAPABILITY_TOOLS，长内容改成要用时再带参数取。' +
  '确实要加的，运行 bun packages/hub/test/agent-text-fixtures.ts 看新的数，改这里的实测值并在提交说明里写理由。'

/** 超过上限时的说明：合计多少、上限多少、每一项涨了多少；没超返回 null。 */
function overBudget(
  what: string,
  actual: Record<string, number>,
  recorded: Record<string, number>,
): string | null {
  const names = Object.keys(actual)
  const sum = (sizes: Record<string, number>) => names.reduce((n, k) => n + (sizes[k] ?? 0), 0)
  const limit = Math.floor(sum(recorded) * MARGIN)
  if (sum(actual) <= limit) return null
  const grown = names
    .map((k) => ({ k, more: (actual[k] ?? 0) - (recorded[k] ?? 0) }))
    .filter((g) => g.more > 0)
    .sort((a, b) => b.more - a.more)
    .map(({ k, more }) => `${k} 多了 ${more}（${recorded[k] ?? 0} → ${actual[k]}）`)
  return `${what}有 ${sum(actual)} 个字符，超过上限 ${limit}：${grown.join('、')}。${HOW}`
}

/** 一份清单有没有问题：没登记的工具，或完整响应超过上限。工具之外的部分单列一项。 */
function listProblem(
  role: string,
  total: number,
  tools: readonly { name: string; total: number }[],
): string | null {
  const missing = tools.filter((t) => !Object.hasOwn(TOOL_SIZES, t.name))
  if (missing.length > 0)
    return `新工具没有登记字数：${missing.map((t) => `${t.name}（${t.total}）`).join('、')}。请在 packages/hub/test/agent-text-size.test.ts 的 TOOL_SIZES 里各加一行。`
  const sizes = Object.fromEntries(tools.map((t) => [t.name, t.total]))
  const listed = Object.values(sizes).reduce((n, size) => n + size, 0)
  return overBudget(
    `${role} 的工具清单`,
    { ...sizes, 工具之外: total - listed },
    { ...TOOL_SIZES, 工具之外: LIST_SHELL + tools.length - 1 },
  )
}

const roots: string[] = []
let h: EntryHub
beforeAll(async () => {
  h = await startSizeHub(roots)
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

for (const role of Object.keys(SIZE_ROLES) as SizeRole[]) {
  test(`${role} 的工具清单不超过上限`, async () => {
    const { total, tools } = await measureTools(h, role)
    const problem = listProblem(role, total, tools)
    if (problem !== null) throw new Error(problem)
    if (role === 'bot-min') expect(total).toBeLessThanOrEqual(HARD_MAX.list)
    if (role === 'bot-entry') expect(total).toBeLessThanOrEqual(HARD_MAX.entry)
  })
}

/**
 * 工作流的几项参数由 add-flows 第 6 块加进清单，这里先把它们拼上量（add-conversation D16、add-flows D9）：
 * 现在的清单再写长一点，那边就放不下了。加的只有名字，没有说明。
 */
const FLOW_PARAMS: Record<string, z.ZodRawShape> = {
  raindown_report: { model: flowReportToolInput.shape.model },
  task_show: flowShowToolFields,
}

test('给工作流的参数留着位置：拼上以后仍不超过上限；不拼时和真的清单一样长', async () => {
  const measure = (can: string[], more: Record<string, z.ZodRawShape>) =>
    LIST_SHELL -
    2 +
    JSON.stringify(
      roleSessionToolDescriptions(
        operations.filter((op) => !op.userOnly),
        can,
      ).map(({ op, name, description }) => {
        const names = Object.fromEntries(Object.keys(more[name] ?? {}).map((key) => [key, '']))
        const input = roleToolInput(op).extend(more[name] ?? {})
        return {
          name,
          description,
          inputSchema: toolInputSchema({ input }, { ...op.roleParams, ...names }),
        }
      }),
    ).length
  expect(measure([], {})).toBe((await measureTools(h, 'bot-min')).total)
  const [list, entry] = [measure([], FLOW_PARAMS), measure(['task_create'], FLOW_PARAMS)]
  if (list > HARD_MAX.list || entry > HARD_MAX.entry)
    throw new Error(
      `加上工作流的参数，清单有 ${list} 个字符（上限 ${HARD_MAX.list}），总入口有 ${entry} 个（上限 ${HARD_MAX.entry}）。${HOW}`,
    )
})

/** 服务说明的上限（add-bot-connect D18）：每次连上都读一遍，只放一句怎么用。 */
const INSTRUCTIONS_MAX = 200

test('服务说明不超过上限，提到的工具人人都有', () => {
  expect(ROLE_INSTRUCTIONS.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX)
  const named = ROLE_INSTRUCTIONS.match(/[a-z]+(?:_[a-z]+)+/g) ?? []
  expect(named).toEqual(['task_claim', 'raindown_report'])
  for (const name of named) expect(ROLE_SESSION_TOOLS as readonly string[]).toContain(name)
})

test('每个角色工具都记了实测值', () => {
  expect(Object.keys(TOOL_SIZES).sort()).toEqual(
    [...ROLE_SESSION_TOOLS, ...Object.values(ROLE_CAPABILITY_TOOLS)].sort(),
  )
})

test('走完一张普通任务不超过上限，领取的返回就够交结果', async () => {
  const task = await measureTask(h, 'bot-min')
  const problem = overBudget(
    '走完一张普通任务',
    Object.fromEntries(task.steps.map((s) => [s.step, s.request + s.response])),
    STEP_SIZES,
  )
  if (problem !== null) throw new Error(problem)
  expect(task.total).toBeLessThanOrEqual(HARD_MAX.task)
  expect(Object.keys(STEP_SIZES)).toEqual(task.steps.map((s) => s.step))
  expect(task.brief.more).toContain('不用再读')
  expect(task.brief.deliverable.fields[0]).toMatchObject({ name: 'output', required: true })
  expect(task.brief).not.toHaveProperty('claim')
  // 默认约定自己的说明也在里面，所以不用为它再读合同。
  expect(task.brief.deliverable.description).toBe('适合大多数一次性的工作，交的时候说清产出在哪。')
}, 30_000)

test('知识库里有东西：只有领取多一节目录，不超过上限，仍说不用再读', async () => {
  const more: string[] = []
  const full = await startSizeHub(more, writeSampleKnowledge)
  try {
    const task = await measureTask(full, 'bot-min')
    const problem = overBudget(
      '有目录的普通任务',
      Object.fromEntries(task.steps.map((s) => [s.step, s.request + s.response])),
      { ...STEP_SIZES, 领: CLAIM_WITH_KNOWLEDGE },
    )
    if (problem !== null) throw new Error(problem)
    expect(task.total).toBeLessThanOrEqual(HARD_MAX.taskWithKnowledge)
    expect(task.brief.knowledge.omitted).toBeGreaterThan(0)
    expect(task.brief.more).toContain('不用再读')
  } finally {
    await full.hub.stop()
    cleanRoots(more)
  }
}, 60_000)

/** 走一轮问答：使用者在真的中枢里说一句，bot 经真的网络入口取走、回一句。`rounds` 是前面已经来回了几轮。 */
async function measureChat(rounds: number) {
  const cred = SIZE_ROLES['bot-min'].cred
  const web = await hubBrowser(h.hub.url, h.userToken)
  let chat_id: string | undefined
  const ask = async (text: string) => {
    const to = { workspace: 'ws/demo', to: 'bot-min', text }
    chat_id = await sayTo(web, { ...to, ...(chat_id === undefined ? {} : { chat_id }) })
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const msg = callMsg(name, args)
    const res = await h.rpc(msg, { token: roleSecret(cred) })
    const { result } = res.json()
    if (result?.isError !== undefined) throw new Error(res.text)
    const { data } = JSON.parse(result.content[0].text)
    return { size: JSON.stringify(msg.params).length + res.text.length, data }
  }
  const walk = async (summary: string) => {
    const pack = await call('task_claim', {})
    const { id, claim_id, before } = pack.data
    const said = { id, claim_id, status: 'reply', summary, idempotency_key: 'reply-1' }
    const done = await call('raindown_report', said)
    return { 领: pack.size, 回: done.size, before: before as unknown[] | undefined }
  }
  for (let i = 0; i < rounds; i++) {
    await ask('问'.repeat(CHAT_BEFORE_CHARS_MAX / 6))
    await walk('答'.repeat(CHAT_BEFORE_CHARS_MAX / 6))
  }
  const twenty = '上周卖得最好的三样东西各卖了多少件呢？'.padEnd(20, '。')
  await ask(twenty)
  return await walk(twenty)
}

test('一轮问答不超过上限；前文放满也不超过', async () => {
  const plain = await measureChat(0)
  const full = await measureChat(3)
  expect(plain.before ?? []).toEqual([])
  expect(full.before).toHaveLength(6)
  const problem = overBudget(
    '一轮问答',
    { 领: plain.领, 回: plain.回, 前文: full.领 - plain.领 },
    CHAT_SIZES,
  )
  if (problem !== null) throw new Error(problem)
  expect(plain.领 + plain.回).toBeLessThanOrEqual(CHAT_MAX.plain)
  expect(full.领 + full.回).toBeLessThanOrEqual(CHAT_MAX.full)
}, 60_000)

test('平台签收的题面不超过上限；没启用的回执、任务说明一个字不多', async () => {
  const goal =
    '把上周的用户反馈整理成一页摘要：按问题归类，每类写出现次数和一条原话，最后列出最该先改的三件事。'
  const walk = async (platformSignOff?: () => boolean) => {
    const e: Env = await deliveryEnv({
      roles: true,
      service: {
        newTaskId: () => 't-20261220-0001',
        newSubmissionId: () => 's-0000000000000001',
        newClaimId: () => 'c-0000000000000001',
        ...(platformSignOff ? { platformSignOff } : {}),
      },
    })
    try {
      const task = await e.create({ goal, workspace: WS, assignee: 'bot' })
      const claimed = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})
      const sent = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/report`, {
        claim_id: claimed.body.data.claim.claim_id,
        status: 'ready',
        summary: '写好了',
        fields: { output: '见共享文档第三节' },
      })
      return { brief: claimed.text.length, receipt: sent.text.length }
    } finally {
      e.cleanup()
    }
  }
  const [plain, off, on] = [await walk(), await walk(() => false), await walk(() => true)]
  expect(off).toEqual(plain)
  expect(on.brief).toBe(plain.brief)
  const problem = overBudget(
    '平台签收的题面',
    { 题面: on.receipt - plain.receipt },
    { 题面: ASK_OWNER_SIZE },
  )
  if (problem !== null) throw new Error(problem)
}, 30_000)

test('超了的报错写明哪个工具涨了多少、该怎么办', () => {
  const grown = {
    task_list: (TOOL_SIZES.task_list ?? 0) + 100,
    task_claim: TOOL_SIZES.task_claim ?? 0,
  }
  const message = overBudget('某个角色的工具清单', grown, TOOL_SIZES)
  expect(message).toContain('task_list 多了 100')
  expect(message).not.toContain('task_claim')
  expect(message).toContain('roleParams')
})

test('外层变长、同名工具重复、新工具没登记都拦得住', () => {
  const tools = Object.entries(TOOL_SIZES)
    .slice(0, 6)
    .map(([name, total]) => ({ name, total }))
  const total = tools.reduce((n, t) => n + t.total, 0) + LIST_SHELL + tools.length - 1
  expect(listProblem('某个角色', total, tools)).toBeNull()
  expect(listProblem('某个角色', total + 500, tools)).toContain('工具之外 多了 500')
  const twice = tools[3] as { name: string; total: number }
  expect(listProblem('某个角色', total + twice.total, [...tools, twice])).toContain('工具之外 多了')
  expect(listProblem('某个角色', total, [...tools, { name: 'new_tool', total: 9 }])).toContain(
    'new_tool（9）。请在 packages/hub/test/agent-text-size.test.ts 的 TOOL_SIZES',
  )
})

/**
 * 工作流的一步（add-flows D9）：领取比同样的普通任务多出的字符，除去使用者的话、摘要、字段内容和缺席原因。
 * 用八份、最长的角色和步骤标识、带退回意见和自己的上一版来量，角色带自己的凭据来领；工具那一层由第 6 块打开，
 * 所以连同它的转义一起算。
 */
const FLOW_STEP_MAX = 600

test('工作流的一步：说明里的结构不超过上限，普通任务一个字不多', async () => {
  const long = (n: number) => `demo-${n}-${'w'.repeat(24)}`.slice(0, 24)
  const writers = Array.from({ length: 8 }, (_, i) => long(i + 1))
  const [lead, reviewer] = [long(9), long(10)]
  const people = Object.fromEntries(
    [...writers, lead, reviewer].map((id, i) => [id, { name: `示例${i}`, model: `model-${i}` }]),
  )
  const ws = 'ws/demo-app'
  const f = await openFlowHub(await flowHome([ws], people))
  try {
    const [draft, merge, review] = ['draft', 'merge', 'review'].map((s) => s.padEnd(20, 'x'))
    const def = filledIn(
      'three-drafts',
      { writer: writers, lead: [lead], reviewer: [reviewer] },
      { limits: { hours: 24, parallel: 8 } },
    )
    const rename = (text: string) =>
      text
        .replaceAll('"draft"', `"${draft}"`)
        .replaceAll('"merge"', `"${merge}"`)
        .replaceAll('"review"', `"${review}"`)
        .replaceAll('"merge.plan"', `"${merge}.plan"`)
    const run = await f.start(ws, JSON.parse(rename(JSON.stringify(def))))
    const [m, r] = [merge as string, review as string]
    for (const n of writers.keys()) await f.submit(run, draft as string, n + 1)
    await f.submit(run, m)
    await f.submit(run, r, 1, { verdict: 'fix' })
    const got = await f.claimTask(lead, f.taskOf(run, m))
    const { brief } = got.body.data
    const { flow } = brief
    expect(flow.from).toHaveLength(8)
    // 每行前两段是谁和编号，后面的都是内容。
    const bare = (line: string) => line.split(' ').slice(0, 2).join(' ')
    const structure = { ...flow, owner: '', from: flow.from.map(bare), back: bare(flow.back) }
    const size = JSON.stringify(JSON.stringify({ flow: structure })).length - 2
    if (size > FLOW_STEP_MAX)
      throw new Error(`工作流一步的说明结构有 ${size} 个字符，超过上限 ${FLOW_STEP_MAX}`)
    expect(size).toBeGreaterThan(500)
    // 说明不超过整包上限，同一个中枢里的普通任务没有这一段。
    expect(Buffer.byteLength(JSON.stringify(brief))).toBeLessThanOrEqual(8192)
    const plain = await f.user('POST', '/v1/delivery-tasks', {
      workspace: ws,
      goal: '整理反馈',
      assignee: lead,
    })
    const ordinary = await f.claimTask(lead, plain.body.data.task.id)
    expect(ordinary.body.data.brief).not.toHaveProperty('flow')
  } finally {
    await f.drop()
  }
}, 30_000)
