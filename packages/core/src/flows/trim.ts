import { jsonBytes } from '../kb/text.ts'

/**
 * 开跑以后规范变长，给 bot 的说明放不下时怎么省（add-flows D9）。只在说明里省：任务固定的副本永远是全的，
 * 省掉的在 `task_show` 的 `section=contract` 里都有。排版在第 4 块做，这里定次序、那句话和要预留多少。
 */

/** 省的次序，前一样省完还放不下才省下一样。使用者写的话不在里面：一字不缩。 */
export const FLOW_TRIM_ORDER = [
  /** 缩短缺席的原因，谁缺席一定在。 */
  'missing_why',
  /** 技能只留名字和版本。 */
  'skill_descriptions',
  /** 技能的名字也省。 */
  'skill_names',
  /** 规范只留标识和版本。 */
  'norm_texts',
  /** 规范的标识也省。 */
  'norm_ids',
] as const
export type FlowTrim = (typeof FLOW_TRIM_ORDER)[number]

/**
 * 省了规范（正文或标识）或技能（名字）时，说明的 `more` 开头必有的一句；什么都没省返回 null。
 * 只数固定进了任务、合同里读得到的；建单时就没固定进去的不算在内，仍照现有的说法写"读不到"。
 */
export function flowReadFirst(left: { norms: number; skills: number }): string | null {
  const parts = [
    ...(left.norms > 0 ? [`${left.norms} 条规范`] : []),
    ...(left.skills > 0 ? [`${left.skills} 项技能`] : []),
  ]
  if (parts.length === 0) return null
  const skills = left.skills > 0 ? '，再用 kb_get 带本任务编号读要用的技能' : ''
  return `还有 ${parts.join('和')}没列全。先用 task_show 的 section=contract 看完整清单和规范${skills}，读全再动手，读不到就提问。`
}

/**
 * 试排时给那句话预留的字节（编码后）：`briefExtraLeft` 算出来的小于它，就是放不下。
 * 开跑时按它核过的，之后规范和技能怎么变长，全省掉加上这句话一定放得下。
 */
export const FLOW_READ_FIRST_BYTES = jsonBytes(flowReadFirst({ norms: 999, skills: 999 }) as string)
