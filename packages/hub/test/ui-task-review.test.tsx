import { describe, expect, test } from 'bun:test'
import type { PlatformSignOffStatus, SubmissionView, TaskView } from '@raindown/core'
import { fragment } from '../src/ui/render.ts'
import { TaskKnowledge } from '../src/ui/task-about-view.tsx'
import type { NormOutcome, TaskKnowledgeView, TaskNormView } from '../src/ui/task-knowledge.ts'
import {
  currentSubmission,
  TaskReview,
  type TaskReviewModel,
  taskSignOff,
} from '../src/ui/task-review-view.tsx'
import { type WaitingFacts, waitingAsk } from '../src/ui/waiting-ask.ts'
import { tidyHtml } from './tidy-html.ts'
import { visibleText, webWordingProblems } from './web-wording.ts'

/** 任务页和看板清单共用的"交了什么、检查、签收条"，和"要你做什么"（redesign-web-ui D5、D6）。 */

const sub = (id: string, o: Partial<SubmissionView> = {}) =>
  ({
    submission_id: id,
    summary: '第一行\n第二行',
    fields: [
      { name: 'output', type: 'text', text: '见文档' },
      {
        name: 'proof',
        type: 'evidence',
        refs: [
          { kind: 'url', ref: 'https://example.test/a' },
          { kind: 'url', ref: 'javascript:alert(1)' },
        ],
      },
    ],
    checks: [
      { index: 0, checker: 'required_fields', phase: 'intake', outcome: 'pass' },
      {
        index: 1,
        checker: 'human_confirm',
        phase: 'review',
        outcome: 'needs_human',
        prompt: '看语气',
      },
      { index: 2, checker: 'hub_probe', phase: 'review', outcome: 'pending' },
    ],
    state: 'pending',
    decision: null,
    ...o,
  }) as SubmissionView
const model = (o: Partial<TaskReviewModel> = {}): TaskReviewModel => ({
  task: {
    id: 't_a',
    status: 'verifying',
    contract: { kind: 'delivery', owner_sign_off: true },
    deliverable: { spec: { fields: [{ name: 'output', label: '产出' }], checks: [] } },
  } as unknown as TaskView,
  stage: 'waiting-human-review',
  submissions: [sub('s-1', { state: 'returned' }), sub('s-2')],
  pending: 's-2',
  evidence: null,
  external: false,
  knowledge: null,
  why: 'owner_sign_off',
  entry_titles: new Map(),
  reviews: null,
  review_task: null,
  sign_off: null,
  decision: null,
  names: new Map(),
  ...o,
})
const review = (m: TaskReviewModel) =>
  tidyHtml(fragment(<TaskReview model={m} sub={currentSubmission(m) as SubmissionView} />))
const bar = (m: TaskReviewModel, fields?: Record<string, string>) =>
  tidyHtml(fragment(taskSignOff(m, fields)))

describe('交了什么、检查', () => {
  test('用到的知识和里面的问题：有标题的链到条目，已经不在的只写标识；没写就没有这两项', () => {
    const knowledge = {
      used: ['internal/a', 'internal/gone'],
      problems: [
        { kind: 'outdated' as const, id: 'internal/a', note: '期限改成 14 天了' },
        { kind: 'missing' as const, note: '没有写发票怎么开' },
      ],
    }
    const html = review(
      model({
        submissions: [sub('s-2', { fields: [], knowledge })],
        entry_titles: new Map([['internal/a', '退款怎么处理']]),
      }),
    )
    const text = visibleText(html)
    for (const words of [
      '用到的知识',
      '退款怎么处理',
      'internal/gone',
      '过时了：期限改成 14 天了',
      '缺一条：没有写发票怎么开',
    ])
      expect(text).toContain(words)
    expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual([
      '/ui/knowledge/entry/internal/a',
      '/ui/knowledge/entry/internal/a',
    ])
    expect(review(model())).not.toContain('data-knowledge')
    // 来自外部的任务：说明和其他内容一起折起来。
    expect(review(model({ external: true, submissions: [sub('s-2', { knowledge })] }))).toMatch(
      /data-external="true"[\s\S]*期限改成 14 天了/,
    )
  })

  test('当前待签收的那份：内容、检查、为什么要你看；只有网址做成链接', () => {
    const html = review(model())
    const text = visibleText(html)
    for (const words of ['第一行\n第二行', '产出', '见文档', '必填的都交了', '要你确认：看语气'])
      expect(text).toContain(words)
    expect(html).toContain('data-submission-id="s-2"')
    expect(html).toContain('data-why="owner_sign_off"')
    expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual([
      'https://example.test/a',
    ])
    expect(webWordingProblems(html)).toEqual([])
  })

  const KNOWLEDGE: TaskKnowledgeView = {
    state: 'ok',
    playbook: null,
    reads: [],
    norms: [],
    omitted: 0,
    broken: [],
    skills: [],
    earlier: [],
  }
  const norm = (id: string, text: string, outcome: NormOutcome): TaskNormView => ({
    id,
    title: null,
    version: 1,
    effective_on: '2026-12-01',
    text,
    outcome,
    now: 'same',
  })

  test('没带规范、规范漏带、写坏了没带上：签收前在检查里写明；不等你签收时不写', () => {
    const none: TaskKnowledgeView = { state: 'unavailable' }
    const some = {
      ...KNOWLEDGE,
      omitted: 2,
      broken: [{ id: 'norms/bad', title: null, problem: '少了生效日期' }],
    }
    expect(visibleText(review(model({ knowledge: none })))).toContain('这张任务没带规范')
    const said = review(model({ knowledge: some }))
    expect(visibleText(said)).toMatch(/有 2 条 *规范 *太长，没放进这张任务/)
    expect(visibleText(said)).toMatch(
      /规范 *norms\/bad *没带进这张任务，做的人没看到：少了生效日期/,
    )
    // 点得过去改。
    expect(said).toContain('href="/ui/knowledge/entry/norms/bad"')
    for (const m of [
      model(),
      model({ knowledge: KNOWLEDGE }),
      model({ knowledge: none, pending: null }),
    ])
      expect(review(m)).not.toContain('data-knowledge-warning')
  })

  test('来自外部的折起来，里面不做链接', () => {
    const html = review(model({ external: true }))
    expect(html.indexOf('<details')).toBeLessThan(html.indexOf('见文档'))
    expect(html).toContain('来自外部的内容，点开查看')
    expect(html).not.toContain('href=')
  })

  test('自动检查写最新的一次，能再查；没核过的规范、没交的审查只在待签收时写', () => {
    const o: Partial<TaskReviewModel> = {
      evidence: { submission_id: 's-2', attempt: 2, outcome: 'fail', text: '没通过' },
      names: new Map([['editor', '编辑']]),
      knowledge: {
        ...KNOWLEDGE,
        norms: [
          norm('norms/a', '写明来源', { kind: 'remind' }),
          norm('norms/b', '程序查的', { kind: 'program', done: true }),
          norm('norms/c', '核过的', { kind: 'review', role: 'editor', state: 'met', why: '有' }),
          norm('norms/d', '还在等的', { kind: 'review', role: 'editor', state: 'waiting' }),
          norm('norms/e', '没做到的', {
            kind: 'review',
            role: 'editor',
            state: 'unmet',
            why: '第三段没写',
          }),
        ],
      },
      reviews: [
        { submission_id: 's-2', nth: 2, lines: [{ kind: 'waiting', actor: null, task: 't_r' }] },
      ],
    }
    const html = review(model(o))
    const text = visibleText(html)
    expect(text).toContain('自动检查：没通过（第 2 次）')
    expect(text).not.toContain('自动检查：已安排')
    expect(html).toContain('action="/ui/tasks/t_a/evidence"')
    for (const said of ['写明来源', '只提醒，不核对', '还在等的', '等 编辑 核'])
      expect(text).toContain(said)
    expect(text).toMatch(/由 编辑 核过，没做到\s*第三段没写/)
    for (const checked of ['程序查的', '核过的']) expect(text).not.toContain(checked)
    expect(text).toContain('审查还没交，你可以现在签收')

    const done = review(model({ ...o, pending: null }))
    for (const gone of ['data-form="evidence"', 'data-norm', 'data-review-pending', 'data-why'])
      expect(done).not.toContain(gone)
  })

  test('复核的角色写的理由：来自外部的任务里标明来源、收起来，和结果正文一样', () => {
    const unmet = norm('norms/e', '写明来源', {
      kind: 'review',
      role: 'editor',
      state: 'unmet',
      why: '第三段没写',
    })
    const k = { ...KNOWLEDGE, norms: [unmet] }
    const names = new Map([['editor', '编辑']])
    const inside = /data-external="true"(?:(?!<\/details>)[\s\S])*第三段没写/
    for (const html of [
      review(model({ external: true, knowledge: k, names })),
      tidyHtml(fragment(<TaskKnowledge k={k} names={names} now={0} external />)),
    ]) {
      expect(html).toMatch(inside)
      expect(visibleText(html)).toContain('由 编辑 核过，没做到')
    }
    for (const html of [
      review(model({ knowledge: k, names })),
      tidyHtml(fragment(<TaskKnowledge k={k} names={names} now={0} external={false} />)),
    ]) {
      expect(html).not.toMatch(inside)
      expect(visibleText(html)).toContain('第三段没写')
    }
  })

  test('以前那份结果带着它自己的复核结论，不带现在的', () => {
    const unmet: NormOutcome = { kind: 'review', role: 'editor', state: 'unmet', why: '第三段没写' }
    const html = review(
      model({
        submissions: [sub('s-1', { state: 'returned' })],
        pending: null,
        knowledge: {
          ...KNOWLEDGE,
          norms: [norm('norms/e', '写明来源', { kind: 'review', role: 'editor', state: 'before' })],
          earlier: [
            { submission_id: 's-1', norms: [norm('norms/e', '写明来源', unmet)] },
            { submission_id: 's-0', norms: [norm('norms/f', '更早的', unmet)] },
          ],
        },
        names: new Map([['editor', '编辑']]),
      }),
    )
    expect(visibleText(html)).toContain('由 编辑 核过，没做到')
    expect(html).not.toContain('交了以后由')
    expect(html).not.toContain('norms/f')
  })

  test('平台上已经同意了：写到哪一步了', () => {
    const sign_off = {
      platform: '示例平台',
      last_read_at: '2026-12-24T05:05:00.000Z',
      problem: null,
      state: 'confirming',
    } as PlatformSignOffStatus
    const html = review(model({ sign_off }))
    expect(html).toContain('data-platform-sign-off="confirming" data-agreed="true"')
    expect(visibleText(html)).toContain('不用再签收')
  })

  test('审查任务交了就结束：不列要人确认的，也没有签收条', () => {
    const m = model({ review_task: { task: 't_o', submission_id: 's-0', closed: null } })
    expect(review(m)).not.toContain('needs_human')
    expect(taskSignOff(m)).toBeNull()
  })
})

describe('签收条', () => {
  test('签收和退回同一个备注框，带上结果单编号和另外给的字段；没有要签收的就没有', () => {
    const html = bar(model(), { _back: 'list' })
    expect(html).toContain('action="/ui/tasks/t_a/accept"')
    expect(html).toContain('formaction="/ui/tasks/t_a/return"')
    expect(html.match(/<textarea/g)).toHaveLength(1)
    expect(html).toContain('name="_note"')
    expect(html).toContain('name="_submission" value="s-2"')
    expect(html).toContain('name="_back" value="list"')
    expect(html).not.toContain('_evidence')
    expect(taskSignOff(model({ pending: null }))).toBeNull()
  })

  test('检查没通过：要另外勾选，带上第几次和状态；通过了不用', () => {
    const evidence = { submission_id: 's-2', attempt: 2, outcome: 'fail', text: '没通过' } as const
    const html = bar(model({ evidence }))
    expect(html).toContain('name="_evidence_ack" value="yes"')
    expect(html).toContain('name="_evidence_attempt" value="2"')
    expect(html).toContain('name="_evidence_outcome" value="fail"')
    expect(bar(model({ evidence: { ...evidence, outcome: 'pass' } }))).not.toContain('_evidence')
  })

  test('没成功时回填写过的字和原因，只对同一份结果单', () => {
    const decision = {
      kind: 'return',
      submission_id: 's-2',
      text: '少了截图',
      problem: '退回原因太长',
    } as const
    expect(bar(model({ decision }))).toMatch(/>少了截图<\/textarea>[\s\S]*退回原因太长/)
    expect(bar(model({ decision: { ...decision, submission_id: 's-1' } }))).not.toContain(
      '少了截图',
    )
  })
})

test('等你的一条要你做什么', () => {
  const ask = (o: Partial<WaitingFacts>) => {
    const a = waitingAsk({ stage: null, note: null, blocked_reason: null, sign_off: null, ...o })
    return `${a.reason} ${a.go}`
  }
  const on = (state: PlatformSignOffStatus['state']) =>
    ({ platform: 'x', last_read_at: null, problem: null, state }) as PlatformSignOffStatus
  const review = 'waiting-human-review'
  expect(ask({ stage: review })).toBe('看结果 去看')
  expect(ask({ stage: review, sign_off: on('asked') })).toBe('看结果 去看')
  expect(ask({ stage: review, sign_off: on('confirming') })).toBe('你已同意，正在核对 去看')
  expect(ask({ stage: review, sign_off: on('evidence_failed') })).toBe('看结果 去看')
  expect(ask({ stage: 'waiting-human-answer', blocked_reason: 'question' })).toBe('在问你 去回答')
  expect(ask({ stage: 'waiting-human-answer', blocked_reason: 'other' })).toBe('卡住了 去处理')
  expect(ask({ stage: 'waiting-human-reassign' })).toBe('领取到期了 去安排')
  expect(ask({ stage: 'waiting-human-reassign', note: '通知后没人来领' })).toBe('没人来领 去安排')
  expect(ask({ stage: 'unclaimed', asked_on_platform: true })).toBe('平台上在问你 去看')
})
