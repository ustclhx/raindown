import { type Document, isMap, isNode, isScalar, type Node, parseDocument } from 'yaml'
import type { DeliverableSpec } from '../deliverables/types.ts'
import { frontmatterText } from '../frontmatter.ts'
import { type NormHeader, normHeader } from './schema.ts'
import { jsonBytes } from './text.ts'

/**
 * 规范随任务送达（add-reviewed-knowledge design D8、D10）：适用判定、排序、打包进 3072 字节、写入时的预算检查、
 * 每条怎么核（add-playbook-pages P6）、哪几条说不清。全部是纯函数；读当前提交、取快照在 `knowledge.ts`。
 *
 * **字节口径**：规范整节按最终紧凑 JSON 的增量算，含前导逗号——
 * - 任务说明：整个 `"norms":{"items":[…],"omitted":N}` 字段；
 * - 事件（`task.created.knowledge`）：`"norms":[…]` 与 `"norms_omitted":N` 两个字段；
 * 两种取较大者，不超过 `NORMS_SECTION_MAX_BYTES`。
 */

export const NORMS_SECTION_MAX_BYTES = 3072

/**
 * 一条规范的检查方式（事件里的固定形态）：显示文字在建任务时固定，之后不按登记表重算。
 * `hint` 就是文件里的 `remind`：不能比 `human` 长，否则原来恰好放得下的规范会超出预算。
 */
export type NormCheck =
  | { kind: 'hint' }
  | { kind: 'fields'; fields: string[] }
  | { kind: 'reviewer'; role: string }
  | { kind: 'human' }
  | { kind: 'checker'; id: string; label: string }

/** 没写 `check` 的旧规范和写了提醒的，都固定成这一种。 */
const REMIND: NormCheck = { kind: 'hint' }

/** 任务说明里的检查文字；`human`、`checker` 只在升级前的任务里有。 */
export function checkText(check: NormCheck): string {
  switch (check.kind) {
    case 'hint':
      return '提醒，不拦'
    case 'fields':
      return '由程序核'
    case 'reviewer':
      return '交后复核'
    case 'human':
      return '需要人核对'
    case 'checker':
      return `由程序检查：${check.label}`
  }
}

/** 一条已提交、格式合法的规范（中枢按提交解析好）。`text` 是去掉首尾空白的正文。 */
export interface NormRecord {
  id: string
  header: NormHeader
  text: string
  /** 规范文件内容的 sha256（十六进制）。 */
  digest: string
}

/** 写坏了的一条规范。`header` 只有还读得出的那几项：读不出的当作没写，也就是适用。 */
export interface BrokenNorm {
  id: string
  header: Partial<Pick<NormHeader, 'workspace' | 'deliverables' | 'effective_on'>>
  /** 看得出它管哪个项目（或看得出没写项目，管全局）。 */
  placed: boolean
  /** 哪一处写坏了，不带原文。 */
  problem: string
}

/** 指向不存在的锚点时 `toJS` 会抛错，当作读不出。 */
function plain(node: Node, doc: Document.Parsed): unknown {
  try {
    return node.toJS(doc)
  } catch {
    return undefined
  }
}

/** 逐项取：语法有错时解析器也留得下已读出的部分。只写了一次、自己那一处没错、值合格的才算读得出。 */
export function brokenNorm(id: string, text: string, problem: string): BrokenNorm {
  const doc = parseDocument(frontmatterText(text) ?? '')
  const items = isMap(doc.contents) ? doc.contents.items : []
  const pairsOf = (key: string) => items.filter((p) => isScalar(p.key) && p.key.value === key)
  const header: BrokenNorm['header'] = Object.fromEntries(
    (['workspace', 'deliverables', 'effective_on'] as const).flatMap((key) => {
      const [pair, again] = pairsOf(key)
      if (!isNode(pair?.value) || again !== undefined) return []
      const [from, , to] = pair.value.range ?? [0, 0, 0]
      if (doc.errors.some((e) => e.pos[0] >= from && e.pos[0] <= to)) return []
      const read = normHeader.shape[key].safeParse(plain(pair.value, doc))
      return read.success && read.data !== undefined ? [[key, read.data]] : []
    }),
  )
  const global = items.length > 0 && doc.errors.length === 0 && pairsOf('workspace').length === 0
  return { id, header, placed: header.workspace !== undefined || global, problem }
}

/** 适用这张任务、却带不上的一条规范，和要改哪里。 */
export interface NormGap {
  id: string
  /** 看不出它管哪个项目：角色不能知道是哪一条。 */
  unplaced?: true
  problem: string
}

/** 建任务时判断适用要用的事实（每次现判，不缓存）。 */
export interface NormTaskContext {
  workspace: string
  deliverable: string
  /** 中枢本地当天，`YYYY-MM-DD`。 */
  today: string
  /** 这张任务的交付要求里必填的字段。 */
  required: ReadonlySet<string>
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

/** 事件副本 `pins`、放不下而整条省略的条数。任务说明的一节用 `normsBriefSection` 生成。 */
export interface NormPack {
  pins: NormPin[]
  omitted: number
}

/** 规范在不看日期时是否适用于这个项目与约定（D8"适用"）。 */
export const normMatches = (
  h: Pick<NormHeader, 'workspace' | 'deliverables'>,
  workspace: string,
  deliverable: string,
): boolean =>
  (h.workspace === undefined || h.workspace === workspace) &&
  (h.deliverables === undefined || h.deliverables.includes(deliverable))

/** 规范是否已生效（`effective_on` 不晚于当天）且适用于这张任务。 */
export const normApplies = (
  n: { header: BrokenNorm['header'] },
  ctx: Pick<NormTaskContext, 'workspace' | 'deliverable' | 'today'>,
): boolean =>
  (n.header.effective_on ?? '') <= ctx.today &&
  normMatches(n.header, ctx.workspace, ctx.deliverable)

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

/** 固定进任务的核法。旧规范的 `enforced_by` 没说核哪个字段，不起作用。 */
export function normCheck({ check }: Pick<NormHeader, 'check'>): NormCheck {
  if (check === undefined || check === 'remind') return REMIND
  return 'reviewer' in check
    ? { kind: 'reviewer', role: check.reviewer }
    : { kind: 'fields', fields: check.fields }
}

/** 一份交付要求里必填的字段。 */
export const requiredFieldsOf = (spec: Pick<DeliverableSpec, 'checks'>): ReadonlySet<string> =>
  new Set(
    spec.checks.flatMap((c) =>
      c.checker === 'required_fields' ? (c.params as { fields: string[] }).fields : [],
    ),
  )

/** 由程序核的字段里，这份交付要求没列为必填的。 */
export function uncheckedFields(
  h: Pick<NormHeader, 'check'>,
  required: ReadonlySet<string>,
): string[] {
  const check = normCheck(h)
  return check.kind === 'fields' ? check.fields.filter((f) => !required.has(f)) : []
}

const pinOf = (n: NormRecord): NormPin => ({
  id: n.id,
  version: n.header.version,
  effective_on: n.header.effective_on,
  digest: n.digest,
  text: n.text,
  check: normCheck(n.header),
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
 * 所以最后换成实际省略数只会更短。`gaps` 是适用却带不上的每一条：文件写坏了、要程序核的字段不是必填、由角色核的
 * 超过 8 条（保存时拦，手改绕得过去）、放不下。
 */
export function packNorms(
  norms: readonly NormRecord[],
  broken: readonly BrokenNorm[],
  ctx: NormTaskContext,
): NormPack & { gaps: NormGap[] } {
  const gaps: NormGap[] = broken
    .filter((n) => normApplies(n, ctx))
    .map(({ id, placed, problem }) => ({ id, problem, ...(placed ? {} : { unplaced: true }) }))
  let reviewed = 0
  const applicable = sortNorms(norms.filter((n) => normApplies(n, ctx))).filter((n) => {
    const loose = uncheckedFields(n.header, ctx.required)
    if (loose.length > 0)
      gaps.push({
        id: n.id,
        problem: `它由程序核 ${loose.join('、')}，可 ${ctx.deliverable} 没把这几个字段列为必填；请在 ${ctx.deliverable} 里列为必填，或改这条规范的 check`,
      })
    if (loose.length > 0) return false
    if (normCheck(n.header).kind !== 'reviewer' || ++reviewed <= NORM_REVIEWS_MAX) return true
    gaps.push({
      id: n.id,
      problem: `适用的规范里由角色核的最多 ${NORM_REVIEWS_MAX} 条，这一条超出了；请合并几条，或改成提醒`,
    })
    return false
  })
  const pins: NormPin[] = []
  const left = applicable.filter((n) => {
    const candidate = [...pins, pinOf(n)]
    // 省略数的上界：前面没放下的加后面全部（后面的都还没试）。
    const omittedBound = applicable.length - candidate.length
    const fits = normsSectionBytes(candidate, omittedBound) <= NORMS_SECTION_MAX_BYTES
    if (fits) pins.push(candidate.at(-1) as NormPin)
    return !fits
  })
  for (const { id } of left)
    gaps.push({
      id,
      problem: `适用的规范合计超过 ${NORMS_SECTION_MAX_BYTES} 字节，这一条放不下；请缩短正文，或把它限定到具体项目或交付约定`,
    })
  return { pins, omitted: left.length, gaps }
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

/** 整节放下这几条要多大（说明与事件取较大）。 */
const sectionBytes = (norms: readonly NormRecord[]) => normsSectionBytes(norms.map(pinOf), 0)

type Combo = Pick<
  NormBudgetOverflow,
  'workspace' | 'deliverable' | 'workspace_label' | 'deliverable_label'
> & { applicable: NormRecord[] }

/**
 * 每个"项目 × 约定"组合和它适用的规范，全部当作同时生效（不看日期）：规范里出现过的每个项目加"其余项目"，
 * 出现过的每个约定加"其余约定"。
 */
function combosOf(norms: readonly NormRecord[]): Combo[] {
  const workspaces = [...new Set(norms.flatMap((n) => n.header.workspace ?? []))].sort()
  const deliverables = [...new Set(norms.flatMap((n) => n.header.deliverables ?? []))].sort()
  return [...workspaces, OTHER].flatMap((ws) =>
    [...deliverables, OTHER].map((d) => ({
      workspace: ws,
      deliverable: d,
      workspace_label: ws ?? (workspaces.length === 0 ? '所有项目' : '其余项目'),
      deliverable_label: d ?? (deliverables.length === 0 ? '所有约定' : '其余约定'),
      applicable: sortNorms(
        norms.filter(
          (n) =>
            (n.header.workspace === undefined || n.header.workspace === ws) &&
            (n.header.deliverables === undefined ||
              (d !== OTHER && n.header.deliverables.includes(d))),
        ),
      ),
    })),
  )
}

/**
 * 预算检查：每个组合整节放下全部适用规范的大小。返回超了的组合（按超出量从大到小，再按项目、约定），
 * 没有超的返回空数组。写入前用"当前提交 + 这一处变更"的规范集合调用。
 */
export function checkNormBudget(norms: readonly NormRecord[]): NormBudgetOverflow[] {
  const out = combosOf(norms).flatMap(({ applicable, ...combo }): NormBudgetOverflow[] => {
    const bytes = sectionBytes(applicable)
    if (bytes <= NORMS_SECTION_MAX_BYTES) return []
    const unfit = applicable.find(
      (_, i) => sectionBytes(applicable.slice(0, i + 1)) > NORMS_SECTION_MAX_BYTES,
    ) as NormRecord
    return [{ ...combo, bytes, over: bytes - NORMS_SECTION_MAX_BYTES, first_unfit: unfit.id }]
  })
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

/** 复核表最多 20 项，每条规范占两项（三选一和理由）。 */
export const NORM_REVIEWS_MAX = 8

/** 写下 `id` 这条以后，由角色核的规范超过 8 条的组合；没有超的为 null。 */
export function reviewOverflow(
  norms: readonly NormRecord[],
  id: string,
): { label: string; count: number } | null {
  for (const c of combosOf(norms)) {
    const reviewed = c.applicable.filter((n) => normCheck(n.header).kind === 'reviewer')
    if (reviewed.length > NORM_REVIEWS_MAX && reviewed.some((n) => n.id === id))
      return { label: `${c.workspace_label} × ${c.deliverable_label}`, count: reviewed.length }
  }
  return null
}

/** 要按同一批规范做的一份活：一份交付约定，或一页做法。`workspace` 没有就是哪个项目都能用。 */
export interface NormWork {
  label: string
  kind: string
  workspace?: string | undefined
  required: ReadonlySet<string>
}

/** 这条规范管不管得着这份活；项目不同的碰不到一起。 */
export const normCovers = (h: NormHeader, work: NormWork): boolean =>
  h.deliverables?.includes(work.kind) === true &&
  (h.workspace === undefined || work.workspace === undefined || h.workspace === work.workspace)

/** 做法里缺了由程序核的规范要的必填字段，每条规范一句：保存时和巡检同一句。 */
export const missingNormFields = (norms: readonly NormRecord[], work: NormWork): string[] =>
  norms.flatMap((n) => {
    const loose = normCovers(n.header, work) ? uncheckedFields(n.header, work.required) : []
    return loose.length === 0
      ? []
      : [
          `规范 ${n.id} 要程序核 ${loose.join('、')}，请在“怎么跑”的 gives 里写上，并加 required: true`,
        ]
  })

/** `norm_budget_exceeded` 的说明：哪个项目和约定、超了多少（D8）。 */
export function normBudgetMessage(o: NormBudgetOverflow): string {
  return `规范放不下：${o.workspace_label} × ${o.deliverable_label} 的规范合计 ${o.bytes} 字节，超了 ${o.over} 字节（上限 ${NORMS_SECTION_MAX_BYTES}）。请缩短规范正文，或把它限定到具体项目或交付约定`
}
