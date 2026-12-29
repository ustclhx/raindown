import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  INTERNAL_TYPES,
  ROLE_CAPABILITY_TOOLS,
  ROLE_LIST_LIMIT_MAX,
  ROLE_SESSION_TOOLS,
  raindownPaths,
} from '@raindown/core'
import { stringify } from 'yaml'
import { internalHeaderOf, normHeaderOf, skillHeaderOf } from '../../core/test/helpers.ts'
import { type FlowLive, flowLive, SHEET } from './flow-live.ts'
import { makeAndCheck, setItem } from './flow-page-fixtures.ts'
import { type HubBrowser, hubBrowser, sayTo, setEntryOn } from './hub-browser.ts'
import {
  AA,
  BB,
  callMsg,
  type EntryHub,
  type RpcDoc,
  roleSecret,
  startEntryHub,
  toolDoc,
} from './mcp-entry-fixtures.ts'
import { cleanRoots, commitPrincipals, roleRecord } from './roles-fixtures.ts'

/**
 * 角色工具清单与中枢一致（fix-agent-setup；role-session "清单里的参数都能用"）：清单里每个工具的每个参数、
 * 每个可选值，都要在这里有一次被真实中枢接受的调用。以后加了参数，要么在 `CALLS` 里补一次能成功的调用，
 * 要么（中枢不收）在那个操作的 `roleInput` 里去掉它。
 */

const WS = 'ws/demo'
const roots: string[] = []
let h: EntryHub
let web: HubBrowser

/** 能力要分在两个角色上：能读外部内容的角色才能写外部调研，但它不能开建任务。 */
const EXTERNAL_CAN = ['kb_research']
const PLAIN_CAN = Object.keys(ROLE_CAPABILITY_TOOLS).filter((c) => !EXTERNAL_CAN.includes(c))
/** `cc` 接总入口派的活，也和 `dd` 一起走工作流：能派活的、能读外部内容的都不能核别人的稿子。 */
const ROLES = { aa: AA, bb: BB, cc: 4, dd: 5 } as const
type RoleId = keyof typeof ROLES

beforeAll(async () => {
  const fr = roleRecord(BB, 'bb', 'automated', { reads_external: true })
  h = await startEntryHub(roots, {
    principals: {
      aa: {
        name: '普通',
        kind: 'automated',
        workspaces: [WS, 'ws/global'],
        can: PLAIN_CAN,
        max_active: 20,
      },
      bb: {
        name: '外部',
        kind: 'automated',
        workspaces: [WS],
        can: EXTERNAL_CAN,
        reads_external: true,
        max_active: 20,
      },
      cc: {
        ...{ name: '接活的', kind: 'automated', max_active: 20 },
        ...{ workspaces: [WS, 'ws/global'], model: 'model-a' },
      },
      dd: {
        ...{ name: '来核的', kind: 'automated', max_active: 20 },
        ...{ workspaces: [WS, 'ws/global'], model: 'model-b' },
      },
    },
    registry: [
      roleRecord(AA, 'aa', 'automated'),
      fr,
      roleRecord(ROLES.cc, 'cc', 'automated'),
      roleRecord(ROLES.dd, 'dd', 'automated'),
    ],
    beforeStart: (home) => {
      const { config, brain } = raindownPaths(home)
      mkdirSync(join(config, 'sources'), { recursive: true })
      writeFileSync(
        join(config, 'sources', 'site.yaml'),
        stringify({ name: '站点', workspace: WS, origin: 'internal', writers: ['aa'] }),
      )
      mkdirSync(join(brain, 'internal'), { recursive: true })
      writeFileSync(
        join(brain, 'internal', 'hello.md'),
        `---\n${stringify(internalHeaderOf('note'))}---\n打个招呼\n`,
      )
      mkdirSync(join(brain, 'skills', 'hello'), { recursive: true })
      writeFileSync(
        join(brain, 'skills', 'hello', 'SKILL.md'),
        `---\n${stringify(skillHeaderOf('hello'))}---\n打个招呼\n`,
      )
      const git = (...args: string[]) =>
        execFileSync('git', [
          '-C',
          brain,
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ])
      git('add', '-A')
      git('commit', '-qm', 'x')
    },
  })
  commitPrincipals(h.home)
  web = await hubBrowser(h.hub.url, h.userToken)
  // 只有总入口能建任务。
  await setEntryOn(web, WS, 'aa')
}, 60_000)
afterAll(async () => {
  await h?.hub.stop()
  cleanRoots(roots)
})

interface ListedTool {
  name: string
  inputSchema: { properties: Record<string, { enum?: unknown[] }> }
}
const listTools = async (role: RoleId): Promise<ListedTool[]> =>
  (
    await h.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: roleSecret(ROLES[role]) })
  ).json().result.tools

/** 以角色身份调用工具，必须成功。 */
async function call(role: RoleId, name: string, args: Record<string, unknown>): Promise<RpcDoc> {
  const doc = toolDoc((await h.rpc(callMsg(name, args), { token: roleSecret(ROLES[role]) })).json())
  if (doc.isError)
    throw new Error(
      `中枢没有接受角色对 ${name} 的调用（参数 ${Object.keys(args).join('、')}）：${doc.body.error?.code} ${doc.body.error?.message}。中枢不收的参数，请在这个操作的 roleInput 里去掉`,
    )
  return doc.body.data
}

const newTask = async (over: Record<string, unknown> = {}): Promise<string> => {
  const r = await h.user('/v1/delivery-tasks', { goal: '整理周报', workspace: WS, ...over })
  if (r.status !== 200 && r.status !== 201) throw new Error(JSON.stringify(r.body))
  return r.body.data.task.id
}
/** 建一张任务并由 aa 领取，返回上报要写的两个编号。 */
const held = async (over: Record<string, unknown> = {}) => {
  const id = await newTask(over)
  const claimed = await call('aa', 'task_claim', { id })
  return { id, claim_id: claimed.claim.claim_id as string }
}

/** 使用者补了一句话、角色重新领到了：交的时候带上那句的编号。 */
const noted = async () => {
  const { id } = await held({ assignee: 'aa' })
  await web.get(`/ui/tasks/${id}`)
  const r = await web.post(`/ui/tasks/${id}/notes`, { _text: '短一点' })
  if (r.status !== 303) throw new Error(r.html)
  const again = await call('aa', 'task_claim', { id })
  return {
    id,
    claim_id: again.claim.claim_id,
    status: 'ready',
    summary: '整理好了',
    fields: { output: '周报正文' },
    seen_note: again.brief.notes.seen_note,
    did: [],
    idempotency_key: 'k6',
  }
}
/** 总入口的几种决定，一次各来一样。 */
const routed = async () => {
  const { said, msgs } = await heard('把周报整理一下')
  const actions = [{ op: 'dispatch', msgs, to: 'cc', title: '整理周报' }]
  return { ...said, status: 'route', summary: '派出去了', actions, idempotency_key: 'k7' }
}

type Args = Record<string, unknown>

const RESULT = {
  status: 'ready',
  summary: '做好了',
  fields: { result: '# 结果\n\n做好的正文' },
  model: 'model-a',
  idempotency_key: 'f1',
}
let flowWeb: Promise<{ f: FlowLive; flow: Awaited<ReturnType<FlowLive['addFlow']>> }> | undefined
/** 填好“做一份、核一份”：cc 做，dd 核。 */
const live = () => {
  flowWeb ??= (async () => {
    const f = await flowLive({ url: h.hub.url, home: h.home, userToken: h.userToken, people: {} })
    return { f, flow: await f.addFlow(WS, makeAndCheck('cc', 'dd')) }
  })()
  return flowWeb
}
/** 照说明把要读的几页读完。 */
const readPages = async (role: 'cc' | 'dd', brief: RpcDoc) => {
  for (const line of (brief.playbook as string[]).slice(1))
    await call(role, 'kb_get', { id: line.split(' ')[0], task: brief.id })
}
/** 开跑一次，cc 领到做的那一步。 */
const made = async () => {
  const { f, flow } = await live()
  await f.start(flow, '写一份说明')
  const all = await h.user('/v1/tasks?status=queued&limit=50')
  const { id } = (all.body.data.tasks as RpcDoc[]).find((t) => t.basis?.kind === 'flow') as RpcDoc
  const claimed = await call('cc', 'task_claim', { id })
  await readPages('cc', claimed.brief)
  return { id: id as string, claim_id: claimed.claim.claim_id as string }
}
/** 做完被核的退回，cc 再领，拿自己上一版的编号去读。 */
const rework = async (): Promise<[RoleId, Args]> => {
  const { id, claim_id } = await made()
  await call('cc', 'raindown_report', { id, claim_id, ...RESULT })
  const check = await call('dd', 'task_claim', {})
  await readPages('dd', check.brief)
  await call('dd', 'raindown_report', {
    id: check.brief.id,
    claim_id: check.claim.claim_id,
    status: 'ready',
    summary: '有一处要改',
    fields: { verdict: 'fix', must: '少一句结论' },
    model: 'model-b',
    idempotency_key: 'f2',
  })
  const again = await call('cc', 'task_claim', {})
  const [doc] = JSON.stringify(again.brief.flow).match(SHEET) ?? []
  return ['cc', { id: again.brief.id, claim_id: again.claim.claim_id, doc, part: 1 }]
}

let unanswered: Args | null = null
/** 使用者说一句（不写给谁就是总入口 aa），对方取走；返回上报要写的两个编号和这一包。 */
const heard = async (text: string, chat_id?: string, to: 'aa' | 'cc' = 'aa') => {
  // 手里还有一轮没回时领不到下一轮：先把翻前文用的那一轮回掉。
  if (unanswered)
    await call('aa', 'raindown_report', { ...unanswered, status: 'reply', summary: '好了' })
  unanswered = null
  await sayTo(web, { workspace: WS, to, text, ...(chat_id === undefined ? {} : { chat_id }) })
  const pack = await call(to, 'task_claim', {})
  const said = { id: pack.id as string, claim_id: pack.claim_id as string }
  return { said, msgs: pack.owner.map(([n]: [number]) => n) as number[] }
}
const DID = { action: 'publish', target: 'demo-app', detail: '构建号 1' }
/**
 * 每个工具一组能成功的调用；合起来要用到清单里的每个参数和每个可选值。写成函数的，轮到它时才准备（对话一轮回完才领得到下一轮）。
 * 换一个角色来调的，把角色写在前面。
 */
type Call = Args | [RoleId, Args] | (() => Promise<Args | [RoleId, Args]>)
const CALLS: Record<string, { role: RoleId; calls: () => Promise<Call[]> }> = {
  task_list: {
    role: 'aa',
    calls: async () => [
      { workspace: WS, mine: true, offset: 0, limit: 50 },
      ...['queued', 'running', 'blocked', 'verifying', 'done', 'failed', 'cancelled'].map(
        (status) => ({ status }),
      ),
    ],
  },
  task_claim: {
    role: 'aa',
    calls: async () => {
      const { said } = await heard('上周卖得怎么样')
      const done = { ...said, status: 'reply', summary: '还行', idempotency_key: 'c1' }
      const { seen } = await call('aa', 'raindown_report', done)
      return [{ id: await newTask() }, { seen }]
    },
  },
  task_show: {
    role: 'aa',
    calls: async () => {
      const { id } = await held()
      const page = await call('aa', 'task_show', { id, section: 'history' })
      const { said } = await heard('翻一下前文')
      unanswered = said
      return [
        { id },
        { id, section: 'contract' },
        { id, section: 'history', until_seq: page.until_seq, seq: page.until_seq, part: 0 },
        // 读长文只有工作流的任务能用：核的那位退回以后，重做的读得到自己的上一版。
        await rework(),
        // 对话翻前文：同一个工具，编号是 q- 开头的，part 从 1 数。
        { id: said.id, part: 1 },
      ]
    },
  },
  raindown_report: {
    role: 'aa',
    calls: async () => [
      {
        ...(await held()),
        status: 'ready',
        summary: '整理好了',
        fields: { output: '周报正文' },
        knowledge: { problems: [{ kind: 'missing', note: '没有写周报发给谁' }] },
        idempotency_key: 'k1',
      },
      // 自报的模型只有工作流的任务收。
      ['cc', { ...(await made()), ...RESULT }],
      {
        ...(await held()),
        status: 'question',
        summary: '要你定',
        question: '用哪种格式？',
        options: [
          { label: '表格', description: '一行一条' },
          { label: '段落', description: '写成文字' },
        ],
        recommended: '表格',
      },
      {
        ...(await held()),
        status: 'blocked',
        summary: '缺材料',
        missing: '缺数据',
        tried: '找过了',
      },
      { ...(await held()), status: 'failed', summary: '做不成', reason: '没有数据' },
      {
        ...(await held()),
        status: 'approval',
        summary: '要发布',
        did: [DID],
        idempotency_key: 'k3',
      },
      noted,
      async () => ({
        ...(await heard('你好')).said,
        status: 'reply',
        summary: '你好',
        idempotency_key: 'k4',
      }),
      // 总入口给自己接也用 `route`，`start` 是别的 bot 用的。
      async () => [
        'cc',
        {
          ...(await heard('去整理一下周报', undefined, 'cc')).said,
          status: 'start',
          summary: '整理周报',
          idempotency_key: 'k5',
        },
      ],
      routed,
      async () => ({
        ...(await heard('做个别的')).said,
        status: 'failed',
        summary: '做不成',
        reason: '不会',
      }),
    ],
  },
  kb_search: {
    role: 'aa',
    calls: async () => [
      { query: '招呼', limit: 5, research: true },
      ...['norm', 'internal', 'skill'].map((tier) => ({ query: '招呼', tier })),
      ...INTERNAL_TYPES.map((type) => ({ query: '招呼', type })),
    ],
  },
  kb_get: {
    role: 'aa',
    calls: async () => [{ id: 'skills/hello', task: (await held({ skills: ['hello'] })).id }],
  },
  task_create: {
    role: 'aa',
    calls: async () => [
      {
        goal: '再整理一份',
        workspace: WS,
        context: ['说明'],
        parent: (await held()).id,
        idempotency_key: 'k2',
        skills: ['hello'],
        assignee: 'cc',
        owner_sign_off: true,
      },
      // 填了做法就不写指给谁：开出来是一次运行。
      async () => {
        const { flow } = await live()
        const next = { entry: '2099-01-01T00:00:00+08:00' }
        setItem(h.home, WS, { section: 'playbooks', item: flow.playbook, next })
        return { ...flow, goal: '写一份说明', idempotency_key: 'k8' }
      },
    ],
  },
  task_propose: {
    role: 'aa',
    calls: async () => {
      const base = { workspace: WS, goal: '调超时', why: '连续失败', touches: ['config'] }
      const first = await call('aa', 'task_propose', base)
      return [
        {
          ...base,
          deliverable: 'general',
          assignee: 'aa',
          owner_sign_off: true,
          target: '健康检查',
          from_task: (await held()).id,
          replaces: first.suggestion.id,
        },
      ]
    },
  },
  kb_propose: {
    role: 'aa',
    calls: async () => {
      const base = {
        path: 'norms/how-to-report',
        after: `---\n${stringify(normHeaderOf({ title: '怎么写', version: 1 }))}---\n正文\n`,
        why: '写清楚',
      }
      const first = await call('aa', 'kb_propose', base)
      return [
        { ...base, from_task: (await held()).id, replaces: first.suggestion.id },
        {
          path: 'skills/hello',
          edits: [{ find: '打个招呼', replace: '先打个招呼' }],
          why: '写清楚',
        },
        {
          path: 'internal/hello',
          append: {
            text: '再补一句',
            sources: ['docs/a.md'],
            aliases: ['怎么打招呼'],
            verified_on: '2026-12-27',
          },
          why: '写清楚',
        },
      ]
    },
  },
  data_put: {
    role: 'aa',
    calls: async () => [
      {
        source: 'site',
        subject: 'home',
        observed_at: new Date().toISOString(),
        status: 'ok',
        value: 1,
        text: '正常',
        fields: { ms: 12 },
      },
      { source: 'site', status: 'fail' },
      { source: 'site', samples: [{ status: 'ok' }, { status: 'fail' }] },
    ],
  },
  data_query: {
    role: 'aa',
    calls: async () => {
      for (const value of [1, 2]) await call('aa', 'data_put', { source: 'site', value })
      const page = await call('aa', 'data_query', { source: 'site', limit: 1 })
      return [
        {
          source: 'site',
          subject: 'home',
          since: '2026-01-01T00:00:00.000Z',
          cursor: page.next_cursor,
          limit: 1,
        },
      ]
    },
  },
  kb_research: {
    role: 'bb',
    calls: async () => [
      {
        workspace: WS,
        title: '竞品定价',
        summary: '公开价格',
        body: '正文\n',
        sources: ['https://example.com/price'],
        expires_in_days: 30,
      },
    ],
  },
}

/** 清单要求覆盖的项：每个参数一项，有固定可选值的参数每个值再一项。 */
const wanted = (tool: ListedTool): string[] =>
  Object.entries(tool.inputSchema.properties).flatMap(([key, p]) => [
    key,
    ...(p.enum ?? []).map((v) => `${key}=${v}`),
  ])

test('两个角色合起来列出全部角色工具，每个都有调用样例', async () => {
  const names = [...(await listTools('aa')), ...(await listTools('bb'))].map((t) => t.name)
  const all = [...ROLE_SESSION_TOOLS, ...Object.values(ROLE_CAPABILITY_TOOLS)].sort()
  expect([...new Set(names)].sort()).toEqual(all)
  expect(Object.keys(CALLS).sort()).toEqual(all)
})

for (const [name, { role, calls }] of Object.entries(CALLS)) {
  test(`${name}：清单里的每个参数和可选值，中枢都接受`, async () => {
    const tool = (await listTools(role)).find((t) => t.name === name)
    if (!tool) throw new Error(`清单里没有 ${name}`)
    const props = tool.inputSchema.properties
    if (name === 'task_list') expect(props.limit).toMatchObject({ maximum: ROLE_LIST_LIMIT_MAX })
    if (name === 'data_put') expect(props.status).toMatchObject({ enum: ['ok', 'fail'] })
    const used = new Set<string>()
    for (const next of await calls()) {
      const it = typeof next === 'function' ? await next() : next
      const [who, args] = Array.isArray(it) ? it : ([role, it] as const)
      await call(who, name, args)
      for (const [key, value] of Object.entries(args)) {
        const choices = props[key]?.enum
        if (choices && !choices.includes(value))
          throw new Error(`${name} 的 ${key} 漏列了中枢接受的 ${value}，请补回 roleInput 的可选值`)
        used.add(key).add(`${key}=${value}`)
      }
    }
    const missing = wanted(tool).filter((w) => !used.has(w))
    if (missing.length > 0)
      throw new Error(
        `${name} 的这些参数或可选值没有核对过中枢收不收：${missing.join('、')}。请在 CALLS 里补一次能成功的调用；中枢不收的，在这个操作的 roleInput 里去掉`,
      )
    // 样例也不能用清单之外的参数。
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(
      [...used].filter((u) => !u.includes('=')).sort(),
    )
  }, 30_000)
}
