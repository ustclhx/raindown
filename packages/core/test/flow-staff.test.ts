import { describe, expect, test } from 'bun:test'
import {
  type FlowRole,
  graphPeople,
  type Posts,
  type StaffContext,
  staff,
  workspaceItems,
} from '../src/index.ts'
import { graphOf, pageGives } from './flow-def.ts'
import { role, WS } from './flow-sim.ts'

/** 步骤图加上岗位（add-playbook-flows F2、F3）：该做的有一处不合适就不能开始，候补不合适只写明。 */

const gives = pageGives({ plan: 'doc' })
const GRAPH = graphOf({
  kind: 'feature-plan',
  steps: [
    { id: 'draft', post: 'writer', do: '各写一份', copies: 2, different_models: true, gives },
    { id: 'merge', post: 'lead', do: '合成一稿', after: ['draft'], at_least: 1, gives },
    {
      ...{ id: 'check', post: 'reviewer', do: '复核', after: ['merge'], not_by: ['merge'] },
      ...{ other_model: ['merge'], gives: pageGives({ verdict: ['通过', '要改'] }) },
      back: { when: { verdict: '要改' } },
    },
  ],
  ...{ result: 'merge', checks: ['human_confirm'] },
})
const POSTS: Posts = { writer: ['aa', 'bb', 'ee'], lead: ['cc'], reviewer: ['dd', 'ee'] }
const ROLES = ['aa', 'bb', 'cc', 'dd', 'ee'].map((id) => role(id))
const change = (id: string, over: Partial<FlowRole>) =>
  ROLES.map((r) => (r.id === id ? { ...r, ...over } : r))
const make = (over: Partial<StaffContext> = {}) =>
  staff(GRAPH, { workspace: WS, posts: POSTS, broken: [], roles: ROLES, pages: {}, ...over })
const said = (over: Partial<StaffContext>) => {
  const { problems, notes } = make(over)
  return {
    problems: problems.map((p) => `${p.post} ${p.code} ${(p.who ?? []).join()}`),
    notes: notes.map((p) => `${p.post} ${p.code} ${(p.who ?? []).join()}`),
  }
}

test('要几份就用前几个，后面的是候补；要本人看的加在最后', () => {
  const made = make()
  expect([made.problems, made.notes]).toEqual([[], []])
  expect(made.definition).toMatchObject({
    places: {
      draft: { who: ['aa', 'bb'], backup: ['ee'], different_models: true },
      merge: { who: ['cc'] },
      check: { who: ['dd'], backup: ['ee'] },
    },
    limits: { hours: 24, parallel: 4 },
    result: 'merge',
  })
  expect(made.definition?.steps).toMatchObject([
    { id: 'draft', by: 'draft', post: 'writer', separate: true },
    { id: 'merge', by: 'merge', post: 'lead', after: ['draft'], at_least: 1 },
    { id: 'check', by: 'check', back: { when: { verdict: '要改' }, max: 2 } },
    { id: 'confirm', by: 'owner', after: ['check'], shows: 'merge.plan' },
  ])
  expect(graphPeople(GRAPH, POSTS).sort()).toEqual(['aa', 'bb', 'cc', 'dd', 'ee'])
})

test('岗位没人、人不够、写坏了：分别写明，一次列全', () => {
  const { posts, problems: broken } = workspaceItems({
    posts: { writer: ['aa'], reviewer: '找 dd' },
  })
  const { definition, problems } = make({ posts, broken })
  expect(definition).toBeNull()
  expect(problems.map((p) => [p.post, p.code])).toEqual([
    ['writer', 'post_short'],
    ['lead', 'post_missing'],
    ['reviewer', 'post_broken'],
  ])
  expect(problems.map((p) => p.message)).toEqual([
    expect.stringContaining('要 2 个人各做一份，现在只有 1 个'),
    expect.stringContaining('去项目的岗位里填上'),
    expect.stringContaining('写坏了：'),
  ])
})

test('岗位叫 constructor 也只认自己写的', () => {
  const graph = graphOf({
    kind: 'demo',
    steps: [{ id: 'a', post: 'constructor', do: '做', gives }],
  })
  const { problems } = staff(graph, {
    ...{ workspace: WS, broken: [] },
    posts: {},
    roles: ROLES,
    pages: {},
  })
  expect(problems.map((p) => p.code)).toEqual(['post_missing'])
})

describe('核人', () => {
  const cases: [string, Partial<StaffContext>, string][] = [
    ['不在了', { roles: ROLES.filter((r) => r.id !== 'cc') }, 'lead person_missing cc'],
    ['不能进项目', { roles: change('cc', { workspaces: [] }) }, 'lead person_workspace cc'],
    ['能派活', { roles: change('cc', { can: ['task_create'] }) }, 'lead person_dispatches cc'],
    ['自己核自己', { posts: { ...POSTS, reviewer: ['cc'] } }, 'reviewer same_person cc'],
    ['两份同一个模型', { roles: change('bb', { model: ' MODEL-aa ' }) }, 'writer model_same aa,bb'],
    [
      '和前面同一个模型',
      { roles: change('dd', { model: 'model-cc' }) },
      'reviewer model_same dd,cc',
    ],
    ['没填模型', { roles: change('aa', { model: undefined }) }, 'writer model_missing aa'],
    [
      '读不到这一步的页',
      { pages: { merge: [{ id: 'internal/rules', needs: ['ws/demo-rules'] }] } },
      'lead person_pages cc',
    ],
    [
      '前面有人能读外部内容，他不能',
      { roles: change('aa', { reads_external: true }) },
      'lead reads_external cc',
    ],
  ]
  for (const [what, over, want] of cases)
    test(what, () => {
      expect(said(over).problems).toContain(want)
      expect(make(over).definition).not.toBeNull()
    })

  test('候补换不上的也先提醒：没登记模型、和做另一份的同一个模型、后面要核它', () => {
    const cases: [string, Partial<StaffContext>, string][] = [
      ['没登记模型', { roles: change('ee', { model: undefined }) }, 'writer model_missing ee'],
      [
        '和另一份同一个模型',
        { roles: change('ee', { model: 'model-aa' }) },
        'writer model_same ee,aa',
      ],
      ['后面要核它', { posts: { ...POSTS, lead: ['cc', 'dd'] } }, 'lead same_person dd'],
      [
        '和核它的同一个模型',
        {
          posts: { ...POSTS, writer: ['aa', 'bb'], lead: ['cc', 'ee'], reviewer: ['dd'] },
          roles: change('ee', { model: 'model-dd' }),
        },
        'lead model_same ee,dd',
      ],
    ]
    for (const [what, over, want] of cases) {
      expect([what, said(over).notes]).toEqual([what, expect.arrayContaining([want])])
      expect([what, said(over).problems]).toEqual([what, []])
    }
  })

  test('候补不合适不挡开始，写在提醒里', () => {
    for (const roles of [
      change('ee', { workspaces: [] }),
      change('ee', { can: ['task_create'] }),
      change('ee', { reads_external: true }),
      ROLES.filter((r) => r.id !== 'ee'),
    ]) {
      const got = said({ roles })
      expect(got.problems).toEqual([])
      expect(got.notes.length).toBeGreaterThan(0)
      for (const n of got.notes) expect(n).toEndWith('ee')
    }
    expect(said({ posts: { ...POSTS, reviewer: ['dd', 'cc'] } })).toEqual({
      problems: [],
      notes: expect.arrayContaining(['reviewer same_person cc']) as never,
    })
  })

  test('几处一次全报，写显示名：重名的带标识，不在了的写标识', () => {
    const roles = ROLES.filter((r) => r.id !== 'cc').map((r) => ({
      ...r,
      name: ['aa', 'bb'].includes(r.id) ? '示例甲' : r.name,
      workspaces: r.id === 'bb' ? [] : r.workspaces,
    }))
    const messages = make({ roles }).problems.map((p) => p.message)
    expect(messages).toContain('岗位 lead：cc 不在了，换一个')
    expect(messages.join('\n')).toContain('示例甲（bb） 不能进这个项目')
  })
})
