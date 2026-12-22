import { CHECKERS } from '../deliverables/checkers.ts'
import type { NormHeader } from './schema.ts'
import { jsonBytes } from './text.ts'

/**
 * 规范随任务送达（add-reviewed-knowledge design D8、D10）：适用判定、排序、打包进 3072 字节、写入时的预算检查、
 * "由程序检查/需要人核对"的生成。全部是纯函数；读当前提交、取快照由第 5 节接线。
 *
 * **字节口径**：规范整节按最终紧凑 JSON 的增量算，含前导逗号——
 * - 任务说明：整个 `"norms":{"items":[…],"omitted":N}` 字段；
 * - 事件（`task.created.knowledge`）：`"norms":[…]` 与 `"norms_omitted":N` 两个字段；
 * 两种取较大者，不超过 `NORMS_SECTION_MAX_BYTES`。
 */

export const NORMS_SECTION_MAX_BYTES = 3072

/** 一条规范的检查方式（事件里的固定形态）：显示文字在建任务时固定，之后不按登记表重算。 */
export type NormCheck =
  | { kind: 'human' }
  | { kind: 'checker'; id: string; label: string }
  | { kind: 'policy'; action: string; label: string }

export const HUMAN_CHECK_TEXT = '需要人核对'
/** 任务说明里的检查文字："需要人核对"或"由程序检查：<中文名>"。 */
export const checkText = (check: NormCheck): string =>
  check.kind === 'human' ? HUMAN_CHECK_TEXT : `由程序检查：${check.label}`

/** 检查器与策略动作的显示名。 */
export interface NormLabels {
  checker: (id: string) => string
  policy: (action: string) => string
}

/** 缺省显示名：检查器用登记表里的中文名（没登记的用登记名），策略动作写成"策略动作 <名>"。 */
export const DEFAULT_NORM_LABELS: NormLabels = {
  checker: (id) => (Object.hasOwn(CHECKERS, id) ? CHECKERS[id as keyof typeof CHECKERS].label : id),
  policy: (action) => `策略动作 ${action}`,
}

/** 一条已提交、格式合法的规范（中枢按提交解析好）。`text` 是去掉首尾空白的正文。 */
export interface NormRecord {
  id: string
  header: NormHeader
  text: string
  /** 规范文件内容的 sha256（十六进制）。 */
  digest: string
}

/** 建任务时判断适用与检查方式要用的事实（每次现判，不缓存）。 */
export interface NormTaskContext {
  workspace: string
  deliverable: string
  /** 中枢本地当天，`YYYY-MM-DD`。 */
  today: string
  /** 这张任务的交付约定实际用了的检查器登记名。 */
  checkersInUse: ReadonlySet<string>
  /** 策略里确实有的动作。 */
  policyActions: ReadonlySet<string>
  labels?: NormLabels
}

/** 事件里固定的一条规范（`task.created.knowledge.norms` 的一项）。不带提交号。 */
export interface NormPin {
  id: string
  version: number
  effective_on: string
  digest: string
  text: string
  check: NormCheck
}

/** 任务说明里的一条规范（D10）。 */
export interface NormBriefItem {
  id: string
  version: number
  effective_on: string
  text: string
  check: string
}

/** 打包结果：事件副本 `pins`、放不下而整条省略的条数。任务说明的一节用 `normsBriefSection` 生成。 */
export interface NormPack {
  pins: NormPin[]
  omitted: number
}

/** 规范在不看日期时是否适用于这个项目与约定（D8"适用"）。 */
export const normMatches = (h: NormHeader, workspace: string, deliverable: string): boolean =>
  (h.workspace === undefined || h.workspace === workspace) &&
  (h.deliverables === undefined || h.deliverables.includes(deliverable))

/** 规范是否已生效（`effective_on` 不晚于当天）且适用于这张任务。 */
export const normApplies = (
  n: NormRecord,
  ctx: Pick<NormTaskContext, 'workspace' | 'deliverable' | 'today'>,
): boolean =>
  n.header.effective_on <= ctx.today && normMatches(n.header, ctx.workspace, ctx.deliverable)

/** 排序：全局在前、项目在后，同级按标识。 */
export function sortNorms<T extends { id: string; header: Pick<NormHeader, 'workspace'> }>(
  norms: readonly T[],
): T[] {
  return [...norms].sort((a, b) => {
    const ga = a.header.workspace === undefined ? 0 : 1
    const gb = b.header.workspace === undefined ? 0 : 1
    return ga - gb || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  })
}

/** 检查方式：写了 `enforced_by`，且约定确实用了那个检查器（或策略里确有那个动作），才是程序检查。 */
export function normCheck(h: NormHeader, ctx: NormTaskContext): NormCheck {
  const labels = ctx.labels ?? DEFAULT_NORM_LABELS
  const e = h.enforced_by
  if (e !== undefined && 'checker' in e && ctx.checkersInUse.has(e.checker)) {
    return { kind: 'checker', id: e.checker, label: labels.checker(e.checker) }
  }
  if (e !== undefined && 'policy' in e && ctx.policyActions.has(e.policy)) {
    return { kind: 'policy', action: e.policy, label: labels.policy(e.policy) }
  }
  return { kind: 'human' }
}

/** 规范写了的程序检查（不管约定用没用）；没写为 null。预算按它与"需要人核对"中较长的预留。 */
export function declaredCheck(
  h: NormHeader,
  labels: NormLabels = DEFAULT_NORM_LABELS,
): NormCheck | null {
  const e = h.enforced_by
  if (e === undefined) return null
  return 'checker' in e
    ? { kind: 'checker', id: e.checker, label: labels.checker(e.checker) }
    : { kind: 'policy', action: e.policy, label: labels.policy(e.policy) }
}

const pinOf = (n: NormRecord, check: NormCheck): NormPin => ({
  id: n.id,
  version: n.header.version,
  effective_on: n.header.effective_on,
  digest: n.digest,
  text: n.text,
  check,
})

/** 事件副本 → 任务说明里的一条（检查文字取固定的显示名，不重查登记表）。 */
export const normBriefItem = (p: NormPin): NormBriefItem => ({
  id: p.id,
  version: p.version,
  effective_on: p.effective_on,
  text: p.text,
  check: checkText(p.check),
})

/** 任务说明里的规范一节。 */
export const normsBriefSection = (pack: NormPack) => ({
  items: pack.pins.map(normBriefItem),
  omitted: pack.omitted,
})

/** 任务说明里 `,"norms":{…}` 的字节数（含前导逗号）。 */
export const briefNormsBytes = (items: readonly NormBriefItem[], omitted: number): number =>
  jsonBytes({ norms: { items, omitted } }) - 1

/** 事件里 `,"norms":[…],"norms_omitted":N` 的字节数（含前导逗号）。 */
export const eventNormsBytes = (pins: readonly NormPin[], omitted: number): number =>
  jsonBytes({ norms: pins, norms_omitted: omitted }) - 1

/** 两种序列化中较大的一种。 */
export const normsSectionBytes = (pins: readonly NormPin[], omitted: number): number =>
  Math.max(briefNormsBytes(pins.map(normBriefItem), omitted), eventNormsBytes(pins, omitted))

/**
 * 建任务时打包（D8"固定进任务"）：已生效且适用的规范按排序逐条试放，按最终编码放得下就整条放进，
 * 放不下的整条计入 `omitted`（不截短）并接着试后面的。试放时省略数按"后面的全放不下"的上界算，
 * 所以最后换成实际省略数只会更短。
 */
export function packNorms(norms: readonly NormRecord[], ctx: NormTaskContext): NormPack {
  const applicable = sortNorms(norms.filter((n) => normApplies(n, ctx)))
  const pins: NormPin[] = []
  applicable.forEach((n) => {
    const candidate = [...pins, pinOf(n, normCheck(n.header, ctx))]
    // 省略数的上界：前面没放下的加后面全部（i 之后的都还没试）。
    const omittedBound = applicable.length - candidate.length
    if (normsSectionBytes(candidate, omittedBound) <= NORMS_SECTION_MAX_BYTES)
      pins.push(candidate.at(-1) as NormPin)
  })
  return { pins, omitted: applicable.length - pins.length }
}

// ---------- 写入时的预算（D8"预算在写入时守住"） ----------

/** 预算组合里的"其余项目""其余约定"桶。 */
export const OTHER = null

/** 一个超了预算的组合。`workspace`/`deliverable` 为 null 表示"其余项目"/"其余约定"。 */
export interface NormBudgetOverflow {
  workspace: string | null
  deliverable: string | null
  /** 给人看的组合名：具体项目或约定名；桶在没有任何具体值时叫"所有项目/所有约定"，否则叫"其余项目/其余约定"。 */
  workspace_label: string
  deliverable_label: string
  bytes: number
  over: number
  /** 按排序逐条预留时第一条放不下的规范（巡检据此归因 `norm_too_long`）。 */
  first_unfit: string
}

/** 每条按"需要人核对"与已声明的程序检查中较长的一种预留（说明与事件分别取较长）。 */
function reservedSectionBytes(norms: readonly NormRecord[], labels: NormLabels): number {
  const brief: NormBriefItem[] = []
  const event: NormPin[] = []
  for (const n of norms) {
    const forms = [{ kind: 'human' } as NormCheck]
    const declared = declaredCheck(n.header, labels)
    if (declared !== null) forms.push(declared)
    const longest = <T>(items: T[]) => items.reduce((a, b) => (jsonBytes(b) > jsonBytes(a) ? b : a))
    brief.push(longest(forms.map((c) => normBriefItem(pinOf(n, c)))))
    event.push(longest(forms.map((c) => pinOf(n, c))))
  }
  return Math.max(briefNormsBytes(brief, 0), eventNormsBytes(event, 0))
}

/**
 * 预算检查：把**全部**已批准的规范当作同时生效（不看日期），对规范里出现过的每个项目加"其余项目"、
 * 出现过的每个约定加"其余约定"的每个组合，算整节放下全部适用规范的大小。返回超了的组合（按超出量从大到小，
 * 再按项目、约定），没有超的返回空数组。写入前用"当前提交 + 这一处变更"的规范集合调用。
 */
export function checkNormBudget(
  norms: readonly NormRecord[],
  labels: NormLabels = DEFAULT_NORM_LABELS,
): NormBudgetOverflow[] {
  const workspaces = [...new Set(norms.flatMap((n) => n.header.workspace ?? []))].sort()
  const deliverables = [...new Set(norms.flatMap((n) => n.header.deliverables ?? []))].sort()
  const out: NormBudgetOverflow[] = []
  for (const ws of [...workspaces, OTHER]) {
    for (const d of [...deliverables, OTHER]) {
      const applicable = sortNorms(
        norms.filter(
          (n) =>
            (n.header.workspace === undefined || n.header.workspace === ws) &&
            (n.header.deliverables === undefined ||
              (d !== OTHER && n.header.deliverables.includes(d))),
        ),
      )
      const bytes = reservedSectionBytes(applicable, labels)
      if (bytes <= NORMS_SECTION_MAX_BYTES) continue
      let firstUnfit = (applicable[0] as NormRecord).id
      for (let k = 1; k <= applicable.length; k++) {
        if (reservedSectionBytes(applicable.slice(0, k), labels) > NORMS_SECTION_MAX_BYTES) {
          firstUnfit = (applicable[k - 1] as NormRecord).id
          break
        }
      }
      out.push({
        workspace: ws,
        deliverable: d,
        workspace_label: ws ?? (workspaces.length === 0 ? '所有项目' : '其余项目'),
        deliverable_label: d ?? (deliverables.length === 0 ? '所有约定' : '其余约定'),
        bytes,
        over: bytes - NORMS_SECTION_MAX_BYTES,
        first_unfit: firstUnfit,
      })
    }
  }
  const key = (v: string | null) => v ?? '\uffff'
  return out.sort(
    (a, b) =>
      b.over - a.over ||
      (key(a.workspace) < key(b.workspace) ? -1 : key(a.workspace) > key(b.workspace) ? 1 : 0) ||
      (key(a.deliverable) < key(b.deliverable)
        ? -1
        : key(a.deliverable) > key(b.deliverable)
          ? 1
          : 0),
  )
}

/** `norm_budget_exceeded` 的说明：哪个项目和约定、超了多少（D8）。 */
export function normBudgetMessage(o: NormBudgetOverflow): string {
  return `规范放不下：${o.workspace_label} × ${o.deliverable_label} 的规范合计 ${o.bytes} 字节，超了 ${o.over} 字节（上限 ${NORMS_SECTION_MAX_BYTES}）。请缩短规范正文，或把它限定到具体项目或交付约定`
}
