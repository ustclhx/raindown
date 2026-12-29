import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fail, type LedgerEvent, ok } from '@raindown/core'
import { createReviewTrigger } from '../src/automation/review.ts'
import { createDeliveryService } from '../src/delivery/service.ts'
import { observationBriefInput } from '../src/ledger/observation-brief.ts'
import { openLedger } from '../src/ledger/store.ts'
import { testApprovalUrl } from './ledger-helpers.ts'

test('取快照时权限变化或停机，不再写任务', async () => {
  const home = mkdtempSync(join(tmpdir(), 'waiting-'))
  const ledger = await openLedger(join(home, 'test.db'))
  try {
    let allowed = true
    let stopping = false
    const service = createDeliveryService({
      approvalUrl: testApprovalUrl,
      entry: null,
      ledger,
      home,
      workspaceExists: async () => true,
      stopping: () => stopping,
      knowledge: {
        async take() {
          allowed = false
          return { state: 'unavailable' }
        },
      },
    })
    const body = { workspace: 'ws/demo', goal: '核对收据' }
    const changed = await service.createTask(body, {
      caller: { kind: 'user' },
      recheck: async () => (allowed ? ok(null) : fail('failure', 'role_unavailable', '项目已变更')),
    })
    expect(!changed.ok && changed.error.code).toBe('role_unavailable')
    stopping = true
    const stopped = await service.createTask(body, { caller: { kind: 'user' } })
    expect(!stopped.ok && stopped.error.code).toBe('hub_busy')
  } finally {
    ledger.close()
    rmSync(home, { recursive: true, force: true })
  }
})
test('读取采样时新到的观察不计入已截取的历史', async () => {
  let total = 13
  const r = await observationBriefInput(
    {
      taskObservationCount: () => total,
      taskObservations: (_, limit) =>
        Array.from({ length: limit }, (_, i) => ({
          seq: 13 - i,
          at: new Date().toISOString(),
          kind: 'crossed',
          source: 'temp',
          subject_key: 'abc',
          samples: { lib: 'db', rows: [i + 1] },
        })),
    },
    'a',
    {
      id: 'aa',
      name: 'aa',
      owner: 'user',
      kind: 'automated',
      can: [],
      workspaces: ['ws/demo'],
      reads_external: false,
      claim_minutes: 120,
    },
    {
      async open() {
        total++
        return null
      },
    },
  )
  expect([r?.items.length, r?.total, total]).toEqual([10, 13, 14])
})

test('已经取快照的审查在停机后不再调用仍存在的自动化对象', async () => {
  let emit!: (event: LedgerEvent) => void
  let calls = 0
  let snapshots = 0
  const automation = {
    async takeKnowledge() {
      snapshots++
      return { state: 'unavailable' as const }
    },
    fireDelivered() {
      calls++
      return ok({ written: 1 })
    },
  }
  const trigger = createReviewTrigger({
    ledger: {
      subscribe(listener) {
        emit = listener
        return () => {}
      },
    },
    automation: () => automation,
    defer: (run) => run(),
  })
  trigger.start()
  emit({
    type: 'task.submitted',
    task_id: 'order',
    payload: { submission_id: 'receipt' },
  } as LedgerEvent)
  trigger.stop()
  await trigger.idle()
  expect([snapshots, calls]).toEqual([1, 0])
})

test('没有知识库也能从账本重建带规范和技能的交付任务', async () => {
  const home = mkdtempSync(join(tmpdir(), 'replay-pins-'))
  const ledger = await openLedger(join(home, 'db'))
  try {
    const dir = join(home, 'config', 'deliverables')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'general.yaml'),
      `title: 核对
fields:
  - {name: receipt, label: 单据, help: 填单号, type: text}
checks:
  - {checker: required_fields, params: {fields: [receipt]}}
  - {checker: human_confirm, params: {}}
`,
    )
    const service = createDeliveryService({
      approvalUrl: testApprovalUrl,
      entry: null,
      ledger,
      home,
      workspaceExists: async () => true,
      knowledge: {
        async take() {
          return {
            state: 'ok',
            commit: 'f'.repeat(40),
            notes: new Map(),
            norms_broken: [],
            norms: [
              {
                id: 'norms/count',
                header: {
                  title: '对账',
                  summary: '逐笔清点',
                  owner: 'user',
                  version: 1,
                  effective_on: '2020-01-01',
                },
                text: '每笔核对',
                digest: 'a'.repeat(64),
              },
            ],
            skills: new Map([
              [
                'check',
                {
                  name: 'check',
                  workspace: null,
                  pin: {
                    id: 'skills/check',
                    tree: 'b'.repeat(40),
                    version: null,
                    description: '核对单据',
                    workspace: 'ws/global',
                  },
                  run: null,
                },
              ],
            ]),
          }
        },
      },
    })
    const made = await service.createTask(
      { workspace: 'ws/demo', goal: '对账', skills: ['check'] },
      { caller: { kind: 'user' } },
    )
    if (!made.ok) throw new Error(made.error.message)
    if (!('task' in made.data)) throw new Error('该建成一张任务')
    const id = made.data.task.id
    const read = () => {
      const e = ledger.latestTaskEvent(id, 'task.created')
      if (e?.type !== 'task.created') throw new Error('缺少建单事件')
      return e.payload.knowledge
    }
    const before = read()
    expect([before?.norms[0]?.text, before?.skills[0]?.id]).toEqual(['每笔核对', 'skills/check'])
    expect(ledger.rebuild().ok).toBe(true)
    expect(ledger.getTask(id)?.id).toBe(id)
    expect(JSON.stringify(read())).toBe(JSON.stringify(before))
  } finally {
    ledger.close()
    rmSync(home, { recursive: true, force: true })
  }
})
