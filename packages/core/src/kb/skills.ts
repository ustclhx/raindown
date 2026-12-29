import { fail, ok, type Result } from '../result.ts'
import { GLOBAL_WORKSPACE_REF } from '../search/visibility.ts'
import { type GitReadOptions, readFileAt, readTreeId } from './git-read.ts'
import { classifyBrainPath, SKILL_ENTRY, SKILL_NAME_RE, skillRootOf } from './paths.ts'
import { isSkillVersion, SKILL_FILES_MAX, type SkillHeader, validateKbFile } from './schema.ts'
import { fitGraphemes, jsonBytes, truncateUtf8 } from './text.ts'
import { pageVersionsAt } from './versions.ts'

/**
 * 技能（add-reviewed-knowledge design D2"技能的版本"、D9、D10）：技能根判定、按提交读树编号与入口、
 * 固定记录 `{id, tree, version, description}`、任务说明里 512 字节的"技能"一节。
 *
 * 技能的内容版本是 git 里 `skills/<名>` 的**树编号**：附件改了、`SKILL.md` 没改也会变。
 * 给人看的"第几版"按提交次数算（`versions.ts`）。Raindown 不执行、不加载技能里的任何文件。
 */

export const SKILLS_SECTION_MAX_BYTES = 512
/** 固定记录里描述短副本的上限（UTF-8 字节，不转义）。 */
export const SKILL_PIN_DESCRIPTION_MAX_BYTES = 200
/** 一张任务最多指定几个技能。 */
export const SKILLS_PER_TASK_MAX = 3
/** `kb_get` 返回技能里的文件时附的一句（knowledge-access "绝不执行技能里的文件"）。 */
export const SKILL_FILE_NOTE = 'Raindown 不执行这个文件'

/** 任务说明"技能"一节写死的一句。 */
export const SKILLS_HINT = '按需用 kb_get 读，带上 task；Raindown 不执行技能里的任何脚本'

/** 固定进 `task.created.knowledge.skills` 的一项。 */
export interface SkillPin {
  /** `skills/<名>` */
  id: string
  /** 固定时 `skills/<名>` 的树编号。 */
  tree: string
  /** 第几版，算不出为 null；升级前的任务是技能自己写的文字或空。 */
  version: string | number | null
  /** 描述的短副本，不超过 200 字节，按完整字形截短。 */
  description: string
  /** 固定时所属的项目，全局是 `ws/global`；升级前的任务没有。 */
  workspace?: string | undefined
}

/** 任务说明里的一项（不带树编号）。 */
export interface SkillBriefItem {
  id: string
  version: string | number | null
  description: string
}

export interface SkillsBriefSection {
  hint: typeof SKILLS_HINT
  items: SkillBriefItem[]
  omitted: number
}

/** 显示用的版本：合法的 `metadata.version`，否则 null。 */
export const skillVersionOf = (h: SkillHeader): string | null => {
  const v = h.metadata?.version
  return isSkillVersion(v) ? v : null
}

/** 由技能入口的头部、树编号与第几版生成固定记录。 */
export const pinSkill = (h: SkillHeader, tree: string, version: number | null): SkillPin => ({
  id: `skills/${h.name}`,
  tree,
  version,
  workspace: h.metadata?.workspace ?? GLOBAL_WORKSPACE_REF,
  description: truncateUtf8(h.description, SKILL_PIN_DESCRIPTION_MAX_BYTES).text,
})

/**
 * 技能文件夹是否是一个合法技能：有 `SKILL.md`、入口校验通过、文件数（含入口）不超过 50。
 * `files` 是这个文件夹里全部文件相对 `brain/` 的路径（不论是否合规）。
 */
export function skillFolderValid(
  root: string,
  files: readonly string[],
  entryValid: boolean,
): boolean {
  if (!entryValid || files.length > SKILL_FILES_MAX) return false
  return files.includes(`${root}/${SKILL_ENTRY}`)
}

/**
 * 技能里的一个文件（入口或附件）可不可读：路径合规，而且它所属的技能根在 `validRoots` 里
 * （删掉入口、留下附件时，技能根不合法，附件也不可读）。
 */
export function skillFileReadable(path: string, validRoots: ReadonlySet<string>): boolean {
  const p = classifyBrainPath(path)
  if (p.kind !== 'skill' && p.kind !== 'skill_file') return false
  const root = skillRootOf(path)
  return root !== null && validRoots.has(root)
}

/**
 * 按提交读一个技能的固定记录：树编号经 `readTreeId`，入口经 `readFileAt` 读出并按格式校验。
 * 技能不存在、入口不合法时 `not_found`（建任务时对角色而言看不到与不存在相同）。文件数上限由列树的调用方核对。
 */
export async function readSkillPin(
  brainDir: string,
  commit: string,
  name: string,
  opts: GitReadOptions = {},
): Promise<Result<SkillPin>> {
  if (!SKILL_NAME_RE.test(name)) return fail('failure', 'not_found', '没有这个技能')
  const root = `skills/${name}`
  const tree = await readTreeId(brainDir, commit, root, opts)
  if (!tree.ok) return tree
  const entry = await readFileAt(brainDir, { commit }, `${root}/${SKILL_ENTRY}`, opts)
  if (!entry.ok)
    return entry.error.code === 'git_failed' ? entry : fail('failure', 'not_found', '没有这个技能')
  const parsed = validateKbFile(`${root}/${SKILL_ENTRY}`, entry.data.text)
  if (!parsed.ok || parsed.data.tier !== 'skill')
    return fail('failure', 'not_found', '没有这个技能')
  const versions = await pageVersionsAt(brainDir, commit, opts)
  return ok(pinSkill(parsed.data.header, tree.data, versions?.get(root) ?? null))
}

/** 任务说明里 `,"skills":{…}` 的字节数（含前导逗号）。 */
export const skillsSectionBytes = (s: SkillsBriefSection): number => jsonBytes({ skills: s }) - 1

/**
 * 任务说明的"技能"一节（D10）：名字与版本必送，描述按余量截短（按完整字形）。余量按剩下的条数平分，
 * 前面用不完的留给后面。整节按最终编码不超过 512 字节；三个最长标识、最大版本、空描述合计只有 503 字节，
 * 所以最多 3 个技能时名字与版本总放得下（`omitted` 恒为 0，留着是为了与说明的格式一致）。
 */
export function packSkills(pins: readonly SkillPin[]): SkillsBriefSection {
  const items: SkillBriefItem[] = pins.map((p) => ({
    id: p.id,
    version: p.version,
    description: '',
  }))
  const section = (): SkillsBriefSection => ({ hint: SKILLS_HINT, items, omitted: 0 })
  while (items.length > 0 && skillsSectionBytes(section()) > SKILLS_SECTION_MAX_BYTES) items.pop()
  const omitted = pins.length - items.length
  for (let i = 0; i < items.length; i++) {
    const room = SKILLS_SECTION_MAX_BYTES - skillsSectionBytes({ ...section(), omitted })
    const share = Math.floor(room / (items.length - i))
    const full = (pins[i] as SkillPin).description
    // 描述在 JSON 里的增量 = 转义后的字节数（空描述的两个引号已经算在里面了）。
    const fitted = fitGraphemes(full, (s) => jsonBytes(s) - 2 <= share)
    ;(items[i] as SkillBriefItem).description = fitted.text
  }
  return { hint: SKILLS_HINT, items, omitted }
}
