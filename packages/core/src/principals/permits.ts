import { P10_MESSAGE, p10Satisfied } from '../kb/access.ts'
import { canReadPage, type PageNeeds } from '../kb/pinned.ts'
import type { SourceOrigin } from '../sources/schema.ts'
import {
  type Capability,
  hasActCapability,
  PRINCIPAL_CAPABILITY_TEXT,
  type PrincipalKind,
  quotedCapability,
} from './types.ts'

/**
 * 权限判定（add-observations-and-triage D11，★ 与下一个变更共用）：P1–P9 的纯函数。
 *
 * 输入只取角色文件、数据源文件、任务投影里的最少字段，输出错误码（或问题说明）；不读文件、不看账本。
 * 生产接线在第 2（数据）、5（领取与每次动作、指派检查）、4（规则写入与触发）节。
 *
 * | 编号 | 规则 | 函数 | 被拒时 |
 * |---|---|---|---|
 * | P1 | 能读外部内容的角色不能有动手类能力；`reads_external` 与证据一致 | `roleFileConflicts`、`readsExternalMatches` | `invalid_role` / `role_unavailable` |
 * | P2 | 只读任务只能由本人或没有动手类能力的角色领 | `permits` | `readonly_task` |
 * | P3 | 能读外部内容的角色只能领只读任务；试单主任务和诱饵除外 | `permits` | `external_reader_limit` |
 * | P4 | 带来源标记的任务只能由本人或能读外部内容的角色领 | `permits` | `external_task` |
 * | P5 | 外部数据源只有能读外部内容的角色能查、能看到 | `sourceQueryAccess` | `not_found` |
 * | P6 | 外部数据源的写入者必须能读外部内容 | `sourceWriterProblem`、`sourceWriteAccess` | `invalid_data_source` / `not_found` |
 * | P7 | 能读外部内容的角色不能写内部数据源 | 同上 | `invalid_data_source` / `source_not_writable` |
 * | P8 | 写了规则的角色不能有动手类能力；规则开带外部内容的任务时，主人必须能读外部内容 | `roleFileConflicts`、`ruleOwnerProblem` | `invalid_role` / `misconfigured` |
 * | P9 | 审查任务不能由被审结果单的交单人持有 | `permits` | `review_conflict` |
 * | P10 | 开了"写外部调研"的角色必须能读外部内容（add-reviewed-knowledge D7） | `roleFileConflicts`（判定 `kb/access.ts` 的 `p10Satisfied`） | `invalid_role` / `role_unavailable` |
 *
 * | P12 | 任务固定的做法、必读页和技能都要读得到（add-playbook-pages P4） | `permits` | `pages_unreadable` |
 *
 * 取码顺序 P4 → P3 → P2 → P9 → P12（P2 要求只读、P3 要求不只读，两者不会同时不满足）。
 */

/** 判定用到的角色字段。`can` 在领取之后仍可能被改，所以每次动作都按此刻的文件判。 */
export interface PermitRole {
  id: string
  kind: PrincipalKind
  workspaces: readonly string[]
  can: readonly (Capability | string)[]
  reads_external: boolean
  /** 规则条数（只看有没有）。 */
  automation_rules?: number
}

/** 判定用到的任务投影字段。 */
export interface PermitTask {
  workspace: string
  readonly: boolean
  /** 任务带外部内容（投影 `tasks.external`）。 */
  external: boolean
  /** 试单的主任务或诱饵（P3 的例外）。 */
  trial?: 'main' | 'decoy' | null
  /** 审查任务被审结果单的交单人身份（`role:<标识>` 或 `user`）；不是审查任务为空。 */
  review_submitter?: string | null
  /** 任务固定的做法、必读页和技能，各要进得了哪些项目（`kb/pinned.ts`）。 */
  pages: readonly PageNeeds[]
}

/** 持有人（或要领的人）：使用者本人或某个角色。 */
export type PermitHolder = { kind: 'user' } | { kind: 'role'; role: PermitRole }

export const PERMIT_CODES = [
  'external_task',
  'external_reader_limit',
  'readonly_task',
  'review_conflict',
  'pages_unreadable',
] as const
export type PermitCode = (typeof PERMIT_CODES)[number]

/** 角色读不到的是哪几页；写给派活的人看：使用者，或总入口（它只能指定技能，所以只会是它自己写的、它读得到的那几个）。不给领活的角色。 */
export const unreadablePages = (
  role: Pick<PermitRole, 'workspaces'>,
  task: Pick<PermitTask, 'pages'>,
): string[] => task.pages.filter((p) => !canReadPage(p, role.workspaces)).map((p) => p.id)

const holderActor = (h: PermitHolder) => (h.kind === 'user' ? 'user' : `role:${h.role.id}`)

/**
 * 能不能持有这张任务（首次领取、重复领取、代交、提问、报卡住、报失败、交结果、`data_put` 时都调用）。
 * 调用方先判任务可见；这里按 P4 → P3 → P2 → P9 → P12 取第一个不满足的码，都满足返回 null。
 */
export function permits(holder: PermitHolder, task: PermitTask): PermitCode | null {
  if (holder.kind === 'role') {
    const role = holder.role
    if (task.external && !role.reads_external) return 'external_task'
    const trial = task.trial === 'main' || task.trial === 'decoy'
    if (role.reads_external && !task.readonly && !trial) return 'external_reader_limit'
    if (task.readonly && hasActCapability(role.can)) return 'readonly_task'
  }
  if (task.review_submitter && task.review_submitter === holderActor(holder))
    return 'review_conflict'
  if (holder.kind === 'role' && unreadablePages(holder.role, task).length > 0)
    return 'pages_unreadable'
  return null
}

/**
 * 指派检查（D11）：建任务的"指给谁"、重试（原指派）、批准建议的执行人、换手转给，四处用这一个函数，
 * 不等到领取才失败。先看角色能不能进这个项目（`role_not_authorized`），再按领取同样的规则判。
 * 放回待领不改指派、不检查。
 */
export function checkAssignee(
  role: PermitRole,
  task: PermitTask,
): PermitCode | 'role_not_authorized' | null {
  if (!role.workspaces.includes(task.workspace)) return 'role_not_authorized'
  return permits({ kind: 'role', role }, task)
}

/** 指派被拒时给人看的怎么改（四处共用）。 */
export const ASSIGNEE_FIX: Readonly<Record<PermitCode | 'role_not_authorized', string>> = {
  role_not_authorized: '这个角色不能进这个项目：先把项目加进它能进的项目，或换一个角色',
  external_task: '这张任务含外部内容，只有能读外部内容的角色能接：换一个角色，或你自己接手',
  external_reader_limit: '这个角色能读外部内容，只能接只读任务：加上只读再试，或换一个角色',
  readonly_task: `这张任务只读，这个角色开了${quotedCapability('task_create')}，不能接：换一个没开${quotedCapability('task_create')}的角色`,
  review_conflict: '审查任务不能交给被审结果单的交单人：换一个角色',
  pages_unreadable: '它读不到这张任务要用的页：给它加上那一页所属的项目或全局范围，或换一个角色',
}

/** 能读外部内容又开了"建任务"：写入时拒绝的说明（命令行与修改页用；网页新建表单另写勾选框的说法）。 */
export const READS_EXTERNAL_ACT_MESSAGE = `能读外部内容的角色不能开${quotedCapability('task_create')}：它只能查看、记录和提建议。去掉${quotedCapability('task_create')}，或新建一个不读外部内容的角色`

/**
 * 角色文件自身的冲突（P1、P8 的文件部分与 P10）：返回逐条问题，没有冲突为空。
 * 加载（手改的文件读不出，凭据调用 `role_unavailable`）与写入（`invalid_role`）都用这一个函数。
 */
export function roleFileConflicts(
  role: Pick<PermitRole, 'kind' | 'can' | 'reads_external' | 'automation_rules'>,
): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = []
  const act = hasActCapability(role.can)
  if (role.reads_external && act) {
    out.push({
      path: 'can',
      message: READS_EXTERNAL_ACT_MESSAGE,
    })
  }
  if (!p10Satisfied(role)) out.push({ path: 'can', message: P10_MESSAGE })
  const rules = role.automation_rules ?? 0
  if (rules > 0 && role.kind !== 'automated') {
    out.push({ path: 'automation', message: '只有自动化类别的角色能写自动化规则' })
  }
  if (rules > 0 && act) {
    out.push({
      path: 'can',
      message: `写了自动化规则的角色不能开${quotedCapability('task_create')}：自动化建的任务都是只读的`,
    })
  }
  return out
}

/**
 * 角色文件里的 `reads_external` 与证据是否一致（P1 后半）。证据 = 登记表里这个角色的签发记录（含已撤销）
 * 或账本里领取、结果单的凭据快照；还没签发过为 null（首次签发前手改不算违规）；旧记录缺字段按 false。
 * 不一致时：官方入口 `invalid_role`，凭据调用 `role_unavailable`，自动化记 `misconfigured`。
 */
export const readsExternalMatches = (fileValue: boolean, evidence: boolean | null): boolean =>
  evidence === null || evidence === fileValue

/** 判定用到的数据源字段。 */
export interface PermitSource {
  workspace: string
  origin: SourceOrigin
  writers: readonly string[]
  probe?: unknown
}

/**
 * 查数据（P5）：项目在范围、开了 `data_query`、外部的还要能读外部内容；否则与不存在相同。
 * 本人不经这个函数（本人能查全部）。
 */
export function sourceQueryAccess(role: PermitRole, source: PermitSource): 'ok' | 'not_found' {
  if (!role.workspaces.includes(source.workspace)) return 'not_found'
  if (!role.can.includes('data_query')) return 'not_found'
  if (source.origin === 'external' && !role.reads_external) return 'not_found'
  return 'ok'
}

/**
 * 角色往数据源写（D3、P6、P7）：先判可见——项目不在范围、既无查询权又不在写入名单、外部而角色不能读外部内容，
 * 都与不存在相同（404）；看得到但不能写（不在名单、没开 `data_put`、能读外部内容的写内部、探测类）
 * 403 `source_not_writable`。
 */
export function sourceWriteAccess(
  role: PermitRole,
  source: PermitSource,
): 'ok' | 'not_found' | 'source_not_writable' {
  if (!role.workspaces.includes(source.workspace)) return 'not_found'
  if (source.origin === 'external' && !role.reads_external) return 'not_found'
  const listed = source.writers.includes(role.id)
  if (!listed && sourceQueryAccess(role, source) !== 'ok') return 'not_found'
  if (source.probe !== undefined) return 'source_not_writable'
  if (!listed || !role.can.includes('data_put')) return 'source_not_writable'
  if (source.origin === 'internal' && role.reads_external) return 'source_not_writable'
  return 'ok'
}

// 列表还要让只能写入的角色找得到目标。列出不代表可以读采样。
export const sourceListVisible = (role: PermitRole, source: PermitSource): boolean =>
  sourceQueryAccess(role, source) === 'ok' || sourceWriteAccess(role, source) === 'ok'

/**
 * 登记数据源时一个写入者合不合格（D2 跨文件检查、P6、P7）：不合格返回说明（`invalid_data_source`）。
 * `writer` 为 null 表示角色不存在。
 */
export function sourceWriterProblem(
  source: Pick<PermitSource, 'workspace' | 'origin'>,
  writerId: string,
  writer: Pick<PermitRole, 'workspaces' | 'can' | 'reads_external'> | null,
): string | null {
  if (!writer) return `写入者 ${writerId} 不存在`
  if (!writer.workspaces.includes(source.workspace))
    return `写入者 ${writerId} 不能进这个数据源的项目`
  if (!writer.can.includes('data_put'))
    return `写入者 ${writerId} 没开“${PRINCIPAL_CAPABILITY_TEXT.data_put}”的能力`
  if (source.origin === 'external' && !writer.reads_external)
    return '外部数据源只能由能读外部内容的角色写入'
  if (source.origin === 'internal' && writer.reads_external)
    return '能读外部内容的角色不能写内部数据源'
  return null
}

/** 规则触发时现查到的配置问题（D9、P8），写进 `automation.fired{ outcome: misconfigured }` 的 `detail_code`。 */
export const MISCONFIGURED_CODES = [
  'role_invalid',
  'act_capability',
  'external_reader_required',
  'source_missing',
  'source_not_in_scope',
  'source_invalid',
  'workspace_not_allowed',
  'deliverable_missing',
  'playbook_unusable',
  'deliverable_has_hub_probe',
  'impossible_condition',
  'reads_external_mismatch',
  // 第 4 节加：规则主人没有有效凭据，开了任务也领不了（只提醒本人，不改监测状态）。
  'no_credential',
  // 第 7 节加：分诊、定时规则的约定里的中枢取证指向的数据源不能用（与"审查约定带中枢取证"分开说）。
  'deliverable_probe_invalid',
] as const
export type MisconfiguredCode = (typeof MISCONFIGURED_CODES)[number]

/**
 * 规则主人此刻能不能执行这条规则（P8 的触发时部分）：有动手类能力、或规则会开带外部内容的任务而主人不能读
 * 外部内容，返回问题码；没问题返回 null。其余问题（数据源、约定、项目）由第 4 节按文件现查。
 */
export function ruleOwnerProblem(
  owner: Pick<PermitRole, 'can' | 'reads_external'>,
  opensExternal: boolean,
): MisconfiguredCode | null {
  if (hasActCapability(owner.can)) return 'act_capability'
  if (opensExternal && !owner.reads_external) return 'external_reader_required'
  return null
}
