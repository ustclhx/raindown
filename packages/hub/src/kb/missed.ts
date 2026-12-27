import {
  GLOBAL_WORKSPACE_REF,
  type KbReader,
  localDate,
  type Principal,
  roleActor,
  type SearchInput,
  type SearchOutput,
  searchIndex,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'

/**
 * 搜不到的记录（add-knowledge-evolution D2）：检索在读者看得到的范围里没有任何知识按词对上时记一条 `kb.missed`
 * （只是意思相近的不算对上，add-knowledge-finding D6）。
 *
 * 只有定得准项目的才记：派工会话按它绑定的任务；角色要只能进一个项目（全局不算）、不能读外部内容，手上没有
 * 进行中的试单和自动化任务（检索不带任务，分不清是为哪件事搜的），自己也没有知识线索的规则。
 * 同一读者同一查询一天一次由账本的唯一索引保证；记不下来不影响检索的结果。
 */

export type MissedLedger = Pick<
  LedgerStore,
  | 'append'
  | 'getTask'
  | 'latestTaskEvent'
  | 'taskObservation'
  | 'roleOpenTrialRuns'
  | 'roleHasAutomationTask'
>

/** 谁在搜：派工会话给任务编号，角色给认证出的角色。 */
export type MissedReader = { task: string } | { role: Principal }

/** 这次搜空记到哪个项目、记成谁；不该记的为 null。 */
function placeOf(
  ledger: MissedLedger,
  who: MissedReader,
): { reader: string; workspace: string } | null {
  if ('task' in who) {
    const task = ledger.getTask(who.task)
    if (!task || (task.contract.kind === 'delivery' && task.contract.trial !== undefined))
      return null
    const created = ledger.latestTaskEvent(task.id, 'task.created')
    if (created?.type !== 'task.created' || created.payload.automation !== undefined) return null
    if (ledger.taskObservation(task.id)?.external != null) return null
    return { reader: `task:${task.id}`, workspace: task.workspace }
  }
  const p = who.role
  const [workspace, ...others] = p.workspaces.filter((w) => w !== GLOBAL_WORKSPACE_REF)
  if (workspace === undefined || others.length > 0 || p.reads_external) return null
  if ((p.automation ?? []).some((r) => r.if.check === 'knowledge_signals')) return null
  if (ledger.roleOpenTrialRuns(p.id).length > 0 || ledger.roleHasAutomationTask(p.id)) return null
  return { reader: roleActor(p.id), workspace }
}

/**
 * 这次检索是不是搜空了。是就给出记下来的办法，不是为 null。
 *
 * 这里只判断、不写：返回之前的最后一次复核才定得下这次检索作不作数，被拒的不能记。
 * 复核过了，由调用方用那时读到的身份调一次；它没有等待。
 */
export async function missedOf(
  o: { home: string; ledger: MissedLedger; at: number },
  who: MissedReader,
  reader: KbReader,
  input: SearchInput,
  found: SearchOutput,
): Promise<((confirmed: MissedReader) => void) | null> {
  const query = input.query?.trim() ?? ''
  // 目录请求不是检索；点名要外部调研的，查询可能抄自外部内容，不进账本。
  if (query === '' || input.research === true) return null
  // 有 `note` 就是按词都没对上。没有 `note` 又没有日志：对上的是知识。日志不是知识，只对上日志也算搜空。
  if (found.note === undefined && !found.results.some((r) => r.tier === 'journal')) return null
  if (placeOf(o.ledger, who) === null) return null
  // 没有筛选又都没对上：就是搜不到。只搜了某一级、某一种，或者结果里有日志的，不带这些再看一次。
  const settled = found.note !== undefined && input.tier === undefined && input.type === undefined
  if (!settled) {
    const all = await searchIndex(o.home, { query, limit: 1, includeJournal: false }, reader, {
      now: new Date(o.at),
    })
    if (!all.ok || all.data.note === undefined) return null
  }
  return (confirmed) => {
    const place = placeOf(o.ledger, confirmed)
    if (place === null) return
    o.ledger.append(
      {
        type: 'kb.missed',
        workspace: place.workspace,
        payload: { ...place, query, day: localDate(new Date(o.at)) },
      },
      { actor: 'hub', at: o.at },
    )
  }
}
