import {
  AUTO_APPLY_TRIAL_WRONG_MAX,
  type AutoApplyStatus,
  type AutoHeld,
  applyKbDiff,
  autoApplyTripped,
  autoMarkedSuggestions,
  type Caller,
  checkKbApply,
  fail,
  findKbMark,
  kbDiffFingerprint,
  ok,
  type Principal,
  type Result,
  readKbFacts,
  readLaneKnowledge,
  USER_ACTOR,
  type WriteLock,
} from '@raindown/core'
import type { EventInput, LedgerStore, SuggestionRecord } from '../ledger/store.ts'
import {
  type KbApproveHubPoint,
  type KbDiffDeps,
  type KbDiffSuggestion,
  maybeAuto,
  recordOf,
  roleCoversWorkspace,
} from './kb-diff.ts'
import { laneOf } from './lane.ts'

/**
 * 自动写入（add-knowledge-evolution design D6）：本人开启之后，标为可以自动生效的修改先照常入账为待批，再由这里
 * 立即试一次。写入走本人批准的同一条路（`applyKbDiff`）。任何一步停下都不重试、不还原：它要么还在"等你"，要么
 * 已经提交，由下一次进锁时按标记补记（`settle`）。
 *
 * 除 `held`、`blockOf` 外，全部要在统一写锁里调用。
 */

export interface AutoDeps {
  ledger: LedgerStore
  kb: KbDiffDeps
  principals: (id: string) => Promise<Result<Principal>>
  stopped: () => boolean
  interrupt?: ((point: KbApproveHubPoint) => void | Promise<void>) | undefined
  /** 先前压着的条目弄清楚了，可以推送了。 */
  onReleased?: (() => void) | undefined
  /** 关掉这条建议的收件箱条目（条目还开着才有）。 */
  closeItem: (id: string) => EventInput[]
}

type KbRecord = SuggestionRecord & { payload: KbDiffSuggestion }
const isKb = (s: SuggestionRecord): s is KbRecord => s.payload.kind === 'kb_diff'

/** 重判要用的知识库事实都读好了：依据哪个提交、那时的指纹；`judge` 同步，按这个角色此刻的权限和账本此刻的事实判。 */
interface Prepared {
  commit: string
  fingerprint: string
  judge: (me: Principal) => AutoHeld | null
}

export const autoTrippedText = (n: { applied: number; wrong: number }) =>
  `最近 30 天自动生效 ${n.applied} 条，其中 ${n.wrong} 条内容有误`

/** 文件恢复成功的那条记录（D7 第 3 步）。 */
export const restoredEvent = (
  s: Pick<SuggestionRecord, 'id' | 'workspace'>,
  commit: string,
): EventInput => ({
  type: 'suggestion.restored',
  workspace: s.workspace,
  payload: { id: s.id, restored: true, commit },
})

export function createAutoApply(deps: AutoDeps) {
  const { ledger, kb } = deps
  const git = kb.git ? { git: kb.git } : {}
  /** 正在试写的。 */
  const trying = new Set<string>()
  /** 停机前有没有提交了没记账的，启动后补记过一遍才清楚。 */
  let started = false
  /** 写到一半出错、不知道提交了没有的，同样要补记过一遍才清楚。 */
  const unsure = new Set<string>()

  /** 最近一次开启之后提出、还没有结果的：只有它们可能是自动写进去的。 */
  const waiting = () =>
    ledger
      .listSuggestions({ state: 'pending', lane: 'auto' })
      .filter(isKb)
      .filter((s) => maybeAuto(ledger, s))
  const record = (s: KbRecord) => recordOf(s.payload, maybeAuto(ledger, s))

  function recordApplied(s: KbRecord, commit: string, fingerprint: string): Result<unknown> {
    const { path, after_digest } = s.payload.kb_diff
    return ledger.appendMany(
      [
        {
          type: 'suggestion.auto_approved',
          workspace: s.workspace,
          payload: {
            id: s.id,
            fingerprint,
            effect: { kind: 'kb_diff', path, commit, after_digest },
          },
        },
        ...deps.closeItem(s.id),
      ],
      { actor: 'hub' },
    )
  }

  /**
   * 把已经提交、没记账的自动写入与退回补记完。标记和历史对不上的，只冻结那一条：不能批、驳、取代，也不会再自动写，
   * 留给本人核对，别的照常。读不到历史、记不上账就失败，调用方停下后面的写入。
   */
  async function settle(): Promise<Result<null>> {
    const open = waiting()
    if (open.length > 0) {
      const marked = await autoMarkedSuggestions(kb.home, git)
      if (!marked.ok) return marked
      for (const s of open) {
        if (!marked.data.has(s.id)) continue
        const found = await findKbMark(kb.home, record(s), git)
        if (!found.ok) return found
        if (deps.stopped()) return fail('retryable', 'hub_busy', '中枢正在停止，请稍后重试')
        if (found.data.state !== 'found' || found.data.act !== 'auto') continue
        const written = recordApplied(s, found.data.commit, found.data.fingerprint)
        if (!written.ok) return written
      }
    }
    for (const s of ledger.listSuggestions({ unfinishedRevert: true }).filter(isKb)) {
      const found = await findKbMark(kb.home, record(s), git)
      if (!found.ok) return found
      if (deps.stopped()) return fail('retryable', 'hub_busy', '中枢正在停止，请稍后重试')
      if (found.data.state !== 'found' || found.data.reverted === null) continue
      const written = ledger.append(restoredEvent(s, found.data.reverted), { actor: 'hub' })
      if (!written.ok) return written
    }
    const released = !started || unsure.size > 0
    started = true
    unsure.clear()
    if (released) deps.onReleased?.()
    return ok(null)
  }

  /** 按当前提交把重判要用的知识库事实读好。 */
  async function prepare(s: KbRecord): Promise<Prepared | AutoHeld> {
    const { path, after, base } = s.payload.kb_diff
    const facts = await readKbFacts(kb.home, path, after, git)
    if (!facts.ok || facts.data.commit === null) return 'unavailable'
    if (facts.data.base !== base) return 'base_changed'
    const { commit } = facts.data
    const knowledge = await readLaneKnowledge(kb.home, { id: path, after, commit }, git)
    if (!knowledge.ok) return 'unavailable'
    const judge = (me: Principal): AutoHeld | null => {
      if (!me.can.includes('kb_propose') || !roleCoversWorkspace(me, s.workspace))
        return 'proposer_invalid'
      const lane = laneOf(
        ledger,
        me,
        {
          id: path,
          after,
          workspace: s.workspace,
          from_task: s.payload.from_task,
          external: s.payload.provenance !== undefined,
        },
        knowledge.data,
        kb.now(),
      )
      return lane.auto ? null : 'rules_failed'
    }
    return { commit, fingerprint: kbDiffFingerprint(record(s), facts.data), judge }
  }

  /** 按提的角色此刻的文件判；等待都在判之前，返回时的结论就是此刻的。 */
  const judgeNow = async (s: KbRecord, ready: Prepared | AutoHeld): Promise<AutoHeld | null> => {
    if (typeof ready === 'string') return ready
    const me = await deps.principals(s.by)
    return me.ok ? ready.judge(me.data) : 'proposer_invalid'
  }

  const pending = (id: string): KbRecord | null => {
    const s = ledger.getSuggestion(id)
    return s?.state === 'pending' && isKb(s) ? s : null
  }

  /** 依次核对、写入、记账（D6）；任一条不满足就停手，留给本人。`recheck` 按提的时候那份凭据重新认定角色。 */
  async function write(id: string, recheck: () => Promise<Result<Caller>>, lock: WriteLock) {
    const before = await settle()
    if (!before.ok || deps.stopped()) return
    const s = pending(id)
    // 开关中途关过又开的，不是这一轮提的，留给本人。
    if (s === null || !maybeAuto(ledger, s)) return
    const ready = await prepare(s)
    if (typeof ready === 'string') return
    /**
     * 凭据、权限和任务的事实不归写锁管，30 天的窗口也一直在往前走：等全部耗时的检查做完、落笔之前再判，
     * 不满足就停手；出错多了就在这时停用（D5）。
     */
    const confirm = async (): Promise<Result<null>> => {
      const notNow = fail('failure', 'conflict', '现在不能自动生效了', { reason: 'not_auto' })
      const fresh = await recheck()
      if (deps.stopped()) return notNow
      const { recent } = ledger.autoApplyStatus(kb.now())
      if (autoApplyTripped(recent)) {
        ledger.append(
          {
            type: 'knowledge.auto_apply',
            payload: { state: 'off', by: 'hub', reason: autoTrippedText(recent) },
          },
          { actor: 'hub' },
        )
        return notNow
      }
      return fresh.ok &&
        fresh.data.kind === 'role' &&
        fresh.data.principal.id === s.by &&
        pending(id) !== null &&
        ready.judge(fresh.data.principal) === null
        ? ok(null)
        : notNow
    }
    // 从这里到记完账，出任何错都要按标记核对一遍才算清楚。
    unsure.add(id)
    const done = await applyKbDiff(
      kb.home,
      record(s),
      { act: 'auto', fingerprint: ready.fingerprint, at: ready.commit },
      {
        lock,
        confirm,
        now: kb.now(),
        ...git,
        ...(kb.gitleaksBin === undefined ? {} : { gitleaksBin: kb.gitleaksBin }),
        ...(deps.interrupt ? { interrupt: deps.interrupt } : {}),
      },
    )
    if (!done.ok) return
    await deps.interrupt?.('recording')
    if (deps.stopped()) return
    if (!recordApplied(s, done.data.commit, ready.fingerprint).ok) return
    unsure.delete(id)
    await deps.interrupt?.('recorded')
  }

  return {
    settle,

    /**
     * 本人裁决时算不算试判的样本（D5）：知识库的事实先读好，返回的函数在写入之前调用，按那一刻的角色与任务事实判。
     * `commit` 是写的时候按哪个提交核的，和读事实的不是同一个就不算。
     */
    async countable(s: KbRecord): Promise<(commit?: string) => Promise<boolean>> {
      const ready = await prepare(s)
      return async (commit) =>
        typeof ready !== 'string' &&
        (commit === undefined || commit === ready.commit) &&
        (await judgeNow(s, ready)) === null
    },

    /** 入账之前先占上，入账后立即可见的条目就不会先被推送。 */
    begin: (id: string) => {
      trying.add(id)
    },
    trying: (id: string) => trying.has(id),
    end: (id: string) => {
      trying.delete(id)
    },

    /** 试一次。写没写成都不影响这条建议已经提出；没弄清写到哪一步时，当场核对一遍历史。 */
    async attempt(id: string, recheck: () => Promise<Result<Caller>>, lock: WriteLock) {
      try {
        await write(id, recheck, lock)
      } finally {
        if (unsure.has(id) && !deps.stopped()) await settle()
      }
    },

    /** 正在试写、或可能已经写进去还没记账的：先不推送，也不进日报。 */
    held(id: string): boolean {
      if (trying.has(id)) return true
      if (unsure.has(id)) return true
      const s = started ? null : pending(id)
      return s !== null && maybeAuto(ledger, s)
    },

    /** 可以自动生效、现在却在等本人批的原因；不是这种建议为 null。只读，每次现算。 */
    async blockOf(id: string): Promise<AutoHeld | null> {
      const s = pending(id)
      if (s?.lane !== 'auto') return null
      if (ledger.autoApplyStatus(kb.now()).state !== 'on') return 'trial'
      if (!maybeAuto(ledger, s)) return 'before_on'
      const ready = await prepare(s)
      const why = await judgeNow(s, ready)
      if (typeof ready === 'string' || why !== null) return why
      const checked = await checkKbApply(kb.home, record(s), ready.fingerprint, {
        now: kb.now(),
        ...git,
        ...(kb.gitleaksBin === undefined ? {} : { gitleaksBin: kb.gitleaksBin }),
      })
      if (!checked.ok) {
        const reason = (checked.error.details as { reason?: string } | undefined)?.reason
        return reason === 'uncommitted_changes' || reason === 'base_changed'
          ? reason
          : 'check_failed'
      }
      return 'not_finished'
    },

    status: (): AutoApplyStatus => ledger.autoApplyStatus(kb.now()),

    /** 开、关；原来就是这样的不写事件。开启时现算够不够。历史读不全时不能改：试判进度会跟着清零，先补全再说。 */
    async set(
      state: 'on' | 'off',
    ): Promise<Result<{ auto_apply: AutoApplyStatus; changed: boolean }>> {
      const now = ledger.autoApplyStatus(kb.now())
      if ((now.state === 'on') === (state === 'on')) return ok({ auto_apply: now, changed: false })
      if (state === 'on' && !now.ready) {
        return fail('failure', 'conflict', notReadyText(now), {
          reason: 'trial_not_ready',
          judged: now.judged,
          wrong: now.wrong,
          missing: now.missing,
        })
      }
      // 补记只在有本轮待批的时候才读历史，这里不管有没有都要确认读得全。
      const history = await autoMarkedSuggestions(kb.home, git)
      if (!history.ok) return history
      if (deps.stopped()) return fail('retryable', 'hub_busy', '中枢正在停止，请稍后重试')
      const written = ledger.append(
        { type: 'knowledge.auto_apply', payload: { state, by: 'user' } },
        { actor: USER_ACTOR },
      )
      if (!written.ok) return written
      return ok({ auto_apply: ledger.autoApplyStatus(kb.now()), changed: true })
    },
  }
}

const notReadyText = (s: AutoApplyStatus): string =>
  [
    '还不能开启自动生效：',
    s.missing > 0 ? `已判 ${s.judged} 条，还差 ${s.missing} 条` : `最近 ${s.judged} 条里`,
    s.wrong > AUTO_APPLY_TRIAL_WRONG_MAX || s.missing === 0
      ? `${s.missing > 0 ? '，' : ''}判错 ${s.wrong} 条，最多只能错 ${AUTO_APPLY_TRIAL_WRONG_MAX} 条`
      : '',
  ].join('')
