import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LedgerEvent } from '@raindown/core'
import { Glob } from 'bun'
import { scrubPayload } from '../src/ledger/scrub.ts'
import { unboundEvent } from '../src/ledger/unbound.ts'
import { tempLedger } from './ledger-helpers.ts'

/** 工作流的事件谁能写、写进去时遮什么、没绑定角色的会话看不看得到（add-flows 第 1 块）。 */

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const run_id = `r-${'0'.repeat(15)}1`

test('没有绑定角色的会话：六种工作流事件都看不到；别的事件照旧', async () => {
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

const FLOW_LITERAL = /['"]flow\.(started|missed|decided|paused|pause_cleared|ended)['"]/
/** 写成一条事件：`type: 'flow.…'`。 */
const FLOW_WRITE = /type:\s*['"]flow\.(started|missed|decided|paused|pause_cleared|ended)['"]/
/** 不写事件、只认得它们的：格式、脱敏、账本自己的核对和投影，和按它们数次数、查重发、叫总入口的，和收件箱、发送记录。 */
const FLOW_READERS = [
  'packages/core/src/ledger/flow-events.ts',
  'packages/core/src/principals/wake-result.ts',
  'packages/core/src/principals/wake.ts',
  'packages/hub/src/chat/entry.ts',
  'packages/hub/src/inbox/reactor.ts',
  'packages/hub/src/ledger/flow-checks.ts',
  'packages/hub/src/ledger/flow.ts',
  'packages/hub/src/ledger/scrub.ts',
  'packages/hub/src/ui/role-views.tsx',
  'packages/hub/src/wake/entry-notices.ts',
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

test('六种工作流事件只许工作流自己的文件写', async () => {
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
