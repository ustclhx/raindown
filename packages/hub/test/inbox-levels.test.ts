import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import {
  ENDPOINTS,
  type EventOf,
  INBOX_SOURCES,
  type InboxLevel,
  type InboxSource,
  PROBE_REQUIRED_DENY_ITEMS,
  parseInboxConfig,
  raindownPaths,
} from '@raindown/core'
import { bindInboxLevels, createInboxReactor, type LedgerStore, runHub } from '../src/index.ts'
import { createNodeService } from '../src/nodes/service.ts'
import { prCommentItem } from '../src/pr/comment-item.ts'
import { autoEnv, ROLE, triageRule } from './automation-fixtures.ts'
import { WS as DELIVERY_WS, deliveryEnv } from './delivery-fixtures.ts'
import { drafts, must, startTask, sys, tempLedger, WS } from './ledger-helpers.ts'
import { dec, outcomeEnv } from './outcomes-fixtures.ts'
import { cleanRoots, roleHome } from './roles-fixtures.ts'
import { createdDraft, minutes, overdueDraft } from './wake-ledger-fixtures.ts'

/**
 * `config/inbox.yaml` 的级别设置对每个来源都生效（inbox spec "默认分级"）。每行是一种会产生的条目：
 * 由真实的产生路径各做两次，没有设置时是默认级别，设置之后新条目跟着变。
 */

const cleanups: (() => void)[] = []
const roots: string[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
  cleanRoots(roots)
})

type Rules = Record<string, unknown>[]
const bind = (ledger: LedgerStore, levels: Rules) => {
  const config = must(parseInboxConfig({ levels }))
  expect(config.errors).toEqual([])
  bindInboxLevels(ledger, () => config)
}

/** 只靠账本事件就能触发的来源共用一个临时账本、反应器和一张进行中的任务 `t`。 */
const byLedger =
  (fire: (store: LedgerStore, on: { task_id: string; workspace: string }) => void) =>
  async (levels: Rules) => {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    bind(l.store, levels)
    const reactor = createInboxReactor({ ledger: l.store })
    cleanups.push(() => reactor.stop())
    reactor.start()
    must(l.store.append(drafts('t')['task.created'], { actor: 'user' }))
    startTask(l.store, 't')
    fire(l.store, { task_id: 't', workspace: WS })
    await reactor.idle()
    return l.store
  }

const retry = (by: 'user' | 'supervisor') =>
  byLedger((store, on) => {
    must(store.append({ ...on, type: 'task.failed', payload: { message: '放弃' } }, sys))
    must(
      store.append(
        {
          ...on,
          type: 'task.requeued',
          payload: { reason: 'manual', requested_by: by, retry_reason: '再试一次' },
        },
        { actor: by },
      ),
    )
  })

const outOfBand = (payload: Extract<EventOf<'task.out_of_band'>['payload'], unknown>) =>
  byLedger((store, on) => {
    must(store.append({ ...on, type: 'task.out_of_band', payload }, { actor: 'node:n1' }))
  })

const PROBE_NODE = { node_id: 'n-probe', hostname: 'host', version: '0', capabilities: [] }
const probeReport = (passed: boolean) => ({
  ran_at: passed ? '2026-11-09T00:00:00.000Z' : '2026-11-09T06:00:00.000Z',
  macos_version: '15.1',
  runs: [
    {
      executor: 'codex-exec',
      setting: 'danger-full-access',
      declared_layer: 'seatbelt',
      applied_layer: 'seatbelt',
      passed,
      items: PROBE_REQUIRED_DENY_ITEMS.map((item) => {
        const ok = passed || item !== 'read.hub_token'
        return { item, expected: 'deny', actual: ok ? 'deny' : 'allow', ok }
      }),
    },
  ],
})

interface Row {
  name: string
  source: InboxSource
  /** 同一来源有几种原因时只看这一种。 */
  reason?: string
  level: InboxLevel
  /** 照设置产生一条，返回账本。 */
  make: (levels: Rules) => Promise<LedgerStore>
}

/** `level` 是改成统一入口之前各处的级别，一处也不能变。 */
const ROWS: Row[] = [
  {
    name: '任务提问',
    source: 'task',
    reason: 'question',
    level: 'interrupt',
    make: byLedger((store) => {
      must(store.append(drafts('t')['task.blocked'], { actor: 'node:n1' }))
    }),
  },
  { name: '本人重试', source: 'task_retry', reason: 'user', level: 'digest', make: retry('user') },
  {
    name: '主管重试',
    source: 'task_retry',
    reason: 'supervisor',
    level: 'interrupt',
    make: retry('supervisor'),
  },
  {
    name: '在外面批准了授权',
    source: 'out_of_band',
    level: 'interrupt',
    make: outOfBand({ id: 'a-1', kind: 'approval_outside_raindown', command: 'git push' }),
  },
  {
    name: '重置了 mds',
    source: 'isolation',
    reason: 'mds_reset',
    level: 'digest',
    make: outOfBand({ id: 'm-1', kind: 'mds_reset', files: ['mdsDirectory.db'] }),
  },
  {
    name: '隔离自检转为不通过',
    source: 'isolation',
    reason: 'probe_failed',
    level: 'digest',
    make: byLedger((ledger) => {
      const service = createNodeService({ ledger, leaseTtlS: 60, leaseWaitMaxS: 0 })
      cleanups.push(() => service.close())
      for (const passed of [true, false]) {
        must(
          service.registerNode({ ...PROBE_NODE, isolation_probe: probeReport(passed) }, 'unknown'),
        )
      }
    }),
  },
  {
    name: '回复没送达',
    source: 'reply_delivery',
    level: 'interrupt',
    make: byLedger((store, on) => {
      must(store.append(drafts('t')['task.blocked'], { actor: 'node:n1' }))
      const reply = { reply_id: 'r-1', kind: 'text' as const, text: '继续' }
      must(store.append({ ...on, type: 'task.replied', payload: reply }, { actor: 'user' }))
      const dropped = { reply_id: 'r-1', reason: 'round_closed' as const, message: '回合已关闭' }
      must(store.append({ ...on, type: 'task.reply_dropped', payload: dropped }, sys))
    }),
  },
  {
    name: '策略自动放行记录',
    source: 'policy',
    level: 'digest',
    make: byLedger((store, on) => {
      const level = 'auto-report' as const
      must(
        store.append(
          {
            ...on,
            type: 'policy.decided',
            payload: {
              task_id: on.task_id,
              request: { tool: 'Bash', actions: ['git.push'], command: 'git push' },
              level,
              matched_rules: [],
              actions: [{ action: 'git.push', level, matched_rules: [], guarded: false }],
            },
          },
          { actor: 'policy' },
        ),
      )
    }),
  },
  {
    name: '任务依赖的策略变了',
    source: 'policy',
    reason: 'policy_changed',
    level: 'decide',
    make: byLedger((store, on) => {
      const payload = { policy_seq: 1, rules: [] }
      must(store.append({ ...on, type: 'task.policy_changed', payload }, sys))
    }),
  },
  {
    name: '没有任务接手的评论',
    source: 'pr_comment',
    level: 'decide',
    make: byLedger((store) => {
      const pr = 'https://github.com/acme/demo/pull/40'
      const payload = {
        pr,
        kind: 'issue_comment' as const,
        actor: 'acme',
        actor_kind: 'human' as const,
        allowed: true,
        text: '请改一下',
        url: `${pr}#issuecomment-1`,
        cursor: '2026-10-24T00:10:00.000Z|1',
      }
      const e = must(store.append({ type: 'pr.event', workspace: WS, payload }, sys))
      const event = e as EventOf<'pr.event'>
      must(store.append(prCommentItem(store, event, WS, { kind: 'no_subscriber' }), sys))
    }),
  },
  {
    name: '没人来领',
    source: 'pick',
    level: 'interrupt',
    make: byLedger((store) => {
      const plan = { role: 'aa', pickup_minutes: 5 }
      const at = Date.parse('2026-12-21T02:00:00.000Z')
      const draft = createdDraft('t-pick', { assignee: 'aa', plan })
      const created = must(store.append(draft, { actor: 'user', at }))
      must(store.append(overdueDraft('t-pick', created.seq, 'aa'), { ...sys, at: at + minutes(6) }))
    }),
  },
  {
    name: '建议',
    source: 'suggestion',
    level: 'decide',
    make: async (levels) => {
      const file = { name: '分诊', kind: 'automated' as const, workspaces: [DELIVERY_WS] }
      const e = await deliveryEnv({
        roles: true,
        extraRoles: { triage: { file: { ...file, can: ['task_propose'] }, creds: [6] } },
      })
      cleanups.push(e.cleanup)
      bind(e.store, levels)
      const r = await e.roleCall(6, 'POST', '/v1/suggestions', {
        workspace: DELIVERY_WS,
        kind: 'task',
        task: { goal: '调超时' },
        why: '连续超时',
        touches: ['config'],
      })
      expect(r.status).toBe(201)
      return e.store
    },
  },
  {
    name: '自动化受阻',
    source: 'automation',
    level: 'decide',
    make: async (levels) => {
      const e = await autoEnv(roots, {
        rules: [triageRule({ if: { check: 'consecutive_failures', n: 1 } })],
        credential: () => false,
      })
      cleanups.push(() => e.shutdown())
      bind(e.ledger, levels)
      await e.put([{ status: 'fail' }])
      expect(e.ledger.listInboxItems()[0]?.source_ref).toBe(`${ROLE}/site-down`)
      return e.ledger
    },
  },
  {
    name: '成效目标没能生效',
    source: 'outcome',
    level: 'decide',
    make: async (levels) => {
      const e = await outcomeEnv()
      cleanups.push(e.cleanup)
      bind(e.store, levels)
      await e.decision('internal/decisions/a', { judge_on: dec(30) })
      await e.fire(21)
      return e.store
    },
  },
]

/** 不再产生新条目的来源，只为重放旧账本保留。 */
const RETIRED: InboxSource[] = [
  'proposal',
  'supervisor',
  'task_proposal',
  'merge_request',
  'decision',
]

const levelsOf = (store: LedgerStore, row: Pick<Row, 'source' | 'reason'>) =>
  store
    .listInboxItems({ source: row.source, limit: 100 })
    .filter((i) => row.reason === undefined || i.reason === row.reason)
    .map((i) => i.level)

describe('级别设置对每个来源都生效', () => {
  test.each(ROWS.map((r) => [r.name, r] as const))('%s', async (_name, row) => {
    const changed = row.level === 'digest' ? 'interrupt' : 'digest'
    expect(levelsOf(await row.make([]), row)).toEqual([row.level])
    const rule = { source: row.source, level: changed }
    expect(levelsOf(await row.make([rule]), row)).toEqual([changed])
  })

  test('日报自身固定按摘要级别，设置不改变它', async () => {
    const e = await outcomeEnv()
    cleanups.push(e.cleanup)
    bind(e.store, [{ level: 'interrupt' }, { source: 'digest', level: 'interrupt' }])
    e.breakSource()
    await e.fire(21)
    expect(levelsOf(e.store, { source: 'digest' })).toEqual(['digest'])
  })

  test('正式启动的中枢：config/inbox.yaml 的设置对节点注册写的条目生效', async () => {
    const home = await roleHome(roots, 'raindown-levels-')
    writeFileSync(
      raindownPaths(home).inboxConfig,
      'levels:\n  - source: isolation\n    level: decide\n',
    )
    const quiet = { info() {}, warn() {}, error() {} }
    const hub = must(await runHub({ home, port: 0, logger: quiet as never }))
    try {
      const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
      for (const passed of [true, false]) {
        const r = await fetch(`${hub.url}${ENDPOINTS['nodes-register'].path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...PROBE_NODE, isolation_probe: probeReport(passed) }),
        })
        expect(r.ok).toBe(true)
      }
      const r = await fetch(`${hub.url}/v1/inbox`, { headers })
      const { data } = (await r.json()) as { data: { items: { source: string; level: string }[] } }
      expect(data.items.filter((i) => i.source === 'isolation').map((i) => i.level)).toEqual([
        'decide',
      ])
    } finally {
      await hub.stop()
    }
  })

  test('每个来源都在表里：新增来源时在 ROWS 里加一行', () => {
    const covered = new Set<string>([...ROWS.map((r) => r.source), ...RETIRED, 'digest'])
    expect(INBOX_SOURCES.filter((s) => !covered.has(s))).toEqual([])
  })
})
