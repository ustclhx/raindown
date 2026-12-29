import {
  type AutomationRule,
  afterBound,
  builtinDeliverable,
  clipText,
  conditionDigest,
  DATA_CHECKS,
  type DataCheck,
  type DataSource,
  deliverableVersion,
  expandGoal,
  type FlipBound,
  fail,
  INBOX_TITLE_MAX,
  INTERRUPT_FACTOR,
  inWindow,
  judge,
  KNOWLEDGE_SIGNALS_MAX,
  type KnowledgeSnapshot,
  type KnowledgeSnapshots,
  localDate,
  MISCONFIGURED_TEXT,
  type MisconfiguredCode,
  ok,
  PER_DAY_MAX,
  type PrincipalAutomationEntry,
  type PrincipalKind,
  playbookOf,
  policiesAtCreate,
  probeCriteriaDigest,
  type RegisteredSecrets,
  type Result,
  RULE_DEFAULT_DELIVERABLE,
  readPrincipalsForAutomation,
  readSourceSync,
  readsExternalMatches,
  ruleConfigProblems,
  ruleFilesSync,
  type SampleWriterKind,
  type SourceSnapshot,
  sampleRowsOf,
  scheduleGroup,
  snapshotOf,
  subjectKey,
  TRIGGERING_WRITERS,
  taskKnowledgeOf,
  triageGroup,
  UNAVAILABLE_KNOWLEDGE,
  USER_ACTOR,
  visibilityOfTask,
  type WindowSample,
  workspaceRefsSync,
} from '@raindown/core'
import type { ObservationsStore, StoredSample } from '../data/observations.ts'
import type { SampleJudge } from '../data/routes.ts'
import { hubProbeSourceOf } from '../delivery/hub-probe.ts'
import { type HubTaskInput, hubTaskCreated } from '../delivery/hub-task.ts'
import { inboxItemCreated } from '../inbox/item.ts'
import { principalDisplayName } from '../inbox/reactor.ts'
import {
  type KnowledgeSignal,
  knowledgeSignals,
  readSignalView,
  type SignalLedger,
  type SignalView,
} from '../kb/signals.ts'
import type { EventInput, LedgerStore } from '../ledger/store.ts'
import { generateTaskId } from '../ledger/tasks.ts'
import { probeCron } from '../probe/service.ts'
import type { InternalRule } from '../scheduler/index.ts'
import type { ConfigRuleGroup } from '../scheduling/config-sync.ts'

/**
 * 自动化规则的求值（add-observations-and-triage D9、D10、D14；tasks 第 4 节）。
 *
 * **数据规则**：收数据口与探测在写完一批采样之后、同一段同步代码里调用 `judge`：现读全部角色文件 → 找出看这个
 * 数据源的规则 → 按对象在本批首次出现的顺序逐个取窗口、判定 → 每判一个就更新本批内存里的分组占用、当日开单数、
 * 当日翻转余额与受阻原因 → 全部判完一次 `appendMany(…, { check })` 写进账本。中间没有 `await`，两批同时到达
 * 也排成先后两段同步代码，同一个故障只开一张任务。写账本失败时数据已经收下，返回"判定没有完成"，
 * 这次丢掉的判定只在该对象下一次有采样时再判。
 *
 * **定时规则**：配置核对登记 `auto:<角色>:<规则>`（核对只比较编号与时间），触发时现读规则；停机错过的不补。
 * 另登记 `auto:day-over`：每天零点关掉前一天的受阻条目。
 *
 * 规则配错（角色文件坏了、与首次签发不一致、数据源或做法不对、没有有效凭据……）时不建任务、不写越线，
 * 已越线的有效规则仍可记录恢复。开单受阻时只记一条 `automation.fired{ misconfigured }` 并提醒本人。
 */

/** 每条规则每天最多写几次翻转（越线与恢复合计，所有对象）。 */
export const FLIPS_PER_DAY_MAX = 50
/** 收数据口判定没完成时给写入方的固定说明。 */
export const JUDGE_FAILED_NOTE = '数据已收下，判定没有完成'
const DAY_MS = 86_400_000
/** 窗口一页读多少条（按行号从新到旧，够判定就停）。 */
const WINDOW_PAGE = 200

/** 收数据口与探测写完一批采样后同步判定的一批（`knowledge` 是写采样之前取好的知识库快照）。 */
export type JudgeBatch = {
  source: DataSource
  writer: SampleWriterKind
  store: ObservationsStore
  rows: readonly number[]
  subject_keys: readonly string[]
  knowledge: KnowledgeSnapshot
}

export interface AutomationDeps {
  stopping?: () => boolean
  home: string
  ledger: Pick<
    LedgerStore,
    | 'appendMany'
    | 'seq'
    | 'monitorState'
    | 'openAutomationTask'
    | 'automationDay'
    | 'getInboxItem'
    | 'listInboxItems'
    | 'getTask'
    | 'latestTaskEvent'
    | 'taskSubmissions'
    | 'taskObservation'
  > &
    SignalLedger
  /** 首次签发固定下来的事实（`principals.evidence`）；还没签发过为 null。 */
  evidence(id: string): { kind: PrincipalKind; reads_external: boolean } | null
  /** 这个角色此刻有没有有效凭据。 */
  hasCredential(id: string): boolean
  /** 知识库快照（D15）：开单前取好，开的任务固定这一刻的规范。与交付服务共用一份。 */
  knowledge: KnowledgeSnapshots
  registeredSecrets: RegisteredSecrets
  now(): number
  logger?: { warn(message: string, detail?: unknown): void }
  newTaskId?: (nowMs: number) => string
  /** 测试注入：读完窗口、判完之后，写账本之前调用（制造写账本失败）。 */
  beforeAppend?: () => void
}

export interface Automation {
  /**
   * 数据规则的判定：写采样之前 `prepare()` 取好知识库快照，写完采样后在同一段同步代码里调用它返回的函数。
   */
  judge: SampleJudge
  /** 配置核对用的 `auto:` 规则组。 */
  readonly rules: ConfigRuleGroup
  /**
   * 定时规则到点（`auto:<角色>:<规则>` 的回调先取快照再调它）；测试直接调用。
   * `knowledge` 是调用前取好的知识库快照，这里同步现读规则、核对、写账，不再等待。`view` 是条件为
   * `knowledge_signals` 时找线索用的知识库内容（`readSignalView`）；没读到就不开，留给下一次。
   */
  fireSchedule(
    role: string,
    rule: string,
    planned: Date,
    knowledge: KnowledgeSnapshot,
    view?: SignalView | null,
  ): Result<{ written: number }>
  /** 关掉日期已经过去的受阻条目（`auto:day-over` 的回调）；返回关了几条。 */
  closeDayOver(): number
  /**
   * 一份结果单入账之后的审查判定（`on: delivered`，D15）：由提交后的订阅延后调用，不补扫。
   * `submissionExternal` 是这份结果单自己带不带来源标记。返回写了几条事件。
   */
  fireDelivered(
    taskId: string,
    submissionId: string,
    submissionExternal: boolean,
    knowledge: KnowledgeSnapshot,
  ): Result<{ written: number }>
  /** 取知识库快照（审查触发在调用 `fireDelivered` 之前取）。 */
  takeKnowledge(): Promise<KnowledgeSnapshot>
}

/** 受阻原因：额度用完、配置不当、翻转太多。 */
type Blocked = 'limit_reached' | 'misconfigured' | 'observation_limit'

/** 当天记过的原因 → 受阻条目里的原因（审查到了上限记 `skipped_limit`，条目里与"额度用完"同一句）。 */
const blockedOf = (outcome: string): Blocked | null =>
  outcome === 'skipped_limit'
    ? 'limit_reached'
    : outcome === 'limit_reached' || outcome === 'misconfigured' || outcome === 'observation_limit'
      ? outcome
      : null

/** 本批里一条规则的当日计数（从账本读一次，之后在内存里累加）。 */
interface DayCounts {
  opened: number
  flips: number
  outcomes: Set<string>
  detail?: MisconfiguredCode
  why?: string | undefined
}

/** 规则主人此刻能不能执行这条规则：能就给出开任务要用的东西，不能就给问题码。 */
type Readiness =
  | ({ ok: true } & Pick<
      HubTaskInput,
      'deliverable' | 'playbook' | 'knowledge' | 'wakePlan' | 'probeSnapshot'
    >)
  | NotReady
/** `why` 是具体哪一处：只写进这次的提醒，账本里只记原因码。 */
interface NotReady {
  ok: false
  code: MisconfiguredCode
  why?: string
}

const OPEN_LABEL = { triage: '分诊', task: '定时', review: '审查' } as const

/** 受阻条目的标题片段与正文段落（写给不懂技术的人：哪条规则、为什么没建任务、要做什么）。 */
function blockedText(
  reason: Blocked,
  o: {
    role: string
    rule: AutomationRule
    opened: number
    detail?: MisconfiguredCode
    why?: string | undefined
  },
): { title: string; body: string } {
  const name = `规则 ${o.rule.id} `
  switch (reason) {
    case 'limit_reached':
      return {
        title: '今天建的任务到上限了',
        body: `${name}今天已经建了 ${o.opened} 张${OPEN_LABEL[o.rule.then.open]}任务，到了每天最多 ${o.rule.per_day} 张的上限。${o.rule.when.on === 'delivered' ? '今天后续的交付不再建审查任务' : '今天再出现同样的情况，不再建任务，也不记成新的故障'}；明天零点起恢复，不改也可以。\n${o.rule.per_day >= PER_DAY_MAX ? `每天 ${PER_DAY_MAX} 张已经是能设的最大值，不能再调高。` : `想每天多建几张：在写着这个角色全部规则的文件里，把 per_day（每天最多建几张，最高 ${PER_DAY_MAX}）调大，再在电脑上运行 raindown role edit ${o.role} --automation-file <规则文件>。文件里的规则会替换整组规则，没写进去的会被删掉。`}`,
      }
    case 'misconfigured':
      return {
        title: '配置有问题',
        body: `${name}今天曾因配置有问题没建任务：${o.why ?? (o.detail ? MISCONFIGURED_TEXT[o.detail] : '规则现在不能执行')}。${o.detail === 'no_credential' ? '请到角色页为它签发有效凭据并交给它' : '请检查角色和相关设置，可在电脑上运行 raindown doctor 排查'}，${o.rule.when.on === 'delivered' ? '下次有符合规则的结果单时会重新判断' : '之后下一批数据或下一次到点会照常判定'}。`,
      }
    case 'observation_limit':
      return {
        title: '今天来回变化太频繁',
        body: `${name}今天来回变化太频繁（已经记了 ${FLIPS_PER_DAY_MAX} 次异常或恢复），今天先不再记录，明天零点起恢复记录。数据照常收下，可以在电脑上运行 raindown data query <数据源标识> 查看。`,
      }
  }
}

const REASON_ORDER: readonly Blocked[] = ['limit_reached', 'misconfigured', 'observation_limit']

/** 一个状态键的窗口：从新到旧读，读到截断处或够 n 条可用的就停（与 `judge` 的截断顺序一致）。 */
function windowSamples(
  store: ObservationsStore,
  snap: SourceSnapshot,
  subject_key: string,
  check: DataCheck,
  bound: FlipBound | null,
  boundObservedAt: number | null,
  intervalMs: number | null,
): WindowSample[] {
  const out: WindowSample[] = []
  const gap = intervalMs === null ? null : INTERRUPT_FACTOR * intervalMs
  const def = DATA_CHECKS[check.check] as {
    usable: (s: WindowSample, c: DataCheck) => boolean
  }
  let before: StoredSample | null = null
  let usable = 0
  let newer: WindowSample | null = null
  for (;;) {
    const rows: StoredSample[] = store.read(snap, {
      subject_key,
      windowBefore: before,
      limit: WINDOW_PAGE,
    })
    if (rows.length === 0) return out
    for (const r of rows) {
      before = r
      const s: WindowSample = {
        lib: store.libraryId,
        row: r.row,
        received_at: r.received_at,
        observed_at: r.observed_at,
        writer: r.writer,
        source: r.source,
        workspace: r.workspace,
        origin: r.origin,
        subject_key: r.subject_key,
        status: r.status,
        value: r.value,
        fields: r.fields,
      }
      // 已经到了上一次翻转的边界：更早的都不在窗口里。
      if (!afterBound(s, bound)) return out
      const scope = { source: snap, subject_key, bound, bound_observed_at: boundObservedAt }
      if (!inWindow(s, scope)) continue
      out.push(s)
      if (s.status === 'unknown') return out
      if (gap !== null && newer && newer.received_at - s.received_at > gap) return out
      if (def.usable(s, check)) usable++
      if (usable >= check.n) return out
      newer = s
    }
  }
}

export function createAutomation(d: AutomationDeps): Automation {
  const newTaskId = d.newTaskId ?? ((ms: number) => generateTaskId(ms))

  /** 规则主人此刻能不能执行这条规则（D9、D11：触发时现查）。 */
  function readiness(
    entry: PrincipalAutomationEntry,
    rule: AutomationRule,
    index: number,
    workspaces: readonly string[],
    /** 在哪个项目开、那时的知识库。 */
    where: { workspace: string; knowledge: KnowledgeSnapshot; at: number },
  ): Readiness {
    if (!entry.ok) return { ok: false, code: entry.act ? 'act_capability' : 'role_invalid' }
    const p = entry.principal
    const fixed = d.evidence(p.id)
    if (fixed !== null && fixed.kind !== p.kind) return { ok: false, code: 'role_invalid' }
    if (!readsExternalMatches(p.reads_external, fixed?.reads_external ?? null)) {
      return { ok: false, code: 'reads_external_mismatch' }
    }
    const problem = ruleConfigProblems(rule, index, p, ruleFilesSync(d.home, rule, workspaces))[0]
    if (problem !== undefined && problem.code !== 'always_retired')
      return { ok: false, code: problem.code, why: problem.message }
    if (!d.hasCredential(p.id)) return { ok: false, code: 'no_credential' }
    const { open, playbook } = rule.then
    const { workspace, knowledge: snap } = where
    // 按这次要固定的那个提交再核一次：上面看的是知识库文件夹，可能有没提交的改动。
    const page = playbook === undefined ? null : playbookOf(snap, playbook, workspace)
    if (page !== null && !page.ok)
      return { ok: false, code: 'playbook_unusable', why: page.error.message }
    const book = page?.data
    if (book?.opens === 'run') return { ok: false, code: 'playbook_unusable' }
    const deliverable =
      book === undefined
        ? builtinDeliverable(RULE_DEFAULT_DELIVERABLE[open])
        : { ...book.deliverable, version: deliverableVersion(book.deliverable.spec) }
    const knowledge = taskKnowledgeOf(snap, {
      workspace,
      deliverable,
      today: localDate(new Date(where.at)),
      creator: { kind: 'hub' },
      ...(book === undefined ? {} : { book }),
    })
    if (!knowledge.ok && book !== undefined)
      return { ok: false, code: 'playbook_unusable', why: knowledge.error.message }
    // 做法要中枢取证时固定数据源快照（D14、D22）：所指数据源要在同一项目、是内部的、带探测。
    const id = hubProbeSourceOf(deliverable)
    let probeSnapshot: HubTaskInput['probeSnapshot']
    if (id !== null) {
      const read = readSourceSync(d.home, id, workspaces)
      const src = read.state === 'ok' ? read.source : null
      if (!src?.probe || src.origin !== 'internal' || src.workspace !== workspace) {
        return { ok: false, code: 'deliverable_probe_invalid' }
      }
      probeSnapshot = {
        id: src.id,
        workspace: src.workspace,
        origin: 'internal',
        criteria: probeCriteriaDigest(src.probe),
      }
    }
    return {
      ok: true,
      deliverable,
      ...(playbook === undefined ? {} : { playbook }),
      knowledge: knowledge.ok ? knowledge.data : UNAVAILABLE_KNOWLEDGE,
      ...(p.wake ? { wakePlan: { role: p.id, pickup_minutes: p.wake.pickup_minutes } } : {}),
      ...(probeSnapshot ? { probeSnapshot } : {}),
    }
  }

  /** 全部角色的规则（文件坏了的也尽量读出规则，好记"配置有问题"）。 */
  function allRules(workspaces: readonly string[]) {
    return readPrincipalsForAutomation(d.home, workspaces).flatMap((entry) =>
      (entry.ok ? (entry.principal.automation ?? []) : entry.automation).map((rule, index) => ({
        entry,
        rule,
        index,
      })),
    )
  }

  /**
   * 一次写入要用的收件箱计划：同一条规则同一天只有一个受阻条目，本批里先建的条目后面只改草稿，
   * 已有的开放条目用 `inbox.item_updated`，已关闭的不动。
   */
  function blockedInbox(
    drafts: EventInput[],
    pending: Map<string, EventInput>,
    o: {
      role: string
      rule: AutomationRule
      day: string
      workspace: string
      reasons: readonly Blocked[]
      opened: number
      detail?: MisconfiguredCode
      why?: string | undefined
    },
  ) {
    const id = `auto.${o.role}.${o.rule.id}.${o.day}`
    const reasons = REASON_ORDER.filter((r) => o.reasons.includes(r))
    const parts = reasons.map((r) =>
      blockedText(r, {
        role: o.role,
        rule: o.rule,
        opened: o.opened,
        ...(o.detail === undefined ? {} : { detail: o.detail }),
        why: o.why,
      }),
    )
    const name = principalDisplayName(d.home, o.role) ?? o.role
    const title = clipText(
      `${name}的自动化规则 ${o.rule.id}：${parts.map((p) => p.title).join('、')}`,
      INBOX_TITLE_MAX,
    )
    // 最后一行的地址网页上换成按钮（`ui/page.tsx`），推送和命令行照旧。
    const body = [
      ...parts.map((p) => p.body),
      `角色页：/ui/roles/${encodeURIComponent(o.role)}#automation`,
    ].join('\n\n')
    const inBatch = pending.get(id)
    if (inBatch) {
      Object.assign(inBatch.payload as Record<string, unknown>, { title, body })
      return
    }
    const existing = d.ledger.getInboxItem(id)
    if (existing && existing.state !== 'open') return
    const draft: EventInput = existing
      ? {
          type: 'inbox.item_updated',
          workspace: o.workspace,
          payload: { item_id: id, title, body },
        }
      : inboxItemCreated(d.ledger, {
          workspace: o.workspace,
          payload: {
            item_id: id,
            source: 'automation',
            source_ref: `${o.role}/${o.rule.id}`,
            title,
            body,
          },
        })
    drafts.push(draft)
    pending.set(id, draft)
  }

  /** 当天已经记过的受阻原因（含本批）；收件箱正文按它们合成。 */
  const reasonsOf = (counts: DayCounts) => {
    const have = new Set([...counts.outcomes].map(blockedOf))
    return REASON_ORDER.filter((r) => have.has(r))
  }

  function judgeBatch(batch: JudgeBatch): { judged: boolean; note?: string } {
    if (!TRIGGERING_WRITERS.includes(batch.writer)) return { judged: false }
    const at = d.now()
    const day = localDate(new Date(at))
    const since = new Date(at - 3 * DAY_MS).toISOString()
    const src = batch.source
    const snap = snapshotOf(src)
    const workspaces = workspaceRefsSync(d.home)
    const plans = allRules(workspaces).filter(
      ({ rule }) => rule.when.on === 'data' && rule.when.source === src.id,
    )
    if (plans.length === 0) return { judged: true }
    const seqBefore = d.ledger.seq()
    const intervalMs = src.probe
      ? src.probe.every_minutes * 60_000
      : src.expect_every_minutes !== undefined
        ? src.expect_every_minutes * 60_000
        : null
    const drafts: EventInput[] = []
    const inbox = new Map<string, EventInput>()
    /** 本批里新开的任务：分组 → 任务编号（"同类同时只开一张"要在本批内也成立）。 */
    const opened = new Map<string, string>()
    const counted = new Map<string, DayCounts>()
    const countsOf = (role: string, rule: string): DayCounts => {
      const k = `${role}|${rule}`
      let c = counted.get(k)
      if (!c) {
        const r = d.ledger.automationDay(role, rule, day, since)
        c = { ...r, outcomes: new Set(r.outcomes) }
        counted.set(k, c)
      }
      return c
    }
    for (const { entry, rule, index } of plans) {
      if (
        rule.when.on !== 'data' ||
        (rule.if.check !== 'consecutive_failures' && rule.if.check !== 'threshold')
      )
        continue
      const check = rule.if
      const role = entry.id
      // 能不能执行只在要越线时才查（多数批次判定为不变，不必读数据源与约定文件）。
      let readyMemo: Readiness | undefined
      const readyOf = () => {
        readyMemo ??= readiness(entry, rule, index, workspaces, {
          workspace: src.workspace,
          knowledge: batch.knowledge,
          at,
        })
        return readyMemo
      }
      const cond = conditionDigest(rule, snap)
      const group = triageGroup(role, rule.id, cond)
      const counts = countsOf(role, rule.id)
      const block = (reason: Blocked, not?: NotReady) => {
        if (counts.outcomes.has(reason)) return
        counts.outcomes.add(reason)
        if (not) Object.assign(counts, { detail: not.code, why: not.why })
        drafts.push({
          type: 'automation.fired',
          workspace: src.workspace,
          payload: {
            role,
            rule: rule.id,
            day,
            trigger: 'data',
            target: { source: src.id },
            outcome: reason,
            ...(reason === 'misconfigured' && not ? { detail_code: not.code } : {}),
          },
        })
        blockedInbox(drafts, inbox, {
          role,
          rule,
          day,
          workspace: src.workspace,
          reasons: reasonsOf(counts),
          opened: counts.opened,
          ...(counts.detail ? { detail: counts.detail } : {}),
          why: counts.why,
        })
      }
      for (const subject_key of batch.subject_keys) {
        if (check.subject !== undefined && subjectKey(check.subject) !== subject_key) continue
        const key = { role, rule: rule.id, cond, subject_key }
        const st = d.ledger.monitorState(key)
        const bound: FlipBound | null = st
          ? { received_at: Date.parse(st.bound.received_at), lib: st.bound.lib, row: st.bound.row }
          : null
        const boundObservedAt = st ? Date.parse(st.observed_at) : null
        const samples = windowSamples(
          batch.store,
          snap,
          subject_key,
          check,
          bound,
          boundObservedAt,
          intervalMs,
        )
        const verdict = judge({
          check,
          source: snap,
          subject_key,
          state: st?.state ?? 'normal',
          bound,
          bound_observed_at: boundObservedAt,
          interval_ms: intervalMs,
          samples,
        })
        if (verdict.verdict === 'hold') continue
        // 恢复只记录事实，不要求角色仍能领任务。角色文件本身无效时仍不执行。
        if (verdict.verdict === 'recovered' && !entry.ok) continue
        // 翻转余额先于一切：第 51 次起当天只停止写入（D10）。
        if (counts.flips >= FLIPS_PER_DAY_MAX) {
          block('observation_limit')
          continue
        }
        const last = verdict.used.at(-1) as WindowSample
        const flip = {
          samples: sampleRowsOf(verdict.used),
          bound: {
            received_at: new Date(last.received_at).toISOString(),
            lib: last.lib,
            row: last.row,
          },
          observed_at: new Date(last.observed_at).toISOString(),
          day,
        }
        const openTask = opened.get(group) ?? d.ledger.openAutomationTask(group)
        if (verdict.verdict === 'recovered') {
          counts.flips++
          drafts.push({
            type: 'observation.recovered',
            workspace: src.workspace,
            payload: {
              key,
              crossed_seq: st?.crossed_seq as number,
              ...flip,
              ...(openTask ? { task: openTask } : {}),
            },
          })
          if (openTask) {
            drafts.push({
              type: 'task.observed',
              task_id: openTask,
              workspace: src.workspace,
              payload: { task: openTask, kind: 'recovered' },
            })
          }
          continue
        }
        const ready = readyOf()
        if (!ready.ok) {
          block('misconfigured', ready)
          continue
        }
        // 越线：分组里已有没结束的任务先于开单额度（附加观察不占开单额度）。
        const crossed = {
          key,
          source: src.id,
          workspace: src.workspace,
          n: check.n,
          ...flip,
        }
        if (openTask) {
          counts.flips++
          drafts.push(
            {
              type: 'observation.crossed',
              workspace: src.workspace,
              payload: { ...crossed, outcome: 'attached', task: openTask },
            },
            {
              type: 'task.observed',
              task_id: openTask,
              workspace: src.workspace,
              payload: { task: openTask, kind: 'crossed' },
            },
          )
          continue
        }
        if (counts.opened >= rule.per_day) {
          block('limit_reached')
          continue
        }
        const id = newTaskId(at)
        counts.opened++
        counts.flips++
        opened.set(group, id)
        drafts.push(
          hubTaskCreated(id, {
            workspace: src.workspace,
            goal: expandGoal(rule.then.goal, { source: src.id }),
            context: [`source:${src.id}`],
            ...ready,
            role,
            rule: rule.id,
            open: 'triage',
            cond,
            mark: { target: 'triage_task', source: { id: src.id, origin: src.origin } },
            policyVersion: policiesAtCreate(d.home).version,
          }),
          {
            type: 'observation.crossed',
            workspace: src.workspace,
            payload: { ...crossed, outcome: 'opened', task: id },
          },
        )
      }
    }
    if (drafts.length === 0) return { judged: true }
    d.beforeAppend?.()
    const written = d.ledger.appendMany(drafts, {
      actor: 'hub',
      at,
      // 读状态、窗口与计数和写入之间账本没有别的写入（同一段同步代码；防的是将来有人在中间加了等待）。
      check: () =>
        d.ledger.seq() === seqBefore
          ? ok(null)
          : fail('retryable', 'hub_busy', '判定期间账本有别的写入'),
    })
    if (!written.ok) {
      d.logger?.warn('自动化判定没有写进账本，这批数据已收下', {
        source: src.id,
        code: written.error.code,
      })
      return { judged: false, note: JUDGE_FAILED_NOTE }
    }
    return { judged: true }
  }

  function safeJudge(batch: JudgeBatch): { judged: boolean; note?: string } {
    try {
      return judgeBatch(batch)
    } catch (err) {
      // 判定出了意外也不能让已收下的数据变成失败。
      d.logger?.warn('自动化判定出错，这批数据已收下', {
        source: batch.source.id,
        error: err instanceof Error ? err.name : 'unknown',
      })
      return { judged: false, note: JUDGE_FAILED_NOTE }
    }
  }

  /** 规则此刻要看知识线索时读知识库；不看线索的不读，读不到为 null。 */
  async function takeSignalView(roleId: string, ruleId: string): Promise<SignalView | null> {
    const wanted = allRules(workspaceRefsSync(d.home)).some(
      ({ entry, rule }) =>
        entry.ok &&
        entry.id === roleId &&
        rule.id === ruleId &&
        rule.if.check === 'knowledge_signals',
    )
    if (!wanted) return null
    const view = await readSignalView(d.home, localDate(new Date(d.now())))
    if (view === null)
      d.logger?.warn('读不到知识库，这次没有找知识线索', { role: roleId, rule: ruleId })
    return view
  }

  function fireSchedule(
    roleId: string,
    ruleId: string,
    planned: Date,
    knowledge: KnowledgeSnapshot,
    view?: SignalView | null,
    expectedCron?: string,
  ): Result<{ written: number }> {
    const at = d.now()
    const day = localDate(new Date(at))
    const since = new Date(at - 3 * DAY_MS).toISOString()
    const workspaces = workspaceRefsSync(d.home)
    // 触发时现读规则（核对只比较编号与时间，只改了动作时这里拿到的是新的）。
    const found = allRules(workspaces).find(
      ({ entry, rule }) => entry.id === roleId && rule.id === ruleId && rule.when.on === 'schedule',
    )
    if (found?.rule.when.on !== 'schedule' || found.rule.if.check === 'always')
      return ok({ written: 0 })
    if (expectedCron !== undefined && scheduleCron(found.rule) !== expectedCron)
      return ok({ written: 0 })
    const { entry, rule, index } = found
    const workspace = found.rule.when.workspace
    const group = scheduleGroup(roleId, rule.id, workspace)
    // 分组里有没结束的任务：这次什么也不做、不写账本。
    if (d.ledger.openAutomationTask(group)) return ok({ written: 0 })
    // 没有这条规则没派过的线索：同样什么也不做。放不进这张任务的不算派过，留给下一次。
    let signals: KnowledgeSignal[] | undefined
    if (rule.if.check === 'knowledge_signals') {
      // 角色文件写坏时不知道主人看得到什么，算不出有没有线索：不开、不提醒，角色页和诊断照常报。
      if (!view || !entry.ok) return ok({ written: 0 })
      const owner = entry.principal
      signals = knowledgeSignals(view, d.ledger, {
        owner,
        rule: rule.id,
        workspace,
        at,
        skipped: (kind) =>
          d.logger?.warn('有一条知识线索算不出标识，这次跳过', {
            role: roleId,
            rule: ruleId,
            kind,
          }),
      })
      if (signals.length === 0) return ok({ written: 0 })
      signals = signals.slice(0, KNOWLEDGE_SIGNALS_MAX)
    }
    const r = d.ledger.automationDay(roleId, rule.id, day, since)
    const counts: DayCounts = { ...r, outcomes: new Set(r.outcomes) }
    const ready = readiness(entry, rule, index, workspaces, { workspace, knowledge, at })
    const drafts: EventInput[] = []
    const base = {
      role: roleId,
      rule: rule.id,
      day,
      trigger: 'schedule' as const,
      target: { workspace },
      planned_at: planned.toISOString(),
    }
    const block = (reason: 'limit_reached' | 'misconfigured', not?: NotReady) => {
      if (counts.outcomes.has(reason)) return
      counts.outcomes.add(reason)
      if (not) Object.assign(counts, { detail: not.code, why: not.why })
      drafts.push({
        type: 'automation.fired',
        workspace,
        payload: {
          ...base,
          outcome: reason,
          ...(reason === 'misconfigured' && not ? { detail_code: not.code } : {}),
        },
      })
      blockedInbox(drafts, new Map(), {
        role: roleId,
        rule,
        day,
        workspace,
        reasons: reasonsOf(counts),
        opened: counts.opened,
        ...(counts.detail ? { detail: counts.detail } : {}),
        why: counts.why,
      })
    }
    if (!ready.ok) block('misconfigured', ready)
    else if (counts.opened >= rule.per_day) block('limit_reached')
    else {
      const id = newTaskId(at)
      drafts.push(
        hubTaskCreated(id, {
          workspace,
          goal: rule.then.goal,
          context: signals?.map((s) => s.text) ?? [],
          ...(signals ? { signals: signals.flatMap((s) => s.ids) } : {}),
          ...ready,
          role: roleId,
          rule: rule.id,
          open: 'task',
          cond: conditionDigest(rule),
          mark: { target: 'schedule_task' },
          policyVersion: policiesAtCreate(d.home).version,
        }),
        { type: 'automation.fired', workspace, payload: { ...base, outcome: 'opened', task: id } },
      )
    }
    if (drafts.length === 0) return ok({ written: 0 })
    const written = d.ledger.appendMany(drafts, { actor: 'hub', at })
    if (!written.ok) return written
    return ok({ written: written.data.length })
  }

  /**
   * 审查判定（D15）：逐条 `when: delivered` 规则看原任务与这份结果单——交付任务、不是试单、不是自动化开的、
   * 不是规则主人建的；项目在主人范围；固定约定名在 `names` 里；交单的不是主人、也不是本人。匹配的每条规则
   * 都写一条 `automation.fired{ trigger: delivered }`：开了（同批建单）、到了上限、或配置有问题。
   * 全部判完一次写入；写事务里再核这份结果单仍是原任务最新的一份，不是就什么也不写（新的那份另有判定）。
   */
  function fireDelivered(
    taskId: string,
    submissionId: string,
    submissionExternal: boolean,
    knowledge: KnowledgeSnapshot,
  ): Result<{ written: number }> {
    const task = d.ledger.getTask(taskId)
    if (!task || task.contract.trial) return ok({ written: 0 })
    // 审查任务同项目都看得到，会带出原任务和结果单的编号：只给经手人看的不审（add-task-sharing-rules D4）。
    if (visibilityOfTask(task).audience === 'holder') return ok({ written: 0 })
    const created = d.ledger.latestTaskEvent(taskId, 'task.created')
    if (created?.type !== 'task.created' || created.payload.automation !== undefined) {
      return ok({ written: 0 })
    }
    const latest = () => d.ledger.taskSubmissions(taskId).at(-1)?.submission_id ?? null
    const sub = d.ledger.taskSubmissions(taskId).find((s) => s.submission_id === submissionId)
    if (!sub || latest() !== submissionId) return ok({ written: 0 })
    // 本人交的不审（D15）。
    if (sub.submitted_by === USER_ACTOR) return ok({ written: 0 })
    const at = d.now()
    const day = localDate(new Date(at))
    const since = new Date(at - 3 * DAY_MS).toISOString()
    const workspaces = workspaceRefsSync(d.home)
    const deliverableName = task.deliverable?.name
    const taskExternal = d.ledger.taskObservation(taskId)?.external != null
    const opensExternal = taskExternal || submissionExternal
    const target = { task: taskId, submission_id: submissionId }
    const drafts: EventInput[] = []
    const inbox = new Map<string, EventInput>()
    for (const { entry, rule, index } of allRules(workspaces)) {
      if (rule.when.on !== 'delivered' || rule.if.check !== 'deliverable_is') continue
      const role = entry.id
      const owner = `role:${role}`
      // 不响应自己的产物：主人自己交的、自己建的都不审。
      if (sub.submitted_by === owner || created.actor === owner) continue
      if (deliverableName === undefined || !rule.if.names.includes(deliverableName)) continue
      // 项目要在主人范围（角色文件坏了读不出范围时照样往下走，由"能不能执行"记配置有问题）。
      if (entry.ok && !entry.principal.workspaces.includes(task.workspace)) continue
      const r = d.ledger.automationDay(role, rule.id, day, since)
      const counts: DayCounts = { ...r, outcomes: new Set(r.outcomes) }
      const base = { role, rule: rule.id, day, trigger: 'delivered' as const, target }
      let ready = readiness(entry, rule, index, workspaces, {
        workspace: task.workspace,
        knowledge,
        at,
      })
      // 原任务或这份结果单带外部内容：审查任务也带标记，主人必须能读外部内容（D15、P8）。
      if (ready.ok && entry.ok && opensExternal && !entry.principal.reads_external) {
        ready = { ok: false, code: 'external_reader_required' }
      }
      const block = (outcome: 'skipped_limit' | 'misconfigured', not?: NotReady) => {
        counts.outcomes.add(outcome)
        if (not) Object.assign(counts, { detail: not.code, why: not.why })
        drafts.push({
          type: 'automation.fired',
          workspace: task.workspace,
          payload: {
            ...base,
            outcome,
            ...(outcome === 'misconfigured' && not ? { detail_code: not.code } : {}),
          },
        })
        blockedInbox(drafts, inbox, {
          role,
          rule,
          day,
          workspace: task.workspace,
          reasons: reasonsOf(counts),
          opened: counts.opened,
          ...(counts.detail ? { detail: counts.detail } : {}),
          why: counts.why,
        })
      }
      if (!ready.ok) {
        block('misconfigured', ready)
        continue
      }
      if (counts.opened >= rule.per_day) {
        block('skipped_limit')
        continue
      }
      const id = newTaskId(at)
      drafts.push(
        hubTaskCreated(id, {
          workspace: task.workspace,
          goal: expandGoal(rule.then.goal, { task: taskId }),
          // 上下文指向原任务（D9），另一行写明审查的是哪一份结果单（一张审查只审一份）。
          context: [`task:${taskId}`, `审查对象：任务 ${taskId} 的这份结果单 ${submissionId}`],
          ...ready,
          role,
          rule: rule.id,
          open: 'review',
          cond: conditionDigest(rule),
          review_of: target,
          mark: {
            target: 'review_task',
            reviewed: {
              task: taskId,
              task_external: taskExternal,
              submission_external: submissionExternal,
            },
          },
          policyVersion: policiesAtCreate(d.home).version,
        }),
        {
          type: 'automation.fired',
          workspace: task.workspace,
          payload: { ...base, outcome: 'opened', task: id },
        },
      )
    }
    if (drafts.length === 0) return ok({ written: 0 })
    const written = d.ledger.appendMany(drafts, {
      actor: 'hub',
      at,
      // 建单前再核：这份结果单仍是原任务最新的一份（期间重交了就不审旧的）。
      check: () =>
        latest() === submissionId
          ? ok(null)
          : fail('failure', 'stale_submission', '这份结果单已经不是最新的，不再建审查任务'),
    })
    if (!written.ok) {
      if (written.error.code === 'stale_submission') return ok({ written: 0 })
      return written
    }
    return ok({ written: written.data.length })
  }

  function closeDayOver(): number {
    const today = localDate(new Date(d.now()))
    let closed = 0
    for (const item of d.ledger.listInboxItems({
      state: 'open',
      source: 'automation',
      limit: -1,
    })) {
      const date = item.id.slice(item.id.lastIndexOf('.') + 1)
      if (!item.id.startsWith('auto.') || date >= today) continue
      const r = d.ledger.appendMany(
        [
          {
            type: 'inbox.item_closed',
            ...(item.workspace ? { workspace: item.workspace } : {}),
            payload: { item_id: item.id, reason: 'day_over' },
          },
        ],
        { actor: 'hub' },
      )
      if (r.ok) closed++
      else d.logger?.warn('受阻条目没能按日关闭', { item: item.id, code: r.error.code })
    }
    return closed
  }

  /** 定时规则换成 cron（中枢本地时间）。 */
  function scheduleCron(rule: AutomationRule): string | null {
    if (rule.when.on !== 'schedule') return null
    const w = rule.when
    if (w.every_minutes !== undefined) return probeCron(w.every_minutes)
    const hm = (at: string) => {
      const [h, m] = at.split(':').map(Number)
      return `${m} ${h}`
    }
    if (w.daily_at !== undefined) return `${hm(w.daily_at)} * * *`
    if (w.weekly !== undefined) {
      const dow = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(w.weekly.day)
      return `${hm(w.weekly.at)} * * ${dow}`
    }
    return null
  }

  const rules: ConfigRuleGroup = {
    prefix: 'auto:',
    read: () => {
      const out: InternalRule[] = [
        {
          id: 'auto:day-over',
          cron: '0 0 * * *',
          // 停机跨过零点时启动后补一次（missed 也执行）。
          onFire: () => {
            closeDayOver()
          },
        },
      ]
      for (const { entry, rule } of allRules(workspaceRefsSync(d.home))) {
        const cron = scheduleCron(rule)
        // 写着"总是"的不登记：到点就开的写在做法页里（add-playbook-flows F10）。
        if (cron === null || rule.if.check === 'always') continue
        const role = entry.id
        out.push({
          id: `auto:${role}:${rule.id}`,
          cron,
          onFire: async (planned, missed) => {
            // 停机或睡眠错过的不补（D1）：下一次照常。
            if (missed) return
            // 先取知识库快照；等待之后 `fireSchedule` 同步现读规则、主人、项目与计数再写账。
            const knowledge = await d.knowledge.take()
            const view = await takeSignalView(role, rule.id)
            if (d.stopping?.()) return
            const r = fireSchedule(role, rule.id, planned, knowledge, view, cron)
            if (!r.ok)
              d.logger?.warn('定时规则没有记下', { role, rule: rule.id, code: r.error.code })
          },
        })
      }
      return out
    },
  }

  const sampleJudge: SampleJudge = {
    async prepare() {
      const knowledge = await d.knowledge.take()
      return (batch) => safeJudge({ ...batch, knowledge })
    },
  }

  return {
    judge: sampleJudge,
    rules,
    fireSchedule,
    closeDayOver,
    fireDelivered,
    takeKnowledge: () => d.knowledge.take(),
  }
}
