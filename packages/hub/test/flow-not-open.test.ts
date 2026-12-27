import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  flowReportToolInput,
  flowShowToolFields,
  type LedgerEvent,
  type Operation,
  operations,
  ROLE_SESSION_SUMMARIES,
  roleSessionToolDescriptions,
  roleToolInput,
} from '@raindown/core'
import { toolInputSchema } from '@raindown/mcp'
import { Glob } from 'bun'
import type { z } from 'zod'
import { scrubPayload } from '../src/ledger/scrub.ts'
import { unboundEvent } from '../src/ledger/unbound.ts'
import { tempLedger } from './ledger-helpers.ts'

/** 工作流的格式先进来、入口还没打开（add-flows 第 1 块）：现在的人感觉不到，打开之后也放得下。 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const run_id = `r-${'0'.repeat(15)}1`

test('没有绑定角色的会话：五种工作流事件都看不到；别的事件照旧', async () => {
  const { store, cleanup } = await tempLedger()
  cleanups.push(cleanup)
  const event = (type: string, payload: object) =>
    ({ seq: 1, ts: '', actor: 'hub', workspace: 'ws/demo-app', type, payload }) as never
  for (const type of [
    'flow.started',
    'flow.decided',
    'flow.paused',
    'flow.pause_cleared',
    'flow.ended',
  ])
    expect(unboundEvent(store, event(type, { run_id }))).toBeNull()
  const other: LedgerEvent = event('knowledge.auto_apply', { state: 'on', by: 'user' })
  expect(unboundEvent(store, other)).toEqual(other)
})

test('入账前遮密钥：长文、开跑时和退回时写的话；长文不按短文本的字数截', () => {
  const secret = ['ghp', 'a1B2'.repeat(9)].join('_')
  const long = `${'很长的正文'.repeat(2000)}结尾 ${secret}`
  const doc = scrubPayload('task.submitted', {
    summary: '好',
    fields: [{ name: 'plan', type: 'doc', doc: long }],
  }) as { fields: { doc: string }[] }
  expect(doc.fields[0]?.doc).toStartWith(`${'很长的正文'.repeat(2000)}结尾`)
  const texts = [
    JSON.stringify(doc),
    JSON.stringify(scrubPayload('flow.started', { run_id, ask: `写一份 ${secret}` })),
    JSON.stringify(scrubPayload('flow.decided', { run_id, op: 'rework', note: `改 ${secret}` })),
  ]
  for (const text of texts) expect(text).not.toContain(secret)
})

const FLOW_LITERAL = /['"]flow\.(started|decided|paused|pause_cleared|ended)['"]/
/** 写成一条事件：`type: 'flow.…'`。 */
const FLOW_WRITE = /type:\s*['"]flow\.(started|decided|paused|pause_cleared|ended)['"]/
/** 不写事件、只认得它们的：格式、脱敏、账本自己的核对和投影。 */
const FLOW_READERS = [
  'packages/core/src/ledger/flow-events.ts',
  'packages/hub/src/ledger/flow-checks.ts',
  'packages/hub/src/ledger/flow.ts',
  'packages/hub/src/ledger/scrub.ts',
]
/** 只有工作流自己的文件能写。 */
const FLOW_HOME = 'packages/hub/src/flows/'
const strayFlows = (files: Iterable<readonly [path: string, text: string]>) =>
  [...files]
    .filter(
      ([path, text]) =>
        !path.startsWith(FLOW_HOME) &&
        (FLOW_READERS.includes(path) ? FLOW_WRITE : FLOW_LITERAL).test(text),
    )
    .map(([path]) => path)

test('五种工作流事件只许工作流自己的文件写，也没有接上工作流的服务', async () => {
  const root = join(import.meta.dir, '../../..')
  const files: [string, string][] = []
  for await (const path of new Glob('packages/*/src/**/*.{ts,tsx}').scan(root))
    files.push([path, readFileSync(join(root, path), 'utf8')])
  const stray = strayFlows(files)
  if (stray.length > 0)
    throw new Error(
      `${stray.join('、')} 提到了工作流事件：写这些事件只能放在 ${FLOW_HOME}；只读的登记进 FLOW_READERS`,
    )
  // 登记了却不再提到的，也要删掉。
  const known = files.filter(([p, text]) => FLOW_READERS.includes(p) && FLOW_LITERAL.test(text))
  expect(known.map(([p]) => p).sort()).toEqual(FLOW_READERS)
  const run = files.find(([p]) => p === 'packages/hub/src/server/run.ts')?.[1]
  expect(run).toBeDefined()
  expect(run).not.toContain('flows/')
})

test('反向：别处写一条、认得它们的文件里写一条，都报', () => {
  const write = "ledger.append({ type: 'flow.ended', payload })"
  expect(
    strayFlows([
      ['packages/hub/src/delivery/service.ts', write],
      ['packages/hub/src/ledger/flow.ts', write],
      ['packages/hub/src/ledger/flow-checks.ts', "case 'flow.ended':"],
      ['packages/hub/src/flows/apply-moves.ts', write],
    ]),
  ).toEqual(['packages/hub/src/delivery/service.ts', 'packages/hub/src/ledger/flow.ts'])
})

// ---------- 打开之后的清单 ----------

/** 六个基本工具合计的上限；两路各能多多少（add-conversation D16、add-flows D14）。 */
const LIST_MAX = 3600
const FLOW_MAX = 85
const CHAT_MAX = 300
/** 两路一起缩过的说明，打开时照着换（add-conversation D16）。 */
const SHORT = {
  task_show:
    '重读任务说明，没放全的按说明里的 more 读：section=contract 是完整的要求和约定；history 是历史，续页填上一页的 until_seq、next.seq、next.part',
  raindown_report: (ROLE_SESSION_SUMMARIES.raindown_report as string).replace(
    'claim_id 填领取时拿到的，',
    '',
  ),
}

/** 和 `tools/list` 的响应一样长：外壳加每个工具。 */
function listed(open: { flow: boolean; short: boolean }): number {
  const tools = roleSessionToolDescriptions(operations as readonly Operation<never, unknown>[], [])
  const list = tools.map(({ op, name, description }) => {
    const flow =
      name === 'raindown_report'
        ? flowReportToolInput
        : name === 'task_show'
          ? (roleToolInput(op) as unknown as z.ZodObject).extend(flowShowToolFields)
          : roleToolInput(op)
    const params =
      open.short && name === 'raindown_report'
        ? { ...op.roleParams, claim_id: '领取编号' }
        : op.roleParams
    return {
      name,
      description: open.short ? (SHORT[name as keyof typeof SHORT] ?? description) : description,
      inputSchema: toolInputSchema(
        { input: (open.flow ? flow : roleToolInput(op)) as never },
        params,
      ),
    }
  })
  return JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: list } }).length
}

test('打开之后：工作流只多三个参数名，连同对话预留的一起不超过上限', () => {
  const now = listed({ flow: false, short: false })
  const flow = listed({ flow: true, short: false })
  expect(flow - now).toBeGreaterThan(0)
  expect(flow - now).toBeLessThanOrEqual(FLOW_MAX)
  expect(listed({ flow: true, short: true }) + CHAT_MAX).toBeLessThanOrEqual(LIST_MAX)
  // 现在列出的参数里还没有它们。
  for (const op of operations as readonly Operation<never, unknown>[])
    if (op.name === 'raindown_report' || op.name === 'task_show') {
      const names = Object.keys((roleToolInput(op) as unknown as z.ZodObject).shape)
      expect(names).not.toContain('model')
      expect(names).not.toContain('doc')
    }
})
