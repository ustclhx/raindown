import {
  autoApplyTripped,
  autoRecentText,
  checkKbRevert,
  fail,
  type KbRevertView,
  ok,
  type Result,
  revertKbDiff,
  type suggestionsRevertData,
  type suggestionsRevertRequest,
  USER_ACTOR,
  type WriteLock,
} from '@raindown/core'
import type { z } from 'zod'
import type { EventInput, LedgerStore, SuggestionRecord } from '../ledger/store.ts'
import { restoredEvent } from './auto.ts'
import {
  type KbApproveHubPoint,
  type KbDiffDeps,
  type KbDiffSuggestion,
  maybeAuto,
  recordOf,
} from './kb-diff.ts'

/**
 * 退回一份已生效的知识差异（add-knowledge-evolution design D7）：先只读检查能不能恢复，再记判断（"内容有误"多到要停用时
 * 同批停用自动生效；不能恢复的同批写明原因，到此为止），最后才动文件。账本里只有退回、没有恢复结果，就一定是检查通过
 * 之后停下的，本人可以接着恢复，判断不变。
 *
 * 全部在统一写锁里、先补记完（`settle`）再调用。
 */

type RevertRequest = z.infer<typeof suggestionsRevertRequest>
type RevertData = z.infer<typeof suggestionsRevertData>

/** 退回的判断与文件恢复了没有；没退过为 null。提交号与没恢复的原因只给本人（原因里会点到别的条目）。 */
export function revertViewOf(
  s: Pick<SuggestionRecord, 'reverted' | 'restored'>,
  owner: boolean,
): KbRevertView | null {
  if (s.reverted === null) return null
  const { kind, note, at } = s.reverted
  const done = s.restored
  return {
    kind,
    ...(note === undefined ? {} : { note }),
    at,
    file: done === null ? 'unfinished' : done.restored ? 'restored' : 'not_restored',
    ...(owner && done?.restored === true ? { commit: done.commit } : {}),
    ...(owner && done?.restored === false ? { reason: done.reason } : {}),
  }
}

const refused = (reason: string, message: string): Result<never> =>
  fail('failure', 'conflict', message, { reason })

export function createRevert(deps: {
  ledger: LedgerStore
  kb: KbDiffDeps
  stopped: () => boolean
  interrupt?: ((point: KbApproveHubPoint) => void | Promise<void>) | undefined
}) {
  const { ledger, kb } = deps
  const record = (s: SuggestionRecord & { payload: KbDiffSuggestion }) =>
    recordOf(s.payload, maybeAuto(ledger, s))
  const busy = () => fail('retryable', 'hub_busy', '中枢正在停止，请稍后重试')
  const options = () => ({
    now: kb.now(),
    registeredSecrets: kb.registeredSecrets,
    ...(kb.git ? { git: kb.git } : {}),
    ...(kb.gitleaksBin === undefined ? {} : { gitleaksBin: kb.gitleaksBin }),
  })
  const notRestored = (s: SuggestionRecord, reason: string): EventInput => ({
    type: 'suggestion.restored',
    workspace: s.workspace,
    payload: { id: s.id, restored: false, reason },
  })

  /** 第 3 步：恢复文件并记下结果；`resume` 是接着恢复。中间又被改过的不动它，记"没恢复"。 */
  async function restore(
    s: SuggestionRecord & { payload: KbDiffSuggestion },
    how: { commit: string; resume: boolean; impact: string | undefined },
    lock: WriteLock,
  ): Promise<Result<unknown>> {
    const done = await revertKbDiff(kb.home, record(s), how, {
      ...options(),
      lock,
      ...(deps.interrupt ? { interrupt: deps.interrupt } : {}),
    })
    if (!done.ok && done.error.code !== 'kb_not_restorable') return done
    await deps.interrupt?.('recording')
    if (deps.stopped()) return busy()
    const written = ledger.append(
      done.ok ? restoredEvent(s, done.data.commit) : notRestored(s, done.error.message),
      { actor: 'hub' },
    )
    if (written.ok) await deps.interrupt?.('recorded')
    return written
  }

  return async function revert(
    id: string,
    req: RevertRequest,
    lock: WriteLock,
  ): Promise<Result<RevertData>> {
    const s = ledger.getSuggestion(id)
    const { payload, effect } = s ?? {}
    if (s?.state !== 'approved' || payload?.kind !== 'kb_diff' || effect?.kind !== 'kb_diff') {
      return refused('not_applied', '只有已经写进知识库的知识修改才能退回')
    }
    const entry = { ...s, payload }
    const view = (off?: string): Result<RevertData> => {
      const now = ledger.getSuggestion(id)
      const shown = now && revertViewOf(now, true)
      if (!shown) return fail('failure', 'internal_error', '退回写入后不可见')
      return ok({ id, revert: shown, ...(off === undefined ? {} : { auto_apply_off: off }) })
    }

    if ('resume' in req) {
      if (s.reverted === null) return refused('nothing_to_resume', '这份修改没有退回过')
      if (s.restored !== null) return view()
      const { impact } = req
      const done = await restore(entry, { commit: effect.commit, resume: true, impact }, lock)
      return done.ok ? view() : done
    }

    if (s.reverted !== null) return refused('already_reverted', '这份修改已经退回过了')
    const how = { commit: effect.commit, impact: req.impact }
    const checked = await checkKbRevert(kb.home, record(entry), how, options())
    // 读不出、查不了，不知道能不能恢复，或者影响和看到的不同：什么都不记，稍后再试。
    if (!checked.ok && checked.error.code !== 'kb_not_restorable') return checked
    if (deps.stopped()) return busy()
    const events: { event: EventInput; actor: string }[] = [
      {
        event: {
          type: 'suggestion.reverted',
          workspace: s.workspace,
          payload: { id, kind: req.kind, ...(req.note === undefined ? {} : { note: req.note }) },
        },
        actor: USER_ACTOR,
      },
    ]
    let off: string | undefined
    if (req.kind === 'wrong' && ledger.autoApplyStatus(kb.now()).state === 'on') {
      const recent = ledger.autoApplyIfWrong(id, kb.now())
      if (autoApplyTripped(recent)) {
        off = autoRecentText(recent)
        events.push({
          event: {
            type: 'knowledge.auto_apply',
            payload: { state: 'off', by: 'hub', reason: off },
          },
          actor: 'hub',
        })
      }
    }
    if (!checked.ok) events.push({ event: notRestored(s, checked.error.message), actor: 'hub' })
    const judged = ledger.appendMany(
      events.map((e) => e.event),
      { actor: USER_ACTOR, actors: events.map((e) => e.actor) },
    )
    if (!judged.ok) return judged
    // 判断已经记下。文件没恢复完的，状态里写明，本人可以接着恢复。
    if (checked.ok) await restore(entry, { ...how, resume: false }, lock)
    return view(off)
  }
}
