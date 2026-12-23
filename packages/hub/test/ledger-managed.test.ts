import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, policyVersion, taskView } from '@raindown/core'
import {
  completionDrafts,
  createTaskService,
  type EventInput,
  LEDGER_DDL,
  type LedgerStore,
  openLedger,
} from '../src/index.ts'
import { LEDGER_COLUMN_MIGRATIONS } from '../src/ledger/schema.ts'
import {
  anyRole,
  contract,
  contractInput,
  drafts,
  must,
  startTask,
  sys,
  tempLedger,
  WS,
} from './ledger-helpers.ts'

/** 托管任务的账本规则：任务分支只收一次、卡住字段与脱敏、回复的取件时间、旧库补列。 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

async function setup() {
  const l = await tempLedger()
  cleanups.push(l.cleanup)
  let n = 0
  const tasks = createTaskService({
    ledger: l.store,
    workspaceExists: (ref) => ref === WS,
    roles: anyRole,
    newTaskId: () => `t-managed-${++n}`,
  })
  const newTask = async (over: Parameters<typeof contractInput>[0] = {}) =>
    must(await tasks.createTask(contractInput(over), { actor: 'user' })).task
  return { store: l.store, newTask }
}

const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code)
const node = { actor: 'node:n1' }
const user = { actor: 'user' }

/** 写一次卡住（缺省为 worker 上报、仍持有租约的提问）。 */
const block = (store: LedgerStore, id: string, extra: Record<string, unknown> = {}) =>
  must(
    store.append(
      {
        ...drafts(id)['task.blocked'],
        payload: {
          reason: 'question',
          basis: 'reported',
          message: '用哪个方案？',
          lease_held: true,
          ...extra,
        },
      } as EventInput,
      node,
    ),
  )

const reply = (store: LedgerStore, id: string, reply_id: string) =>
  must(
    store.append(
      {
        type: 'task.replied',
        task_id: id,
        workspace: WS,
        payload: { reply_id, kind: 'text', text: '继续' },
      },
      user,
    ),
  )

const fetched = (id: string, reply_id: string, lease_id = `l-${id}-1`): EventInput => ({
  type: 'task.reply_fetched',
  task_id: id,
  workspace: WS,
  payload: { reply_id, lease_id },
})

const delivered = (id: string, reply_id: string): EventInput => ({
  type: 'task.unblocked',
  task_id: id,
  workspace: WS,
  payload: { reply_id },
})

/** 重建投影前后一致。 */
function expectRebuildStable(store: LedgerStore) {
  const before = store.snapshot({ includeSoft: false })
  must(store.rebuild())
  expect(store.snapshot({ includeSoft: false })).toEqual(before)
}

describe('任务分支上报', () => {
  const report = (store: LedgerStore, id: string, branch: string, actor = node) =>
    store.append(
      { task_id: id, workspace: WS, type: 'task.branch_reported', payload: { branch } },
      actor,
    )

  test('只收持有租约的节点报的，每个任务一次、之后不能改；重建一致', async () => {
    const { store, newTask } = await setup()
    const t = await newTask({ executor: 'codex-orca' })
    expect(code(report(store, t.id, 'ustclhx/t-1'))).toBe('invalid_transition')
    startTask(store, t.id)
    expect(code(report(store, t.id, 'ustclhx/t-1', { actor: 'node:other' }))).toBe(
      'invalid_lease_token',
    )
    expect(code(report(store, t.id, 'ustclhx/t-1', user))).toBe('invalid_lease_token')
    must(report(store, t.id, 'ustclhx/t-1'))
    expect(taskView.parse(store.getTask(t.id)).branch).toBe('ustclhx/t-1')
    expect(code(report(store, t.id, 'ustclhx/t-2'))).toBe('invalid_transition')
    expect(store.getTask(t.id)?.branch).toBe('ustclhx/t-1')
    expectRebuildStable(store)
  })

  test('不创建任务分支的执行器不能上报：工作目录当前分支不归任务所有', async () => {
    const { store, newTask } = await setup()
    for (const executor of ['fake', 'codex-exec', 'claude-sdk']) {
      const t = await newTask({ executor })
      startTask(store, t.id)
      const r = report(store, t.id, 'main')
      expect([executor, code(r)]).toEqual([executor, 'invalid_event'])
      if (!r.ok) expect(r.error.message).toContain('codex-orca')
      expect(taskView.parse(store.getTask(t.id)).branch).toBeNull()
    }
  })
})

describe('卡住时带上来的字段', () => {
  test('改动统计进入任务视图；改动统计入账前脱敏', async () => {
    const { store, newTask } = await setup()
    const t = await newTask()
    startTask(store, t.id)
    const secret = `ghp_${'Ab9'.repeat(12)}`
    const b = block(store, t.id, {
      reason: 'awaiting_approval',
      diff_stat: `README.md | 2 ++\n${secret}`,
    })
    const view = store.getTask(t.id)
    expect(view?.blocked).toMatchObject({ lease_held: true })
    expect(view?.blocked?.diff_stat).toContain('README.md | 2 ++')
    expect(JSON.stringify([view, b.payload]).includes(secret)).toBe(false)
    expect(taskView.parse(view)).toEqual(view as never)
    expectRebuildStable(store)
  })

  test('没带时视图里没有这些键；没写依据的提问按推断处理，重建后一样', async () => {
    const { store, newTask } = await setup()
    const t = await newTask()
    startTask(store, t.id)
    block(store, t.id, { basis: undefined })
    const blocked = store.getTask(t.id)?.blocked
    expect(blocked).not.toHaveProperty('diff_stat')
    expect(blocked?.basis).toBe('inferred')
    expectRebuildStable(store)
  })

  test('节点结束派工时提交的卡住：字段原样带入，改动统计截到 2000 字符', async () => {
    const { store, newTask } = await setup()
    const t = await newTask()
    startTask(store, t.id)
    const task = store.getManagedTask(t.id)
    const lease = store.activeLease(t.id)
    if (!task || !lease) throw new Error('缺少任务或租约')
    const base = { lease_token: 'x'.repeat(16), outcome: 'blocked' as const }
    const [plain] = completionDrafts(task, lease, {
      ...base,
      blocked_reason: 'question',
      message: '?',
    })
    expect(plain?.payload).not.toHaveProperty('diff_stat')
    const [blocked] = completionDrafts(task, lease, {
      ...base,
      blocked_reason: 'awaiting_approval',
      message: '等批准',
      diff_stat: 'y'.repeat(8192),
    })
    expect(blocked?.payload).toMatchObject({ lease_held: false })
    const { diff_stat = '' } = (blocked?.payload ?? {}) as { diff_stat?: string }
    expect(diff_stat).toHaveLength(2000)
    expect(diff_stat.endsWith('…')).toBe(true)
    must(store.append(blocked as EventInput, node))
    expect(store.getTask(t.id)?.blocked?.diff_stat).toBe(diff_stat)
  })
})

describe('回复的取件时间与送达', () => {
  async function replied() {
    const { store, newTask } = await setup()
    const t = await newTask()
    startTask(store, t.id)
    block(store, t.id)
    reply(store, t.id, 'r-1')
    return { store, id: t.id }
  }

  test('取件只由中枢记、租约要对得上、只记一次；取走后仍待送达，时间重建后不变', async () => {
    const { store, id } = await replied()
    expect(store.getReply('r-1')).not.toHaveProperty('fetched_at')
    expect(code(store.append(fetched(id, 'r-1'), node))).toBe('actor_mismatch')
    expect(store.append(fetched(id, 'r-1', 'l-other'), sys).ok).toBe(false)
    const event = must(store.append(fetched(id, 'r-1'), sys))
    expect(store.getReply('r-1')).toMatchObject({ state: 'pending', fetched_at: event.ts })
    expect(store.append(fetched(id, 'r-1'), sys).ok).toBe(false)
    expect(store.getTask(id)?.status).toBe('blocked')
    expectRebuildStable(store)
    expect(store.getReply('r-1')?.fetched_at).toBe(event.ts)
    must(store.append(delivered(id, 'r-1'), node))
    expect(store.getReply('r-1')?.state).toBe('delivered')
    expect(store.getTask(id)?.status).toBe('running')
  })

  test('已丢弃的回复，迟到的送达回执不能让任务恢复', async () => {
    const { store, id } = await replied()
    must(
      store.append(
        {
          type: 'task.reply_dropped',
          task_id: id,
          workspace: WS,
          payload: { reply_id: 'r-1', reason: 'round_closed', message: '回合已关闭' },
        },
        sys,
      ),
    )
    expect(store.append(delivered(id, 'r-1'), node).ok).toBe(false)
    expect(store.getReply('r-1')?.state).toBe('dropped')
    expect(store.getTask(id)?.status).toBe('blocked')
  })

  test('上一轮的回复送达后，同一条回执不能解开后来的新一轮卡住', async () => {
    const { store, id } = await replied()
    must(store.append(delivered(id, 'r-1'), node))
    block(store, id)
    expect(store.append(delivered(id, 'r-1'), node).ok).toBe(false)
    expect(store.getTask(id)?.status).toBe('blocked')
  })
})

describe('只能由中枢写的事件', () => {
  test('决策到期提醒只接受中枢写，不影响任务投影', async () => {
    const { store } = await setup()
    const e: EventInput = {
      type: 'decision.review_due',
      payload: { path: 'decisions/2026-10-26-x.md', review_date: '2026-10-26' },
    }
    for (const actor of ['user', 'claude', 'node:n1']) {
      expect([actor, code(store.append(e, { actor }))]).toEqual([actor, 'actor_mismatch'])
    }
    const before = store.snapshot({ includeSoft: false })
    must(store.append(e, sys))
    expect(store.snapshot({ includeSoft: false })).toEqual(before)
    expectRebuildStable(store)
  })
})

describe('旧库补列', () => {
  test.each([true, false])('旧库补列并写入（原有 resume_json：%s）', async (resume) => {
    const dir = mkdtempSync(join(tmpdir(), 'raindown-ledger-columns-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'ledger.db')
    // 从建表语句里去掉 tasks 与 replies 后加的列，造出一份更早的库。
    const added = LEDGER_COLUMN_MIGRATIONS.filter(
      (m) => ['tasks', 'replies'].includes(m.table) && (!resume || m.column !== 'resume_json'),
    )
    const ddl = ['tasks', 'replies'].reduce((sql, table) => {
      const names = added.filter((m) => m.table === table).map((m) => m.column)
      return sql.replace(
        new RegExp(`(CREATE TABLE IF NOT EXISTS ${table} \\()([\\s\\S]*?)(\\n\\);)`),
        (_all, head: string, body: string, tail: string) => {
          const lines = body
            .split('\n')
            .filter((line) => !names.includes(line.trim().split(/\s+/)[0] ?? ''))
          return `${head}${lines.join('\n').replace(/,\s*$/, '')}${tail}`
        },
      )
    }, LEDGER_DDL)
    const columns = (db: Awaited<ReturnType<typeof openDatabase>>, table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
    // 索引可能引用后加的列，建表时先跳过索引，打开时会补上。
    const old = await openDatabase(path)
    old.exec(ddl.replace(/CREATE (UNIQUE )?INDEX[\s\S]*?;/g, ''))
    expect(added.map((m) => m.column)).toEqual(
      expect.arrayContaining(['branch', 'worktree', 'mandate_json', 'fetched_at']),
    )
    expect(columns(old, 'tasks').includes('resume_json')).toBe(resume)
    for (const m of added) expect(columns(old, m.table)).not.toContain(m.column)
    old.close()

    const store = await openLedger(path)
    cleanups.push(() => store.close())
    const mandate = { created_by: 'hub', origin: 'hub', policy_version: policyVersion([]) }
    const id = 't-old'
    must(
      store.append(
        {
          task_id: id,
          workspace: WS,
          type: 'task.created',
          payload: { contract: contract({ executor: 'codex-orca' }), mandate },
        },
        sys,
      ),
    )
    startTask(store, id)
    must(
      store.append(
        {
          task_id: id,
          workspace: WS,
          type: 'task.branch_reported',
          payload: { branch: 'ustclhx/t-old', worktree: '/w/t-old' },
        },
        node,
      ),
    )
    expect(store.getTask(id)).toMatchObject({
      mandate,
      branch: 'ustclhx/t-old',
      worktree: '/w/t-old',
    })
    block(store, id)
    reply(store, id, 'r-old')
    expect(store.getReply('r-old')).not.toHaveProperty('fetched_at')
    must(store.append(fetched(id, 'r-old'), sys))
    expect(store.getReply('r-old')?.fetched_at).toBeString()
    const reopened = await openDatabase(path)
    for (const m of added) expect(columns(reopened, m.table)).toContain(m.column)
    reopened.close()
  })
})
