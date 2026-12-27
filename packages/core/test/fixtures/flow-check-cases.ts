import type { FlowDefinition, FlowProblemCode, FlowRole, FlowStep } from '../../src/index.ts'

/**
 * `CheckFlow` 对 `shows` 的约定（add-flows D1）：轮到使用者看时，稿子一定要在。第 2 块的实现逐条过这一份：
 * `at` 是 null 的核出来一个问题也没有，其余的要在 `at` 报出 `code`。角色用 `FLOW_CHECK_ROLES`，项目是 `ws/demo-app`。
 */
export interface FlowCheckCase {
  name: string
  def: FlowDefinition
  at: string | null
  code?: FlowProblemCode
}

const ids = ['aa', 'bb', 'cc', 'demo-bot']
export const FLOW_CHECK_ROLES: FlowRole[] = ids.map((id) => ({
  id,
  name: id,
  workspaces: ['ws/demo-app'],
  can: [],
  reads_external: false,
  model: `model-${id}`,
}))

const work = (id: string, by: string, over: Partial<FlowStep> = {}): FlowStep =>
  ({ id, by, goal: `做 ${id}`, gives: { plan: 'doc' }, ...over }) as FlowStep
const look = (after: string[], shows: string, over: Partial<FlowStep> = {}): FlowStep =>
  ({ id: 'look', by: 'owner', after, shows, ...over }) as FlowStep
const PLACES: FlowDefinition['places'] = {
  three: { who: ['aa', 'bb', 'cc'] },
  a: { who: ['aa'] },
  b: { who: ['bb'] },
  c: { who: ['cc'] },
}
/** 只放用到的位置：没用到的另有一条规则管。 */
const flow = (...steps: FlowStep[]): FlowDefinition => ({
  id: 'demo-flow',
  name: '示例',
  use_when: '测试',
  places: Object.fromEntries(
    Object.entries(PLACES).filter(([name]) => steps.some((s) => s.by === name)),
  ),
  limits: { hours: 24, parallel: 4 },
  steps,
})

/** 先分一次路：`kind` 是 long 才走 `long` 那一步。 */
const sort = work('sort', 'a', { gives: { kind: ['long', 'short'] } })
const long = work('long', 'b', { after: ['sort'], when: { 'sort.kind': 'long' } })
const short = work('short', 'c', { after: ['sort'], when: { 'sort.kind': 'short' } })
const bad = { at: 'steps.look.shows', code: 'shows' } as const

export const FLOW_CHECK_CASES: FlowCheckCase[] = [
  {
    name: '看的那一步有三个位置：不知道给他看哪一份',
    def: flow(work('draft', 'three'), look(['draft'], 'draft.plan')),
    ...bad,
  },
  {
    name: '三份合成一份再看合的那一份',
    def: flow(
      work('draft', 'three'),
      work('merge', 'a', { after: ['draft'] }),
      look(['merge'], 'merge.plan'),
    ),
    at: null,
  },
  {
    name: '看的那一步可能跳过，另一条路做完照样轮到他',
    def: flow(
      sort,
      long,
      short,
      work('merge', 'a', { after: ['long', 'short'] }),
      look(['merge'], 'long.plan'),
    ),
    ...bad,
  },
  {
    name: '看的那一步可能跳过，他直接排在两条路后面',
    def: flow(sort, long, short, look(['long', 'short'], 'long.plan')),
    ...bad,
  },
  {
    name: '看的那一步跳过，他这一步也跟着跳过',
    def: flow(sort, long, look(['long'], 'long.plan')),
    at: null,
  },
  {
    name: '看的那一步跳过，中间隔着的一步也跳过，他跟着跳过',
    def: flow(sort, long, work('polish', 'c', { after: ['long'] }), look(['polish'], 'long.plan')),
    at: null,
  },
  {
    name: '他这一步的 when 看的就是会一起跳过的那一步',
    def: flow(
      sort,
      long,
      short,
      work('check', 'c', { after: ['long'], gives: { verdict: ['ok', 'fix'] } }),
      look(['check', 'short'], 'long.plan', { when: { 'check.verdict': 'ok' } }),
    ),
    at: null,
  },
  {
    name: '他这一步和看的那一步写的是同一个条件：要跳一起跳',
    def: flow(sort, long, look(['sort', 'long'], 'long.plan', { when: { 'sort.kind': 'long' } })),
    at: null,
  },
  {
    name: '条件分支里的终稿：选了 long 才轮到他，那时润色稿一定有',
    def: flow(
      sort,
      long,
      work('polish', 'c', { after: ['long'] }),
      look(['sort', 'polish'], 'polish.plan', { when: { 'sort.kind': 'long' } }),
    ),
    at: null,
  },
  {
    name: '和上一例只差条件看的是另一个值：轮到他时偏偏没有润色稿',
    def: flow(
      sort,
      long,
      work('polish', 'c', { after: ['long'] }),
      look(['sort', 'polish'], 'polish.plan', { when: { 'sort.kind': 'short' } }),
    ),
    ...bad,
  },
  {
    name: '润色前面有两条路：从另一条路也能走到他，要看的那一步不一定跑过',
    def: flow(
      work('sort', 'a', { gives: { kind: ['long', 'short'], size: ['big', 'small'] } }),
      long,
      work('extra', 'b', { after: ['sort'], when: { 'sort.size': 'big' } }),
      work('polish', 'c', { after: ['long', 'extra'] }),
      look(['sort', 'polish'], 'long.plan', { when: { 'sort.size': 'big' } }),
    ),
    ...bad,
  },
  {
    name: '看的那一项可以不填：轮到他看时可能是空的',
    def: flow(
      work('draft', 'a', { gives: { plan: 'doc', 'risk?': 'line' } }),
      look(['draft'], 'draft.risk'),
    ),
    ...bad,
  },
]
