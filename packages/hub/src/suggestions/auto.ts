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

/** 重判的结果：可以自动生效（连同依据的提交与指纹），或为什么不行。 */
type Judged = { ok: true; commit: string; fingerprint: string } | { ok: false; why: AutoHeld }

export const autoTrippedText = (n: { applied: number; wrong: number }) =>
  `最近 30 天自动生效 ${n.applied} 条，其中 ${n.wrong} 条内容有误`

export function createAutoApply(deps: AutoDeps) {
  const { ledger, kb } = deps
  const git = kb.git ? { git: kb.git } : {}
  /** 正在试写的。 */
  const trying = new Set<string>()
  /** 停机前有没有提交了没记账的，启动后补记过一遍才清楚。 */
  let started = false
  /** 写到一半出错、不知道提交了没有的，同样要补记过一遍才清楚。 */
  const unsure = new Set<string>()

  const waiting = () => ledger.listSuggestions({ state: 'pending', lane: 'auto' }).filter(isKb)

  function record(s: KbRecord, commit: string, fingerprint: string): Result<unknown> {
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
   * 把已经提交、没记账的自动写入补记完。`clean` 为假：有一条的标记和历史对不上，那一条留给本人核对，
   * 之后不再自动写入。读不到历史、记不上账就失败，调用方停下后面的写入。
   */
  async function settle(): Promise<Result<{ clean: boolean }>> {
    const open = ledger.autoApplySwitchSeq() === null ? [] : waiting()
    let clean = true
    if (open.length > 0) {
      const marked = await autoMarkedSuggestions(kb.home, git)
      if (!marked.ok) return marked
      for (const s of open) {
        if (!marked.data.has(s.id)) continue
        const found = await findKbMark(kb.home, recordOf(s.payload), git)
        if (!found.ok) return found
        if (deps.stopped()) return fail('retryable', 'hub_busy', '中枢正在停止，请稍后重试')
        if (found.data.state !== 'found' || found.data.act !== 'auto') {
          clean = false
          continue
        }
        const written = record(s, found.data.commit, found.data.fingerprint)
        if (!written.ok) return written
      }
    }
    const released = !started || unsure.size > 0
    started = true
    unsure.clear()
    if (released) deps.onReleased?.()
    return ok({ clean })
  }

  /** 按这个角色、当前提交重判一次。 */
  async function rejudge(s: KbRecord, me: Principal): Promise<Judged> {
    const { path, after, base } = s.payload.kb_diff
    if (!me.can.includes('kb_propose') || !roleCoversWorkspace(me, s.workspace)) {
      return { ok: false, why: 'proposer_invalid' }
    }
    const facts = await readKbFacts(kb.home, path, after, git)
    if (!facts.ok || facts.data.commit === null) return { ok: false, why: 'unavailable' }
    if (facts.data.base !== base) return { ok: false, why: 'base_changed' }
    const { commit } = facts.data
    const knowledge = await readLaneKnowledge(kb.home, { id: path, after, commit }, git)
    if (!knowledge.ok) return { ok: false, why: 'unavailable' }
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
    if (!lane.auto) return { ok: false, why: 'rules_failed' }
    return { ok: true, commit, fingerprint: kbDiffFingerprint(recordOf(s.payload), facts.data) }
  }

  const rejudgeNow = async (s: KbRecord): Promise<Judged> => {
    const me = await deps.principals(s.by)
    return me.ok ? rejudge(s, me.data) : { ok: false, why: 'proposer_invalid' }
  }

  const pending = (id: string): KbRecord | null => {
    const s = ledger.getSuggestion(id)
    return s?.state === 'pending' && isKb(s) ? s : null
  }

  /** 依次核对、写入、记账（D6）；任一条不满足就停手，留给本人。`recheck` 按提的时候那份凭据重新认定角色。 */
  async function write(id: string, recheck: () => Promise<Result<Caller>>, lock: WriteLock) {
    const before = await settle()
    if (!before.ok || !before.data.clean) return
    const fresh = await recheck()
    if (deps.stopped() || !fresh.ok || fresh.data.kind !== 'role') return
    const s = pending(id)
    if (s === null || fresh.data.principal.id !== s.by) return
    const now = ledger.autoApplyStatus(kb.now())
    if (now.state !== 'on') return
    // 先核有没有越线：窗口往前走也会越线。
    if (autoApplyTripped(now.recent)) {
      ledger.append(
        {
          type: 'knowledge.auto_apply',
          payload: { state: 'off', by: 'hub', reason: autoTrippedText(now.recent) },
        },
        { actor: 'hub' },
      )
      return
    }
    const judged = await rejudge(s, fresh.data.principal)
    if (!judged.ok || deps.stopped()) return
    // 从这里到记完账，出任何错都要按标记核对一遍才算清楚。
    unsure.add(id)
    const done = await applyKbDiff(
      kb.home,
      recordOf(s.payload),
      { act: 'auto', fingerprint: judged.fingerprint, at: judged.commit },
      {
        lock,
        now: kb.now(),
        ...git,
        ...(kb.gitleaksBin === undefined ? {} : { gitleaksBin: kb.gitleaksBin }),
        ...(deps.interrupt ? { interrupt: deps.interrupt } : {}),
      },
    )
    if (!done.ok) return
    await deps.interrupt?.('recording')
    if (deps.stopped()) return
    if (!record(s, done.data.commit, judged.fingerprint).ok) return
    unsure.delete(id)
    await deps.interrupt?.('recorded')
  }

  return {
    settle,
    rejudge: rejudgeNow,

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
      return !started && ledger.autoApplySwitchSeq() !== null && pending(id)?.lane === 'auto'
    },

    /** 可以自动生效、现在却在等本人批的原因；不是这种建议为 null。只读，每次现算。 */
    async blockOf(id: string): Promise<AutoHeld | null> {
      const s = pending(id)
      if (s?.lane !== 'auto') return null
      if (ledger.autoApplyStatus(kb.now()).state !== 'on') return 'trial'
      if (s.created_seq < (ledger.autoApplySwitchSeq() ?? 0)) return 'before_on'
      const judged = await rejudgeNow(s)
      if (!judged.ok) return judged.why
      const checked = await checkKbApply(kb.home, recordOf(s.payload), judged.fingerprint, {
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

    /** 开、关；原来就是这样的不写事件。开启时现算够不够。 */
    set(state: 'on' | 'off'): Result<{ auto_apply: AutoApplyStatus; changed: boolean }> {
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
