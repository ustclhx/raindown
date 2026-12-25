import { afterEach, expect, test } from 'bun:test'
import type { ProgressView } from '@raindown/core'
import { createSourceService } from '../src/data/sources.ts'
import { KB_ROLES } from './kb-diff-fixtures.ts'
import { outcomeEnv } from './outcomes-fixtures.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'
import { visibleText } from './web-wording.ts'

/** 项目页"等你"一节的每一条去哪、写谁（redesign-web-ui 2.3）。 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const PROJECT = '/ui/projects/product-res'

async function setup() {
  const asked: string[] = []
  const view = (): ProgressView => ({
    bots: [
      {
        id: 'demo-bot',
        name: '示例机器人',
        platform: '示例平台',
        last_success_at: '2026-12-20T02:00:00.000Z',
        problem: null,
        failing_since: null,
      },
    ],
    registrations_unreadable: false,
    items: asked.map((task_id, i) => ({
      id: `ask-${i}`,
      title: '平台上的事',
      state: 'needs_owner',
      updated_at: '2026-12-20T01:00:00.000Z',
      waiting_for: null,
      question: '用哪一版？',
      note: null,
      place: null,
      number: null,
      links: [],
      platform: '示例平台',
      bots: [{ id: 'demo-bot', name: '示例机器人' }],
      closed_at: null,
      task_id,
    })),
    not_shown: { needs_owner: 0, open: 0, closed: 0 },
  })
  const base = await outcomeEnv({ roles: true, extraRoles: KB_ROLES })
  const e = await uiEnv({
    base,
    ui: (o) => ({
      progress: { view: async () => view() },
      sources: {
        sources: createSourceService({
          home: o.home,
          tokens: o.tokens as NonNullable<typeof o.tokens>,
          store: () => base.obs,
          readsExternal: () => false,
          now: () => Date.now(),
        }),
        createProject: async () => {
          throw new Error('不建项目')
        },
        store: () => base.obs,
        prepareWrite: async () => () => {
          throw new Error('不上传')
        },
        keyFile: () => '',
      },
    }),
  })
  envs.push(e)
  return Object.assign(e, { ask: (id: string) => asked.push(id) })
}

const row = (html: string, attr: string, id: string) =>
  new RegExp(`<li[^>]*data-${attr}="${id}"[\\s\\S]*?</li>`).exec(html)?.[0] ?? ''
const hrefsOf = (html: string) => [
  ...new Set([...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1])),
]

test('只是平台上在问的去任务页开头，等签收的去操作区', async () => {
  const e = await setup()
  const todo = await e.create()
  const { task: review } = await e.verifying()
  e.ask(todo.id)
  e.ask(review.id)
  const { html } = await e.get(PROJECT)
  expect(visibleText(row(html, 'task', todo.id))).toContain('平台上在问你')
  expect(hrefsOf(row(html, 'task', todo.id))).toEqual([`/ui/tasks/${todo.id}`])
  expect(hrefsOf(row(html, 'task', review.id))).toEqual([`/ui/tasks/${review.id}#actions`])
})

test('建议写角色的名字，不写标识', async () => {
  const e = await setup()
  const made = await e.roleCall(7, 'POST', '/v1/suggestions', {
    workspace: 'ws/product-res',
    kind: 'task',
    task: { goal: '调长超时', assignee: 'bot' },
    why: '最近常超时',
    touches: ['config'],
  })
  expect(made.status).toBe(201)
  const { html } = await e.get(PROJECT)
  const text = visibleText(row(html, 'suggestion', made.body.data.suggestion.id))
  expect(text).toContain('两样都能 提的')
  expect(text).not.toContain('both')
})
