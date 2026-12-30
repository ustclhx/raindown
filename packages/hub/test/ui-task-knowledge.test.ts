import { describe, expect, test } from 'bun:test'
import {
  EMPTY_KNOWLEDGE,
  type KnowledgeSnapshot,
  type LedgerEvent,
  type TaskKnowledge,
  type TaskView,
} from '@raindown/core'
import type { CheckedNorm } from '../src/ledger/norm-reviews.ts'
import {
  type NormReviewLedger,
  notChecked,
  onlyReminds,
  outcomeText,
  type TaskNormView,
  taskKnowledgeView,
} from '../src/ui/task-knowledge.ts'

/**
 * 任务页"按哪几页做"的取值（add-playbook-pages P7、P10）。
 * 复核怎么得出结论见 `norm-review*.test.ts`，经真实中枢看页面见 `ui-norm-review.test.ts`；这里只看结论怎么写到页面上。
 */

const SUB = 's-1'
const event = (seq: number, type: string, task_id: string, payload: object): LedgerEvent =>
  ({
    seq,
    ts: `2026-12-20T00:00:${String(seq).padStart(2, '0')}.000Z`,
    actor: 'hub',
    type,
    task_id,
    workspace: 'ws/demo',
    payload,
  }) as unknown as LedgerEvent

type Pin = Extract<TaskKnowledge, { state: 'ok' }>['norms'][number]
const pin = (id: string, check: Pin['check']): Pin => ({
  id: `norms/${id}`,
  version: 1,
  effective_on: '2026-12-01',
  digest: 'a'.repeat(64),
  text: `${id} 的正文`,
  check,
})
const fixed = (norms: Pin[], over: object = {}): TaskKnowledge =>
  ({ state: 'ok', commit: null, norms, norms_omitted: 0, skills: [], ...over }) as TaskKnowledge
const task = (over: Partial<TaskView> = {}) =>
  ({ id: 't-1', status: 'verifying', claim: null, ...over }) as unknown as TaskView
const submitted = event(5, 'task.submitted', 't-1', { submission_id: SUB, fields: [] })

/** 账本对某一份结果给的结论；没列的那几份没有。 */
const ledgerOf = (by: Record<string, Partial<CheckedNorm>[]> = {}): NormReviewLedger => ({
  submissionSettlement: (_task, submission) => {
    const norms = by[submission]?.map(
      (n): CheckedNorm => ({
        id: 'norms/a',
        role: 'editor',
        verdict: 'pending',
        why: null,
        external: false,
        review: 't-r',
        ...n,
      }),
    )
    return norms ? { outcome: 'owner', norms } : { outcome: 'owner' }
  },
})

interface Given {
  created?: LedgerEvent[]
  events?: LedgerEvent[]
  ledger?: NormReviewLedger
  know?: KnowledgeSnapshot
  task?: TaskView
}
function viewOf(knowledge: TaskKnowledge | undefined, o: Given = {}) {
  const view = taskKnowledgeView({
    task: o.task ?? task(),
    events: [
      ...(o.created ?? [
        event(
          1,
          'task.created',
          't-1',
          knowledge === undefined ? { contract: {} } : { knowledge, contract: {} },
        ),
      ]),
      ...(o.events ?? [submitted]),
    ],
    claims: [],
    ledger: o.ledger ?? ledgerOf(),
    know: o.know ?? EMPTY_KNOWLEDGE,
    titleOf: () => null,
    hide: (text: string) => text,
  })
  if (view.state !== 'ok') throw new Error(view.state)
  return view
}
const norms = (knowledge: TaskKnowledge | undefined, o: Given = {}): TaskNormView[] =>
  viewOf(knowledge, o).norms
const said = (list: readonly Pick<TaskNormView, 'outcome'>[]) =>
  list.map((n) => (n.outcome ? outcomeText(n.outcome, () => '编辑') : null))

const REVIEWED = (id: string) => pin(id, { kind: 'reviewer', role: 'editor' })

describe('每条规范核得怎么样', () => {
  test('结论照账本给的写；没核过的单独算，做到了的和只提醒的不算', () => {
    const why = (n: TaskNormView | undefined) => (n?.outcome?.kind === 'review' ? n.outcome.why : 0)
    const list = norms(
      fixed([
        ...['a', 'b', 'c', 'd', 'e'].map(REVIEWED),
        pin('f', { kind: 'hint' }),
        pin('g', { kind: 'fields', fields: ['report'] }),
      ]),
      {
        ledger: ledgerOf({
          [SUB]: [
            { id: 'norms/a', verdict: 'met', why: '第二段写了出处' },
            { id: 'norms/b', verdict: 'unmet', why: '第三段\u202e没写\u0007' },
            { id: 'norms/c' },
            { id: 'norms/d', verdict: 'unknown', why: '到时间没来领' },
            { id: 'norms/e', verdict: 'unknown', why: '交结果的就是它自己', review: null },
          ],
        }),
      },
    )
    expect(said(list)).toEqual([
      '由 编辑 核过，做到了',
      '由 编辑 核过，没做到',
      '等 编辑 核',
      '编辑 没核成',
      '没有安排 编辑 核',
      '只提醒，不核对',
      '由程序核过，已通过',
    ])
    expect(list.slice(0, 5).map(why)).toEqual([
      '第二段写了出处',
      '第三段没写',
      null,
      '到时间没来领',
      '交结果的就是它自己',
    ])
    expect(list.filter(onlyReminds).map((n) => n.id)).toEqual(['norms/f'])
    expect(list.filter(notChecked).map((n) => n.id)).toEqual(['norms/c', 'norms/d', 'norms/e'])
  })

  test('退回、重新排队、换手之后还没重交：回到交之前的说法；旧结论只跟着旧的那一份', () => {
    const pages = fixed([
      REVIEWED('a'),
      pin('b', { kind: 'hint' }),
      pin('c', { kind: 'fields', fields: ['report'] }),
    ])
    const ledger = ledgerOf({ [SUB]: [{ verdict: 'unmet', why: '第三段没写' }], 's-2': [{}] })
    for (const type of ['task.returned', 'task.requeued', 'task.handed_off']) {
      const events = [submitted, event(30, type, 't-1', { submission_id: SUB })]
      const view = viewOf(pages, { events, ledger })
      expect([type, said(view.norms)]).toEqual([
        type,
        ['交了以后由 编辑 核', '只提醒，不核对', '交的时候由程序核'],
      ])
      expect(view.earlier.map((x) => [x.submission_id, said(x.norms)])).toEqual([
        [SUB, ['由 编辑 核过，没做到']],
      ])
    }
    // 重交了：按新的一份算，旧的还跟着旧的。
    const again = [
      submitted,
      event(30, 'task.returned', 't-1', { submission_id: SUB }),
      event(31, 'task.submitted', 't-1', { submission_id: 's-2', fields: [] }),
    ]
    const view = viewOf(pages, { events: again, ledger })
    expect(said(view.norms)).toEqual(['等 编辑 核', '只提醒，不核对', '由程序核过，已通过'])
    expect(view.earlier.map((x) => x.submission_id)).toEqual([SUB])
  })

  test('工作流的步骤和审查任务不开复核：写明要由谁核、为什么没核', () => {
    const k = fixed([REVIEWED('a')])
    const from = (over: object) =>
      said(
        norms(k, {
          created: [event(1, 'task.created', 't-1', { knowledge: k, contract: {}, ...over })],
        }),
      )
    expect(from({ basis: { kind: 'flow' } })).toEqual(['要由 编辑 核，运行里的步骤还不能复核'])
    expect(from({ review_of: 't-0' })).toEqual(['要由 编辑 核，审查任务不再另外复核'])
  })

  test('还没交的时候只写交了以后怎么核；复核任务自己的页面不写', () => {
    const k = fixed([REVIEWED('a'), pin('c', { kind: 'fields', fields: ['report'] })])
    expect(said(norms(k, { events: [] }))).toEqual(['交了以后由 编辑 核', '交的时候由程序核'])
    const basis = { kind: 'norm_review', task: 't-0', submission_id: SUB } as const
    expect(said(norms(k, { task: task({ basis }) }))).toEqual([null, null])
  })
})

test('升级前的任务照当时的标注，没有做法就没有读没读', () => {
  const view = taskKnowledgeView({
    task: task(),
    events: [
      event(1, 'task.created', 't-1', {
        contract: {},
        knowledge: fixed([
          pin('a', { kind: 'human' }),
          pin('b', { kind: 'checker', id: 'required_fields', label: '必填项' }),
        ]),
      }),
      submitted,
    ],
    claims: [],
    ledger: ledgerOf(),
    know: EMPTY_KNOWLEDGE,
    titleOf: () => null,
    hide: (text: string) => text,
  })
  if (view.state !== 'ok') throw new Error(view.state)
  expect([view.playbook, view.reads, view.broken]).toEqual([null, [], []])
  expect(said(view.norms)).toEqual(['需要人核对', '由程序核：必填项'])
})

test('写坏了没带上的规范：哪一条、哪一处都给出来', () => {
  const view = taskKnowledgeView({
    task: task(),
    events: [
      event(1, 'task.created', 't-1', {
        contract: {},
        knowledge: fixed([], { norms_broken: [{ id: 'norms/bad', problem: '少了生效日期' }] }),
      }),
    ],
    claims: [],
    ledger: ledgerOf(),
    know: EMPTY_KNOWLEDGE,
    titleOf: () => null,
    hide: (text: string) => text,
  })
  expect(view.state === 'ok' && view.broken).toEqual([
    { id: 'norms/bad', title: null, problem: '少了生效日期' },
  ])
})
