import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import {
  INBOX_SOURCES,
  type InboxLevel,
  type InboxSource,
  parseInboxConfig,
  raindownPaths,
} from '@raindown/core'
import { remindUnclaimed } from '../src/chat/expiry.ts'
import {
  bindInboxLevels,
  createInboxReactor,
  type LedgerStore,
  openLedger,
  runHub,
} from '../src/index.ts'
import { autoEnv, ROLE, triageRule } from './automation-fixtures.ts'
import { WS as DELIVERY_WS, deliveryEnv } from './delivery-fixtures.ts'
import { createDelivery, must, startTask, sys, tempLedger } from './ledger-helpers.ts'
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
  (fire: (store: LedgerStore, d: ReturnType<typeof startTask>) => void) =>
  async (levels: Rules) => {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    bind(l.store, levels)
    const reactor = createInboxReactor({ ledger: l.store })
    cleanups.push(() => reactor.stop())
    reactor.start()
    createDelivery(l.store, 't')
    fire(l.store, startTask(l.store, 't'))
    await reactor.idle()
    return l.store
  }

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
    make: byLedger((store, d) => {
      must(store.append(d['task.blocked:question'], { actor: 'user' }))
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
  {
    name: '对话没人来取',
    source: 'chat',
    level: 'interrupt',
    make: async (levels) => {
      const l = await tempLedger()
      cleanups.push(l.cleanup)
      bind(l.store, levels)
      const said = must(
        l.store.append(
          {
            type: 'chat.sent',
            workspace: 'ws/demo',
            payload: {
              chat_id: 'h-0123456789abcdef',
              turn_id: 'q-0123456789abcdef',
              to: 'aa',
              msgs: [1],
              refs: [],
              key: `k:${'a'.repeat(64)}`,
            },
          },
          {
            actor: 'user',
            texts: [{ chat_id: 'h-0123456789abcdef', n: 1, text: '在吗', external: false }],
          },
        ),
      )
      must(remindUnclaimed(l.store, Date.parse(said.ts) + 15 * 60_000, (id) => id))
      return l.store
    },
  },
]

/** 不再产生新条目的来源，只为重放旧账本保留。 */
const RETIRED: InboxSource[] = ['proposal', 'isolation']

/**
 * 已经定下、还没有地方会产生条目的来源（add-task-sharing-rules 1.2）。
 * 工作流（add-flows 4.9）开始产生条目时，从这里移走，并在 ROWS 里加一行。
 */
const NOT_OPEN: InboxSource[] = ['flow']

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

  test('正式启动的中枢：config/inbox.yaml 的设置对任务提问生效', async () => {
    const home = await roleHome(roots, 'raindown-levels-')
    writeFileSync(raindownPaths(home).inboxConfig, 'levels:\n  - source: task\n    level: decide\n')
    // 启动前账本里就有一张停在提问的任务：中枢启动时的核对会照当时的设置补开条目。
    const seed = await openLedger(raindownPaths(home).ledgerDb)
    createDelivery(seed, 't')
    must(seed.append(startTask(seed, 't')['task.blocked:question'], { actor: 'user' }))
    seed.close()
    const quiet = { info() {}, warn() {}, error() {} }
    const hub = must(await runHub({ home, port: 0, logger: quiet as never }))
    try {
      const token = readFileSync(raindownPaths(home).hubToken, 'utf8').trim()
      const r = await fetch(`${hub.url}/v1/inbox`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      const { data } = (await r.json()) as { data: { items: { source: string; level: string }[] } }
      expect(data.items.map((i) => [i.source, i.level])).toEqual([['task', 'decide']])
    } finally {
      await hub.stop()
    }
  })

  test('每个来源都在表里：新增来源时在 ROWS 里加一行', () => {
    const covered = new Set<string>([
      ...ROWS.map((r) => r.source),
      ...RETIRED,
      ...NOT_OPEN,
      'digest',
    ])
    expect(INBOX_SOURCES.filter((s) => !covered.has(s))).toEqual([])
  })

  test('还没打开的来源在 ROWS 里没有用例，账本也还不收', async () => {
    const l = await tempLedger()
    cleanups.push(l.cleanup)
    const opened = NOT_OPEN.filter(
      (source) =>
        ROWS.some((r) => r.source === source) ||
        l.store.append(
          {
            type: 'inbox.item_created',
            workspace: 'ws/demo',
            payload: {
              item_id: `${source}.x1`,
              level: 'interrupt',
              source,
              source_ref: 'x1',
              title: '等你',
            },
          },
          sys,
        ).ok,
    )
    if (opened.length > 0)
      throw new Error(
        `${opened.join('、')} 已经能产生条目了：把它从 NOT_OPEN 移走，并在 ROWS 里补一行分级用例。`,
      )
    // 正向对照：同样写法，已经打开的来源收得下，上面被拒不是因为别的。
    must(
      l.store.append(
        {
          type: 'inbox.item_created',
          workspace: 'ws/demo',
          payload: {
            item_id: 'task.x1',
            level: 'interrupt',
            source: 'task',
            source_ref: 'x1',
            title: '等你',
          },
        },
        sys,
      ),
    )
  })
})
