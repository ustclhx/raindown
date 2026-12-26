import { readTrustedEntry, type TrustedEntry } from '../entries.ts'
import { GLOBAL_WORKSPACE_REF, scopesVisible, visibilityOfReader } from '../search/visibility.ts'
import { type KbReader, ownerView, publicSources } from './access.ts'
import { sourcePointsAt } from './links.ts'
import { isCurrent } from './schema.ts'

/**
 * 取代关系（add-knowledge-finding design D1）：写的时候核对指得对不对，读的时候再判这位读者看不看得到目标。
 * 目标写好以后还会换项目、被删，所以读到的标识不能原样给出去。
 */

/** 核对与读取时要用到的部分。 */
export type SupersededEntry = Pick<TrustedEntry, 'id' | 'tier' | 'header' | 'workspaces'>

/** 条目写的 `superseded_by`；只有内部知识有。 */
export function supersededById(entry: Pick<TrustedEntry, 'tier' | 'header'>): string | null {
  if (entry.tier !== 'internal') return null
  const by = (entry.header as { superseded_by?: unknown }).superseded_by
  return typeof by === 'string' ? by : null
}

/** 条目归这位读者看得到。 */
export function entryVisible(entry: Pick<TrustedEntry, 'workspaces'>, reader: KbReader): boolean {
  const v = visibilityOfReader(reader)
  return v === null || scopesVisible(entry.workspaces, v)
}

/** 角色提的差异指错了：不存在、不在同一个项目、看不到，都是这一句。 */
export const SUPERSEDED_MISSING_TEXT =
  'superseded_by 写的条目不存在、不在同一个项目里，或者你看不到它'

/**
 * `superseded_by` 指得对不对：目标存在、不是自己、同一个项目（或都是全局）、顺着走不会绕回自己。
 * 目标自己又被别的取代是正常的，不拦。返回说明，没问题为 null。
 *
 * `find` 按标识取写完之后的条目，不存在为 null；这位读者看不到的在这里当作不存在，绕圈也只沿看得到的走。
 */
export async function supersededProblem(
  entry: SupersededEntry,
  find: (id: string) => Promise<SupersededEntry | null>,
  reader: KbReader,
): Promise<string | null> {
  const by = supersededById(entry)
  if (by === null) return null
  if (by === entry.id) return 'superseded_by 不能写这一条自己'
  const visible = async (id: string) => {
    const e = await find(id)
    return e !== null && entryVisible(e, reader) ? e : null
  }
  const home = (e: SupersededEntry) => e.workspaces[0] ?? GLOBAL_WORKSPACE_REF
  const target = await visible(by)
  const owner = ownerView(reader)
  if (target === null) {
    return owner ? 'superseded_by 写的条目不存在，请检查有没有写错' : SUPERSEDED_MISSING_TEXT
  }
  if (home(target) !== home(entry)) {
    return owner
      ? 'superseded_by 写的条目属于另一个项目；只能写同一个项目里的条目，全局的只能写全局的'
      : SUPERSEDED_MISSING_TEXT
  }
  const seen = new Set<string>()
  let at: SupersededEntry | null = target
  while (at !== null) {
    const next = supersededById(at)
    if (next === entry.id) return 'superseded_by 绕成了一圈：它写的条目最后又被这一条取代'
    if (next === null || seen.has(next)) return null
    seen.add(next)
    at = await visible(next)
  }
  return null
}

export interface SupersededFields {
  superseded?: true
  superseded_by?: string
  sources?: string[]
}

/**
 * 读一条被取代的条目时要加的字段（合并进公开视图的 `fields`）：不现行的带 `superseded: true`；
 * 读者看得到目标时才带 `superseded_by`，出处里也指向它的（公开视图去掉了）连同原来的顺序一起还原；
 * 看不到时不说明是不存在还是看不到。本人总能看到写的是什么，出处以原记录为准，这里不给。
 * `target` 是按标识取到的目标，不存在为 null。
 */
export function supersededFields(
  entry: Pick<TrustedEntry, 'tier' | 'header'>,
  target: Pick<TrustedEntry, 'workspaces'> | null,
  reader: KbReader,
): SupersededFields {
  if (isCurrent(entry)) return {}
  const by = supersededById(entry)
  if (by === null) return { superseded: true }
  if (ownerView(reader)) return { superseded: true, superseded_by: by }
  if (target === null || !entryVisible(target, reader)) return { superseded: true }
  const sources = publicSources(entry.header)
  return {
    superseded: true,
    superseded_by: by,
    ...(sources.some((s) => sourcePointsAt(s, by)) ? { sources } : {}),
  }
}

/** 同上，目标从知识库工作区里读（单条读取用）。 */
export async function readSupersededFields(
  brainDir: string,
  entry: Pick<TrustedEntry, 'tier' | 'header'>,
  reader: KbReader,
): Promise<SupersededFields> {
  const by = supersededById(entry)
  const read = by === null ? null : await readTrustedEntry(brainDir, by)
  const target = read?.ok && read.data.kind === 'entry' ? read.data.entry : null
  return supersededFields(entry, target, reader)
}
