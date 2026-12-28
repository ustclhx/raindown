import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DELIVERY_GOAL_MAX,
  deliverablesDir,
  ENTRY_DAILY_RELAYED_MAX,
  editWorkspaceEntry,
} from '@raindown/core'
import { createChatReal, credsOf } from './chat-real.ts'
import { codeIn, entryRig, HERE, OTHER } from './entry-rig.ts'
import { must } from './ledger-helpers.ts'

/** 使用者当面交代、总入口替着建的任务，和收权（add-conversation 4.4、4.5）。 */

setDefaultTimeout(30_000)

const closes: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})
const start = async (o: Parameters<typeof entryRig>[0] = {}) => {
  const s = await entryRig(o)
  closes.push(s.close)
  return s
}
type Rig = Awaited<ReturnType<typeof start>>
const madeBy = (s: Rig, r: Awaited<ReturnType<Rig['relay']>>) => {
  if (r.status >= 300) throw new Error(r.text)
  return s.store.taskEvents(r.body.data.task.id)
}

describe('口头交代', () => {
  test('来源、约定、通知由中枢写；不用使用者亲自看', async () => {
    const s = await start()
    const [event] = madeBy(s, await s.relay({ goal: '补昨天的日报' }))
    expect(event).toMatchObject({
      type: 'task.created',
      actor: 'role:demo-bot',
      payload: {
        contract: {
          goal: '补昨天的日报',
          assignee: 'aa',
          deliverable: 'general',
          owner_sign_off: false,
        },
        basis: { kind: 'relayed', entry: 'demo-bot' },
        wake_plan: { role: 'aa' },
      },
    })
    const [strict] = madeBy(s, await s.relay({ owner_sign_off: true }))
    expect(strict?.payload).toMatchObject({ contract: { owner_sign_off: true } })
  })

  test('写约定、负责人、只读、不用看、没写派给谁、没写重发号、名单外的：不建', async () => {
    const s = await start()
    must(await s.save({ can_send_to: ['aa', 'bb'] }))
    const cases: [Record<string, unknown>, string][] = [
      [{ deliverable: 'general' }, 'invalid_arguments'],
      [{ owner: 'user' }, 'invalid_arguments'],
      [{ readonly: true }, 'user_only'],
      [{ owner_sign_off: false }, 'user_only'],
      [{ basis: { kind: 'relayed', entry: 'demo-bot' } }, 'invalid_arguments'],
      [{ provenance: { external: false } }, 'invalid_arguments'],
      [{ assignee: undefined }, 'invalid_arguments'],
      [{ idempotency_key: undefined }, 'invalid_arguments'],
      [{ assignee: 'cc' }, 'invalid_arguments'],
      [{ assignee: 'nobody' }, 'invalid_arguments'],
      [{ assignee: 'demo-bot' }, 'invalid_arguments'],
      [{ goal: '长'.repeat(DELIVERY_GOAL_MAX + 1) }, 'task_too_long'],
    ]
    for (const [more, code] of cases) {
      const r = await s.nothing(() => s.relay(more))
      expect([more, codeIn(r)]).toEqual([more, code])
    }
    const other = await s.relay({ assignee: 'cc' })
    const none = await s.relay({ assignee: 'nobody' })
    expect(other.text).toBe(none.text)
  })

  test('同一个号换了要求、项目或派给谁：不建，写明号用过；一样的拿回原来那张', async () => {
    const s = await start()
    must(await s.save({}, OTHER))
    const first = { goal: '补昨天的日报', idempotency_key: 'k' }
    const made = await s.relay(first)
    expect(made.status).toBeLessThan(300)
    for (const more of [
      { goal: '补前天的日报' },
      { assignee: 'cc' },
      { workspace: OTHER },
      { owner_sign_off: true },
      { context: ['还有这个'] },
    ])
      expect(codeIn(await s.nothing(() => s.relay({ ...first, ...more })))).toBe(
        'idempotency_conflict',
      )
    // 领走、做完以后重发，返回里仍是建成时的样子：后来怎样了不告诉它。
    const { id } = made.body.data.task
    must(await s.bot.startTask(id))
    const again = await s.nothing(() => s.relay(first))
    expect(again.body.data).toEqual({ ...made.body.data, created: false })
  })

  test('先核权限，再认重发号，最后看张数', async () => {
    const s = await start()
    const first = { goal: '第一张', idempotency_key: 'k' }
    const made = await s.relay(first)
    for (let i = 1; i < ENTRY_DAILY_RELAYED_MAX; i++) madeBy(s, await s.relay())
    const again = await s.nothing(() => s.relay(first))
    expect(again.body.data.task.id).toBe(made.body.data.task.id)
    const full = await s.nothing(() => s.relay())
    expect([codeIn(full), full.body.error?.message]).toEqual([
      'dispatch_limit',
      expect.stringContaining('请使用者直接派'),
    ])
    must(await s.save({ paused: true }))
    expect(codeIn(await s.nothing(() => s.relay(first)))).toBe('not_entry')
    await s.env.create({ workspace: HERE, assignee: 'aa' })
  })
})

describe('只有总入口能派', () => {
  test('没设、暂停了、换了人：不建，写明怎么设；设好就能建', async () => {
    const s = await start()
    s.role('dd', { can: ['task_create'] })
    const changes: [() => unknown, () => unknown][] = [
      [() => s.save({ role: null }), () => s.save()],
      [() => s.save({ paused: true }), () => s.save()],
      [() => s.save({ role: 'dd' }), () => s.save()],
    ]
    for (const [off, on] of changes) {
      await off()
      const r = await s.nothing(() => s.relay())
      expect(codeIn(r)).toBe('not_entry')
      await on()
      madeBy(s, await s.relay())
    }
    must(await s.save({ role: null }))
    expect((await s.relay()).body.error?.message).toContain('总入口')
  })

  test('备料的时候撤了、换了约定：写之前再核一次，不建', async () => {
    let during: (() => unknown) | null = null
    let calls = 0
    const s = await start({
      wrap: (real) => ({
        ...real,
        mayCreate(...a) {
          const r = real.mayCreate(...a)
          if (++calls === 1) during?.()
          return r
        },
      }),
    })
    const file = join(s.env.home, 'config', 'workspaces', 'demo-app.yaml')
    const before = readFileSync(file, 'utf8')
    const general = join(deliverablesDir(s.env.home), 'general.yaml')
    writeFileSync(
      join(deliverablesDir(s.env.home), 'plain.yaml'),
      readFileSync(general, 'utf8').replace('name: general', 'name: plain'),
    )
    const set = (next: Parameters<typeof editWorkspaceEntry>[1]) => () =>
      writeFileSync(file, editWorkspaceEntry(before, next) as string)
    const cases: [() => unknown, string][] = [
      [set(null), 'not_entry'],
      [set({ role: 'dd' }), 'not_entry'],
      [set({ role: 'demo-bot', paused: true }), 'not_entry'],
      [set({ role: 'demo-bot', can_send_to: ['cc'] }), 'invalid_arguments'],
      [set({ role: 'demo-bot', deliverable: 'plain' }), 'hub_busy'],
      [() => s.role('demo-bot', { can: [] }), 'role_unavailable'],
      [() => s.role('aa', { workspaces: [OTHER] }), 'invalid_arguments'],
    ]
    for (const [change, code] of cases) {
      calls = 0
      during = change
      const r = await s.nothing(() => s.relay())
      expect([r.text, codeIn(r)]).toEqual([r.text, code])
      during = null
      writeFileSync(file, before)
      s.role('demo-bot', {})
      s.role('aa', {})
    }
    madeBy(s, await s.relay())
  })

  test('约定不在了：设置写明，建不了', async () => {
    const s = await start()
    rmSync(join(deliverablesDir(s.env.home), 'general.yaml'), { force: true })
    rmSync(join(deliverablesDir(s.env.home), 'general.yml'), { force: true })
    const now = await s.entry.setting(HERE)
    expect(now?.problem?.code).toBe('deliverable_missing')
    expect(codeIn(await s.nothing(() => s.relay()))).toBe('not_entry')
  })
})

test('没装上总入口的（线上现在的样子）：开了能力的角色照旧能建，选约定、写负责人都照旧', async () => {
  const s = await createChatReal()
  closes.push(s.close)
  const r = await s.env.roleCall(credsOf('demo-bot')[0], 'POST', '/v1/delivery-tasks', {
    workspace: HERE,
    goal: '照旧建',
    deliverable: 'general',
    owner: 'user',
  })
  if (r.status >= 300) throw new Error(r.text)
  const [event] = s.env.store.taskEvents(r.body.data.task.id)
  expect(event?.payload).not.toHaveProperty('basis')
})
