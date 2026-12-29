import {
  FLOW_EVENT_WRITERS,
  type FlowDefinition,
  type FlowEventType,
  type FlowInput,
  type FlowMissing,
  flowVersionOf,
  isOwnerStep,
  type RunPinned,
  roleActor,
} from '@raindown/core'
import { flowOf, gives, workStep } from '../../core/test/flow-def.ts'
import type { EventInput, LedgerStore } from '../src/index.ts'
import {
  claimIdOf,
  deliveryContractOf,
  deliveryDrafts,
  must,
  NO_NORMS,
  pinnedPlain,
  submissionIdOf,
} from './ledger-helpers.ts'
import { credId } from './roles-fixtures.ts'

/** 工作流账本测试共用的（add-flows 第 3 块）：开跑、写工作流事件。 */

/** 现有测试里用到的步骤名都在，它们只关心任务，不关心定义。 */
export const STEPS = ['draft', 'merge', 'review', 'check', 'last', 'other', 'third', 'batch']
/**
 * 测试用的定义：步骤 `ids` 每步 `seats` 个位置，互相没有先后；最后由使用者看第一步。
 * 只管写法对，不管先后和人合不合适：账本也不核那些。
 */
export const flowDef = (ids: readonly string[] = STEPS, seats = 2): FlowDefinition => {
  const who = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh'].slice(0, seats)
  const output = gives({ output: 'line' })
  return flowOf(
    Object.fromEntries(ids.map((id) => [id, { who }])),
    [
      ...ids.map((id) => workStep(id, id, { gives: output })),
      { id: 'confirm', by: 'owner', after: [ids[0] as string], shows: `${ids[0]}.output` },
    ],
    { name: '示例工作流' },
  )
}
const OID = '1'.repeat(40)
/** 固定下来的知识：只有做法页，没有必读页和规范。 */
export const pinnedOf = (def: FlowDefinition): RunPinned => ({
  commit: OID,
  playbook: { id: `skills/${def.id}`, version: 1, content: OID, workspace: 'ws/global' },
  pages: [],
  norms: [],
  steps: Object.fromEntries(
    def.steps.flatMap((s) => (isOwnerStep(s) ? [] : [[s.id, { reads: [], norms: [] }]])),
  ),
})

export const flowEvent = (
  type: FlowEventType,
  run_id: string,
  payload: object,
  workspace: string,
): EventInput => ({ type, workspace, payload: { run_id, ...payload } }) as EventInput

export const startedDraft = (
  run_id: string,
  workspace: string,
  definition: FlowDefinition = flowDef(),
  over: object = {},
): EventInput =>
  flowEvent(
    'flow.started',
    run_id,
    {
      flow_id: definition.id,
      version: flowVersionOf(definition),
      definition,
      pinned: pinnedOf(definition),
      by: { kind: 'user' },
      seen: '0'.repeat(16),
      ask: '写一份',
      key: `k-${run_id}`,
      ...over,
    },
    workspace,
  )

/** 按该是谁写的身份写一条。 */
export const putFlow = (store: LedgerStore, e: EventInput) =>
  must(
    store.append(e, {
      actor: e.type === 'flow.started' ? 'user' : FLOW_EVENT_WRITERS[e.type as 'flow.ended'],
    }),
  )

/** 这次运行还没开跑就先开跑；已经在跑的不动。返回运行标识。 */
export function ensureRun(
  store: LedgerStore,
  run_id: string,
  workspace: string,
  definition?: FlowDefinition,
): string {
  if (store.flowRun(run_id) === null) putFlow(store, startedDraft(run_id, workspace, definition))
  return run_id
}

/** 这些草稿里有工作流的建单，而它们的运行还没开跑的，先开跑。 */
export function ensureRunsOf(store: LedgerStore, drafts: EventInput | readonly EventInput[]) {
  for (const d of [drafts].flat() as EventInput[]) {
    const basis = (d.payload as { basis?: { kind: string; run_id?: string } }).basis
    if (d.type === 'task.created' && basis?.kind === 'flow')
      ensureRun(store, basis.run_id as string, d.workspace as string)
  }
}

// ---------- 走一步 ----------

let used = 0
/** 领取、提交、重发号用的编号：只要各不相同；从高处开始，不和别的帮手撞。 */
const fresh = () => 0xf000_0000 + ++used

export const credOf = (role: string) =>
  ({ kind: 'automated', id: credId(1), role_id: role, delegate: false }) as const
const cleanCheck = [{ index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' }]
const write = (store: LedgerStore, e: object, actor: string) =>
  must(store.append(e as EventInput, { actor }))

export interface StepInput {
  workspace: string
  run_id: string
  step: string
  seat?: number
  round?: number
  role?: string
  inputs?: FlowInput[]
  missing?: FlowMissing[]
  payload?: object
}
/** 一步的建单草稿：交齐必填就自动完成。 */
export const stepDraft = (id: string, i: StepInput): EventInput =>
  ({
    type: 'task.created',
    task_id: id,
    workspace: i.workspace,
    payload: {
      contract: deliveryContractOf({
        workspace: i.workspace,
        assignee: i.role ?? 'aa',
        owner_sign_off: false,
      }),
      deliverable: pinnedPlain,
      knowledge: NO_NORMS,
      readonly: true,
      basis: {
        kind: 'flow',
        run_id: i.run_id,
        step: i.step,
        seat: i.seat ?? 1,
        round: i.round ?? 1,
        inputs: i.inputs ?? [],
        missing: i.missing ?? [],
      },
      ...i.payload,
    },
  }) as EventInput

export function claimStep(store: LedgerStore, id: string, role = 'aa'): string {
  const claim_id = claimIdOf(fresh())
  write(
    store,
    {
      type: 'task.claimed',
      task_id: id,
      workspace: store.getTask(id)?.workspace,
      payload: {
        claim_id,
        claimant: roleActor(role),
        credential: credOf(role),
        due_at: new Date(Date.parse(store.latestEvent()?.ts ?? '') + 3_600_000).toISOString(),
      },
    },
    roleActor(role),
  )
  return claim_id
}

/** 交、检查、自动完成三条，按该是谁写的配好身份。 */
export function submitStep(
  store: LedgerStore,
  id: string,
  o: { submission_id?: string; payload?: object } = {},
): { drafts: EventInput[]; actors: string[]; submission_id: string } {
  const claim = store.activeClaim(id)
  const task = store.getTask(id)
  const role = (claim?.claimant ?? '').slice('role:'.length)
  const submission_id = o.submission_id ?? submissionIdOf(fresh())
  const drafts = deliveryDrafts(id, {
    ws: task?.workspace ?? '',
    claim: claim?.claim_id ?? '',
    submission: submission_id,
  })
  const base = { task_id: id, workspace: task?.workspace }
  return {
    submission_id,
    drafts: [
      {
        ...drafts['task.submitted'],
        payload: {
          ...drafts['task.submitted'].payload,
          credential: credOf(role),
          submit_key: `k:${fresh().toString(16).padStart(64, '0')}`,
          deliverable_version: task?.deliverable?.version,
          ...o.payload,
        },
      },
      { ...base, type: 'task.checked', payload: { submission_id, results: cleanCheck } },
      { ...base, type: 'task.auto_accepted', payload: { submission_id } },
    ] as EventInput[],
    actors: [roleActor(role), 'hub', 'hub'],
  }
}

/** 领走、交齐、完成，返回这一份的编号。 */
export function finishStep(
  store: LedgerStore,
  id: string,
  role = 'aa',
  o: Parameters<typeof submitStep>[2] = {},
): string {
  claimStep(store, id, role)
  const { drafts, actors, submission_id } = submitStep(store, id, o)
  must(store.appendMany(drafts, { actor: 'hub', actors }))
  return submission_id
}
