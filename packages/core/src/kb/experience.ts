import {
  type BriefDataItem,
  type DataSlice,
  fenceSlice,
  sliceDataTexts,
} from '../principals/brief-data.ts'
import { roleActor } from '../principals/types.ts'
import { jsonBytes, truncateUtf8 } from './text.ts'

/**
 * 角色经验（add-reviewed-knowledge design D11）：领到交付任务时从账本投影现算，不用模型、不另存。
 *
 * 选：同一个项目、这个角色自己交的（`submitted_by = role:<标识>`，不是本人代交）、本人签收（`accepted`）、
 * 任务 `done`、此刻对角色可见；排除试单与自动结束的审查。按签收序号 `decided_seq` 倒序取 5 张。
 * 每条：任务编号、签收时间、目标（≤120 字节）、结论（≤200 字节），按完整字形截短。
 * 带外部内容的任务：可信项只留任务编号与签收时间，目标与结论放进 `data` 片；整节 1024 字节按最终编码算，
 * 含这些 `data` 片与包裹的开销，可信项与它的数据一起试放，放不下整条计入 `omitted`。
 */

export const EXPERIENCE_MAX_ITEMS = 5
export const EXPERIENCE_GOAL_MAX_BYTES = 120
export const EXPERIENCE_RESULT_MAX_BYTES = 200
export const EXPERIENCE_SECTION_MAX_BYTES = 1024

/** 投影里的一行：任务（`tasks`）与它的一份结果单（`task_submissions`），加上调用方按现行规则算好的可见性。 */
export interface ExperienceRow {
  task_id: string
  workspace: string
  /** `tasks.status` */
  task_status: string
  /** 试单（`tasks.trial_run` 非空）。 */
  trial: boolean
  /** 自动结束的审查任务。 */
  auto_closed_review: boolean
  /** 合同里的目标。 */
  goal: string
  /** 任务与结果单最终的来源标记：任一带外部标记就是 true。 */
  external: boolean
  /** 此刻这张任务对这个角色是否可见（按现行可见规则，不是"曾经能领"）。 */
  visible: boolean
  submission: {
    submitted_by: string
    on_behalf_of: string | null
    state: string
    decided_at: string | null
    decided_seq: number | null
    summary: string
  }
}

/** 任务说明与角色页里的一条经验。带外部内容的条目没有 `goal`、`result`（在 `data` 里）。 */
export interface ExperienceItem {
  task: string
  decided_at: string
  goal?: string
  result?: string
}

export interface ExperienceSection {
  items: ExperienceItem[]
  omitted: number
}

/** 打包结果：一节经验，加上要并进任务说明 `data` 的片（还没包住，由任务说明按这次响应的标记包）。 */
export interface ExperiencePack {
  section: ExperienceSection
  data: DataSlice[]
}

/** 经验在 `data` 里的位置：`experience <任务号> goal|result`。 */
export const experienceDataRef = (task: string, field: 'goal' | 'result'): string =>
  `experience ${task} ${field}`

/** 量字节时用的占位标记：与真实标记等长（`RD-` 加 16 位十六进制）。 */
const SIZING_TAG = 'RD-0000000000000000'

/** 从投影行里选出这个角色在这个项目的经验（最多 5 条，新的在前）。 */
export function selectExperience(
  rows: readonly ExperienceRow[],
  who: { role: string; workspace: string },
): ExperienceRow[] {
  const actor = roleActor(who.role)
  return rows
    .filter(
      (r) =>
        r.workspace === who.workspace &&
        r.visible &&
        r.task_status === 'done' &&
        !r.trial &&
        !r.auto_closed_review &&
        r.submission.state === 'accepted' &&
        r.submission.submitted_by === actor &&
        r.submission.on_behalf_of !== 'user' &&
        r.submission.decided_seq !== null &&
        r.submission.decided_at !== null,
    )
    .sort((a, b) => (b.submission.decided_seq as number) - (a.submission.decided_seq as number))
    .slice(0, EXPERIENCE_MAX_ITEMS)
}

/** 一条经验的可信项与它的 `data` 片。 */
function entryOf(r: ExperienceRow): { item: ExperienceItem; data: DataSlice[] } {
  const goal = truncateUtf8(r.goal, EXPERIENCE_GOAL_MAX_BYTES).text
  const result = truncateUtf8(r.submission.summary, EXPERIENCE_RESULT_MAX_BYTES).text
  const head = { task: r.task_id, decided_at: r.submission.decided_at as string }
  if (!r.external) return { item: { ...head, goal, result }, data: [] }
  return {
    item: head,
    data: sliceDataTexts([
      { ref: experienceDataRef(r.task_id, 'goal'), text: goal },
      { ref: experienceDataRef(r.task_id, 'result'), text: result },
    ]),
  }
}

/** `data` 片包住后在 `data.items` 里的增量（含前导逗号）。 */
const dataBytes = (slices: readonly DataSlice[]): number =>
  slices.reduce((sum, s) => sum + jsonBytes(fenceSlice(s, SIZING_TAG) as BriefDataItem) + 1, 0)

/** 任务说明里 `,"experience":{…}` 加上新增 `data` 片的字节数。 */
export const experienceBytes = (section: ExperienceSection, data: readonly DataSlice[]): number =>
  jsonBytes({ experience: section }) - 1 + dataBytes(data)

/**
 * 把选出的经验装进 1024 字节（D11）：按顺序逐条把可信项与它的 `data` 片一起试放，放不下整条计入 `omitted`
 * 并接着试后面的。省略数按上界试放，最后换成实际值只会更短。任务说明与角色页都用这一个函数。
 */
export function packExperience(selected: readonly ExperienceRow[]): ExperiencePack {
  const items: ExperienceItem[] = []
  const data: DataSlice[] = []
  for (const r of selected) {
    const e = entryOf(r)
    const nextItems = [...items, e.item]
    const nextData = [...data, ...e.data]
    const omittedBound = selected.length - nextItems.length
    if (
      experienceBytes({ items: nextItems, omitted: omittedBound }, nextData) <=
      EXPERIENCE_SECTION_MAX_BYTES
    ) {
      items.push(e.item)
      data.push(...e.data)
    }
  }
  return { section: { items, omitted: selected.length - items.length }, data }
}
