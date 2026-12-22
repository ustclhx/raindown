/**
 * 探测（add-observations-and-triage D1、D6、D8；tasks 3.5–3.7、3.10）：计划探测、本人"再探一次"、
 * 交付取证都经这里调用固定地址读取器。
 *
 * - 地址只取自登记的数据源文件：调用方只给数据源标识（取证给的是建任务时固定的快照），这里现读文件。
 * - 出发时固定数据源快照与判据摘要，返回时现读文件再比：计划与手动探测不一致就丢弃（不写采样），
 *   取证记没测成 `source_changed`。只比这两个时刻（A→B→A 按没变处理）。
 * - 计划与手动探测写一条采样（写入者 `hub`）：状态、结果码、状态码、用时（同时作为数值）、是否命中、
 *   读了多少字节、计划还是手动、间隔。取证不写采样、不改监测状态、不触发规则。
 * - 计划与手动探测写完采样后，在同一段同步代码里交给自动化规则判定（`judge`）；取证不判定。
 * - 停机时取消在途请求，被取消的那次不写结果；`probe:` 停机错过的不补（下一次照常）。
 */
import {
  fail,
  ok,
  type ProbeSnapshot,
  probeCriteriaDigest,
  type Result,
  readProbeSchedulesSync,
  readSource,
  type SampleRef,
  type SourceSnapshot,
  sameSourceIdentity,
  snapshotOf,
  subjectKey,
} from '@raindown/core'
import type { ObservationsStore } from '../data/observations.ts'
import type { SampleJudge } from '../data/routes.ts'
import type { InternalRule } from '../scheduler/index.ts'
import type { ConfigRuleGroup } from '../scheduling/config-sync.ts'
import { PROBE_CANCELLED, type ProbeReading, type ProbeTransport, readProbe } from './reader.ts'

export type ProbeTrigger = 'planned' | 'manual'

/** 计划与手动探测写进采样的探测细节（不含响应头和内容）。 */
export interface ProbeSampleDetail {
  code: string
  http_status: number | null
  duration_ms: number
  matched: boolean | null
  bytes: number
  /** 本人"再探一次"写的为 true，计划探测为 false（查数据与监测状态按 `manual` 读）。 */
  manual: boolean
  every_minutes: number
  /** 出发与返回核对用的那个判据摘要；成效统计靠它认出探测的地址或期望中途改过（只在中枢内用，不给角色看）。 */
  criteria: string
}

export interface ProbeSourceResult {
  reading: ProbeReading
  ref: SampleRef
}

/** 取证的一次探测结果：读取结果，或出发/返回时数据源与固定快照不一致。 */
export type EvidenceReading = ProbeReading | { code: 'source_changed'; outcome: 'unknown' }

export interface ProbeServiceOptions {
  home: string
  /** 采样数据文件；还没打开或已关闭时为 null（这时不探）。 */
  observations(): ObservationsStore | null
  secret(path: string): string | null | undefined
  now?: () => number
  logger?: { warn(message: string, detail?: unknown): void }
  /** 测试注入：替换发请求的那一步、缩短超时。 */
  transport?: ProbeTransport
  timeoutMs?: number
  /** 自动化规则的同步判定（第 4 节）；中枢启动时晚于探测服务建好，所以取的时候现问。 */
  judge?: () => SampleJudge | null
}

export interface ProbeService {
  /** 配置核对用的 `probe:` 规则组。 */
  readonly rules: ConfigRuleGroup
  /** 探一次并写采样（计划或手动）。 */
  probe(id: string, trigger: ProbeTrigger): Promise<Result<ProbeSourceResult>>
  /** 交付取证：按建任务时固定的快照探一次，不写采样；停机取消时为 cancelled。 */
  evidence(snapshot: ProbeSnapshot): Promise<EvidenceReading | typeof PROBE_CANCELLED>
  /** 在途探测数（测试等它清空）。 */
  inflight(): number
  /** 取消全部在途探测，之后不再探、不再写。 */
  stop(): void
}

/** 探测间隔换成 cron（间隔都能整除一天，D2）。 */
export function probeCron(everyMinutes: number): string {
  if (everyMinutes < 60) return everyMinutes === 1 ? '* * * * *' : `*/${everyMinutes} * * * *`
  if (everyMinutes === 60) return '0 * * * *'
  if (everyMinutes === 1440) return '0 0 * * *'
  return `0 */${everyMinutes / 60} * * *`
}

const sampleStatus = (r: ProbeReading) => r.outcome

export function createProbeService(o: ProbeServiceOptions): ProbeService {
  const now = o.now ?? Date.now
  const controller = new AbortController()
  let stopped = false
  let inflight = 0

  const read = (probe: Parameters<typeof readProbe>[0]) =>
    readProbe(probe, {
      secret: o.secret,
      signal: controller.signal,
      now,
      ...(o.transport ? { transport: o.transport } : {}),
      ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
    })

  /**
   * 在途计数覆盖一次探测的全程：出发前读设置、访问对方、返回后再读设置、写采样与判定。
   * 只数访问对方那一段时，计时器刚触发、还在读设置的探测数成 0，等"在途清空"的人会在采样写下之前就往下走。
   * 计数在调用的同步部分里加上（计划探测由定时器同步调用），触发后立刻可见。
   */
  const tracked = <T>(run: () => Promise<T>): Promise<T> => {
    inflight++
    return run().finally(() => {
      inflight--
    })
  }

  /** 现读数据源；读不到、不合法、不带探测都返回问题。 */
  const current = async (id: string) => {
    const r = await readSource(o.home, id)
    return r
  }

  function probe(id: string, trigger: ProbeTrigger): Promise<Result<ProbeSourceResult>> {
    return tracked(() => probeOnce(id, trigger))
  }

  async function probeOnce(id: string, trigger: ProbeTrigger): Promise<Result<ProbeSourceResult>> {
    if (stopped) return fail('retryable', 'hub_busy', '中枢正在停止，没有探测')
    const before = await current(id)
    if (before.state === 'absent') return fail('failure', 'not_found', `没有数据源 ${id}`)
    if (before.state === 'invalid') {
      return fail(
        'failure',
        'invalid_data_source',
        `数据源 ${id} 的文件有问题，这次没有探测；请先改好它`,
        { problems: before.problems },
      )
    }
    const src = before.source
    if (!src.probe) {
      return fail(
        'failure',
        'probe_not_configured',
        `数据源 ${id} 没有登记探测地址，没法探测；它的数据由别的系统推送进来`,
      )
    }
    // 出发时固定快照与判据摘要。
    const snap = snapshotOf(src)
    const criteria = probeCriteriaDigest(src.probe)
    const reading = await read(src.probe)
    if (reading === PROBE_CANCELLED || stopped) {
      return fail('retryable', 'hub_busy', '中枢正在停止，这次探测没有记下')
    }
    // 判定要的知识库快照在写采样之前取好（add-reviewed-knowledge D15）；下面的复核在它之后，
    // 写采样到写账之间不再等待。
    const judge = (await o.judge?.()?.prepare()) ?? null
    if (stopped) return fail('retryable', 'hub_busy', '中枢正在停止，这次探测没有记下')
    // 返回时再比一次：不一致就丢弃，不写采样。
    const after = await current(id)
    if (
      after.state !== 'ok' ||
      !after.source.probe ||
      !sameSourceIdentity(snap, snapshotOf(after.source)) ||
      probeCriteriaDigest(after.source.probe) !== criteria
    ) {
      return fail(
        'failure',
        'invalid_data_source',
        `探测途中数据源 ${id} 的设置变了，这次结果没有记下；请再探一次`,
      )
    }
    const store = o.observations()
    if (!store || stopped)
      return fail('retryable', 'hub_busy', '采样文件没有打开，这次探测没有记下')
    const detail: ProbeSampleDetail = {
      code: reading.code,
      http_status: reading.http_status,
      duration_ms: reading.duration_ms,
      matched: reading.matched,
      bytes: reading.bytes,
      manual: trigger === 'manual',
      every_minutes: src.probe.every_minutes,
      criteria,
    }
    const [row] = store.write(
      {
        ...snap,
        retention_days: after.source.retention_days,
        max_samples: after.source.max_samples,
      },
      'hub',
      [{ status: sampleStatus(reading), value: reading.duration_ms, probe: { ...detail } }],
    )
    // 写完采样立即判定，中间没有 await（D5、D10）。判定失败不影响这次探测的结果。
    judge?.({
      source: after.source,
      writer: 'hub',
      store,
      rows: [row as number],
      subject_keys: [subjectKey(undefined)],
    })
    return ok({ reading, ref: { lib: store.libraryId, row: row as number } })
  }

  const rules: ConfigRuleGroup = {
    prefix: 'probe:',
    read: () =>
      readProbeSchedulesSync(o.home).map(
        (s): InternalRule => ({
          id: `probe:${s.id}`,
          cron: probeCron(s.every_minutes),
          onFire: async (_planned, missed) => {
            // 停机或睡眠错过的不补（D1）：下一次照常。
            if (missed || stopped) return
            const r = await probe(s.id, 'planned')
            if (!r.ok && r.error.code !== 'hub_busy') {
              o.logger?.warn('计划探测没有记下', { source: s.id, code: r.error.code })
            }
          },
        }),
      ),
  }

  async function evidenceOnce(
    snapshot: ProbeSnapshot,
  ): Promise<EvidenceReading | typeof PROBE_CANCELLED> {
    if (stopped) return PROBE_CANCELLED
    const want: SourceSnapshot = {
      id: snapshot.id,
      workspace: snapshot.workspace,
      origin: snapshot.origin,
    }
    // 读不到、不合法、不再带探测、变成外部、与建任务时固定的快照不一致：都记没测成。
    const matches = (r: Awaited<ReturnType<typeof current>>) =>
      r.state === 'ok' &&
      r.source.probe !== undefined &&
      r.source.origin === 'internal' &&
      sameSourceIdentity(want, snapshotOf(r.source)) &&
      probeCriteriaDigest(r.source.probe) === snapshot.criteria
    const before = await current(snapshot.id)
    if (!matches(before) || before.state !== 'ok' || !before.source.probe) {
      return { code: 'source_changed', outcome: 'unknown' }
    }
    const reading = await read(before.source.probe)
    if (reading === PROBE_CANCELLED || stopped) return PROBE_CANCELLED
    const after = await current(snapshot.id)
    if (!matches(after)) return { code: 'source_changed', outcome: 'unknown' }
    return reading
  }

  return {
    rules,
    probe,
    evidence: (snapshot) => tracked(() => evidenceOnce(snapshot)),
    inflight: () => inflight,
    stop() {
      stopped = true
      controller.abort()
    },
  }
}
