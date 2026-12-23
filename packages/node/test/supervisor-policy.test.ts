import { afterEach, describe, expect, test } from 'bun:test'
import type { TaskView } from '@raindown/core'
import { type Bench, bench } from './harness.ts'

/**
 * add-m1-supervisor 2.6：没有放行规则时 supervisor 的 task_create_managed 走审批（blocked awaiting_approval，用户批准后继续），
 * 有 supervisor 建任务的 auto 规则时自动放行。端到端：真实中枢路由（policy/check + 真实 decide）+ 节点 + fake 执行器。
 */

let current: Bench | undefined
afterEach(async () => {
  await current?.close()
  current = undefined
})

const realWait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function settle(b: Bench, id: string, pred: (t: TaskView) => boolean, what: string) {
  for (let i = 0; i < 600; i++) {
    const t = b.task(id)
    if (pred(t)) return t
    await b.clock.advance(200)
    await realWait(2)
  }
  throw new Error(`等待超时（${what}）：${b.task(id).status} ${b.types(id).join(',')}`)
}

/** 放行 supervisor 建任务的规则。 */
const RULE = '- scope: supervisor\n  action: task.create\n  level: auto\n'

async function run(policiesYaml: string) {
  const b = await bench({ policiesYaml, precheckTimeoutMs: 3_600_000 }, 60)
  current = b
  // 唤醒任务只能由中枢（hub）创建；这里只关心 supervisor 角色的 task_create_managed 请求如何判定。
  const r = await b.tasks.createTask(
    {
      goal: '拆任务',
      workspace: 'ws/demo',
      role: 'supervisor',
      executor: 'fake',
      cwd: b.home,
      inputs: {
        fake: {
          script: [{ do: 'approval', tool: 'mcp__raindown__task_create_managed' }],
          message: '完成',
        },
      },
    },
    { actor: 'hub' },
  )
  if (!r.ok) throw new Error(r.error.message)
  await b.clock.advance(0)
  return { b, id: r.data.task.id }
}

const decided = (b: Bench, id: string) =>
  b.events(id).filter((e) => e.type === 'policy.decided')[0]?.payload as
    | { level: string }
    | undefined

describe('supervisor 建任务的策略规则（2.6）', () => {
  test('没有规则：task_create_managed 进入审批，用户批准后继续', async () => {
    const { b, id } = await run('')
    const t = await settle(b, id, (t) => t.status === 'blocked', 'blocked')
    expect(t.blocked?.reason).toBe('awaiting_approval')
    expect(decided(b, id)?.level).not.toMatch(/^auto/)
    const r = await b.api<{ ok: boolean }>('POST', `/v1/tasks/${id}/reply`, { kind: 'approve' })
    expect(r.ok).toBe(true)
    await settle(b, id, (t) => t.status === 'done', 'done')
  })

  test('有规则时自动放行，不进入 blocked', async () => {
    const { b, id } = await run(RULE)
    await settle(b, id, (t) => t.status === 'done', 'done')
    expect(b.types(id)).not.toContain('task.blocked')
    expect(decided(b, id)?.level).toBe('auto')
  })
})
