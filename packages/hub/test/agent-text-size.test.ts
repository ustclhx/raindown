import { afterAll, beforeAll, expect, test } from 'bun:test'
import { ROLE_CAPABILITY_TOOLS, ROLE_SESSION_TOOLS } from '@raindown/core'
import {
  measureTask,
  measureTools,
  SIZE_ROLES,
  type SizeRole,
  startSizeHub,
} from './agent-text-fixtures.ts'
import type { EntryHub } from './mcp-entry-fixtures.ts'
import { cleanRoots } from './roles-fixtures.ts'

/**
 * bot 要读的字数上限（role-session "bot 要读的东西有上限"）。bot 按字数花钱，工具清单每个会话都读一遍。
 * `TOOL_SIZES`、`STEP_SIZES` 是压短之后的实测值，合计超过它们加 5% 的余量就失败，并指出是哪一项涨了多少。
 */
const MARGIN = 1.05

/** 每个工具在清单里占的字符数。 */
const TOOL_SIZES: Record<string, number> = {
  task_list: 410,
  task_claim: 197,
  task_show: 405,
  raindown_report: 1145,
  kb_search: 476,
  kb_get: 232,
  task_create: 823,
  task_propose: 936,
  data_put: 765,
  data_query: 479,
  kb_propose: 551,
  kb_research: 537,
}
/** 走一张普通任务，每一步请求加返回的字符数。 */
const STEP_SIZES: Record<string, number> = {
  看清单: 468,
  领: 1363,
  交: 645,
}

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
    const { tools } = await measureTools(h, role)
    const problem = overBudget(
      `${role} 的工具清单`,
      Object.fromEntries(tools.map((t) => [t.name, t.total])),
      TOOL_SIZES,
    )
    if (problem !== null) throw new Error(problem)
  })
}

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
  expect(Object.keys(STEP_SIZES)).toEqual(task.steps.map((s) => s.step))
  expect(task.brief.more).toContain('不用再读')
  expect(task.brief.deliverable.fields[0]).toMatchObject({ name: 'output', required: true })
  expect(task.brief).not.toHaveProperty('claim')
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
