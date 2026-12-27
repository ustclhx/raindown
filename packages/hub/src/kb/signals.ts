import {
  classifyEntryId,
  entryVisible,
  type GitReadOptions,
  GLOBAL_WORKSPACE_REF,
  headCommitOf,
  isCurrent,
  type KbRoleFacts,
  KNOWLEDGE_SIGNAL_KINDS,
  type KnowledgeSignalKind,
  kbReaderOfRole,
  knowledgeSignalIdOf,
  localDate,
  type PathChange,
  parseFrontmatter,
  patrolSnapshot,
  raindownPaths,
  readHeadSnapshot,
  readPathChanges,
  roleActor,
  sourceLinks,
  type TrustedEntry,
  validateKbFile,
  visibilityOfTask,
} from '@raindown/core'
import type { LedgerStore } from '../ledger/store.ts'

/**
 * 知识线索（add-knowledge-evolution D2）：不用模型，从账本和知识库的当前提交现算，不另存一份。
 *
 * 每条线索只属于一个项目：出自任务的归任务的项目，出自条目的归条目的项目，全局条目的归 `ws/global`。
 * 派进任务的那句话，项目里能看到任务的角色都看得到，所以只写种类、对象标识和怎么看全文：不抄退回原因和
 * 问题说明，也不写问题指的是哪一条（它可能是别人看不到的）。
 *
 * 分两步：`readSignalView` 先异步读知识库；`knowledgeSignals` 在开任务的同步段里结合账本算，中间没有等待。
 */

/** 派进任务的巡检问题。 */
const PATROL_SIGNALS = ['stale', 'broken_link', 'no_source'] as const
type PatrolSignal = (typeof PATROL_SIGNALS)[number]
/** 巡检问题没有"哪一次"可带：同一条规则隔这么久才再派。 */
const PATROL_AGAIN_MS = 30 * 86_400_000
/** 一条线索在合同里最多占多少字节（按 JSON 编码算）。 */
export const SIGNAL_TEXT_MAX_BYTES = 200

export interface SignalView {
  entries: ReadonlyMap<string, TrustedEntry>
  /** `target` 是巡检报的原样，只用来算标识；`named` 为真才能写给看任务的人，`readable` 是角色读不读得到这一条。 */
  issues: readonly {
    kind: PatrolSignal
    id: string
    target?: string
    named: boolean
    readable: boolean
    workspace: string
  }[]
  /** 技能里现在读得到的文件（条目标识）。 */
  attachments: ReadonlySet<string>
  /** 知识条目所在的文件最近被哪几次提交改过，新的在前；只读到最早的核实日期为止。 */
  changes: readonly PathChange[]
}

/** 写进任务的一句话。同一份结果单的几个问题合成一句：句数和字数都不露出有几个；`ids` 照旧一个问题一项。 */
export interface KnowledgeSignal {
  ids: string[]
  kind: KnowledgeSignalKind
  text: string
}

export type SignalLedger = Pick<
  LedgerStore,
  | 'knowledgeSignalEvents'
  | 'dispatchedSignals'
  | 'getTask'
  | 'latestTaskEvent'
  | 'taskObservation'
  | 'outcomeById'
  | 'listSuggestions'
>

const workspaceOf = (e: Pick<TrustedEntry, 'workspaces'>): string =>
  e.workspaces[0] ?? GLOBAL_WORKSPACE_REF

const verifiedOn = (e: TrustedEntry): string | null => {
  const v = (e.header as { verified_on?: unknown }).verified_on
  return e.tier === 'internal' && typeof v === 'string' ? v : null
}

/** 出处里的可信条目，按条目标识去重；技能里的文件归到技能。 */
function sourceEntries(e: TrustedEntry, entries: ReadonlyMap<string, TrustedEntry>) {
  const { sources } = e.header as { sources?: unknown }
  const ids = new Set(
    sourceLinks(Array.isArray(sources) ? sources : []).flatMap(({ entry }) =>
      entry === null ? [] : [entry.kind === 'skill_file' ? entry.root : entry.id],
    ),
  )
  return [...ids].flatMap((id) => {
    const found = id === e.id ? undefined : entries.get(id)
    return found === undefined ? [] : [found]
  })
}

/** 读知识库的当前提交；读不到为 null（这次不找线索，下次再来）。 */
export async function readSignalView(
  home: string,
  today: string,
  git: GitReadOptions = {},
): Promise<SignalView | null> {
  const head = await headCommitOf(home, git)
  if (!head.ok) return null
  const read = await readHeadSnapshot(home, head.commit, git)
  if (!read.ok) return null
  const { snapshot } = read
  const patrol = await patrolSnapshot(home, snapshot, { today })
  if (patrol === null) return null
  const entries = new Map(snapshot.entries.map((e) => [e.id, e]))
  const files = new Map(snapshot.files.map((f) => [f.path, f]))
  const issues = patrol.flatMap((i) => {
    const kind = PATROL_SIGNALS.find((k) => k === i.kind)
    if (kind === undefined) return []
    const found = { kind, id: i.id, ...(i.target === undefined ? {} : { target: i.target }) }
    const entry = entries.get(i.id)
    if (entry !== undefined) {
      // 取代它的那一条，别的角色未必看得到：断在这里时不写目标。
      const by = (entry.header as { superseded_by?: unknown }).superseded_by
      const named = i.target !== undefined && i.target !== by
      return [{ ...found, named, readable: true, workspace: workspaceOf(entry) }]
    }
    // 没出处的过不了校验，不在条目里：项目从头部取。
    const text = files.get(`${i.id}.md`)?.read()
    const head = text === undefined ? null : parseFrontmatter(Buffer.from(text).toString('utf8'))
    const workspace = head?.ok ? head.data.data.workspace : undefined
    return [
      {
        ...found,
        named: false,
        readable: false,
        workspace: typeof workspace === 'string' ? workspace : GLOBAL_WORKSPACE_REF,
      },
    ]
  })
  const attachments = new Set(
    snapshot.files.flatMap((f) => {
      const p = classifyEntryId(f.path)
      if (p?.kind !== 'skill_file' || (f.type ?? 'file') !== 'file') return []
      const checked = validateKbFile(f.path, f.read())
      return checked.ok && checked.data.tier === 'skill_file' ? [p.id] : []
    }),
  )
  const since = snapshot.entries
    .filter((e) => isCurrent(e) && sourceEntries(e, entries).length > 0)
    .flatMap((e) => verifiedOn(e) ?? [])
    .sort()[0]
  if (since === undefined) return { entries, issues, attachments, changes: [] }
  const changes = await readPathChanges(raindownPaths(home).brain, head.commit, since, git)
  return changes.ok ? { entries, issues, attachments, changes: changes.data } : null
}

/** 按 JSON 编码的字节数截断，不切断字符。 */
function clipSignal(text: string): string {
  const fits = (t: string) => Buffer.byteLength(JSON.stringify(t), 'utf8') <= SIGNAL_TEXT_MAX_BYTES
  if (fits(text)) return text
  const chars = [...text]
  while (chars.length > 0 && !fits(`${chars.join('')}…`)) chars.pop()
  return `${chars.join('')}…`
}

const PATROL_TEXT = {
  stale: (id: string) => `过期：${id} 很久没有核实过了`,
  broken_link: (id: string, target?: string) =>
    `断链：${id} 里写的${target === undefined ? '一条' : ` ${target} `}找不到了`,
  no_source: (id: string) => `没出处：${id} 没有可用的出处`,
} as const satisfies Record<PatrolSignal, (id: string, target?: string) => string>

const patrolText = (i: SignalView['issues'][number]): string =>
  `${PATROL_TEXT[i.kind](i.id, i.named ? i.target : undefined)}，${
    i.readable ? '用 kb_get 看原条目' : '检索和 kb_get 都读不到它，要使用者处理'
  }`

/**
 * 这条规则还没派过的线索，按种类的次序，同一种先旧后新。`owner` 是规则主人此刻的权限，`workspace` 是规则写的项目。
 * 标识算不出来的那一条跳过（`skipped` 收到它的种类），重复的只留第一条：账本整批拒收，不能让一条拖累别的。
 */
export function knowledgeSignals(
  view: SignalView,
  ledger: SignalLedger,
  o: {
    owner: KbRoleFacts
    rule: string
    workspace: string
    at: number
    skipped?: (kind: KnowledgeSignalKind) => void
  },
): KnowledgeSignal[] {
  const me = roleActor(o.owner.id)
  const reader = kbReaderOfRole(o.owner)
  const found: Record<KnowledgeSignalKind, KnowledgeSignal[]> = {
    reported: [],
    returned: [],
    outcome_missed: [],
    source_changed: [],
    missed: [],
    patrol: [],
  }
  const ids = new Set<string>()
  const add = (kind: KnowledgeSignalKind, parts: (string | number)[], text: string) => {
    let id: string
    try {
      id = knowledgeSignalIdOf(kind, parts)
    } catch {
      o.skipped?.(kind)
      return
    }
    if (ids.has(id)) return
    ids.add(id)
    const last = found[kind].at(-1)
    if (kind === 'reported' && last?.text === text) last.ids.push(id)
    else found[kind].push({ ids: [id], kind, text: clipSignal(text) })
  }

  /** 只触发一跳：试单、自动化开的、规则主人自己建的任务都不算；带外部标记的由本人在任务页看。 */
  const counts = (taskId: string): boolean => {
    const task = ledger.getTask(taskId)
    if (!task || task.contract.trial !== undefined) return false
    // 线索会写进同项目都看得到的任务：只给经手人看的不算（add-task-sharing-rules D4）。
    if (visibilityOfTask(task).audience === 'holder') return false
    const created = ledger.latestTaskEvent(taskId, 'task.created')
    return (
      created?.type === 'task.created' &&
      created.payload.automation === undefined &&
      created.actor !== me &&
      ledger.taskObservation(taskId)?.external == null
    )
  }
  const visible = (id: string): boolean => {
    const p = classifyEntryId(id)
    if (p?.kind === 'skill_file' && !view.attachments.has(id)) return false
    const entry = view.entries.get(p?.kind === 'skill_file' ? p.root : id)
    return entry !== undefined && entryVisible(entry, reader)
  }

  for (const e of ledger.knowledgeSignalEvents(o.workspace)) {
    if (e.type === 'task.submitted') {
      const task = e.task_id
      if (task === undefined || e.actor === me || !counts(task)) continue
      const sub = e.payload.submission_id
      e.payload.knowledge?.problems?.forEach((p, i) => {
        if (p.kind !== 'missing' && !visible(p.id)) return
        add(
          'reported',
          [sub, i],
          // 不写第几个：看任务的人未必看得到全部问题，序号会露出还有别的。
          `报上来的问题：任务 ${task} 的结果单 ${sub} 里写了知识问题，用 task_show 的 section=history 看`,
        )
      })
    } else if (e.type === 'task.returned' || e.type === 'task.requeued') {
      if (e.task_id === undefined || !counts(e.task_id)) continue
      add(
        'returned',
        [e.seq],
        `被退回：任务 ${e.task_id} 的结果被退回过，用 task_show 的 section=history 看原因`,
      )
    } else if (e.type === 'kb.missed') {
      const { reader: who, query } = e.payload
      if (who === me || (who.startsWith('task:') && !counts(who.slice(5)))) continue
      add('missed', [e.seq], `搜不到：「${query.replace(/\s+/g, ' ').trim()}」`)
    } else if (e.type === 'outcome.judged') {
      const decision = ledger.outcomeById(e.payload.record)?.decision
      const entry = decision === undefined ? undefined : view.entries.get(decision)
      if (!entry || !isCurrent(entry) || workspaceOf(entry) !== o.workspace) continue
      add(
        'outcome_missed',
        [entry.id, e.seq],
        `没达标：决策 ${entry.id} 到期判定没有达标，用 kb_get 看它和它的成效`,
      )
    }
  }

  // 规则主人提的修改（和它被退回时的恢复）造成的变化不算，不然它会一直叫醒自己。
  const own = new Set(
    ledger
      .listSuggestions({ by: o.owner.id })
      .flatMap((s) => [
        ...(s.effect?.kind === 'kb_diff' ? [s.effect.commit] : []),
        ...(s.restored?.restored ? [s.restored.commit] : []),
      ]),
  )
  const moved: { at: number; run: () => void }[] = []
  for (const entry of view.entries.values()) {
    const on = verifiedOn(entry)
    if (on === null || !isCurrent(entry) || workspaceOf(entry) !== o.workspace) continue
    for (const source of sourceEntries(entry, view.entries)) {
      if (!entryVisible(source, reader)) continue
      const inside = source.tier === 'skill' ? `${source.id}/` : null
      const last = view.changes.find((c) =>
        c.paths.some((p) => p === source.path || (inside !== null && p.startsWith(inside))),
      )
      // 最近一次就是自己改的：不越过它去翻更早的。
      if (last === undefined || own.has(last.commit)) continue
      if (localDate(new Date(last.at)) <= on) continue
      moved.push({
        at: last.at,
        run: () =>
          add(
            'source_changed',
            [entry.id, source.id, last.commit],
            `出处变了：${entry.id} 核实之后，它的一条库内出处又改过，用 kb_get 对一遍`,
          ),
      })
    }
  }
  for (const m of moved.sort((a, b) => a.at - b.at)) m.run()

  for (const i of view.issues) {
    if (i.workspace !== o.workspace) continue
    add('patrol', [i.id, i.kind, i.target ?? ''], patrolText(i))
  }

  const sent = new Map(ledger.dispatchedSignals(o.owner.id, o.rule).map((s) => [s.id, s.at]))
  const fresh = (kind: KnowledgeSignalKind, id: string): boolean => {
    const last = sent.get(id)
    return last === undefined || (kind === 'patrol' && o.at - last >= PATROL_AGAIN_MS)
  }
  return KNOWLEDGE_SIGNAL_KINDS.flatMap((k) => found[k]).flatMap((s) => {
    const ids = s.ids.filter((id) => fresh(s.kind, id))
    return ids.length === 0 ? [] : [{ ...s, ids }]
  })
}
