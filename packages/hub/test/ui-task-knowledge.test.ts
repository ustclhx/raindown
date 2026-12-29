import { describe, expect, test } from 'bun:test'
import {
  EMPTY_KNOWLEDGE,
  type KnowledgeSnapshot,
  type LedgerEvent,
  type TaskKnowledge,
  type TaskView,
} from '@raindown/core'
import {
  type NormReviewLedger,
  notChecked,
  onlyReminds,
  outcomeText,
  outcomeWhy,
  type TaskNormView,
  taskKnowledgeView,
} from '../src/ui/task-knowledge.ts'

/** 任务页"按哪几页做"的取值（add-playbook-pages P7、P10）：复核任务用账本里真实的形状写。 */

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

/** 一张复核任务：核哪几条，最后怎么样。 */
const review = (id: string, seq: number, norms: string[], end: [string, object] | null) => {
  const created = event(seq, 'task.created', id, {
    basis: { kind: 'norm_review', task: 't-1', submission_id: SUB },
    knowledge: fixed(norms.map((n) => pin(n, { kind: 'reviewer', role: 'editor' }))),
  })
  return [created, ...(end === null ? [] : [event(seq + 20, end[0], id, end[1])])]
}
const answers = (...list: [string, string][]): [string, object] => [
  'task.submitted',
  {
    submission_id: 's-r',
    fields: list.flatMap(([choice, text], i) => [
      { name: `n${i + 1}`, type: 'choice', choice },
      { name: `n${i + 1}_why`, type: 'text', text },
    ]),
  },
]
const ledgerOf = (...reviews: LedgerEvent[][]): NormReviewLedger => ({
  eventsBetween: (_type, _from, _to, _limit, after = 0) =>
    reviews.map((r) => r[0] as LedgerEvent).filter((e) => e.seq > after),
  taskEvents: (id) => reviews.find((r) => r[0]?.task_id === id) ?? [],
})

interface Given {
  events?: LedgerEvent[]
  ledger?: NormReviewLedger
  know?: KnowledgeSnapshot
  task?: TaskView
}
function viewOf(knowledge: TaskKnowledge | undefined, o: Given = {}) {
  const view = taskKnowledgeView({
    task: o.task ?? task(),
    events: [
      event(1, 'task.created', 't-1', knowledge === undefined ? {} : { knowledge }),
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
  test('自动完成的任务：角色核过的写谁核的和理由，提醒的写不核对', () => {
    const list = norms(
      fixed([
        REVIEWED('a'),
        pin('b', { kind: 'hint' }),
        pin('c', { kind: 'fields', fields: ['report'] }),
      ]),
      { ledger: ledgerOf(review('t-r', 6, ['a'], answers(['做到了', '第二段写了出处']))) },
    )
    expect(said(list)).toEqual(['由 编辑 核过，做到了', '只提醒，不核对', '由程序核过，已通过'])
    expect(outcomeWhy(list[0]?.outcome ?? null)).toBe('第二段写了出处')
    expect(list.filter(onlyReminds).map((n) => n.id)).toEqual(['norms/b'])
    expect(list.filter(notChecked)).toEqual([])
  })

  test('一张复核核几条时各对各的；没做到、核不了、还没核的说法不同', () => {
    const list = norms(fixed(['a', 'b', 'c', 'd'].map(REVIEWED)), {
      ledger: ledgerOf(
        review('t-r', 6, ['b', 'a'], answers(['没做到', '少了一处'], ['核不了', '看不到原文'])),
        review('t-s', 7, ['c'], null),
        review('t-u', 8, ['d'], ['task.cancelled', { reason: '到时间没有人来核' }]),
      ),
    })
    expect(said(list)).toEqual([
      '编辑 核不了',
      '由 编辑 核过，没做到',
      '等 编辑 核',
      '编辑 没核成：到时间没有人来核',
    ])
    expect(list.filter(notChecked).map((n) => n.id)).toEqual(['norms/a', 'norms/c', 'norms/d'])
  })

  test('只看核这一份结果的：以前那份的结论不算', () => {
    const again = event(30, 'task.submitted', 't-1', { submission_id: 's-2', fields: [] })
    const list = norms(fixed([REVIEWED('a')]), {
      events: [submitted, again],
      ledger: ledgerOf(review('t-r', 6, ['a'], answers(['做到了', '有']))),
    })
    expect(said(list)).toEqual(['没有安排 编辑 核'])
  })

  test('退回、重新排队、换手之后还没重交：回到交之前的说法；旧结论只跟着旧的那一份', () => {
    const pages = fixed([
      REVIEWED('a'),
      pin('b', { kind: 'hint' }),
      pin('c', { kind: 'fields', fields: ['report'] }),
    ])
    const ledger = ledgerOf(review('t-r', 6, ['a'], answers(['没做到', '第三段没写'])))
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
    expect(said(view.norms)).toEqual(['没有安排 编辑 核', '只提醒，不核对', '由程序核过，已通过'])
    expect(view.earlier.map((x) => x.submission_id)).toEqual([SUB])
  })

  test('角色写的理由和失败说明去掉控制符，和系统写的原因分开', () => {
    const dirty = '第三段\u202e没写\u0007'
    const list = norms(fixed(['a', 'b', 'c'].map(REVIEWED)), {
      ledger: ledgerOf(
        review('t-r', 6, ['a'], answers(['没做到', dirty])),
        review('t-s', 7, ['b'], ['task.failed', { message: dirty }]),
        review('t-u', 8, ['c'], ['task.cancelled', { reason: '到时间没有人来核' }]),
      ),
    })
    expect(list.map((n) => outcomeWhy(n.outcome))).toEqual(['第三段没写', '第三段没写', null])
    expect(said(list)[2]).toBe('编辑 没核成：到时间没有人来核')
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
