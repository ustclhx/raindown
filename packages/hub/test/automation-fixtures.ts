import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type DataSource,
  fail,
  knowledgeSnapshots,
  loadSource,
  localDate,
  policyVersion,
  raindownPaths,
  snapshotOf,
  subjectKey,
} from '@raindown/core'
import { stringify } from 'yaml'
import { type Automation, createAutomation } from '../src/automation/index.ts'
import {
  type NewSample,
  type ObservationsStore,
  observationsPath,
  openObservations,
} from '../src/data/observations.ts'
import { type LedgerStore, openLedger } from '../src/ledger/store.ts'
import { roleHome, writePrincipal } from './roles-fixtures.ts'
import type { Json } from './wake-hub-fixtures.ts'

/**
 * 自动化规则求值的测试夹具（add-observations-and-triage 第 4 节）：临时数据目录、真实账本与采样文件、
 * 假时钟；规则主人 triage-bot（自动化、ws/demo）和数据源 site（内部、ws/demo）由文件写入，
 * 求值直接调用 `createAutomation`（与收数据口、探测同一个入口）。只给测试用。
 */

export const WS = 'ws/demo'
export const ROLE = 'triage-bot'
export const MIN = 60_000
/** 本地时间 2026-12-21 10:00（按本地日期计数，测试结果不随运行时区变）。 */
export const T0 = new Date(2026, 11, 21, 10, 0, 0).getTime()

/** 一条分诊规则（缺省：site 连续失败 3 次，开分诊，每天 3 张）。 */
export const triageRule = (over: Record<string, unknown> = {}) => ({
  id: 'site-down',
  when: { on: 'data', source: 'site' },
  if: { check: 'consecutive_failures', n: 3 },
  // biome-ignore lint/suspicious/noThenProperty: then 是规则里定死的字段名
  then: { open: 'triage', goal: '看一下 {source}' },
  ...over,
})

export interface AutoEnv {
  home: string
  clock: { t: number }
  ledger: LedgerStore
  obs: ObservationsStore
  auto: Automation
  /** 写一批采样并判定（与收数据口相同：写完立即同步判定）。 */
  put(
    samples: NewSample[],
    writer?: 'user' | 'key' | 'hub' | 'role',
  ): Promise<{ judged: boolean; note?: string }>
  /** 只写采样、不判定（用来摆出"两批同时到达"）；返回行号与判定函数。 */
  write(samples: NewSample[]): Promise<() => { judged: boolean; note?: string }>
  setRules(rules: unknown[], over?: Record<string, unknown>): void
  setSource(over: Record<string, unknown>): void
  events(): { seq: number; type: string; task_id: string | null; payload: Json }[]
  /** 某种观察事件的 outcome 列表（恢复写 recovered）。 */
  flips(): string[]
  tasks(): string[]
  fired(): string[]
  /** 以使用者身份结束一张任务（取消）。 */
  close(taskId: string): void
  /** 关掉账本与采样文件再打开（像停机重启）。 */
  restart(): Promise<void>
  /** 换一个账本外壳（改坏夹具、注入写失败）。 */
  wrap(fn: (l: LedgerStore) => Partial<LedgerStore>): void
  shutdown(): void
}

export interface AutoEnvOptions {
  rules?: unknown[]
  principal?: Record<string, unknown>
  source?: Record<string, unknown>
  evidence?: { kind: 'automated' | 'human'; reads_external: boolean } | null
  credential?: () => boolean
}

const quiet = { warn() {} }

export async function autoEnv(roots: string[], o: AutoEnvOptions = {}): Promise<AutoEnv> {
  const home = await roleHome(roots, 'raindown-auto-')
  const clock = { t: T0 }
  const principal = (rules: unknown[], over: Record<string, unknown> = {}) =>
    writePrincipal(home, ROLE, {
      name: '分诊',
      kind: 'automated',
      automation: rules,
      ...o.principal,
      ...over,
    })
  principal(o.rules ?? [triageRule()])
  const sourceFile = join(raindownPaths(home).config, 'sources', 'site.yaml')
  mkdirSync(join(raindownPaths(home).config, 'sources'), { recursive: true })
  let sourceBody: Record<string, unknown> = {
    name: '官网',
    workspace: WS,
    origin: 'internal',
    writers: [],
    ...o.source,
  }
  writeFileSync(sourceFile, stringify(sourceBody))
  const evidence =
    o.evidence === undefined ? { kind: 'automated' as const, reads_external: false } : o.evidence
  let ledger = await openLedger(raindownPaths(home).ledgerDb)
  let obs = await openObservations(observationsPath(home), { now: () => clock.t })
  let wrapper: ((l: LedgerStore) => Partial<LedgerStore>) | null = null
  const view = (): LedgerStore =>
    wrapper ? (Object.assign(Object.create(ledger), wrapper(ledger)) as LedgerStore) : ledger
  const build = () =>
    createAutomation({
      home,
      ledger: view(),
      evidence: () => evidence,
      hasCredential: o.credential ?? (() => true),
      policyVersion: () => policyVersion([]),
      policyActions: () => new Set(),
      knowledge: knowledgeSnapshots(raindownPaths(home).brain),
      registeredSecrets: (t) => t,
      now: () => clock.t,
      logger: quiet,
    })
  let auto = build()
  const source = async (): Promise<DataSource> => {
    const r = await loadSource(home, 'site')
    if (!r.ok) throw new Error(r.error.code)
    return r.data
  }
  const writeBatch = async (samples: NewSample[], writer: 'user' | 'key' | 'hub' | 'role') => {
    const src = await source()
    const rows = obs.write(
      { ...snapshotOf(src), retention_days: src.retention_days, max_samples: src.max_samples },
      writer,
      samples,
    )
    const keys = [...new Set(samples.map((s) => subjectKey(s.subject)))]
    const judge = await auto.judge.prepare()
    return () => judge({ source: src, writer, store: obs, rows, subject_keys: keys })
  }
  const events = () =>
    ledger.eventsAfter(0, {}, 100_000).map((e) => ({
      seq: e.seq,
      type: e.type,
      task_id: e.task_id ?? null,
      payload: e.payload as Json,
    }))
  const env: AutoEnv = {
    home,
    clock,
    get ledger() {
      return ledger
    },
    get obs() {
      return obs
    },
    get auto() {
      return auto
    },
    put: async (samples, writer = 'user') => (await writeBatch(samples, writer))(),
    write: (samples) => writeBatch(samples, 'user'),
    setRules: (rules, over) => principal(rules, over),
    setSource(over) {
      sourceBody = { ...sourceBody, ...over }
      writeFileSync(sourceFile, stringify(sourceBody))
    },
    events,
    flips: () =>
      events()
        .filter((e) => e.type === 'observation.crossed' || e.type === 'observation.recovered')
        .map((e) => (e.type === 'observation.recovered' ? 'recovered' : e.payload.outcome)),
    tasks: () =>
      events()
        .filter((e) => e.type === 'task.created')
        .map((e) => e.task_id as string),
    fired: () =>
      events()
        .filter((e) => e.type === 'automation.fired')
        .map((e) => e.payload.outcome as string),
    close(taskId) {
      const r = ledger.appendMany(
        [
          {
            task_id: taskId,
            workspace: WS,
            type: 'task.cancelled',
            payload: { reason: '处理完了' },
          },
        ],
        { actor: 'user' },
      )
      if (!r.ok) throw new Error(r.error.message)
    },
    async restart() {
      ledger.close()
      obs.close()
      ledger = await openLedger(raindownPaths(home).ledgerDb)
      obs = await openObservations(observationsPath(home), { now: () => clock.t })
      auto = build()
    },
    wrap(fn) {
      wrapper = fn
      auto = build()
    },
    shutdown() {
      ledger.close()
      obs.close()
    },
  }
  return env
}

/** 当天受阻条目的编号。 */
export const blockedItemId = (t: number, rule = 'site-down') =>
  `auto.${ROLE}.${rule}.${localDate(new Date(t))}`

/** 账本写入一次失败的外壳。 */
export const failOnce = (l: LedgerStore) => {
  let failed = false
  return {
    appendMany: ((drafts, opts) => {
      if (!failed) {
        failed = true
        return fail('retryable', 'hub_busy', '注入的写入失败')
      }
      return l.appendMany(drafts, opts)
    }) as LedgerStore['appendMany'],
  }
}
