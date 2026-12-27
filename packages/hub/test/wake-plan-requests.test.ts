import { afterEach, describe, expect, test } from 'bun:test'
import type { LedgerEvent } from '@raindown/core'
import { WS } from './delivery-fixtures.ts'
import { type UiEnv, uiEnv } from './ui-fixtures.ts'

/**
 * 叫醒计划只能由中枢盖上（add-bot-access D8；task-ledger "请求里夹带叫醒计划"）。建任务、重试、换手
 * 三个接口的请求模式保持严格，夹带 `wake_plan` 一律按请求格式错误拒绝、账本序号不变；网页的建任务与换手
 * 表单把它当不认识的项拒绝，重试表单不读内容（多带的项被丢掉，写进账本的事件没有计划）。
 * 操作输入与命令行选项在 `cli/test/wake-plan-inputs.test.ts`。
 */

const envs: UiEnv[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const PLAN = { role: 'bot', pickup_minutes: 5 }
const hasPlan = (events: LedgerEvent[]) => events.some((e) => 'wake_plan' in (e.payload as object))

async function setup() {
  const e = await uiEnv({ roles: true })
  envs.push(e)
  return e
}

/** bot 领取并报失败，任务进入可重试的失败。 */
async function failedByBot(e: UiEnv, id: string) {
  const claimed = await e.roleCall(2, 'POST', `/v1/tasks/${id}/claim`, {})
  expect(claimed.status).toBe(200)
  const claimId = claimed.body.data.claim.claim_id as string
  const failed = await e.roleCall(2, 'POST', `/v1/tasks/${id}/report`, {
    claim_id: claimId,
    status: 'failed',
    summary: '做不下去',
    reason: '缺权限',
  })
  expect(failed.status).toBe(200)
}

describe('接口请求里夹带叫醒计划', () => {
  test('建任务、重试、放回：带 wake_plan 都 400 invalid_arguments、账本序号不变；去掉后成功，写入的事件没有计划', async () => {
    const e = await setup()
    const api = (path: string, body: Record<string, unknown>) => e.e.post(path, body)

    // 建任务。
    let count = e.eventCount()
    const bad = await api('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: WS,
      assignee: 'bot',
      wake_plan: PLAN,
    })
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'invalid_arguments'])
    expect(e.eventCount()).toBe(count)
    const created = await api('/v1/delivery-tasks', {
      goal: '整理反馈',
      workspace: WS,
      assignee: 'bot',
    })
    expect(created.status).toBe(201)
    const id = created.body.data.task.id as string

    // 本人重试。
    await failedByBot(e, id)
    count = e.eventCount()
    const badRetry = await api(`/v1/tasks/${id}/retry`, { wake_plan: PLAN })
    expect([badRetry.status, badRetry.body.error?.code]).toEqual([400, 'invalid_arguments'])
    expect(e.eventCount()).toBe(count)
    const retried = await api(`/v1/tasks/${id}/retry`, {})
    expect(retried.status).toBe(200)
    expect(e.store.getTask(id)?.status).toBe('queued')

    // 本人放回待领。
    const again = await e.roleCall(2, 'POST', `/v1/tasks/${id}/claim`, {})
    const seen = again.body.data.claim.claim_id as string
    count = e.eventCount()
    const release = { mode: 'release', seen_claim_id: seen, stop_confirmed: true }
    const badRelease = await api(`/v1/tasks/${id}/handoff`, { ...release, wake_plan: PLAN })
    expect([badRelease.status, badRelease.body.error?.code]).toEqual([400, 'invalid_arguments'])
    expect(e.eventCount()).toBe(count)
    const released = await api(`/v1/tasks/${id}/handoff`, release)
    expect(released.status).toBe(200)
    expect(e.store.getTask(id)?.status).toBe('queued')

    // 三种入队事件都写进去了，都没有计划。
    const events = e.store.taskEvents(id)
    const types = events.map((ev) =>
      ev.type === 'task.handed_off' ? `${ev.type}:${ev.payload.mode}` : ev.type,
    )
    for (const t of ['task.created', 'task.requeued', 'task.handed_off:release']) {
      expect(types.includes(t)).toBe(true)
    }
    expect(hasPlan(events)).toBe(false)
  })
})

describe('网页表单里夹带叫醒计划', () => {
  test('新建任务与换手表单多一项 wake_plan 被拒、账本不变；重试表单多带的项被丢掉；正向对照照常成功', async () => {
    const e = await setup()
    // 新建任务。
    const fields = { workspace: WS, goal: '整理反馈', deliverable: 'general' }
    let count = e.eventCount()
    const bad = await e.post(
      '/ui/tasks',
      { ...fields, wake_plan: JSON.stringify(PLAN) },
      { handmade: true },
    )
    expect(bad.status).toBe(400)
    expect(e.eventCount()).toBe(count)
    const made = await e.post('/ui/tasks', fields)
    expect(made.status).toBe(303)
    expect(e.eventCount()).toBeGreaterThan(count)

    // 重试：指给 bot 的任务失败后，表单多带 wake_plan。
    const task = await e.create({ assignee: 'bot' })
    await failedByBot(e, task.id)
    const retried = await e.post(
      `/ui/tasks/${task.id}/retry`,
      {
        wake_plan: JSON.stringify(PLAN),
        'wake_plan.role': 'bot',
        'wake_plan.pickup_minutes': '5',
      },
      { handmade: true },
    )
    expect(retried.status).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('queued')

    // 换手：bot 再领，本人经表单放回时多带 wake_plan。
    const again = await e.roleCall(2, 'POST', `/v1/tasks/${task.id}/claim`, {})
    const seen = again.body.data.claim.claim_id as string
    const release = { mode: 'release', seen_claim_id: seen, stop_confirmed: 'yes' }
    count = e.eventCount()
    const badRelease = await e.post(
      `/ui/tasks/${task.id}/handoff`,
      {
        ...release,
        wake_plan: JSON.stringify(PLAN),
      },
      { handmade: true },
    )
    expect(badRelease.status).toBe(400)
    expect(e.eventCount()).toBe(count)
    const released = await e.post(`/ui/tasks/${task.id}/handoff`, release)
    expect(released.status).toBe(303)
    expect(e.store.getTask(task.id)?.status).toBe('queued')

    const events = e.store.taskEvents(task.id)
    expect(events.some((ev) => ev.type === 'task.requeued')).toBe(true)
    expect(events.some((ev) => ev.type === 'task.handed_off')).toBe(true)
    expect(hasPlan(events)).toBe(false)
  })
})
